import type { Db } from "../db.ts";
import { HostError } from "../discord/index.ts";
import { scrub } from "../ops/events.ts";
import type { Schedules } from "./schedules.ts";

/** The repair's name in each `alarm_repaired` ops event it writes, and what a second run looks for. */
export const ALARM_CHAIN_REPAIR = "dropped-alarms-2026-11";
/** Where the drops begin: the workerd Phase 2 import of 2026-11-24, the first that killed chains. */
export const ALARM_REPAIR_SINCE = new Date("2026-11-24T00:00:00Z");
/** The put-back alarms fire from 2 s on, one a second, so a chain's first run never lands on every chain at once. */
export const ALARM_REPAIR_STAGGER = { firstMs: 2_000, stepMs: 1_000, spreadSeconds: 300 } as const;

export interface AlarmRepairBy {
  by: string;
  via: string;
  reason?: string;
}

export interface DroppedAlarm {
  bot: string;
  botName: string | null;
  name: string;
  guild: string | null;
  droppedAt: string;
  reason: string;
  /** How many times this (bot, name, guild) was dropped since `since`; the latest drop is the one looked at. */
  drops: number;
  /** Whether it will be put back with data (the drop's, else the latest captured event's), or with none. */
  hasData: boolean;
}

export interface AlarmRepairView {
  dryRun: boolean;
  since: string;
  /** Distinct (bot, name, guild) dropped since `since`, each at its latest drop. */
  candidates: number;
  /** A dry run: what it would put back. A run: what it put back. */
  armed: number;
  skipped: { notLive: number; rearmed: number; repaired: number };
  /** A run: alarms the bot's limit (or another host rule) refused, with its words. */
  refused: Array<{ bot: string; name: string; error: string }>;
  perBot: Array<{ bot: string; botName: string | null; alarms: number; drops: number }>;
  sample: DroppedAlarm[];
}

interface CandidateRow {
  bot: string;
  bot_name: string | null;
  name: string;
  guild: string | null;
  at: Date;
  reason: string;
  data: unknown;
  drops: number;
  released: boolean;
  paused: boolean | null;
  has_row: boolean;
  ran_since: boolean;
  payload_data: unknown;
  payload_guild: string | null;
}

/**
 * Put back the alarms dropped since the workerd Phase 2 import (ops_events `alarm_dropped`, src/app/schedules.ts). A
 * dropped alarm that a chain re-armed every run (a `ctx.schedule.at` every few seconds) ended that chain for good:
 * nothing sets it again until the bot is released again or someone runs its command. For each (bot, name, guild)
 * dropped since `since`, taken at its latest drop:
 * - skipped as `notLive` when the bot has no released version or is paused (banned bots are paused);
 * - skipped as `rearmed` when a row of that name exists now (the bot, its owner or a release set it again), or the bot
 *   ran a schedule event of that name after the drop (the chain went on by itself);
 * - skipped as `repaired` when an `alarm_repaired` ops event of this repair names the same drop (idempotent per
 *   (bot, name, droppedAt): a second run puts back nothing);
 * - else put back: one alarm due in 2 s plus a stagger of up to 5 minutes, with the data the drop recorded (drops
 *   since this repair's release carry `data` and `guild`), else the latest captured schedule event's of that name
 *   (bot_event_payloads keep a failed event's and a sample of successes'), else none. Its handler runs once more and
 *   sets what it sets. Each is recorded as `alarm_repaired` with the drop it answers.
 * A dry run reads only. `bot` narrows to one bot. Never deletes or changes any other row.
 */
export class AlarmRepair {
  private readonly db: Db;
  private readonly schedules: Pick<Schedules, "at">;
  private readonly node: string | null;

  constructor(options: { db: Db; schedules: Pick<Schedules, "at">; node?: string | null }) {
    this.db = options.db;
    this.schedules = options.schedules;
    this.node = options.node ?? null;
  }

