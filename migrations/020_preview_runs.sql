-- The test channel's transcript (src/api/preview-runs.ts), shared by the web app's panel and camel-builder's tools:
--   preview_runs: each event run in a bot's preview, by its owner (actor 'person') or their camel-builder ('builder'),
--     and each reset of its test data. `code` is what ran: the saved code (the person's) or the builder's working draft.
--     `request` is the event as asked (with the ids the preview gave it), `outcome` and `actions` what came of it, null
--     while it runs. `rev` is set afresh on every write, so a reader asks for what changed after the last it saw.
--     The newest PREVIEW_KEEP rows per bot are kept.
--   builder_agents.preview_seen: the last run camel-builder was told about (Builder.previewNews).

create sequence preview_runs_rev;

create table preview_runs (
  seq bigserial primary key,
  rev bigint not null default nextval('preview_runs_rev'),
  bot text not null references app_bots (bot) on delete cascade,
  owner text not null references users (id) on delete cascade,
  actor text not null check (actor in ('person', 'builder')),
  kind text not null check (kind in ('run', 'reset')),
  code text check (code in ('saved', 'draft')),
  client_id text,
  request jsonb,
  outcome jsonb,
  actions jsonb,
  at timestamptz not null default now()
);
create index preview_runs_bot on preview_runs (bot, rev);
create index preview_runs_bot_seq on preview_runs (bot, seq);
create index preview_runs_owner on preview_runs (owner, seq);

alter table builder_agents add column preview_seen bigint not null default 0;
