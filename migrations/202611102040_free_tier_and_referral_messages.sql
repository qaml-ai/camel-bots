-- Last successful per-person allowance write to camelRun, in raw micro-USD. A dirty row survives an ambiguous
-- request (camelRun applied it but its reply was lost), including when a first-days account ages out before retry.
create table credit_allowances (
  user_id text primary key references users(id) on delete cascade,
  builder bigint,
  bot bigint,
  applied_at timestamptz,
  dirty boolean not null default true
);

alter table referrals drop constraint referrals_qualified_by_check;
alter table referrals add constraint referrals_qualified_by_check check (qualified_by in ('reach', 'purchase', 'message', 'publish'));
