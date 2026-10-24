-- Reference query before the dashboard performance rewrite. Keep this independent of the implementation.

    with calendar as (select d::date as day from generate_series(((now() at time zone 'utc')::date - ($2::int - 1)) - 29, (now() at time zone 'utc')::date, interval '1 day') d),
    bot_days_now as (
    select bot, owner, day from bot_days where day >= ((now() at time zone 'utc')::date - ($2::int - 1)) - 29
    union all select * from (
  select e.bot, b.owner, (e.at at time zone 'utc')::date as day from bot_events e join app_bots b using (bot)
  where e.at >= (((now() at time zone 'utc')::date - 1)::timestamp at time zone 'utc') and (case when not e.ok then 'failed'
  when e.kind in ('agent', 'tool') then 'ai'
  when e.kind in ('command', 'interaction') or e.acted then 'used'
  when not e.acted and e.worked then 'quiet'
  when e.acted is null then 'untracked' else 'heard' end) in ('used', 'quiet') group by 1, 2, 3) live
  ),

  builders_days as (select distinct id, day from (select d.owner as id, d.day from builder_daily d where d.day >= ((now() at time zone 'utc')::date - ($2::int - 1)) - 29 and not (d.owner = any($1::text[]) or d.owner like 'pw\_%')) a),
  builders_first as (select d.id, least(min(d.day), (select min(f.day) from builder_daily f where f.owner = d.id)) as day from builders_days d group by d.id),
  builders_gaps as (
    select day, least(next - day, 31) as gap, count(*) as n
    from (select day, lead(day) over (partition by id order by day) as next from builders_days) d group by 1, 2
  ),
  builders_marks as (
    select g.day as at, w.width, sum(g.n) as delta from builders_gaps g cross join (values (1), (7), (14), (30)) w (width) group by 1, 2
    union all select g.day + least(w.width, g.gap), w.width, -sum(g.n) from builders_gaps g cross join (values (1), (7), (14), (30)) w (width) group by 1, 2
    union all select f.day, 0, count(*) from builders_first f where f.day >= (select min(day) from calendar) group by 1
    union all select f.day + 7, 0, -count(*) from builders_first f where f.day >= (select min(day) from calendar) group by 1
  ),
  builders_held as (
    select c.day,
      sum(coalesce(sum(m.delta) filter (where m.width = 1), 0)) over days as n, sum(coalesce(sum(m.delta) filter (where m.width = 7), 0)) over days as n_7d,
      sum(coalesce(sum(m.delta) filter (where m.width = 14), 0)) over days as n_14d, sum(coalesce(sum(m.delta) filter (where m.width = 30), 0)) over days as n_30d,
      sum(coalesce(sum(m.delta) filter (where m.width = 0), 0)) over days as n_new
    from calendar c left join builders_marks m on m.at = c.day group by c.day window days as (order by c.day)
  ),
  builders as (
    select day, n::int, n_7d::int, n_30d::int, n_new::int, (n_7d + lag(n_7d, 7) over (order by day) - n_14d)::int as n_returning, (n_14d - n_7d)::int as n_lost
    from builders_held
  ),

  bots_days as (select distinct id, day from (select n.bot as id, n.day from bot_days_now n where (n.owner is null or not (n.owner = any($1::text[]) or n.owner like 'pw\_%'))) a),
  bots_first as (select d.id, least(min(d.day), (select min(f.day) from bot_days f where f.bot = d.id)) as day from bots_days d group by d.id),
  bots_gaps as (
    select day, least(next - day, 31) as gap, count(*) as n
    from (select day, lead(day) over (partition by id order by day) as next from bots_days) d group by 1, 2
  ),
  bots_marks as (
    select g.day as at, w.width, sum(g.n) as delta from bots_gaps g cross join (values (1), (7), (14), (30)) w (width) group by 1, 2
    union all select g.day + least(w.width, g.gap), w.width, -sum(g.n) from bots_gaps g cross join (values (1), (7), (14), (30)) w (width) group by 1, 2
    union all select f.day, 0, count(*) from bots_first f where f.day >= (select min(day) from calendar) group by 1
    union all select f.day + 7, 0, -count(*) from bots_first f where f.day >= (select min(day) from calendar) group by 1
  ),
  bots_held as (
    select c.day,
      sum(coalesce(sum(m.delta) filter (where m.width = 1), 0)) over days as n, sum(coalesce(sum(m.delta) filter (where m.width = 7), 0)) over days as n_7d,
      sum(coalesce(sum(m.delta) filter (where m.width = 14), 0)) over days as n_14d, sum(coalesce(sum(m.delta) filter (where m.width = 30), 0)) over days as n_30d,
      sum(coalesce(sum(m.delta) filter (where m.width = 0), 0)) over days as n_new
    from calendar c left join bots_marks m on m.at = c.day group by c.day window days as (order by c.day)
  ),
  bots as (
    select day, n::int, n_7d::int, n_30d::int, n_new::int, (n_7d + lag(n_7d, 7) over (order by day) - n_14d)::int as n_returning, (n_14d - n_7d)::int as n_lost
    from bots_held
  )
    select to_char(b.day, 'YYYY-MM-DD') as day,
      b.n as builders, b.n_7d as builders_7d, b.n_30d as builders_30d, b.n_new as builders_new, b.n_returning as builders_returning,
      b.n_7d - b.n_new - b.n_returning as builders_back, b.n_lost as builders_lost,
      t.n as bots, t.n_7d as bots_7d, t.n_30d as bots_30d, t.n_new as bots_new, t.n_returning as bots_returning,
      t.n_7d - t.n_new - t.n_returning as bots_back, t.n_lost as bots_lost
    from builders b join bots t using (day)
    where b.day >= ((now() at time zone 'utc')::date - ($2::int - 1))
    order by b.day
