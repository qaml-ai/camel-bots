-- bot_events keep who an event was for (user_id, user_name) 90 days: the watcher's daily job clears them after that
-- (src/ops/events.ts forgetEventMembers, docs/operations/data-handling.md). It finds the rows still holding them by
-- time; a cleared row leaves this index.
create index bot_events_members_at on bot_events (at) where user_id is not null or user_name is not null;
