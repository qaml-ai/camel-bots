-- Per-server bot profiles on the shared camel app (src/discord/server-profiles.ts). Every camel bot in a server shares
-- one bot user there, so a server shows one look at a time: the profile of the first bot added there that has one (its
-- nick, avatar, banner and bio on the app's guild member, set with PATCH /guilds/{guild}/members/@me), else camel's own.
--   bot_profiles: a bot's profile, as its owner (or camel-builder for them) set it. set_by: who, for moderation.
--   discord_bindings.created_at: when a bot was first added to a server, which decides whose look it shows.
--   guild_bot_profiles: per server, what Discord shows now (applied_bot, applied: each field as applied, images by
--     hash), the last failure, and the queue: a row with due_at is applied then (seq goes up with each change, so a
--     change made during an apply isn't lost).

create table bot_profiles (
  bot text primary key references app_bots (bot) on delete cascade,
  display_name text,
  bio text,
  avatar bytea,
  avatar_type text,
  avatar_hash text,
  banner bytea,
  banner_type text,
  banner_hash text,
  set_by text not null,
  updated_at timestamptz not null default now()
);

alter table discord_bindings add column created_at timestamptz not null default now();

create table guild_bot_profiles (
  guild text primary key,
  applied_bot text,
  applied jsonb,
  applied_at timestamptz,
  error text,
  error_at timestamptz,
  attempts integer not null default 0,
  seq bigint not null default 0,
  due_at timestamptz
);
create index guild_bot_profiles_due on guild_bot_profiles (due_at) where due_at is not null;
