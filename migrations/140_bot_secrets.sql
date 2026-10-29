-- A bot's secrets (ctx.secrets; src/app/bot-secrets.ts): API keys and tokens its owner adds on the bot's page, for its
-- code to send in ctx.fetch. One row per bot and name; the value is sealed by the vault, bound to the bot and the name
-- (`secret:<bot>:<name>`), and never read back by the web app or camel-builder (names only). Deleted with the bot.
create table bot_secrets (
  bot text not null references app_bots (bot) on delete cascade,
  name text not null,
  sealed text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (bot, name)
);
