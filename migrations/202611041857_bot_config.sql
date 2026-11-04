-- Runtime settings are independent of code releases and bot SQLite data.
create table bot_config (
  bot text not null references app_bots(bot) on delete cascade,
  scope text not null default 'live',
  overrides jsonb not null default '{}',
  revision integer not null default 0,
  primary key (bot, scope)
);
create table bot_config_audit (
  id bigserial primary key,
  bot text not null references app_bots(bot) on delete cascade,
  scope text not null,
  revision integer not null,
  schema_version text not null,
  actor text not null,
  old_values jsonb not null,
  new_values jsonb not null,
  changed_keys text[] not null,
  at timestamptz not null default now(),
  unique (bot, scope, revision)
);
