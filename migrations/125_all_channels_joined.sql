-- A bot under its own app is in every channel of a server its app joins, as most Discord bots are
-- (src/discord/app-gateways.ts, directory.ts `bindJoined`):
--   discord_bindings.all_joined: with all_channels, the app joining the server put it there (someone added the app with
--     its own invite link), not its owner. It hears as an owner's All channels does; channels picked there replace it.
--   app_guilds.placed: the bot got its channels for this stay in the server (every channel, or what its owner had
--     picked already). Its owner taking it out keeps it out until the app leaves the server and joins again (false).
alter table discord_bindings add column all_joined boolean not null default false;
alter table app_guilds add column placed boolean not null default false;

-- Servers an own app is in where its bot has no binding (it heard only mentions and replies there, posted nowhere else,
-- and got no member or reaction events) get every channel now. Servers with channels picked keep them.
insert into discord_bindings (guild, bot, channels, all_channels, all_joined)
select g.guild, d.bot, '{}', true, true
from app_guilds g join discord_bots d on d.app = g.app
where g.installed and not exists (select 1 from discord_bindings b where b.bot = d.bot and b.guild = g.guild)
on conflict (guild, bot) do nothing;
-- Apps with no bot yet stay unplaced: a bot moved onto one later gets every channel at its next GUILD_CREATE.
update app_guilds set placed = true where installed and app in (select app from discord_bots where app is not null);
