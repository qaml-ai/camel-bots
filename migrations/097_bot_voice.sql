-- A bot's voice in voice calls (src/shared/voices.ts):
--   app_bots.voice: one of BOT_VOICES' ids, picked in its Settings (or by camel-builder's update_bot); null:
--     DEFAULT_VOICE. A speaking session starts in it unless the bot's code gives ctx.voice.join a voice (src/app/voice.ts).
--   voice_previews: when each owner heard a voice's preview (POST /api/bots/:id/voice/preview), for its rate limit
--     (VOICE_PREVIEW_LIMITS in src/api/bots.ts). Rows older than an hour are deleted as new ones come. No audio or text.

alter table app_bots add column if not exists voice text;

create table if not exists voice_previews (
  owner text not null,
  at timestamptz not null default now()
);
create index if not exists voice_previews_owner on voice_previews (owner, at);
