import { createHash } from "node:crypto";
import type pg from "pg";
import { withOwnerLock } from "./owner-lock.ts";
import { transaction, type Sql, type Db } from "../db.ts";
import { ApiError, json } from "../api/http.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { scrub, writeOpsEvent, type OpsEventKind } from "../ops/events.ts";
import { tierOfProduct } from "../shared/paywall.ts";
import { tierLimits, type TierRolloutMode } from "../shared/tiers.ts";
import { microOfCredits, signedCreditsOf } from "./credit-skus.ts";
import type { EndUserCredits } from "./credits.ts";
import { LOCAL_CREDIT_TENANT } from "./local-end-user-credits.ts";
import {
  STRIPE_PRODUCTS,
  STRIPE_PRODUCT_OFFERS,
  StripeApiError,
  StripeClient,
  detectStripePaymentMethod,
  expanded,
  extractFeeCents,
  extractInvoiceProductAndPeriod,
  extractInvoiceSubscriptionId,
  extractSubscriptionPeriod,
  extractSubscriptionPriceIds,
  stripeId,
  verifyStripeWebhookSignature,
  type StripeEvent,
  type StripeObject,
  type StripePrices,
  type StripeProduct,
} from "./stripe-client.ts";

export const STRIPE_WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "invoice.paid",
  "invoice.payment_failed",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "charge.refunded",
  "charge.refund.updated",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
] as const;

const DAY_MS = 86_400_000;
const MAX_BODY = 1024 * 1024;
const openAtStripe = "stripe_ended_at is null and coalesce(stripe_status,'') not in ('canceled','incomplete_expired')";
class StripeWaitError extends Error {}

class StripeRefundFailed extends Error {
  readonly refund: StripeObject;
  constructor(refund: StripeObject) {
    super("Stripe refund " + refund.id + " " + refund.status);
    this.refund = refund;
  }
}

class StripeCancelPending extends Error {
  readonly nextAt: Date;
  constructor(nextAt: Date) {
    super("Stripe cancellation is scheduled for retry");
    this.nextAt = nextAt;
  }
}

type Plan = "plan" | "pro";

export interface StripePurchasesOptions {
  db: Db;
  client: StripeClient;
  credits: EndUserCredits;
  prices: StripePrices;
  webhookSecret?: string;
  portalConfiguration?: string;
  mode?: TierRolloutMode;
  team?: readonly string[];
  publicUrl: string;
  node?: string;
}

const plan = (value?: string): value is Plan => value === "plan" || value === "pro";
const productOf = (value?: string) => STRIPE_PRODUCTS.find(product => product === value);
const metaProduct = (meta?: Record<string, string>) => productOf(meta?.product ?? meta?.camel_product);
const hasCamelMeta = (meta?: Record<string, string>) =>
  meta?.app === "camel-bots" || Boolean(meta?.owner && metaProduct(meta));
const invoiceMetadata = (invoice: StripeObject) => {
  const tagged = [invoice.parent?.subscription_details?.metadata, invoice.subscription_details?.metadata, invoice.metadata].filter(hasCamelMeta);
  return tagged.find(meta => meta?.owner) ?? tagged[0];
};
const date = (seconds?: number) => (seconds ? new Date(seconds * 1000) : null);
const pendingPriceIds = (sub?: StripeObject) => (sub?.pending_update?.subscription_items ?? [])
  .map(item => stripeId(item.price) ?? stripeId(item.plan)).filter((id): id is string => !!id);
const invoiceIntent = (invoice: StripeObject) =>
  invoice.payment_intent ?? invoice.payments?.data.find(p => p.status !== "canceled" && p.payment?.payment_intent)?.payment?.payment_intent;

const planName = (product: Plan) => tierLimits(tierOfProduct(product)).name;
type CheckoutInput = { product: StripeProduct; trigger?: string; returnPath?: string; email?: string | null; name?: string | null };

function returnUrl(base: string, path = "/credits") {
  if (!/^\/(?!\/)[^\r\n\\]*$/.test(path) || /[\u0000-\u001f]/.test(path)) {
    throw new ApiError(400, "invalid_return_path", "Use a path on this site");
  }
  return new URL(path, base);
}

async function rawBody(request: Request) {
  if (Number(request.headers.get("content-length")) > MAX_BODY) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BODY) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

/**
 * Stripe plan state. Stripe sends events late, more than once and out of order, so no handler trusts the order it sees.
 * Each one stores facts, then `settle` derives the plan from all the facts there are, under the owner's lock:
 *
 * - Stripe's status and renewal settings follow Stripe's clock. stripe_period_end also advances on paid and failed
 *   invoices. A payment for an older period cannot reactivate the plan. Stripe's recorded end time is final.
 * - What was paid: stripe_invoices, one row per paid invoice, written once with its period, Stripe's payment time and
 *   what we did with it (outcome). A month records its tier's credits. An upgrade adds a separate lot for the prorated
 *   difference through the same period end. The invoice records only the credits it granted.
 * - A paid renewal clears an earlier cancellation for the period it renewed. An automatic refund stays due until sent.
 * - What was taken back: stripe_refunds (by cumulative amount, so a replay takes nothing more) and stripe_disputes.
 * - Our decisions: credit_purchases.deleted when a full refund or dispute takes back the whole current cycle;
 *   cancel_requested_at when we asked Stripe to stop billing (retried until Stripe confirms).
 *
 * Derived: the tier (credit_purchases.product, credit_subscriptions.product and tier) is the product of the newest paid
 * period, never the one requested, so an upgrade nobody paid for gives nothing. paid_through is the end of the newest
 * paid period not refunded. The plan is off (status 1) once revoked; on (0) while Stripe renews it; otherwise (2) on
 * until paid_through or an earlier cancel_at. Reversing an upgrade takes back its grant and leaves the earlier lot and tier.
 * A failed renewal ends at paid_through. A payment on a subscription that was already over is refunded.
 */
export class StripePurchases {
  private readonly options: StripePurchasesOptions;
  onPlan?: (owner: string) => void;
  constructor(options: StripePurchasesOptions) {
    this.options = options;
  }
  private get db() {
    return this.options.db;
  }
  private get client() {
    return this.options.client;
  }

  covered(owner: string) {
    return this.options.mode === "on" || (this.options.mode === "team" && (owner.startsWith("pw_") || !!this.options.team?.includes(owner)));
  }

  availableProducts() {
    return STRIPE_PRODUCTS.filter(p => this.options.prices.price[p]);
  }

  private async customer(owner: string): Promise<string | undefined> {
    const { rows } = await this.db.query(
      `select customer_id from stripe_customers where owner=$1
       union all (select customer_id from credit_subscriptions where owner=$1 and provider='stripe' and customer_id is not null
         order by updated_at desc limit 1) limit 1`,
      [owner],
    );
    return rows[0]?.customer_id;
  }

  private async saveCustomer(owner: string, customer: string): Promise<string> {
    const { rows } = await this.db.query(
      `insert into stripe_customers (owner,customer_id)
       select id, $2 from users where id = $1
       on conflict (owner) do update set owner=excluded.owner returning customer_id`,
      [owner, customer],
    );
    return rows[0]?.customer_id ?? customer;
  }

  async activeSubscription(owner: string, except?: string, sql: Db | Sql = this.db) {
    const { rows } = await sql.query<{ provider: "stripe" | "discord"; product: Plan; entitlement: string }>(
      `select p.provider,p.product,p.entitlement from credit_purchases p
       left join lateral (select status,period_end from credit_subscriptions s where s.owner=p.owner and s.provider=p.provider
         and (s.subscription=p.subscription or (p.subscription is null and coalesce(s.tier,'plus')=case when p.product='pro' then 'pro' else 'plus' end))
         order by updated_at desc limit 1) s on true
       where p.owner=$1 and p.entitlement is distinct from $2 and p.product in ('plan','pro') and not p.deleted and p.ended_at is null
         and s.status is distinct from 1 and coalesce(p.ends_at,case when s.status=2 then s.period_end end,'infinity')>now()
       order by p.received_at desc limit 1`,
      [owner, except ?? null],
    );
    return rows[0] ?? null;
  }

  async billingConfig(owner: string) {
    const enabled = this.covered(owner);
    const [customer, active] = await Promise.all([this.customer(owner), this.activeSubscription(owner)]);
    return {
      enabled,
      products: enabled ? this.availableProducts() : [],
      hasPortal: !!customer,
      subscriptionProvider: active?.provider ?? null,
    };
  }

  async limitRequest(owner: string, route: "portal" | "checkout") {
    // Worker nodes are per-request. Enforce the budget across isolates.
    const result = await this.db.query(
      `insert into stripe_request_limits as l (owner,route) values ($1,$2)
       on conflict (owner,route) do update set attempts=case when l.started_at<=now()-interval '1 minute' then 1 else l.attempts+1 end,
       started_at=case when l.started_at<=now()-interval '1 minute' then now() else l.started_at end
       where l.attempts<10 or l.started_at<=now()-interval '1 minute'`,
      [owner, route],
    );
    if (!result.rowCount) {
      limitHit("stripe_" + route, null, owner, 10);
      throw new ApiError(429, "rate_limited", "Too many billing requests. Try again in a minute.", undefined, 60);
    }
  }

  async createCheckout(owner: string, input: CheckoutInput) {
    if (!this.covered(owner)) throw new ApiError(404, "billing_off", "Web checkout is unavailable");
    const priceId = this.options.prices.price[input.product];
    if (!priceId) throw new ApiError(404, "product_unavailable", "This product is unavailable");
    const url = returnUrl(this.options.publicUrl, input.returnPath);
    if (!plan(input.product)) return this.newCheckout(owner, input, priceId, url);
    return withOwnerLock(this.db, owner, async () => {
      const existing = await this.activeSubscription(owner);
      if (existing) {
        const name = planName(existing.product);
        const message = existing.provider === "discord"
          ? `You have ${name} through Discord. To change it, open Discord and go to User Settings, then Subscriptions.`
          : `You already have ${name}. Use Manage billing to switch plans.`;
        throw new ApiError(409, "already_subscribed", message);
      }
      const { rows: [earlier] } = await this.db.query(
        `select product,requested_product,stripe_status from credit_subscriptions
         where owner=$1 and provider='stripe' and ${openAtStripe} order by updated_at desc limit 1`, [owner]);
      if (earlier) {
        const product = plan(earlier.product) ? earlier.product : earlier.requested_product;
        const name = plan(product) ? planName(product) : "your plan";
        const message = ["past_due", "unpaid", "incomplete"].includes(earlier.stripe_status)
          ? `Your ${name} payment didn't go through. Update your card or cancel the plan in Manage billing.`
          : `Your earlier ${name} subscription is still closing. Try again in a few minutes.`;
        throw new ApiError(409, "already_subscribed", message);
      }
      const { rows: [open] } = await this.db.query("select * from stripe_checkouts where owner=$1 and status='open'", [owner]);
      await this.checkPendingCheckout(owner);
      if (open) {
        const id = open.session_id;
        // A session Stripe no longer has (another account or mode) is as good as expired.
        const read = () => this.client.getCheckoutSession(id).catch(error => {
          if (error instanceof StripeApiError && error.status === 404) return { id, status: "expired" } as StripeObject;
          throw error;
        });
        let session = await read();
        if (session.status === "open" && input.product === open.product) return { url: open.url as string, sessionId: id as string };
        if (session.status === "open") {
          try {
            session = await this.client.expireCheckoutSession(id);
          } catch (error) {
            session = await read();
            if (session.status !== "complete" && session.status !== "expired") throw error;
          }
        }
        const status = session.status;
        if (status !== "complete" && status !== "expired") throw new Error("Unexpected Stripe checkout status");
        if (status === "complete") {
          await this.completeCheckout(session);
          await this.checkPendingCheckout(owner);
        } else {
          await this.db.query("update stripe_checkouts set status='expired' where session_id=$1 and status='open'", [id]);
        }
      }
      return this.newCheckout(owner, input, priceId, url);
    });
  }

