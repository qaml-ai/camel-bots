-- The alert-triage agent's tool server (src/ops/triage.ts, docs/operations/triage-agent.md): what it filed, what it
-- would have filed, and what holds it back. Titles, issue text and labels the agent wrote from the team's read-only
-- ops rows; never a token, a message or a secret.
--   triage_issues: one row per problem key and mode, the tools' own record of the issue for it, so one key is one
--     issue. `dry` rows are the dry run's pretend issues (number null): leaving dry-run starts from the live rows, never
--     from these. `number` is GitHub's. `body` is the text it was opened with (later news goes in comments).
--     `requesters`: for a feature request, the internal user ids who asked, each once. `reopens` counts on `reopen_day`.
--   triage_writes: every write the tools were asked for, done or not. `outcome`: done (GitHub changed, or a digest
--     sent), dry (dry-run: recorded here and nothing else), refused (a cap, the breaker, a rule: `reason`), failed
--     (GitHub or the mailer failed: `reason`). `idempotency_key` is camelRun's for the call, on done and dry rows only:
--     the same call again answers `result` and writes nothing. `run` is the camelRun request the call was made in.
--   triage_state: one row. `fingerprint`: what the last tick that woke the agent saw (the open findings, the latest
--     report), so a tick with nothing new costs no model call. `spend_day`: the UTC day the agent's camelRun spend
--     limit was last set afresh for. `github_failures` in a row, and `breaker_until`: no write before then.
create table triage_issues (
  key text not null,
  dry boolean not null,
  number integer,
  state text not null check (state in ('open', 'closed')),
  class text not null,
  severity text check (severity in ('warn', 'critical')),
  title text not null,
  body text not null,
  labels jsonb not null default '[]',
  requesters jsonb not null default '[]',
  opened_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  commented_at timestamptz,
  closed_at timestamptz,
  reopen_day date,
  reopens integer not null default 0,
  primary key (key, dry)
);

create table triage_writes (
  id bigserial primary key,
  at timestamptz not null default now(),
  action text not null check (action in ('open', 'reopen', 'update', 'comment', 'label', 'close', 'digest', 'prompt')),
  key text not null,
  dry boolean not null,
  outcome text not null check (outcome in ('done', 'dry', 'refused', 'failed')),
  reason text,
  issue integer,
  run text,
  idempotency_key text unique,
  detail jsonb,
  result jsonb
);
create index triage_writes_at on triage_writes (at);
create index triage_writes_run on triage_writes (run) where run is not null;

create table triage_state (
  id boolean primary key default true check (id),
  fingerprint jsonb,
  ticked_at timestamptz,
  spend_day date,
  github_failures integer not null default 0,
  breaker_until timestamptz
);
insert into triage_state default values;
