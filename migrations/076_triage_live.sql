-- Triage going live (src/ops/triage.ts; docs/operations/triage-agent.md, "Going live"). Expand-only: code from
-- before this reads these tables as it did.
--   triage_state.labels_missing: the labels of TRIAGE_LABELS the repository does not have and the GitHub App could not
--     make (GitHub refused). Issues are filed without them meanwhile, and the daily digest names them. Empty when
--     every label is there, or nothing live was written yet.
alter table triage_state add column labels_missing jsonb not null default '[]';
