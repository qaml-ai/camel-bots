-- What the Discord servers bots are in look like, for the team (the ops `servers` tool, src/ops/servers.ts): big
-- communities or small personal servers, and in what language. Counts, settings and times only, never a message.
--   discord_guilds: the shared camel app's servers, now with what its gateway's GUILD_CREATE and GUILD_UPDATE say
--     (src/discord/gateway.ts): member_count (GUILD_CREATE only), locale (preferred_locale), features (COMMUNITY,
--     VERIFIED, PARTNERED, ...), boost_tier (premium_tier), owner_id (its owner's Discord user id: for the team's
--     "owner_is_builder", never shown) and joined_at (when the app joined it). A field an event leaves out is kept.
--     `installed` stays the gateway's alone: the product reads it (the server picker, the builder).
--   app_guilds: the same for each own app's servers (src/discord/app-gateways.ts), one row per app and server, for the
--     team only. Until now these were only in discord_bindings, for the bot's channels, and asked of Discord live.
--   online_count, counted_at: approximate member and online counts, and when they were read: every 6 hours, on the ops
--     watcher's node, GET /users/@me/guilds?with_counts=true for the shared app and each ready own app (src/ops/
--     servers.ts). It also adds servers the gateway never told us of, and marks an own app's no longer listed gone.
--   details_checked_at: when that refresh last asked Discord for the server itself (GET /guilds/{id}), for one whose
--     owner no event said yet; the longest unchecked go first.

alter table discord_guilds
  add column member_count integer,
  add column online_count integer,
  add column locale text,
  add column features text[],
  add column boost_tier integer,
  add column owner_id text,
  add column joined_at timestamptz,
  add column counted_at timestamptz,
  add column details_checked_at timestamptz;

create table app_guilds (
  app text not null references discord_apps (application_id) on delete cascade,
  guild text not null,
  name text not null,
  installed boolean not null,
  member_count integer,
  online_count integer,
  locale text,
  features text[],
  boost_tier integer,
  owner_id text,
  joined_at timestamptz,
  counted_at timestamptz,
  details_checked_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (app, guild)
);
