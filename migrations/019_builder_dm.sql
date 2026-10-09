-- camel-builder in Discord DMs (src/app/builder-dm.ts), and the builder's limits (Builder.admit):
--   builder_agents.spend_day, spend_agent: the UTC day and the agent the builder's daily spend limit was last set for
--     in camelRun (the agent's own spendLimit, which counts every turn, from the web or Discord).
--   builder_sends: each message a person sent their camel-builder, for the rate limit; kept a day.
--   builder_dm_turns: each turn a person started from a DM. A live one (running, or waiting on their answer to an
--     approval or a question) is leased to the node that follows it: it streams the answer into the DM, posts the
--     cards of what it asks, and follows the run that resumes it once they answer. `request` is the run followed now;
--     `stream` what the current part of the answer has written (src/app/stream.ts); `inputs` the cards posted, by input
--     id: their message, and a question's picks so far.

alter table builder_agents add column spend_day date, add column spend_agent text;

create table builder_sends (
  owner text not null,
  at timestamptz not null default now()
);
create index builder_sends_owner on builder_sends (owner, at);

create table builder_dm_turns (
  id text primary key,
  owner text not null references users (id) on delete cascade,
  agent text not null,
  channel text not null,
  request text not null,
  state text not null check (state in ('running', 'waiting', 'ended')),
  stream jsonb,
  inputs jsonb not null default '{}',
  lease_node text,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index builder_dm_turns_live on builder_dm_turns (state, lease_until) where state <> 'ended';
create index builder_dm_turns_owner on builder_dm_turns (owner, state);
