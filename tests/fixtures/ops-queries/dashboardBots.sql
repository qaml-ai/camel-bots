-- Reference query before the dashboard performance rewrite. Keep this independent of the implementation.

    with week as (
      select e.bot, count(*) filter (where u.usage in ('used', 'quiet'))::int as n, count(*) filter (where u.usage = 'quiet')::int as quiet,
        count(*) filter (where u.usage = 'failed')::int as failed, count(*) filter (where u.usage = 'heard')::int as heard,
        count(*) filter (where u.usage = 'untracked')::int as untracked,
        count(distinct e.user_id) filter (where u.usage = 'used')::int as people,
        count(distinct e.user_id) filter (where u.usage = 'used' and e.user_id <> o.owner)::int as others
      from bot_events e left join app_bots o using (bot) cross join lateral (select (case when not e.ok then 'failed'
  when e.kind in ('agent', 'tool') then 'ai'
  when e.kind in ('command', 'interaction') or e.acted then 'used'
  when not e.acted and e.worked then 'quiet'
  when e.acted is null then 'untracked' else 'heard' end) as usage) u
      where e.at > now() - interval '7 days' group by e.bot
    )
    select b.bot, d.name, b.owner, u.name as owner_name, (b.owner = any($1::text[]) or b.owner like 'pw\_%') as team, b.created_at, b.paused, b.banned_at,
      r.version as live_version, r.released_at, a.name as app_name,
      (select count(*)::int from discord_bindings g where g.bot = b.bot) as servers,
      coalesce(w.n, 0) as events_7d, coalesce(w.quiet, 0) as quiet_7d, coalesce(w.failed, 0) as failed_7d, coalesce(w.heard, 0) as heard_7d,
      coalesce(w.untracked, 0) as untracked_7d,
      coalesce(w.people, 0) as people_reached_7d, coalesce(w.others, 0) as people_reached_others_7d,
      (select e.at from bot_events e where e.bot = b.bot order by e.id desc limit 1) as last_event, sl.limits as safety_limits, sn.bytes as database_bytes
    from app_bots b left join discord_bots d using (bot) left join users u on u.id = b.owner left join bot_releases r using (bot)
      left join discord_apps a on a.application_id = d.app left join week w using (bot) left join bot_safety_limits sl using (bot) left join bot_snapshots sn using (bot)
    order by b.created_at desc