  private async newCheckout(owner: string, input: CheckoutInput, priceId: string, url: URL) {
    let customer = await this.customer(owner);
    if (!customer) {
      let email = input.email ?? null;
      let name = input.name ?? null;
      if (!email || !name) {
        const { rows: [userRow] } = await this.db.query<{ name: string | null; email: string | null }>(
          "select name, coalesce(contact_email, email) as email from users where id = $1",
          [owner],
        );
        email ??= userRow?.email ?? null;
        name ??= userRow?.name ?? null;
      }
      const details = createHash("sha256").update((name ?? "") + "\n" + (email ?? "")).digest("hex").slice(0, 16);
      const created = await this.client.createCustomer({
        name,
        email,
        metadata: { app: "camel-bots", owner },
        idempotencyKey: `stripe-customer:${owner}:${details}`,
      });
      customer = await this.saveCustomer(owner, created.id);
    }
    url.searchParams.delete("session_id");
    url.searchParams.set("checkout", "canceled");
    const cancelUrl = url.href;
    url.searchParams.set("checkout", "ok");
    url.searchParams.set("session_id", "{CHECKOUT_SESSION_ID}");
    const successUrl = url.href.replace("session_id=%7BCHECKOUT_SESSION_ID%7D", "session_id={CHECKOUT_SESSION_ID}");
    const session = await this.client.createCheckoutSession({
      customer,
      priceId,
      mode: STRIPE_PRODUCT_OFFERS[input.product].mode,
      cancelUrl,
      successUrl,
      owner,
      product: input.product,
      trigger: input.trigger ?? "menu",
      idempotencyKey: plan(input.product) ? `camel-checkout:${owner}:${crypto.randomUUID()}` : undefined,
    });
    if (!session.url) throw new Error("Stripe returned no checkout URL");
    if (plan(input.product)) {
      await this.db.query(`insert into stripe_checkouts(session_id,owner,product,url,expires_at) values ($1,$2,$3,$4,$5)`,
        [session.id, owner, input.product, session.url, date(session.expires_at)]);
    }
    return { url: session.url, sessionId: session.id };
  }

  private async completeCheckout(session: StripeObject, eventTime?: number) {
    await this.db.query(
      `update stripe_checkouts set status='complete',subscription=coalesce(subscription,$2),completed_at=least(completed_at,$3::timestamptz,now())
       where session_id=$1`, [session.id, stripeId(session.subscription), date(eventTime)]);
  }

  private async checkPendingCheckout(owner: string) {
    const { rows: [pending] } = await this.db.query(
      `select c.product from stripe_checkouts c where c.owner=$1 and c.status='complete' and c.subscription is not null
       and c.completed_at>now()-interval '1 day'
       and not exists (select 1 from stripe_invoices i where i.entitlement='stripe:'||c.subscription)
       and not exists (select 1 from credit_subscriptions s where s.subscription=c.subscription and not (${openAtStripe}))
       order by c.completed_at desc limit 1`, [owner]);
    if (pending) throw new ApiError(409, "checkout_complete",
      `Your payment for ${planName(pending.product)} went through. Your plan will show here in a minute.`);
  }

  async createPortal(owner: string, returnPath?: string) {
    const url = returnUrl(this.options.publicUrl, returnPath);
    const customer = await this.customer(owner);
    if (!customer) throw new ApiError(404, "no_billing_account", "No Stripe billing account");
    const session = await this.client.createBillingPortalSession({
      customer,
      returnUrl: url.href,
      configuration: this.options.portalConfiguration,
    });
    if (!session.url) throw new Error("Stripe returned no billing portal URL");
    return { url: session.url };
  }

  async confirmCheckout(owner: string, sessionId: string) {
    if (!/^cs_(?:test_|live_)?[A-Za-z0-9_]{8,120}$/.test(sessionId)) {
      throw new ApiError(400, "invalid_session_id", "Invalid checkout session ID");
    }
    const missing = () => new ApiError(404, "not_found", "Checkout session not found");
    const session = await this.client
      .getCheckoutSession(sessionId, [
        "payment_intent",
        "payment_intent.latest_charge",
        "payment_intent.latest_charge.balance_transaction",
        "subscription",
      ])
      .catch(error => {
        if (error instanceof StripeApiError && error.status === 404) throw missing();
        throw error;
      });
    if (session.client_reference_id !== owner && session.metadata?.owner !== owner) throw missing();
    const product = metaProduct(session.metadata);
    if (session.mode === "subscription" && session.status === "complete") await this.completeCheckout(session);
    const paid = session.status === "complete" && session.payment_status === "paid";
    let receipt: { credits: number; payment_method: string | null } | undefined;
    if (paid && session.mode === "payment") {
      await this.fulfillPackSession(session);
      receipt = (
        await this.db.query("select credits,payment_method from credit_purchases where entitlement=$1 and owner=$2", [
          "stripe:" + stripeId(session.payment_intent),
          owner,
        ])
      ).rows[0];
    }
    const sub = expanded(session.subscription);
    const invoiceRef = session.invoice ?? sub?.latest_invoice;
    if (paid && session.mode === "subscription" && invoiceRef) {
      const embedded = expanded(invoiceRef);
      const invoice = embedded?.status || embedded?.paid ? embedded : await this.client.getInvoice(stripeId(invoiceRef)!);
      if (invoice.paid || invoice.status === "paid") {
        await this.fulfillPaidInvoice(invoice, sub, owner);
        receipt = (await this.db.query("select credits,payment_method from stripe_invoices where invoice=$1", [invoice.id])).rows[0];
      }
    }
    const balance = signedCreditsOf((await this.options.credits.get(owner)).balance);
    const status = receipt ? "paid" : session.status === "complete" ? "pending" : session.status === "expired" ? "expired" : "open";
    return {
      status,
      product: product ?? null,
      credits: receipt?.credits ?? null,
      paymentMethod: receipt?.payment_method ?? detectStripePaymentMethod(session),
      balance,
    };
  }

  // Fees and payment methods can arrive after the payment.
  private async paymentDetails(source: StripeObject) {
    let intentRef = invoiceIntent(source);
    let directCharge = source.charge ?? source.payments?.data.find(p => p.status === "paid" && p.payment?.charge)?.payment?.charge;
    let lookupError: unknown;
    let outOfBand = source.paid_out_of_band;
    if (!outOfBand && !intentRef && !directCharge && source.id.startsWith("in_")) {
      const invoice = await this.client.getInvoice(source.id, ["payments.data.payment.payment_intent"]).catch(error => {
        lookupError = error;
        return undefined;
      });
      if (invoice) {
        outOfBand = invoice.paid_out_of_band;
        intentRef = invoiceIntent(invoice);
        directCharge = invoice.charge ?? invoice.payments?.data.find(p => p.status === "paid" && p.payment?.charge)?.payment?.charge;
      }
    }
    let intent = expanded(intentRef);
    if (typeof intentRef === "string") {
      intent = await this.client.getPaymentIntent(intentRef, ["latest_charge.balance_transaction"]).catch(() => undefined);
    }
    const chargeRef = directCharge ?? intent?.latest_charge ?? intent?.charges?.data[0];
    let charge = expanded(chargeRef);
    if (typeof chargeRef === "string" || typeof charge?.balance_transaction === "string") {
      charge = await this.client.getCharge(stripeId(chargeRef)!, ["balance_transaction"]).catch(() => charge);
    }
    return {
      lookupError, outOfBand,
      pi: stripeId(intentRef),
      charge: stripeId(chargeRef),
      fee: extractFeeCents(charge) ?? extractFeeCents(intent) ?? extractFeeCents(source),
      method: detectStripePaymentMethod(charge) ?? detectStripePaymentMethod(intent) ?? detectStripePaymentMethod(source),
    };
  }

  private async fulfillPackSession(session: StripeObject) {
    const owner = session.client_reference_id ?? session.metadata?.owner;
    const product = metaProduct(session.metadata);
    if (!owner || !product || plan(product)) return;
    if (session.line_items?.data?.length) {
      const hasKnown = session.line_items.data.some(line => {
        const pid = stripeId(line.price) ?? stripeId(line.plan) ?? stripeId(line.pricing?.price_details?.price);
        return pid ? this.options.prices.product.has(pid) : false;
      });
      if (!hasKnown) return;
    }
    const pi = stripeId(session.payment_intent);
    if (!pi) throw new Error("Paid pack is missing its payment intent");
    const key = "stripe:" + pi;
    const amount = STRIPE_PRODUCT_OFFERS[product].credits;
    const amountCents = session.amount_subtotal ?? session.amount_total ?? STRIPE_PRODUCT_OFFERS[product].priceCents;
    const details = await this.paymentDetails(session);
    const customer = stripeId(session.customer);
    await withOwnerLock(this.db, owner, async () => {
      if (customer) await this.saveCustomer(owner, customer);
      const { rows: [row] } = await this.db.query(
        `insert into credit_purchases
         (entitlement,owner,provider,sku,product,type,test,amount_cents,fee_cents,payment_method,credits)
         values ($1,$2,'stripe',$3,$4,$5,$6,$7,$8,$9,$10) on conflict (entitlement) do update set
         fee_cents=coalesce(excluded.fee_cents,credit_purchases.fee_cents),
         payment_method=coalesce(excluded.payment_method,credit_purchases.payment_method)
         returning granted_at,deleted,owner`,
        [
          key,
          owner,
          this.options.prices.price[product],
          product,
          session.livemode === false ? 4 : 0,
          session.livemode === false,
          amountCents,
          details.fee,
          details.method,
          amount,
        ],
      );
      if (row.granted_at || row.deleted) return;
      if (row.owner !== owner) throw new Error("Pack owner changed");
      await this.options.credits.grant(owner, {
        amount: microOfCredits(amount),
        key,
        reference: STRIPE_PRODUCT_OFFERS[product].name + " bought via Stripe",
        metadata: { provider: "stripe", product, paymentIntent: pi, paymentMethod: details.method },
      });
      await this.db.query("update credit_purchases set granted_at=now() where entitlement=$1 and granted_at is null", [key]);
    });
  }

  private async resolveOwner(customer?: string, subscription?: string): Promise<string | undefined> {
    if (!customer && !subscription) return undefined;
    return (
      await this.db.query(
        `select owner from stripe_customers where customer_id=$1
         union all
         select owner from credit_subscriptions where provider='stripe' and subscription=$2
         limit 1`,
        [customer ?? null, subscription ?? null],
      )
    ).rows[0]?.owner;
  }

  private async expireMonths(owner: string, subscription: string, start?: Date, refundedLot?: string | null) {
    const { rows } = await this.db.query(
      `select * from credit_plan_months where owner=$1 and expired_at is null and granted_at is not null
       and subscription=$2 and ($3::timestamptz is null or period_end<=$3)`,
      [owner, subscription, start ?? null],
    );
    if (!rows.length) return;
    const now = Date.now();
    const targetLots: Array<{ month: any; lotKey: string }> = [];
    for (const month of rows) {
      const suffix = month.subscription + ":" + month.period_start.toISOString();
      const lotKey = month.lot_key ?? month.provider + "-plan:" + suffix;
      if (refundedLot === lotKey) continue;
      targetLots.push({ month, lotKey });
      await this.db.query(
        `update end_user_lots set expires_at = least(expires_at, $3)
         where tenant = $1 and end_user = $2 and key in ($4, $5) and remaining > 0`,
        [LOCAL_CREDIT_TENANT, owner, now, "entry:" + lotKey, "lot:" + lotKey],
      );
    }
    if (!targetLots.length) return;
    // Triggers LocalEndUserCredits' atomic `lockEndUser` -> `expireLots` for every due lot.
    await this.options.credits.get(owner);
    for (const { month, lotKey } of targetLots) {
      const { rows: [exp] } = await this.db.query<{ amount: string }>(
        `select coalesce(-sum(amount), 0)::bigint as amount from end_user_ledger
         where tenant = $1 and end_user = $2 and kind = 'expiry' and reference = $3`,
        [LOCAL_CREDIT_TENANT, owner, lotKey],
      );
      await this.db.query(
        "update credit_plan_months set expired=$3,expired_at=now() where subscription=$1 and period_start=$2 and expired_at is null",
        [month.subscription, month.period_start, Number(exp?.amount ?? 0)],
      );
    }
  }

  private async audit(sql: Sql, kind: OpsEventKind, owner: string | null, detail: Record<string, unknown>) {
    await writeOpsEvent(sql, kind, owner, detail, this.options.node ?? null);
    console.error(JSON.stringify({ type: kind, owner, ...detail }));
  }

