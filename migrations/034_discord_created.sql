-- The channels and threads bots made (ctx.discord.createChannel and createThread, src/discord/host.ts): a bot may change
-- the overwrites of, delete, and read only what it made (or its bound channels), so every create is recorded here.
--   key: the create's idempotency key (its event's delivery or tool call, and its place in the handler), so a retried
--     handler gets the channel the first run made. The row goes in before Discord is asked, with channel null until
--     Discord answers: a row left null (the node died, or Discord's answer never came) is matched by name on a retry.
--   deleted: deleted through the bot, or found gone; kept so a retry of the event that deleted it does not make it again.

create table discord_created (
  bot text not null references discord_bots (bot) on delete cascade,
  key text not null,
  guild text not null,
  parent text,
  kind text not null check (kind in ('channel', 'thread')),
  name text not null,
  channel text,
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (bot, key)
);
create unique index discord_created_channel on discord_created (channel);
create index discord_created_live on discord_created (bot, guild) where channel is not null and not deleted;
