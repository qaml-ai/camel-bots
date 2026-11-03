-- How each spend was posted to camelRun: a refund before spends (2026-11-03), a spend after. Its key again is camelRun's
-- IDEMPOTENCY_CONFLICT when it was posted as a refund: taken already (src/app/purchases.ts spend).
alter table credit_spends add column posted_as text not null default 'refund' check (posted_as in ('refund', 'spend'));
