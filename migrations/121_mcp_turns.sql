-- camel-builder turns started from the MCP server (src/api/mcp.ts), for its funnel logs (mcp_turn_delivered,
-- mcp_turn_abandoned; docs/operations/README.md "Reading the logs"): ids, counts and times only, never text.
--   request_id: the turn's camelRun request id (an answer to camel-builder's question resumes the same one: the row
--     starts over). agent: the owner's camel-builder agent, to ask camelRun whether a turn nobody fetched finished.
--   polls: get_builder_reply calls for it. delivered_at: when its end (done, failed, or a question for the person)
--     reached the client, with that status. abandoned_at: when, 15 minutes on, no client had fetched its end.
-- Rows go after 30 days (the MCP server's sweep).
create table mcp_turns (
  request_id text primary key,
  owner text not null references users (id) on delete cascade,
  agent text not null,
  started_at timestamptz not null default now(),
  polls integer not null default 0,
  delivered_at timestamptz,
  status text,
  abandoned_at timestamptz
);
create index mcp_turns_open on mcp_turns (started_at) where delivered_at is null and abandoned_at is null;
