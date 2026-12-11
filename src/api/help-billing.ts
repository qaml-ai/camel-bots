import type { Db } from "../db.ts";
import { CREDIT_MICRO_USD } from "../app/credit-skus.ts";
import { LOCAL_CREDIT_TENANT } from "../app/local-end-user-credits.ts";
import { activeDiscordPlan } from "../app/discord-plan.ts";
import { hasPurchasesSchema } from "../app/creator-sql.ts";
import { LIST_PRICE_USD } from "../app/purchases.ts";
import { STRIPE_PRODUCT_OFFERS } from "../app/stripe-client.ts";
import { isPlanProduct, tierOfProduct, type CreditProduct } from "../shared/paywall.ts";
import type { HelpBilling } from "./help-emails.ts";

type Provider = "discord" | "stripe";
interface Purchase {
  entitlement: string; subscription: string | null; provider: Provider; product: CreditProduct; test: boolean;
  amount_cents: number | null; received_at: Date; starts_at: Date | null; granted_at: Date | null;
  ends_at: Date | null; ended_at: Date | null; deleted_at: Date | null; deleted: boolean; unrecovered: string | null;
}
interface Subscription {
  subscription: string; provider: Provider; status: number | null; tier: string | null; period_end: Date | null;
  stripe_status: string | null; stripe_ended_at: string | null; stripe_cancel_at: Date | null; cancel_at_period_end: boolean | null;
  cancel_requested_at: Date | null; paid_through: Date | null; updated_at: Date;
}
interface Month {
  subscription: string; entitlement: string | null; period_start: Date; period_end: Date | null; granted_at: Date | null;
  tier: string | null; lot_key: string | null; provider: Provider; test: boolean; clawed_back: boolean;
}
interface Invoice {
  entitlement: string; cents: number | null; product: CreditProduct; paid_at: Date; period_start: Date | null;
  period_end: Date | null; lot_key: string | null;
}

