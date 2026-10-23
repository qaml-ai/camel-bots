-- Live healing uses the owner's builder. Persist its current request so later watcher rounds follow it after restart.
alter table heal_attempts drop constraint heal_attempts_state_check;
alter table heal_attempts add constraint heal_attempts_state_check check (state in
  ('attempted', 'not_reproduced', 'fix_failed', 'verified', 'over_budget', 'error', 'prompted', 'published', 'fixed', 'declined', 'failed'));
alter table heal_attempts add column request_id text;
alter table heal_attempts add column request_cost_usd numeric(10, 6) not null default 0;
alter table heal_attempts add column idle_checked_at timestamptz not null default now();
alter table builder_sends add column source text not null default 'owner';
alter table bot_versions add column parent_version integer;
drop index heal_attempts_signature;
create unique index heal_attempts_signature on heal_attempts (bot, signature, mode);
