-- Additive: no changes or backfill under a lock on existing event tables.
-- Separate coverage lets hourly readers use raw events while existing days are refilled.
create table ops_event_kind_days (
  day date primary key references ops_event_days(day) on delete cascade,
  through timestamptz not null
);
create table ops_event_kind_hours (
  day date not null references ops_event_kind_days(day) on delete cascade,
  hour timestamptz not null,
  bot text not null,
  kind text not null,
  usage text not null,
  n bigint not null,
  primary key (day, hour, bot, kind, usage)
);
create index ops_event_kind_hours_bot on ops_event_kind_hours(bot);
