-- Test channels that copy a real server (docs/test-server-copy.md), counted by UTC day (src/app/test-server-counts.ts;
-- scripts/ops.ts test-servers, the ops connector's test_servers, the dashboard's Usage tab): test runs on a copy or on
-- the made-up server and why, what runs on a copy caught, camel-builder's read of the copy and its "Which server is this
-- bot for?" card, and the web picker. `actor`: who ran the test (person or builder), '' where that doesn't apply. Owner
-- and bot ids only: never a server's, channel's or role's name. A kind is a name in code (TEST_SERVER_KINDS), not checked
-- here, so a new kind needs no migration. Kept for good: a row a day per kind, actor, owner and bot that had one. A
-- deleted bot's rows keep their counts but lose its id and owner (forgetTestServerBot, Bots.remove).
create table test_server_counts (
  day date not null,
  kind text not null,
  actor text not null default '',
  owner text not null,
  bot text not null,
  n bigint not null default 0,
  primary key (day, kind, actor, owner, bot)
);
