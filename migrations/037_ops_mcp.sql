-- The team's read-only operations MCP endpoint (/ops/mcp, src/ops/mcp.ts), signed in with the same OAuth server:
--   mcp_grants.resource: what the grant's tokens act on, /mcp ('bots') or /ops/mcp ('ops'); a token works at its own only.

alter table mcp_grants add column resource text not null default 'bots' check (resource in ('bots', 'ops'));
