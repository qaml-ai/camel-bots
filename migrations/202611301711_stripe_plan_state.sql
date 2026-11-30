set local lock_timeout = '5s';

-- Stripe's view of a subscription, kept apart from what was paid (src/app/stripe-purchases.ts, "Stripe plan state").
-- product/tier on credit_subscriptions and credit_purchases now mean the paid product; requested_product is what the
-- subscription's items ask for (an upgrade not paid yet). paid_through is the end of the newest paid period.
alter table credit_subscriptions
  add column if not exists requested_product text,
  add column if not exists stripe_status text,
  add column if not exists cancel_at_period_end boolean,
  -- Invoice events carry a status but no item or renewal settings. Keep the latest subscription snapshot.
  add column if not exists stripe_snapshot_time bigint,
  add column if not exists stripe_period_end timestamptz,
  add column if not exists paid_through timestamptz,
  add column if not exists stripe_ended_at bigint,
  add column if not exists cancel_requested_at timestamptz,
  add column if not exists cancel_reason text;

-- Each paid invoice's period as Stripe gave it, when it was paid (Stripe's time), and what we did with it.
alter table stripe_invoices
  add column if not exists period_start timestamptz,
  add column if not exists period_end timestamptz,
  add column if not exists paid_time bigint,
  add column if not exists outcome text,
  -- A cancel retry after a successful automatic refund must not send another refund.
  add column if not exists refund_sent_at timestamptz;

update stripe_invoices i set period_start = coalesce(i.period_start, m.period_start),
  period_end = coalesce(i.period_end, m.period_end)
from credit_plan_months m where m.lot_key = i.lot_key and i.period_end is null;

-- A dispute closed in our favour gives back what it took: its refund row is then marked restored.
alter table stripe_refunds
  add column if not exists restored_at timestamptz,
  -- Micro-USD recovered from the named lot. Older refunds have no recorded split.
  add column if not exists from_lot bigint,
  -- Until Stripe confirms cancellation, keep whether the refunded invoice was current for the ops event.
  add column if not exists cancel_current boolean;

create table if not exists stripe_disputes (
  dispute text primary key,
  payment text,
  charge text,
  entitlement text references credit_purchases(entitlement) on delete cascade,
  owner text,
  status text not null,
  refund_cumulative_cents int,
  revoked_purchase boolean,
  -- A charge refund delivered during a dispute still applies if the dispute is won.
  observed_refund_cents int,
  created_time bigint,
  closed_time bigint,
  restored_at timestamptz,
  recorded_at timestamptz not null default now()
);
create index if not exists stripe_disputes_entitlement on stripe_disputes (entitlement);

-- At most one open plan checkout per person, so two tabs can't start two subscriptions.
create table if not exists stripe_checkouts (
  session_id text primary key,
  owner text not null references users(id) on delete cascade,
  product text not null,
  url text,
  status text not null default 'open',
  subscription text,
  completed_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists stripe_checkouts_one_open on stripe_checkouts (owner) where status = 'open';
create index if not exists stripe_checkouts_completed on stripe_checkouts (owner, completed_at) where status = 'complete';

create index if not exists credit_purchases_stripe_ending on credit_purchases (ends_at)
  where provider = 'stripe' and ended_at is null and not deleted;
create index if not exists credit_subscriptions_cancel_pending on credit_subscriptions (cancel_requested_at)
  where cancel_requested_at is not null and not stripe_deleted;
