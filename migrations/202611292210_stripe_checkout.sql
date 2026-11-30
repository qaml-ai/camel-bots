create table if not exists stripe_customers (
  owner text primary key references users(id) on delete cascade,
  customer_id text not null unique,
  created_at timestamptz not null default now()
);
alter table credit_purchases
  add column if not exists provider text not null default 'discord',
  add column if not exists amount_cents int,
  add column if not exists fee_cents int,
  add column if not exists payment_method text;
alter table credit_subscriptions
  add column if not exists provider text not null default 'discord',
  add column if not exists customer_id text,
  add column if not exists product text,
  add column if not exists stripe_event_time bigint,
  add column if not exists stripe_deleted boolean not null default false;
alter table credit_plan_months
  add column if not exists provider text not null default 'discord',
  add column if not exists lot_key text;
create index if not exists credit_purchases_discord_consume on credit_purchases (consume_after)
  where provider = 'discord' and granted_at is not null and consumed_at is null and not deleted;
create index if not exists credit_purchases_provider_granted on credit_purchases (provider, granted_at);
create index if not exists credit_subscriptions_provider_owner on credit_subscriptions (provider, owner);
create index if not exists credit_plan_months_provider_open on credit_plan_months (provider, owner) where expired_at is null;

-- The entitlement spans renewals and upgrades. Keep each invoice's original grant and cash amounts for later refunds.
create table if not exists stripe_invoices (
  invoice text primary key, entitlement text not null references credit_purchases(entitlement) on delete cascade,
  payment_intent text, charge text, product text not null, credits int not null, lot_key text,
  amount_cents int, fee_cents int, payment_method text, paid_at timestamptz not null default now()
);
create index if not exists stripe_invoices_pi on stripe_invoices (payment_intent);
create index if not exists stripe_invoices_charge on stripe_invoices (charge);
create index if not exists credit_plan_months_lot_key on credit_plan_months (lot_key) where lot_key is not null;
create index if not exists stripe_invoices_entitlement on stripe_invoices (entitlement);

-- A charge snapshot carries the cumulative refund. Persist the delta and its ledger split before posting either entry.
create table if not exists stripe_refunds (
  payment text not null, cumulative_cents int not null, entitlement text not null references credit_purchases(entitlement) on delete cascade,
  cents int not null, recovered bigint not null, owed bigint not null, lot_key text, full_refund boolean not null,
  done_at timestamptz, primary key (payment, cumulative_cents)
);
create index if not exists stripe_refunds_entitlement on stripe_refunds (entitlement);
create table if not exists stripe_request_limits (
  owner text not null references users(id) on delete cascade, route text not null,
  started_at timestamptz not null default now(), attempts int not null default 1, primary key (owner, route)
);
