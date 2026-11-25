-- Transaction-scoped DB-row lease table replacing session-level pg_advisory_lock in withServerCommandLock()
-- so RDS Proxy connections are never pinned across Discord guild command HTTP syncs.
create table if not exists server_command_locks (
  lock_key text primary key,
  owner text not null,
  expires_at timestamptz not null
);
