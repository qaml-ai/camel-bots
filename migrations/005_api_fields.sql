-- What the web app shows of bots and their events:
--   bot_versions.source_hash: a hash of the draft sources a version was bundled from (null for versions released
--     another way), so a bot's page can say whether its draft has changed since its release (src/api/bots.ts).
--   bot_events.name, user_id, user_name, channel: what the event was for: a command's name or a component's customId,
--     who did it, and where (its channel's name comes from bot_channels).

alter table bot_versions add column source_hash text;
alter table bot_events add column name text, add column user_id text, add column user_name text, add column channel text;
