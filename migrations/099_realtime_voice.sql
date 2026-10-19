-- Realtime voice (beta; src/app/voice.ts, camelRun's brain: "realtime"):
--   app_bots.realtime_voice: the bot's Settings → Voice "Realtime voice (beta)" switch, off by default. On, a speaking
--     call starts in camelRun with a speech-to-speech model as its brain, which asks the bot's agent for anything beyond
--     talk; its code's speech handler is not called for what is said (the model answers it).
--   voice_calls.realtime: the call was started that way.

alter table app_bots add column if not exists realtime_voice boolean not null default false;
alter table voice_calls add column if not exists realtime boolean not null default false;