  private async saveFacts(sql: Sql, owner: string, subscription: string, fact: {
    time: number; status?: string; customer?: string; requested?: Plan; periodEnd?: Date | null;
    cancelAt?: number | null; cancelAtEnd?: boolean; endedAt?: number; paid?: boolean; snapshot?: boolean;
  }) {
    // A failure can arrive before the older subscription update that tells us which item failed.
    const newerSnapshot = "(excluded.stripe_deleted or excluded.stripe_snapshot_time >= coalesce(s.stripe_snapshot_time,-1))";
    // A newer cycle payment can already have cleared this snapshot's cancellation.
    if (fact.snapshot && (fact.cancelAt != null || fact.cancelAtEnd)) {
      const renewed = await sql.query(
        `select 1 from stripe_invoices where entitlement='stripe:'||$1 and billing_reason='subscription_cycle'
         and paid_time>=$2 and not starts_with(coalesce(outcome,''),'refunded_') and (period_start>=$3 or period_start>=$4) limit 1`,
        [subscription, fact.time, date(fact.cancelAt ?? undefined), fact.cancelAtEnd ? fact.periodEnd : null]);
      if (renewed.rowCount) fact = { ...fact, cancelAt: null, cancelAtEnd: false };
    }
    const rank = (status: string) => `case ${status} when 'canceled' then 4 when 'incomplete_expired' then 4
      when 'unpaid' then 3 when 'past_due' then 2 when 'incomplete' then 1 when 'active' then 0 when 'trialing' then 0 else -1 end`;
    const newerStatus = `(excluded.stripe_deleted or ((coalesce(s.stripe_status,'') not in ('canceled','incomplete_expired')
      or excluded.stripe_status in ('canceled','incomplete_expired')) and (excluded.stripe_event_time > coalesce(s.stripe_event_time,-1)
      or (excluded.stripe_event_time=s.stripe_event_time and ${rank("excluded.stripe_status")} > ${rank("s.stripe_status")}))))`;
    // Paying an older period supplies no status and must leave the status clock alone.
    const statusTime = fact.paid && !fact.status ? null : fact.time;
    await sql.query(
      `insert into credit_subscriptions as s(subscription,owner,provider,customer_id,requested_product,stripe_status,
         stripe_period_end,cancel_at_period_end,stripe_event_time,stripe_deleted,stripe_ended_at,stripe_snapshot_time,stripe_cancel_at)
       values ($1,$2,'stripe',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict(subscription) do update set customer_id=coalesce(excluded.customer_id,s.customer_id),
         requested_product=case when ${newerSnapshot} then coalesce(excluded.requested_product,s.requested_product) else s.requested_product end,
         stripe_period_end=case when ${newerSnapshot} and ${newerStatus} then coalesce(excluded.stripe_period_end,s.stripe_period_end)
           else greatest(s.stripe_period_end,excluded.stripe_period_end) end,
         cancel_at_period_end=case when ${newerSnapshot} then coalesce(excluded.cancel_at_period_end,s.cancel_at_period_end) else s.cancel_at_period_end end,
         stripe_cancel_at=case when ${newerSnapshot} and $13 then excluded.stripe_cancel_at else s.stripe_cancel_at end,
         stripe_snapshot_time=greatest(s.stripe_snapshot_time,excluded.stripe_snapshot_time),
         stripe_status=case when ${newerStatus} then coalesce(excluded.stripe_status,s.stripe_status) else s.stripe_status end,
         stripe_event_time=case when ${newerStatus} then greatest(s.stripe_event_time,excluded.stripe_event_time) else s.stripe_event_time end,
         stripe_deleted=excluded.stripe_deleted,
         stripe_ended_at=excluded.stripe_ended_at,updated_at=now()
       where excluded.stripe_ended_at < s.stripe_ended_at or (s.stripe_ended_at is null and
         (${newerStatus} or ${newerSnapshot} or (excluded.stripe_snapshot_time is null and excluded.stripe_period_end>coalesce(s.stripe_period_end,'-infinity'))))`,
      [subscription, owner, fact.customer, fact.requested, fact.status, fact.periodEnd, fact.cancelAtEnd, statusTime,
        fact.endedAt !== undefined, fact.endedAt, fact.snapshot ? fact.time : null, date(fact.cancelAt ?? undefined), fact.cancelAt !== undefined],
    );
    return fact.endedAt === undefined ? [] : this.markInactivePayments(sql, subscription);
  }

  // Called on the transaction that records the facts, under the owner lock.
  private async settle(sql: Sql, subscription: string) {
    const entitlement = "stripe:" + subscription;
    const { rows: [state] } = await sql.query(
      `select s.stripe_period_end, least(paid.paid_through,s.stripe_cancel_at) as ends_at, p.deleted, paid.product, paid.paid_through, paid.amount_cents, paid.fee_cents, paid.payment_method,
         s.stripe_ended_at is null and s.stripe_cancel_at is null and s.cancel_requested_at is null and coalesce(s.stripe_status,'active') in ('active','trialing')
           and not coalesce(s.cancel_at_period_end,false) as healthy
       from credit_subscriptions s left join credit_purchases p on p.entitlement=$2
       left join lateral (
         select i.product, i.amount_cents, i.fee_cents, i.payment_method,
           coalesce(max(coalesce(i.period_end,m.period_end)) over (),
             (select max(m.period_end) from credit_plan_months m where m.subscription=$1 and m.granted_at is not null and not m.clawed_back)) as paid_through
         from stripe_invoices i left join credit_plan_months m on m.lot_key=i.lot_key
         where i.entitlement=$2 and not starts_with(coalesce(i.outcome,''),'refunded_')
           and (i.outcome is distinct from 'no_credits:duplicate_period' or exists (
             select 1 from credit_plan_months paid_month where paid_month.subscription=$1 and paid_month.period_end=i.period_end
               and coalesce(paid_month.tier,'plus')=case when i.product='pro' then 'pro' else 'plus' end
               and paid_month.granted_at is not null and not paid_month.clawed_back))
           and not exists (select 1 from stripe_refunds r where r.payment=i.invoice and r.full_refund and r.restored_at is null)
         order by coalesce(i.period_end,m.period_end) desc nulls last,coalesce(i.period_start,m.period_start) desc nulls last,
           i.paid_time desc nulls last,i.invoice desc limit 1
       ) paid on true where s.subscription=$1`, [subscription, entitlement]);
    if (!state) return;
    const product: Plan | null = state.product;
    await sql.query(
      `update credit_subscriptions set product=$2,tier=$3,status=$4,period_end=$5,paid_through=$6,updated_at=now() where subscription=$1`,
      [subscription, product, product && tierOfProduct(product), state.deleted ? 1 : state.healthy ? 0 : 2,
        (state.healthy && state.stripe_period_end) || state.ends_at, state.paid_through]);
    // With no paid coverage, a null ends_at must not expose perks through the live-plan queries.
    await sql.query(
      `update credit_purchases set product=coalesce($2,product),sku=coalesce($3,sku),ends_at=$4,
         amount_cents=case when $2::text is null then amount_cents else $5 end,
         fee_cents=case when $2::text is null then fee_cents else $6 end,
         payment_method=case when $2::text is null then payment_method else $7 end,
         ended_at=case when deleted then ended_at when not $8 then coalesce(ended_at,now())
           when $4::timestamptz is null or $4>now() then null else ended_at end where entitlement=$1`,
      [entitlement, product, product && this.options.prices.price[product], state.healthy ? null : state.ends_at,
        state.amount_cents, state.fee_cents, state.payment_method, state.paid_through != null]);
  }

  private async endDue(owner: string, sub: string) {
    const args = ["stripe:" + sub, owner];
    const due = "where entitlement=$1 and owner=$2 and ends_at<=now() and ended_at is null and not deleted";
    if (!(await this.db.query("select 1 from credit_purchases " + due, args)).rowCount) return false;
    await this.expireMonths(owner, sub);
    await this.db.query("update credit_purchases set ended_at=now() " + due, args);
    return true;
  }

  private async reportCanceled(sql: Sql, owner: string, sub: string) {
    await sql.query(`update credit_subscriptions set cancel_attempts=0,cancel_next_at=null,cancel_alerted_at=null
      where subscription=$1 and not (${openAtStripe})`, [sub]);
    const { rows } = await sql.query(
      `select r.payment,r.cumulative_cents,r.cancel_current,exists(
         select 1 from stripe_disputes d where d.payment=r.payment and (d.dispute=r.dispute or d.refund_cumulative_cents=r.cumulative_cents)
           and d.restored_at is null) as disputed
       from stripe_refunds r join credit_subscriptions s on r.entitlement='stripe:'||s.subscription
       where s.subscription=$1 and not (${openAtStripe}) and r.cancel_current is not null`, [sub]);
    for (const r of rows) {
      await this.audit(sql, "stripe_plan_canceled", owner, {
        reason: r.disputed ? "dispute" : "refund", subscription: sub, payment: r.payment, current: r.cancel_current,
      });
      await sql.query("update stripe_refunds set cancel_current=null where payment=$1 and cumulative_cents=$2", [r.payment, r.cumulative_cents]);
    }
  }

  private async actionFailed(sql: Sql, owner: string, sub: string, error: unknown, invoice?: string) {
    const apiError = error instanceof StripeApiError && [401, 403, 404].includes(error.status) ? error : null;
    const failedRefund = error instanceof StripeRefundFailed ? error.refund : null;
    if (!apiError && !failedRefund) return;
    const marked = invoice
      ? await sql.query("update stripe_invoices set refund_alerted_at=now() where invoice=$1 and refund_alerted_at is null", [invoice])
      : await sql.query("update credit_subscriptions set cancel_alerted_at=now() where subscription=$1 and cancel_alerted_at is null", [sub]);
    if (marked.rowCount) await this.audit(sql, "stripe_action_failed", owner, {
      action: invoice ? "refund" : "cancel", subscription: sub, invoice, status: apiError?.status,
      code: failedRefund?.failure_reason ?? failedRefund?.status ?? apiError?.code ?? null,
    });
  }

  private async markInactivePayments(sql: Sql, sub: string) {
    // A grant interrupted before posting has no credits to claw back.
    const { rows } = await sql.query<{ invoice: string }>(
      `update stripe_invoices i set outcome='refunded_inactive',
         credits=case when m.lot_key is null then i.credits else 0 end,
         lot_key=case when m.lot_key is null then i.lot_key end
       from credit_subscriptions s join stripe_invoices paid on paid.entitlement='stripe:'||s.subscription
       left join credit_plan_months m on m.lot_key=paid.lot_key and m.granted_at is null
       where s.subscription=$1 and i.invoice=paid.invoice and i.paid_time>s.stripe_ended_at
         and coalesce(i.amount_paid,i.amount_cents)>0 and not starts_with(coalesce(i.outcome,''),'refunded_') returning i.invoice`, [sub]);
    return rows;
  }

  private async ensureCanceled(owner: string, sub: string, reason: string): Promise<void> {
    const requested = await this.db.query(
      `update credit_subscriptions set cancel_requested_at=coalesce(cancel_requested_at,now()),cancel_reason=$3
       where owner=$1 and subscription=$2 and ${openAtStripe}
       returning cancel_next_at,cancel_next_at>now() as deferred`, [owner, sub, reason]);
    const pending = requested.rows[0];
    if (!pending) return;
    if (pending.deferred) throw new StripeCancelPending(pending.cancel_next_at);
    let inactive: { invoice: string }[];
    try {
      const canceled = await this.client.cancelSubscription(sub, { idempotencyKey: "camel-cancel:" + sub }).catch(async error => {
        if (error instanceof StripeApiError) {
          const snapshot = await this.client.getSubscription(sub).catch(() => undefined);
          if (snapshot?.status === "canceled" || snapshot?.status === "incomplete_expired") return snapshot;
        }
        throw error;
      });
      const endedAt = canceled.ended_at ?? canceled.canceled_at ?? Math.floor(Date.now() / 1000);
      inactive = await transaction(this.db, async sql => {
        const invoices = await this.saveFacts(sql, owner, sub, { status: canceled.status ?? "canceled", time: endedAt, endedAt, snapshot: true,
          periodEnd: date(extractSubscriptionPeriod(canceled).periodEnd), cancelAtEnd: canceled.cancel_at_period_end, cancelAt: canceled.cancel_at });
        await this.settle(sql, sub);
        await this.reportCanceled(sql, owner, sub);
        return invoices;
      });
    } catch (error) {
      await transaction(this.db, async sql => {
        await sql.query(`update credit_subscriptions set cancel_attempts=cancel_attempts+1,
          cancel_next_at=now()+interval '2 minutes' * least(180,power(2,least(cancel_attempts,8)))
          where subscription=$1 and ${openAtStripe}`, [sub]);
        await this.actionFailed(sql, owner, sub, error);
      });
      throw error;
    }
    for (const row of inactive) await this.refundInvoice(owner, sub, row.invoice);
  }

