-- The Creator role in the camelAI Discord (docs/creators.md#discord-role): what camelBot last did about it.
-- null: not given by us; 'on': given; 'not_in_server': their week runs but they aren't in the server.
alter table creators add column discord_role text check (discord_role in ('on', 'not_in_server'));
