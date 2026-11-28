-- 1. Support per-guild fan-out on manifest schedules (`scope`: 'bot' or 'guild').
alter table bot_schedules
  add column if not exists scope text not null default 'bot' check (scope in ('bot', 'guild'));

-- 2. Break up the hourly :17 thundering herd (`core:sweep`) by spreading existing rows
--    deterministically across minutes 0..59 per bot and staggering `next_at` accordingly.
update bot_schedules
set
  cron = (abs(hashtext(bot)) % 60)::text || ' * * * *',
  next_at = case
    when date_trunc('hour', next_at) + ((abs(hashtext(bot)) % 60) || ' minutes')::interval <= now()
      then date_trunc('hour', next_at) + ((abs(hashtext(bot)) % 60) || ' minutes')::interval + interval '1 hour'
    else date_trunc('hour', next_at) + ((abs(hashtext(bot)) % 60) || ' minutes')::interval
  end
where name = 'core:sweep' and cron = '17 * * * *';

-- 3. Backfill missing `v2_agent` for v2 builder_agents rows whose `agent` already holds an `agt_*` id.
update builder_agents
set v2_agent = agent
where runtime = 'v2' and v2_agent is null and agent like 'agt_%';
