-- This marker belongs only to accounts created by the scan account operator commands.
alter table users add column scan_account_name text
  check (scan_account_name is null or id ~ '^scan_[0-9a-f]{32}$');

create unique index users_scan_account_name on users (scan_account_name) where scan_account_name is not null;
