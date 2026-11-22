alter table discord_apps add column oauth_redirect text check (oauth_redirect in ('ours', 'other', 'none'));
