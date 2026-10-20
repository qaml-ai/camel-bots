-- "Who's this for?" in DMs with camelBot, the shared app (docs/discord-ui.md, "DMs with camelBot"; src/discord/dm-asks.ts):
-- camelBot holds what a person typed and asks who it's for, when another bot that chats in DMs just messaged them, or
-- when they come back after 3 days to the bot they talk to.
--   dm_held (one row per person, so one question at a time; keyed by Discord user, not users: people who only chat with
--     bots have no account): their DM channel; first_message, the first held message's id, which the question's
--     buttons name; messages, the held messages as Discord sent them (id, content, files, author), what they type while
--     it asks joining them (a message they delete leaves, one they edit changes); candidates, the bots offered, in the
--     order they came, and talking_to, the one of them they talk to (its button first, then the newest others', 4
--     bots in all, then camel-builder's); away, the 3-day case applies (the pick becomes who they talk to); ask, the
--     question's message id, and asking_at, when a node began posting it (one not posted a minute on is posted again,
--     or what it holds sent on); picked, switches and picked_at once a button was clicked, and picked_node and
--     picked_session, the node delivering it (another's sweep takes it when that node is gone, let it go, or took 10
--     minutes). Any row 23 hours old goes, its question saying "Not sent." (but one a live node began delivering in the
--     last 10 minutes): Discord's file links expire after about a day, and what people said is kept no longer than
--     delivering it needs.
--   discord_dm.picked_once: the bot their held DMs went to just once at the last question, so picking it again at the
--     next one switches them to it.
--   discord_dm.cant_read_bot, cant_read_message and cant_read_at: the last message from a bot that can't read DMs (no
--     dmChat), for the note "remindy can't read messages, so this went to camel-builder.", once per such message.
create table dm_held (
  user_id text primary key,
  channel text not null,
  first_message text not null,
  messages jsonb not null,
  candidates jsonb not null,
  talking_to text,
  away boolean not null default false,
  ask text,
  asking_at timestamptz not null default now(),
  picked text,
  switches boolean,
  picked_at timestamptz,
  picked_node text,
  picked_session text,
  created_at timestamptz not null default now()
);
-- A message deleted or edited in a DM is looked up by its channel.
create index dm_held_channel on dm_held (channel);

-- discord_dm is read on every DM: waiting 5 s at most for its lock, a deploy behind a long transaction fails fast
-- (072_get_help.sql says how).
set local lock_timeout = '5s';

alter table discord_dm
  add column picked_once text,
  add column cant_read_bot text,
  add column cant_read_message text,
  add column cant_read_at timestamptz;
