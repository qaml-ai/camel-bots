-- camel-builder is told who a person was talking to in their DM with camelBot (src/app/builder-dm.ts, its `<dm>` block;
-- docs/discord-ui.md, "DMs with camelBot"):
--   discord_dm.talked_to: who they talked to before talking_to, a bot's id, or null for camel-builder; `since` says when
--     they switched away from it. Kept by each switch (src/discord/pg-directory.ts switchDm). Rows from before it, and
--     switches made by nodes still running the old code during a deploy, leave it as it was: at worst camel-builder
--     isn't told, or is told of the bot before.

-- discord_dm is read on every DM: waiting 5 s at most for its lock, a deploy behind a long transaction fails fast
-- (072_get_help.sql says how).
set local lock_timeout = '5s';

alter table discord_dm add column talked_to text;
