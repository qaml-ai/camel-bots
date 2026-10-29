-- voice_recordings: recordings bots made of their voice calls (ctx.voice.record, the manifest's `recordVoice`;
-- src/app/voice.ts). The audio is camelRun's (qaml-ai/run's voice recordings, kept 30 days, then deleted there); a row
-- says whose recording it is, so a bot reads and deletes only its own, and its recordings go when the bot is deleted.
-- voice_calls.recording: the recording the call is making now, for the notice to people who join it.
create table voice_recordings (
  id text primary key,
  bot text not null,
  guild text not null,
  channel text not null,
  session text not null,
  tracks text not null,
  max_minutes integer not null,
  -- recording; ended once camelRun made its files (or failed to).
  state text not null default 'recording',
  ended_by text,
  -- Set while the bot's own stop waits for camelRun: its answer, not the webhook, gives the bot the recording.
  stopping_at timestamptz,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  expires_at timestamptz
);
create index voice_recordings_bot on voice_recordings (bot, started_at desc);
alter table voice_calls add column recording text;
