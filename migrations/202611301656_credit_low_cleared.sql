-- Remember when a monthly check last found the owner's credits were no longer low.
alter table credit_low_checks add column if not exists cleared_at timestamptz;
