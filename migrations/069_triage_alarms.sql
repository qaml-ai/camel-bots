-- Triage: AWS alarms as occurrences (src/ops/triage.ts ingest_alarm, docs/operations/triage-agent.md). An alarm state
-- change reaches a camelRun webhook channel from EventBridge, and the channel's agent hands the delivery to
-- ingest_alarm, which keeps it in triage_occurrences beside the watcher's findings:
--   source: 'watcher' (kept in step with ops_findings) or 'alarm' (kept by ingest_alarm alone: the watcher's sync
--     leaves it be). An alarm's row is `alarm:<region>:<name>`, its problem `alarm:<name>`, class platform_fault.
--   detail: for an alarm, what the event said: account, region, the alarm's name and description, AWS's reason.
--   event_at: when the last state change kept happened, so an older or repeated delivery changes nothing.
--   triage_writes gains the action `alarm`: each state change recorded (done) or left out (refused, with why).
alter table triage_occurrences add column source text not null default 'watcher' check (source in ('watcher', 'alarm')),
  add column detail jsonb, add column event_at timestamptz;
alter table triage_writes drop constraint triage_writes_action_check;
alter table triage_writes add constraint triage_writes_action_check check (action in ('open', 'reopen', 'update', 'comment', 'label', 'close', 'digest', 'prompt', 'draft', 'alarm'));
