import type pg from "pg";

/**
 * The storage tables in Postgres:
 * - `nodes`: each node's heartbeat, under a session that changes whenever the node fences itself;
 * - `bot_owners`: which node's session serves each bot, and the epoch every acquire advances;
 * - `bot_log`: each committed event's record (its changesets and schema changes, see log.ts), in order, with a hash chain;
 * - `bot_snapshots`: each bot's latest snapshot in object storage, and the log position it covers.
 */
export const STORAGE_SCHEMA = `
create table if not exists nodes (
  node text primary key,
  session text not null,
  expires_at timestamptz not null
);
create table if not exists bot_owners (
  bot text primary key,
  node text,
  session text,
  epoch bigint not null
);
create table if not exists bot_log (
  bot text not null,
  seq bigint not null,
  epoch bigint not null,
  changeset bytea not null,
  hash bytea not null,
  primary key (bot, seq)
);
create table if not exists bot_snapshots (
  bot text primary key,
  seq bigint not null,
  key text not null,
  sha256 text not null,
  hash bytea not null,
  bytes bigint not null,
  created_at timestamptz not null default now()
);
`;

export async function migrateStorage(db: pg.Pool | pg.Client) {
  await db.query(STORAGE_SCHEMA);
}