  // Called under the owner lock. charge.refunded takes back any credits this invoice actually granted.
  private async refundInvoice(owner: string, sub: string, invoice: string, alreadyRefunded = false): Promise<void> {
    const { rows: [row] } = await this.db.query(
      `select *,coalesce(amount_paid,amount_cents) as paid from stripe_invoices where invoice=$1 and starts_with(outcome,'refunded_')
       and refund_sent_at is null and (refund_next_at is null or refund_next_at<=now())`, [invoice]);
    if (!row) return;
    const reason = row.outcome.slice("refunded_".length);
    let canceled = false;
    try {
      await this.ensureCanceled(owner, sub, reason);
      canceled = true;
      const full = await this.db.query("select 1 from stripe_refunds where payment=$1 and full_refund and restored_at is null", [invoice]);
      // A charge webhook may have posted the clawback before Stripe reported the refund failed.
      let refunded = !row.refund_id && (alreadyRefunded || !!full.rowCount);
      let refundId: string | undefined;
      if (!refunded && row.paid > 0 && !row.paid_out_of_band) {
        let pi = row.payment_intent, charge = row.charge;
        if (!pi && !charge) {
          const details = await this.paymentDetails({ id: invoice });
          if (details.lookupError) throw details.lookupError;
          pi = details.pi;
          charge = details.charge;
          await this.db.query("update stripe_invoices set payment_intent=$2,charge=$3,paid_out_of_band=$4 where invoice=$1",
            [invoice, pi, charge, !!details.outOfBand]);
        }
        if (pi || charge) {
          // Reuse the key after an uncertain response. A definitively failed refund needs a new key.
          const key = "camel-refund:" + invoice + (row.refund_id ? ":" + row.refund_id : "");
          const refund = await this.client.createRefund({ paymentIntent: pi ?? undefined, charge: pi ? undefined : charge,
            metadata: { app: "camel-bots", invoice, reason }, idempotencyKey: key }).catch(error => {
            if (error instanceof StripeApiError && error.code === "charge_already_refunded") return undefined;
            throw error;
          });
          if (refund?.status === "failed" || refund?.status === "canceled") throw new StripeRefundFailed(refund);
          refundId = refund?.id;
          refunded = true;
        }
      }
      await transaction(this.db, async sql => {
        await sql.query(`update stripe_invoices set refund_sent_at=now(),refund_id=$2,refund_next_at=null,
          refund_update_id=case when $2::text is null then coalesce(refund_id,refund_update_id) else refund_update_id end
          where invoice=$1`, [invoice, refundId]);
        await this.audit(sql, "stripe_paid_inactive_refunded", owner, { subscription: sub, invoice, reason, amount_cents: row.paid,
          refunded, ...(!refunded && { why: "nothing_to_refund" }) });
      });
    } catch (error) {
      await transaction(this.db, async sql => {
        await sql.query(`update stripe_invoices set refund_attempts=refund_attempts+1,refund_id=coalesce($2,refund_id),
          refund_next_at=now()+interval '2 minutes' * least(180,power(2,least(refund_attempts,8))) where invoice=$1`,
          [invoice, error instanceof StripeRefundFailed ? error.refund.id : null]);
        if (canceled) await this.actionFailed(sql, owner, sub, error, invoice);
      });
      throw error;
    }
  }

  private async refundUpdated(refund: StripeObject) {
    const invoice = refund.metadata?.invoice;
    if (!invoice || refund.metadata?.app !== "camel-bots" || refund.status !== "failed") return;
    const { rows: [purchase] } = await this.db.query(
      "select p.owner,p.subscription from stripe_invoices i join credit_purchases p using(entitlement) where i.invoice=$1", [invoice]);
    if (!purchase) throw new StripeWaitError("Original Stripe payment has not been recorded");
    await withOwnerLock(this.db, purchase.owner, () => transaction(this.db, async sql => {
      // Ignore repeated failures and old failures delivered after the replacement refund.
      const changed = await sql.query(`update stripe_invoices set refund_id=$2,refund_update_id=$2,refund_sent_at=null,
        refund_attempts=refund_attempts+case when refund_id=$2 and refund_sent_at is null then 0 else 1 end,
        refund_next_at=now()+interval '1 hour'
        where invoice=$1 and starts_with(outcome,'refunded_') and (refund_id is null or refund_id=$2) and refund_update_id is distinct from $2`,
        [invoice, refund.id]);
      if (changed.rowCount) await this.actionFailed(sql, purchase.owner, purchase.subscription, new StripeRefundFailed(refund), invoice);
    }));
  }

  private async lotRemaining(sql: Sql, owner: string, key: string, now: number) {
    const { rows: [lot] } = await sql.query(
      "select coalesce(sum(remaining),0) as remaining from end_user_lots where tenant=$1 and end_user=$2 and key in ($3,$4) and expires_at>$5",
      [LOCAL_CREDIT_TENANT, owner, "entry:" + key, "lot:" + key, now]);
    return Number(lot.remaining);
  }

  private async trimDowngrade(sql: Sql, owner: string, invoice: string, product: Plan, month: { credits: number; lot_key: string }) {
    const offer = STRIPE_PRODUCT_OFFERS[product];
    // Trim only the named lot, up to the remaining tier difference.
    await sql.query("select id from end_users where tenant=$1 and id=$2 for update", [LOCAL_CREDIT_TENANT, owner]);
    const { rows: [trimmed] } = await sql.query(
      `select coalesce(-sum(amount),0) as amount from end_user_ledger where tenant=$1 and end_user=$2 and kind='refund'
       and idempotency_key like 'entry:stripe-downgrade:%' and metadata->>'lot'=$3`, [LOCAL_CREDIT_TENANT, owner, month.lot_key]);
    const now = Date.now();
    const difference = microOfCredits(month.credits - offer.credits) - Number(trimmed.amount);
    const amount = Math.min(difference, await this.lotRemaining(sql, owner, month.lot_key, now));
    if (amount > 0) {
      const input = { amount, now, key: "stripe-downgrade:" + invoice, reference: "Plan changed to " + offer.name,
        lot: month.lot_key, metadata: { lot: month.lot_key } };
      const posted = await this.options.credits.refund(owner, input, sql);
      if ("refundable" in posted && posted.refundable > 0) {
        await this.options.credits.refund(owner, { ...input, amount: Math.min(amount, posted.refundable) }, sql);
      }
    }
  }

