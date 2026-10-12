-- Which handlers each version's code has (src/runtime/bundle.ts loadScript), so a message reaches a bot only when its
-- code can answer one: a bot of slash commands alone costs nothing for the chat in its channels (src/discord/messages.ts).
--   bot_versions.handlers: as publishing bundled them, or a rollback loaded them again; null for versions made before they
--     were kept, worked out on the version's first message since (src/app/dispatcher.ts) and kept then.
--   discord_bots.handlers: the released version's, beside its manifest (the directory's, src/discord/pg-directory.ts);
--     null while not known, when every message is delivered as before.

alter table bot_versions add column handlers text[];
alter table discord_bots add column handlers text[];
