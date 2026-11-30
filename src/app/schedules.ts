import { TierLimitError, type TierGates } from "./tier-gates.ts";
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { BotManifest, ScheduleEvent } from "../types.ts";
import { HostError } from "../discord/index.ts";
import { retrying, transaction } from "../db.ts";
import { opsEvent } from "../ops/events.ts";
import { resumeSchedules } from "../ops/schedule-pauses.ts";
import { nextCron, parseCron } from "./cron.ts";
import { limitHit } from "../ops/limit-hits.ts";

export const SCHEDULE_LIMITS = Object.freeze({
  dynamicPerBot: 100, minIntervalMs: 60_000, maxIntervalMs: 31 * 24 * 3600_000, nameLength: 64,
  /** One-time alarms (`at`): pending ones per bot, apart from the repeating ones; how near and how far ahead. */
  alarmsPerBot: 2_000, minDelayMs: 1_000, maxDelayMs: 365 * 24 * 3600_000,
  /** `data`'s JSON, in bytes. */
  dataBytes: 4_096,
  /**
   * A claimed alarm the owner has not taken yet is claimable again after this. `attempts` counts the times its handler
   * was started (`take`), not its claims: a lease that lapsed before the owner took it (the queue or the claimer slow,
   * never the bot's code) costs nothing. At `alarmAttempts` starts that never finished (`done`, `retry`) it is dropped.
   */
  alarmLeaseMs: 120_000, alarmAttempts: 10,
  /**
   * An alarm whose handler failed on the platform's side (`retry`) fires again after 2, 4, 8 and 16 minutes: 5 runs in
   * all over 30 minutes, then it is dropped. Counted in `attempts` (starts).
   */
  alarmRetries: 5, alarmRetryMs: 120_000,
  /**
   * A claimed or taken alarm whose dispatch threw on the platform's side before its handler finished (`release`: a
   * shard or workerd error, a lost database connection, a Durable Object's internal error) fires again after this,
   * with its claim cleared; the start it made, if any, is counted, the throw is not held against it.
   */
  alarmReleaseMs: 30_000,
});

/** Server storage gets room for 50 schedules of each kind per installed server, still counted per bot. */
export async function scheduleLimit(sql: pg.Pool | pg.PoolClient, bot: string, minimum: number, server: boolean, guild: string | null, generation?: number): Promise<number> {
  if (!server) return minimum;
  const { rows: [row] } = await sql.query(`select count(*)::int as servers from (
    select guild from discord_bindings where bot = $1
    union select g.guild from app_guilds g join discord_bots b on b.app = g.app where b.bot = $1 and g.installed
    union select guild from bot_schedules where bot = $1 and $3::integer is null and guild is not null
    union select guild from preview_schedules where bot = $1 and generation = $3 and guild is not null
    union select $2::text where $2::text is not null
  ) servers`, [bot, guild, generation ?? null]);
  return Math.max(minimum, 50 * row.servers);
}

/** Keep single-database bots' limit messages unchanged. */
export function scheduleFull(limit: number, source: "dynamic" | "alarm", server: boolean): string {
  if (server) return `A bot can set at most ${limit} ${source === "alarm" ? "alarms" : "schedules"} across its servers: cancel one it doesn't need (ctx.schedule.cancel)`;
  return source === "alarm"
    ? `A bot can have at most ${limit} alarms pending: cancel one it doesn't need (ctx.schedule.cancel)`
    : `A bot can set at most ${limit} schedules of its own: cancel one it doesn't need (ctx.schedule.cancel)`;
}

/** The one-off repair of the alarms lost in the 2026-11-09 deploy (the migration of this name puts them back). */
export const ALARM_REPAIR = "202611092137_repair_alarms_lost_20261109.sql";

/**
 * Log what that migration put back, on the node that ran it (`migrate` answers the files it ran): a line per alarm
 * (`alarm_repaired`, from its ops_events rows) and the count (`alarm_repair`, 0 when there was nothing to put back).
 */
export async function reportAlarmRepair(db: pg.Pool, ran: readonly string[], log: (line: string) => void = console.log): Promise<number> {
  if (!ran.includes(ALARM_REPAIR)) return 0;
  const { rows } = await db.query<{ bot: string; name: string }>(
    "select subject as bot, detail->>'name' as name from ops_events where kind = 'alarm_repaired' and detail->>'repair' = '2026-11-09' order by id");
  for (const row of rows) log(JSON.stringify({ type: "alarm_repaired", repair: "2026-11-09", bot: row.bot, name: row.name }));
  log(JSON.stringify({ type: "alarm_repair", repair: "2026-11-09", count: rows.length }));
  return rows.length;
}

export type Spec = { cron: string; intervalMs: null } | { cron: null; intervalMs: number };

/** A schedule's spec, checked: a five-field cron string, or an interval of a minute to 31 days. */
export function spec(every: unknown): Spec {
  if (typeof every === "string") {
    try {
      const cron = parseCron(every);
      nextCron(cron, new Date());
    } catch (error) { throw new HostError((error as Error).message); }
    return { cron: every.trim(), intervalMs: null };
  }
  if (typeof every === "number" && Number.isInteger(every) && every >= SCHEDULE_LIMITS.minIntervalMs && every <= SCHEDULE_LIMITS.maxIntervalMs) return { cron: null, intervalMs: every };
  throw new HostError(`A schedule runs on a cron string or every ${SCHEDULE_LIMITS.minIntervalMs} to ${SCHEDULE_LIMITS.maxIntervalMs} ms`);
}