  private async fulfillPaidInvoice(invoice: StripeObject, checkoutSub?: StripeObject, checkoutOwner?: string, eventTime?: number, alreadyRefunded = false) {
    const subId = extractInvoiceSubscriptionId(invoice);
    if (!subId || !["subscription_create", "subscription_cycle", "subscription_update"].includes(invoice.billing_reason ?? "")) return;
    const metadata = invoiceMetadata(invoice);
    let line = extractInvoiceProductAndPeriod(invoice, this.options.prices);
    if (!invoice.lines?.data.length || (line && (!(line.periodStart ?? invoice.period_start) || !(line.periodEnd ?? invoice.period_end)))) {
      // A short snapshot can omit lines. Only the invoice can tell us which price and period the customer paid for.
      const full = await this.client.getInvoice(invoice.id);
      invoice = { ...invoice, ...full };
      line = extractInvoiceProductAndPeriod(invoice, this.options.prices);
    }
    if (!line) {
      if (!invoice.lines?.data.length) throw new Error("Paid Stripe invoice has no plan line");
      const { rows: [known] } = await this.db.query("select owner from credit_subscriptions where subscription=$1 and provider='stripe'", [subId]);
      const tagged = invoiceMetadata(invoice) ?? metadata;
      if (!known && !tagged) return;
      const owner = known?.owner ?? tagged?.owner ?? null;
      await withOwnerLock(this.db, owner ?? "stripe-invoice:" + invoice.id, () => transaction(this.db, async sql => {
        const seen = await sql.query(`select 1 from ops_events where kind='stripe_invoice_no_credits' and subject is not distinct from $1
          and detail->>'invoice'=$2 and detail->>'why'='unknown_price'`, [owner, invoice.id]);
        if (!seen.rowCount) await this.audit(sql, "stripe_invoice_no_credits", owner,
          { subscription: subId, invoice: invoice.id, why: "unknown_price", amount_cents: invoice.amount_paid });
      }));
      return;
    }
    const { product, priceId, amount: lineAmount, proration } = line;
    if (!plan(product)) return;
    const sub = checkoutSub ?? expanded(invoice.subscription);
    const customer = stripeId(invoice.customer) ?? stripeId(sub?.customer);
    const owner = checkoutOwner ??
      invoice.parent?.subscription_details?.metadata?.owner ??
      invoice.subscription_details?.metadata?.owner ??
      invoice.metadata?.owner ??
      sub?.metadata?.owner ??
      (await this.resolveOwner(customer, subId)) ??
      (await this.client.getSubscription(subId)).metadata?.owner;
    if (!owner) throw new Error("No owner for paid Stripe subscription");
    const start = date(line.periodStart ?? invoice.period_start);
    const end = date(line.periodEnd ?? invoice.period_end);
    if (!start || !end || end <= start) throw new Error("Paid invoice has no valid subscription period");
    const details = await this.paymentDetails(invoice);
    const entitlement = "stripe:" + subId;
    const test = invoice.livemode === false;
    const offer = STRIPE_PRODUCT_OFFERS[product];
    const amountCents = invoice.subtotal != null && invoice.amount_paid != null ? Math.min(invoice.subtotal, invoice.amount_paid)
      : invoice.subtotal ?? invoice.amount_paid ?? offer.priceCents;
    const paidTime = invoice.status_transitions?.paid_at ?? eventTime ?? invoice.created ?? 0;
    const amountPaid = invoice.amount_paid ?? amountCents;
    await withOwnerLock(this.db, owner, async () => {
      if (customer) await this.saveCustomer(owner, customer);
      const row = await transaction(this.db, async sql => {
        const { rows: [record] } = await sql.query("select * from stripe_invoices where invoice=$1", [invoice.id]);
        const { rows: [month] } = record?.lot_key
          ? await sql.query("select * from credit_plan_months where lot_key=$1", [record.lot_key]) : { rows: [] };
        if (record && record.entitlement !== entitlement) throw new Error("Stripe invoice subscription changed");
        const storeInvoice = async (outcome: string | null, credits: number, lotKey: string | null) => (await sql.query(
          `insert into stripe_invoices(invoice,entitlement,payment_intent,charge,product,credits,lot_key,amount_cents,fee_cents,payment_method,
             period_start,period_end,paid_time,outcome,billing_reason,paid_out_of_band,amount_paid)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           on conflict(invoice) do update set outcome=excluded.outcome,credits=excluded.credits,lot_key=excluded.lot_key,
             payment_intent=coalesce(stripe_invoices.payment_intent,excluded.payment_intent),charge=coalesce(stripe_invoices.charge,excluded.charge),
             fee_cents=coalesce(stripe_invoices.fee_cents,excluded.fee_cents),payment_method=coalesce(stripe_invoices.payment_method,excluded.payment_method),
             billing_reason=coalesce(stripe_invoices.billing_reason,excluded.billing_reason),
             paid_time=coalesce(stripe_invoices.paid_time,excluded.paid_time),
             amount_cents=case when stripe_invoices.amount_paid is null and excluded.amount_paid is not null
               then least(stripe_invoices.amount_cents,excluded.amount_cents) else stripe_invoices.amount_cents end,
             amount_paid=coalesce(stripe_invoices.amount_paid,excluded.amount_paid),
             paid_out_of_band=stripe_invoices.paid_out_of_band or excluded.paid_out_of_band returning *`,
          [invoice.id, entitlement, details.pi, details.charge, product, credits, lotKey, amountCents,
            details.fee, details.method, start, end, paidTime, outcome, invoice.billing_reason, !!details.outOfBand, invoice.amount_paid])).rows[0];
        const missingPayment = (invoice.amount_paid ?? 0) > 0 && !details.outOfBand && !record?.paid_out_of_band &&
          !details.pi && !details.charge && !record?.payment_intent && !record?.charge;
        const { rows: [previous] } = await sql.query(
          `select coalesce(s.stripe_ended_at,case when s.stripe_status in ('canceled','incomplete_expired') then s.stripe_event_time end) as ended_time,
             s.revoked_time,greatest(s.stripe_period_end,s.paid_through) as known_end,p.deleted,
             case when p.deleted and s.revoked_time is not null then (select max(coalesce(i.period_end,m.period_end))
               from stripe_refunds r join stripe_invoices i on i.invoice=r.payment left join credit_plan_months m on m.lot_key=i.lot_key
               where r.entitlement=$2 and r.full_refund and r.restored_at is null and i.billing_reason is distinct from 'subscription_update'
               and not starts_with(coalesce(i.outcome,''),'refunded_')) end as revoked_through
           from credit_subscriptions s left join credit_purchases p on p.entitlement=$2
           where s.subscription=$1`, [subId, entitlement]);
        // Confirmation can learn of a payment before its webhook. Keep its original payment time on replay.
        const whenPaid = Number(record?.paid_time ?? paidTime);
        if (invoice.billing_reason === "subscription_cycle") {
          await sql.query(`update credit_subscriptions set stripe_cancel_at=null,cancel_at_period_end=false where subscription=$1
            and ${openAtStripe} and coalesce(stripe_snapshot_time,-1)<=$3
            and (stripe_cancel_at<=$2 or (cancel_at_period_end and stripe_period_end<=$2))`, [subId, start, whenPaid]);
        }
        await this.saveFacts(sql, owner, subId, { time: whenPaid, customer, periodEnd: end, paid: true,
          status: !previous?.known_end || end >= previous.known_end ? "active" : undefined });
        const afterEnd = previous?.ended_time != null && whenPaid > Number(previous.ended_time);
        if (record && (!month || month.granted_at || record.outcome?.startsWith("refunded_"))) {
          const outcome = afterEnd && amountPaid > 0 && !record.outcome?.startsWith("refunded_") ? "refunded_inactive" : record.outcome;
          const stored = await storeInvoice(outcome, record.credits, record.lot_key);
          if (missingPayment && !stored.outcome?.startsWith("refunded_")) {
            throw details.lookupError ?? new Error("Paid Stripe invoice has no payment reference");
          }
          await this.settle(sql, subId);
          return stored;
        }
        const revoked = previous?.deleted && (previous.revoked_time == null || Number(previous.revoked_time) <= whenPaid);
        const inactive = revoked || afterEnd;
        const duplicate = invoice.billing_reason !== "subscription_update" && await this.activeSubscription(owner, entitlement, sql);
        const { rows: [latest] } = await sql.query(
          `select m.*,coalesce(i.period_start,m.period_start) as invoice_start,i.paid_time from credit_plan_months m
           left join stripe_invoices i on i.lot_key=m.lot_key where m.subscription=$1 and m.granted_at is not null and not m.clawed_back
             and not starts_with(coalesce(i.outcome,''),'refunded_')
           order by m.period_end desc,m.period_start desc limit 1`, [subId]);
        const sameEnd = latest?.period_end?.getTime() === end.getTime();
        const stale = (previous?.deleted && previous.revoked_through >= end) || latest?.period_end > end ||
          (sameEnd && (latest.invoice_start > start || (latest.invoice_start.getTime() === start.getTime() && Number(latest.paid_time) > whenPaid)));
        const duplicatePeriod = sameEnd && latest.credits === offer.credits;
        const lowerTier = latest?.credits > offer.credits;
        const creditOnly = invoice.billing_reason === "subscription_update" &&
          ((sameEnd && lowerTier) || (amountPaid <= 0 && (lineAmount <= 0 || lowerTier)));

        let outcome = "granted";
        let lotKey: string | null = null;
        let grantCredits = offer.credits;
        let grantStart = month?.period_start ?? start;
        if (inactive || duplicate) {
          const reason = duplicate ? "duplicate" : "inactive";
          outcome = "refunded_" + reason;
          await sql.query(`update credit_subscriptions set cancel_requested_at=coalesce(cancel_requested_at,now()),cancel_reason=$2
            where subscription=$1 and ${openAtStripe}`, [subId, reason]);
        } else if (stale) outcome = "no_credits:stale";
        else if (creditOnly) outcome = "credit_only";
        else if (duplicatePeriod) outcome = "no_credits:duplicate_period";
        else if (end.getTime() <= Date.now() || month?.expired_at || month?.clawed_back) outcome = "no_credits:period_over";

        if (!inactive && !duplicate && missingPayment) {
          throw details.lookupError ?? new Error("Paid Stripe invoice has no payment reference");
        }
        if (previous?.deleted && !inactive && !duplicate && !stale && invoice.billing_reason === "subscription_cycle") {
          await sql.query("update credit_purchases set deleted=false,deleted_at=null,ended_at=null where entitlement=$1", [entitlement]);
          await sql.query("update credit_subscriptions set revoked_time=null where subscription=$1", [subId]);
        }
        await sql.query(
          `insert into credit_purchases as p(entitlement,owner,provider,sku,product,type,test,subscription,amount_cents,fee_cents,payment_method,deleted,ended_at)
           values ($1,$2,'stripe',$3,$4,$5,$6,$7,$8,$9,$10,$11,case when $11 then now() end)
           on conflict(entitlement) do update set deleted=p.deleted or excluded.deleted,
             ended_at=case when excluded.deleted then coalesce(p.ended_at,now()) else p.ended_at end`,
          [entitlement, owner, priceId, product, test ? 4 : 0, test, subId, amountCents, details.fee, details.method, !!duplicate]);
        if (outcome === "granted") {
          if (invoice.billing_reason === "subscription_update" && product === "pro" && !sameEnd &&
              (proration || (!latest && proration !== false))) {
            throw new StripeWaitError("Waiting for the paid month before prorating the upgrade");
          }
          if (invoice.billing_reason === "subscription_update" && sameEnd && offer.credits > latest.credits) {
            const { rows: [period] } = await sql.query(
              "select min(period_start) as start from credit_plan_months where subscription=$1 and period_end=$2", [subId, end]);
            const fraction = (end.getTime() - start.getTime()) / (end.getTime() - period.start.getTime());
            grantCredits = Math.round((offer.credits - latest.credits) * Math.max(0, Math.min(1, fraction)));
          }
          if (!month) {
            // Two lots can share the same Stripe line start.
            const { rows: [collision] } = await sql.query(
              `select max(period_start) as last from credit_plan_months where subscription=$1
               and period_start >= $2 and period_start < $2::timestamptz + interval '1 second'`, [subId, start]);
            if (collision?.last) grantStart = new Date(collision.last.getTime() + 1);
          }
          lotKey = month?.lot_key ?? `stripe-plan:${subId}:${grantStart.toISOString()}`;
          if (!month) await sql.query(
            `insert into credit_plan_months(subscription,period_start,owner,entitlement,test,provider,tier,period_end,credits,lot_key)
             values ($1,$2,$3,$4,$5,'stripe',$6,$7,$8,$9)`,
            [subId, grantStart, owner, entitlement, test, offer.tier, end, offer.credits, lotKey]);
        } else if (outcome === "credit_only" && sameEnd && lowerTier && !latest.expired_at) {
          await this.trimDowngrade(sql, owner, invoice.id, product, latest);
        }
        const stored = await storeInvoice(outcome, lotKey ? grantCredits : 0, lotKey);
        if (amountPaid > 0 && outcome.startsWith("no_credits:")) {
          await this.audit(sql, "stripe_invoice_no_credits", owner,
            { subscription: subId, invoice: invoice.id, why: outcome.slice("no_credits:".length), amount_cents: amountPaid });
        }
        await this.settle(sql, subId);
        return { ...stored, grantStart };
      });

      if (row.outcome?.startsWith("refunded_")) {
        await this.refundInvoice(owner, subId, invoice.id, alreadyRefunded);
      } else if (row.grantStart && row.lot_key) {
        await this.expireMonths(owner, subId, start);
        const reference = `${offer.name}: ${row.credits} credits for the month`;
        await transaction(this.db, async sql => {
          if (row.credits > 0) await this.options.credits.grant(owner, {
            amount: microOfCredits(row.credits), key: row.lot_key, reference, description: reference,
            expiresAt: Math.min(end.getTime(), Date.now() + 399 * DAY_MS),
            metadata: { provider: "stripe", subscription: subId, product, periodStart: row.grantStart.toISOString(), test },
          }, sql);
          await sql.query("update credit_plan_months set granted_at=now(),lot=true where lot_key=$1", [row.lot_key]);
          // A credit note may have arrived before the original month's invoice or while its grant was retrying.
          const { rows: [last] } = await sql.query<{ invoice: string; product: string; outcome: string | null }>(
            `select invoice,product,outcome from stripe_invoices where entitlement=$1 and period_end=$2
             and not starts_with(coalesce(outcome,''),'refunded_')
             order by period_start desc,paid_time desc,invoice desc limit 1`, [entitlement, end]);
          if (last?.outcome === "credit_only" && plan(last.product) && STRIPE_PRODUCT_OFFERS[last.product].credits < offer.credits) {
            await this.trimDowngrade(sql, owner, last.invoice, last.product, { credits: offer.credits, lot_key: row.lot_key });
          }
          await sql.query("update credit_purchases set granted_at=coalesce(granted_at,now()),credits=$2 where entitlement=$1", [entitlement, row.credits]);
        });
      }
      await this.endDue(owner, subId);
    });
    this.onPlan?.(owner);
  }

  private async changeSubscription(event: StripeEvent, object: StripeObject) {
    const failed = event.type === "invoice.payment_failed";
    const subId = failed ? extractInvoiceSubscriptionId(object) : object.id;
    if (!subId) return;
    let sub = failed ? expanded(object.subscription) : object;
    const customer = stripeId(object.customer);
    const known = (
      await this.db.query("select owner from credit_subscriptions where subscription=$1 and provider='stripe'", [subId])
    ).rows[0];
    const line = failed ? extractInvoiceProductAndPeriod(object, this.options.prices) : undefined;
    const metadata = failed ? invoiceMetadata(object) : undefined;
    // Ignore a foreign invoice without fetching its subscription.
    if (failed && !line && !known && !metadata && object.lines?.data.length) return;
    if (failed && !sub && !known && !line && !metadata) sub = await this.client.getSubscription(subId);
    const subPriceIds = sub ? extractSubscriptionPriceIds(sub) : [];
    const matchedSubPrice = subPriceIds.find(id => this.options.prices.product.has(id));
    // Shared Stripe account: if subscription items are present and none match STRIPE_PRICES (and sub isn't ours), ignore!
    const pendingPrice = pendingPriceIds(sub).find(id => this.options.prices.product.has(id));
    if (subPriceIds.length && !matchedSubPrice && !pendingPrice && !known && !metadata) return;
    const requested = (pendingPrice && this.options.prices.product.get(pendingPrice)) ||
      (matchedSubPrice && this.options.prices.product.get(matchedSubPrice)) ||
      (sub?.metadata?.app === "camel-bots" ? metaProduct(sub.metadata) : undefined);
    if (!plan(requested) && !line && !known && !metadata && sub?.metadata?.app !== "camel-bots") return;
    const owner =
      known?.owner ??
      metadata?.owner ??
      sub?.metadata?.owner ??
      object.parent?.subscription_details?.metadata?.owner ??
      object.subscription_details?.metadata?.owner ??
      object.metadata?.owner ??
      (await this.resolveOwner(customer, subId));
    if (!owner) return;
    const deleted = event.type === "customer.subscription.deleted";
    const ended = !failed && (deleted || sub?.status === "canceled" || sub?.status === "incomplete_expired");
    const time = event.created ?? 0;
    const changed = await withOwnerLock(this.db, owner, async () => {
      const applied = await transaction(this.db, async sql => {
        if (failed) {
          if ((await sql.query("select 1 from stripe_invoices where invoice=$1", [object.id])).rowCount) return;
          // Two deliveries can both pass the webhook's initial done check before either gets the owner lock.
          const first = await sql.query(
            `insert into credit_events as e(key,type,data,node,done_at) values ($1,$2,$3,$4,now())
             on conflict(key) do update set done_at=now(),error=null where e.done_at is null`,
            ["stripe:" + event.id, event.type, JSON.stringify(event), this.options.node]);
          if (!first.rowCount) return;
        }
        const inactive = await this.saveFacts(sql, owner, subId, {
          time, customer, snapshot: !failed, status: failed ? "past_due" : deleted ? "canceled" : sub?.status,
          requested: !failed && plan(requested) ? requested : undefined,
          periodEnd: failed ? date(line?.periodEnd ?? object.period_end) : sub && date(extractSubscriptionPeriod(sub).periodEnd),
          cancelAt: !failed ? sub?.cancel_at : undefined,
          cancelAtEnd: !failed ? sub?.cancel_at_period_end : undefined,
          endedAt: ended ? object.ended_at ?? object.canceled_at ?? time : undefined,
        });
        if (failed) {
          await this.audit(sql, "stripe_payment_failed", owner, { subscription: subId, invoice: object.id,
            billing_reason: object.billing_reason ?? null, product: line?.product ?? null, final: object.next_payment_attempt === null });
        }
        await this.settle(sql, subId);
        if (ended) await this.reportCanceled(sql, owner, subId);
        return inactive;
      });
      if (!applied) return false;
      for (const row of applied) await this.refundInvoice(owner, subId, row.invoice);
      await this.endDue(owner, subId);
      return true;
    });
    if (changed) this.onPlan?.(owner);
  }

