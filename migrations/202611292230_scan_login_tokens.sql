-- The operator issues one-time tokens for an existing account. The bearer token itself stays out of Postgres.
create table scan_login_tokens (
  token_hash text primary key,
  user_id text not null references users(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz
);
