set local lock_timeout = '5s';

-- Approvals camel-bots itself relayed to camelRun for a signed-in person (src/app/builder-approvals.ts). A builder tool
-- call that needs the person's approval runs only when its approved input is here, for that person: an approval that
-- reached camelRun another way does not count.
-- Keyed by (input, owner): a row for one person never stands in for, or blocks, another's. Pruned after 7 days
-- (Builder.pruneCalls).
create table if not exists builder_input_approvals (
  input text not null,
  owner text not null,
  agent text not null,
  at timestamptz not null default now(),
  primary key (input, owner)
);
create index if not exists builder_input_approvals_at on builder_input_approvals (at);
