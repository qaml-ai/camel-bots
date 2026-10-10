-- camel-builder's workers (src/api/bot-workers.ts): one camelRun agent per bot, which camel-builder hands tasks
-- (work_on_bot) and which works on the bot's draft in the background.
--   bot_workers.agent: the worker's camelRun agent id (key bot-worker-<bot>), whose tools answer for this bot only.
--   bot_workers.call_key: the work_on_bot call that last handed it a task (`<builder agent>:<idempotency key>`): the
--     call made again is that task, not a second one.
--   bot_workers.started_at: when that task was handed over. A worker holds its bot while camelRun says it is busy (or
--     for a moment after this, before camelRun shows its run).
-- No foreign key to app_bots: a bot's worker is deleted (in camelRun, then here) as the bot is.

create table bot_workers (
  bot text primary key,
  owner text not null references users (id) on delete cascade,
  agent text not null,
  call_key text,
  started_at timestamptz
);
create index bot_workers_owner on bot_workers (owner);
create index bot_workers_agent on bot_workers (agent);

-- A DM turn that handed bots to workers is followed on (src/app/builder-dm.ts): each worker gets a turn of its own,
-- `queued` while the worker works, whose status line in the DM says how it ended; then `request` is camel-builder's run
-- for the worker's notification (child_<the worker's request>), which streams into the DM as any turn.
--   builder_dm_turns.worker: { agent, request (the worker's run), bot, message (the status line), endedAt }.
alter table builder_dm_turns add column worker jsonb;
alter table builder_dm_turns drop constraint builder_dm_turns_state_check;
alter table builder_dm_turns add constraint builder_dm_turns_state_check check (state in ('running', 'waiting', 'queued', 'ended'));