/**
 * When an alarm fires: `when` is a delay in ms (1 second to a year) or a time (an ISO-8601 string; the SDK sends a Date
 * as one) after `now` and within a year of it.
 */
export function alarmTime(when: unknown, now = Date.now()): Date {
  const { minDelayMs, maxDelayMs } = SCHEDULE_LIMITS;
  if (typeof when === "number") {
    if (!Number.isFinite(when) || when < minDelayMs) throw new HostError(`An alarm's delay is ${minDelayMs} ms at least`);
    if (when > maxDelayMs) throw new HostError(`An alarm's delay is a year (${maxDelayMs} ms) at most; for a time, pass a Date or an ISO string`);
    return new Date(now + Math.round(when));
  }
  if (typeof when !== "string") throw new HostError("An alarm's time is a Date, an ISO-8601 string or a delay in ms");
  const time = Date.parse(when);
  if (!/^\d{4}-\d\d-\d\dT/.test(when) || Number.isNaN(time)) throw new HostError(`"${when.slice(0, 64)}" is not an ISO-8601 time`);
  if (time <= now) throw new HostError(`An alarm's time is in the future: ${when} has passed`);
  if (time > now + maxDelayMs) throw new HostError(`An alarm's time is within a year: ${when} is further`);
  return new Date(time);
}

/** `data` as the JSON stored with a schedule or alarm (4 KB at most), or null without any. */
export function scheduleData(data: unknown): string | null {
  if (data === undefined || data === null) return null;
  let json: string | undefined;
  try { json = JSON.stringify(data); } catch {}
  if (json === undefined) throw new HostError("A schedule's data is JSON");
  // Postgres keeps no NUL in jsonb: said here, to the bot, not as its refusal of our statement.
  let nul = false;
  JSON.parse(json, (key, value) => { if (key.includes("\0") || (typeof value === "string" && value.includes("\0"))) nul = true; return value; });
  if (nul) throw new HostError("A schedule's data can't hold a NUL character (\\u0000): take it out of its text");
  if (Buffer.byteLength(json) > SCHEDULE_LIMITS.dataBytes) throw new HostError(`A schedule's data is ${SCHEDULE_LIMITS.dataBytes} bytes of JSON at most`);
  return json;
}

export function checkName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !name || name.length > SCHEDULE_LIMITS.nameLength) throw new HostError(`A schedule's name is 1-${SCHEDULE_LIMITS.nameLength} characters`);
  // Postgres keeps no NUL in text.
  if (name.includes("\0")) throw new HostError("A schedule's name can't hold a NUL character (\\u0000)");
}

/** The schedules and alarms one claim takes at most. */
const CLAIM_BATCH = 50;
/** How often a paused bot's alarm is looked at again (claimDue). */
export const APP_WAIT_MS = 60_000;
/** Max deterministic stagger applied when enqueueing manifest cron and per-guild fan-out schedules into event_inbox. */
export const CRON_JITTER_MAX_SECONDS = 45;

/** Deterministic unsigned 32-bit hash for spreading per-bot / per-guild schedule fire times evenly. */
export function stableScheduleHash(key: string): number {
  return createHash("sha256").update(key).digest().readUInt32BE(0);
}

/** Deterministic per-bot/schedule/guild enqueue delay in ms (0..45,000 ms) so cron boundaries never slam workerd at once. */
export function scheduleJitterMs(bot: string, name: string, guild: string | null = null): number {
  return (stableScheduleHash(`${bot}:${name}:${guild ?? ""}`) % (CRON_JITTER_MAX_SECONDS + 1)) * 1_000;
}

/**
 * Stagger `core:sweep` and legacy `"17 * * * *"` hourly crons across minutes 0..59 deterministically per bot so
 * hundreds of bots never fire together at :17 past the hour.
 */
export function staggeredSpec(bot: string, name: string, schedule: Spec): Spec {
  if (schedule.cron !== null && (name === "core:sweep" || schedule.cron === "17 * * * *")) {
    const parts = schedule.cron.split(/\s+/);
    if (parts.length === 5 && parts[0] === "17" && parts[1] === "*" && parts[2] === "*" && parts[3] === "*" && parts[4] === "*") {
      return { cron: `${stableScheduleHash(bot) % 60} * * * *`, intervalMs: null };
    }
  }
  return schedule;
}

export const next = (schedule: Spec, after = new Date()) => schedule.cron !== null ? nextCron(parseCron(schedule.cron), after) : new Date(after.getTime() + schedule.intervalMs);

/** Skipped cron times are counted up to this many per claim (the count says "at least"); an interval's are arithmetic. */
const SKIPPED_COUNT_MAX = 1_000;

/**
 * A repeating schedule's next time after its time `scheduledAt` was claimed at `now`, and how many of its times between
 * the two went unclaimed. An interval keeps its phase: the next time is `scheduledAt + k·interval`, the first past `now`
 * (k ≥ 1, so a claimer whose clock trails the database's never claims the same time twice). A cron's is the first its
 * spec matches after `now`. The times in between are never run: a tick claimed late runs once, late, and the schedule
 * goes on at its cadence rather than running every missed time in a burst against the bot and its storage caps. Before
 * this the next time was computed from the claim's time, so every late claim pushed the whole schedule later: a 60 s
 * schedule claimed 60 s late ran half as often, for good (2026-11-26..28 on Workers, ~290k ticks a day).
 */
