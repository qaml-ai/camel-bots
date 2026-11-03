-- preview_copies: which server a bot's test channel copies, when its owner picked one (src/app/server-copy.ts,
-- docs/test-server-copy.md). `guild` null: they picked the made-up server. No row: the server is worked out from where
-- the bot is added. Only the pick is kept; the copy itself (channels, roles) is read from Discord each time.

create table preview_copies (
  bot text primary key references app_bots (bot) on delete cascade,
  guild text,
  chosen_at timestamptz not null default now()
);
