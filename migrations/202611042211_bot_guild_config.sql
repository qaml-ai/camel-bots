-- Per-server overrides are separate so older nodes keep treating bot_config as the bot-wide fallback.
create table bot_guild_config (
  bot text not null references app_bots(bot) on delete cascade,
  scope text not null,
  guild text not null,
  overrides jsonb not null default '{}',
  revision integer not null default 0,
  primary key (bot, scope, guild)
);
create table bot_guild_config_audit (
  id bigserial primary key,
  bot text not null references app_bots(bot) on delete cascade,
  scope text not null,
  guild text not null,
  revision integer not null,
  base_revision integer not null,
  schema_version text not null,
  actor text not null,
  old_values jsonb not null,
  new_values jsonb not null,
  changed_keys text[] not null,
  at timestamptz not null default now(),
  unique (bot, scope, guild, revision)
);
