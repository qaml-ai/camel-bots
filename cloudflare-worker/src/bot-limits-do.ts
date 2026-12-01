/**
 * `BotLimitsDO`: one Durable Object per bot holding its abuse caps' sliding windows across every isolate serving it.
 *
 * On the Node process a bot's Discord caps (src/discord/host.ts SendLimiter: 200 actions/10 s, creates, moderation,
 * deletes, DMs, people added, @everyone pings) and its fetch cap (src/app/outbound.ts: 60 requests/min) were per node,
 * "shared by all of a bot's events on this node", and a bot had one node. On Workers a bot's events spread over hundreds
 * of isolates, each with its own windows: a bot that spread its sends got N times the cap, and a limit never filled
 * between events. This DO is the one place a bot's windows live: before a bot's event runs, the invocation posts the
 * windows it holds and takes back the union (so its limiters count what the other isolates took); after the event it
 * posts again, so the next isolate sees this one's. Two isolates running the same bot at once can each take up to the
 * cap between their syncs, so the ceiling is the cap times the bot's concurrency, not times the isolate count.
 *
 * The windows are timestamps only, keyed by limiter name and the limiter's own key (`<bot>`, `<bot>:public`,
 * `<bot>:<channel>`, `<bot>:viewer:<user>`), kept to the longest window (the pings' hour) and persisted in DO storage
 * so an eviction loses nothing. The DO never refuses anything: the limiters do, in the invocation, as before.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { DurableObjectStateLike, DurableObjectStorageLike } from "./gateway-protocol.ts";
import { unionWindows } from "../../src/shared/time-windows.ts";

/** The longest limiter window (@everyone pings: an hour): default fallback for unknown limiters. */
export const BOT_LIMITS_KEEP_MS = 3_600_000;
/** Per-limiter sliding-window durations so short-window limiters are pruned promptly instead of kept for an hour. */
export const BOT_LIMITS_WINDOW_MS: Readonly<Record<string, number>> = Object.freeze({
  actions: 10_000,
  creates: 20_000,
  moderation: 60_000,
  deletes: 60_000,
  dms: 60_000,
  joins: 60_000,
  fetch: 60_000,
  chat_sent: 60_000,
  chat_paused: 300_000,
  pings: 3_600_000,
});
/** Timestamps kept per key at most: a window never needs more than its cap, and no cap is this high. */
export const BOT_LIMITS_MAX_PER_KEY = 200;
/** Keys kept per limiter at most: sub-keys (channels, viewers) past it are dropped oldest-first. */
export const BOT_LIMITS_MAX_KEYS = 200;
/** Hard per-limiter serialized byte ceiling safely below Cloudflare DO KV's 128 KiB (131,072 B) per-value cap. */
export const BOT_LIMITS_MAX_VALUE_BYTES = 110_000;
/** How long a changed limiter waits in memory before one alarm persists it (losing a window to an eviction is acceptable). */
export const BOT_LIMITS_PERSIST_MS = 300_000;

/** `{ [limiter]: { [key]: timestamps } }`: what an invocation holds, and what the DO answers. */
export type BotLimitWindows = Record<string, Record<string, number[]>>;

export const BOT_LIMITS_KEY_PREFIX = "windows:";
const LEGACY_STORAGE_KEY = "windows";
const TEXT_ENCODER = new TextEncoder();

export function limiterStorageKey(limiter: string): string {
  return `${BOT_LIMITS_KEY_PREFIX}${limiter}`;
}

export function limiterKeepMs(limiter: string, fallback = BOT_LIMITS_KEEP_MS): number {
  return Object.hasOwn(BOT_LIMITS_WINDOW_MS, limiter) ? BOT_LIMITS_WINDOW_MS[limiter]! : fallback;
}

function authorizedInternalSecret(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  return timingSafeEqual(
    createHash("sha256").update(provided).digest(),
    createHash("sha256").update(expected).digest(),
  );
}

function serializedBytes(value: unknown): number {
  return TEXT_ENCODER.encode(JSON.stringify(value)).byteLength;
}

