-- A bring-your-own app's OAuth2 client secret, sealed like its token (vault.ts, under `<application id>:client-secret`),
-- or null. Optional: with it, Add to Discord is one Discord screen for that app's bot too (a code grant with
-- webhook.incoming needs the secret); without it, the bot's page picks the channel itself.
alter table discord_apps add column client_secret text;
