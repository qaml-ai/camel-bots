-- Indexes to prevent statement timeouts on ops watcher (silentBots) and self-healer (healCandidates, observe).
-- Migrations run inside a transaction (src/db.ts), so CREATE INDEX IF NOT EXISTS is used (production can create concurrently ahead of deploy).

create index if not exists bot_events_bot_at
  on bot_events (bot, at desc);

create index if not exists preview_runs_bot_at
  on preview_runs (bot, at desc);

create index if not exists bot_versions_bot_created
  on bot_versions (bot, created_at desc);
