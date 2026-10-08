import type pg from "pg";
import type { BotManifest, ScheduleEvent } from "../types.ts";
import { HostError } from "../discord/index.ts";
import { nextCron, parseCron } from "./cron.ts";

export const SCHEDULE_LIMITS = Object.freeze({ dynamicPerBot: 25, minIntervalMs: 60_000, maxIntervalMs: 31 * 24 * 3600_000, nameLength: 64 });

type Spec = { cron: string; intervalMs: null } | { cron: null; intervalMs: number };

/** A schedule's spec, checked: a five-field cron string, or an interval of a minute to 31 days. */
function spec(every: unknown): Spec {
  if (typeof every === "string") {
    try { parseCron(every); } catch (error) { throw new HostError((error as Error).message); }
    return { cron: every.trim(), intervalMs: null };
  }
  if (typeof every === "number" && Number.isInteger(every) && every >= SCHEDULE_LIMITS.minIntervalMs && every <= SCHEDULE_LIMITS.maxIntervalMs) return { cron: null, intervalMs: every };
  throw new HostError(`A schedule runs on a cron string or every ${SCHEDULE_LIMITS.minIntervalMs} to ${SCHEDULE_LIMITS.maxIntervalMs} ms`);
}

const next = (schedule: Spec, after = new Date()) => schedule.cron !== null ? nextCron(parseCron(schedule.cron), after) : new Date(after.getTime() + schedule.intervalMs);

/**
 * `bot_schedules`: a released manifest's schedules (synced on release) and those a bot sets with `ctx.schedule`. Every
 * node runs `Scheduler`, which claims due rows with `for update skip locked`, moves each to its next time in the same
 * transaction and dispatches its ScheduleEvent: a schedule fires at most once per time, even if its node then dies.
 */
export class Schedules {
  private readonly db: pg.Pool;
  constructor(db: pg.Pool) { this.db = db; }

  /** Make the bot's manifest schedules the release's: new ones start, changed ones restart, gone ones stop. */
  async sync(bot: string, manifest: BotManifest, client: pg.Pool | pg.PoolClient = this.db) {
    const wanted = new Map((manifest.schedules ?? []).map(entry => [entry.name, spec(entry.every)]));
    const { rows } = await client.query("select name, source, cron, interval_ms from bot_schedules where bot = $1", [bot]);
    for (const row of rows) {
      const want = wanted.get(row.name);
      if (row.source === "manifest" && !want) await client.query("delete from bot_schedules where bot = $1 and name = $2", [bot, row.name]);
      // Unchanged: keep its next time.
      if (want && row.source === "manifest" && want.cron === row.cron && want.intervalMs === (row.interval_ms === null ? null : Number(row.interval_ms))) wanted.delete(row.name);
    }
    for (const [name, schedule] of wanted) {
      // A manifest schedule takes its name over from a dynamic one.
      await client.query(`
        insert into bot_schedules (bot, name, source, cron, interval_ms, next_at) values ($1, $2, 'manifest', $3, $4, $5)
        on conflict (bot, name) do update set source = 'manifest', cron = excluded.cron, interval_ms = excluded.interval_ms, next_at = excluded.next_at`,
        [bot, name, schedule.cron, schedule.intervalMs, next(schedule)]);
    }
  }

  /** `ctx.schedule.every`: set or change one of the bot's own schedules. */
  async every(bot: string, name: unknown, every: unknown) {
    if (typeof name !== "string" || !name || name.length > SCHEDULE_LIMITS.nameLength) throw new HostError(`A schedule's name is 1-${SCHEDULE_LIMITS.nameLength} characters`);
    const schedule = spec(every);
    const { rows } = await this.db.query(`
      insert into bot_schedules (bot, name, source, cron, interval_ms, next_at)
      select $1, $2, 'dynamic', $3, $4, $5 where (select count(*) from bot_schedules where bot = $1 and source = 'dynamic' and name <> $2) < $6
      on conflict (bot, name) do update set cron = excluded.cron, interval_ms = excluded.interval_ms, next_at = excluded.next_at
        where bot_schedules.source = 'dynamic'
      returning 1`, [bot, name, schedule.cron, schedule.intervalMs, next(schedule), SCHEDULE_LIMITS.dynamicPerBot]);
    if (rows.length) return;
    const manifest = await this.db.query("select 1 from bot_schedules where bot = $1 and name = $2 and source = 'manifest'", [bot, name]);
    throw new HostError(manifest.rowCount ? `"${name}" is a schedule of the bot's manifest: change it there` : `A bot can set at most ${SCHEDULE_LIMITS.dynamicPerBot} schedules of its own`);
  }

  async cancel(bot: string, name: unknown) {
    if (typeof name !== "string") throw new HostError("A schedule's name is a string");
    const { rowCount } = await this.db.query("delete from bot_schedules where bot = $1 and name = $2 and source = 'dynamic'", [bot, name]);
    if (!rowCount) {
      const manifest = await this.db.query("select 1 from bot_schedules where bot = $1 and name = $2", [bot, name]);
      if (manifest.rowCount) throw new HostError(`"${name}" is a schedule of the bot's manifest: remove it there`);
    }
  }

  /** Claim up to `limit` due schedules, each moved to its next time: the events to dispatch. */
  async claimDue(limit = 50): Promise<ScheduleEvent[]> {
    const client = await this.db.connect();
    try {
      await client.query("begin");
      const { rows } = await client.query(`
        select bot, name, cron, interval_ms from bot_schedules where next_at <= now() order by next_at limit $1 for update skip locked`, [limit]);
      const now = new Date();
      for (const row of rows) {
        const schedule: Spec = row.cron !== null ? { cron: row.cron, intervalMs: null } : { cron: null, intervalMs: Number(row.interval_ms) };
        await client.query("update bot_schedules set next_at = $3 where bot = $1 and name = $2", [row.bot, row.name, next(schedule, now)]);
      }
      await client.query("commit");
      return rows.map(row => ({ kind: "schedule", bot: row.bot, name: row.name, at: now.getTime(), guild: null, channel: null, user: null }));
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally { client.release(); }
  }
}

/** Every node's loop over `Schedules.claimDue`, dispatching what it claims. */
export class Scheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private readonly schedules: Schedules;
  private readonly dispatch: (event: ScheduleEvent) => Promise<unknown>;
  private readonly tickMs: number;

  constructor(schedules: Schedules, dispatch: (event: ScheduleEvent) => Promise<unknown>, tickMs = 5_000) {
    this.schedules = schedules;
    this.dispatch = dispatch;
    this.tickMs = tickMs;
  }

  start() {
    this.stopped = false;
    this.schedule();
  }

  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick().finally(() => this.schedule()), this.tickMs);
    this.timer.unref();
  }

  async tick() {
    try {
      for (const event of await this.schedules.claimDue()) {
        void this.dispatch(event).catch(error => console.error(JSON.stringify({ type: "schedule_dispatch_failed", bot: event.bot, name: event.name, error: (error as Error).message })));
      }
    } catch (error) {
      console.error(JSON.stringify({ type: "scheduler_tick_failed", error: (error as Error).message }));
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
