-- Dashboard aggregates. Filled by the watcher's rollUpEventDays, one UTC day per transaction, newest first.
-- No raw-table ALTER, index build, trigger, or backfill in this migration. bot_events_at already exists (035).
-- A coverage row and its counts commit together. Until then readers use that day's raw events.
-- These counts follow the raw events' deletion semantics, not bot_days' anonymized retention semantics.
create table ops_event_days (
  day date primary key,
  through timestamptz not null
);
create table ops_event_counts (
  day date not null references ops_event_days(day) on delete cascade,
  bot text not null,
  kind text not null,
  usage text not null,
  n bigint not null,
  primary key (day, bot, kind, usage)
);
create index ops_event_counts_bot on ops_event_counts(bot);
-- Only needed for the first partial day of a rolling seven-day window.
create table ops_event_hours (
  day date not null references ops_event_days(day) on delete cascade,
  hour timestamptz not null,
  bot text not null,
  usage text not null,
  n bigint not null,
  primary key (day, hour, bot, usage)
);
create index ops_event_hours_bot on ops_event_hours(bot);
-- Exact distinct people across bots and days. last_at also answers the rolling window's partial first day.
-- No names; removed on bot deletion and after the raw events' 90-day member retention.
create table ops_event_people (
  day date not null references ops_event_days(day) on delete cascade,
  bot text not null,
  user_id text not null,
  last_at timestamptz not null,
  -- Daily distinct people stream in user order; no sort of the entire history.
  primary key (day, user_id, bot) include (last_at)
);
create index ops_event_people_bot on ops_event_people(bot);
