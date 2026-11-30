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

/** Candidates per call, and the time one call spends putting alarms back before it hands over a cursor. */
export const ALARM_REPAIR_PAGE = 200;
export const ALARM_REPAIR_BUDGET_MS = 20_000;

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
  /** More candidates follow this page: call again with `after` = `next` (the counts above are this page's alone). */
  more: boolean;
  next: string | null;
}

interface CandidateRow {
  bot: string;
  bot_name: string | null;
  name: string;
  guild: string | null;
  has_guild: boolean;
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

const repairKey = (bot: string, name: string, guild: string | null, droppedAt: string) => `${bot}\n${name}\n${guild ?? ""}\n${droppedAt}`;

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
  private readonly schedules: Pick<Schedules, "atIfAbsent">;
  private readonly node: string | null;

  constructor(options: { db: Db; schedules: Pick<Schedules, "atIfAbsent">; node?: string | null }) {
    this.db = options.db;
    this.schedules = options.schedules;
    this.node = options.node ?? null;
  }

  async repair(options: { dryRun: boolean; since?: Date; bot?: string; after?: string; limit?: number; budgetMs?: number } & AlarmRepairBy): Promise<AlarmRepairView> {
    const started = Date.now();
    const since = options.since ?? ALARM_REPAIR_SINCE;
    const limit = Math.max(1, Math.min(options.limit ?? ALARM_REPAIR_PAGE, 1000));
    const budgetMs = options.budgetMs ?? ALARM_REPAIR_BUDGET_MS;
    const cursor = options.after ? decodeCursor(options.after) : null;
    // 1 of 3: the distinct (bot, name, guild) dropped since, at their latest drop, one keyset page of them (ordered by
    // drop time, bot, name, guild). Reads only ops_events_kind_at; no per-candidate lookups.
    const { rows: page } = await this.db.query<CandidateRow & { at_text: string }>(`
      with dropped as (
        select e.at, e.subject as bot, e.detail->>'name' as name, e.detail->>'guild' as guild, (e.detail ? 'guild') as has_guild, e.detail->'data' as data,
          coalesce(e.detail->>'reason', case when (e.detail->>'taken')::boolean then 'taken' when (e.detail->>'failed')::boolean then 'failed' else 'attempts' end) as reason
        from ops_events e
        where e.kind = 'alarm_dropped' and e.at >= $1 and e.subject is not null and e.detail->>'name' is not null and ($2::text is null or e.subject = $2)
      ), latest as (
        select distinct on (bot, name, guild) bot, name, guild, has_guild, at, reason, data, count(*) over (partition by bot, name, guild)::int as drops
        from dropped order by bot, name, guild, at desc
      )
      select l.bot, l.name, l.guild, l.has_guild, l.at, l.at::text as at_text, l.reason, l.data, l.drops
      from latest l
      where $3::timestamptz is null or (l.at, l.bot, l.name, coalesce(l.guild, '')) > ($3::timestamptz, $4::text, $5::text, $6::text)
      order by l.at, l.bot, l.name, coalesce(l.guild, '') limit $7`,
      [since, options.bot ?? null, cursor?.at ?? null, cursor?.bot ?? "", cursor?.name ?? "", cursor?.guild ?? "", limit + 1]);
    let more = page.length > limit;
    const rows = page.slice(0, limit);

    // 2 of 3: set-based facts about the page's bots and alarms: liveness, a row of that name now, put back already.
    const facts = new Map<number, { bot_name: string | null; released: boolean; paused: boolean | null; has_row: boolean }>();
    if (rows.length) {
      const { rows: found } = await this.db.query<{ i: number; bot_name: string | null; released: boolean; paused: boolean | null; has_row: boolean }>(`
        select c.i::int as i,
          (select d.name from discord_bots d where d.bot = c.bot) as bot_name,
          exists (select 1 from bot_releases r where r.bot = c.bot) as released,
          (select b.paused from app_bots b where b.bot = c.bot) as paused,
          exists (select 1 from bot_schedules s where s.bot = c.bot and s.name = c.name and s.guild is not distinct from c.guild) as has_row
        from unnest($1::text[], $2::text[], $3::text[]) with ordinality as c(bot, name, guild, i)`,
        [rows.map(row => row.bot), rows.map(row => row.name), rows.map(row => row.guild)]);
      for (const row of found) facts.set(row.i - 1, row);
    }
    const bots = [...new Set(rows.map(row => row.bot))];
    const { rows: done } = bots.length ? await this.db.query<{ bot: string; name: string; guild: string; dropped_at: string }>(
      "select subject as bot, detail->>'name' as name, coalesce(detail->>'guild', '') as guild, detail->>'droppedAt' as dropped_at from ops_events where kind = 'alarm_repaired' and subject = any($1::text[]) and at >= $2 and detail->>'repair' = $3",
      [bots, since, ALARM_CHAIN_REPAIR]) : { rows: [] };
    const repaired = new Set(done.map(row => repairKey(row.bot, row.name, row.guild, row.dropped_at)));

    // 3 of 3, for the survivors only: ran a schedule event of that name since the drop (one indexed probe each), and the
    // latest captured event's data for those whose drop carried none.
    const survivors: number[] = [];
    rows.forEach((row, i) => {
      const fact = facts.get(i)!;
      if (fact.released && fact.paused === false && !fact.has_row && !repaired.has(repairKey(row.bot, row.name, row.guild, row.at.toISOString()))) survivors.push(i);
    });
    const extra = new Map<number, { ran_since: boolean; payload_data: unknown; payload_guild: string | null }>();
    if (survivors.length) {
      const { rows: found } = await this.db.query<{ i: number; ran_since: boolean; payload_data: unknown; payload_guild: string | null }>(`
        select c.i::int as i,
          -- Bounded to the hour after the drop: bot_events is indexed by (bot, at), and an unbounded probe scanned days of a
          -- busy bot's rows per alarm (the page timed out in production). A chain that re-armed later has its next alarm in
          -- bot_schedules, which has_row covers.
          exists (select 1 from bot_events ev where ev.bot = c.bot and ev.at > c.at and ev.at < c.at + interval '1 hour' and ev.kind = 'schedule' and ev.name = c.name and ev.guild is not distinct from c.guild) as ran_since,
          p.payload->'data' as payload_data, p.payload->>'guild' as payload_guild
        from unnest($1::text[], $2::text[], $3::text[], $4::boolean[], $5::timestamptz[], $6::boolean[]) with ordinality as c(bot, name, guild, has_guild, at, need, i)
        left join lateral (
          select pp.payload from bot_event_payloads pp
          where c.need and pp.bot = c.bot and pp.kind = 'schedule' and pp.name = c.name and pp.payload->>'once' = 'true'
            and (not c.has_guild or pp.payload->>'guild' is not distinct from c.guild)
          order by pp.at desc limit 1
        ) p on true`,
        [
          survivors.map(i => rows[i]!.bot),
          survivors.map(i => rows[i]!.name),
          survivors.map(i => rows[i]!.guild),
          survivors.map(i => rows[i]!.has_guild),
          survivors.map(i => rows[i]!.at_text),
          survivors.map(i => rows[i]!.data === null || rows[i]!.data === undefined),
        ]);
      for (const row of found) extra.set(survivors[row.i - 1]!, row);
    }

    const view: AlarmRepairView = { dryRun: options.dryRun, since: since.toISOString(), candidates: 0, armed: 0, skipped: { notLive: 0, rearmed: 0, repaired: 0 }, refused: [], perBot: [], sample: [], more: false, next: null };
    const armed: Array<{ bot: string; botName: string | null; name: string; guild: string | null; droppedAt: string; reason: string; drops: number; hasData: boolean }> = [];
    let answered = 0;
    for (const [index, base] of rows.entries()) {
      // Out of time: stop before this alarm; the next page starts after the one before it, so nothing is counted twice.
      if (!options.dryRun && index > 0 && Date.now() - started > budgetMs) { more = true; break; }
      answered = index + 1;
      view.candidates++;
      const row = { ...base, ...facts.get(index)!, ...(extra.get(index) ?? { ran_since: false, payload_data: null, payload_guild: null }) } as CandidateRow;
      const droppedAt = row.at.toISOString();
      if (!row.released || row.paused !== false) { view.skipped.notLive++; continue; }
      const data = row.data !== null && row.data !== undefined ? row.data : row.payload_data ?? null;
      // Only fall back to payload_guild when the drop predates guild recording (had no `guild` key at all);
      // never overwrite an explicit `null` global alarm with another guild's payload.
      const guild = row.has_guild ? row.guild : (row.payload_guild ?? null);
      if (repaired.has(repairKey(row.bot, row.name, row.guild, droppedAt)) || repaired.has(repairKey(row.bot, row.name, guild, droppedAt))) { view.skipped.repaired++; continue; }
      if (row.has_row || row.ran_since) { view.skipped.rearmed++; continue; }
      if (!options.dryRun) {
        const delayMs = ALARM_REPAIR_STAGGER.firstMs + (((cursor?.armed ?? 0) + view.armed) % ALARM_REPAIR_STAGGER.spreadSeconds) * ALARM_REPAIR_STAGGER.stepMs;
        const fireAt = new Date(Date.now() + delayMs);
        let inserted: boolean;
        try {
          inserted = await this.schedules.atIfAbsent(row.bot, row.name, delayMs, data ?? undefined, guild);
        } catch (error) {
          // The bot's alarms are full (SCHEDULE_LIMITS.alarmsPerBot), or another host rule refused it: its words.
          if (!(error instanceof HostError)) throw error;
          view.refused.push({ bot: row.bot, name: row.name, error: error.message });
          continue;
        }
        if (!inserted) {
          // The bot set a newer alarm/schedule of that name in the meantime: leave it untouched.
          view.skipped.rearmed++;
          continue;
        }
        await this.db.query("insert into ops_events (kind, subject, detail, node) values ('alarm_repaired', $1, $2, $3)", [row.bot, {
          name: row.name, guild, droppedAt, repair: ALARM_CHAIN_REPAIR, fireAt: fireAt.toISOString(), hadData: data !== null,
          by: options.by, via: options.via, ...(options.reason ? { reason: scrub(options.reason, 1000) } : {}),
        }, this.node]);
        console.log(JSON.stringify({ type: "alarm_repaired", repair: ALARM_CHAIN_REPAIR, bot: row.bot, name: row.name, guild, droppedAt, fireAt: fireAt.toISOString() }));
      }
      view.armed++;
      armed.push({ bot: row.bot, botName: row.bot_name, name: row.name, guild, droppedAt, reason: row.reason, drops: row.drops, hasData: data !== null });
    }
    const perBot = new Map<string, { bot: string; botName: string | null; alarms: number; drops: number }>();
    for (const row of armed) {
      const entry = perBot.get(row.bot) ?? { bot: row.bot, botName: row.botName, alarms: 0, drops: 0 };
      entry.alarms++;
      entry.drops += row.drops;
      perBot.set(row.bot, entry);
    }
    view.perBot = [...perBot.values()].sort((a, b) => b.drops - a.drops || a.bot.localeCompare(b.bot)).slice(0, 100);
    view.sample = armed.slice(0, 20);
    view.more = more;
    if (more && answered > 0) {
      const last = rows[answered - 1]!;
      view.next = encodeCursor({ at: last.at_text, bot: last.bot, name: last.name, guild: last.guild ?? "", armed: (cursor?.armed ?? 0) + view.armed });
    } else if (more) {
      view.next = options.after ?? null;
    }
    return view;
  }
}

interface Cursor { at: string; bot: string; name: string; guild: string; armed: number }
const encodeCursor = (cursor: Cursor): string => Buffer.from(JSON.stringify(cursor)).toString("base64url");
function decodeCursor(text: string): Cursor {
  try {
    const value = JSON.parse(Buffer.from(text, "base64url").toString());
    if (typeof value?.at === "string" && typeof value.bot === "string" && typeof value.name === "string" && typeof value.guild === "string" && Number.isFinite(value.armed)) return value;
  } catch { /* falls through */ }
  throw new Error("after is not a cursor this repair gave");
}
