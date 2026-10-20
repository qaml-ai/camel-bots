-- Self-healing bots, phase 1 (src/ops/healer.ts; docs/operations/self-heal.md). Expand-only: code from before this never
-- reads it.
--   heal_attempts: one row per attempt at fixing a live bot's failure, by its heal worker (the bot's worker, on a
--     scratch copy of the live version): the bot and the live version it failed on (`version`), the version a release
--     made of the fix (`fixed_version`, phase 1b; null in shadow mode), the failure's class, kind and signature
--     (attempted once per bot and signature, the unique index), the mode, how it ended (`state`) and why (`reason`),
--     the worker's agent, scratch volume and prompt, its answer (`summary`), the fix's diff and size, whether `check`
--     passed, the replay's results, what it cost, and when. Team only, like the payloads it was replayed on: no owner's
--     API reads it. Kept 30 days (the watcher prunes it) and deleted with its bot.

create table heal_attempts (
  id bigserial primary key,
  bot text not null,
  version integer not null,
  fixed_version integer,
  class text not null,
  kind text not null,
  signature text not null,
  mode text not null check (mode in ('shadow', 'on')),
  state text not null default 'attempted'
    check (state in ('attempted', 'not_reproduced', 'fix_failed', 'verified', 'over_budget', 'error')),
  reason text,
  event_ids bigint[] not null default '{}',
  agent text,
  volume text,
  prompt text,
  summary text,
  cost_usd numeric(10, 6) not null default 0,
  files_changed integer,
  lines_added integer,
  lines_removed integer,
  diff text,
  check_ok boolean,
  replay jsonb,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create unique index heal_attempts_signature on heal_attempts (bot, signature);
create index heal_attempts_started on heal_attempts (started_at);
