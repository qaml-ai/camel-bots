-- Schedules and alarms in previews (src/app/preview-schedules.ts): what a preview's ctx.schedule.every and .at set,
-- kept apart from the live bot's (bot_schedules), per test data generation, with which code and who set them. They
-- never fire the live bot. The test channel lists them (and the manifest's) to fire by hand; an alarm due within 15
-- minutes of being set goes off by itself when due, once.

create table preview_schedules (
  bot text not null references app_bots (bot) on delete cascade,
  generation integer not null,
  name text not null,
  source text not null check (source in ('dynamic', 'alarm')),
  cron text,
  interval_ms bigint,
  next_at timestamptz not null,
  data jsonb,
  code text not null check (code in ('saved', 'draft')),
  actor text not null check (actor in ('person', 'builder')),
  created_at timestamptz not null default now(),
  primary key (bot, generation, name)
);
create index preview_schedules_due on preview_schedules (next_at) where source = 'alarm';
