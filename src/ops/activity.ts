import { deleteEventRollups, rollUpEventDays } from "./event-rollup.ts";
import { randomBytes } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import { BOT_DAYS_SQL, TEAM_SQL } from "./queries.ts";

/**
 * camel-builder's use and people's active days, kept for good for the team's dashboard (builder_daily and user_days,
 * migrations/060_builder_activity.sql): ops_events keeps a builder_send 14 days, builder_sends a day. Counts and UTC
 * days only, never what anyone wrote. Recording never throws and never holds up the request, as opsEvent: callers
 * don't wait for it.
 */

/** Where a message to camel-builder came from: the web chat, a Discord DM, or the ChatGPT app (/mcp). */
export type BuilderSource = "web" | "dm" | "mcp";

const TODAY = "(now() at time zone 'utc')::date";

/** A message camel-builder took (Builder.admit): one more for the owner's day and source, and the day an active one. */
export function recordBuilderMessage(db: Db, owner: string, source: BuilderSource): Promise<void> {
  return quietly("builder_daily", owner, () => db.query(`
    with counted as (
      insert into builder_daily (owner, day, source, messages) values ($1, ${TODAY}, $2, 1)
      on conflict (owner, day, source) do update set messages = builder_daily.messages + 1
    )
    insert into user_days (owner, day) values ($1, ${TODAY}) on conflict do nothing`, [owner, source]));
}

/**
 * A signed-in request (as users.last_seen_at is written): `day` (YYYY-MM-DD, the UTC day that write gave last_seen_at,
 * so a request just before midnight is never put on the next day) is one of the user's active days.
 */
export function recordActiveDay(db: Db, owner: string, day: string): Promise<void> {
  return quietly("user_days", owner, () => db.query("insert into user_days (owner, day) values ($1, $2::date) on conflict do nothing", [owner, day]));
}

function quietly(table: string, owner: string, write: () => Promise<unknown>): Promise<void> {
  const failed = (error: unknown) => console.error(JSON.stringify({ type: "activity_record_failed", table, owner, error: (error as Error).message }));
  try {
    return write().then(() => undefined, failed);
  } catch (error) {
    failed(error);
    return Promise.resolve();
  }
}

// --- Bots' days in use and lives, kept anonymized once a bot is deleted (bot_days, bot_lifetimes: migrations/105) ---

/** ops_state's key for rollUpBots: `at`, the time every bot event before which (less ROLLUP_MARGIN_MS) is in bot_days. */
export const BOT_ROLLUP_KEY = "bot_days_rollup";
/**
 * How far back each rollup reads again: an event's `at` is when its insert began (Dispatcher.record, one statement of
 * milliseconds), so one committed just after a rollup read past its time is read by the next.
 */
const ROLLUP_MARGIN_MS = 5 * 60_000;
/** UTC days of bot_events read at most in one rollup (the first ones after this release read back to the first event). */
const ROLLUP_MAX_DAYS = 31;

/**
 * The lock every write to bot_days and bot_lifetimes takes first, in its own transaction (the rollup's, keepDeletedBot's
 * and anonymizeDeletedBots'), so no two overlap: a statement that read a bot before it was deleted can't write its id
 * again after the bot's rows were anonymized, since its read begins after the lock is taken.
 */
export const lockBotDays = (sql: Sql) => sql.query("select pg_advisory_xact_lock(hashtext('camel-bots-bot-days:' || coalesce(current_schema(), '')))");

/**
 * bot_lifetimes from app_bots: every bot not kept yet, and the first-live time (its first version) of each kept one
 * that wasn't live. bot_versions is read by its primary key, and only for bots not live yet.
 */
const KEEP_LIFETIMES = `
  insert into bot_lifetimes (bot, owner, created_at, first_live_at)
  select b.bot, b.owner, b.created_at, (select min(v.created_at) from bot_versions v where v.bot = b.bot)
  from app_bots b left join bot_lifetimes l using (bot)
  where l.bot is null or l.first_live_at is null
  on conflict (bot) do update set first_live_at = excluded.first_live_at
    where bot_lifetimes.first_live_at is null and excluded.first_live_at is not null`;

/**
 * What one rollUpBots did: bots kept or first live (`kept`), deleted bots anonymized, deleted bots whose rows were
 * removed (the team's, and any never kept in bot_lifetimes), bot_days rows added, UTC days of events read, and through
 * when.
 */
