-- One row per bot, SQLite cap, level (limit or warning) and UTC day: the first isolate or node to see a cap hit claims it
-- here, and only that one writes the `sqlite_cap_observed` ops event. Each isolate's own memory used to decide it, so
-- every cold isolate repeated the event (3,712 in 15 hours). Expand-only: a new table nothing else reads. Pruned with
-- ops_events.
create table if not exists cap_observed_days (
  bot text not null,
  cap text not null,
  level text not null default 'limit',
  day date not null,
  at timestamptz not null default now(),
  primary key (bot, cap, level, day)
);
create index if not exists cap_observed_days_day on cap_observed_days (day);
