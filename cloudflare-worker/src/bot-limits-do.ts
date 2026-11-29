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
import type { DurableObjectStateLike, DurableObjectStorageLike } from "./gateway-do.ts";
import { unionWindows } from "../../src/shared/time-windows.ts";

/** The longest limiter window (@everyone pings: an hour): older timestamps are forgotten. */
export const BOT_LIMITS_KEEP_MS = 3_600_000;
/** Timestamps kept per key at most: a window never needs more than its cap, and no cap is this high. */
export const BOT_LIMITS_MAX_PER_KEY = 200;
/** Keys kept per bot at most: sub-keys (channels, viewers) past it are dropped oldest-first. */
export const BOT_LIMITS_MAX_KEYS = 200;
/** How long a changed blob waits in memory before one alarm persists it (losing a window to an eviction is acceptable). */
export const BOT_LIMITS_PERSIST_MS = 300_000;

/** `{ [limiter]: { [key]: timestamps } }`: what an invocation holds, and what the DO answers. */
export type BotLimitWindows = Record<string, Record<string, number[]>>;

const STORAGE_KEY = "windows";

/** Union of two windows (unionWindows: multisets, in order) within `keepMs` of `now`; bounded per key and in keys. */
export function mergeWindows(mine: BotLimitWindows, theirs: BotLimitWindows, now: number, keepMs = BOT_LIMITS_KEEP_MS): BotLimitWindows {
  const out: BotLimitWindows = {};
  const floor = now - keepMs;
  for (const limiter of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const keys = new Set([...Object.keys(mine[limiter] ?? {}), ...Object.keys(theirs[limiter] ?? {})]);
    const merged: Record<string, number[]> = {};
    for (const key of keys) {
      const joined = unionWindows(mine[limiter]?.[key] ?? [], theirs[limiter]?.[key] ?? [], floor, now + 60_000);
      if (joined.length) merged[key] = joined.slice(-BOT_LIMITS_MAX_PER_KEY);
    }
    const entries = Object.entries(merged);
    if (entries.length > BOT_LIMITS_MAX_KEYS) {
      // The most recently active keys stay, the bot's own key first; the rest go.
      entries.sort(([a, ta], [b, tb]) => (a.includes(":") === b.includes(":") ? tb.at(-1)! - ta.at(-1)! : a.includes(":") ? 1 : -1));
      entries.length = BOT_LIMITS_MAX_KEYS;
    }
    if (entries.length) out[limiter] = Object.fromEntries(entries);
  }
  return out;
}

/** The DO's logic without the Cloudflare class, for tests and for the DO. */
export class BotLimitsController {
  readonly #storage: DurableObjectStorageLike;
  readonly #now: () => number;
  #windows: BotLimitWindows | null = null;
  #loading: Promise<BotLimitWindows> | null = null;
  #dirty = false;
  #alarmArmed = false;
  #putFailedLogged = false;

  constructor(storage: DurableObjectStorageLike, now: () => number = () => Date.now()) {
    this.#storage = storage;
    this.#now = now;
  }

