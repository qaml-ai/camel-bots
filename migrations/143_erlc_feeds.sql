-- ER:LC's logs as events (src/app/erlc-feed.ts): camel reads each private server's logs once for every bot that hears
-- it, and delivers what is new.
--   erlc_feeds: a released bot that hears ER:LC (its manifest's `erlc`): the name of its secret holding the server's
--     key, the kinds of entries it hears, and the server (the key's part after the dash, not secret) once known.
--   erlc_servers: each server read: its cursor (the newest second of logs seen, and that second's entries), when it is
--     next due, a node's claim on it, and its failures in a row with the last one's words.

create table erlc_feeds (
  bot text primary key references discord_bots (bot) on delete cascade,
  secret text not null,
  events text[] not null,
  server text,
  updated_at timestamptz not null default now()
);
create index erlc_feeds_server on erlc_feeds (server);

create table erlc_servers (
  server text primary key,
  name text not null default '',
  cursor jsonb,
  next_at timestamptz not null default now(),
  claimed_until timestamptz,
  failures integer not null default 0,
  last_error text
);
create index erlc_servers_due on erlc_servers (next_at);
