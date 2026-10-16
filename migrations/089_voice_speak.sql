-- Bots talking in voice calls (src/app/voice.ts, ctx.voice.say):
--   voice_calls.speak: the bot joined able to talk (its manifest's `speak`): unmuted, and its camelRun session speaks.
--   voice_speech_costs: each camelRun voice.speech.ended event whose cost went on a bot's day (bot_ai_spend), so a
--   redelivered event is counted once. Without end-user credits only.

alter table voice_calls add column speak boolean not null default false;

-- bot_agent_turns.speak: an agent's answer to a speech event that camelRun couldn't speak as it was written (the
-- session refused the prompt's `speak`), to be said in the bot's call once it ends.
alter table bot_agent_turns add column speak boolean not null default false;

create table voice_speech_costs (
  event_id text primary key,
  bot text not null,
  usd numeric not null,
  at timestamptz not null default now()
);
