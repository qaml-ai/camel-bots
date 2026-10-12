-- Why a bring-your-own app's slash commands and buttons don't reach its bot, as its gateway holder last checked
-- (src/discord/app-gateways.ts, every 5 minutes): so its owner and camel-builder see it, with the fix. Null when fine.
--   commands_problem_kind: 'endpoint' (the app's Interactions Endpoint URL isn't camel's: Discord sends them elsewhere)
--     or 'registration' (Discord didn't take the bot's commands).
--   commands_problem: what is wrong and what to do, in words.
alter table discord_apps add column commands_problem_kind text check (commands_problem_kind in ('endpoint', 'registration'));
alter table discord_apps add column commands_problem text;
