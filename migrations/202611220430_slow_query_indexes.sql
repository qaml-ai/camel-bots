-- Indexes to prevent statement timeouts on production ops/watcher/heal/first-user-notices queries.
-- Created concurrently in production ahead of deploy; IF NOT EXISTS makes this migration a fast no-op there.

create index if not exists bot_versions_listen
  on bot_versions (bot, version)
  where (manifest->>'listen') = 'true';

create index if not exists ops_events_kind_subject_at
  on ops_events (kind, subject, at)
  where subject is not null;

create index if not exists event_inbox_dropped_done
  on event_inbox (done_at)
  where dropped is not null and done_at is not null;

create index if not exists bot_events_failed_at
  on bot_events (at)
  where not ok;

create index if not exists bot_events_bot_used_user
  on bot_events (bot, id, user_id, at)
  where ok and user_id is not null and kind not in ('agent', 'tool') and (kind in ('command', 'interaction') or acted);

create index if not exists bot_events_bot_at
  on bot_events (bot, at);
