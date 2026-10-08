-- One camel-builder agent per user (src/api/builder.ts): it builds and looks after all of its user's bots in one
-- conversation, with the draft of the bot it works on mounted at /bot.
--   builder_agents.agent: the camelRun agent's id.
--   builder_agents.setup: what it was set up with (the definition, its revision and the owner), as ensureAgent writes
--     it: opening the chat skips camelRun while it is unchanged.
--   builder_agents.open_bot: the bot whose draft volume is mounted at /bot (open_bot), if any.
-- The per-bot agents' app_bots.builder_agent and builder_setup are no longer read or written.

create table builder_agents (
  owner text primary key references users (id) on delete cascade,
  agent text not null,
  setup text not null,
  open_bot text references app_bots (bot) on delete set null,
  updated_at timestamptz not null default now()
);
create index builder_agents_open_bot on builder_agents (open_bot) where open_bot is not null;
