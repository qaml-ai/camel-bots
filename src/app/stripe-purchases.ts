import pg from "pg";
import { transaction, type Db } from "../db.ts";
import { ApiError, json } from "../api/http.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { scrub, opsEvent } from "../ops/events.ts";
import type { TierRolloutMode } from "../shared/tiers.ts";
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
  "charge.dispute.created",
] as const;

const DAY_MS = 86_400_000;
const MAX_BODY = 1024 * 1024;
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
const date = (seconds?: number) => (seconds ? new Date(seconds * 1000) : null);
const invoiceIntent = (invoice: StripeObject) =>
  invoice.payment_intent ?? invoice.payments?.data.find(p => p.status !== "canceled" && p.payment?.payment_intent)?.payment?.payment_intent;

function statusOf(sub?: StripeObject) {
  if (["canceled", "unpaid", "incomplete_expired", "paused", "incomplete"].includes(sub?.status ?? "")) return 1;
  return sub?.cancel_at_period_end || sub?.status === "past_due" ? 2 : 0;
}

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

  async activeSubscription(owner: string) {
    const { rows } = await this.db.query<{ provider: "stripe" | "discord"; product: Plan; entitlement: string }>(
      `select p.provider,p.product,p.entitlement from credit_purchases p
       left join lateral (select status,period_end from credit_subscriptions s where s.owner=p.owner and s.provider=p.provider
         and (p.subscription is null or s.subscription=p.subscription) order by updated_at desc limit 1) s on true
       where p.owner=$1 and p.product in ('plan','pro') and not p.deleted and p.ended_at is null
         and (p.ends_at is null or p.ends_at>now()) and s.status is distinct from 1
         and (s.status is distinct from 2 or s.period_end is null or s.period_end>now()) order by p.received_at desc limit 1`,
      [owner],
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

  async createCheckout(
    owner: string,
    input: { product: StripeProduct; trigger?: string; returnPath?: string; email?: string | null; name?: string | null },
  ) {
    if (!this.covered(owner)) throw new ApiError(404, "billing_off", "Web checkout is unavailable");
    const priceId = this.options.prices.price[input.product];
    if (!priceId) throw new ApiError(404, "product_unavailable", "This product is unavailable");
    const url = returnUrl(this.options.publicUrl, input.returnPath);
    if (plan(input.product)) {
      const existing = await this.activeSubscription(owner);
      if (existing) {
        const message = existing.provider === "discord"
          ? "You already have an active Discord subscription. Manage or cancel it in Discord first."
          : "You already have an active subscription. Use Manage billing to switch plans.";
        throw new ApiError(409, "already_subscribed", message);
      }
    }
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
      const created = await this.client.createCustomer({
        name,
        email,
        metadata: { app: "camel-bots", owner },
        idempotencyKey: `stripe-customer:${owner}`,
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
    });
    if (!session.url) throw new Error("Stripe returned no checkout URL");
    return { url: session.url, sessionId: session.id };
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

  /**
   * Serializes writes per owner via `pg_advisory_xact_lock(hashtextextended('purchases:' || $1, 0))` on a dedicated
   * `pg.Client` outside the pool so `LocalEndUserCredits` and DB queries never deadlock on small Worker pools.
   */
  private async withOwnerLock<T>(owner: string, work: () => Promise<T>): Promise<T> {
    if (!this.db.options) {
      return transaction(this.db, async sql => {
        await sql.query("select pg_advisory_xact_lock(hashtextextended('purchases:' || $1, 0))", [owner]);
        return work();
      });
    }
    const lockClient = new pg.Client(this.db.options);
    lockClient.on("error", () => {});
    let began = false;
    try {
      await lockClient.connect();
      await lockClient.query("begin");
      began = true;
      await lockClient.query("select pg_advisory_xact_lock(hashtextextended('purchases:' || $1, 0))", [owner]);
      const result = await work();
      await lockClient.query("commit");
      return result;
    } catch (error) {
      if (began) await lockClient.query("rollback").catch(() => {});
      throw error;
    } finally {
      await lockClient.end().catch(() => {});
    }
  }

  // Financial details can arrive after the payment. An unavailable expansion must not delay fulfillment.
  private async paymentDetails(source: StripeObject) {
    let intentRef = invoiceIntent(source);
    if (!intentRef && !source.charge && source.id.startsWith("in_")) {
      const invoice = await this.client.getInvoice(source.id, ["payments.data.payment.payment_intent"]).catch(() => undefined);
      if (invoice) intentRef = invoiceIntent(invoice);
    }
    let intent = expanded(intentRef);
    if (typeof intentRef === "string") {
      intent = await this.client.getPaymentIntent(intentRef, ["latest_charge.balance_transaction"]).catch(() => undefined);
    }
    const chargeRef = source.charge ?? intent?.latest_charge ?? intent?.charges?.data[0];
    let charge = expanded(chargeRef);
    if (typeof chargeRef === "string" || typeof charge?.balance_transaction === "string") {
      charge = await this.client.getCharge(stripeId(chargeRef)!, ["balance_transaction"]).catch(() => charge);
    }
    return {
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
    await this.withOwnerLock(owner, async () => {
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

  /**
   * Expires superseded open monthly lots using LocalEndUserCredits' native atomic lot expiration under `end_users FOR UPDATE`,
   * guaranteeing only the superseded plan lot's remaining credits are expired (never touching non-expiring pack credits).
   */
  private async expireMonths(owner: string, subscription: string, start?: Date, refundedLot?: string | null) {
    const { rows } = await this.db.query(
      `select * from credit_plan_months where owner=$1 and expired_at is null and granted_at is not null
       and (case when $3::timestamptz is null then subscription=$2 else (subscription,period_start)<>($2,$3) end)`,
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

  private async fulfillPaidInvoice(invoice: StripeObject, checkoutSub?: StripeObject, checkoutOwner?: string, eventTime?: number) {
    const subId = extractInvoiceSubscriptionId(invoice);
    if (!subId || !["subscription_create", "subscription_cycle", "subscription_update"].includes(invoice.billing_reason ?? "")) return;
    const line = extractInvoiceProductAndPeriod(invoice, this.options.prices);
    // Shared Stripe account: if invoice lines exist and none match CamelBots STRIPE_PRICES, cleanly ignore.
    if (!line && invoice.lines?.data.length) return;
    let sub = checkoutSub ?? expanded(invoice.subscription);
    const customer = stripeId(invoice.customer) ?? stripeId(sub?.customer);
    let owner =
      checkoutOwner ??
      invoice.parent?.subscription_details?.metadata?.owner ??
      invoice.subscription_details?.metadata?.owner ??
      invoice.metadata?.owner ??
      sub?.metadata?.owner ??
      (await this.resolveOwner(customer, subId));
    if (!owner || !line || !(line.periodStart ?? invoice.period_start) || !(line.periodEnd ?? invoice.period_end)) {
      sub ??= await this.client.getSubscription(subId);
      owner ??= sub.metadata?.owner;
    }
    const matchedSubPrice = sub ? extractSubscriptionPriceIds(sub).find(id => this.options.prices.product.has(id)) : undefined;
    const priceId = line?.priceId ?? matchedSubPrice;
    const product = priceId ? this.options.prices.product.get(priceId) : undefined;
    if (!plan(product)) return;
    if (!owner) throw new Error("No owner for paid Stripe subscription");
    const period = sub && extractSubscriptionPeriod(sub);
    const start = date(line?.periodStart ?? period?.periodStart ?? invoice.period_start);
    const end = date(line?.periodEnd ?? period?.periodEnd ?? invoice.period_end);
    if (!start || !end || end <= start) throw new Error("Paid invoice has no valid subscription period");
    const details = await this.paymentDetails(invoice);
    const entitlement = "stripe:" + subId;
    const test = invoice.livemode === false;
    const offer = STRIPE_PRODUCT_OFFERS[product];
    const amountCents = invoice.subtotal ?? invoice.amount_paid ?? offer.priceCents;
    const who = owner;
    await this.withOwnerLock(who, async () => {
      const { rows: [existingInv] } = await this.db.query<{ lot_key: string | null; credits: number }>(
        "select lot_key, credits from stripe_invoices where invoice=$1",
        [invoice.id],
      );
      if (existingInv) {
        if (existingInv.lot_key && existingInv.credits > 0) {
          const { rows: [m] } = await this.db.query<{
            granted_at: Date | null;
            expired_at: Date | null;
            clawed_back: boolean;
            period_start: Date;
            period_end: Date;
          }>(
            "select granted_at, expired_at, clawed_back, period_start, period_end from credit_plan_months where lot_key=$1",
            [existingInv.lot_key],
          );
          if (m && !m.granted_at && !m.expired_at && !m.clawed_back && m.period_end.getTime() > Date.now()) {
            const { rows: [previous] } = await this.db.query<{ deleted: boolean | null; status: number | null; stripe_deleted: boolean | null }>(
              `select p.deleted, s.status, s.stripe_deleted from credit_subscriptions s
               left join credit_purchases p on p.entitlement=$1 where s.subscription=$2`,
              [entitlement, subId],
            );
            const { rows: [latest] } = await this.db.query<{ period_start: Date; period_end: Date }>(
              `select period_start, period_end from credit_plan_months
               where subscription=$1 and granted_at is not null order by period_end desc, period_start desc limit 1`,
              [subId],
            );
            const stale =
              latest != null &&
              (latest.period_end > m.period_end ||
                (latest.period_end.getTime() === m.period_end.getTime() && latest.period_start > m.period_start));
            const inactive = Boolean(previous?.deleted || previous?.stripe_deleted || previous?.status === 1);
            if (!stale && !inactive) {
              await this.expireMonths(who, subId, m.period_start);
              const reference = `${offer.name}: ${existingInv.credits} credits for the month`;
              await this.options.credits.grant(who, {
                amount: microOfCredits(existingInv.credits),
                key: existingInv.lot_key,
                reference,
                description: reference,
                expiresAt: Math.min(m.period_end.getTime(), Date.now() + 399 * DAY_MS),
                metadata: { provider: "stripe", subscription: subId, product, periodStart: m.period_start.toISOString(), test },
              });
              await this.db.query("update credit_plan_months set granted_at=now(),lot=true where lot_key=$1 and granted_at is null", [existingInv.lot_key]);
              await this.db.query("update credit_purchases set granted_at=coalesce(granted_at,now()),credits=$2 where entitlement=$1", [
                entitlement,
                existingInv.credits,
              ]);
            }
          }
        }
        return;
      }
      if (customer) await this.saveCustomer(who, customer);
      let grantPlan: { lotKey: string; start: Date; end: Date } | null = null;
      await transaction(this.db, async sql => {
        const { rows: [previous] } = await sql.query(
          `select p.deleted,s.status,s.stripe_event_time,s.stripe_deleted,s.period_end,s.product from credit_subscriptions s
           left join credit_purchases p on p.entitlement=$1 where s.subscription=$2`,
          [entitlement, subId],
        );
        const { rows: [latest] } = await sql.query(
          `select period_start,period_end,credits,lot_key from credit_plan_months
           where subscription=$1 and granted_at is not null order by period_start desc limit 1`,
          [subId],
        );
        const stale = latest?.period_end > end || (latest?.period_end?.getTime() === end.getTime() && latest.period_start > start);
        const when = eventTime ?? invoice.created ?? 0;
        const newerStatus = previous?.stripe_event_time != null && previous.stripe_event_time > when;
        const status = previous?.stripe_deleted ? 1 : newerStatus ? previous.status : statusOf(sub);
        const inactive = previous?.deleted || status === 1;
        if (!stale && !previous?.deleted) {
          await sql.query(
            `insert into credit_purchases (entitlement,owner,provider,sku,product,type,test,subscription,amount_cents,fee_cents,payment_method,ends_at,ended_at)
             values ($1,$2,'stripe',$3,$4,$5,$6,$7,$8,$9,$10,$11,case when $12 then now() end)
             on conflict(entitlement) do update set sku=excluded.sku,product=excluded.product,amount_cents=excluded.amount_cents,
               fee_cents=excluded.fee_cents,payment_method=excluded.payment_method,ends_at=excluded.ends_at,ended_at=excluded.ended_at`,
            [
              entitlement,
              who,
              priceId,
              product,
              test ? 4 : 0,
              test,
              subId,
              amountCents,
              details.fee,
              details.method,
              status === 2 ? previous?.period_end ?? end : null,
              !!inactive,
            ],
          );
          const tier = product === "pro" ? "pro" : "plus";
          await sql.query(
            `insert into credit_subscriptions(subscription,owner,provider,product,tier,customer_id,status,period_end,stripe_event_time)
             values ($1,$2,'stripe',$3,$4,$5,$6,$7,$8) on conflict(subscription) do update set product=excluded.product,tier=excluded.tier,
               customer_id=coalesce(excluded.customer_id,credit_subscriptions.customer_id),status=excluded.status,period_end=excluded.period_end,
               stripe_event_time=greatest(excluded.stripe_event_time,credit_subscriptions.stripe_event_time),updated_at=now()`,
            [subId, who, product, tier, customer, status, end, when || null],
          );
        }
        const duplicatePeriod = latest?.period_end?.getTime() === end.getTime() && latest.credits === offer.credits;
        const creditOnly =
          invoice.billing_reason === "subscription_update" &&
          (invoice.amount_paid ?? 0) <= 0 &&
          ((line?.amount ?? 0) <= 0 || latest?.credits > offer.credits);
        let lotKey: string | null = null;
        if (!stale && !inactive && !duplicatePeriod && !creditOnly && end.getTime() > Date.now()) {
          // Some proration invoices reuse the original period boundary. Keep a distinct grant for the replacement.
          if (latest?.period_start.getTime() === start.getTime()) {
            start.setTime(Math.max(start.getTime() + 1, Math.min((invoice.created ?? 0) * 1000, end.getTime() - 1)));
          }
          lotKey = `stripe-plan:${subId}:${start.toISOString()}`;
          const tier = product === "pro" ? "pro" : "plus";
          await sql.query(
            `insert into credit_plan_months(subscription,period_start,owner,entitlement,test,provider,tier,period_end,credits,lot_key)
             values ($1,$2,$3,$4,$5,'stripe',$6,$7,$8,$9) on conflict(subscription,period_start) do update set period_end=excluded.period_end,tier=excluded.tier`,
            [subId, start, who, entitlement, test, tier, end, offer.credits, lotKey],
          );
          grantPlan = { lotKey, start: new Date(start.getTime()), end };
        }
        await sql.query(
          `insert into stripe_invoices(invoice,entitlement,payment_intent,charge,product,credits,lot_key,amount_cents,fee_cents,payment_method)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [invoice.id, entitlement, details.pi, details.charge, product, lotKey ? offer.credits : 0, lotKey, amountCents, details.fee, details.method],
        );
      });
      if (grantPlan) {
        const { lotKey, start: grantStart, end: grantEnd } = grantPlan as { lotKey: string; start: Date; end: Date };
        await this.expireMonths(who, subId, grantStart);
        const reference = `${offer.name}: ${offer.credits} credits for the month`;
        await this.options.credits.grant(who, {
          amount: microOfCredits(offer.credits),
          key: lotKey,
          reference,
          description: reference,
          expiresAt: Math.min(grantEnd.getTime(), Date.now() + 399 * DAY_MS),
          metadata: { provider: "stripe", subscription: subId, product, periodStart: grantStart.toISOString(), test },
        });
        await this.db.query("update credit_plan_months set granted_at=now(),lot=true where subscription=$1 and period_start=$2 and granted_at is null", [
          subId,
          grantStart,
        ]);
        await this.db.query("update credit_purchases set granted_at=coalesce(granted_at,now()),credits=$2 where entitlement=$1", [
          entitlement,
          offer.credits,
        ]);
      }
    });
    this.onPlan?.(who);
  }

  private async changeSubscription(event: StripeEvent, object: StripeObject) {
    const failed = event.type === "invoice.payment_failed";
    const subId = failed ? extractInvoiceSubscriptionId(object) : object.id;
    if (!subId) return;
    let sub = failed ? expanded(object.subscription) : object;
    const customer = stripeId(object.customer);
    const known = (
      await this.db.query("select owner,product,period_end from credit_subscriptions where subscription=$1 and provider='stripe'", [subId])
    ).rows[0];
    const line = failed ? extractInvoiceProductAndPeriod(object, this.options.prices) : undefined;
    // Shared Stripe account: ignore foreign product invoice failures immediately without calling Stripe.
    if (failed && !line && !known && object.lines?.data.length) return;
    if (failed && !sub && !known && !line) sub = await this.client.getSubscription(subId);
    const subPriceIds = sub ? extractSubscriptionPriceIds(sub) : [];
    const matchedSubPrice = subPriceIds.find(id => this.options.prices.product.has(id));
    // Shared Stripe account: if subscription items are present and none match STRIPE_PRICES (and sub isn't ours), ignore!
    if (subPriceIds.length && !matchedSubPrice && !known) return;
    const product =
      (matchedSubPrice && this.options.prices.product.get(matchedSubPrice)) ||
      (line && line.product) ||
      known?.product ||
      (sub?.metadata?.app === "camel-bots" ? metaProduct(sub.metadata) : undefined);
    if (!plan(product)) return;
    const owner =
      known?.owner ??
      sub?.metadata?.owner ??
      object.parent?.subscription_details?.metadata?.owner ??
      object.subscription_details?.metadata?.owner ??
      object.metadata?.owner ??
      (await this.resolveOwner(customer, subId));
    if (!owner) return;
    const status = event.type === "customer.subscription.deleted" ? 1 : failed ? (object.next_payment_attempt === null ? 1 : 2) : statusOf(sub);
    const end = date((sub && extractSubscriptionPeriod(sub).periodEnd) || (line && line.periodEnd) || object.period_end) ?? known?.period_end;
    await this.withOwnerLock(owner, async () => {
      if (failed && (await this.db.query("select 1 from stripe_invoices where invoice=$1", [object.id])).rowCount) return;
      const tier = product === "pro" ? "pro" : "plus";
      const applied = await this.db.query(
        `insert into credit_subscriptions(subscription,owner,provider,product,tier,customer_id,status,period_end,stripe_event_time,stripe_deleted)
         values ($1,$2,'stripe',$3,$4,$5,$6,$7,$8,$9) on conflict(subscription) do update set status=excluded.status, product=excluded.product, tier=excluded.tier,
           customer_id=coalesce(excluded.customer_id,credit_subscriptions.customer_id),period_end=coalesce(excluded.period_end,credit_subscriptions.period_end),
           updated_at=now(),stripe_event_time=coalesce(excluded.stripe_event_time,credit_subscriptions.stripe_event_time),stripe_deleted=excluded.stripe_deleted
         where not credit_subscriptions.stripe_deleted and (excluded.stripe_event_time is null or credit_subscriptions.stripe_event_time is null
           or excluded.stripe_event_time>=credit_subscriptions.stripe_event_time or excluded.stripe_deleted)`,
        [subId, owner, product, tier, customer, status, end, event.created, event.type === "customer.subscription.deleted"],
      );
      if (!applied.rowCount) return;
      await this.db.query(
        `update credit_purchases set product=$2,sku=coalesce($3,sku),ends_at=case when $4=2 then $5::timestamptz when $4=1 then now() end,
         ended_at=case when $4=1 then coalesce(ended_at,now()) end where entitlement=$1 and not deleted`,
        ["stripe:" + subId, product, this.options.prices.price[product], status, end],
      );
      if (status === 1) await this.expireMonths(owner, subId);
    });
    this.onPlan?.(owner);
  }

  private async refundCharge(event: StripeEvent, object: StripeObject) {
    const dispute = event.type === "charge.dispute.created";
    const charge =
      dispute && object.charge
        ? expanded(object.charge) ??
          (object.payment_intent ? { ...object, id: stripeId(object.charge)! } : await this.client.getCharge(stripeId(object.charge)!))
        : object;
    const pi = stripeId(charge.payment_intent) ?? stripeId(object.payment_intent);
    let invoiceId = stripeId(charge.invoice);
    const findInvoice = async () =>
      (await this.db.query("select * from stripe_invoices where invoice=$1 or payment_intent=$2 or charge=$3 limit 1", [invoiceId ?? null, pi ?? null, charge.id]))
        .rows[0];
    let invoice = await findInvoice();
    const purchaseOf = async (id?: string) =>
      id ? (await this.db.query("select * from credit_purchases where entitlement=$1 and provider='stripe'", [id])).rows[0] : undefined;
    let purchase = await purchaseOf(invoice?.entitlement ?? (pi && "stripe:" + pi));
    if (!purchase) {
      const customer = stripeId(charge.customer) ?? stripeId(object.customer);
      const knownCustomer = customer ? Boolean(await this.resolveOwner(customer)) : false;
      const camelTagged = hasCamelMeta(charge.metadata) || hasCamelMeta(object.metadata);
      // Shared Stripe account: only probe/fulfill invoices when the charge is linked to an invoice or a CamelBots customer/metadata.
      if (!invoiceId && pi && (knownCustomer || camelTagged) && !metaProduct(charge.metadata)) {
        invoiceId = await this.client.invoiceForPaymentIntent(pi).catch(() => undefined);
      }
      if (invoiceId) {
        const embedded = expanded(charge.invoice);
        const snapshot = embedded?.status || embedded?.paid ? embedded : await this.client.getInvoice(invoiceId);
        // If this invoice belongs to another camelAI product on the shared Stripe account, cleanly ignore (200 OK).
        const matchedLine = extractInvoiceProductAndPeriod(snapshot, this.options.prices);
        const subId = extractInvoiceSubscriptionId(snapshot);
        const knownSub = subId
          ? Boolean((await this.db.query("select 1 from credit_subscriptions where subscription=$1 and provider='stripe'", [subId])).rowCount)
          : false;
        if (!matchedLine && !knownSub) return;
        if (snapshot.paid || snapshot.status === "paid") await this.fulfillPaidInvoice(snapshot);
        invoice = await findInvoice();
        purchase = await purchaseOf(invoice?.entitlement);
      }
      // Shared Stripe account: if the charge is neither in our DB nor tagged/owned by a CamelBots customer, ignore cleanly!
      if (!purchase && !camelTagged && !knownCustomer) return;
      if (!purchase) throw new Error("Original Stripe payment has not been recorded");
    }
    const entitlement: string = purchase.entitlement;
    const payment = invoice?.invoice ?? pi!;
    const chargeAmount = charge.amount ?? invoice?.amount_cents ?? purchase.amount_cents;
    if (!(chargeAmount > 0)) throw new Error("Refunded payment has no original amount");
    const cumulative = dispute || charge.refunded ? chargeAmount : Math.min(charge.amount_refunded ?? 0, chargeAmount);
    const total = microOfCredits(invoice?.credits ?? purchase.credits ?? 0);
    const changed = await this.withOwnerLock(purchase.owner, async () => {
      // Complete a partially posted refund before calculating a later snapshot's delta.
      const { rows: pending } = await this.db.query(
        "select * from stripe_refunds where payment=$1 and done_at is null order by cumulative_cents",
        [payment],
      );
      for (const row of pending) await this.postRefund(purchase.owner, purchase.subscription, row);
      const { rows: [prior] } = await this.db.query(
        `select coalesce(sum(cents),0) as cents, coalesce(sum(recovered+owed),0) as micro
         from stripe_refunds where payment=$1 and done_at is not null`,
        [payment],
      );
      if (cumulative <= Number(prior.cents)) return pending.length > 0;
      let target = Math.round((total * cumulative) / chargeAmount);
      if (invoice?.lot_key) {
        // Replacement and natural expiry already returned unused credits. A historical refund can only recover the rest.
        await this.options.credits.get(purchase.owner);
        const { rows: [removed] } = await this.db.query<{ amount: string }>(
          `select coalesce(-sum(amount), 0)::bigint as amount from end_user_ledger
           where tenant=$2 and end_user=$3 and kind='expiry' and reference=$1`,
          [invoice.lot_key, LOCAL_CREDIT_TENANT, purchase.owner],
        );
        target = Math.min(target, Math.max(0, total - Number(removed?.amount ?? 0)));
      }
      const amount = Math.max(0, target - Number(prior.micro));
      const { rows: [refund] } = await this.db.query(
        `insert into stripe_refunds(payment,cumulative_cents,entitlement,cents,recovered,owed,lot_key,full_refund)
         values ($1,$2,$3,$4,$5,0,$6,$7) returning *`,
        [payment, cumulative, entitlement, cumulative - Number(prior.cents), amount, invoice?.lot_key, cumulative === chargeAmount],
      );
      await this.postRefund(purchase.owner, purchase.subscription, refund);
      return true;
    });
    if (dispute && changed) {
      const detail = { entitlement, dispute: object.id, payment };
      console.error(JSON.stringify({ type: "stripe_dispute_clawback", ...detail }));
      await opsEvent(this.db, "stripe_dispute_clawback", purchase.owner, detail, this.options.node);
    }
    if (changed && purchase.subscription && cumulative === chargeAmount) this.onPlan?.(purchase.owner);
  }

  private async postRefund(
    owner: string,
    subscription: string | null,
    row: {
      payment: string;
      cumulative_cents: number;
      entitlement: string;
      recovered: string;
      owed: string;
      lot_key: string | null;
      full_refund: boolean;
    },
  ) {
    const suffix = row.payment + ":" + row.cumulative_cents;
    const reference = "Refunded via Stripe";
    let amount = Number(row.recovered);
    let owed = Number(row.owed);
    for (let attempt = 0; amount > 0; attempt++) {
      const posted = await this.options.credits.refund(owner, {
        amount,
        key: "stripe-refund:" + suffix,
        reference,
        lot: row.lot_key ?? undefined,
      });
      if ("entry" in posted) break;
      const less = Math.min(amount, posted.refundable);
      owed += amount - less;
      amount = less;
      await this.db.query("update stripe_refunds set recovered=$3,owed=$4 where payment=$1 and cumulative_cents=$2", [
        row.payment,
        row.cumulative_cents,
        amount,
        owed,
      ]);
      if (attempt === 2 && amount > 0) throw new Error("Refund balance changed three times");
    }
    if (owed) await this.options.credits.adjust(owner, { amount: -owed, key: "stripe-refund-debt:" + suffix, reference });
    let isCurrentPeriodRefund = !subscription;
    if (row.full_refund && subscription) {
      if (row.lot_key) {
        const { rows: [latest] } = await this.db.query<{ lot_key: string | null }>(
          `select lot_key from credit_plan_months
           where subscription=$1 and granted_at is not null
           order by period_end desc, period_start desc limit 1`,
          [subscription],
        );
        // Full refund of a historical invoice after a newer period has paid must only recover that historical lot
        // and must not expire newer credits or permanently delete the active subscription.
        isCurrentPeriodRefund = !latest || latest.lot_key === row.lot_key;
      } else {
        const { rows: [active] } = await this.db.query<{ lot_key: string | null }>(
          `select lot_key from credit_plan_months
           where subscription=$1 and granted_at is not null and expired_at is null and period_end > now()
           limit 1`,
          [subscription],
        );
        isCurrentPeriodRefund = !active;
      }
    }
    const endEntitlement = row.full_refund && isCurrentPeriodRefund;
    if (endEntitlement && subscription) await this.expireMonths(owner, subscription, undefined, row.lot_key);
    await transaction(this.db, async sql => {
      await sql.query(
        `update credit_purchases set clawback=coalesce(clawback,0)+$2::bigint+$3::bigint,
         clawed_back=coalesce(clawed_back,0)+$2,unrecovered=coalesce(unrecovered,0)+$3,clawed_back_at=now(), deleted=deleted or $4,
         deleted_at=case when $4 then coalesce(deleted_at,now()) else deleted_at end,
         ended_at=case when $4 and subscription is not null then coalesce(ended_at,now()) else ended_at end where entitlement=$1`,
        [row.entitlement, amount, owed, endEntitlement],
      );
      if (row.full_refund && subscription) {
        if (endEntitlement) {
          await sql.query("update credit_subscriptions set status=1,stripe_deleted=true,updated_at=now() where subscription=$1", [subscription]);
        }
        if (row.lot_key) {
          await sql.query("update credit_plan_months set clawed_back=true,expired_at=coalesce(expired_at,now()) where subscription=$1 and lot_key=$2", [
            subscription,
            row.lot_key,
          ]);
        }
      }
      await sql.query("update stripe_refunds set done_at=now() where payment=$1 and cumulative_cents=$2", [row.payment, row.cumulative_cents]);
    });
  }

  /**
   * Shared Stripe account filter (`acct_1Oj6L0GvliMKf4vH`): returns true only if an event may belong to CamelBots.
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
        if (extractInvoiceProductAndPeriod(obj, this.options.prices)) return true;
        if (await this.db.query("select 1 from credit_subscriptions where subscription=$1 and provider='stripe'", [subId]).then(r => r.rowCount)) {
          return true;
        }
        // Lines are present and none matched CamelBots prices (nor our DB): foreign product on the shared Stripe account.
        if (obj.lines?.data?.length) return false;
        const customer = stripeId(obj.customer);
        return (
          hasCamelMeta(obj.parent?.subscription_details?.metadata) ||
          hasCamelMeta(obj.subscription_details?.metadata) ||
          hasCamelMeta(obj.metadata) ||
          Boolean(customer && (await this.resolveOwner(customer)))
        );
      }
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const priceIds = extractSubscriptionPriceIds(obj);
        if (priceIds.some(id => this.options.prices.product.has(id))) return true;
        if (await this.db.query("select 1 from credit_subscriptions where subscription=$1 and provider='stripe'", [obj.id]).then(r => r.rowCount)) {
          return true;
        }
        if (priceIds.length) return false;
        return obj.metadata?.app === "camel-bots";
      }
      case "charge.refunded":
      case "charge.dispute.created": {
        const dispute = event.type === "charge.dispute.created";
        const chargeObj = dispute ? expanded(obj.charge) : obj;
        const chargeId = dispute ? stripeId(obj.charge) : obj.id;
        const pi = stripeId(chargeObj?.payment_intent) ?? stripeId(obj.payment_intent);
        const invoiceId = stripeId(chargeObj?.invoice);
        const customer = stripeId(chargeObj?.customer) ?? stripeId(obj.customer);
        if (
          await this.db
            .query("select 1 from stripe_invoices where invoice=$1 or payment_intent=$2 or charge=$3 limit 1", [
              invoiceId ?? null,
              pi ?? null,
              chargeId ?? null,
            ])
            .then(r => r.rowCount)
        ) {
          return true;
        }
        if (pi && (await this.db.query("select 1 from credit_purchases where entitlement=$1 and provider='stripe'", ["stripe:" + pi]).then(r => r.rowCount))) {
          return true;
        }
        if (customer && (await this.resolveOwner(customer))) return true;
        if (hasCamelMeta(chargeObj?.metadata) || hasCamelMeta(obj.metadata)) return true;
        const embeddedInvoice = expanded(chargeObj?.invoice);
        if (embeddedInvoice && extractInvoiceProductAndPeriod(embeddedInvoice, this.options.prices)) return true;
        // Unexpanded dispute with only a charge ID: let refundCharge fetch the charge to check ownership cleanly.
        if (dispute && chargeId && !chargeObj && !pi && !customer) return true;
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
      case "charge.refunded":
      case "charge.dispute.created":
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
      const { rows: [row] } = await this.db.query(
        `update credit_events set tries=tries+1,error=$2,
         next_at=now()+make_interval(secs=>least(600,5*power(2,least(tries,7)))),
         done_at=case when tries+1>=30 then now() end where key=$1 and done_at is null returning tries`,
        [key, scrub(error)],
      );
      if (row?.tries === 30) {
        await opsEvent(this.db, "stripe_event_abandoned", null, { event: event.id, type: event.type, error: scrub(error) }, this.options.node);
      }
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
        for (const row of rows) await this.attempt(row.data).catch(() => {});
        if (rows.length < 100) return;
        created = Number(rows[99].created);
        id = rows[99].id;
      }
    };
    await retryDue();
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
    await retryDue();
  }
}
