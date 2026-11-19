-- bot_versions.source_map: the lean source map of the version's script (src/runtime/source-map.ts), from a place in
-- the script to the bot's file and line, so its errors name the bot's own files. Ours: read on the server only, never
-- returned by an API and never given to bot code. Null for versions made before maps were kept, whose errors keep the
-- script's own lines.
-- The column takes an ACCESS EXCLUSIVE lock for a moment, and every event's routing read (Versions.releasedMetadata)
-- joins bot_versions: waiting behind a long reader, it would hold every node's events up for that reader's 30 s. Waiting
-- 5 s at most, the deploy fails fast instead and ECS tries again (072_get_help.sql). `local`: until the batch commits.
set local lock_timeout = '5s';
alter table bot_versions add column source_map text;
