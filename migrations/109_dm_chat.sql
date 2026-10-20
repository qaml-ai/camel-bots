-- DMs with camelBot, the shared app (docs/discord-ui.md, "DMs with camelBot"; src/discord/dm-chat.ts): a person talks
-- to one at a time, camel-builder unless they switch to a bot that chats in DMs.
--   discord_bots.dm_chat_carried: the bot chats in DMs while its manifest leaves `dmChat` out (the manifest's, when set,
--     wins: src/discord/pg-directory.ts dmChats). On here for bots that answered someone in a DM in the last 30 days
--     (a message event with no server that did something people see), so nothing that works today stops.
--   discord_dm (one row per person): bot, who they talk to, a bot's id or '@builder' (camel-builder); since, since when;
--     typed_at, when they last wrote there; buttons, each bot's newest DM message, which has its button ({ bot: message
--     id }); last_bot, last_bot_message and last_bot_at, the last message from a bot that chats in DMs other than the
--     one they talk to (for asking who a message is for, later). Before, `bot` was the bot whose command or button they
--     used last: it stays only for a bot carried over on the shared app, as it really chats in DMs; everyone else talks
--     to camel-builder.

-- discord_bots is read on every message: waiting 5 s at most for its lock, a deploy behind a long transaction fails
-- fast instead of holding up reads (072_get_help.sql says how).
set local lock_timeout = '5s';

alter table discord_bots add column dm_chat_carried boolean not null default false;
alter table discord_dm
  add column since timestamptz not null default now(),
  add column typed_at timestamptz,
  add column buttons jsonb not null default '{}',
  add column last_bot text,
  add column last_bot_message text,
  add column last_bot_at timestamptz;

update discord_bots set dm_chat_carried = true
where bot in (select distinct bot from bot_events where kind = 'message' and guild is null and acted and at > now() - interval '30 days');

update discord_dm set since = updated_at;
update discord_dm set bot = '@builder', since = now(), updated_at = now()
where bot <> '@builder' and bot not in (select bot from discord_bots where dm_chat_carried and app is null);
