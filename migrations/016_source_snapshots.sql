-- Bots' source moves into camelRun (docs/source-in-camelrun.md): the saved code and each version are snapshots of the
-- bot's draft project; camel-bots keeps only the bundle each version runs.
--   app_bots.saved_snapshot: the snapshot that is the bot's saved code (the last save's, or a rollback's); null for a
--     bot never saved (its saved code is the template) or one scripts/migrate-source.ts hasn't moved yet.
--   app_bots.saved_hash: the saved code's sources' hash (sourceHash), so whether it differs from what runs needs no
--     camelRun call.
--   bot_versions.snapshot: the pinned snapshot of the sources a version was built from; null when not recorded.
-- bot_files and bot_version_files are no longer written; they are read only to migrate, and dropped once it is verified.

alter table app_bots add column saved_snapshot text, add column saved_hash text;
alter table bot_versions add column snapshot text;