/** Union of two windows (unionWindows: multisets, in order) within each limiter's window (or explicit `keepMs`); bounded per key, in keys, and under Cloudflare's 128 KiB KV value cap. */
export function mergeWindows(mine: BotLimitWindows, theirs: BotLimitWindows, now: number, keepMs?: number): BotLimitWindows {
  const out: BotLimitWindows = {};
  for (const limiter of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const floor = now - (keepMs ?? limiterKeepMs(limiter));
    const keys = new Set([...Object.keys(mine[limiter] ?? {}), ...Object.keys(theirs[limiter] ?? {})]);
    const merged: Record<string, number[]> = {};
    for (const key of keys) {
      const joined = unionWindows(mine[limiter]?.[key] ?? [], theirs[limiter]?.[key] ?? [], floor, now + 60_000);
      if (joined.length) merged[key] = joined.slice(-BOT_LIMITS_MAX_PER_KEY);
    }
    const entries = Object.entries(merged);
    if (entries.length > 1) {
      // The most recently active keys stay, the bot's own key first; the rest go if capped.
      entries.sort(([a, ta], [b, tb]) => (a.includes(":") === b.includes(":") ? tb.at(-1)! - ta.at(-1)! : a.includes(":") ? 1 : -1));
    }
    if (entries.length > BOT_LIMITS_MAX_KEYS) {
      entries.length = BOT_LIMITS_MAX_KEYS;
    }
    if (entries.length > 0) {
      let approxBytes = 2;
      for (const [key, times] of entries) approxBytes += key.length * 3 + times.length * 16 + 8;
      if (approxBytes > BOT_LIMITS_MAX_VALUE_BYTES) {
        let obj = Object.fromEntries(entries);
        while (entries.length > 1 && serializedBytes(obj) > BOT_LIMITS_MAX_VALUE_BYTES) {
          entries.pop();
          obj = Object.fromEntries(entries);
        }
        if (entries.length > 0 && serializedBytes(obj) <= BOT_LIMITS_MAX_VALUE_BYTES) {
          out[limiter] = obj;
        }
      } else {
        out[limiter] = Object.fromEntries(entries);
      }
    }
  }
  return out;
}

/** The DO's logic without the Cloudflare class, for tests and for the DO. */
export class BotLimitsController {
  readonly #storage: DurableObjectStorageLike;
  readonly #now: () => number;
  #windows: BotLimitWindows | null = null;
  #loading: Promise<BotLimitWindows> | null = null;
  #writing: Promise<void> | null = null;
  readonly #dirtyLimiters = new Set<string>();
  readonly #persistedLimiters = new Set<string>();
  #hasLegacyKey = false;
  #alarmArmed = false;
  #putFailedLogged = false;

  constructor(storage: DurableObjectStorageLike, now: () => number = () => Date.now()) {
    this.#storage = storage;
    this.#now = now;
  }

