-- Keep each builder's original agent ID in agent. v2_agent names its prepared v2 destination.
alter table builder_agents add column v2_agent text check (v2_agent <> '');
create unique index builder_agents_v2_destination on builder_agents (v2_agent) where v2_agent is not null;
create index builder_agents_v2_agent on builder_agents (agent) where runtime = 'v2' and v2_agent is not null;
