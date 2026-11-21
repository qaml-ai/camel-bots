-- End-user credits stored locally in camel-bots Postgres (migrated from camelRun v1).
-- Integer micro-USD: allowances count raw cost; balance, ledger amounts, lots, and daily limits count charged amounts.

create table if not exists end_user_settings (
  tenant text primary key,
  enabled boolean not null default false,
  allowances jsonb not null default '{}',
  shared_allowances jsonb not null default '{}',
  bucket_limits jsonb not null default '{}',
  daily_limit bigint,
  markup_bps integer not null default 0,
  low_balance bigint,
  allowance_warning_percent integer,
  updated_at bigint not null
);

create table if not exists end_users (
  tenant text not null,
  id text not null,
  balance bigint not null default 0,
  allowances jsonb not null default '{}',
  shared_allowances jsonb not null default '{}',
  bucket_limits jsonb not null default '{}',
  daily_limit bigint,
  low_balance bigint,
  low_notified boolean not null default false,
  low_rearmed boolean not null default false,
  depleted_notified boolean not null default false,
  depleted_rearmed boolean not null default false,
  created_at bigint not null,
  updated_at bigint not null,
  primary key (tenant, id)
);

create table if not exists end_user_ledger (
  id bigserial primary key,
  tenant text not null,
  end_user text not null,
  kind text not null check (kind in ('grant', 'refund', 'adjustment', 'usage', 'spend', 'expiry')),
  amount bigint not null,
  raw bigint not null default 0,
  allowance bigint not null default 0,
  written_off bigint not null default 0,
  bucket text,
  idempotency_key text not null,
  reference text,
  description text,
  metadata jsonb not null default '{}',
  balance_after bigint not null,
  created_at bigint not null,
  unique (tenant, idempotency_key)
);

create index if not exists end_user_ledger_user on end_user_ledger (tenant, end_user, id);
create index if not exists end_user_ledger_entries on end_user_ledger (tenant, end_user, id) where kind <> 'usage';
create index if not exists end_user_ledger_usage_time on end_user_ledger (tenant, end_user, created_at) where kind = 'usage';

create table if not exists end_user_days (
  tenant text not null,
  end_user text not null,
  day date not null,
  bucket text not null,
  allowance_spent bigint not null default 0,
  paid_spent bigint not null default 0,
  written_off bigint not null default 0,
  primary key (tenant, end_user, day, bucket)
);

create table if not exists end_user_lots (
  id bigserial primary key,
  tenant text not null,
  end_user text not null,
  key text not null,
  amount bigint not null,
  remaining bigint not null,
  expires_at bigint not null,
  entry_id bigint,
  created_at bigint not null,
  unique (tenant, key)
);

create index if not exists end_user_lots_live on end_user_lots (tenant, end_user, expires_at, id) where remaining > 0;

create table if not exists end_user_v2_runs (
  run_id text primary key,
  agent_id text not null,
  end_user text not null,
  bucket text not null,
  created_at timestamptz not null default now()
);

create index if not exists end_user_v2_runs_created on end_user_v2_runs (created_at);
