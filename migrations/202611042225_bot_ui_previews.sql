-- Draft-only, expiring browser artifacts. No live release pointer refers to these rows.
create table bot_ui_previews (
  id text primary key,
  bot text not null references app_bots(bot) on delete cascade,
  owner text not null,
  generation integer not null,
  guild text,
  source_hash text not null,
  contract_hash text not null,
  grant_hash text not null unique,
  nonce text not null,
  copy_selection jsonb,
  copied jsonb,
  artifact jsonb not null,
  script text not null,
  manifest jsonb not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index bot_ui_previews_bot on bot_ui_previews(bot, expires_at);

-- A transport retry never executes a draft mutation twice. A lost result stays unknown.
create table bot_ui_calls (
  preview text not null references bot_ui_previews(id) on delete cascade,
  id text not null,
  args_hash text not null,
  result jsonb,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  primary key(preview, id)
);
