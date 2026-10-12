-- When an own app's current bot token was added, and when Discord stopped taking it (src/discord/apps.ts). A token
-- refused within the hour almost always means Reset Token was clicked again, or the token was posted somewhere Discord
-- scans: the bot's page says so, with the steps (web/src/pages/discord/bot/problems.tsx).
alter table discord_apps add column token_at timestamptz;
alter table discord_apps add column token_refused_at timestamptz;
update discord_apps set token_at = created_at;
