/**
 * Dynamic Durable Object Alarm scheduler (`SchedulerDO`) replacing the 5-second `schedule_claim`
 * Postgres polling loop (~34,560 empty PG transactions/day when idle).
 *
 * Design:
 * - Zero idle cost: sleeps completely between alarms.
 * - `POST /arm { atMs }`: called by `Schedules.onSet()` or cron; only writes `storage.setAlarm()`
 *   when no alarm is armed or `atMs` is earlier than the currently armed alarm by >250ms.
 * - `alarm()`: calls `POST https://internal/_internal/scheduler/tick` on `DISPATCH_SERVICE`
 *   (which runs `claimScheduleWave()` + `schedules.nextDueMs()`), then reconciles the next alarm
 *   through `#armEarlier()` so an intervening `/arm` with an earlier deadline is never overwritten.
 * - 1-minute cron acts as a zero-drift safety backstop (runs `:00` wave and arms next due time).
 *
 * Kept free of runtime `cloudflare:workers` imports so it runs identically in Cloudflare Workers
 * and Node 22 unit tests (`--experimental-strip-types`).
 */

import {
  isAuthorizedInternal,
  type DurableObjectStateLike,
  type FetcherLike,
} from "./gateway-protocol.ts";

export interface SchedulerDoEnv {
  INTERNAL_SECRET?: string;
  DISPATCH_SERVICE?: FetcherLike;
  WORKER_ORIGIN?: string;
}

const MIN_COALESCED_DELAY_MS = 6_500;
const MIN_PRECISE_DELAY_MS = 1_000;
const MAX_ALARM_DELAY_MS = 60_000;
const EARLIER_REARM_SLOP_MS = 250;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export class SchedulerDO {
  readonly #ctx: DurableObjectStateLike;
  readonly #env: SchedulerDoEnv;
  readonly #now: () => number;
  readonly #fetchImpl: typeof globalThis.fetch;
  #armedAt: number | null | undefined = undefined;

  constructor(
    ctx: DurableObjectStateLike,
    env: SchedulerDoEnv,
    options: { now?: () => number; fetch?: typeof globalThis.fetch } = {},
  ) {
    this.#ctx = ctx;
    this.#env = env;
    this.#now = options.now ?? Date.now;
    this.#fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async #currentAlarm(): Promise<number | null> {
    if (this.#armedAt !== undefined) return this.#armedAt;
    const stored = this.#ctx.storage.getAlarm ? await this.#ctx.storage.getAlarm() : null;
    this.#armedAt = stored ?? null;
    return this.#armedAt;
  }

  async #armEarlier(targetMs: number, precise = false): Promise<{ armed: boolean; alarmAt: number }> {
    const now = this.#now();
    const minDelay = precise ? MIN_PRECISE_DELAY_MS : MIN_COALESCED_DELAY_MS;
    const clamped = Math.max(now + minDelay, Math.min(targetMs, now + MAX_ALARM_DELAY_MS));
    const current = await this.#currentAlarm();
    // If an alarm is already armed in the future and no later than targetMs + slop, skip the storage write.
    if (current !== null && current >= now && current <= clamped + EARLIER_REARM_SLOP_MS) {
      return { armed: false, alarmAt: current };
    }
    await this.#ctx.storage.setAlarm?.(clamped);
    this.#armedAt = clamped;
    return { armed: true, alarmAt: clamped };
  }

  async #runTick(): Promise<{ ok: boolean; claimed?: number; nextDueMs?: number | null; error?: string }> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.#env.INTERNAL_SECRET) headers["x-internal-secret"] = this.#env.INTERNAL_SECRET;
    try {
      const res = this.#env.DISPATCH_SERVICE
        ? await this.#env.DISPATCH_SERVICE.fetch("https://internal/_internal/scheduler/tick", {
            method: "POST",
            headers,
          })
        : await this.#fetchImpl(
            `${(this.#env.WORKER_ORIGIN ?? "https://bots.camelai.com").replace(/\/$/, "")}/_internal/scheduler/tick`,
            { method: "POST", headers },
          );
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
      }
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        claimed?: number;
        nextDueMs?: number | null;
      } | null;
      const nextDueMs = typeof data?.nextDueMs === "number" && Number.isFinite(data.nextDueMs) ? data.nextDueMs : null;
      if (nextDueMs !== null && nextDueMs < MAX_ALARM_DELAY_MS) {
        // Coalesce repeating schedules to >=6.5s so staggered bots batch into <=9 alarms/min (zero CF >10/min
        // billing alerts, 25% fewer ticks than the old 5s cron when busy, and 0 alarms when idle).
        const nextAt = this.#now() + Math.max(MIN_COALESCED_DELAY_MS, nextDueMs);
        await this.#armEarlier(nextAt, false);
      }
      return { ok: true, claimed: data?.claimed ?? 0, nextDueMs };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ type: "cf_scheduler_do_tick_failed", error: msg }));
      // Reconcile a coalesced retry alarm via `#armEarlier` so transient HTTP/network failures retry promptly
      // without clobbering any earlier alarm; propagate if setting the retry alarm itself fails.
      await this.#armEarlier(this.#now() + MIN_COALESCED_DELAY_MS, false);
      return { ok: false, error: msg };
    }
  }

  async alarm(): Promise<void> {
    // Cloudflare clears the firing alarm from storage before invoking `alarm()`, so unconditionally reset
    // `#armedAt` (even if the DO woke a few ms before `#armedAt`). Any concurrent `/arm` during `#runTick()`
    // will set a new `#armedAt` which `#armEarlier()` preserves.
    this.#armedAt = null;
    await this.#runTick();
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.#env.INTERNAL_SECRET) {
      return json({ ok: false, error: "internal_secret_unconfigured" }, 503);
    }
    if (!isAuthorizedInternal(request, this.#env.INTERNAL_SECRET)) {
      return json({ ok: false, error: "forbidden" }, 403);
    }

    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/status") {
      const alarmAt = await this.#currentAlarm();
      return json({ ok: true, alarmAt });
    }
    if (request.method === "POST" && url.pathname === "/arm") {
      const body = (await request.json().catch(() => null)) as { atMs?: unknown; precise?: unknown } | null;
      const atMs = typeof body?.atMs === "number" && Number.isFinite(body.atMs) ? body.atMs : null;
      if (atMs === null) return json({ ok: false, error: "invalid_at_ms" }, 400);
      const res = await this.#armEarlier(atMs, body?.precise === true);
      return json({ ok: true, ...res });
    }
    if (request.method === "POST" && url.pathname === "/kick") {
      const res = await this.#runTick();
      return json(res, res.ok ? 200 : 502);
    }
    return json({ ok: false, error: "not_found" }, 404);
  }
}
