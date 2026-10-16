-- Triage: draft replies to people's reports, and issues linked to the pull requests that fix them (src/ops/triage.ts;
-- docs/operations/triage-agent.md). Expand-only: code from before this reads these tables as it did.
--   triage_report_drafts: one draft reply per report (issue_reports: a Get help request, feedback or a bug report) that
--     had no reply from the team an hour after it came, written by the agent (draft_report_reply). Never sent by
--     anything here: a person sends it with `scripts/ops.ts reply <report> --draft`, which stores it as the team's
--     reply (team_messages) and records who sent it, when, and the message (sent_message, sent_at, sent_by).
--   triage_issues.linked_pr, linked_at: the latest merged pull request that names the issue (Refs #n, Fixes #n), and
--     when it was linked. A link newer than the issue's last look at the code makes that look due again (set_status).
--   triage_state.pulls_read_at: up to when merged pull requests were read, by whichever node read them last.
create table triage_report_drafts (
  report text primary key references issue_reports (id) on delete cascade,
  text text not null,
  drafted_at timestamptz not null default now(),
  run text,
  sent_message text,
  sent_at timestamptz,
  sent_by text
);
alter table triage_issues add column linked_pr integer, add column linked_at timestamptz;
alter table triage_state add column pulls_read_at timestamptz;
