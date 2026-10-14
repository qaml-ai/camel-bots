-- Triage and the people who work its issues (src/ops/triage.ts; docs/operations/triage-agent.md, "When a person acts
-- on an issue"). Expand-only: code from before this reads these tables as it did.
--   closed_by: who closed the issue last: `agent` (close_issue) or `person` (seen closed on GitHub while ours was open).
--   close_reason: GitHub's state_reason of that close (completed, not_planned, duplicate, ...).
--     A person's close holds the problem: no reopen until an occurrence opens after the close (not_planned: after
--     TriageLimits.notPlannedDays), and never a recurrence counted for what was open when it closed.
--   shown_title: the title camel-triage last set on GitHub. One that differs on GitHub was edited by a person, and is
--     left as they wrote it from then on.
--   held_label: by-design or wontfix, when a person put that label on the issue (HOLD_LABELS): the problem is by design,
--     and nothing is filed or reopened for it until the label is removed. held_at: since when.
alter table triage_issues
  add column closed_by text check (closed_by in ('agent', 'person')),
  add column close_reason text,
  add column shown_title text,
  add column held_label text,
  add column held_at timestamptz;
update triage_issues set closed_by = 'agent', close_reason = 'completed' where state = 'closed';