  private async recordedPayment(charge?: string, pi?: string, invoiceId?: string) {
    const { rows: [invoice] } = await this.db.query(
      `select i.*,coalesce(i.period_end,m.period_end) as period_end
       from stripe_invoices i left join credit_plan_months m on m.lot_key=i.lot_key
       where i.invoice=$1 or i.payment_intent=$2 or i.charge=$3 limit 1`, [invoiceId, pi, charge]);
    const entitlement = invoice?.entitlement ?? (pi && "stripe:" + pi);
    const purchase = entitlement && (await this.db.query(
      "select * from credit_purchases where entitlement=$1 and provider='stripe'", [entitlement])).rows[0];
    return { invoice, purchase };
  }

  private async disputeCharge(dispute: StripeObject) {
    if (dispute.charge) return this.client.getCharge(stripeId(dispute.charge)!);
    const pi = stripeId(dispute.payment_intent);
    if (!pi) throw new Error("Stripe dispute has no charge or payment intent");
    const intent = await this.client.getPaymentIntent(pi, ["latest_charge"]);
    if (!intent.latest_charge) throw new StripeWaitError("Original Stripe payment has not been recorded");
    const charge = expanded(intent.latest_charge) ?? await this.client.getCharge(stripeId(intent.latest_charge)!);
    return { ...charge, payment_intent: pi, customer: charge.customer ?? intent.customer, metadata: charge.metadata ?? intent.metadata };
  }

  private async ownsInvoice(invoice: StripeObject) {
    return !!extractInvoiceProductAndPeriod(invoice, this.options.prices) || !!invoiceMetadata(invoice) ||
      !!await this.resolveOwner(undefined, extractInvoiceSubscriptionId(invoice));
  }

  private async refundCharge(event: StripeEvent, object: StripeObject) {
    const dispute = event.type !== "charge.refunded";
    let charge = dispute ? expanded(object.charge) : object;
    let pi = stripeId(charge?.payment_intent) ?? stripeId(object.payment_intent);
    let invoiceId = stripeId(charge?.invoice);
    let { invoice, purchase } = await this.recordedPayment(charge?.id ?? stripeId(object.charge), pi, invoiceId);
    // Use the charge amount, including tax and earlier refunds.
    if (!charge || (dispute && (!purchase || charge.amount == null))) {
      charge = await this.disputeCharge(object);
      pi = stripeId(charge.payment_intent) ?? pi;
      invoiceId = stripeId(charge.invoice) ?? invoiceId;
      ({ invoice, purchase } = await this.recordedPayment(charge.id, pi, invoiceId));
    }
    if (!purchase) {
      const customer = stripeId(charge.customer) ?? stripeId(object.customer);
      const knownCustomer = customer ? Boolean(await this.resolveOwner(customer)) : false;
      const camelTagged = hasCamelMeta(charge.metadata) || hasCamelMeta(object.metadata);
      // Basil links charges to invoices through invoice payments.
      const product = metaProduct(charge.metadata);
      if (!invoiceId && pi && (dispute || knownCustomer || camelTagged) && (!product || plan(product))) {
        invoiceId = await this.client.invoiceForPaymentIntent(pi);
      }
      if (invoiceId) {
        const embedded = expanded(charge.invoice);
        const snapshot = embedded?.lines?.data.length && (embedded.status || embedded.paid) ? embedded : await this.client.getInvoice(invoiceId);
        if (!await this.ownsInvoice(snapshot)) return;
        if ((snapshot.paid || snapshot.status === "paid") && !object.status?.startsWith("warning_")) {
          const alreadyRefunded = !dispute && (charge.refunded || (charge.amount != null && charge.amount_refunded === charge.amount));
          await this.fulfillPaidInvoice({ ...snapshot, charge: snapshot.charge ?? charge.id, payment_intent: invoiceIntent(snapshot) ?? pi },
            undefined, undefined, undefined, alreadyRefunded);
        }
        ({ invoice, purchase } = await this.recordedPayment(charge.id, pi, invoiceId));
      }
      if (!purchase && !invoiceId && !camelTagged && !knownCustomer) return;
      if (!purchase) throw new StripeWaitError("Original Stripe payment has not been recorded");
    }
    const owner: string = purchase.owner;
    const subscription: string | null = purchase.subscription;
    const entitlement: string = purchase.entitlement;
    const payment: string = invoice?.invoice ?? pi!;
    const changed = await withOwnerLock(this.db, owner, async () => {
      // Invoice fulfillment may have finished while this charge waited for the lock.
      if (invoice) ({ invoice } = await this.recordedPayment(charge.id, pi, invoiceId));
      const when = event.created ?? object.created;
      if (dispute && object.status?.startsWith("warning_")) {
        const status = object.status === "warning_closed" ? "inquiry_closed" : "inquiry";
        await transaction(this.db, async sql => {
          const changed = await sql.query(
            `insert into stripe_disputes as d(dispute,payment,charge,entitlement,owner,status,created_time,closed_time)
             values ($1,$2,$3,$4,$5,$6,$7,case when $6='inquiry_closed' then $8::bigint end)
             on conflict(dispute) do update set status=excluded.status,closed_time=excluded.closed_time
             where d.status='inquiry'`,
            [object.id, payment, charge.id, entitlement, owner, status, object.created ?? when, when]);
          if (changed.rowCount) {
            const seen = await sql.query("select 1 from ops_events where kind='stripe_inquiry' and subject=$1 and detail->>'dispute'=$2 and detail->>'status'=$3",
              [owner, object.id, object.status]);
            if (!seen.rowCount) await this.audit(sql, "stripe_inquiry", owner, { dispute: object.id, payment, status: object.status });
          }
        });
        return false;
      }
      const chargeAmount = charge.amount ?? invoice?.amount_paid ?? invoice?.amount_cents ?? purchase.amount_cents;
      if (!(chargeAmount > 0)) throw new Error("Refunded payment has no original amount");
      const refundedCents = charge.refunded ? chargeAmount : Math.min(charge.amount_refunded ?? 0, chargeAmount);
      let cumulative = refundedCents;
      let openDispute: pg.QueryResultRow | undefined;
      let refundTime = event.created;
      let closedNow = false;
      let lost: pg.QueryResultRow | undefined;
      const { rows: pending } = await this.db.query(
        "select * from stripe_refunds where payment=$1 and done_at is null order by cumulative_cents", [payment]);
      for (const row of pending) await this.postRefund(owner, subscription, row);
      if (dispute) {
        const status = object.status === "won" ? "won" :
          event.type === "charge.dispute.closed" || object.status === "lost" ? "lost" : "open";
        const { rows: [saved] } = await this.db.query(
          `insert into stripe_disputes as d(dispute,payment,charge,entitlement,owner,status,created_time,amount_cents)
           values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict(dispute) do update set
             amount_cents=coalesce(d.amount_cents,excluded.amount_cents),
             status=case when d.status in ('inquiry','inquiry_closed','open') then excluded.status else d.status end,
             closed_time=case when d.status not in ('inquiry','inquiry_closed') then d.closed_time end,
             created_time=coalesce(d.created_time,excluded.created_time) returning *`,
          [object.id, payment, charge.id, entitlement, owner, status, object.created ?? (status === "open" ? when : null), object.amount]);
        if (saved.status === "lost" && saved.closed_time == null) lost = saved;
        if (saved.status === "won") {
          if (saved.closed_time == null) {
            if (subscription && saved.refund_cumulative_cents != null && invoice?.billing_reason !== "subscription_update") {
              await this.ensureCanceled(owner, subscription, "dispute");
            }
            await this.closeDispute(owner, subscription, saved, invoice, when ?? 0);
            closedNow = true;
          }
          // Restore only the dispute. A genuine charge refund is still due even if it arrived during the dispute.
          cumulative = Math.max(refundedCents, saved.observed_refund_cents ?? 0);
          if (saved.observed_full_refund_time != null) refundTime = Number(saved.observed_full_refund_time);
          if (!cumulative) return closedNow;
        } else openDispute = saved;
      }
      if (refundedCents) {
        const { rows: [active] } = await this.db.query(
          `update stripe_disputes set observed_refund_cents=greatest(observed_refund_cents,$2),
             observed_full_refund_time=least(observed_full_refund_time,$3)
           where payment=$1 and status in ('open','lost') and restored_at is null returning *`,
          [payment, refundedCents, !dispute && refundedCents === chargeAmount ? event.created : null]);
        if (!dispute) openDispute = active;
      }

      const { rows: [prior] } = await this.db.query(
        `select coalesce(sum(cents),0) as cents, coalesce(sum(recovered+owed),0) as micro,
           coalesce(sum(cents) filter (where dispute is null),0) as cash
         from stripe_refunds where payment=$1 and restored_at is null`, [payment]);
      if (openDispute) {
        const cash = Math.max(Number(prior.cash), refundedCents, openDispute.observed_refund_cents ?? 0);
        cumulative = Math.min(chargeAmount, cash + (openDispute.amount_cents ?? chargeAmount));
      }
      if (cumulative > Number(prior.cents)) {
        const total = microOfCredits(invoice?.credits ?? purchase.credits ?? 0);
        if (invoice?.lot_key) {
          const granted = await this.db.query("select 1 from credit_plan_months where lot_key=$1 and granted_at is not null", [invoice.lot_key]);
          if (!granted.rowCount) throw new StripeWaitError("Its credits are still being granted");
        }
        let target = Math.round(total * cumulative / chargeAmount);
        if (invoice?.lot_key) {
          // The unused part already returned at expiry or downgrade is no longer refundable.
          await this.options.credits.get(owner);
          const { rows: [removed] } = await this.db.query(
            `select coalesce(-sum(amount),0) as amount from end_user_ledger where tenant=$2 and end_user=$3 and
             ((kind='expiry' and reference=$1) or (idempotency_key like 'entry:stripe-downgrade:%' and metadata->>'lot'=$1))`,
            [invoice.lot_key, LOCAL_CREDIT_TENANT, owner]);
          // Credits already expired when the dispute was won were never put back in the wallet.
          const { rows: [expiredWin] } = await this.db.query(
            `select coalesce(sum(coalesce(from_lot,recovered)),0) as amount from stripe_refunds where payment=$1 and restored_at >= $2`,
            [payment, invoice.period_end]);
          target = Math.min(target, Math.max(0, total - Number(removed.amount) - Number(expiredWin.amount)));
        }
        const amount = Math.max(0, target - Number(prior.micro));
        const refund = await transaction(this.db, async sql => {
          const { rows: [row] } = await sql.query(
            `insert into stripe_refunds(payment,cumulative_cents,entitlement,cents,recovered,owed,lot_key,full_refund,event_time,dispute)
             values ($1,$2,$3,$4,$5,0,$6,$7,$8,$9)
             on conflict(payment,cumulative_cents) do update set cents=excluded.cents,recovered=excluded.recovered,
               owed=0,from_lot=null,restored_at=null,done_at=null,dispute=excluded.dispute,event_time=excluded.event_time where stripe_refunds.restored_at is not null returning *`,
            [payment, cumulative, entitlement, cumulative - Number(prior.cents), amount, invoice?.lot_key, cumulative === chargeAmount, refundTime, openDispute?.dispute]);
          if (openDispute) await sql.query("update stripe_disputes set refund_cumulative_cents=coalesce(refund_cumulative_cents,$2) where dispute=$1",
            [openDispute.dispute, cumulative]);
          return row;
        });
        await this.postRefund(owner, subscription, refund);
      }
      if (lost) {
        await this.closeDispute(owner, subscription, lost, invoice, when ?? 0);
        closedNow = true;
      }
      if (subscription) {
        const { rows: [request] } = await this.db.query(
          `select cancel_reason from credit_subscriptions where subscription=$1 and cancel_requested_at is not null and ${openAtStripe}`, [subscription]);
        if (request) {
          await this.ensureCanceled(owner, subscription, request.cancel_reason);
          await this.endDue(owner, subscription);
          return true;
        }
      }
      return cumulative > Number(prior.cents) || pending.length > 0 || closedNow;
    });
    if (changed && subscription) this.onPlan?.(owner);
  }

