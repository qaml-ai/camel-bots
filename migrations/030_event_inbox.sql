-- Events from outside (gateway messages, interactions, repeating schedules) written before their bots run
-- (src/app/inbox.ts; docs/operations/deploy-safety.md). `key` is the event's identity and the dedup claim (overlapping
-- gateway sessions, RESUME replays); `node`/`session` name the node running it (null once let go to be retried at
-- `due_at`); a row whose node's heartbeat expired is run again elsewhere. Done rows are pruned after a day.

create table event_inbox (
  key text primary key,
  events jsonb not null,
  node text,
  session text,
  attempts integer not null default 1,
  due_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  done_at timestamptz,
  -- Set when it was given up on: why.
  dropped text
);

create index event_inbox_pending on event_inbox (due_at) where done_at is null;
create index event_inbox_done on event_inbox (done_at) where done_at is not null;
