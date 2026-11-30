set local lock_timeout = '5s';

-- Stripe's view of a subscription, kept apart from what was paid (src/app/stripe-purchases.ts, "Stripe plan state").
-- product/tier on credit_subscriptions and credit_purchases now mean the paid product; requested_product is what the
-- subscription's items ask for (an upgrade not paid yet). paid_through is the end of the newest paid period.
alter table credit_subscriptions
  add column if not exists requested_product text,
  add column if not exists stripe_status text,
  add column if not exists cancel_at_period_end boolean,
  add column if not exists stripe_cancel_at timestamptz,
  -- Invoice events carry a status but no item or renewal settings. Keep the latest subscription snapshot.
  add column if not exists stripe_snapshot_time bigint,
  add column if not exists stripe_period_end timestamptz,
  add column if not exists paid_through timestamptz,
  add column if not exists stripe_ended_at bigint,
  add column if not exists revoked_time bigint,
  add column if not exists cancel_requested_at timestamptz,
  add column if not exists cancel_attempts int not null default 0,
  add column if not exists cancel_next_at timestamptz,
  add column if not exists cancel_alerted_at timestamptz,
  add column if not exists cancel_reason text;

-- Each paid invoice's period as Stripe gave it, when it was paid (Stripe's time), and what we did with it.
alter table stripe_invoices
  add column if not exists period_start timestamptz,
  add column if not exists period_end timestamptz,
  add column if not exists paid_time bigint,
  add column if not exists billing_reason text,
  add column if not exists paid_out_of_band boolean,
  add column if not exists amount_paid int,
  add column if not exists outcome text,
  add column if not exists refund_alerted_at timestamptz,
  add column if not exists refund_sent_at timestamptz,
  -- The last refund and the refund whose failure webhook we last applied.
  add column if not exists refund_id text,
  add column if not exists refund_update_id text,
  add column if not exists refund_attempts int not null default 0,
  add column if not exists refund_next_at timestamptz;

create index if not exists stripe_invoices_refund_due on stripe_invoices (refund_next_at nulls first, invoice)
  where starts_with(outcome,'refunded_') and refund_sent_at is null;

update stripe_invoices i set period_start = coalesce(i.period_start, m.period_start),
  period_end = coalesce(i.period_end, m.period_end)
from credit_plan_months m where m.lot_key = i.lot_key and (i.period_start is null or i.period_end is null);

-- A dispute closed in our favour gives back what it took: its refund row is then marked restored.
alter table stripe_refunds
  -- Keep Stripe's time if posting this refund needs another attempt.
  add column if not exists event_time bigint,
  add column if not exists restored_at timestamptz,
  add column if not exists dispute text,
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
  observed_full_refund_time bigint,
  created_time bigint,
  closed_time bigint,
  restored_at timestamptz,
  recorded_at timestamptz not null default now()
);
alter table stripe_disputes add column if not exists amount_cents int;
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
-- Older code set stripe_deleted before Stripe confirmed cancellation.
create index if not exists credit_subscriptions_cancel_pending on credit_subscriptions ((coalesce(cancel_next_at,cancel_requested_at)))
  where cancel_requested_at is not null and stripe_ended_at is null and coalesce(stripe_status,'') not in ('canceled','incomplete_expired');
