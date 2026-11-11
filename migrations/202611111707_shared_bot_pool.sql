-- Re-apply every person's allowances once, even if their amounts did not change.
-- Old nodes cannot mark the new shape applied by clearing dirty during a rolling deploy.
alter table credit_allowances add column pool_version integer not null default 0;
comment on column credit_allowances.bot is 'The owner shared bots pool, in raw micro-USD per UTC day';