  private async closeDispute(owner: string, subscription: string | null, dispute: pg.QueryResultRow,
    invoice: { period_end: Date | null; billing_reason: string | null } | undefined, when: number) {
    const end = invoice?.period_end;
    const upgrade = invoice?.billing_reason === "subscription_update";
    await transaction(this.db, async sql => {
      const { rows: [refund] } = await sql.query(
        `select max(entitlement) as entitlement,max(lot_key) as lot_key,sum(recovered) as recovered,sum(owed) as owed,
           sum(coalesce(from_lot,recovered)) as from_lot from stripe_refunds
         where payment=$1 and (dispute=$2 or cumulative_cents=$3) and done_at is not null and restored_at is null having count(*)>0`,
        [dispute.payment, dispute.dispute, dispute.refund_cumulative_cents]);
      let recovered = 0, owed = 0;
      const restore = dispute.status === "won" && refund && !dispute.restored_at;
      if (restore) {
        const reference = "Dispute closed in our favour";
        owed = Number(refund.owed);
        if (owed) await this.options.credits.adjust(owner, { amount: owed, key: "stripe-dispute-won-debt:" + dispute.dispute, reference }, sql);
        const inPeriod = !subscription || (end && end.getTime() > Date.now());
        const fromLot = Number(refund.from_lot ?? refund.recovered);
        const other = Number(refund.recovered) - fromLot;
        if (other) await this.options.credits.grant(owner, {
          amount: other, key: "stripe-dispute-won-other:" + dispute.dispute, reference,
        }, sql);
        const restoreLot = inPeriod ? fromLot : 0;
        recovered = other + restoreLot;
        const key = "stripe-dispute-won:" + dispute.dispute;
        if (restoreLot) await this.options.credits.grant(owner, {
          amount: restoreLot, key, reference, expiresAt: subscription ? end!.getTime() : undefined,
        }, sql);
        if (restoreLot && subscription && refund.lot_key) {
          // Move the expiring grant into its original lot for the wallet, later refunds and expiry.
          const args = [LOCAL_CREDIT_TENANT, owner, "entry:" + key];
          const { rows: [lot] } = await sql.query("select remaining from end_user_lots where tenant=$1 and end_user=$2 and key=$3", args);
          const moved = await sql.query(`update end_user_lots set remaining=remaining+$5,expires_at=$6 where id=(
            select id from end_user_lots where tenant=$1 and end_user=$2 and key in ($3,$4) order by id limit 1)`,
            [LOCAL_CREDIT_TENANT, owner, "entry:" + refund.lot_key, "lot:" + refund.lot_key, lot.remaining, end!.getTime()]);
          if (moved.rowCount) await sql.query("update end_user_lots set remaining=0 where tenant=$1 and end_user=$2 and key=$3", args);
        }
        await sql.query(`update credit_purchases set clawback=clawback-$2::bigint-$3::bigint,
          clawed_back=clawed_back-$2,unrecovered=unrecovered-$3 where entitlement=$1`, [refund.entitlement, refund.recovered, owed]);
        await sql.query("update stripe_refunds set restored_at=now() where payment=$1 and (dispute=$2 or cumulative_cents=$3) and restored_at is null",
          [dispute.payment, dispute.dispute, dispute.refund_cumulative_cents]);
        if (dispute.revoked_purchase && inPeriod) {
          await sql.query("update credit_purchases set deleted=false,deleted_at=null,ended_at=null where entitlement=$1", [dispute.entitlement]);
          if (subscription) await sql.query("update credit_subscriptions set revoked_time=null where subscription=$1", [subscription]);
        }
        if (refund.lot_key && inPeriod && (dispute.revoked_purchase || upgrade)) {
          await sql.query("update credit_plan_months set expired_at=null,clawed_back=false where subscription=$1 and lot_key=$2",
            [subscription, refund.lot_key]);
        }
      }
      await sql.query(
        "update stripe_disputes set closed_time=$2,restored_at=case when $3 then now() else restored_at end where dispute=$1",
        [dispute.dispute, when, !!restore]);
      await this.audit(sql, "stripe_dispute_closed", owner, { status: dispute.status, dispute: dispute.dispute,
        restored_credits: recovered / microOfCredits(1), debt_reversed: owed / microOfCredits(1) });
      if (subscription) await this.settle(sql, subscription);
    });
    if (subscription) await this.endDue(owner, subscription);
  }

  private async postRefund(
    owner: string,
    subscription: string | null,
    row: {
      payment: string;
      cents: number;
      cumulative_cents: number;
      entitlement: string;
      recovered: string;
      owed: string;
      lot_key: string | null;
      full_refund: boolean;
      dispute?: string | null;
      event_time: string | null;
    },
  ) {
    const { rows: [dispute] } = await this.db.query(
      "select * from stripe_disputes where payment=$1 and (dispute=$3 or refund_cumulative_cents=$2) and restored_at is null",
      [row.payment, row.cumulative_cents, row.dispute]);
    // A real refund can follow a won dispute of the same charge. They need different ledger keys.
    const suffix = row.payment + ":" + row.cumulative_cents + (dispute ? ":" + dispute.dispute : "");
    const reference = "Refunded via Stripe";
    let amount = Number(row.recovered);
    let owed = Number(row.owed);
    await transaction(this.db, async sql => {
      // Hold the wallet lock across both reads and the post so concurrent spending cannot change the lot split.
      if (row.lot_key) await sql.query("select id from end_users where tenant=$1 and id=$2 for update", [LOCAL_CREDIT_TENANT, owner]);
      const now = Date.now();
      const before = row.lot_key ? await this.lotRemaining(sql, owner, row.lot_key, now) : 0;
      const input = { key: "stripe-refund:" + suffix, reference, lot: row.lot_key ?? undefined, now };
      let fromLot: number | null = 0;
      while (amount > 0) {
        const posted = await this.options.credits.refund(owner, { ...input, amount }, sql);
        if ("entry" in posted) {
          // A legacy pending row may already have posted its refund without recording the split.
          if (posted.replayed) fromLot = null;
          else if (before && row.lot_key) fromLot = Math.min(amount, before - await this.lotRemaining(sql, owner, row.lot_key, now));
          break;
        }
        // The wallet is locked, so the second try fits. A refusal that leaves room would loop: stop and retry later.
        if (posted.refundable >= amount) throw new Error("Refund refused although the balance covers it");
        owed += amount - posted.refundable;
        amount = posted.refundable;
      }
      await sql.query(`update stripe_refunds set recovered=$3,owed=$4,from_lot=coalesce(from_lot,$5)
        where payment=$1 and cumulative_cents=$2`, [row.payment, row.cumulative_cents, amount, owed, fromLot]);
    });
    if (owed) await this.options.credits.adjust(owner, { amount: -owed, key: "stripe-refund-debt:" + suffix, reference });
    const { rows: [invoice] } = subscription ? await this.db.query(
      `select i.outcome,i.billing_reason,i.lot_key,coalesce(i.period_end,m.period_end) as period_end,
         coalesce(i.period_end,m.period_end)>now() or coalesce(i.period_end,m.period_end) >= all (
           select coalesce(p.period_end,pm.period_end) from stripe_invoices p left join credit_plan_months pm on pm.lot_key=p.lot_key
           where p.entitlement=i.entitlement and coalesce(p.period_end,pm.period_end) is not null
           and not starts_with(coalesce(p.outcome,''),'refunded_')) as current
       from stripe_invoices i left join credit_plan_months m on m.lot_key=i.lot_key where i.invoice=$1`, [row.payment]) : { rows: [] };
    const upgrade = invoice?.billing_reason === "subscription_update";
    const cancel = subscription && (row.full_refund || dispute) && !upgrade && !invoice?.outcome?.startsWith("refunded_");
    const isCurrentPeriodRefund = !subscription || Boolean(cancel && invoice?.current);
    const endEntitlement = row.full_refund && isCurrentPeriodRefund;
    if (endEntitlement && subscription) await this.expireMonths(owner, subscription, undefined, row.lot_key);
    await transaction(this.db, async sql => {
      const { rows: [purchase] } = await sql.query("select deleted from credit_purchases where entitlement=$1 for update", [row.entitlement]);
      await sql.query(
        `update credit_purchases set clawback=coalesce(clawback,0)+$2::bigint+$3::bigint,
         clawed_back=coalesce(clawed_back,0)+$2,unrecovered=coalesce(unrecovered,0)+$3,clawed_back_at=now(), deleted=deleted or $4,
         deleted_at=case when $4 then coalesce(deleted_at,now()) else deleted_at end,
         ended_at=case when $4 and subscription is not null then coalesce(ended_at,now()) else ended_at end where entitlement=$1`,
        [row.entitlement, amount, owed, endEntitlement],
      );
      if (endEntitlement && subscription) await sql.query(
        "update credit_subscriptions set revoked_time=least(revoked_time,$2) where subscription=$1", [subscription, row.event_time]);
      if (cancel && subscription && (!dispute || dispute.refund_cumulative_cents === row.cumulative_cents)) {
        const reason = dispute ? "dispute" : "refund";
        await sql.query(
          `update credit_subscriptions set cancel_requested_at=coalesce(cancel_requested_at,now()),cancel_reason=$2 where subscription=$1 and ${openAtStripe}`,
          [subscription, reason]);
        await sql.query("update stripe_refunds set cancel_current=$3 where payment=$1 and cumulative_cents=$2",
          [row.payment, row.cumulative_cents, isCurrentPeriodRefund]);
        await this.reportCanceled(sql, owner, subscription);
      }
      if (subscription && row.full_refund && row.lot_key) await sql.query(
        "update credit_plan_months set clawed_back=true,expired_at=coalesce(expired_at,now()) where subscription=$1 and lot_key=$2",
        [subscription, invoice.lot_key]);
      if (dispute) {
        await sql.query("update stripe_disputes set revoked_purchase=coalesce(revoked_purchase,false) or $2 where dispute=$1", [dispute.dispute, endEntitlement && !purchase.deleted]);
        await this.audit(sql, "stripe_dispute_clawback", owner, { entitlement: row.entitlement, dispute: dispute.dispute, payment: row.payment });
      } else if (!row.full_refund) {
        await this.audit(sql, "stripe_partial_refund", owner, { entitlement: row.entitlement, payment: row.payment,
          cents: row.cents, credits_taken: amount / microOfCredits(1) });
      }
      if (subscription) await this.settle(sql, subscription);
      await sql.query("update stripe_refunds set done_at=now() where payment=$1 and cumulative_cents=$2", [row.payment, row.cumulative_cents]);
    });
    if (subscription) await this.endDue(owner, subscription);
  }

