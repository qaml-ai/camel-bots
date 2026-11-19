-- Dashboard actions set commands and forms for one bot in one server. A binding's removal removes its settings.
-- A sequence keeps revisions distinct even after leave and rejoin: an old open form must never become current again.
set local lock_timeout = '5s';
create sequence bot_server_commands_revision as integer;
create table bot_server_commands (
  bot_id text not null references app_bots (bot) on delete cascade,
  guild_id text not null,
  commands jsonb not null default '[]',
  forms jsonb not null default '{}',
  revision integer not null default nextval('bot_server_commands_revision'),
  updated_at timestamptz not null default now(),
  updated_by text not null,
  synced_at timestamptz,
  sync_error text,
  primary key (bot_id, guild_id),
  foreign key (guild_id, bot_id) references discord_bindings (guild, bot) on delete cascade
);

-- Sliding-hour changes survive a leave/rejoin; deleting the bot removes them.
create table bot_server_command_changes (
  bot_id text not null references app_bots (bot) on delete cascade,
  guild_id text not null,
  at timestamptz not null default now()
);
create index bot_server_command_changes_recent on bot_server_command_changes (bot_id, guild_id, at);

-- Discord counts creates per app and server, including retries. Keep this across bot moves and removals.
create table server_command_name_attempts (
  app_id text not null,
  guild_id text not null,
  day date not null default (now() at time zone 'UTC')::date,
  names integer not null,
  primary key (app_id, guild_id, day)
);

-- Preview settings are separate from live ones and from each other, per test-data generation and server.
create table preview_server_commands (
  bot_id text not null references app_bots (bot) on delete cascade,
  generation integer not null,
  guild_id text not null,
  commands jsonb not null default '[]',
  forms jsonb not null default '{}',
  revision integer not null default nextval('bot_server_commands_revision'),
  primary key (bot_id, generation, guild_id)
);
