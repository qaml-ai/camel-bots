-- Triage: a feature theme's or report's status is looked at until it has one, and again when it is due
-- (src/ops/triage.ts statusDue; docs/operations/triage-agent.md, "Reading the code"). Expand-only: code from before
-- this reads these tables as it did.
--   status_checked_at: when set_status last looked (changed or confirmed the status); stale after a week.
--   status_requesters: how many had asked for the theme then: someone asking since makes it due again.
--   requester_note_for: the requesters the "this is live now" note was written for (draft_requester_note): one who asks
--     after it is shown as not covered, and the agent is asked to write it again.
alter table triage_issues add column status_checked_at timestamptz, add column status_requesters integer, add column requester_note_for jsonb;
update triage_issues set status_checked_at = status_at, status_requesters = jsonb_array_length(requesters) where status is not null;
update triage_issues set requester_note_for = requesters where requester_note is not null;
