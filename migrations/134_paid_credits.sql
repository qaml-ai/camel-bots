-- Paid credits sold through Discord's Premium Apps (docs/paid-credits.md; src/app/purchases.ts): what was bought, what
-- each plan month granted and took away, the purchase events the gateway received, and credits spent on things
-- other than AI. camelRun keeps the balances; these are our records of why each grant, refund and adjustment was made.
-- Amounts taken away are in camelRun's units (micro-USD: a credit is 10,000), since what is left of a month is rarely
-- whole credits; grants are whole credits.

-- Each entitlement to one of our SKUs (one row each, by Discord's id): a pack bought, or a plan (one entitlement for a
-- whole subscription, its months in credit_plan_months). `type` is Discord's entitlement type (4: Application Test
-- Mode, `test`). `deleted`: Discord deleted it (a refund). A pack is granted (granted_at, `credits`), then consumed in
-- Discord (consumed_at; a failed consume tried again from consume_after). A plan has ended_at once its last month's
-- credits were taken away. A refund takes back what was granted: `clawback` is what was set out to take (decided before
-- camelRun is asked, so a retry asks the same), `clawed_back` what was taken, `unrecovered` what the balance didn't have
-- (spent already: owed, taken with a negative adjustment, so the balance goes below zero and the next purchase repays it).
create table credit_purchases (
  entitlement text primary key,
  owner text not null,
  sku text not null,
  product text not null,
  type int not null,
  test boolean not null default false,
  subscription text,
  starts_at timestamptz,
  ends_at timestamptz,
  deleted boolean not null default false,
  received_at timestamptz not null default now(),
  credits int,
  granted_at timestamptz,
  consumed_at timestamptz,
  consume_tries int not null default 0,
  consume_after timestamptz,
  consume_error text,
  ended_at timestamptz,
  deleted_at timestamptz,
  clawback bigint,
  clawed_back_at timestamptz,
  clawed_back bigint,
  unrecovered bigint
);
create index credit_purchases_owner on credit_purchases (owner);
create index credit_purchases_consume on credit_purchases (consume_after) where granted_at is not null and consumed_at is null and not deleted;
create index credit_purchases_plans on credit_purchases (ends_at) where product = 'plan' and ended_at is null;

-- Each plan month granted, by subscription and the period's start: its credits (granted_at null while the grant is
-- under way), and once the next month came or the plan ended, what was left of them taken away (`expired`, decided
-- before camelRun is asked; expired_at once done). `clawed_back`: taken back with a refund of the plan instead.
-- `paid_before`: the person's paid spend on the grant's UTC day before the grant (camelRun's units), which the month's
-- credits didn't pay for.
create table credit_plan_months (
  subscription text not null,
  period_start timestamptz not null,
  owner text not null,
  entitlement text,
  test boolean not null default false,
  period_end timestamptz,
  credits int not null,
  created_at timestamptz not null default now(),
  granted_at timestamptz,
  expired bigint,
  expired_at timestamptz,
  clawed_back boolean not null default false,
  paid_before bigint not null default 0,
  primary key (subscription, period_start)
);
create index credit_plan_months_open on credit_plan_months (owner) where expired_at is null;

-- Each plan subscription as Discord last said (its SUBSCRIPTION_* events, the reconciler's reads): its status (ACTIVE 0,
-- INACTIVE 1, ENDING 2: cancelled, paid to its period's end) and when its period ends. The wallet reads it: an ending
-- plan doesn't renew.
create table credit_subscriptions (
  subscription text primary key,
  owner text not null,
  status int,
  period_end timestamptz,
  updated_at timestamptz not null default now()
);
create index credit_subscriptions_owner on credit_subscriptions (owner);

-- Discord's purchase events (ENTITLEMENT_*, SUBSCRIPTION_*) as a gateway node received them, once each (`key`: the type,
-- the object's id and a hash of the payload, so two connections' copies are one row), handled by whichever node holds
-- the purchases lease: done_at once handled, else tried again from next_at.
create table credit_events (
  id bigserial primary key,
  key text not null unique,
  type text not null,
  data jsonb not null,
  node text,
  received_at timestamptz not null default now(),
  tries int not null default 0,
  next_at timestamptz not null default now(),
  done_at timestamptz,
  error text
);
create index credit_events_due on credit_events (next_at) where done_at is null;

-- Credits a person spent on something other than AI (PaidCredits.spend): a bot's month without the "Made with camelAI"
-- line. Once per key; a refused spend is not recorded.
create table credit_spends (
  key text primary key,
  owner text not null,
  credits int not null,
  reference text,
  spent_at timestamptz not null default now()
);
create index credit_spends_owner on credit_spends (owner, spent_at);
