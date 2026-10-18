-- Live voice tests in a bot's test channel (src/app/voice.ts startTest; the web app's voice channel Lounge): a camelRun
-- voice session the owner's browser is the call of (provider "browser"), whose utterances run the bot's saved code as
-- speech previews and whose answers it says aloud there. Paid from the owner's camel-builder day, as previews are.
-- `options`: ctx.voice.join's options it was started with (style is read as it speaks). Ended ones are kept a day.

create table preview_voice_sessions (
  session text primary key,
  bot text not null,
  owner text not null,
  options jsonb not null default '{}',
  speaks boolean not null default false,
  created_at timestamptz not null default now(),
  ended_at timestamptz
);
create index preview_voice_sessions_bot on preview_voice_sessions (bot, owner);
