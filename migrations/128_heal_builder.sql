-- Live healing uses the owner's builder. Persist its current request so later watcher rounds follow it after restart.
alter table heal_attempts drop constraint heal_attempts_state_check;
alter table heal_attempts add constraint heal_attempts_state_check check (state in
  ('attempted', 'not_reproduced', 'fix_failed', 'verified', 'over_budget', 'error', 'prompted', 'published', 'fixed', 'declined', 'failed'));
alter table heal_attempts add column request_id text;
alter table heal_attempts add column request_cost_usd numeric(10, 6) not null default 0;
