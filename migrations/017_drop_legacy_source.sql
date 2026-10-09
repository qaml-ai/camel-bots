-- Bots' source is in camelRun only (docs/source-in-camelrun.md): scripts/migrate-source.ts moved every bot's legacy
-- source into snapshots and verified them (sha256 of every file), so the legacy tables go.

drop table bot_version_files;
drop table bot_files;
