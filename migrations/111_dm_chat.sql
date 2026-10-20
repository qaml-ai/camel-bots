-- DMs with camelBot, the shared app (docs/discord-ui.md, "DMs with camelBot"; src/discord/dm-chat.ts): a person talks
-- to one at a time, camel-builder unless they switch to a bot that chats in DMs.
--   discord_bots.dm_chat_carried: the bot chats in DMs while its manifest leaves `dmChat` out (the manifest's, when set,
--     wins: src/discord/pg-directory.ts dmChats). On here for bots that answered someone in a DM in the last 30 days
--     (a message event with no server that did something people see), so nothing that works today stops.
--   discord_dm (one row per person): talking_to, who they talk to, a bot's id, or null for camel-builder; since, since
--     when; typed_at, when they last wrote there; buttons, each bot's newest DM message, which has its button ({ bot:
--     message id }); last_bot, last_bot_message and last_bot_at, the last message from a bot that chats in DMs other
--     than the one they talk to (for asking who a message is for, later).
--   discord_dm.bot, the bot whose command or button they used last, is no longer read: nodes still running the old code
--     during a deploy write it on server use, and that changes nothing now. talking_to keeps it only where the person
--     DMed that bot in the last 30 days and the bot is carried over on the shared app; everyone else talks to
--     camel-builder.

-- Who DMed which bot in the last 30 days, read before any lock below: the carry-over and the people who keep their bot.
create temp table dm_chat_pairs on commit drop as
  select bot, user_id, bool_or(coalesce(acted, false)) as acted from bot_events
  where kind = 'message' and guild is null and user_id is not null and at > now() - interval '30 days'
  group by bot, user_id;

-- discord_bots is read on every message: waiting 5 s at most for its lock, a deploy behind a long transaction fails
-- fast instead of holding up reads (072_get_help.sql says how).
set local lock_timeout = '5s';

alter table discord_bots add column dm_chat_carried boolean not null default false;
alter table discord_dm
  add column talking_to text,
  add column since timestamptz not null default now(),
  add column typed_at timestamptz,
  add column buttons jsonb not null default '{}',
  add column last_bot text,
  add column last_bot_message text,
  add column last_bot_at timestamptz;

update discord_bots set dm_chat_carried = true where bot in (select bot from dm_chat_pairs where acted);

update discord_dm d set talking_to = d.bot, since = d.updated_at
where exists (select 1 from dm_chat_pairs p where p.bot = d.bot and p.user_id = d.user_id)
  and exists (select 1 from discord_bots b where b.bot = d.bot and b.dm_chat_carried and b.app is null);

drop table dm_chat_pairs;
