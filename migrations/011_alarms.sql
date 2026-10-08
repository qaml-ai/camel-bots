-- One-time alarms (ctx.schedule.at) live in bot_schedules beside the repeating schedules, so a bot's schedules and
-- alarms share one namespace of names (src/app/schedules.ts):
--   source 'alarm': no cron or interval; fire_at is when it was set for, next_at when it is next claimable (fire_at,
--     then a claim's lease), claim the token of the claim the owner must match to run it, attempts its claims so far.
--   data: JSON (4 KB at most) delivered as the event's `data`, on alarms and on schedules a bot sets with `every`.
alter table bot_schedules add column data jsonb, add column fire_at timestamptz, add column claim text, add column attempts integer not null default 0;
alter table bot_schedules drop constraint bot_schedules_source_check;
alter table bot_schedules add constraint bot_schedules_source_check check (source in ('manifest', 'dynamic', 'alarm'));
alter table bot_schedules drop constraint bot_schedules_check;
alter table bot_schedules add constraint bot_schedules_spec_check check (
  case when source = 'alarm' then cron is null and interval_ms is null and fire_at is not null else (cron is null) <> (interval_ms is null) end);
