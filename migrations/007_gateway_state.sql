-- Gateway state shared between nodes (src/discord/gateway-state.ts):
--   discord_gateway_sessions: a shard's session saved by a draining node, taken (deleted) by the next node to start the
--     shard, which resumes it. key names the connection ("shared" for the camel app).
--   discord_gateway_events: dispatched gateway events claimed before a bot's handler runs, so replays and overlapping
--     sessions run each once. Pruned after a day.

create table discord_gateway_sessions (
  key text not null,
  shard integer not null,
  total integer not null,
  session_id text not null,
  seq bigint not null,
  resume_url text not null,
  saved_at timestamptz not null default now(),
  primary key (key, shard, total)
);

create table discord_gateway_events (
  key text primary key,
  claimed_at timestamptz not null default now()
);

create index discord_gateway_events_claimed_at on discord_gateway_events (claimed_at);
