-- The version and original hash of each template file copied into a bot's draft.
-- Source lives in camelRun. A table keeps these records out of the builder's editable source files.

create table bot_template_files (
  bot text not null references app_bots (bot) on delete cascade,
  path text not null,
  hash text not null,
  version integer not null,
  copied_at timestamptz not null default now(),
  primary key (bot, path)
);
