-- Bots hearing bots (src/discord/hear-bots.ts; the manifest's `hearBots`). Expand-only: code from before this never
-- reads these.
--   discord_sent.depth: a bot's message's chain depth, null for 1 (posted while handling anything but a bot's message);
--     a bot's message of depth 3 or more reaches no bot.
--   bot_agent_turns.chain: the depth a turn's messages carry (and its agent event's sends), when a bot's message
--     started it; null for 1.
--   Indexes for telling camel's own senders (a persona's webhook, an own app's bot user) from other apps' bots.
alter table discord_sent add column if not exists depth smallint;
alter table bot_agent_turns add column if not exists chain smallint;
create index if not exists discord_webhooks_webhook on discord_webhooks (webhook);
create index if not exists discord_apps_bot_user on discord_apps (bot_user_id);
