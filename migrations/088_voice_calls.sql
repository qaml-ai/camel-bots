-- voice_calls: the bots listening in a voice channel (VOICE=on; src/app/voice.ts), one per Discord app and server: a
-- Discord user has one voice connection per server, so on the shared app one camel bot at a time. `app` is the Discord
-- application whose gateway holds the call (the shared app's id, or the bot's own app's). `state` joining while the
-- gateway asks Discord and camelRun starts the session, live after. `session` is camelRun's voice session (vs_…),
-- `voice_session` the bot's own voice session_id from Discord (not a secret); the voice token is never stored here.
-- `ignore`: the other bots camelRun is told not to transcribe.
--
-- app_nodes.gateway: what Discord connections a node holds ({shards, total, apps}), so a bot's ctx.voice.join on any
-- node reaches the node that can send the voice state update; null on a node without any.

create table voice_calls (
  app text not null,
  guild text not null,
  bot text not null,
  channel text not null,
  state text not null check (state in ('joining', 'live')),
  session text unique,
  voice_session text,
  ignore jsonb not null default '[]',
  node text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (app, guild)
);
create index voice_calls_bot on voice_calls (bot);

alter table app_nodes add column gateway jsonb;
