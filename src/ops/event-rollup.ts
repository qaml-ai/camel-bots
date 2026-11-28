import { transaction, type Db, type Sql } from '../db.ts';
import { isClickHouseReadsEnabled } from '../analytics/index.ts';
import { USAGE_SQL } from './queries.ts';
import { MEMBER_RETENTION_DAYS } from './events.ts';

/** Same lock as bot_days and deletion: never resurrect a deleted bot's aggregates. */
export const lockEventDays = (sql: Pick<Sql, "query">) => sql.query("select pg_advisory_xact_lock(hashtext('camel-bots-bot-days:' || coalesce(current_schema(), '')))");

/**
 * The watcher's resumable backfill, one day per transaction, newest missing days first. Refresh today and yesterday
 * each round; like bot_days allow five minutes for in-flight event inserts. Current-day readers overlay only the
 * unrolled tail. The coverage watermark and all aggregates share a snapshot and commit. Failure leaves the
 * prior coverage intact. No event-table write locks. Backfill reads at most maxDays days per watcher round.
 * People (ops_event_people) are kept for the whole UTC days within MEMBER_RETENTION_DAYS, never part of a day: the
 * dashboard decides a day's people by the day, so a day it can still show keeps the people its first second had.
 * Every window (which days, the five minutes, which days' people) is worked out from one moment, `now`: the database's
 * clock as this starts, unless given (rollUpBots gives its own; tests give a fixed one). Read again for each, a
 * rollup running across UTC midnight would pick its days on one date and their people on the next.
 *
 * When `CLICKHOUSE_READS=true`, ClickHouse Materialized Views maintain `ops_event_hours`, `ops_event_days`,
 * `ops_event_kind_hours`, and `ops_event_kind_days` natively in real time, so the heavy Postgres rollup grinding
 * and `VACUUM (ANALYZE)` are skipped.
 */
export async function rollUpEventDays(
  db: Db,
  options: { maxDays?: number; signal?: AbortSignal; now?: Date; clickhouseReads?: boolean } = {},
) {
  if (options.clickhouseReads ?? isClickHouseReadsEnabled(db)) {
    return { refreshed: 0, maxDayMs: 0, skipped: true as const };
  }
  const now = options.now ?? (await db.query<{ now: Date }>("select now() as now")).rows[0].now;
  const { rows: days } = await db.query<{ day: string; through: Date }>(`
    with clock as (select $2::timestamptz - interval '5 minutes' as stop),
    days as (select d::date as day, least((d::date + 1)::timestamp at time zone 'UTC', c.stop) as through
      from clock c cross join lateral generate_series(
        ((select min(at) from bot_events) at time zone 'UTC')::date, (c.stop at time zone 'UTC')::date, interval '1 day') d)
    select to_char(d.day, 'YYYY-MM-DD') as day, d.through from days d left join ops_event_days r using(day)
    left join ops_event_kind_days h using(day)
    where r.day is null or h.day is null or d.day >= ($2::timestamptz at time zone 'utc')::date - 1
    order by d.day desc limit $1`, [options.maxDays ?? 7, now]);
  let refreshed = 0, maxDayMs = 0;
  for (const { day, through } of days) {
    if (options.signal?.aborted) break;
    const start = performance.now();
    await transaction(db, async sql => {
      await lockEventDays(sql);
      await sql.query(`insert into ops_event_days(day,through) values ($1::date,$2)
        on conflict (day) do update set through=excluded.through where ops_event_days.through <> excluded.through`, [day,through]);
      await sql.query(`insert into ops_event_kind_days(day,through) values ($1::date,$2)
        on conflict (day) do update set through=excluded.through where ops_event_kind_days.through <> excluded.through`, [day,through]);
      // Events are immutable apart from member expiry and whole-bot deletion (handled below). Skip unchanged
      // aggregates on refresh, especially yesterday's: no full-day delete/reinsert churn every five minutes.
      // Materialize only this day's narrow projection once to compute hourly, daily and people rows
      // without retaining the wide raw events, or reevaluating the classifier for every output counter.
      await sql.query(`with events as materialized (
        select bot, kind, ${USAGE_SQL('e')} as usage, date_trunc('hour', at, 'UTC') as hour, user_id, at
        from bot_events e where at >= $1::date::timestamp at time zone 'UTC' and at < $2
      ), counts as (
        insert into ops_event_counts(day,bot,kind,usage,n)
        select $1::date,bot,kind,usage,count(*) from events group by bot,kind,usage
        on conflict (day,bot,kind,usage) do update set n=excluded.n where ops_event_counts.n <> excluded.n
      ), hours as (
        insert into ops_event_hours(day,hour,bot,usage,n)
        select $1::date,hour,bot,usage,count(*) from events group by hour,bot,usage
        on conflict (day,hour,bot,usage) do update set n=excluded.n where ops_event_hours.n <> excluded.n
      ), kind_hours as (
        insert into ops_event_kind_hours(day,hour,bot,kind,usage,n)
        select $1::date,hour,bot,kind,usage,count(*) from events group by hour,bot,kind,usage
        on conflict (day,hour,bot,kind,usage) do update set n=excluded.n where ops_event_kind_hours.n <> excluded.n
      )
      -- Members are kept as whole UTC days, as the dashboard shows them (Q.daily nulls a day by its UTC midnight,
      -- read in the reader's session timezone, which lands up to an hour before midnight across a DST change):
      -- a day the dashboard can still show keeps every person, from its first second, not only those after
      -- now - MEMBER_RETENTION_DAYS.
      insert into ops_event_people(day,bot,user_id,last_at)
      select $1::date,bot,user_id,max(at) from events
      where usage='used' and user_id is not null and $1::date >= ($3::timestamptz at time zone 'UTC')::date - ${MEMBER_RETENTION_DAYS}
      group by bot,user_id
      on conflict (day,bot,user_id) do update set last_at=excluded.last_at
        where ops_event_people.last_at <> excluded.last_at`,[day,through,now]);
    });
    maxDayMs = Math.max(maxDayMs, Math.round(performance.now() - start));
    refreshed++;
  }
  // A day's people go whole, a day at a time, as they were kept whole.
  await db.query(`delete from ops_event_people where day < ($1::timestamptz at time zone 'UTC')::date - ${MEMBER_RETENTION_DAYS}`, [now]);
  // Publish useful statistics after backfill and keep the covering people's index usable without heap reads.
  // Outside the day transactions: VACUUM never touches bot_events and does not block aggregate readers/writers.
  if (refreshed) await db.query('vacuum (analyze) ops_event_days, ops_event_counts, ops_event_hours, ops_event_people, ops_event_kind_days, ops_event_kind_hours');
  return { refreshed, maxDayMs };
}

/** Caller holds lockEventDays. Also used when a node from before this release deleted a bot. */
export async function deleteEventRollups(sql: Pick<Sql, "query">, bot: string): Promise<void> {
  await sql.query(`with counts as (delete from ops_event_counts where bot = $1),
    hours as (delete from ops_event_hours where bot = $1),
    kind_hours as (delete from ops_event_kind_hours where bot = $1)
    delete from ops_event_people where bot = $1`, [bot]);
}

/** Delete the raw history and its derived rows atomically, serialized with rollups. */
export async function deleteBotEventHistory(db: Db, bot: string): Promise<void> {
  await transaction(db, async sql => {
    await lockEventDays(sql);
    await deleteEventRollups(sql, bot);
    await sql.query("delete from bot_events where bot = $1", [bot]);
  });
}
