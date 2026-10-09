-- Files in previews (src/app/preview-files.ts): what the person (or camel-builder) attaches to a test message, and what
-- a previewed bot (or its agent) attaches to its messages, kept in the object store under preview-files/<bot>/ and
-- served at an unguessable URL (/preview-files/<id>) a bot's handlers, camelRun and the panel can read. Kept a week;
-- a reset of the test data drops its generation's.

create table preview_files (
  id text primary key,
  bot text not null references app_bots (bot) on delete cascade,
  generation integer not null,
  name text not null,
  content_type text not null,
  size integer not null,
  -- A voice message's length, as the person's recording gave it.
  voice_seconds real,
  created_at timestamptz not null default now()
);
create index preview_files_bot on preview_files (bot, generation);
create index preview_files_age on preview_files (created_at);
