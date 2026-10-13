-- A bot's own picture in Camel (docs/discord-ui.md, "Name your bot"): its emoji on a colour, or a picture its owner
-- uploaded, which shows in Camel in place of the emoji (and, with its look in Discord, there too: the web app sends it to
-- its server profile as well). Under its own Discord app, the app's picture is its picture instead.
--   app_bots.avatar_color: the colour behind its emoji (#rrggbb); null: its emoji's own (the web app's PICTURE_COLORS).
--   app_bots.picture, picture_type, picture_hash: the uploaded picture (PNG, JPEG or GIF, 700 KB at most), served by its
--     hash at /bot-pictures/{bot}/{hash}, as its server profile's images are. Removing its server profile ("Use camel's
--     look") removes it too: Camel shows its emoji again.
-- If not exists: a database that ran this branch while it was 072_bot_pictures (before main's 072_get_help) starts too.
alter table app_bots add column if not exists avatar_color text, add column if not exists picture bytea,
  add column if not exists picture_type text, add column if not exists picture_hash text;
