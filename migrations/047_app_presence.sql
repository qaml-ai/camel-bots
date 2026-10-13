-- Bot presence for own apps (src/discord/apps.ts, sent by the app's gateway: src/discord/gateway.ts): besides its text
-- (`activity`, as before), the online status Discord shows and what kind of activity the text is.
--   presence_status: online, idle, dnd (Do Not Disturb) or invisible (shown offline).
--   activity_type: custom (a custom status, the meaning `activity` always had), playing, streaming, listening, watching
--     or competing.
--   activity_url: the stream's link, for streaming only (Discord shows a live stream only for twitch.tv and youtube.com).

alter table discord_apps
  add column presence_status text not null default 'online' check (presence_status in ('online', 'idle', 'dnd', 'invisible')),
  add column activity_type text not null default 'custom' check (activity_type in ('custom', 'playing', 'streaming', 'listening', 'watching', 'competing')),
  add column activity_url text check (activity_url is null or activity_type = 'streaming');
