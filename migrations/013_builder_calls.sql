-- What camel-builder's tools did that must happen once (src/api/builder.ts, once): camelRun calls a tool again with the
-- same idempotency key after a lost connection or once the person answered, and such a call gets the first one's result
-- instead of making a second bot (or release).
--   builder_calls.key: the agent and the call's idempotency key, claimed by the first attempt.
--   builder_calls.claim: the attempt that holds it (a claim left without a result is taken over after a while, and the
--     attempt it was taken from then records nothing).
--   builder_calls.result: what the call did, kept small (the bot, the version): its answer is made again from it. Null
--     while it runs.
--   builder_calls.created_at: when it was claimed. Rows go after 48 hours: camelRun calls again within a day.

create table builder_calls (
  key text primary key,
  owner text not null references users (id) on delete cascade,
  tool text not null,
  claim text not null,
  result jsonb,
  created_at timestamptz not null default now()
);
create index builder_calls_created_at on builder_calls (created_at);
