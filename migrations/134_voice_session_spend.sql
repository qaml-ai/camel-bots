-- What each voice call put on its bot's day for the dashboard (bot_ai_spend; src/app/voice.ts), so its end adds the rest
-- once. camelRun reports a call's cost in parts only for what was heard (voice.utterance) and what played
-- (voice.speech.ended); the realtime model listening, staying silent and answers cut off or never played are only in
-- the call's total (voice.session.ended's costUsd).
--   counted_usd: what its utterances and speeches put on the bot's day.
--   total_usd: its total, set once when it ends, with the rest (total less counted) put on the bot's day then. From
--     then on its utterances and speeches add nothing: the total had them.
-- A month is kept, as voice_sessions_ended.

create table voice_session_spend (
  session text primary key,
  bot text not null,
  counted_usd numeric not null default 0,
  total_usd numeric,
  updated_at timestamptz not null default now()
);
create index voice_session_spend_updated on voice_session_spend (updated_at);
