-- Discord's channel obfuscation (mandatory 2026-11-16) and the shared app's reach.
--   discord_hidden_channels: channels bots are added to that their app's gateway sent obfuscated (the app can't view
--     them, so the bot hears nothing there): `app` is the bot's own app, or '' for the shared one. A row goes when the
--     gateway sends the channel in full again (src/discord/visibility.ts); the watcher's `hidden_channels` reads them.
--   The shared app's reach reads discord_guilds.member_count (061_guild_details.sql adds it): the sum of its servers'
--     member counts is an upper bound of the users it can reach (Discord's privileged-intent review applies from 10,000).

create table discord_hidden_channels (
  app text not null,
  guild text not null,
  channel text not null,
  since timestamptz not null default now(),
  primary key (app, channel)
);
create index discord_hidden_channels_guild on discord_hidden_channels (app, guild);
