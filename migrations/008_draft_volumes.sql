-- The builder's drafts move onto camelRun (src/api/drafts.ts): each bot's builder agent works in a camelRun volume of
-- its own, and its `save` tool copies the volume into bot_files, which from now on holds the bot's saved code (what
-- the web app shows and a release bundles).
--   app_bots.draft_volume: the bot's draft volume, made (and seeded from bot_files) the first time it is needed.
--   app_bots.saved_seq, saved_at: the volume's change number its saved code was read at, and when.

alter table app_bots add column draft_volume text;
alter table app_bots add column saved_seq bigint;
alter table app_bots add column saved_at timestamptz;