  /**
   * Shared Stripe account filter: returns true only if an event may belong to CamelBots.
   * Events from other camelAI products return false so webhooks answer 200 OK and `reconcileRecent()` skips them cleanly.
   */
  async belongsToCamelBots(event: StripeEvent): Promise<boolean> {
    if (!STRIPE_WEBHOOK_EVENTS.some(type => type === event.type)) return false;
    const obj = event.data?.object;
    if (!obj?.id) return false;
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        if (obj.line_items?.data?.length) {
          return obj.line_items.data.some(line => {
            const pid = stripeId(line.price) ?? stripeId(line.plan) ?? stripeId(line.pricing?.price_details?.price);
            return pid ? this.options.prices.product.has(pid) : false;
          });
        }
        return hasCamelMeta(obj.metadata) || Boolean(obj.client_reference_id && metaProduct(obj.metadata));
      }
      case "invoice.paid":
      case "invoice.payment_failed": {
        const subId = extractInvoiceSubscriptionId(obj);
        if (!subId) return false;
        if (event.type === "invoice.paid" && !["subscription_create", "subscription_cycle", "subscription_update"].includes(obj.billing_reason ?? "")) {
          return false;
        }
        if (invoiceMetadata(obj) || extractInvoiceProductAndPeriod(obj, this.options.prices)) return true;
        if (await this.db.query("select 1 from credit_subscriptions where subscription=$1 and provider='stripe'", [subId]).then(r => r.rowCount)) {
          return true;
        }
        // Lines are present and none matched CamelBots prices (nor our DB): foreign product on the shared Stripe account.
        if (obj.lines?.data?.length) return false;
        const customer = stripeId(obj.customer);
        return Boolean(customer && (await this.resolveOwner(customer)));
      }
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const priceIds = [...pendingPriceIds(obj), ...extractSubscriptionPriceIds(obj)];
        if (priceIds.some(id => this.options.prices.product.has(id))) return true;
        if (await this.db.query("select 1 from credit_subscriptions where subscription=$1 and provider='stripe'", [obj.id]).then(r => r.rowCount)) {
          return true;
        }
        if (priceIds.length) return false;
        return obj.metadata?.app === "camel-bots";
      }
      case "charge.refund.updated":
        return obj.metadata?.app === "camel-bots" && !!obj.metadata.invoice;
      case "charge.refunded":
      case "charge.dispute.created":
      case "charge.dispute.updated":
      case "charge.dispute.closed": {
        const dispute = event.type !== "charge.refunded";
        const chargeObj = dispute ? expanded(obj.charge) : obj;
        const chargeId = dispute ? stripeId(obj.charge) : obj.id;
        const pi = stripeId(chargeObj?.payment_intent) ?? stripeId(obj.payment_intent);
        const invoiceId = stripeId(chargeObj?.invoice);
        const customer = stripeId(chargeObj?.customer) ?? stripeId(obj.customer);
        if ((await this.recordedPayment(chargeId, pi, invoiceId)).purchase) return true;
        if (customer && (await this.resolveOwner(customer))) return true;
        if (hasCamelMeta(chargeObj?.metadata) || hasCamelMeta(obj.metadata)) return true;
        const embeddedInvoice = expanded(chargeObj?.invoice);
        if (embeddedInvoice && await this.ownsInvoice(embeddedInvoice)) return true;
        if (dispute) {
          try {
            const charge = await this.disputeCharge(obj);
            const intent = stripeId(charge.payment_intent) ?? pi;
            if (await this.resolveOwner(stripeId(charge.customer)) || hasCamelMeta(charge.metadata)) return true;
            if ((await this.recordedPayment(charge.id, intent, stripeId(charge.invoice))).purchase) return true;
            const invoice = expanded(charge.invoice);
            const id = stripeId(charge.invoice) ?? (intent && await this.client.invoiceForPaymentIntent(intent));
            if (id) return this.ownsInvoice(invoice?.lines?.data.length ? invoice : await this.client.getInvoice(id));
          } catch {
            // Record it so a failed Stripe lookup can be retried.
            return true;
          }
        }
        return false;
      }
      default:
        return false;
    }
  }

  async processEvent(event: StripeEvent) {
    if (!STRIPE_WEBHOOK_EVENTS.some(type => type === event.type)) return;
    const object = event.data.object;
    if (!object?.id) throw new Error("Stripe event has no object ID");
    const snapshot = { ...object, livemode: object.livemode ?? event.livemode };
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        if (snapshot.mode === "payment" && (snapshot.payment_status === "paid" || event.type.endsWith(".async_payment_succeeded"))) {
          await this.fulfillPackSession(snapshot);
        } else if (snapshot.mode === "subscription") {
          if (event.type === "checkout.session.completed") await this.completeCheckout(snapshot, event.created);
          const isOurs =
            hasCamelMeta(snapshot.metadata) ||
            Boolean(snapshot.client_reference_id && plan(metaProduct(snapshot.metadata)));
          const owner = snapshot.client_reference_id ?? snapshot.metadata?.owner;
          const customer = stripeId(snapshot.customer);
          if (isOurs && owner && customer) await this.saveCustomer(owner, customer);
        }
        break;
      case "invoice.paid":
        await this.fulfillPaidInvoice(snapshot, undefined, undefined, event.created);
        break;
      case "invoice.payment_failed":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        await this.changeSubscription(event, snapshot);
        break;
      case "charge.refund.updated":
        await this.refundUpdated(snapshot);
        break;
      case "charge.refunded":
      case "charge.dispute.created":
      case "charge.dispute.updated":
      case "charge.dispute.closed":
        await this.refundCharge(event, snapshot);
        break;
    }
  }

  private async record(event: StripeEvent) {
    await this.db.query("insert into credit_events(key,type,data,node) values ($1,$2,$3,$4) on conflict(key) do nothing", [
      "stripe:" + event.id,
      event.type,
      JSON.stringify(event),
      this.options.node,
    ]);
  }

  private async attempt(event: StripeEvent) {
    const key = "stripe:" + event.id;
    try {
      await this.processEvent(event);
      await this.db.query("update credit_events set done_at=now(),error=null where key=$1", [key]);
    } catch (error) {
      if (error instanceof StripeCancelPending) {
        await this.db.query("update credit_events set next_at=greatest(next_at,$2) where key=$1 and done_at is null", [key, error.nextAt]);
        throw error;
      }
      const waiting = error instanceof StripeWaitError;
      const detail = { event: event.id, type: event.type, error: scrub(error) };
      await transaction(this.db, async sql => {
        const { rows: [row] } = await sql.query(
          `update credit_events set tries=tries+1,error=$2,
           next_at=now()+make_interval(secs=>least(case when $3 then 3600 else 600 end,5*power(2,least(tries,10)))),
           done_at=case when (case when $3 then received_at<now()-interval '7 days' else tries+1>=30 end) then now() end
           where key=$1 and done_at is null returning done_at,received_at,received_at<now()-interval '1 day' as delayed`,
          [key, detail.error, waiting]);
        if (waiting && row?.delayed) {
          const alerted = await sql.query("select 1 from ops_events where kind='stripe_event_waiting' and detail->>'event'=$1", [event.id]);
          if (!alerted.rowCount) await writeOpsEvent(sql, "stripe_event_waiting", null, { ...detail, since: row.received_at }, this.options.node ?? null);
        }
        if (row?.done_at) await writeOpsEvent(sql, "stripe_event_abandoned", null, detail, this.options.node ?? null);
      });
      throw error;
    }
  }

  async receiveWebhook(request: Request, options?: { onRetryNeeded?: () => Promise<void> }) {
    if (request.method !== "POST") return json({ ok: false }, 405, { allow: "POST" });
    if (!this.options.webhookSecret) return json({ ok: false }, 404);
    const raw = await rawBody(request);
    if (!raw) return json({ ok: false }, 413);
    const signature = await verifyStripeWebhookSignature(raw, request.headers.get("Stripe-Signature"), this.options.webhookSecret);
    if (!signature.ok) return json({ ok: false, error: "invalid_signature" }, 400);
    let event: StripeEvent;
    try {
      event = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return json({ ok: false }, 400);
    }
    if (!event || typeof event.id !== "string" || !event.id || typeof event.type !== "string" || !event.type) return json({ ok: false }, 400);
    try {
      if (!(await this.belongsToCamelBots(event))) return json({ ok: true, ignored: true });
      await this.record(event);
      const { rows: [row] } = await this.db.query("select done_at,data from credit_events where key=$1", ["stripe:" + event.id]);
      if (row.done_at) return json({ ok: true, duplicate: true });
      await this.attempt(row.data);
      return json({ ok: true });
    } catch {
      try {
        await options?.onRetryNeeded?.();
      } catch {
        /* The periodic reconciliation also retries. */
      }
      return json({ ok: false, error: "webhook_processing_failed" }, 500);
    }
  }

  async reconcileRecent(options: { lookbackMs?: number; nowMs?: number } = {}) {
    const failures: Record<string, { count: number; error: string }> = {};
    const step = async (name: string, work: () => Promise<void>, subscription?: string) => {
      try {
        await work();
      } catch (error) {
        // attempt() rethrows even after scheduling an expected retry.
        if (error instanceof StripeWaitError || error instanceof StripeCancelPending) return;
        const message = error instanceof StripeApiError ? `HTTP ${error.status}: ${scrub(error)}` : scrub(error);
        const failure = failures[name] ??= { count: 0, error: message };
        failure.count++;
        console.error(JSON.stringify({ type: "stripe_" + name + "_failed", subscription, error: message }));
      }
    };
    const retryDue = async () => {
      let created = -1;
      let id = "0";
      for (;;) {
        const { rows } = await this.db.query(
          `select id,data,coalesce((data->>'created')::bigint,0) as created from credit_events
           where key like 'stripe:%' and done_at is null and next_at<=now() and (coalesce((data->>'created')::bigint,0),id)>($1,$2)
           order by created,id limit 100`,
          [created, id],
        );
        for (const row of rows) await step("retry_event", () => this.attempt(row.data));
        if (rows.length < 100) return;
        created = Number(rows[99].created);
        id = rows[99].id;
      }
    };
    await step("retry_due", retryDue);
    await step("list_events", async () => {
      const createdGte = Math.floor(((options.nowMs ?? Date.now()) - (options.lookbackMs ?? DAY_MS)) / 1000);
      let startingAfter: string | undefined;
      do {
        const events = await this.client.listEvents({ types: STRIPE_WEBHOOK_EVENTS, createdGte, limit: 50, startingAfter });
        const relevant: StripeEvent[] = [];
        for (const e of events.data) {
          if (await this.belongsToCamelBots(e)) relevant.push(e);
        }
        if (relevant.length) {
          await this.db.query(
            `insert into credit_events(key,type,data,node)
             select 'stripe:' || (e->>'id'),e->>'type',e,$2 from jsonb_array_elements($1::jsonb) e on conflict(key) do nothing`,
            [JSON.stringify(relevant), this.options.node],
          );
        }
        startingAfter = events.has_more ? events.data.at(-1)?.id : undefined;
      } while (startingAfter);
    });
    await step("retry_due", retryDue);
    await step("due_plans", async () => {
      const { rows: due } = await this.db.query(
        `select owner,subscription from credit_purchases where provider='stripe' and product in ('plan','pro')
         and ends_at<=now() and ended_at is null and not deleted order by ends_at limit 50`);
      for (const row of due) await step("end_plan", async () => {
        if (await withOwnerLock(this.db, row.owner, () => this.endDue(row.owner, row.subscription))) this.onPlan?.(row.owner);
      }, row.subscription);
    });
    await step("pending_refunds", async () => {
      const { rows } = await this.db.query(
        `select i.invoice,p.owner,p.subscription from stripe_invoices i join credit_purchases p using(entitlement)
         where starts_with(i.outcome,'refunded_') and i.refund_sent_at is null and (i.refund_next_at is null or i.refund_next_at<=now())
         order by i.refund_next_at nulls first,i.invoice limit 20`);
      for (const row of rows) await step("refund_retry", () =>
        withOwnerLock(this.db, row.owner, () => this.refundInvoice(row.owner, row.subscription, row.invoice)), row.subscription);
    });
    await step("pending_cancels", async () => {
      const due = `cancel_requested_at is not null and ${openAtStripe} and coalesce(cancel_next_at,cancel_requested_at)<=now()`;
      const { rows } = await this.db.query(
        `select owner,subscription,cancel_reason from credit_subscriptions where provider='stripe' and ${due}
         order by coalesce(cancel_next_at,cancel_requested_at),subscription limit 20`);
      for (const row of rows) await step("cancel_retry", async () => {
        await withOwnerLock(this.db, row.owner, async () => {
          if (!(await this.db.query(`select 1 from credit_subscriptions where subscription=$1 and ${due}`, [row.subscription])).rowCount) return;
          await this.ensureCanceled(row.owner, row.subscription, row.cancel_reason);
          await this.endDue(row.owner, row.subscription);
          this.onPlan?.(row.owner);
        });
      }, row.subscription);
    });

    const steps = Object.entries(failures);
    const outcome = { ok: !steps.length, failures };
    await transaction(this.db, async sql => {
      await sql.query(`insert into ops_state (key,value) values ('stripe_reconcile',$1)
        on conflict (key) do update set value=excluded.value,updated_at=clock_timestamp()`, [JSON.stringify(outcome)]);
      if (!outcome.ok) await writeOpsEvent(sql, "stripe_reconcile_failed", null, outcome, this.options.node ?? null);
    });
    if (!outcome.ok) {
      throw new Error("Stripe reconciliation failed: " + steps.map(([name, f]) => `${name} (${f.count})`).join(", "));
    }
  }
}