  async repair(options: { dryRun: boolean; since?: Date; bot?: string } & AlarmRepairBy): Promise<AlarmRepairView> {
    const since = options.since ?? ALARM_REPAIR_SINCE;
    const { rows } = await this.db.query<CandidateRow>(`
      with dropped as (
        select e.at, e.subject as bot, e.detail->>'name' as name, e.detail->>'guild' as guild, e.detail->'data' as data,
          coalesce(e.detail->>'reason', case when (e.detail->>'taken')::boolean then 'taken' when (e.detail->>'failed')::boolean then 'failed' else 'attempts' end) as reason
        from ops_events e
        where e.kind = 'alarm_dropped' and e.at >= $1 and e.subject is not null and e.detail->>'name' is not null and ($2::text is null or e.subject = $2)
      ), latest as (
        select distinct on (bot, name, guild) bot, name, guild, at, reason, data, count(*) over (partition by bot, name, guild)::int as drops
        from dropped order by bot, name, guild, at desc
      )
      select l.bot, l.name, l.guild, l.at, l.reason, l.data, l.drops,
        (select d.name from discord_bots d where d.bot = l.bot) as bot_name,
        exists (select 1 from bot_releases r where r.bot = l.bot) as released,
        (select b.paused from app_bots b where b.bot = l.bot) as paused,
        exists (select 1 from bot_schedules s where s.bot = l.bot and s.name = l.name and s.guild is not distinct from l.guild) as has_row,
        exists (select 1 from bot_events ev where ev.bot = l.bot and ev.kind = 'schedule' and ev.name = l.name and ev.at > l.at) as ran_since,
        (select p.payload->'data' from bot_event_payloads p where p.bot = l.bot and p.kind = 'schedule' and p.name = l.name and p.payload->>'once' = 'true' order by p.at desc limit 1) as payload_data,
        (select p.payload->>'guild' from bot_event_payloads p where p.bot = l.bot and p.kind = 'schedule' and p.name = l.name and p.payload->>'once' = 'true' order by p.at desc limit 1) as payload_guild
      from latest l order by l.at, l.bot, l.name`, [since, options.bot ?? null]);
    const { rows: done } = await this.db.query<{ bot: string; name: string; dropped_at: string }>(
      "select subject as bot, detail->>'name' as name, detail->>'droppedAt' as dropped_at from ops_events where kind = 'alarm_repaired' and detail->>'repair' = $1 and at >= $2",
      [ALARM_CHAIN_REPAIR, since]);
    const repaired = new Set(done.map(row => `${row.bot}\n${row.name}\n${row.dropped_at}`));

    const view: AlarmRepairView = { dryRun: options.dryRun, since: since.toISOString(), candidates: rows.length, armed: 0, skipped: { notLive: 0, rearmed: 0, repaired: 0 }, refused: [], perBot: [], sample: [] };
    const toArm: Array<CandidateRow & { droppedAt: string; data: unknown; guild: string | null }> = [];
    for (const row of rows) {
      const droppedAt = row.at.toISOString();
      if (!row.released || row.paused !== false) { view.skipped.notLive++; continue; }
      if (repaired.has(`${row.bot}\n${row.name}\n${droppedAt}`)) { view.skipped.repaired++; continue; }
      if (row.has_row || row.ran_since) { view.skipped.rearmed++; continue; }
      const data = row.data !== null && row.data !== undefined ? row.data : row.payload_data ?? null;
      toArm.push({ ...row, droppedAt, data, guild: row.guild ?? row.payload_guild ?? null });
    }
    const perBot = new Map<string, { bot: string; botName: string | null; alarms: number; drops: number }>();
    for (const row of toArm) {
      const entry = perBot.get(row.bot) ?? { bot: row.bot, botName: row.bot_name, alarms: 0, drops: 0 };
      entry.alarms++;
      entry.drops += row.drops;
      perBot.set(row.bot, entry);
    }
    view.perBot = [...perBot.values()].sort((a, b) => b.drops - a.drops || a.bot.localeCompare(b.bot)).slice(0, 100);
    view.sample = toArm.slice(0, 20).map(row => ({ bot: row.bot, botName: row.bot_name, name: row.name, guild: row.guild, droppedAt: row.droppedAt, reason: row.reason, drops: row.drops, hasData: row.data !== null }));
    if (options.dryRun) {
      view.armed = toArm.length;
      return view;
    }
    for (const [index, row] of toArm.entries()) {
      const delayMs = ALARM_REPAIR_STAGGER.firstMs + (index % ALARM_REPAIR_STAGGER.spreadSeconds) * ALARM_REPAIR_STAGGER.stepMs;
      const fireAt = new Date(Date.now() + delayMs);
      try {
        await this.schedules.at(row.bot, row.name, delayMs, row.data ?? undefined, row.guild);
      } catch (error) {
        // The bot's alarms are full (SCHEDULE_LIMITS.alarmsPerBot), or the name is a manifest schedule's now: its words.
        if (!(error instanceof HostError)) throw error;
        view.refused.push({ bot: row.bot, name: row.name, error: error.message });
        continue;
      }
      await this.db.query("insert into ops_events (kind, subject, detail, node) values ('alarm_repaired', $1, $2, $3)", [row.bot, {
        name: row.name, guild: row.guild, droppedAt: row.droppedAt, repair: ALARM_CHAIN_REPAIR, fireAt: fireAt.toISOString(), hadData: row.data !== null,
        by: options.by, via: options.via, ...(options.reason ? { reason: scrub(options.reason, 1000) } : {}),
      }, this.node]);
      console.log(JSON.stringify({ type: "alarm_repaired", repair: ALARM_CHAIN_REPAIR, bot: row.bot, name: row.name, droppedAt: row.droppedAt, fireAt: fireAt.toISOString() }));
      view.armed++;
    }
    return view;
  }
}