  async #load(): Promise<BotLimitWindows> {
    if (this.#windows) return this.#windows;
    this.#loading ??= (async () => {
      const loaded: BotLimitWindows = {};
      if (typeof this.#storage.list === "function") {
        const listed = await this.#storage.list<Record<string, number[]>>({ prefix: BOT_LIMITS_KEY_PREFIX });
        for (const [key, value] of listed) {
          if (!key.startsWith(BOT_LIMITS_KEY_PREFIX) || !value || typeof value !== "object" || Array.isArray(value)) continue;
          const limiter = key.slice(BOT_LIMITS_KEY_PREFIX.length);
          if (!limiter) continue;
          loaded[limiter] = value;
          this.#persistedLimiters.add(limiter);
        }
      } else {
        const known = Object.keys(BOT_LIMITS_WINDOW_MS);
        const values = await Promise.all(
          known.map((limiter) => this.#storage.get<Record<string, number[]>>(limiterStorageKey(limiter))),
        );
        for (let i = 0; i < known.length; i++) {
          const value = values[i];
          if (value && typeof value === "object" && !Array.isArray(value)) {
            loaded[known[i]!] = value;
            this.#persistedLimiters.add(known[i]!);
          }
        }
      }
      const legacy = await this.#storage.get<BotLimitWindows>(LEGACY_STORAGE_KEY);
      if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
        this.#hasLegacyKey = true;
        const merged = mergeWindows(legacy, loaded, this.#now());
        for (const limiter of new Set([...Object.keys(merged), ...Object.keys(loaded)])) {
          if (JSON.stringify(merged[limiter] ?? null) !== JSON.stringify(loaded[limiter] ?? null)) {
            this.#dirtyLimiters.add(limiter);
          }
        }
        return (this.#windows ??= merged);
      }
      return (this.#windows ??= loaded);
    })();
    try { return await this.#loading; } finally { this.#loading = null; }
  }

  async #armAlarm(): Promise<void> {
    if (this.#alarmArmed) return;
    this.#alarmArmed = true;
    try {
      await this.#storage.setAlarm(this.#now() + BOT_LIMITS_PERSIST_MS);
    } catch (error) {
      this.#alarmArmed = false;
      throw error;
    }
  }

  async #writeSnapshot(onlyLimiters?: readonly string[]): Promise<void> {
    if (!this.#windows) return;
    const targets = onlyLimiters
      ? onlyLimiters.filter((limiter) => this.#dirtyLimiters.has(limiter))
      : [...this.#dirtyLimiters];
    const shouldDeleteLegacy = !onlyLimiters && this.#hasLegacyKey;
    if (targets.length === 0 && !shouldDeleteLegacy) return;

    // Snapshot and clear target dirty flags before awaiting storage I/O so concurrent sync() mutations stay dirty.
    const entries: Array<[string, Record<string, number[]> | null]> = [];
    for (const limiter of targets) {
      this.#dirtyLimiters.delete(limiter);
      const data = this.#windows[limiter];
      entries.push([limiter, data && Object.keys(data).length > 0 ? data : null]);
    }

    const remaining = new Set<string>(targets);
    const run = (async () => {
      for (const [limiter, data] of entries) {
        const key = limiterStorageKey(limiter);
        if (data) {
          await this.#storage.put(key, data);
          this.#persistedLimiters.add(limiter);
        } else if (this.#persistedLimiters.has(limiter)) {
          await this.#storage.delete(key);
          this.#persistedLimiters.delete(limiter);
        }
        remaining.delete(limiter);
      }
      if (shouldDeleteLegacy) {
        await this.#storage.delete(LEGACY_STORAGE_KEY);
        this.#hasLegacyKey = false;
      }
    })();

    this.#writing = run;
    try {
      await run;
      if ((this.#dirtyLimiters.size > 0 || this.#hasLegacyKey) && !this.#alarmArmed) {
        await this.#armAlarm().catch(() => {});
      }
    } catch (error) {
      for (const limiter of remaining) this.#dirtyLimiters.add(limiter);
      if (!this.#putFailedLogged) {
        this.#putFailedLogged = true;
        console.error(JSON.stringify({ type: "cf_worker_bot_limits_put_failed", error: error instanceof Error ? error.message : String(error) }));
      }
      if (!this.#alarmArmed) {
        await this.#armAlarm().catch(() => {});
      }
      throw error;
    } finally {
      if (this.#writing === run) this.#writing = null;
    }
  }

  /**
   * Joins `windows` to what is held and answers the union. Short-window limiters (<= 60 s) stay in memory and are
   * persisted by one alarm BOT_LIMITS_PERSIST_MS later (`flush`). `@everyone` pings have an hour-long window (and at
   * most 3 per channel an hour), so any change to `pings` is persisted immediately — otherwise an idle DO eviction
   * before the 5-minute alarm drops the ping timestamps and leaks the hourly limit.
   */
  async sync(windows: BotLimitWindows): Promise<BotLimitWindows> {
    const held = await this.#load();
    const merged = mergeWindows(held, windows, this.#now());
    const pingsChanged = JSON.stringify(merged.pings ?? null) !== JSON.stringify(held.pings ?? null);
    for (const limiter of new Set([...Object.keys(held), ...Object.keys(merged)])) {
      if (JSON.stringify(merged[limiter] ?? null) !== JSON.stringify(held[limiter] ?? null)) {
        this.#dirtyLimiters.add(limiter);
      }
    }
    this.#windows = merged;
    if (pingsChanged) {
      // Wait for any in-flight flush/put before persisting the latest pings snapshot so an older write can never
      // overwrite newer pings. Fail open on storage error: #writeSnapshot logs once, keeps "pings" dirty, and arms retry.
      while (this.#writing) {
        await this.#writing.catch(() => {});
      }
      await this.#writeSnapshot(["pings"]).catch(() => {});
    }
    if ((this.#dirtyLimiters.size > 0 || this.#hasLegacyKey) && !this.#alarmArmed) {
      await this.#armAlarm();
    }
    return merged;
  }

  /** The alarm: prunes expired windows, persists changed limiters, deletes empty keys, and cleans up any legacy key. */
  async flush(): Promise<void> {
    this.#alarmArmed = false;
    while (this.#writing) {
      await this.#writing.catch(() => {});
    }
    if (!this.#windows) return;
    const pruned = mergeWindows(this.#windows, {}, this.#now());
    for (const limiter of new Set([...Object.keys(this.#windows), ...this.#persistedLimiters])) {
      if (JSON.stringify(pruned[limiter] ?? null) !== JSON.stringify(this.#windows[limiter] ?? null)) {
        this.#dirtyLimiters.add(limiter);
      }
    }
    this.#windows = pruned;
    await this.#writeSnapshot();
  }

  /** What is held now (GET /status). */
  async status(): Promise<{ limiters: number; keys: number; timestamps: number }> {
    const held = await this.#load();
    let keys = 0, timestamps = 0;
    for (const byKey of Object.values(held)) for (const times of Object.values(byKey)) { keys++; timestamps += times.length; }
    return { limiters: Object.keys(held).length, keys, timestamps };
  }
}

export interface BotLimitsEnv {
  INTERNAL_SECRET?: string;
  [key: string]: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Cloudflare Durable Object: one per bot (`idFromName(bot)`). `POST /sync { windows }` answers `{ windows }`. */
export class BotLimitsDO {
  readonly #env: BotLimitsEnv;
  readonly controller: BotLimitsController;

  constructor(ctx: DurableObjectStateLike, env: BotLimitsEnv) {
    this.#env = env;
    this.controller = new BotLimitsController(ctx.storage);
  }

  async alarm(): Promise<void> {
    await this.controller.flush();
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.#env.INTERNAL_SECRET) {
      return jsonResponse({ error: "bot_limits_unavailable" }, 503);
    }
    if (!authorizedInternalSecret(request.headers.get("x-internal-secret"), this.#env.INTERNAL_SECRET)) {
      return jsonResponse({ error: "forbidden" }, 403);
    }
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/sync") {
      const body = (await request.json().catch(() => null)) as { windows?: unknown } | null;
      const windows = body?.windows;
      if (!windows || typeof windows !== "object" || Array.isArray(windows)) return jsonResponse({ error: "invalid_payload" }, 400);
      return jsonResponse({ windows: await this.controller.sync(windows as BotLimitWindows) });
    }
    if (request.method === "GET" && (pathname === "/status" || pathname === "/")) {
      return jsonResponse(await this.controller.status());
    }
    return jsonResponse({ error: "not_found" }, 404);
  }
}

/** What the invocation side syncs: each limiter by name, with its `windows(bot)` and `merge(windows)`. */
export interface SyncedLimiter {
  windows(bot: string, now?: number): Record<string, number[]>;
  merge(windows: Record<string, number[]>, now?: number): void;
}

export interface BotLimitsNamespaceLike {
  idFromName(name: string): { toString(): string };
  get(id: { toString(): string }, options?: { locationHint?: string }): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
}

/** How long one sync may take before the event goes on with the isolate's own windows. */
export const BOT_LIMITS_SYNC_TIMEOUT_MS = 2_000;
/** A bot with no windows of its own that synced this recently skips its pre-event sync. */
export const BOT_LIMITS_FRESH_MS = 5_000;

/** At most one sync failure log per minute in an isolate, with the total failure count. */
export const BOT_LIMITS_LOG_INTERVAL_MS = 60_000;

interface CachedBotLimits {
  windows: BotLimitWindows;
  usedAt: number;
  synced?: { sig: string; at: number };
}

/** Only timestamps and counters are shared across requests; never a stub, promise, or request's Outbound instance. */
export interface BotLimitsSyncState {
  bots: Map<string, CachedBotLimits>;
  failures: number;
  skipped: number;
  lastFailureLogAt?: number;
  prunedAt?: number;
}

export function createBotLimitsSyncState(): BotLimitsSyncState {
  return { bots: new Map(), failures: 0, skipped: 0 };
}

/** Compare the actual windows: a count and newest timestamp can hide changes in another limiter or key. */
function windowsSignature(windows: BotLimitWindows): string {
  return JSON.stringify(Object.keys(windows).sort().map(name => [name,
    Object.keys(windows[name]!).sort().map(key => [key, windows[name]![key]]),
  ]));
}

/**
 * The invocation's `DispatcherOptions.limits`: posts the bot's windows from every limiter in `limiters` to its DO and
 * merges the answer back, in one call bounded by `timeoutMs`. A failure or timeout fails open (the event goes on with
 * the isolate's own windows: a cap is a guard, never an outage). Pass an isolate's pure-data `state` to keep windows,
 * freshness and failure logging across requests while leaving each invocation's I/O and limiters request-local.
 * `before` skips the call for a bot with no windows that synced recently; `after` skips it when the event took nothing
 * from any limiter since the last sync.
 */
export function createBotLimitsSync(
  namespace: BotLimitsNamespaceLike,
  limiters: Record<string, SyncedLimiter>,
  options: { secret?: string; timeoutMs?: number; now?: () => number; state?: BotLimitsSyncState } = {},
): { sync(bot: string, phase?: "before" | "after"): Promise<void>; failures(): number; skipped(): number } {
  const now = options.now ?? (() => Date.now());
  const state = options.state ?? createBotLimitsSyncState();
  const merge = (windows: BotLimitWindows, at: number) => {
    for (const [name, limiter] of Object.entries(limiters)) {
      if (windows[name]) limiter.merge(windows[name], at);
    }
  };
  const snapshot = (bot: string, at: number): BotLimitWindows => {
    const windows: BotLimitWindows = {};
    for (const [name, limiter] of Object.entries(limiters)) {
      const mine = limiter.windows(bot, at);
      if (Object.keys(mine).length) windows[name] = mine;
    }
    return windows;
  };
  return {
    failures: () => state.failures,
    skipped: () => state.skipped,
    async sync(bot, phase = "before") {
      const at = now();
      // An unused bot's cached windows cannot survive any limiter's longest window.
      if (state.prunedAt === undefined || at - state.prunedAt >= BOT_LIMITS_LOG_INTERVAL_MS) {
        for (const [key, cached] of state.bots) if (at - cached.usedAt >= BOT_LIMITS_KEEP_MS) state.bots.delete(key);
        state.prunedAt = at;
      }
      const prev = state.bots.get(bot);
      if (prev) merge(prev.windows, at);
      const windows = snapshot(bot, at);
      const sig = windowsSignature(windows);
      // Save local windows even on a failed sync: a fresh request must still count this one's fetches.
      const cached: CachedBotLimits = { windows, usedAt: at, ...(prev?.synced ? { synced: prev.synced } : {}) };
      state.bots.set(bot, cached);
      if (phase === "after" ? prev?.synced?.sig === sig : Object.keys(windows).length === 0 && prev?.synced !== undefined && at - prev.synced.at < BOT_LIMITS_FRESH_MS) {
        state.skipped++;
        return;
      }
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (options.secret) headers["x-internal-secret"] = options.secret;
        const stub = namespace.get(namespace.idFromName(bot), { locationHint: "enam" });
        const res = await stub.fetch("https://bot-limits/sync", {
          method: "POST",
          headers,
          body: JSON.stringify({ windows }),
          signal: AbortSignal.timeout(options.timeoutMs ?? BOT_LIMITS_SYNC_TIMEOUT_MS),
        });
        if (!res.ok) {
          await res.arrayBuffer().catch(() => {});
          throw new Error(`BotLimitsDO answered ${res.status}`);
        }
        const body = (await res.json()) as { windows?: BotLimitWindows };
        const settledAt = now();
        const current = state.bots.get(bot);
        // Another event may take a limit while the network call is pending. Never acknowledge those newer windows
        // as synced, or let a late response replace another request's windows/freshness.
        const unchanged = current === cached && windowsSignature(snapshot(bot, settledAt)) === sig;
        if (current) merge(current.windows, settledAt);
        merge(body.windows ?? {}, settledAt);
        const joined = snapshot(bot, settledAt);
        state.bots.set(bot, {
          windows: joined,
          usedAt: settledAt,
          ...(unchanged ? { synced: { sig: windowsSignature(joined), at: settledAt } } : {}),
        });
      } catch (error) {
        state.failures++;
        if (state.lastFailureLogAt === undefined || at - state.lastFailureLogAt >= BOT_LIMITS_LOG_INTERVAL_MS) {
          state.lastFailureLogAt = at;
          console.error(JSON.stringify({ type: "cf_worker_bot_limits_sync_failed", bot, failures: state.failures, error: error instanceof Error ? error.message : String(error) }));
        }
      }
    },
  };
}
