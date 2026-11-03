-- A plan month whose credits are a camelRun lot that expires at the period's end (granted with expiresAt, or marked by
-- the plan-lots migration, scripts/ops.ts plan-lots): camelRun takes what is left of it away, not expireMonth.
alter table credit_plan_months add column lot boolean not null default false;
