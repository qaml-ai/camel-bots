-- Gateway connections leased across gateway nodes (src/discord/gateway-leases.ts; DISCORD_SHARDS=leased). Expand-only:
-- nodes from before this, and nodes with static shards, never read these.
--   gateway_members: the nodes taking gateway leases, under their heartbeat's session (nodes). A draining node deletes
--     its row first, so the others stop choosing it.
--   gateway_leases: which node's session runs each connection: `shared:<shard>/<total>` for the camel app's shards,
--     `app:<application id>` for an own app's. Live while its session's heartbeat is; a dead node's are taken over.
create table if not exists gateway_members (
  node text primary key,
  session text not null,
  joined_at timestamptz not null default now()
);

create table if not exists gateway_leases (
  unit text primary key,
  node text not null,
  session text not null,
  epoch bigint not null default 1,
  taken_at timestamptz not null default now()
);

create index if not exists gateway_leases_session on gateway_leases (session);
