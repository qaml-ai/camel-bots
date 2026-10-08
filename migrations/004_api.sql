-- The web API's tables (src/api):
--   users: people who signed in with Discord.
--   sessions: a signed-in browser (the cookie carries its id, signed); the user's Discord tokens, encrypted.
--   oauth_states: a sign-in in progress (its PKCE verifier), for ten minutes.
--   app_bots: what the web app adds to a bot (discord_bots holds its Discord profile): its owner, emoji, pause, and
--     the generation of its preview database (a reset starts a new one).
--   bot_files: each bot's draft sources (what the builder edits; a release bundles them into a version).
--   bot_channels: names of the channels bots are bound to, as Discord said when they were bound.

create table users (
  id text primary key,
  name text not null,
  avatar_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table sessions (
  id text primary key,
  user_id text not null references users (id) on delete cascade,
  -- AES-256-GCM under a key derived from SESSION_SECRET: iv, tag and ciphertext, base64.
  discord_tokens text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index sessions_user on sessions (user_id);
create index sessions_expires on sessions (expires_at);

create table oauth_states (
  state text primary key,
  verifier text not null,
  created_at timestamptz not null default now()
);

create table app_bots (
  bot text primary key,
  owner text not null references users (id),
  avatar_emoji text not null default '🤖',
  paused boolean not null default false,
  preview_generation integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index app_bots_owner on app_bots (owner);

create table bot_files (
  bot text not null references app_bots (bot) on delete cascade,
  path text not null,
  content text not null,
  updated_at timestamptz not null default now(),
  primary key (bot, path)
);

create table bot_channels (
  channel text primary key,
  guild text not null,
  name text not null,
  updated_at timestamptz not null default now()
);
