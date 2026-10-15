-- bot_logs are kept 7 days (and the newest 1,000 a bot): the watcher's hourly prune finds old lines by time
-- (src/ops/watcher.ts, docs/operations/data-handling.md).
create index bot_logs_at on bot_logs (at);
