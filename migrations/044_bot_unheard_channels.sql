-- Channels where a bot's owner wrote but their own-app bot didn't hear it (src/discord/app-gateways.ts `unheard`): the
-- app sees the channel, in a server the bot is in, but the bot isn't added there, so only messages that mention it reach
-- it. Its page says so, with the channel (src/api/bots.ts reach). Ids and a time only, never the message.
--   last_at: their latest such message there. Rows older than a week are pruned as new ones come in.

create table bot_unheard_channels (
  bot text not null references discord_bots (bot) on delete cascade,
  channel text not null,
  guild text not null,
  last_at timestamptz not null default now(),
  primary key (bot, channel)
);
create index bot_unheard_channels_at on bot_unheard_channels (last_at);
