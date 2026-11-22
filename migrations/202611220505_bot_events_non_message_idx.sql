-- Partial covering index for silentBots non-message event scans (Index-Only Scan on bot_events for bots without a message handler).
-- Created concurrently in production ahead of deploy; IF NOT EXISTS makes this migration a fast no-op there.

create index if not exists bot_events_bot_at_non_message
  on bot_events (bot, at)
  where kind <> 'message';
