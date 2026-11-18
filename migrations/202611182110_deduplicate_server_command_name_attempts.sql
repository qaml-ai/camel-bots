-- A failed write can retry the same desired revision without spending its names again that UTC day.
alter table server_command_name_attempts add column charged_sets text[] not null default '{}';
