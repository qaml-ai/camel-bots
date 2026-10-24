-- Reference query before the dashboard performance rewrite. Keep this independent of the implementation.

    with span as (select d::date as day from generate_series(((now() at time zone 'utc')::date - ($2::int - 1)), (now() at time zone 'utc')::date, interval '1 day') d),
    team_bots as (select bot from app_bots b where (b.owner = any($1::text[]) or b.owner like 'pw\_%')),
    signups as (
      select (u.created_at at time zone 'utc')::date as day, count(*)::int as n from users u
      where u.created_at >= (((now() at time zone 'utc')::date - ($2::int - 1))::timestamp at time zone 'utc') and not (u.id = any($1::text[]) or u.id like 'pw\_%') group by 1
    ),
    builders as (
      select d.day, count(distinct d.owner)::int as owners, sum(d.messages)::int as messages from builder_daily d
      where d.day >= ((now() at time zone 'utc')::date - ($2::int - 1)) and not (d.owner = any($1::text[]) or d.owner like 'pw\_%') group by 1
    ),
    active as (select a.day, count(*)::int as n from user_days a where a.day >= ((now() at time zone 'utc')::date - ($2::int - 1)) and not (a.owner = any($1::text[]) or a.owner like 'pw\_%') group by 1),
    created as (
      select (b.created_at at time zone 'utc')::date as day, count(*)::int as n from app_bots b
      where b.created_at >= (((now() at time zone 'utc')::date - ($2::int - 1))::timestamp at time zone 'utc') and not (b.owner = any($1::text[]) or b.owner like 'pw\_%') group by 1
    ),
    first_live as (
      select (f.at at time zone 'utc')::date as day, count(*)::int as n
      from (select v.bot, min(v.created_at) as at from bot_versions v where v.bot not in (select bot from team_bots) group by v.bot) f
      where f.at >= (((now() at time zone 'utc')::date - ($2::int - 1))::timestamp at time zone 'utc') group by 1
    ),
    versions as (
      select (v.created_at at time zone 'utc')::date as day, count(*)::int as n from bot_versions v
      where v.created_at >= (((now() at time zone 'utc')::date - ($2::int - 1))::timestamp at time zone 'utc') and v.bot not in (select bot from team_bots) group by 1
    )
    select to_char(s.day, 'YYYY-MM-DD') as day, coalesce(su.n, 0) as signups, coalesce(bu.owners, 0) as builders_active,
      coalesce(bu.messages, 0) as builder_messages, coalesce(ac.n, 0) as active_users, coalesce(cr.n, 0) as bots_created,
      coalesce(fl.n, 0) as bots_first_live, coalesce(ve.n, 0) as versions_published, ev.bots_active, ev.events, ev.failed_events,
      -- Members are kept 90 days (forgetEventMembers): a day before that has no people reached to count.
      case when s.day::timestamp at time zone 'utc' < now() - interval '90 days' then null else ev.people_reached end as people_reached,
      ev.quiet, ev.heard, ev.ai, ev.untracked_events
    from span s left join signups su using (day) left join builders bu using (day) left join active ac using (day)
      left join created cr using (day) left join first_live fl using (day) left join versions ve using (day)
      cross join lateral (
        -- One row per bot (by_person 0) and one per person (1) that day; n counts its used events, quiet ones included,
        -- and seen the visible ones alone (people reached).
        select coalesce(sum(g.n) filter (where g.by_person = 0), 0)::int as events, coalesce(sum(g.failed) filter (where g.by_person = 0), 0)::int as failed_events,
          coalesce(sum(g.quiet) filter (where g.by_person = 0), 0)::int as quiet, coalesce(sum(g.heard) filter (where g.by_person = 0), 0)::int as heard,
          coalesce(sum(g.ai) filter (where g.by_person = 0), 0)::int as ai, coalesce(sum(g.untracked) filter (where g.by_person = 0), 0)::int as untracked_events,
          (count(*) filter (where g.by_person = 0 and g.n > 0))::int as bots_active, (count(g.user_id) filter (where g.by_person = 1 and g.seen > 0))::int as people_reached
        from (
          select e.bot, e.user_id, grouping(e.bot) as by_person, count(*) filter (where u.usage in ('used', 'quiet')) as n,
            count(*) filter (where u.usage = 'used') as seen, count(*) filter (where u.usage = 'quiet') as quiet, count(*) filter (where u.usage = 'failed') as failed,
            count(*) filter (where u.usage = 'heard') as heard, count(*) filter (where u.usage = 'ai') as ai, count(*) filter (where u.usage = 'untracked') as untracked
          from bot_events e cross join lateral (select (case when not e.ok then 'failed'
  when e.kind in ('agent', 'tool') then 'ai'
  when e.kind in ('command', 'interaction') or e.acted then 'used'
  when not e.acted and e.worked then 'quiet'
  when e.acted is null then 'untracked' else 'heard' end) as usage) u
          where e.at >= s.day::timestamp at time zone 'utc' and e.at < (s.day + 1)::timestamp at time zone 'utc' and e.bot not in (select bot from team_bots)
          group by grouping sets ((e.bot), (e.user_id))
        ) g
      ) ev
    order by s.day
