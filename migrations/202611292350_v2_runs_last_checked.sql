-- Let EndUserCredits.sweepV2Runs rotate past running/unknown rows instead of wedging on the oldest N rows.
alter table end_user_v2_runs add column if not exists last_checked_at timestamptz;
create index if not exists end_user_v2_runs_sweep on end_user_v2_runs (last_checked_at asc nulls first, created_at asc);
