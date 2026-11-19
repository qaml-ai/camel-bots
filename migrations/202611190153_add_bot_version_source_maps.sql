-- bot_versions.source_map: the lean source map of the version's script (src/runtime/source-map.ts), from a place in
-- the script to the bot's file and line, so its errors name the bot's own files. Ours: read on the server only, never
-- returned by an API and never given to bot code. Null for versions made before maps were kept, whose errors keep the
-- script's own lines.
alter table bot_versions add column source_map text;