export function nextTick(schedule: Spec, scheduledAt: Date, now: Date): { nextAt: Date; skipped: number } {
  if (schedule.cron !== null) {
    const cron = parseCron(schedule.cron);
    const nextAt = nextCron(cron, new Date(Math.max(now.getTime(), scheduledAt.getTime())));
    let skipped = 0;
    for (let at = nextCron(cron, scheduledAt); at.getTime() <= now.getTime() && skipped < SKIPPED_COUNT_MAX; at = nextCron(cron, at)) skipped++;
    return { nextAt, skipped };
  }
  const k = Math.max(1, Math.floor((now.getTime() - scheduledAt.getTime()) / schedule.intervalMs) + 1);
  return { nextAt: new Date(scheduledAt.getTime() + k * schedule.intervalMs), skipped: k - 1 };
}

/**
 * The ticks a claim (or a loop of claims) skipped: repeating schedules' times that were due but never claimed, now
 * passed over (`nextTick`). Recorded as one `schedule_ticks_skipped` ops event (`Schedules.recordSkipped`): the
 * count, how many schedules, and a sample of the latest claims with how late each was. A healthy claimer skips
 * nothing; a count here is lag between a schedule's time and its claim of more than one period.
 */
export interface SkippedTicks {
  ticks: number;
  schedules: number;
  sample: Array<{ bot: string; name: string; guild: string | null; skipped: number; lateMs: number }>;
}

export const skippedTicks = (): SkippedTicks => ({ ticks: 0, schedules: 0, sample: [] });
const SKIPPED_SAMPLE = 20;

/**
 * `bot_schedules`: a released manifest's schedules (synced on release), those a bot sets with `ctx.schedule.every`, and
 * its one-time alarms (`ctx.schedule.at`). They share one namespace of names per bot and server (null for shared and legacy storage): setting a name replaces what had
 * it (but a manifest's, which only a release changes), and `cancel` removes either kind.
 *
 * Every node runs `Scheduler`, which claims due rows with `for update skip locked` and hands each event to the inbox
 * (src/app/inbox.ts), which runs it until its owner has, once into the bot. A repeating schedule moves to its next time
 * in the claim's transaction: it fires once per time, and a handler that fails is not run again for that time.
 *
 * An alarm runs once. Its claim marks it with a token and a lease and dispatches it; the owner, about to run the event,
 * marks the row taken only if it still holds that token (`take`), so of any claims made only one runs, and an alarm
 * cancelled or replaced before it starts does not; one cancelled once its handler has started still finishes that run.
 * The row goes once the handler has run (`done`), so an owner that dies mid-handler leaves it for the inbox's retry of
 * the same claim. When the event never reached its owner, the inbox retries it, and the lease lapses and the alarm is
 * claimed again, up to `alarmAttempts` times; it is then dropped. As with a repeating schedule, a handler that ran and
 * failed in the bot's own code (or out of CPU, time or memory) is not retried: the alarm is gone. One that failed on the
 * platform's side (the sandbox or host, Postgres refusing a host call's statement of ours) is kept and fires again,
 * `alarmRetries` runs in all (`retry`). Alarms due while no node ran fire when one is back, late: the event carries
 * both `scheduledAt` and `firedAt`.
 *
 * A bot on its own Discord app that can't be used (Discord refused its token: needs_token; disabled; deleted) is not
 * dispatched to at all, and its rows are not claimed: they stay due, untouched, until the app is ready again (its owner
 * is told it is down: src/ops/owner-notices.ts). Then each repeating schedule runs once and goes on at its cadence from
 * the next future time (nextTick), and each alarm fires, late. Nothing of it is retried, given up on or counted as
 * failed. Before this every claim moved such a schedule to its next time and looked at its alarms again each minute:
 * 2,200 claim rows an hour for some 40 schedules of deleted apps (2026-11-29), re-advanced for good. Only a taken or
 * exhausted alarm of a down app is still claimed, to be dropped.
 */
export class Schedules {
  private readonly db: pg.Pool;
  /**
   * Told the time of each schedule or alarm set here, and which it is, so a claimer wakes for it: Node's Scheduler for
   * both; the Workers node for an alarm due soon (a `schedule_claim` job at its second), as its claim jobs run every 5 s.
   */
  onSet?: (at: Date, source: "every" | "alarm") => void;
  private readonly tierGates?: TierGates;
  constructor(db: pg.Pool, options?: { tierGates?: TierGates }) {
    this.db = db;
    this.tierGates = options?.tierGates;
  }

