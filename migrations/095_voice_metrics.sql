-- Voice in ops (src/app/voice.ts, src/ops/queries.ts `voice`, the watcher's voice_latency and voice_errors):
--   voice_sessions_ended: each call camelRun ended (its voice.session.ended), with why and its totals, once per session.
--   voice_turns: each answer a bot said aloud to someone's speech: when they stopped talking (speech_end_at, camelRun's
--     clock), when the bot asked to say it (asked_at), and when its first audio played (first_audio_at). `id` is the
--     speech's (ctx.reply spoken, ctx.voice.say) or `turn:<agent turn>` for an agent's answer spoken as it is written.
--     No words are kept: only times.

create table voice_sessions_ended (
  session text primary key,
  bot text not null,
  guild text not null,
  reason text not null,
  started_at timestamptz,
  ended_at timestamptz not null,
  utterances integer not null default 0,
  speech_seconds numeric not null default 0,
  cost_usd numeric not null default 0
);
create index voice_sessions_ended_at on voice_sessions_ended (ended_at);

create table voice_turns (
  id text primary key,
  bot text not null,
  session text,
  speech_end_at timestamptz not null,
  asked_at timestamptz not null,
  first_audio_at timestamptz
);
create index voice_turns_asked on voice_turns (asked_at);
