-- Reference query before the dashboard performance rewrite. Keep this independent of the implementation.

    with week as (
      select e.bot, count(*) filter (where u.usage in ('used', 'quiet'))::int as n, count(*) filter (where u.usage = 'quiet')::int as quiet,
        count(*) filter (where u.usage = 'failed')::int as failed, count(*) filter (where u.usage = 'heard')::int as heard,
        count(*) filter (where u.usage = 'untracked')::int as untracked
      from bot_events e cross join lateral (select (case when not e.ok then 'failed'
  when e.kind in ('agent', 'tool') then 'ai'
  when e.kind in ('command', 'interaction') or e.acted then 'used'
  when not e.acted and e.worked then 'quiet'
  when e.acted is null then 'untracked' else 'heard' end) as usage) u
      where e.at > now() - interval '7 days' group by e.bot
    ),
    reached as (
      select b.owner, count(distinct e.user_id)::int as people from bot_events e join app_bots b using (bot)
      where e.at > now() - interval '7 days' and e.user_id is not null and (case when not e.ok then 'failed'
  when e.kind in ('agent', 'tool') then 'ai'
  when e.kind in ('command', 'interaction') or e.acted then 'used'
  when not e.acted and e.worked then 'quiet'
  when e.acted is null then 'untracked' else 'heard' end) = 'used' group by b.owner
    ),
    builder as (
      select owner, sum(messages)::int as total,
        coalesce(sum(messages) filter (where day > (now() at time zone 'utc')::date - 7), 0)::int as d7,
        coalesce(sum(messages) filter (where day > (now() at time zone 'utc')::date - 14), 0)::int as d14,
        coalesce(sum(messages) filter (where day > (now() at time zone 'utc')::date - 30), 0)::int as d30,
        to_char(min(day), 'YYYY-MM-DD') as first_day, to_char(max(day), 'YYYY-MM-DD') as last_day
      from builder_daily group by owner
    ),
    active as (select owner, count(*)::int as days from user_days where day > (now() at time zone 'utc')::date - 30 group by owner),
    dms as (select owner, count(*)::int as n from builder_dm_turns group by owner),
    versions as (select b.owner, min(v.created_at) as first_at, count(*)::int as n from bot_versions v join app_bots b using (bot) group by b.owner)
    select u.id, u.name, u.created_at, u.signup_ref, coalesce(nullif(u.signup_ref, ''), (
    select case when lower(f.client_name) like '%chatgpt%' then 'chatgpt' when lower(f.client_name) like '%codex%' then 'codex' else 'mcp' end
    from (select g.client_name, g.created_at from mcp_grants g where g.owner = u.id and g.resource = 'bots' order by g.created_at limit 1) f
    where f.created_at <= u.created_at + interval '1 hour'),
  case when u.username is null and u.created_at >= '2026-10-13 22:00:00+00' then 'discord-dm' end, 'direct') as source, (u.id = any($1::text[]) or u.id like 'pw\_%') as team, u.last_seen_at,
      (select max(s.created_at) from sessions s where s.user_id = u.id) as last_signin,
      (select count(*)::int from app_bots b where b.owner = u.id) as bots,
      (select count(*)::int from app_bots b join bot_releases r using (bot) where b.owner = u.id) as live_bots,
      (select coalesce(sum(w.n), 0)::int from app_bots b join week w using (bot) where b.owner = u.id) as events_7d,
      (select coalesce(sum(w.quiet), 0)::int from app_bots b join week w using (bot) where b.owner = u.id) as quiet_7d,
      (select coalesce(sum(w.failed), 0)::int from app_bots b join week w using (bot) where b.owner = u.id) as failed_7d,
      (select coalesce(sum(w.heard), 0)::int from app_bots b join week w using (bot) where b.owner = u.id) as heard_7d,
      (select coalesce(sum(w.untracked), 0)::int from app_bots b join week w using (bot) where b.owner = u.id) as untracked_7d,
      coalesce(p.people, 0) as people_reached_7d,
      (select max(last.at) from app_bots b cross join lateral (select e.at from bot_events e where e.bot = b.bot order by e.id desc limit 1) last where b.owner = u.id) as last_bot_event,
      (select coalesce(json_agg(json_build_object('name', a.name, 'status', a.status) order by a.created_at), '[]') from discord_apps a where a.owner = u.id) as own_apps,
      coalesce(dm.n, 0) as dm_turns, coalesce(bd.d14, 0) as builder_turns_14d,
      coalesce(bd.total, 0) as builder_messages_total, coalesce(bd.d7, 0) as builder_messages_7d, coalesce(bd.d30, 0) as builder_messages_30d,
      bd.first_day as first_builder_message_day, bd.last_day as last_builder_message_day, coalesce(ac.days, 0) as active_days_30d,
      ve.first_at as first_live_at, coalesce(ve.n, 0) as versions_published,
      u.app_booted_at, u.country, u.locale, u.banned_at,
      (select t.via from terms_agreements t where t.user_id = u.id order by t.agreed_at limit 1) as terms_via,
      -- A grant is deleted when it is revoked (or a refresh token is used twice): then its first message's day.
      coalesce((select min(g.created_at) from mcp_grants g where g.owner = u.id and g.resource = 'bots'),
        (select min(d.day)::timestamptz from builder_daily d where d.owner = u.id and d.source = 'mcp')) as mcp_connected_at,
      (select coalesce(array_agg(distinct d.source order by d.source), '{}') from builder_daily d where d.owner = u.id) as builder_sources
    from users u left join reached p on p.owner = u.id left join builder bd on bd.owner = u.id left join active ac on ac.owner = u.id
      left join dms dm on dm.owner = u.id left join versions ve on ve.owner = u.id
    order by u.created_at desc
