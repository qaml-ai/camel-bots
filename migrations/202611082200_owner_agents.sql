-- Owner agents (OWNER_AGENTS, src/api/owner-agents.ts): one top-level camelRun agent per bot, the only writer of its
-- draft once it has one. camel-builder hands it each change (work_on_bot); camel-bots prompts it and brings its answer
-- back to the camel-builder that asked.
--   bot_owner_agents: a bot's owner agent, made on its first handed-off change. A bot that has one keeps it while
--     OWNER_AGENTS isn't off, whatever the percentage (sticky); retired_at (an operator's `owner-agents retire`) sends the
--     bot back to camel-builder's own path, and the camelRun agent and its conversation stay.
--   owner_agent_tasks: each task handed to one: who asked (person, their camel-builder and its run that handed it),
--     the owner agent's run (request) and camel-builder's run for its answer (notice). state: sent (the owner agent has
--     it, queued or running), ended (its run settled: output or error kept), delivered (camel-builder has the answer),
--     undelivered (given up on delivering).
--   Each task is also the bot's activity record (GET /api/bots/:id/activity): the person's words as they wrote them
--     (words) and camel-builder's brief (task), status (queued, running, done, failed, asked_back: it ended with
--     questions, stopped), what it produced (preview_runs: the test-channel runs it made; saved_hash: the code it saved;
--     released_version: the release that first took that code in). A version's requesters are the people whose tasks
--     name it. bot_owner_agents.objective: the owner agent's one line on what it is working toward, from its answers.
--   builder_agents.desk_prompt: a hash of the front-desk prompt set on this camel-builder (PATCH configuration
--     systemPrompt); null while it has its definition's own.

create table bot_owner_agents (
  bot text primary key references app_bots (bot) on delete cascade,
  agent text not null,
  created_at timestamptz not null default now(),
  retired_at timestamptz,
  retired_by text,
  objective text,
  objective_at timestamptz
);
create index bot_owner_agents_agent on bot_owner_agents (agent);

create table owner_agent_tasks (
  id text primary key,
  bot text not null references app_bots (bot) on delete cascade,
  agent text not null,
  person text not null references users (id) on delete cascade,
  builder_agent text not null,
  builder_request text,
  call_key text unique,
  request text not null,
  notice text not null,
  task text not null,
  words text,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'asked_back', 'stopped')),
  saved_hash text,
  preview_runs integer[],
  released_version integer,
  state text not null default 'sent' check (state in ('sent', 'ended', 'delivered', 'undelivered')),
  output jsonb,
  error text,
  cost_usd double precision,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  delivered_at timestamptz
);
create index owner_agent_tasks_open on owner_agent_tasks (created_at) where state in ('sent', 'ended');
create index owner_agent_tasks_builder_request on owner_agent_tasks (builder_request) where builder_request is not null;
create index owner_agent_tasks_bot on owner_agent_tasks (bot, created_at);

alter table builder_agents add column desk_prompt text;
