-- Bots that hear every channel of a server (src/discord/directory.ts, ALL_CHANNELS):
--   discord_bindings.all_channels: it hears every channel and thread its app can view there, ones made later too.
--     Its `channels` are empty then; picking channels again turns it off.
--   builder_install_requests.all_channels: camel-builder's request_install asked for every channel of the server the
--     person picks on Discord's screen, not only the channel picked there (fulfilled_channel is 'all' then).
alter table discord_bindings add column all_channels boolean not null default false;
alter table builder_install_requests add column all_channels boolean not null default false;
