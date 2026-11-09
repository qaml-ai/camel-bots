-- One-off repair: the alarms lost in the 2026-11-09 deploy of 202611091739_scoped_schedules.sql.
--
-- That migration changed bot_schedules' key to (bot, guild_key, name) while old nodes still ran
-- `on conflict (bot, name)`: from 18:09:47 to 18:12:20 UTC every ctx.schedule.at and ctx.schedule.every failed with
-- "there is no unique or exclusion constraint matching the ON CONFLICT specification". A failed alarm is deleted once
-- its handler has run, so an alarm whose handler sets the next one (a chain) ended there: 56 failed events on 21 bots.
--
-- For each alarm (the captured event says `once`) that failed so and has no row now, one alarm row due in 10 minutes
-- (after this deploy's rollout, on nodes that keep an alarm whose handler fails on the platform's side), with the
-- data it was set with (bot_event_payloads keeps a failed event's payload 3 days: run by 2026-11-12 18:00 UTC, or
-- nothing is found and nothing is done). Its handler runs once more and sets what it sets.
--   - A name that has a row is left as it is: a manifest's schedule, one set with `every`, or an alarm the bot or its
--     owner has set again since. Nothing is overwritten.
--   - Those events came from nodes older than per-server schedules: their alarms are in the shared namespace (guild null).
--   - Only bots that still exist and have a released version.
--   - Running it twice does nothing the second time (the rows are there); schema_migrations runs it once anyway.
-- Each row put back is an ops_events row (alarm_repaired), which the node that ran this logs (src/app/schedules.ts,
-- reportAlarmRepair).
with lost as (
  select distinct on (e.bot, e.name) e.bot, e.name, p.payload->'data' as data
  from bot_events e
  join bot_event_payloads p on p.event_id = e.id
  where e.kind = 'schedule' and not e.ok
    and e.error like '%ON CONFLICT specification%'
    and e.at >= timestamptz '2026-11-09 18:05:00+00' and e.at < timestamptz '2026-11-09 18:15:00+00'
    and e.name is not null
    and p.payload->>'once' = 'true'
  order by e.bot, e.name, e.id desc
), put_back as (
  insert into bot_schedules (bot, name, source, next_at, fire_at, data, guild)
  select l.bot, l.name, 'alarm', now() + interval '10 minutes', now() + interval '10 minutes', nullif(l.data, 'null'::jsonb), null
  from lost l
  join app_bots b on b.bot = l.bot
  join bot_releases r on r.bot = l.bot
  where not exists (select 1 from bot_schedules s where s.bot = l.bot and s.guild_key = '' and s.name = l.name)
  on conflict do nothing
  returning bot, name
)
insert into ops_events (kind, subject, detail)
select 'alarm_repaired', bot, jsonb_build_object('name', name, 'repair', '2026-11-09') from put_back;
