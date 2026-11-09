-- Empty hosts explicitly mean HMAC/platform use only; NULL remains legacy fetch access.
alter table bot_secrets add column in_body boolean not null default false;
update bot_secrets set hosts = '{}' where hosts is null and name in
  ('GITHUB_WEBHOOK_SECRET', 'STRIPE_WEBHOOK_SECRET', 'ROBLOX_GAME_SECRET', 'ROBLOX_API_KEY', 'ERLC_SERVER_KEY');
