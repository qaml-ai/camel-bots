-- A bot's builder agent as last set up (src/api/builder.ts, ensureAgent): opening the builder skips camelRun while the
-- setup is unchanged.
--   app_bots.builder_agent: the agent's id.
--   app_bots.builder_setup: what it was set up with (the definition and its revision, the owner, the draft volume
--     mounted at /bot), as ensureAgent writes it.

alter table app_bots add column builder_agent text;
alter table app_bots add column builder_setup text;
