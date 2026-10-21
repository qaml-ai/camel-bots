-- bot_installs: each install that came back from Discord's screen authorized by the bot's owner (src/api/api.ts, the
-- install callback): the server, whose bot, on which app (null: the shared one), and where its link was made (`via`).
-- So the ChatGPT app's card can offer that server again without Discord's screen (they manage it: they just added the
-- app there), and pick the channel for a bot added a moment ago. No Discord token is kept. Rows go after 90 days (the
-- MCP server's sweep), and with the account or the bot.
create table bot_installs (
  id bigserial primary key,
  guild text not null,
  owner text not null references users (id) on delete cascade,
  bot text not null references app_bots (bot) on delete cascade,
  app text,
  via text,
  at timestamptz not null default now()
);
create index bot_installs_owner on bot_installs (owner, at desc);
