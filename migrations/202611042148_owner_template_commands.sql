alter table bot_owner_commands drop constraint bot_owner_commands_action_check;
alter table bot_owner_commands add constraint bot_owner_commands_action_check
  check(action in ('check','rollback','reset-preview','release','tool','auto-templates'));
