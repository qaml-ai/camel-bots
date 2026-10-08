-- The node's tables (src/app):
--   app_nodes: where each node takes internal requests (events forwarded to a bot's owner).
--   bot_versions, bot_releases: each bot's immutable versions, and the one it runs.
--   bot_schedules: what the scheduler fires, from released manifests and from ctx.schedule.
--   bot_events, bot_logs: what each event did, and its logs (the newest LOGS_PER_BOT per bot, src/app/dispatcher.ts).
--   bot_ai_spend: each bot's camelRun spend per UTC day, against its daily cap.

create table app_nodes (
  node text primary key,
  url text not null,
  updated_at timestamptz not null default now()
);
create table bot_versions (
  bot text not null,
  version integer not null,
  script text not null,
  manifest jsonb not null,
  created_at timestamptz not null default now(),
  primary key (bot, version)
);
create table bot_releases (
  bot text primary key,
  version integer not null,
  released_at timestamptz not null default now(),
  foreign key (bot, version) references bot_versions (bot, version)
);
create table bot_schedules (
  bot text not null,
  name text not null,
  source text not null check (source in ('manifest', 'dynamic')),
  cron text,
  interval_ms bigint,
  next_at timestamptz not null,
  primary key (bot, name),
  check ((cron is null) <> (interval_ms is null))
);
create index bot_schedules_due on bot_schedules (next_at);
create table bot_events (
  id bigserial primary key,
  bot text not null,
  version integer not null,
  kind text not null,
  ok boolean not null,
  reason text,
  error text,
  wall_ms integer not null,
  cpu_ms integer,
  node text not null,
  at timestamptz not null default now()
);
create index bot_events_bot on bot_events (bot, id);
create table bot_logs (
  id bigserial primary key,
  bot text not null,
  event_id bigint not null,
  level text not null,
  message text not null,
  at timestamptz not null
);
create index bot_logs_bot on bot_logs (bot, id);
create table bot_ai_spend (
  bot text not null,
  day date not null,
  usd numeric not null default 0,
  primary key (bot, day)
);
