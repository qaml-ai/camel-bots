-- Own apps deleted on Discord (src/discord/apps.ts `checkGone`): Discord refuses the app's bot token, and its public
-- application lookup answers Unknown Application (10002). The row stays (its owner removes it, which frees the bot it
-- ran), but it doesn't count toward the owner's limit of apps, and the bot's page says what happened.
--   status 'deleted': as above. A later lookup that finds the app again puts it back to needs_token.
--   gone_checked_at: when the lookup last ran for it; null asks for one soon (a token just refused, or a new one added).

alter table discord_apps drop constraint discord_apps_status_check;
alter table discord_apps add constraint discord_apps_status_check check (status in ('ready', 'needs_token', 'disabled', 'deleted'));
alter table discord_apps add column gone_checked_at timestamptz;
