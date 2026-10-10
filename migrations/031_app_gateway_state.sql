-- How a bring-your-own app's gateway connection is doing (src/discord/app-gateways.ts), as the node holding it last
-- saw: so its owner and camel-builder can tell a bot that hears no messages from one that is fine, on any node.
--   gateway_state: 'connected' (READY or RESUMED), 'reconnecting' (closed or stalled; it retries on its own), or
--     'offline' (Discord refused it for good: a bad token, intents); null until first connected.
--   gateway_detail: why, in words (a close code); gateway_since: when it entered that state.
alter table discord_apps add column gateway_state text check (gateway_state in ('connected', 'reconnecting', 'offline'));
alter table discord_apps add column gateway_detail text;
alter table discord_apps add column gateway_since timestamptz;
