-- Bot storage (src/storage): node heartbeats and bot ownership (ownership.ts), each bot's log of committed events and
-- its latest snapshot in object storage (log.ts).

-- Each node's heartbeat, under a session that changes whenever the node fences itself.
create table nodes (
  node text primary key,
  session text not null,
  expires_at timestamptz not null
);

-- Which node's session serves each bot, and the epoch every acquire advances (it fences the owner's writes).
create table bot_owners (
  bot text primary key,
  node text,
  session text,
  epoch bigint not null
);

-- Each committed event's record (changesets, schema changes, AUTOINCREMENT counters), in order, with its hash chain link.
create table bot_log (
  bot text not null,
  seq bigint not null,
  epoch bigint not null,
  changeset bytea not null,
  hash bytea not null,
  primary key (bot, seq)
);

-- Each bot's latest snapshot, and the log position (and chain link) it covers.
create table bot_snapshots (
  bot text primary key,
  seq bigint not null,
  key text not null,
  sha256 text not null,
  hash bytea not null,
  bytes bigint not null,
  created_at timestamptz not null default now()
);
