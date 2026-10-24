-- Reference query before the dashboard performance rewrite. Keep this independent of the implementation.

    with members as (
      select l.bot as id, (l.first_live_at at time zone 'utc')::date as live, date_trunc('week', l.first_live_at at time zone 'utc')::date as cohort
      from bot_lifetimes l
      where l.first_live_at >= (date_trunc('week', (now() at time zone 'utc')::date::timestamp)::date - 7 * ($2::int - 1))::timestamp at time zone 'utc' and (l.owner is null or not (l.owner = any($1::text[]) or l.owner like 'pw\_%'))
    ),
    bot_days_now as (
    select bot, owner, day from bot_days where day >= (date_trunc('week', (now() at time zone 'utc')::date::timestamp)::date - 7 * ($2::int - 1))
    union all select * from (
  select e.bot, b.owner, (e.at at time zone 'utc')::date as day from bot_events e join app_bots b using (bot)
  where e.at >= (((now() at time zone 'utc')::date - 1)::timestamp at time zone 'utc') and (case when not e.ok then 'failed'
  when e.kind in ('agent', 'tool') then 'ai'
  when e.kind in ('command', 'interaction') or e.acted then 'used'
  when not e.acted and e.worked then 'quiet'
  when e.acted is null then 'untracked' else 'heard' end) in ('used', 'quiet') group by 1, 2, 3) live
  ),
    sizes as (select cohort, count(*)::int as size, min(live) as first_live, max(live) as last_live from members group by cohort),
    cells as (
      select m.cohort, w.week, count(*) filter (where m.live + 7 * w.week <= (now() at time zone 'utc')::date)::int as reached
      from members m cross join generate_series(0, $2::int - 1) w (week) group by 1, 2
    ),
    active as (
      select m.cohort, (d.day - m.live) / 7 as week, count(distinct m.id)::int as n
      from members m join bot_days_now d on d.bot = m.id and d.day >= m.live and d.day < m.live + 7 * $2::int
      group by 1, 2
    ),
    tracked as (select (max(applied_at) at time zone 'utc')::date as day from schema_migrations where name = any($3::text[]))
    select to_char(s.cohort, 'YYYY-MM-DD') as cohort, s.size, c.week, c.reached, coalesce(a.n, 0) as active,
      s.last_live + 7 * (c.week + 1) <= (now() at time zone 'utc')::date as complete, coalesce(s.first_live + 7 * c.week <= t.day, false) as minimum
    from sizes s join cells c using (cohort) left join active a using (cohort, week) cross join tracked t
    where c.reached > 0
    order by s.cohort, c.week
