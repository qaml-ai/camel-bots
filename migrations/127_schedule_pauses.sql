-- Automatic schedule pauses survive schedule replacement and process restarts. A resume keeps its time so old
-- failures do not immediately pause it again. A release clears every pause, including dynamic schedules.
create table bot_schedule_pauses (
  bot text not null references discord_bots(bot) on delete cascade,
  name text not null,
  reason text not null,
  signature text not null,
  failures integer not null,
  paused_at timestamptz not null default now(),
  resumed_at timestamptz,
  primary key (bot, name)
);
alter table permission_notices add column kind text not null default 'missing_permissions', add column incident text;
create unique index permission_notices_incident on permission_notices (bot, kind, incident, via) where incident is not null;
create index permission_notices_owner on permission_notices (user_id, at);
