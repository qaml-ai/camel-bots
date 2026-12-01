/**
 * Dynamic Durable Object Alarm scheduler (`SchedulerDO`) replacing the 5-second `schedule_claim`
 * Postgres polling loop (~34,560 empty PG transactions/day when idle).
 *
 * Design:
 * - Zero idle cost: sleeps completely between alarms.
 * - `POST /arm { atMs, precise? }`: called by `Schedules.onSet()` or cron; only writes `storage.setAlarm()`
 *   when no alarm is armed or `atMs` is earlier than the currently armed alarm by >250ms, while enforcing a
 *   rolling <=9 `setAlarm()` budget per 65s window so bursts never trip Cloudflare's >10/min billing alert.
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

const MIN_COALESCED_DELAY_MS = 7_500;
const MIN_PRECISE_DELAY_MS = 1_000;
const MAX_ALARM_DELAY_MS = 60_000;
const EARLIER_REARM_SLOP_MS = 250;
const ALARM_BUDGET_WINDOW_MS = 65_000;
const MAX_SET_ALARMS_PER_WINDOW = 9;
const MAX_PULL_FORWARD_BUDGET = 4;
const LONG_SLEEP_PULL_THRESHOLD_MS = 15_000;
const MAX_LONG_SLEEP_PULL_BUDGET = 7;
const PACING_START_COUNT = 5;
const WINDOW_ROLLOVER_BUFFER_MS = 1_000;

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
  readonly #recentSetAlarms: number[] = [];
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

  #pruneRecent(now: number): void {
    const cutoff = now - ALARM_BUDGET_WINDOW_MS;
    while (this.#recentSetAlarms.length > 0 && this.#recentSetAlarms[0]! <= cutoff) {
      this.#recentSetAlarms.shift();
    }
  }

  #minAllowedAlarmAt(now: number, precise: boolean): number {
    this.#pruneRecent(now);
    const minDelay =
      precise && this.#recentSetAlarms.length < MAX_PULL_FORWARD_BUDGET
        ? MIN_PRECISE_DELAY_MS
        : MIN_COALESCED_DELAY_MS;
    const base = now + minDelay;
    if (this.#recentSetAlarms.length < PACING_START_COUNT) {
      return base;
    }
    const oldest = this.#recentSetAlarms[0]!;
    const remainingSlots = Math.max(1, MAX_SET_ALARMS_PER_WINDOW - this.#recentSetAlarms.length);
    const rolloverTarget =
      oldest + ALARM_BUDGET_WINDOW_MS + (remainingSlots === 1 ? WINDOW_ROLLOVER_BUFFER_MS : 0);
    const pacedDelay = Math.ceil(Math.max(0, rolloverTarget - now) / remainingSlots);
    return Math.max(base, now + Math.max(MIN_COALESCED_DELAY_MS, pacedDelay));
  }

  #canPullForward(now: number, current: number): boolean {
    if (this.#recentSetAlarms.length >= MAX_SET_ALARMS_PER_WINDOW) return false;
    if (this.#recentSetAlarms.length < MAX_PULL_FORWARD_BUDGET) return true;
    return (
      current - now > LONG_SLEEP_PULL_THRESHOLD_MS &&
      this.#recentSetAlarms.length < MAX_LONG_SLEEP_PULL_BUDGET
    );
  }

  #computeMinAtMs(now: number, alarmAt: number): number {
    this.#pruneRecent(now);
    if (!this.#canPullForward(now, alarmAt)) {
      return alarmAt;
    }
    return Math.min(alarmAt, this.#minAllowedAlarmAt(now, true));
  }

  async #currentAlarm(): Promise<number | null> {
    if (this.#armedAt !== undefined) return this.#armedAt;
    const stored = this.#ctx.storage.getAlarm ? await this.#ctx.storage.getAlarm() : null;
    this.#armedAt = stored ?? null;
    return this.#armedAt;
  }

  async #armEarlier(
    targetMs: number,
    precise = false,
  ): Promise<{ armed: boolean; alarmAt: number; minAtMs: number }> {
    const now = this.#now();
    this.#pruneRecent(now);
    const current = await this.#currentAlarm();
    const minFloor = this.#minAllowedAlarmAt(now, precise);
    const maxBound = Math.min(
      Math.max(now + MAX_ALARM_DELAY_MS, minFloor),
      now + ALARM_BUDGET_WINDOW_MS + WINDOW_ROLLOVER_BUFFER_MS,
    );
    const clamped = Math.max(minFloor, Math.min(targetMs, maxBound));

    if (current !== null && current >= now) {
      if (this.#recentSetAlarms.length >= MAX_SET_ALARMS_PER_WINDOW) {
        return { armed: false, alarmAt: current, minAtMs: current };
      }
      if (current <= clamped + EARLIER_REARM_SLOP_MS) {
        return { armed: false, alarmAt: current, minAtMs: this.#computeMinAtMs(now, current) };
      }
      if (!this.#canPullForward(now, current)) {
        return { armed: false, alarmAt: current, minAtMs: current };
      }
    } else if (this.#recentSetAlarms.length >= MAX_SET_ALARMS_PER_WINDOW) {
      // Rolling budget exhausted even without an armed alarm: defer to the 1-minute cron safety backstop.
      const deferAt = now + MAX_ALARM_DELAY_MS;
      return { armed: false, alarmAt: deferAt, minAtMs: deferAt };
    }

    await this.#ctx.storage.setAlarm?.(clamped);
    this.#armedAt = clamped;
    this.#recentSetAlarms.push(now);
    return { armed: true, alarmAt: clamped, minAtMs: this.#computeMinAtMs(now, clamped) };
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
        // Coalesce repeating schedules to >=7.5s (<=8 ticks/min) and pace bursts to <=9 alarms per 65s window.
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
