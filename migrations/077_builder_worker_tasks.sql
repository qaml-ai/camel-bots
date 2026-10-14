-- The tasks camel-builder hands its workers (work_on_bot, src/api/builder.ts), one row each, so a run that handed some
-- can be followed on to the workers' answers (the ChatGPT app's get_builder_reply, BUILDER_DELEGATE always).
--   builder_worker_tasks.request: the worker's run for the task (spawn_<the call's idempotency key>); camel-builder's
--     notification of its end is its run child_<request>.
--   builder_worker_tasks.builder_request: camel-builder's run whose work_on_bot call handed it.
-- Kept a week (pruned as the owner hands more).

create table builder_worker_tasks (
  request text primary key,
  owner text not null references users (id) on delete cascade,
  builder_request text not null,
  bot text not null,
  agent text not null,
  created_at timestamptz not null default now()
);
create index builder_worker_tasks_builder_request on builder_worker_tasks (builder_request);
create index builder_worker_tasks_owner on builder_worker_tasks (owner, created_at);
