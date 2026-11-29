-- The operator issues one-time tokens for an existing account. The bearer token itself stays out of Postgres.
set local lock_timeout = '2s';

create table scan_login_tokens (
  token_hash text primary key,
  user_id text not null references users(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  session_id text unique references sessions(id) on delete set null
);
