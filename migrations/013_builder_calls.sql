-- What camel-builder's tools did that must happen once (src/api/builder.ts, once): camelRun calls a tool again with the
-- same idempotency key after a lost connection or once the person answered, and such a call gets the first one's result
-- instead of making a second bot (or release).
--   builder_calls.key: the agent and the call's idempotency key, claimed by the first attempt.
--   builder_calls.result: what the call answered; null while it runs.
--   builder_calls.created_at: when it was claimed (a claim left without a result is let go after a while).

create table builder_calls (
  key text primary key,
  owner text not null references users (id) on delete cascade,
  tool text not null,
  result jsonb,
  created_at timestamptz not null default now()
);
