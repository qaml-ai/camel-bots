-- How a bot is in its voice call (src/app/voice.ts, src/app/voice-options.ts):
--   voice_calls.options: ctx.voice.join's options ({voice, style, bargeIn, pauseMs, language, vocabulary, only, ignore});
--     camel reads `only` and `style` while the call lasts, camelRun got the rest as the session started.
--   voice_calls.follow: who the bot last answered aloud there and until when ({user, until}, ms): their next words
--     count as addressed to it without its name (the manifest's followUpSeconds).

alter table voice_calls add column options jsonb not null default '{}';
alter table voice_calls add column follow jsonb;
