-- Keep the dedicated-account marker and name uniqueness off the live users table.
set local lock_timeout = '2s';

create table scan_accounts (
  user_id text primary key references users(id) on delete cascade check (user_id ~ '^scan_[0-9a-f]{32}$'),
  name text not null unique
);
