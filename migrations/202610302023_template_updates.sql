-- Decisions about moving a live bot to the current templates. Draft waits are retryable.
create table template_updates (
  id bigserial primary key,
  bot text not null references app_bots (bot) on delete cascade,
  owner text not null,
  mode text not null check (mode in ('auto', 'request')),
  status text not null check (status in ('applied', 'failed', 'blocked', 'held', 'skipped', 'undone')),
  from_version int,
  to_version int,
  from_templates int not null,
  to_templates int not null,
  fixes int[] not null default '{}',
  files text[] not null default '{}',
  reason text not null,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  notified_at timestamptz,
  notice text
);
create unique index template_updates_auto_decision on template_updates (bot, to_templates)
  where mode = 'auto' and status in ('applied', 'failed', 'blocked', 'held', 'undone')
    and (status <> 'applied' or (coalesce(detail->>'draftStale', 'false') <> 'true'
      and not (detail ? 'draftRestoreError') and coalesce(detail->>'draftLeftAlone', 'false') <> 'true'));
-- A wait gets one notice, but does not prevent another sweep from applying the update.
create unique index template_updates_auto_wait on template_updates (bot, to_templates)
  where mode = 'auto' and status = 'skipped';
create index template_updates_bot on template_updates (bot, id desc);

-- Sweep progress survives restarts and lease moves. Waiting bots get another check after six hours.
create table template_update_checks (
  bot text not null references app_bots (bot) on delete cascade,
  to_templates int not null,
  state text not null,
  checked_at timestamptz not null,
  primary key (bot, to_templates)
);
