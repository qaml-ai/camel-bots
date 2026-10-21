-- A bot under its own app is in every channel of a server its app joins, as most Discord bots are
-- (src/discord/app-gateways.ts, directory.ts `bindJoined`):
--   discord_bindings.all_joined: with all_channels, the app joining the server put it there (someone added the app with
--     its own invite link), not its owner. It hears as an owner's All channels does; channels picked there replace it.
--   app_guilds.placed: the bot got its channels for this stay in the server (every channel, or what its owner had
--     picked already). Its owner taking it out keeps it out until the app leaves the server and joins again (false).
-- Servers own apps are in now start unplaced: `placeUnplaced` (src/discord/guilds.ts), run as the app gateways start,
-- gives the ones with no binding every channel (logged auto_bound, reason backfill), not this migration, so each is
-- logged and a server joining meanwhile is bound once.
alter table discord_bindings add column all_joined boolean not null default false;
alter table app_guilds add column placed boolean not null default false;
