-- People's authorizations of a bot's own Discord app (identify, guilds.join), so the bot can add them to its servers
-- (src/discord/authorizations.ts; the manifest's `joinServers`, ctx.discord.authorizeLink and addToServer):
--   bot_authorizations: one per bot and person, under the app it was given to. Its tokens are sealed by the vault
--     (`<app>:authorization:<bot>:<user>`); bot code never sees them. Deleted with the bot or the app, when Discord
--     refuses a refresh (revoked), when the bot runs under another app, and after 30 days unused (revoked first).
create table bot_authorizations (
  bot text not null references discord_bots (bot) on delete cascade,
  app text not null references discord_apps (application_id) on delete cascade,
  "user" text not null,
  scopes text[] not null,
  access_token text not null,
  refresh_token text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  used_at timestamptz not null default now(),
  primary key (bot, "user")
);
create index bot_authorizations_used on bot_authorizations (used_at);
