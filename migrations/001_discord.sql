-- The Discord edge's directory (src/discord/pg-directory.ts): bots' Discord profiles and released manifests, their
-- guild and channel bindings, which bot sent which message, DM affinity, and the guilds the app is in.

create table discord_bots (
  bot text primary key,
  -- The bot's top-level slash command and the name messages address; unique per guild (checked under a guild lock).
  name text not null,
  description text,
  prefix text,
  -- The released version's manifest (null: no release).
  manifest jsonb,
  updated_at timestamptz not null default now()
);

create table discord_bindings (
  guild text not null,
  bot text not null references discord_bots (bot) on delete cascade,
  channels text[] not null default '{}',
  primary key (guild, bot)
);
create index discord_bindings_bot on discord_bindings (bot);

create table discord_sent (
  channel text not null,
  message text not null,
  bot text not null,
  sent_at timestamptz not null default now(),
  primary key (channel, message)
);
create index discord_sent_sent_at on discord_sent (sent_at);

create table discord_dm (
  user_id text primary key,
  bot text not null,
  updated_at timestamptz not null default now()
);

create table discord_guilds (
  guild text primary key,
  name text not null,
  installed boolean not null,
  updated_at timestamptz not null default now()
);
