-- Referral attribution and credit reservations. A month is reserved before camelRun is asked, so retries cannot
-- spend the budget or a referrer's cap twice. Credits have no expiry; voids only recover an available balance.
create table referral_codes (
  user_id text primary key references users(id) on delete cascade,
  code text not null unique,
  created_at timestamptz not null default now(),
  disabled_at timestamptz
);
create table referrals (
  friend text primary key references users(id) on delete cascade,
  referrer text not null references users(id) on delete cascade,
  code text not null,
  claimed_at timestamptz not null default now(),
  state text not null default 'pending' check (state in ('pending','qualified','granted','capped','expired','void')),
  friend_deferred boolean not null,
  friend_month date,
  friend_granted_at timestamptz,
  qualified_at timestamptz,
  qualified_by text check (qualified_by in ('reach','purchase')),
  referrer_month date,
  referrer_granted_at timestamptz,
  voided_at timestamptz,
  void_reason text,
  signals jsonb not null default '{}',
  -- The refund amount is kept before posting. A zero refund is finished too: a later purchase is never taken.
  friend_refund_amount bigint,
  friend_refunded_at timestamptz,
  referrer_refund_amount bigint,
  referrer_refunded_at timestamptz
);
create index referrals_referrer_cap on referrals(referrer, referrer_month) where referrer_month is not null;
create index referrals_pending on referrals(state, claimed_at);
create index referrals_friend_budget on referrals(friend_month) where friend_month is not null;
create index referrals_referrer_budget on referrals(referrer_month) where referrer_month is not null;
alter table oauth_states add column referral_code text;