  async #load(): Promise<BotLimitWindows> {
    if (this.#windows) return this.#windows;
    this.#loading ??= this.#storage.get<BotLimitWindows>(STORAGE_KEY).then((stored) => (this.#windows ??= stored ?? {}));
    try { return await this.#loading; } finally { this.#loading = null; }
  }

  /**
   * Joins `windows` to what is held and answers the union. Held in memory: a changed union is persisted by one alarm
   * BOT_LIMITS_PERSIST_MS later (`flush`), an unchanged one writes nothing.
   */
  async sync(windows: BotLimitWindows): Promise<BotLimitWindows> {
    const held = await this.#load();
    const merged = mergeWindows(held, windows, this.#now());
    if (JSON.stringify(merged) !== JSON.stringify(held)) {
      this.#windows = merged;
      this.#dirty = true;
      if (!this.#alarmArmed) {
        this.#alarmArmed = true;
        await this.#storage.setAlarm(this.#now() + BOT_LIMITS_PERSIST_MS);
      }
    }
    return merged;
  }

  /** The alarm: persists the held windows when they changed. A failed put is logged once and rethrown (the alarm retries). */
  async flush(): Promise<void> {
    this.#alarmArmed = false;
    if (!this.#dirty || !this.#windows) return;
    try {
      await this.#storage.put(STORAGE_KEY, this.#windows);
      this.#dirty = false;
    } catch (error) {
      if (!this.#putFailedLogged) {
        this.#putFailedLogged = true;
        console.error(JSON.stringify({ type: "cf_worker_bot_limits_put_failed", error: error instanceof Error ? error.message : String(error) }));
      }
      throw error;
    }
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
    if (this.#env.INTERNAL_SECRET && request.headers.get("x-internal-secret") !== this.#env.INTERNAL_SECRET) {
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
  get(id: { toString(): string }): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
}

/** How long one sync may take before the event goes on with the isolate's own windows. */
export const BOT_LIMITS_SYNC_TIMEOUT_MS = 300;
/** A bot with no windows of its own that synced this recently skips its pre-event sync. */
export const BOT_LIMITS_FRESH_MS = 5_000;

/**
 * The invocation's `DispatcherOptions.limits`: posts the bot's windows from every limiter in `limiters` to its DO and
 * merges the answer back, in one call bounded by `timeoutMs`. A failure or timeout fails open (the event goes on with
 * the isolate's own windows: a cap is a guard, never an outage), counted, and logged on the first and every 50th.
 * `before` skips the call for a bot with no windows that synced recently; `after` skips it when the event took nothing
 * from any limiter since the last sync.
 */
export function createBotLimitsSync(
  namespace: BotLimitsNamespaceLike,
  limiters: Record<string, SyncedLimiter>,
  options: { secret?: string; timeoutMs?: number; now?: () => number } = {},
): { sync(bot: string, phase?: "before" | "after"): Promise<void>; failures(): number; skipped(): number } {
  const now = options.now ?? (() => Date.now());
  let failed = 0;
  let skipped = 0;
  /** Per bot: the signature of its windows (count, newest timestamp) and the time at its last sync. */
  const last = new Map<string, { sig: string; at: number }>();
  return {
    failures: () => failed,
    skipped: () => skipped,
    async sync(bot, phase = "before") {
      const at = now();
      const windows: BotLimitWindows = {};
      let count = 0, newest = 0;
      for (const [name, limiter] of Object.entries(limiters)) {
        const mine = limiter.windows(bot, at);
        if (Object.keys(mine).length) windows[name] = mine;
        for (const times of Object.values(mine)) { count += times.length; if (times.length) newest = Math.max(newest, times[times.length - 1]!); }
      }
      const sig = `${count}:${newest}`;
      const prev = last.get(bot);
      if (phase === "after" ? prev?.sig === sig : count === 0 && prev !== undefined && at - prev.at < BOT_LIMITS_FRESH_MS) {
        skipped++;
        return;
      }
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (options.secret) headers["x-internal-secret"] = options.secret;
        const stub = namespace.get(namespace.idFromName(bot));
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
        const theirs = body.windows ?? {};
        for (const [name, limiter] of Object.entries(limiters)) {
          if (theirs[name]) limiter.merge(theirs[name], at);
        }
        // The signature after the merge, so the next `after` compares against what the isolate now holds.
        let c2 = 0, n2 = 0;
        for (const limiter of Object.values(limiters)) {
          for (const times of Object.values(limiter.windows(bot, at))) { c2 += times.length; if (times.length) n2 = Math.max(n2, times[times.length - 1]!); }
        }
        last.set(bot, { sig: `${c2}:${n2}`, at });
      } catch (error) {
        failed++;
        if (failed === 1 || failed % 50 === 0) {
          console.error(JSON.stringify({ type: "cf_worker_bot_limits_sync_failed", bot, failures: failed, error: error instanceof Error ? error.message : String(error) }));
        }
      }
    },
  };
}