export interface BotRollup { kept: number; anonymized: number; removed: number; added: number; days: number; through: string | null; caughtUp: boolean; eventDays: number; eventMaxDayMs: number }

/**
 * Keep bot_lifetimes and bot_days up to date, from app_bots, bot_versions and bot_events: each watcher round, on the
 * node holding its lease (src/ops/watcher.ts), in the background. First new bots and first-live times (KEEP_LIFETIMES),
 * and a kept bot whose app_bots row is gone without Bots.remove (a bot whose making failed) marked deleted. Then every
 * deleted bot's rows anonymized, or removed for the team's (`team`, OPS_MCP_USERS, and pw_ accounts: TEAM_SQL):
 * anonymizeDeletedBots. Then bot_events from where the last rollup got (BOT_ROLLUP_KEY, less ROLLUP_MARGIN_MS) to now,
 * a UTC day at a time through bot_events_at (BOT_DAYS_SQL), each day's progress kept as it goes: the first rollup after
 * this release reads back to the first event (the backfill, `maxDays` days a call, resumed by the next), and each one
 * after it the last few minutes. Every write is insert-or-nothing, under lockBotDays, so a rollup run twice, or on two
 * nodes at once in a lease handover, writes the same rows. A bot deleted between rollups keeps its days: Bots.remove
 * keeps them first (keepDeletedBot), and the next rollup anonymizes them. `signal` stops it between days, its progress
 * kept. The same background round maintains the dashboard event aggregates (rollUpEventDays); its separate
 * coverage rows make that backfill resumable without resetting bot_days history. Every window in the round (the days
 * read, the deleted bots' last days, and rollUpEventDays's) is worked out from one moment, `now`: the database's clock
 * as the round starts, unless given (tests give a fixed one).
 */
export async function rollUpBots(db: Db, options: { team?: string[]; maxDays?: number; signal?: AbortSignal; now?: Date } = {}): Promise<BotRollup> {
  const { rows: [clock] } = await db.query<{ now: Date; state: string | null; first: Date | null }>(
    "select now() as now, (select value from ops_state where key = $1) as state, (select min(at) from bot_events) as first", [BOT_ROLLUP_KEY]);
  const now = options.now ?? clock.now;
  const kept = await transaction(db, async sql => {
    await lockBotDays(sql);
    const { rowCount } = await sql.query(KEEP_LIFETIMES);
    await sql.query("update bot_lifetimes l set deleted_at = now() where l.deleted_at is null and not exists (select 1 from app_bots b where b.bot = l.bot)");
    return rowCount ?? 0;
  });
  const { anonymized, removed } = await anonymizeDeletedBots(db, options.team ?? [], now);
  const saved = clock.state ? Date.parse((JSON.parse(clock.state) as { at?: string }).at ?? "") : NaN;
  let from = Number.isFinite(saved) ? new Date(saved - ROLLUP_MARGIN_MS) : clock.first ?? now;
  let added = 0, days = 0, through: string | null = Number.isFinite(saved) ? new Date(saved).toISOString() : null;
  while (from < now && days < (options.maxDays ?? ROLLUP_MAX_DAYS) && !options.signal?.aborted) {
    const midnight = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + 1);
    const to = new Date(Math.min(midnight, now.getTime()));
    added += await transaction(db, async sql => {
      await lockBotDays(sql);
      const { rowCount } = await sql.query(`insert into bot_days (bot, owner, day) ${BOT_DAYS_SQL("e.at >= $1 and e.at < $2")} on conflict do nothing`, [from, to]);
      return rowCount ?? 0;
    });
    days++;
    through = to.toISOString();
    await db.query("insert into ops_state (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value, updated_at = now()",
      [BOT_ROLLUP_KEY, JSON.stringify({ at: through })]);
    from = to;
  }
  const events = await rollUpEventDays(db, { maxDays: options.maxDays, signal: options.signal, now });
  return { kept, anonymized, removed, added, days, through, caughtUp: from >= now, eventDays: events.refreshed, eventMaxDayMs: events.maxDayMs };
}

