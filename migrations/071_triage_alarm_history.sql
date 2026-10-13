-- Triage: alarms' changes of state, from CloudWatch's history (src/ops/triage.ts pollAlarms;
-- docs/operations/triage-agent.md "AWS alarms"). Reading only each alarm's state at the tick missed one that went to
-- ALARM and back to OK between two ticks; now the tick also reads what changed since the last one.
--   triage_alarm_events: each change to ALARM or OK that was applied, once: (the alarm's occurrence, when, to what).
--     The same change read again (the next poll's overlap, the other node's tick, a retry) is already here, and
--     changes nothing. Also how often an alarm fired lately, which decides whether one that cleared by itself is
--     worth an issue.
--   triage_state.alarms_polled_at: up to when the alarms' history was read, by whichever node read it last: the next
--     poll, on any node and after any redeploy, reads from there. Null until the first one.
-- The alarms' occurrences so far become their first events, so what was counted is not counted again.
create table triage_alarm_events (
  finding text not null,
  at timestamptz not null,
  state text not null check (state in ('ALARM', 'OK')),
  primary key (finding, at, state)
);
create index triage_alarm_events_at on triage_alarm_events (at);
alter table triage_state add column alarms_polled_at timestamptz;

insert into triage_alarm_events (finding, at, state)
select finding, opened_at, 'ALARM' from triage_occurrences where source = 'alarm'
union
select finding, resolved_at, 'OK' from triage_occurrences where source = 'alarm' and resolved_at is not null
on conflict do nothing;
