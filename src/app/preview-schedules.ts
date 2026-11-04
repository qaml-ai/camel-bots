import type pg from "pg";
import type { Json } from "../types.ts";
import { HostError } from "../discord/index.ts";
import { SCHEDULE_LIMITS, alarmTime, checkName, next, scheduleData, spec } from "./schedules.ts";

/**
 * A preview's schedules and alarms (docs/discord-ui.md, "Test channel"): what its ctx.schedule sets, checked as the live
 * bot's are, kept in `preview_schedules` per test data generation, never in the live bot's. Nothing fires them on a
 * timer but an alarm due soon after it was set (`AUTO_ALARM_MS`, so "remind me in 2 minutes" can be tried): the test
 * channel fires the rest by hand.
 */

/** An alarm due within this of being set goes off by itself in the preview. */
export const AUTO_ALARM_MS = 15 * 60_000;

export interface PreviewSchedule {
  name: string;
  kind: "every" | "at";
  /** every: its cron string or interval in ms. */
  every?: string | number;
  nextAt: number;
  data: Json | null;
  code: "saved" | "draft";
  actor: "person" | "builder";
  /** at: it goes off by itself when due (it was set to go off soon). */
  auto?: boolean;
}

export interface PreviewScheduleOwner {
  bot: string;
  generation: number;
  code: "saved" | "draft";
  actor: "person" | "builder";
}

const COLUMNS = "name, source, cron, interval_ms, next_at, data, code, actor, created_at";

function scheduleOf(row: Record<string, any>): PreviewSchedule {
  const nextAt = new Date(row.next_at).getTime();
  const alarm = row.source === "alarm";
  return {
    name: row.name, kind: alarm ? "at" : "every", ...(alarm ? {} : { every: row.cron ?? Number(row.interval_ms) }),
    nextAt, data: row.data ?? null, code: row.code, actor: row.actor,
    ...(alarm && nextAt - new Date(row.created_at).getTime() <= AUTO_ALARM_MS ? { auto: true } : {}),
  };
}

export class PreviewSchedules {
  private readonly db: pg.Pool;
  constructor(db: pg.Pool) { this.db = db; }

  /** ctx.schedule for a preview's event: set, moved and cancelled in its test data's own schedules. */
  host(owner: PreviewScheduleOwner) {
    return {
      every: async (name: unknown, every: unknown, data?: unknown) => {
        checkName(name);
        const schedule = spec(every), json = scheduleData(data);
        await this.set(owner, name, "dynamic", schedule.cron, schedule.intervalMs, next(schedule), json, SCHEDULE_LIMITS.dynamicPerBot,
          `A bot can set at most ${SCHEDULE_LIMITS.dynamicPerBot} schedules of its own: cancel one it doesn't need (ctx.schedule.cancel)`);
      },
      at: async (name: unknown, when: unknown, data?: unknown) => {
        checkName(name);
        await this.set(owner, name, "alarm", null, null, alarmTime(when), scheduleData(data), SCHEDULE_LIMITS.alarmsPerBot,
          `A bot can have at most ${SCHEDULE_LIMITS.alarmsPerBot} alarms pending: cancel one it doesn't need (ctx.schedule.cancel)`);
      },
      cancel: async (name: unknown) => {
        checkName(name);
        await this.db.query("delete from preview_schedules where bot = $1 and generation = $2 and name = $3", [owner.bot, owner.generation, name]);
      },
    };
  }

  private async set(owner: PreviewScheduleOwner, name: string, source: "dynamic" | "alarm", cron: string | null, intervalMs: number | null, at: Date, data: string | null, limit: number, full: string) {
    const { rows } = await this.db.query(`
      insert into preview_schedules (bot, generation, name, source, cron, interval_ms, next_at, data, code, actor)
      select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
      where (select count(*) from preview_schedules where bot = $1 and generation = $2 and source = $4 and name <> $3) < $11
      on conflict (bot, generation, name) do update set source = excluded.source, cron = excluded.cron, interval_ms = excluded.interval_ms,
        next_at = excluded.next_at, data = excluded.data, code = excluded.code, actor = excluded.actor, created_at = now()
      returning 1`, [owner.bot, owner.generation, name, source, cron, intervalMs, at, data, owner.code, owner.actor, limit]);
    if (!rows.length) throw new HostError(full);
  }

  /** The schedules and alarms set in a test data generation, soonest first. */
  async list(bot: string, generation: number): Promise<PreviewSchedule[]> {
    const { rows } = await this.db.query(`select ${COLUMNS} from preview_schedules where bot = $1 and generation = $2 order by next_at, name`, [bot, generation]);
    return rows.map(scheduleOf);
  }

  /**
   * Take one to fire now: an alarm goes (it runs once), a schedule moves to its next time. Null when there is none of
   * that name.
   */
  async take(bot: string, generation: number, name: string): Promise<PreviewSchedule | null> {
    // An alarm is taken by deleting it, so two at once can't both fire it.
    const { rows: [alarm] } = await this.db.query(
      `delete from preview_schedules where bot = $1 and generation = $2 and name = $3 and source = 'alarm' returning ${COLUMNS}`, [bot, generation, name]);
    if (alarm) return scheduleOf(alarm);
    const { rows: [row] } = await this.db.query(`select ${COLUMNS} from preview_schedules where bot = $1 and generation = $2 and name = $3`, [bot, generation, name]);
    if (!row) return null;
    const schedule = row.cron !== null ? { cron: row.cron as string, intervalMs: null } : { cron: null, intervalMs: Number(row.interval_ms) };
    await this.db.query("update preview_schedules set next_at = $4 where bot = $1 and generation = $2 and name = $3", [bot, generation, name, next(schedule)]);
    return scheduleOf(row);
  }

  /**
   * Alarms due that go off by themselves (set to go off soon), each claimed once (deleted as it is taken), in their
   * bots' current test data only (a reset's are dropped).
   */
  async due(limit = 20): Promise<Array<PreviewSchedule & { bot: string; generation: number; owner: string }>> {
    const { rows } = await this.db.query(`
      with due as (
        select p.bot, p.generation, p.name, coalesce(t.owner, a.owner) as owner
        from preview_schedules p join app_bots a on a.bot = p.bot
        left join team_previews t on t.bot = p.bot and t.generation = p.generation
        where p.source = 'alarm' and p.next_at <= now() and p.next_at - p.created_at <= $1 * interval '1 millisecond'
          and ((a.team_id is null and p.generation = a.preview_generation) or (a.team_id is not null and t.owner is not null))
        order by p.next_at limit $2 for update of p skip locked)
      delete from preview_schedules s using due
      where s.bot = due.bot and s.generation = due.generation and s.name = due.name
      returning s.bot, s.generation, due.owner, ${COLUMNS.split(", ").map(column => `s.${column}`).join(", ")}`, [AUTO_ALARM_MS, limit]);
    return rows.map(row => ({ ...scheduleOf(row), bot: row.bot, generation: row.generation, owner: row.owner }));
  }

  /** A reset's: the old generation's go. */
  async drop(bot: string, generation: number) {
    await this.db.query("delete from preview_schedules where bot = $1 and generation = $2", [bot, generation]);
  }
}