/**
 * A deleted bot's kept rows anonymized, as the privacy policy has it (deleting a bot deletes its data): every
 * bot_lifetimes row marked deleted that still holds an owner, once its app_bots row is gone (Bots.remove is over: its
 * events went before it, so nothing can read the bot again), one bot a transaction. The team's (TEAM_SQL with `team`)
 * are deleted, bot_days and all. An outside bot's get a random id (`gone_` and 16 random hex, from crypto: nothing
 * made from the bot's), in bot_days too, no owner, and its times cut to their UTC day, so neither its id, its owner
 * nor a time leads back to it; the days it was used and the day it went live stay, for retention. A bot's id is random
 * too (`b` and 16 hex, Bots.create) and never made again, so no later bot takes the old one's place. First, the days of
 * a bot gone with no bot_lifetimes row at all go (one made after a round kept lives and deleted before the next by a
 * node from before this release, which has no keepDeletedBot): only its last days can be such, so two days are read.
 */
async function anonymizeDeletedBots(db: Db, team: string[], now: Date): Promise<{ anonymized: number; removed: number }> {
  const orphans = await transaction(db, async sql => {
    await lockBotDays(sql);
    const { rows } = await sql.query<{ bot: string }>(`
      delete from bot_days d where d.day >= ($1::timestamptz at time zone 'utc')::date - 2 and d.owner is not null
        and not exists (select 1 from app_bots b where b.bot = d.bot) and not exists (select 1 from bot_lifetimes l where l.bot = d.bot)
      returning d.bot`, [now]);
    return new Set(rows.map(row => row.bot)).size;
  });
  const deleted = "l.deleted_at is not null and l.owner is not null and not exists (select 1 from app_bots b where b.bot = l.bot)";
  const { rows } = await db.query<{ bot: string }>(`select l.bot from bot_lifetimes l where ${deleted}`);
  let anonymized = 0, removed = orphans;
  for (const { bot } of rows) {
    await transaction(db, async sql => {
      await lockBotDays(sql);
      const { rows: [kept] } = await sql.query<{ team: boolean }>(`select ${TEAM_SQL("l.owner")} as team from bot_lifetimes l where l.bot = $2 and ${deleted} for update`, [team, bot]);
      if (!kept) return;
      // A node from before the event-rollup release may have deleted the raw history without its aggregates.
      // Keep genuine orphan events (no app_bots row) in the event figures, as the raw queries do.
      if (!(await sql.query("select 1 from bot_events where bot = $1 limit 1", [bot])).rowCount) await deleteEventRollups(sql, bot);
      if (kept.team) {
        await sql.query("delete from bot_days where bot = $1", [bot]);
        await sql.query("delete from bot_lifetimes where bot = $1", [bot]);
        removed++;
        return;
      }
      const id = `gone_${randomBytes(8).toString("hex")}`;
      await sql.query("update bot_days set bot = $2, owner = null where bot = $1", [bot, id]);
      await sql.query(`
        update bot_lifetimes set bot = $2, owner = null, created_at = date_trunc('day', created_at, 'UTC'),
          first_live_at = date_trunc('day', first_live_at, 'UTC'), deleted_at = date_trunc('day', deleted_at, 'UTC')
        where bot = $1`, [bot, id]);
      anonymized++;
    });
  }
  return { anonymized, removed };
}

/**
 * Before a bot is deleted (Bots.remove, before its events and versions go): every day it was in use (from its own
 * events, by bot_events_bot: the days no rollup has read yet too), and its life marked deleted, with its owner, made and
 * first-live times when no rollup kept it yet. They keep its id and owner until the next rollup anonymizes them (one
 * watcher round, about 5 minutes; the team's are removed then). One transaction: should it fail, the delete fails, and
 * deleting it again keeps them again.
 */
export async function keepDeletedBot(db: Db, bot: string): Promise<void> {
  await transaction(db, async sql => {
    await lockBotDays(sql);
    await sql.query(`
      insert into bot_lifetimes (bot, owner, created_at, first_live_at, deleted_at)
      select b.bot, b.owner, b.created_at, (select min(v.created_at) from bot_versions v where v.bot = b.bot), now() from app_bots b where b.bot = $1
      on conflict (bot) do update set first_live_at = coalesce(bot_lifetimes.first_live_at, excluded.first_live_at), deleted_at = excluded.deleted_at`, [bot]);
    await sql.query(`insert into bot_days (bot, owner, day) ${BOT_DAYS_SQL("e.bot = $1")} on conflict do nothing`, [bot]);
  });
}