  /** Make the bot's manifest schedules the release's: new ones start, changed ones restart, gone ones stop. */
  async sync(bot: string, manifest: BotManifest, client: pg.Pool | pg.PoolClient = this.db, actor?: string): Promise<void> {
    if (this.tierGates?.enabled) {
      if (!("release" in client)) return transaction(client, sql => this.sync(bot, manifest, sql, actor));
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`bot-schedules:${bot}`]);
      await this.tierGates.assertManifestSchedules(bot, (manifest.schedules ?? []).map(s => s.name), client, actor);
    }
    await resumeSchedules(client, bot, null, "release");
    const wanted = new Map((manifest.schedules ?? []).map(entry => {
      const schedule = staggeredSpec(bot, entry.name, spec(entry.every));
      const scope: "bot" | "guild" = entry.scope === "guild" ? "guild" : "bot";
      return [entry.name, { ...schedule, scope }];
    }));
    const { rows } = await client.query("select name, source, cron, interval_ms, scope from bot_schedules where bot = $1 and guild is null", [bot]);
    for (const row of rows) {
      const want = wanted.get(row.name);
      if (row.source === "manifest" && !want) await client.query("delete from bot_schedules where bot = $1 and name = $2 and guild is null", [bot, row.name]);
      // Unchanged: keep its next time.
      const rowScope = row.scope === "guild" ? "guild" : "bot";
      if (want && row.source === "manifest" && want.cron === row.cron && want.intervalMs === (row.interval_ms === null ? null : Number(row.interval_ms)) && want.scope === rowScope) wanted.delete(row.name);
    }
    for (const [name, schedule] of wanted) {
      // A manifest schedule takes its name over from a dynamic one or an alarm.
      await client.query(`
        insert into bot_schedules (bot, name, source, cron, interval_ms, next_at, scope) values ($1, $2, 'manifest', $3, $4, $5, $6)
        on conflict (bot, guild_key, name) do update set source = 'manifest', cron = excluded.cron, interval_ms = excluded.interval_ms, next_at = excluded.next_at,
          scope = excluded.scope, data = null, fire_at = null, claim = null, attempts = 0, taken_at = null, guild = null`,
        [bot, name, schedule.cron, schedule.intervalMs, next(schedule), schedule.scope]);
    }
  }

  /** `ctx.schedule.every`: set or change one of the bot's own repeating schedules. */
  async every(bot: string, name: unknown, every: unknown, data?: unknown, guild: string | null = null, server = guild !== null) {
    checkName(name);
    const schedule = spec(every), json = scheduleData(data), at = next(schedule);
    await this.set(bot, name, "dynamic", [schedule.cron, schedule.intervalMs, at, json, null], SCHEDULE_LIMITS.dynamicPerBot, guild, server);
    this.onSet?.(at, "every");
  }

  /** `ctx.schedule.at`: set (or move) a one-time alarm. */
  async at(bot: string, name: unknown, when: unknown, data?: unknown, guild: string | null = null, server = guild !== null) {
    checkName(name);
    const at = alarmTime(when), json = scheduleData(data);
    await this.set(bot, name, "alarm", [null, null, at, json, at], SCHEDULE_LIMITS.alarmsPerBot, guild, server);
    this.onSet?.(at, "alarm");
  }

  /**
   * Insert a one-time alarm only when no schedule or alarm of that name exists for `(bot, guild)`.
   * Returns true if inserted, false if a row already existed (never overwrites a newer alarm).
   */
  async atIfAbsent(bot: string, name: unknown, when: unknown, data?: unknown, guild: string | null = null, server = guild !== null): Promise<boolean> {
    checkName(name);
    const at = alarmTime(when), json = scheduleData(data);
    let limit: number = SCHEDULE_LIMITS.alarmsPerBot;
    const result = await transaction(this.db, async client => {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`bot-schedules:${bot}`]);
      const existing = await client.query(
        "select 1 from bot_schedules where bot = $1 and name = $2 and guild is not distinct from $3",
        [bot, name, guild],
      );
      if (existing.rowCount) return "exists" as const;
      limit = await scheduleLimit(client, bot, SCHEDULE_LIMITS.alarmsPerBot, server, guild);
      const { rows } = await client.query(`
        insert into bot_schedules (bot, name, source, cron, interval_ms, next_at, data, fire_at, guild)
        select $1, $2, 'alarm', null, null, $3, $4, $5, $7
        where (select count(*) from bot_schedules where bot = $1 and source = 'alarm') < $6
        on conflict (bot, guild_key, name) do nothing
        returning 1`, [bot, name, at, json, at, limit, guild]);
      if (rows.length) {
        await resumeSchedules(client, bot, name, "alarm", guild);
        return "inserted" as const;
      }
      return "full" as const;
    });
    if (result === "inserted") {
      this.onSet?.(at, "alarm");
      return true;
    }
    if (result === "exists") return false;
    limitHit("alarms", bot, null, limit);
    throw new HostError(scheduleFull(limit, "alarm", server));
  }

  /** Insert or replace a dynamic schedule or an alarm, within `limit` of its kind (not counting the one it replaces). */
  private async set(bot: string, name: string, source: "dynamic" | "alarm", values: [string | null, number | null, Date, string | null, Date | null], minimum: number, guild: string | null, server: boolean) {
    let limit = minimum;
    const rows = await transaction(this.db, async client => {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`bot-schedules:${bot}`]);
      if (source === "dynamic" && name !== "core:sweep" && this.tierGates?.enabled) {
        const existing = await client.query("select 1 from bot_schedules where bot = $1 and guild_key = coalesce($2, '') and name = $3 and source = 'dynamic'", [bot, guild, name]);
        if (!existing.rowCount) {
          const { rows: [row] } = await client.query(`select b.owner, count(s.bot)::int as n from app_bots b
            left join bot_schedules s on s.bot = b.bot and s.source in ('manifest', 'dynamic') and s.name <> 'core:sweep'
            where b.bot = $1 group by b.owner`, [bot]);
          try { if (row) await this.tierGates.assertCanAddSchedule(row.owner, bot, row.n, 1, client); }
          catch (err) {
            if (err instanceof TierLimitError) throw Object.assign(new HostError(err.message), { status: err.status, code: err.code, tierLimit: err.tierLimit });
            throw err;
          }
        }
      }
      limit = await scheduleLimit(client, bot, minimum, server, guild);
      const { rows } = await client.query(`
      insert into bot_schedules (bot, name, source, cron, interval_ms, next_at, data, fire_at, guild)
      select $1, $2, $3, $4, $5, $6, $7, $8, $10 where (select count(*) from bot_schedules where bot = $1 and source = $3 and not (name = $2 and guild_key = coalesce($10::text, ''))) < $9
      on conflict (bot, guild_key, name) do update set source = excluded.source, cron = excluded.cron, interval_ms = excluded.interval_ms, next_at = excluded.next_at,
        data = excluded.data, fire_at = excluded.fire_at, guild = excluded.guild, claim = null, attempts = 0, taken_at = null
        where bot_schedules.source <> 'manifest'
      returning 1`, [bot, name, source, ...values, limit, guild]);
      if (rows.length && source === "alarm") await resumeSchedules(client, bot, name, "alarm", guild);
      return rows;
    });
    if (rows.length) return;
    const manifest = await this.db.query("select 1 from bot_schedules where bot = $1 and name = $2 and source = 'manifest' and guild is not distinct from $3", [bot, name, guild]);
    if (!manifest.rowCount) limitHit(source === "alarm" ? "alarms" : "schedules", bot, null, limit);
    throw new HostError(manifest.rowCount ? `"${name}" is a schedule of the bot's manifest: change it there` : scheduleFull(limit, source, server));
  }

  /**
   * `ctx.schedule.cancel`: remove one of the bot's own schedules or alarms; a name it has none of is fine. Whether one
   * was removed (bot_events.worked: cancelling nothing is no work).
   */
  async cancel(bot: string, name: unknown, guild: string | null = null): Promise<boolean> {
    if (typeof name !== "string") throw new HostError("A schedule's name is a string");
    return transaction(this.db, async client => {
      const { rowCount } = await client.query("delete from bot_schedules where bot = $1 and name = $2 and source <> 'manifest' and guild is not distinct from $3", [bot, name, guild]);
      if (!rowCount) {
        const manifest = await client.query("select 1 from bot_schedules where bot = $1 and name = $2 and guild is not distinct from $3", [bot, name, guild]);
        if (manifest.rowCount) throw new HostError(`"${name}" is a schedule of the bot's manifest: remove it there`);
      }
      await resumeSchedules(client, bot, name, "cancel", guild);
      return !!rowCount;
    });
  }

  /**
   * Claim up to `limit` due schedules and alarms: the events to dispatch. A repeating schedule moves to its next time
   * (`nextTick`: at its cadence from the time claimed, never from the claim's clock); an alarm gets a claim token and a
   * lease (or, out of attempts, is dropped). The ticks passed over go into `skipped` when given (a loop of claims records
   * them once, `recordSkipped`), else are recorded here.
   */
  async claimDue(limit = CLAIM_BATCH, skipped?: SkippedTicks): Promise<ScheduleEvent[]> {
    const skips = skipped ?? skippedTicks();
    const { events } = await transaction(this.db, async client => {
      // Not a bot whose own app can't be used (its rows wait, due, for the app), but its taken or exhausted alarms.
      const { rows } = await client.query(`
        select s.bot, s.name, s.source, s.cron, s.interval_ms, s.next_at, s.data, s.guild, s.guild_key, s.scope, s.fire_at, s.attempts, s.taken_at, b.paused
        from bot_schedules s left join discord_bots d on d.bot = s.bot left join discord_apps a on a.application_id = d.app left join app_bots b on b.bot = s.bot
        where s.next_at <= now() and not exists (select 1 from bot_schedule_pauses p where s.source <> 'alarm' and p.bot = s.bot and p.name = s.name and p.guild_key = s.guild_key and p.resumed_at is null)
          and (a.status is null or a.status = 'ready' or (s.source = 'alarm' and (s.taken_at is not null or s.attempts >= $2)))
        order by s.next_at limit $1 for update of s skip locked`, [limit, SCHEDULE_LIMITS.alarmAttempts]);
      const now = new Date();
      const events: ScheduleEvent[] = [];
      const nextUpdates: Array<{ bot: string; name: string; guildKey: string; nextAt: Date }> = [];
      const alarmUpdates: Array<{ bot: string; name: string; guildKey: string; claim: string; nextAt: Date }> = [];
      for (const row of rows) {
        const guildKey = typeof row.guild_key === "string" ? row.guild_key : (row.guild ?? "");
        const base = { kind: "schedule", bot: row.bot, name: row.name, at: now.getTime(), firedAt: now.getTime(), guild: row.guild as string | null, channel: null, user: null, ...(row.data !== null ? { data: row.data } : {}) } as const;
        // A repeating schedule's spec and the time claimed: its next time keeps the cadence from there (nextTick).
        const schedule: Spec | null = row.source === "alarm" ? null : row.cron !== null ? { cron: row.cron, intervalMs: null } : { cron: null, intervalMs: Number(row.interval_ms) };
        const scheduledAt = new Date(row.next_at as Date | string);
        // A paused bot's alarm waits unclaimed for it to be resumed; its repeating schedules advance cleanly without
        // enqueueing into event_inbox (which would otherwise drop them as `event_dropped`).
        if (row.source === "alarm" && row.paused === true && !row.taken_at) {
          nextUpdates.push({ bot: row.bot, name: row.name, guildKey, nextAt: new Date(now.getTime() + APP_WAIT_MS) });
        } else if (schedule !== null && row.paused === true) {
          nextUpdates.push({ bot: row.bot, name: row.name, guildKey, nextAt: nextTick(schedule, scheduledAt, now).nextAt });
        } else if (schedule !== null) {
          const tick = nextTick(schedule, scheduledAt, now);
          nextUpdates.push({ bot: row.bot, name: row.name, guildKey, nextAt: tick.nextAt });
          if (tick.skipped > 0) {
            skips.ticks += tick.skipped;
            skips.schedules++;
            if (skips.sample.length < SKIPPED_SAMPLE) skips.sample.push({ bot: row.bot, name: row.name, guild: row.guild, skipped: tick.skipped, lateMs: now.getTime() - scheduledAt.getTime() });
          }
          if (row.source === "manifest" && row.scope === "guild" && row.guild === null) {
            const { rows: guilds } = await client.query<{ guild: string }>(`
              select distinct g.guild from (
                select guild from discord_bindings where bot = $1
                union select ag.guild from app_guilds ag join discord_bots db on db.app = ag.app where db.bot = $1 and ag.installed
              ) g
              where not exists (
                select 1 from bot_schedule_pauses p
                where p.bot = $1 and p.name = $2 and p.guild_key = g.guild and p.resumed_at is null
              )
              order by g.guild`, [row.bot, row.name]);
            for (const { guild } of guilds) {
              const jitterMs = scheduleJitterMs(row.bot, row.name, guild);
              events.push({ ...base, guild, scheduledAt: scheduledAt.getTime(), ...(jitterMs > 0 ? { jitterMs } : {}) });
            }
          } else {
            const jitterMs = row.source === "manifest" && row.cron !== null ? scheduleJitterMs(row.bot, row.name, row.guild) : 0;
            events.push({ ...base, scheduledAt: scheduledAt.getTime(), ...(jitterMs > 0 ? { jitterMs } : {}) });
          }
        } else if (row.taken_at && row.attempts < SCHEDULE_LIMITS.alarmAttempts) {
          // Taken an hour ago and never done: the owner died with it, or threw and never released it. The start is
          // counted; the alarm is claimed again by the next claim (its claim cleared, so the lost run cannot take it).
          await client.query("update bot_schedules set claim = null, taken_at = null, next_at = now() where bot = $1 and name = $2 and guild is not distinct from $3", [row.bot, row.name, row.guild]);
          console.error(JSON.stringify({ type: "alarm_released", bot: row.bot, name: row.name, reason: "taken", attempts: row.attempts, scheduledAt: (row.fire_at as Date).toISOString() }));
        } else if (row.taken_at || row.attempts >= SCHEDULE_LIMITS.alarmAttempts) {
          // Started `alarmAttempts` times and never finished: dropped, with what it was set with, so it can be put back.
          const reason = row.taken_at ? "taken" : "attempts";
          await client.query("delete from bot_schedules where bot = $1 and name = $2 and guild is not distinct from $3", [row.bot, row.name, row.guild]);
          await client.query("insert into ops_events (kind, subject, detail) values ('alarm_dropped', $1, $2)", [row.bot, { name: row.name, reason, ...(reason === "taken" ? { taken: true } : {}), attempts: row.attempts, scheduledAt: row.fire_at, guild: row.guild, data: row.data }]);
          console.error(JSON.stringify({ type: "alarm_dropped", bot: row.bot, name: row.name, reason, attempts: row.attempts, scheduledAt: (row.fire_at as Date).toISOString() }));
        } else {
          const claim = randomUUID();
          alarmUpdates.push({ bot: row.bot, name: row.name, guildKey, claim, nextAt: new Date(now.getTime() + SCHEDULE_LIMITS.alarmLeaseMs) });
          events.push({ ...base, once: true, scheduledAt: (row.fire_at as Date).getTime(), claim });
        }
      }
      if (nextUpdates.length > 0) {
        await client.query(
          `update bot_schedules as s
           set next_at = v.next_at
           from unnest($1::text[], $2::text[], $3::text[], $4::timestamptz[]) as v(bot, name, guild_key, next_at)
           where s.bot = v.bot and s.name = v.name and s.guild_key = v.guild_key`,
          [
            nextUpdates.map((u) => u.bot),
            nextUpdates.map((u) => u.name),
            nextUpdates.map((u) => u.guildKey),
            nextUpdates.map((u) => u.nextAt),
          ],
        );
      }
      if (alarmUpdates.length > 0) {
        await client.query(
          `update bot_schedules as s
           set claim = v.claim, next_at = v.next_at
           from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::timestamptz[]) as v(bot, name, guild_key, claim, next_at)
           where s.bot = v.bot and s.name = v.name and s.guild_key = v.guild_key`,
          [
            alarmUpdates.map((u) => u.bot),
            alarmUpdates.map((u) => u.name),
            alarmUpdates.map((u) => u.guildKey),
            alarmUpdates.map((u) => u.claim),
            alarmUpdates.map((u) => u.nextAt),
          ],
        );
      }
      return { events };
    });
    if (!skipped) await this.recordSkipped(skips);
    return events;
  }

  /**
   * Record the ticks claims passed over (`SkippedTicks`), when any: a `schedule_ticks_skipped` ops event with the counts
   * and sample, and a log line. Never throws (opsEvent). `node` names the claimer (the Workers cron, a claim job).
   */
  async recordSkipped(skipped: SkippedTicks, node: string | null = null): Promise<void> {
    if (skipped.ticks === 0) return;
    console.log(JSON.stringify({ type: "schedule_ticks_skipped", ticks: skipped.ticks, schedules: skipped.schedules, sample: skipped.sample, node }));
    await opsEvent(this.db, "schedule_ticks_skipped", null, { ticks: skipped.ticks, schedules: skipped.schedules, sample: skipped.sample }, node);
  }

  /**
   * On the owner, about to run a claimed alarm: mark it taken if `claim` is still its claim (again, when a retry of the
   * same claim comes after its node died mid-handler). False when it is not (cancelled, replaced, run already, or
   * claimed again since): the event must not run. A taken alarm is claimed no more, and is gone in an hour if never done.
   */
  async take(event: ScheduleEvent): Promise<boolean> {
    if (!event.once) {
      const paused = await this.db.query("select 1 from bot_schedule_pauses where bot = $1 and name = $2 and resumed_at is null and guild is not distinct from $3", [event.bot, event.name, event.guild]);
      return !paused.rowCount;
    }
    const { rowCount } = await this.db.query(`
      update bot_schedules set taken_at = coalesce(taken_at, now()), next_at = now() + interval '1 hour', attempts = attempts + case when taken_at is null then 1 else 0 end
      where bot = $1 and name = $2 and source = 'alarm' and claim = $3 and guild is not distinct from $4`, [event.bot, event.name, event.claim ?? null, event.guild]);
    return rowCount === 1;
  }

  /**
   * A claimed (maybe taken) alarm whose dispatch threw on the platform's side (the shard, workerd, the database, a
   * Durable Object), before or after its handler ran: clear the claim and fire it again after `alarmReleaseMs`, with no
   * attempt held against it beyond the start `take` counted. Nothing for one cancelled, replaced or claimed again since
   * (the claim no longer matches). Whether it was released. The Workers node calls this where Node's Inbox retried the
   * same claim itself; without it a thrown dispatch left the alarm taken, to be dropped an hour on (2026-11-28: 291).
   */
  async release(event: ScheduleEvent, reason = "platform"): Promise<boolean> {
    if (!event.once) return false;
    const { rows: [row] } = await this.db.query<{ attempts: number; next_at: Date }>(`
      update bot_schedules set claim = null, taken_at = null, next_at = now() + make_interval(secs => $5 / 1000.0)
      where bot = $1 and name = $2 and source = 'alarm' and claim = $3 and guild is not distinct from $4 returning attempts, next_at`,
      [event.bot, event.name, event.claim ?? null, event.guild, SCHEDULE_LIMITS.alarmReleaseMs]);
    if (!row) return false;
    console.error(JSON.stringify({ type: "alarm_released", bot: event.bot, name: event.name, reason, attempts: row.attempts, nextAt: row.next_at.toISOString() }));
    this.onSet?.(row.next_at, "alarm");
    return true;
  }

  /** After a taken alarm's handler ran (and its writes, if any, committed): delete it, unless replaced meanwhile. */
  async done(event: ScheduleEvent): Promise<void> {
    if (!event.once) return;
    await this.db.query("delete from bot_schedules where bot = $1 and name = $2 and source = 'alarm' and claim = $3 and guild is not distinct from $4", [event.bot, event.name, event.claim ?? null, event.guild]);
  }

  /**
   * After a taken alarm's handler failed on the platform's side (the sandbox or host, Postgres refusing a statement of
   * ours), not in the bot's own code: keep it, to fire again after `alarmRetryMs`, doubled each time. Deleting it lost
   * the alarm, and a chain that sets its next alarm in its handler ended there (2026-11-09: 56 events on 21 bots, a
   * deploy's key change). The handler runs again in full, so what it did before failing is done twice. At
   * `alarmRetries` attempts it is dropped, as one given up on is (`alarm_dropped`). `attempts` counts claims, so a
   * claim never taken counts as a run here (SCHEDULE_LIMITS.alarmRetries). Nothing for one replaced or cancelled
   * meanwhile. Whether it was kept.
   *
   * Its statements are asked again when the connection was lost (`retrying`), as this often runs while Postgres is the
   * trouble: left as it was, the row stays taken, and is dropped an hour on. Each is safe twice: they match on the
   * claim, which the first clears or deletes (then the alarm is kept or gone already, and this says not kept).
   */
  async retry(event: ScheduleEvent): Promise<boolean> {
    if (!event.once) return false;
    const { rows: [kept] } = await retrying(() => this.db.query<{ next_at: Date }>(`
      update bot_schedules set claim = null, taken_at = null, next_at = now() + make_interval(secs => $5 * power(2, attempts - 1) / 1000.0)
      where bot = $1 and name = $2 and source = 'alarm' and claim = $3 and guild is not distinct from $4 and attempts < $6 returning next_at`,
      [event.bot, event.name, event.claim ?? null, event.guild, SCHEDULE_LIMITS.alarmRetryMs, SCHEDULE_LIMITS.alarmRetries]));
    if (kept) {
      console.log(JSON.stringify({ type: "alarm_retry", bot: event.bot, name: event.name, nextAt: kept.next_at.toISOString() }));
      this.onSet?.(kept.next_at, "alarm");
      return true;
    }
    // Deleted and recorded in one statement: asked twice, the second finds no row and records nothing.
    const { rows: [dropped] } = await retrying(() => this.db.query<{ attempts: number; fire_at: Date }>(`
      with dropped as (
        delete from bot_schedules where bot = $1 and name = $2 and source = 'alarm' and claim = $3 and guild is not distinct from $4 returning attempts, fire_at, guild, data
      ), recorded as (
        insert into ops_events (kind, subject, detail)
        select 'alarm_dropped', $1, jsonb_build_object('name', $2::text, 'reason', 'failed', 'attempts', attempts, 'failed', true, 'scheduledAt', fire_at, 'guild', guild, 'data', data) from dropped
      )
      select attempts, fire_at from dropped`, [event.bot, event.name, event.claim ?? null, event.guild]));
    if (!dropped) return false;
    console.error(JSON.stringify({ type: "alarm_dropped", bot: event.bot, name: event.name, attempts: dropped.attempts, failed: true, scheduledAt: dropped.fire_at.toISOString() }));
    return false;
  }

  /**
   * How long until the next schedule or alarm `claimDue` would claim is due, in ms (0 when one is), by the database's
   * clock; null when none is set. Paused schedules and the rows of bots whose own app is down are not due.
   */
  async nextDueMs(): Promise<number | null> {
    const { rows } = await this.db.query<{ ms: number }>(`
      select greatest(0, extract(epoch from s.next_at - now()) * 1000)::float8 as ms
      from bot_schedules s left join discord_bots d on d.bot = s.bot left join discord_apps a on a.application_id = d.app
      where not exists (
        select 1 from bot_schedule_pauses p
        where s.source <> 'alarm' and p.bot = s.bot and p.name = s.name and p.guild_key = s.guild_key and p.resumed_at is null
      ) and (a.status is null or a.status = 'ready' or (s.source = 'alarm' and (s.taken_at is not null or s.attempts >= $1)))
      order by s.next_at asc
      limit 1`, [SCHEDULE_LIMITS.alarmAttempts]);
    return rows[0]?.ms ?? null;
  }
}