/** For a single owner, reconcile cash receipts with the entitlements and credit grants they paid for. */
export async function helpBilling(db: Db, owner: string): Promise<HelpBilling> {
  if (!await hasPurchasesSchema(db)) throw new Error("Purchase tables unavailable");
  const [purchases, subscriptions, active, customer, checkout] = await Promise.all([
    db.query<Purchase>(`select entitlement, subscription, provider, product, test, amount_cents, received_at, starts_at,
      granted_at, ends_at, ended_at, deleted_at, deleted, unrecovered from credit_purchases where owner=$1`, [owner]),
    db.query<Subscription>(`select subscription, provider, tier, status, period_end, stripe_status, stripe_ended_at,
      stripe_cancel_at, cancel_at_period_end, cancel_requested_at, paid_through, updated_at from credit_subscriptions where owner=$1 order by updated_at desc`, [owner]),
    activeDiscordPlan(db, owner),
    db.query(`select (select customer_id from stripe_customers where owner=$1) as customer_id,
      (select greatest(0,-balance) from end_users where tenant=$2 and id=$1) as owed`, [owner, LOCAL_CREDIT_TENANT]),
    db.query("select product from stripe_checkouts where owner=$1 and status='open' and (expires_at is null or expires_at > now())", [owner]),
  ]);
  const real = purchases.rows.filter(p => !p.test);
  const entitlements = real.map(p => p.entitlement);
  const subIds = [...new Set([...subscriptions.rows.map(s => s.subscription), ...real.flatMap(p => p.subscription ? [p.subscription] : [])])];
  const [months, invoices, refunds, disputes] = await Promise.all([
    db.query<Month>(`select subscription, entitlement, period_start, period_end, granted_at, tier, lot_key, provider, test, clawed_back
      from credit_plan_months where subscription=any($1::text[]) and owner=$2 order by period_start`, [subIds, owner]),
    db.query<Invoice>(`select entitlement, product, lot_key, coalesce(amount_paid, amount_cents) as cents, period_start, period_end,
      coalesce(to_timestamp(nullif(paid_time,0)), paid_at) as paid_at from stripe_invoices where entitlement=any($1::text[])
      order by (lot_key is null and period_start is null and period_end is null), paid_at, invoice`, [entitlements]),
    db.query(`select entitlement, cents from stripe_refunds
      where entitlement=any($1::text[]) and restored_at is null
        and (dispute is null or exists(select 1 from stripe_disputes d where d.dispute=stripe_refunds.dispute and d.status='lost'))`, [entitlements]),
    db.query("select count(*)::int as n from stripe_disputes where entitlement=any($1::text[]) and status in ('open','inquiry')", [entitlements]),
  ]);
  const billing: HelpBilling = {
    subscriptionStatus: "none", monthsPaid: 0, everPaid: false, totalPaidUsd: 0, packs: {}, planMonths: 0,
    firstPaidAt: null, lastPaidAt: null, listEstimate: false, refunds: refunds.rowCount ?? 0,
    refundedUsd: refunds.rows.reduce((sum, r) => sum + r.cents, 0) / 100,
    owedCredits: Number(customer.rows[0].owed) / CREDIT_MICRO_USD,
    unrecoveredCredits: real.reduce((sum, p) => sum + Number(p.unrecovered), 0) / CREDIT_MICRO_USD,
    openDisputes: disputes.rows[0].n, pendingCheckout: checkout.rows[0]?.product ?? null, ungrantedPurchases: 0,
    testPurchases: purchases.rows.length - real.length, stripeCustomerId: customer.rows[0]?.customer_id ?? null,
  };
  const periods = new Map<string, Set<string>>();
  let grossCents = 0;
  const payment = (cents: number, at: Date, sub?: string, period?: Date) => {
    if (cents <= 0) return;
    grossCents += cents;
    const date = at.toISOString();
    if (!billing.firstPaidAt || date < billing.firstPaidAt) billing.firstPaidAt = date;
    if (!billing.lastPaidAt || date > billing.lastPaidAt) billing.lastPaidAt = date;
    if (sub) {
      const keys = periods.get(sub) ?? new Set<string>();
      keys.add((period ?? at).toISOString());
      periods.set(sub, keys);
    }
  };
  const price = (provider: Provider, product: CreditProduct) => {
    billing.listEstimate = true;
    return provider === "stripe" ? STRIPE_PRODUCT_OFFERS[product].priceCents : Math.round(LIST_PRICE_USD[product] * 100);
  };
  const byEntitlement = new Map(purchases.rows.map(p => [p.entitlement, p]));
  const bySubscription = new Map(subscriptions.rows.map(s => [s.subscription, s]));
  const subByEntitlement = new Map(months.rows.filter(m => m.entitlement).map(m => [m.entitlement, m.subscription]));
  const subFor = (p: Purchase) => {
    const id = p.subscription ?? subByEntitlement.get(p.entitlement);
    return id ? bySubscription.get(id) : subscriptions.rows.find(s => s.provider === p.provider && (s.tier ?? "plus") === tierOfProduct(p.product));
  };
  const subscriptionId = (p: Purchase) => p.subscription ?? subByEntitlement.get(p.entitlement) ?? subFor(p)?.subscription;
  const subKey = (p: Purchase) => subscriptionId(p) ?? p.entitlement;
  const planPurchases = purchases.rows.filter(p => isPlanProduct(p.product));
  const nonTestSubscriptions = new Set(planPurchases.filter(p => !p.test).map(subKey));
  const testSubs = new Set(planPurchases.filter(p => p.test).map(subKey));
  const realMonths = months.rows.filter(m => {
    if (m.test || (m.entitlement && byEntitlement.get(m.entitlement)?.test)) return false;
    if (nonTestSubscriptions.has(m.subscription)) return true;
    // Older grant rows can lack the entitlement ID. Still respect their subscription's test mode.
    return !testSubs.has(m.subscription) && bySubscription.get(m.subscription)?.stripe_status !== "incomplete_expired";
  });
  const invoiceEntitlements = new Set(invoices.rows.map(i => i.entitlement));
  const invoicedMonths = new Set<Month>();
  const invoicedPeriods = new Set<string>();
  const periodKey = (sub: string, end: Date) => `${sub}/${end.toISOString()}`;
  for (const invoice of invoices.rows) {
    const sub = subKey(byEntitlement.get(invoice.entitlement)!);
    const grants = realMonths.filter(m => m.provider === "stripe" && m.subscription === sub);
    const grant = grants.find(m => m.lot_key && m.lot_key === invoice.lot_key)
      ?? grants.find(m => invoice.period_start && +m.period_start === +invoice.period_start)
      ?? grants.find(m => m.period_end && invoice.period_end && +m.period_end === +invoice.period_end)
      // Early invoices carried neither a lot key nor period dates. Pair one with its grant only once.
      ?? (!invoice.lot_key && !invoice.period_start && !invoice.period_end ? grants.find(m => !invoicedMonths.has(m)) : undefined);
    if (grant) invoicedMonths.add(grant);
    const end = invoice.period_end ?? grant?.period_end;
    if (end) invoicedPeriods.add(periodKey(sub, end));
    payment(invoice.cents ?? price("stripe", invoice.product), invoice.paid_at, sub,
      end ?? invoice.period_start ?? grant?.period_start);
  }
  for (const m of realMonths) {
    // Multiple upgrade lots can share one invoiced period. Never add their face value to actual receipts.
    if (invoicedMonths.has(m) || (m.provider === "stripe" && m.period_end && invoicedPeriods.has(periodKey(m.subscription, m.period_end)))) continue;
    // Months written before tiers existed were all Plus, even if the subscription upgraded later.
    const product = m.tier === "pro" ? "pro" : "plan";
    payment(price(m.provider, product), m.period_start, m.subscription, m.period_end ?? m.period_start);
  }
  for (const p of real) {
    const plan = isPlanProduct(p.product);
    const sub = plan ? subKey(p) : undefined;
    const grants = plan ? realMonths.filter(m => m.entitlement === p.entitlement || m.subscription === sub) : [];
    if (!p.deleted && !p.ended_at && (grants.some(m => !m.granted_at) || (!grants.length && !p.granted_at))) {
      billing.ungrantedPurchases++;
    }
    if (!plan || (!grants.length && !invoiceEntitlements.has(p.entitlement))) {
      // A paid entitlement can arrive before the grant or the subscription snapshot.
      payment(p.amount_cents ?? price(p.provider, p.product), p.starts_at ?? p.received_at, sub, p.ends_at ?? undefined);
    }
    if (!plan) billing.packs[p.product] = (billing.packs[p.product] ?? 0) + 1;
    if (p.provider === "discord" && p.deleted) {
      billing.refunds++;
      billing.refundedUsd += price("discord", p.product) / 100;
    }
  }
  billing.totalPaidUsd = grossCents / 100;
  billing.everPaid = grossCents > 0;
  billing.refundedUsd = Math.round(billing.refundedUsd * 100) / 100;
  billing.planMonths = [...periods.values()].reduce((sum, set) => sum + set.size, 0);

  const ended = (p: Purchase) => {
    const s = subFor(p);
    return p.deleted_at ?? (s?.stripe_ended_at ? new Date(Number(s.stripe_ended_at) * 1000) : null)
      ?? p.ended_at ?? p.ends_at ?? s?.period_end ?? s?.updated_at;
  };
  const last = real.filter(p => isPlanProduct(p.product)).sort((a, b) =>
    +(ended(b) ?? b.received_at) - +(ended(a) ?? a.received_at))[0];
  const plan = active ? byEntitlement.get(active.entitlement) : last;
  if (plan && isPlanProduct(plan.product)) {
    const s = subFor(plan);
    billing.provider = plan.provider;
    billing.tier = tierOfProduct(plan.product);
    billing.subscriptionId = subscriptionId(plan) ?? null;
    billing.monthsPaid = periods.get(subKey(plan))?.size ?? 0;
    billing.stripeStatus = s?.stripe_status;
    billing.testPlan = plan.test;
    if (active) {
      // Stripe uses ENDING for a failed renewal as well as for a scheduled cancellation.
      const paymentProblem = !!s?.stripe_status && ["past_due", "unpaid", "incomplete", "paused"].includes(s.stripe_status);
      const canceling = s?.cancel_at_period_end || s?.stripe_cancel_at || s?.cancel_requested_at
        || (!paymentProblem && (active.status === 2 || active.ends_at));
      billing.subscriptionStatus = canceling ? "canceling" : "active";
      const latestMonth = months.rows.filter(m => m.subscription === subKey(plan) && m.period_end)
        .sort((a, b) => Number(b.period_end) - Number(a.period_end))[0];
      const until = active.ends_at ?? s?.stripe_cancel_at ?? active.period_end ?? s?.paid_through ?? latestMonth?.period_end;
      if (canceling) billing.endsAt = until?.toISOString();
      else if (paymentProblem) billing.paidThrough = until?.toISOString();
      else billing.renewsAt = until?.toISOString();
    } else {
      billing.subscriptionStatus = "past";
      billing.endedAt = ended(plan)?.toISOString();
      billing.refunded = plan.provider === "discord" ? plan.deleted : refunds.rows.some(r => r.entitlement === plan.entitlement);
    }
  } else {
    // Older months can have no entitlement ID. The grant is evidence of a subscription.
    // A Stripe snapshot alone (including incomplete_expired) is not.
    const month = realMonths.findLast(m => m.granted_at && periods.has(m.subscription));
    if (month) {
      const s = bySubscription.get(month.subscription);
      billing.subscriptionStatus = "past";
      billing.subscriptionId = month.subscription;
      billing.monthsPaid = periods.get(month.subscription)!.size;
      billing.provider = month.provider;
      billing.tier = month.tier === "pro" ? "pro" : "plus";
      billing.endedAt = (s?.period_end ?? month.period_end)?.toISOString();
      billing.refunded = month.clawed_back;
      billing.stripeStatus = s?.stripe_status;
    } else {
      billing.stripeStatus = subscriptions.rows.find(s => s.provider === "stripe")?.stripe_status;
    }
  }
  return billing;
}
