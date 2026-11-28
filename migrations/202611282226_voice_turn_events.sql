-- Each usage.recorded turn camelRun reports for a voice call, once (src/app/voice-v2/spend.ts recordVoiceTurnSpend):
-- a turn delivered twice (a webhook retried) counted twice on voice_session_spend.counted_usd and bot_ai_spend,
-- so the call's end charged that much less. The owner's ledger already took it once (its key); this makes the books
-- agree with the ledger. Kept with voice_session_spend.
create table voice_turn_events (
  event_id text primary key,
  session text not null,
  bot text not null,
  at timestamptz not null default now()
);
create index voice_turn_events_at on voice_turn_events (at);
