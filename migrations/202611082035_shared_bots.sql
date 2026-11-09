-- Shared bots (src/api/sharing.ts, src/api/bot-managers.ts): a bot its owner shares has collaborators, who join with
-- its invite link, and one manager agent (a top-level camelRun agent), the only writer of its draft. Each person keeps
-- their own camel-builder chat: for a shared bot it sends the change to the manager agent as a brief (work_on_bot),
-- and the manager agent's answer comes back to that person's camel-builder.
--   bot_shares: a shared bot, from when its owner shared it. Unsharing deletes the row, and with it the collaborators
--     and the invite links; the manager agent, its conversation and the briefs stay.
--   bot_collaborators: the people working on a shared bot besides its owner, from its invite link. Every check reads
--     this table as it is now (src/api/sharing.ts botAccess).
--   bot_invites: a shared bot's invite link, at most one live (a new one revokes the one before): the token is 32 random
--     bytes, given only once, kept as its SHA-256. Anyone signed in may join with it until it expires or is revoked.
--   bot_managers: a shared bot's manager agent, made on its first brief; objective is its one line on what it works
--     toward, from its answers.
--   manager_briefs: each brief sent to a manager agent: who asked (person, their camel-builder and the run that sent it),
--     their words as they wrote them (words) and camel-builder's brief (task), the manager agent's run (request) and the
--     run that gives its answer to the person's camel-builder (notice). status: queued, running, done, failed, asked_back
--     (it answered with questions), stopped. state: pending (waiting here: camel-bots gives the manager agent one brief
--     at a time, checking the person still works on the bot as it does), sent (the manager agent has it; one a bot at
--     most), ended (its run settled), delivered (the person's camel-builder has the answer), undelivered (given up on).
--     prompt: the brief as the manager agent gets it; sent_at, when it was last sent, and resends, how many times
--     again (camelRun never showed it). What it made: preview_runs, saved_hash (the
--     code it saved), released_version (the release that first took that code in). It is also the bot's activity list
--     (GET /api/bots/:id/activity): who asked, a summary and a status, never the words or the brief.

create table bot_shares (
  bot text primary key references app_bots (bot) on delete cascade,
  shared_at timestamptz not null default now()
);

create table bot_collaborators (
  bot text not null references bot_shares (bot) on delete cascade,
  person text not null references users (id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (bot, person)
);
create index bot_collaborators_person on bot_collaborators (person);

create table bot_invites (
  id text primary key,
  bot text not null references bot_shares (bot) on delete cascade,
  token_hash text not null unique,
  created_by text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  joined integer not null default 0
);
create index bot_invites_live on bot_invites (bot) where revoked_at is null;

create table bot_managers (
  bot text primary key references app_bots (bot) on delete cascade,
  agent text not null,
  created_at timestamptz not null default now(),
  objective text,
  objective_at timestamptz
);

create table manager_briefs (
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
  prompt text not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'asked_back', 'stopped')),
  saved_hash text,
  preview_runs integer[],
  released_version integer,
  sent_at timestamptz,
  resends integer not null default 0,
  state text not null default 'pending' check (state in ('pending', 'sent', 'ended', 'delivered', 'undelivered')),
  output jsonb,
  error text,
  cost_usd double precision,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  delivered_at timestamptz
);
create index manager_briefs_open on manager_briefs (created_at) where state in ('pending', 'sent', 'ended');
create unique index manager_briefs_one_sent on manager_briefs (bot) where state = 'sent';
create index manager_briefs_builder_request on manager_briefs (builder_request) where builder_request is not null;
create index manager_briefs_bot on manager_briefs (bot, created_at);
