set local lock_timeout = '5s';

alter table credit_subscriptions add column if not exists tier text;
alter table credit_plan_months add column if not exists tier text;
alter table made_with_owners add column if not exists tier text;

create index if not exists credit_purchases_tier_plans on credit_purchases (owner, received_at desc)
  where product in ('plan', 'pro') and not deleted and ended_at is null;
