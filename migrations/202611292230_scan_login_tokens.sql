-- The operator issues one-time tokens for an existing account. The bearer token itself stays out of Postgres.
-- This migration takes no locks on users or sessions. Account removal deletes these rows in its own transaction.
-- schema_migrations skips this file if its filename was already applied. No deployed database ran the earlier version.
set local lock_timeout = '2s';

create table scan_login_tokens (
  token_hash text primary key,
  user_id text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  session_id text unique
);
create index scan_login_tokens_user on scan_login_tokens (user_id);
