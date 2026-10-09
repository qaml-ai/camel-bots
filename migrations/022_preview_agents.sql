-- Agent turns in previews (docs/agents.md, "In the test channel"): a preview's agent.send starts a real turn, on an
-- agent of the preview's own, streamed into the test channel and delivered to the draft's `agent` handler there.
--   preview_agents: each (bot, test data generation, code, name, key)'s camelRun agent, made from that code's
--     definition (bot_agent_definitions' `preview:<code>:<name>`), and the tools it may call (its manifest's, as last sent).
--     A reset of the test data deletes its generation's agents.
--   bot_agent_turns.preview: a preview's turn: its owner, generation, which code and who ran it, and the test channel's
--     run its answer streams into (preview_runs.seq). Its cost goes to the owner's builder_preview_spend.

create table preview_agents (
  bot text not null references app_bots (bot) on delete cascade,
  generation integer not null,
  code text not null check (code in ('saved', 'draft')),
  name text not null,
  key text not null,
  agent_id text not null,
  tools jsonb not null default '[]',
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  primary key (bot, generation, code, name, key)
);
create index preview_agents_agent on preview_agents (agent_id);
create index preview_agents_idle on preview_agents (last_used_at);

alter table bot_agent_turns add column preview jsonb;
