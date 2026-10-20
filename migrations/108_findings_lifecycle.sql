-- Waiting findings remain unresolved and keep the existing one-unresolved-row-per-key index.
alter table ops_findings add column state text not null default 'open'
  check (state in ('open', 'waiting_on_owner', 'resolved', 'abandoned'));
alter table ops_findings add column attention_at timestamptz;
alter table ops_findings add column waiting_detail jsonb;
update ops_findings set state = case when resolved_at is null then 'open' else 'resolved' end;
