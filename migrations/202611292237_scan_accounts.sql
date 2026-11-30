-- Keep the dedicated-account marker and name uniqueness off the live users table.
-- This migration takes no locks on users or sessions. Account creation and removal maintain this registry.
-- schema_migrations skips this file if its filename was already applied. No deployed database ran the earlier version.
set local lock_timeout = '2s';

create table scan_accounts (
  user_id text primary key check (user_id ~ '^scan_[0-9a-f]{32}$'),
  name text not null unique
);
