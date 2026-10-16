-- A bring-your-own app's commands problem can also be 'code_grant': Requires OAuth2 Code Grant is on and camel has no
-- client secret for the app, so its plain invite link can't finish adding it to a server (src/discord/app-gateways.ts).
alter table discord_apps drop constraint if exists discord_apps_commands_problem_kind_check;
alter table discord_apps add constraint discord_apps_commands_problem_kind_check
  check (commands_problem_kind in ('endpoint', 'registration', 'code_grant'));
