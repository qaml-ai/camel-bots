-- Triage: issues are problems, findings are occurrences (src/ops/triage.ts, docs/operations/triage-agent.md).
--   triage_occurrences: one row per watcher finding key, kept in step with ops_findings by the triage tools: the
--     problem it belongs to now (its check and cause, not its bot: app_status:needs_token), the bot and its owner
--     when it is about one, when it was first seen, when this opening began, last seen and resolved, and how many
--     times it opened. `draft`: a reply the agent drafted for the owner of a user's fault, for the team to read
--     (scripts/ops.ts triage) and send themselves or not: never sent by anything here, never put in GitHub.
--   triage_issues.key is now a problem's key (or feature:<slug>). `recurrences`: times it was reopened because the
--     problem came back. `noted`: how many were affected when it was opened or last commented (a comment needs twice
--     that, or worse). `rendered`: a hash of the title and text last written, so it is rewritten only when they change.
--   triage_writes gains the action `draft`.
-- The dry run so far kept one pretend issue per finding: those rows are cleared, and the tick's memory with them, so
-- the first tick after this sees every problem as new and the dry run goes on under the new keys. Real issues
-- (dry = false) are left as they are; production has none (it has only ever run in dry-run).
create table triage_occurrences (
  finding text primary key,
  problem text not null,
  "check" text not null,
  class text not null,
  severity text not null,
  bot text,
  bot_name text,
  owner text,
  summary text not null,
  first_seen timestamptz not null,
  opened_at timestamptz not null,
  last_seen timestamptz not null,
  resolved_at timestamptz,
  count integer not null default 1,
  draft text,
  drafted_at timestamptz
);
create index triage_occurrences_problem on triage_occurrences (problem);

alter table triage_issues add column recurrences integer not null default 0, add column noted integer not null default 0, add column rendered text;
alter table triage_writes drop constraint triage_writes_action_check;
alter table triage_writes add constraint triage_writes_action_check check (action in ('open', 'reopen', 'update', 'comment', 'label', 'close', 'digest', 'prompt', 'draft'));

delete from triage_issues where dry;
update triage_state set fingerprint = null;