/**
 * Every node's loop over `Schedules.claimDue`, dispatching what it claims. It sleeps until the next due time (by the
 * table, `tickMs` at most), and a schedule or alarm set on this node wakes it at its time: alarms fire within a few
 * milliseconds of theirs, with no timer per bot.
 */
export class Scheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private running = false;
  /** When the timer is set for (epoch ms), or Infinity with none set. */
  private armedAt = Infinity;
  /** The earliest time set on this node while a tick was running, which that tick's look at the table may have missed. */
  private requested = Infinity;
  private readonly schedules: Schedules;
  private readonly dispatch: (event: ScheduleEvent) => Promise<unknown>;
  private readonly tickMs: number;

  constructor(schedules: Schedules, dispatch: (event: ScheduleEvent) => Promise<unknown>, tickMs = 5_000) {
    this.schedules = schedules;
    this.dispatch = dispatch;
    this.tickMs = tickMs;
    schedules.onSet = at => this.wake(at.getTime());
  }

  start() {
    this.stopped = false;
    this.arm(Date.now());
  }

  /** Run a tick at `at` (or sooner, if one is set for sooner). */
  wake(at: number) {
    this.requested = Math.min(this.requested, at);
    if (!this.running) this.arm(at);
  }

  private arm(at: number) {
    if (this.stopped || at >= this.armedAt) return;
    clearTimeout(this.timer);
    this.armedAt = at;
    this.timer = setTimeout(() => void this.run(), Math.max(0, at - Date.now()));
    this.timer.unref();
  }

  private async run() {
    this.armedAt = Infinity;
    this.requested = Infinity;
    this.running = true;
    let next = Date.now() + this.tickMs;
    try {
      const claimed = await this.tick();
      // A full batch: more may be due. Due with nothing claimed is another node's claim, about to commit.
      const due = claimed >= CLAIM_BATCH ? 0 : await this.schedules.nextDueMs();
      if (due !== null) next = Math.min(next, Date.now() + Math.max(due, claimed ? 0 : 50));
    } catch (error) {
      console.error(JSON.stringify({ type: "scheduler_tick_failed", error: (error as Error).message }));
    } finally {
      this.running = false;
      this.arm(Math.min(next, this.requested));
    }
  }

  /** Claim what is due and dispatch it; the number of events claimed. */
  async tick(): Promise<number> {
    try {
      const events = await this.schedules.claimDue();
      for (const event of events) {
        void this.dispatch(event).catch(error => console.error(JSON.stringify({ type: "schedule_dispatch_failed", bot: event.bot, name: event.name, error: (error as Error).message })));
      }
      return events.length;
    } catch (error) {
      console.error(JSON.stringify({ type: "scheduler_tick_failed", error: (error as Error).message }));
      return 0;
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.armedAt = Infinity;
  }
}
