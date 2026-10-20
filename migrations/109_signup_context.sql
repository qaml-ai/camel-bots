-- Where a new account came from, beyond its link's ref (src/api/signup-context.ts): read once, when a web sign-in
-- makes the account, from the servers Discord lists for the person (the sign-in's `guilds` scope). The ops connector's
-- signups_daily tool counts them per sign-up day and ref.
--   users.manages_a_server: whether they owned, or had Administrator or Manage Server in, any server then (the rule of
--     GET /api/guilds); null when unknown: Discord didn't answer, the account was made outside web sign-in (camel-builder
--     in Discord DMs), or before this release.
--   signup_servers: of their servers then, only those one of our apps (camelBot, or a ready own app) was in with a camel
--     bot of someone outside the team: never their other servers. Goes with the account.

-- The foreign key takes a share row exclusive lock on users, and the alter table an access exclusive one, each for a
-- moment: waiting 5 s at most, a deploy behind a long transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

alter table users add column manages_a_server boolean;

create table signup_servers (
  user_id text not null references users (id) on delete cascade,
  guild_id text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, guild_id)
);
