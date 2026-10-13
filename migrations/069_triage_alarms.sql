-- Triage: AWS alarms as occurrences (src/ops/triage.ts pollAlarms, docs/operations/triage-agent.md "AWS alarms"). On
-- each tick the triage tools read CloudWatch's alarms (DescribeAlarms, by name prefix) and keep them in
-- triage_occurrences beside the watcher's findings:
--   source: 'watcher' (kept in step with ops_findings) or 'alarm' (kept in step with CloudWatch: the watcher's sync
--     leaves it be). An alarm's row is `alarm:<region>:<name>`, its problem `alarm:<name>`, class platform_fault.
--   detail: for an alarm, AWS's reason for its state and the description we gave it.
--   event_at: the alarm's StateUpdatedTimestamp as last read, which tells a new change of state from the same one read again.
alter table triage_occurrences add column source text not null default 'watcher' check (source in ('watcher', 'alarm')),
  add column detail jsonb, add column event_at timestamptz;
