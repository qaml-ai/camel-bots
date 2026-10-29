-- Why the triage agent's last tick moved nothing (src/ops/triage.ts tick; scripts/ops.ts triage's "last tick"): camelRun
-- refusing its run (out of the triage bucket's credit, the agent's spend limit) or any other failure, or a run the tick
-- would not start. Null once a tick goes through. Expand-only: older code never reads them.
alter table triage_state add column tick_failure text, add column tick_failed_at timestamptz;
