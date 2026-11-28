-- Widen server command revision columns to bigint and replace nextval() defaults so JS-generated monotonic
-- 53-bit revisions can be written without Postgres nextval(), which permanently pins RDS Proxy connections.
set local lock_timeout = '5s';
alter table bot_server_commands
  alter column revision set default 0,
  alter column revision type bigint;
alter table preview_server_commands
  alter column revision set default 0,
  alter column revision type bigint;
alter table server_command_syncs
  alter column revision type bigint;
