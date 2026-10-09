-- Bots' camelRun agents (docs/agents.md, src/app/agents.ts and turns.ts):
--   bot_agent_definitions: the camelRun definition each of a bot's manifest agents is, as its last release set it.
--   bot_agents: the camelRun agent of each (bot, agent name, key), made on its first send; idle ones are deleted.
--   bot_agent_turns: each turn a bot started. A running turn is leased to the node that watches it (streams it, and
--     reads its outcome); an ended one waits to be delivered to the bot's `agent` handler, then is kept a while for
--     the activity view. interaction_token is a command's response while its turn streams into it, and only then.

create table bot_agent_definitions (
  bot text not null,
  name text not null,
  definition_id text not null,
  revision integer not null,
  primary key (bot, name)
);

create table bot_agents (
  bot text not null,
  name text not null,
  key text not null,
  agent_id text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  primary key (bot, name, key)
);
create index bot_agents_idle on bot_agents (last_used_at);
create index bot_agents_agent on bot_agents (agent_id);

create table bot_agent_turns (
  id text primary key,
  bot text not null,
  name text not null,
  key text not null,
  agent_id text not null,
  state text not null check (state in ('running', 'ended', 'delivered')),
  guild text,
  channel text,
  user_id text,
  user_name text,
  data jsonb not null default '{}',
  -- The stream's target and what it has written (src/app/stream.ts), or null for a turn that streams nothing.
  stream jsonb,
  interaction_token text,
  interaction_app text,
  -- The turn's spend limit as sent (the least of its own and what was left of the bot's day), what it cost, and how
  -- it ended: the agent event's phase, text, stop and error.
  budget_usd numeric not null,
  outcome jsonb,
  cost_usd numeric,
  lease_node text,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  delivered_at timestamptz
);
create index bot_agent_turns_live on bot_agent_turns (state, lease_until) where state <> 'delivered';
create index bot_agent_turns_bot on bot_agent_turns (bot, state);
create index bot_agent_turns_agent on bot_agent_turns (agent_id, state);
