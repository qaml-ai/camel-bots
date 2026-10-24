import { USAGE_SQL } from './queries.ts';

/**
 * Shared counts and exact people from covered UTC days plus indexed, uncovered time spans. No request reads raw
 * completed days after backfill. A rolling window needs only its first partial hour from raw; the rest of that
 * first day comes from hourly counters. People use last_at, so duplicates across bots/days are still exact.
 * Integer generate_series gives the planner the actual span size (timestamp series estimates 1,000 rows and
 * triggers expensive JIT compilation). OFFSET 0 preserves a separate index range scan for each raw span.
 * Missing coverage deliberately falls back day by day during deployment/backfill. The current tail is normally
 * five to ten minutes. Since is a timestamptz expression; rolling uses the original strict `>` boundary.
 */
export function eventWindow(since: string, rolling = false, future = true) {
  const start = `((${since}) at time zone 'UTC')::date`;
  const midnight = `(d.day::timestamp at time zone 'UTC')`;
  const op = rolling ? '>' : '>=';
  return `event_span as (
    select ${start} + n as day, r.through
    from generate_series(0, (now() at time zone 'UTC')::date - ${start}) n
    left join ops_event_days r on r.day = ${start} + n
    where (r.day is null or r.through < (r.day + 1)::timestamp at time zone 'UTC'
      ${rolling ? `or r.day = ${start}` : ''})
      and ${start} + n >= least(((select min(at) from bot_events) at time zone 'UTC')::date,
        (now() at time zone 'UTC')::date)
  ),
  raw_events as materialized (
    select e.bot, e.kind, e.user_id, e.at, (e.at at time zone 'UTC')::date as day, ${USAGE_SQL('e')} as usage
    from event_span d cross join lateral (
      (select e.* from bot_events e
      where e.at >= greatest(${midnight}, coalesce(d.through, ${midnight})) and e.at ${op} ${since}
        and e.at < ${future ? "case when d.day = (now() at time zone 'UTC')::date then 'infinity'::timestamptz else (d.day + 1)::timestamp at time zone 'UTC' end" : "(d.day + 1)::timestamp at time zone 'UTC'"}
      offset 0)
      ${rolling ? `union all
      (select e.* from bot_events e where d.day = ${start} and d.through is not null and e.at > ${since}
        and e.at < least(date_trunc('hour', ${since}, 'UTC') + interval '1 hour', d.through) offset 0)` : ''}
    ) e
  ),
  event_counts as (
    select c.day, c.bot, c.kind, c.usage, c.n from ops_event_counts c
    where c.day >= ${start} ${rolling ? `and c.day > ${start}` : ''}
    ${rolling ? `union all
    select h.day, h.bot, '' as kind, h.usage, h.n from ops_event_hours h
    where h.day = ${start} and h.hour > date_trunc('hour', ${since}, 'UTC')` : ''}
    union all
    select day, bot, kind, usage, count(*) as n from raw_events group by day,bot,kind,usage
  ),
  live_people as materialized (
    select day, bot, user_id from raw_events where usage = 'used' and user_id is not null group by day, bot, user_id
  ),
  event_people as (
    select p.day, p.bot, p.user_id from ops_event_people p where p.day >= ${start} and p.last_at ${op} ${since}
    union all select day,bot,user_id from live_people
  )`;
}

/** Hourly charts preserve the exact start cutoff; only the first partial hour needs raw history. */
export function eventHourWindow(since: string) {
  const start = `((${since}) at time zone 'UTC')::date`;
  const midnight = `(d.day::timestamp at time zone 'UTC')`;
  return `hour_span as (
    select ${start} + n as day, r.through
    from generate_series(0, (now() at time zone 'UTC')::date - ${start}) n
    left join ops_event_kind_days r on r.day = ${start} + n
    where r.day is null or r.through < (r.day + 1)::timestamp at time zone 'UTC' or r.day = ${start}
  ),
  hour_counts as (
    select h.hour, h.bot, h.kind, h.usage, h.n from ops_event_kind_hours h
    where h.day >= ${start} and h.hour > date_trunc('hour', ${since}, 'UTC')
    union all
    select date_trunc('hour', e.at, 'UTC'), e.bot, e.kind, ${USAGE_SQL('e')}, count(*)
    from hour_span d cross join lateral (
      (select e.* from bot_events e
      where e.at >= greatest(${midnight}, coalesce(d.through, ${midnight}), ${since})
        and e.at < case when d.day = (now() at time zone 'UTC')::date then 'infinity'::timestamptz
          else (d.day + 1)::timestamp at time zone 'UTC' end offset 0)
      union all
      (select e.* from bot_events e where d.day = ${start} and d.through is not null
        and e.at >= ${since}
        and e.at < least(date_trunc('hour', ${since}, 'UTC') + interval '1 hour', d.through) offset 0)
    ) e group by 1,2,3,4
  )`;
}
