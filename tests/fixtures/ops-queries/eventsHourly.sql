-- Reference query before the dashboard performance rewrite. Keep this independent of the implementation.

    select date_trunc('day', e.at, 'UTC') as hour, e.kind, coalesce((b.owner = any($1::text[]) or b.owner like 'pw\_%'), false) as team,
      count(*) filter (where e.ok)::int as ok, count(*) filter (where not e.ok)::int as failed,
      count(*) filter (where u.usage = 'used')::int as used, count(*) filter (where u.usage = 'quiet')::int as quiet,
      count(*) filter (where u.usage = 'ai')::int as ai, count(*) filter (where u.usage = 'heard')::int as heard,
      count(*) filter (where u.usage = 'untracked')::int as untracked
    from bot_events e left join app_bots b using (bot) cross join lateral (select (case when not e.ok then 'failed'
  when e.kind in ('agent', 'tool') then 'ai'
  when e.kind in ('command', 'interaction') or e.acted then 'used'
  when not e.acted and e.worked then 'quiet'
  when e.acted is null then 'untracked' else 'heard' end) as usage) u
    where e.at >= date_trunc('day', now(), 'UTC') - make_interval(hours => 24 * ($2 - 1))
    group by 1, 2, 3 order by 1, 2, 3
