import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { before, describe, it } from "node:test";
import pg from "pg";
import { StripeClient, StripeApiError, parseStripePrices, verifyStripeWebhookSignature, detectStripePaymentMethod,
  extractInvoiceProductAndPeriod, extractInvoiceSubscriptionId, extractSubscriptionPeriod, extractSubscriptionPriceId,
  type StripeObject, type StripeEvent } from "../src/app/stripe-client.ts";
import { STRIPE_WEBHOOK_EVENTS, StripePurchases } from "../src/app/stripe-purchases.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { CreditLedger, historyKind } from "../src/app/credit-ledger.ts";
import { Purchases } from "../src/app/purchases.ts";
import { resolveDbPlanTier } from "../src/app/tier-gates.ts";
import { ownerBuyRow, microOfCredits, parseCreditSkus } from "../src/app/credit-skus.ts";
import { moneyReport } from "../src/ops/money.ts";
import { supportTools } from "../src/ops/support.ts";
import { ApiError } from "../src/api/http.ts";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import type { Db } from "../src/db.ts";
import type { TierRolloutMode } from "../src/shared/tiers.ts";
import { testDatabase } from "./storage-helpers.ts";

const config = "pack500:price_small,pack1000:price_medium,pack2500:price_large,plan:price_plus";
const prices = parseStripePrices(config + ",pro:price_pro")!;
const secret = "test-webhook-secret";
function signature(raw: string | Uint8Array, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac("sha256", secret).update(t + ".").update(raw).digest("hex")}`;
}

describe("Stripe protocol", () => {
  it("requires four unique configured prices and accepts Pro", () => {
    assert.equal(parseStripePrices("   "), null);
    assert.equal(parseStripePrices(undefined), null);
    assert.equal(parseStripePrices(config)?.price.pro, undefined);
    assert.equal(prices.product.get("price_pro"), "pro");
    for (const bad of [config + ",", config + ",pro", config + ",pro:bad", config + ",pro:price_bad!", config + ",pro:price_a:b",
      config + ",pro:price_small", config + ",x:price_new", config + ",plan:price_other", config.split(",").slice(1).join(",")]) {
      assert.throws(() => parseStripePrices(bad), Error);
    }
  });
  it("authenticates the exact bytes across key rotation and bounds both directions of clock skew", async () => {
    const bytes = Uint8Array.of(0, 255, 128, 46);
    const sig = signature(bytes, 1000);
    const verify = (header: string | null, seconds: number, key = secret, body = bytes) =>
      verifyStripeWebhookSignature(body, header, key, { nowMs: seconds * 1000 });
    assert.deepEqual(await verify(sig, 1300), { ok: true, timestamp: 1000 });
    const bad = "0".repeat(64);
    assert.ok((await verify(`v1=${bad},${sig},v1=${bad}`, 700)).ok);
    assert.equal((await verify(sig, 1000, "wrong")).ok, false);
    assert.equal((await verify(sig, 1000, secret, Uint8Array.of(255))).ok, false);
    for (const t of [699, 1301]) assert.equal((await verify(sig, t)).ok, false);
    for (const header of [null, "", "t=1000", sig.replace("1000", "1e3"), sig + ",t=1000", "t=1000,v1=xyz"]) {
      assert.equal((await verify(header, 1000)).ok, false);
    }
  });
  it("encodes both Checkout modes and preserves Stripe errors", async () => {
    for (const mode of ["payment", "subscription"] as const) {
      const product = mode === "payment" ? "pack500" : "plan";
      const client = new StripeClient({ secretKey: "test", fetch: async (input, init) => {
        assert.equal(String(input), "https://api.stripe.com/v1/checkout/sessions");
        assert.equal(new Headers(init?.headers).get("Idempotency-Key"), "once");
        const form = new URLSearchParams(String(init?.body));
        assert.ok(![...form.keys()].some(key => key.includes("payment_method_types")));
        assert.equal(form.get("automatic_tax[enabled]"), "true");
        assert.equal(form.get("customer_update[address]"), "auto");
        assert.equal(form.get("customer_update[name]"), "auto");
        assert.equal(form.get("allow_promotion_codes"), "false");
        assert.equal(form.get("client_reference_id"), "owner");
        assert.equal(form.get("line_items[0][price]"), prices.price[product]);
        for (const [key, value] of Object.entries({ owner: "owner", product, trigger: "credits" })) {
          assert.equal(form.get(`metadata[${key}]`), value);
          assert.equal(form.get(`${mode === "payment" ? "payment_intent_data" : "subscription_data"}[metadata][${key}]`), value);
          assert.equal(form.get(`${mode === "payment" ? "subscription_data" : "payment_intent_data"}[metadata][${key}]`), null);
        }
        return Response.json({ id: "session" });
      } });
      await client.createCheckoutSession({ customer: "cus", priceId: prices.price[product], mode, owner: "owner", product, trigger: "credits",
        successUrl: "https://example.test/done", cancelUrl: "https://example.test/back", idempotencyKey: "once" });
    }
    const portalCalls: URLSearchParams[] = [];
    const portalClient = new StripeClient({ secretKey: "test", fetch: async (_input, init) => {
      portalCalls.push(new URLSearchParams(String(init?.body)));
      return Response.json({ id: "bps_1", url: "https://billing.stripe.com/session" });
    } });
    await portalClient.createBillingPortalSession({ customer: "cus_1", returnUrl: "https://example.test/credits" });
    await portalClient.createBillingPortalSession({ customer: "cus_1", returnUrl: "https://example.test/credits", configuration: "bpc_1UhGCqGvliMKf4vHxK2ukbTU" });
    assert.equal(portalCalls[0]!.get("configuration"), null);
    assert.equal(portalCalls[1]!.get("configuration"), "bpc_1UhGCqGvliMKf4vHxK2ukbTU");
    const client = new StripeClient({ secretKey: "test", fetch: async () => Response.json({
      error: { code: "missing", type: "invalid_request_error", message: "Missing" } }, { status: 404 }) });
    await assert.rejects(client.getCharge("ch_missing"), e => e instanceof StripeApiError && e.status === 404 && e.code === "missing" && e.message === "Missing");
  });
  it("reads classic and Basil subscription IDs, prices, proration periods and payment methods", () => {
    for (const sub of [{ id: "sub", items: { data: [{ plan: { id: "price_pro" } }] }, current_period_start: 10, current_period_end: 20 },
      { id: "sub", items: { data: [{ price: { id: "price_pro" }, current_period_start: 10, current_period_end: 20 }] } }]) {
      assert.equal(extractSubscriptionPriceId(sub), "price_pro");
      assert.deepEqual(extractSubscriptionPeriod(sub), { periodStart: 10, periodEnd: 20 });
    }
    for (const invoice of [{ id: "in", subscription: "sub" }, { id: "in", parent: { subscription_details: { subscription: { id: "sub" } } } },
      { id: "in", lines: { data: [{ parent: { subscription_item_details: { subscription: "sub" } } }] } }]) {
      assert.equal(extractInvoiceSubscriptionId(invoice), "sub");
    }
    const match = extractInvoiceProductAndPeriod({ id: "in", lines: { data: [{ price: { id: prices.price.plan }, amount: -490, proration: true },
      { pricing: { price_details: { price: prices.price.pro } }, amount: 999, period: { start: 2, end: 10 }, proration: true }] } }, prices);
    assert.equal(match?.product, "pro");
    assert.equal(match?.periodStart, 2);
    for (const method of ["card", "apple_pay", "google_pay", "link", "crypto"]) {
      const details = method.endsWith("_pay") ? { type: "card", card: { wallet: { type: method } } } : { type: method };
      assert.equal(detectStripePaymentMethod({ id: "pi", latest_charge: { id: "ch", payment_method_details: details } }), method);
    }
  });
});

function event(type: string, object: StripeObject, id = type + "_" + object.id): StripeEvent {
  return { id, type, data: { object }, livemode: true };
}
const owner = "400000000000000001";
const site = "https://bots.example";
const offers = new Map<string, StripeObject>();
const requests: { method: string; path: string; form: URLSearchParams; key: string | null }[] = [];
let sessions = 0, refunds = 0;
let missed: StripeEvent[] = [];
const client = new StripeClient({ secretKey: "test", fetch: async (input, init) => {
  const url = new URL(String(input));
  const path = url.pathname.replace("/v1/", "");
  const form = init?.body ? new URLSearchParams(String(init.body)) : url.searchParams;
  const method = init?.method ?? "GET";
  requests.push({ method, path, form, key: new Headers(init?.headers).get("Idempotency-Key") });
  if (path.startsWith("subscriptions/") && method === "DELETE") {
    const canceled = { id: path.split("/")[1], status: "canceled", ended_at: Math.floor(Date.now() / 1000) };
    offers.set(path, canceled);
    return Response.json(canceled);
  }
  if (path === "refunds" && method === "POST") return Response.json({ id: "re_" + ++refunds, status: "succeeded" });
  if (path === "checkout/sessions" && method === "POST") {
    const id = "cs_test_fixture_" + ++sessions;
    const session = { id, status: "open", mode: form.get("mode")!, client_reference_id: form.get("client_reference_id")!,
      url: "https://checkout.example/" + id, expires_at: Math.floor(Date.now() / 1000) + 3600 };
    offers.set("checkout/sessions/" + id, session);
    return Response.json(session);
  }
  if (path.startsWith("checkout/sessions/") && path.endsWith("/expire") && method === "POST") {
    const key = path.slice(0, -"/expire".length);
    const session = offers.get(key)!;
    if (session?.status !== "open") return Response.json({ error: { message: "Session no longer open" } }, { status: 400 });
    const expired = { ...session, status: "expired" };
    offers.set(key, expired);
    return Response.json(expired);
  }
  if (path === "events") return Response.json({ data: missed, has_more: false });
  if (path === "customers") return Response.json({ id: "cus_" + form.get("metadata[owner]") });
  if (path === "billing_portal/sessions") return Response.json({ id: "cs_test_12345678", url: "https://checkout.example/session" });
  const object = offers.get(path);
  return object ? Response.json(object) : Response.json({ error: { message: "Missing fixture " + path } }, { status: 404 });
} });
function pack(who: string, id: string, method: string, fee?: number): StripeObject {
  return { id: "cs_test_" + id, metadata: { product: "pack500", owner: who }, client_reference_id: who, customer: "cus_" + who,
    mode: "payment", status: "complete", payment_status: "paid", amount_total: 499,
    payment_intent: { id: "pi_" + id, latest_charge: { id: "ch_" + id, payment_method_details: { type: method }, balance_transaction: { fee } } } };
}
const deny = (status: number, code: string) => (e: unknown) => e instanceof ApiError && e.status === status && e.code === code;

describe("Stripe checkout in Postgres", () => {
  let db: Db, credits: EndUserCredits, stripe: StripePurchases, discord: Purchases;
  const service = (mode: TierRolloutMode, portalConfiguration?: string) =>
    new StripePurchases({ db, client, credits, prices, mode, team: [owner], publicUrl: site, webhookSecret: secret, portalConfiguration });
  const balance = async (who: string) => (await credits.get(who)).balance;
  before(async () => {
    db = (await testDatabase()).pool();
    db.options.max = 1; // Owner locks and nested credit bookkeeping must work on a one-connection pool.
    credits = new EndUserCredits({ db, camelRun: { url: site, apiKey: "fixture" }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1, paid: true });
    stripe = service("on");
    discord = new Purchases({ db, credits, skus: parseCreditSkus("pack500:600000000000000001,pack1000:600000000000000002,pack2500:600000000000000003,plan:600000000000000004")!,
      applicationId: "fixture", node: "test", ownership: {} as never, rest: { post: () => assert.fail("Stripe purchase sent to Discord") } as never });
    await db.query("insert into users(id,name) select id,id from unnest($1::text[]) id", [[owner, "other", "400000000000000022", "guard", "r1", "r2", "r3", "r4"]]);
  });

  it("grants card and delayed crypto packs once, isolates Discord consumption and reports cash and fees", async () => {
    const card = pack(owner, "card0001", "card", 45), crypto = pack(owner, "crypto01", "crypto");
    await stripe.processEvent(event("checkout.session.completed", { ...crypto, payment_status: "unpaid" }));
    assert.equal(await balance(owner), 0);
    const bought = event("checkout.session.completed", card);
    await Promise.all([stripe.processEvent(bought), stripe.processEvent(bought)]);
    await stripe.processEvent(event("checkout.session.async_payment_succeeded", crypto));
    await stripe.processEvent(event("checkout.session.completed", crypto));
    // Confirmed Discord SKUs exercise the actual consume loop.
    discord["confirmed"].add("pack500");
    await discord["consumeDue"]();
    assert.equal(await balance(owner), microOfCredits(1000));
    const { summary } = await moneyReport(db, [], 1);
    assert.deepEqual(summary.by_provider.stripe, { sales: 2, gross_usd: 9.98, refunds: 0, refunds_usd: 0, fee_usd: 0.52, kept_usd: 9.46 });
    assert.equal(summary.by_payment_method.find(m => m.payment_method === "crypto")?.fee_usd, 0.07);
    assert.equal(summary.processing.unconsumed, 0);
    const tools = supportTools(db, { credits, purchases: { reconcilePurchase: () => assert.fail(), customerEntitlements: async () => [] } }, [owner], [owner]);
    const args = { user: owner, reason: "test purchase" };
    const read = await tools.find(t => t.name === "customer_purchases")!.run({ ...args, limit: 10 }, owner) as { purchases: Record<string, unknown>[] };
    assert.ok(read.purchases.some(p => p.provider === "stripe" && p.amount_cents === 499 && p.fee_cents === 45 && p.payment_method === "card"));
    await assert.rejects(async () => tools.find(t => t.name === "purchase_reconcile")!.run({ ...args, entitlement: "stripe:pi_card0001" }, owner), deny(409, "wrong_provider"));
  });

  it("grants a pack even when its payment enrichment is unavailable, and uses the card fee estimate", async () => {
    const before = (await moneyReport(db, [], 1)).summary;
    const who = "unexpanded";
    await stripe.processEvent(event("checkout.session.completed", { ...pack(who, who, "card"), payment_intent: "pi_unexpanded",
      amount_total: 700, payment_method_types: ["card"] }));
    assert.equal(await balance(who), microOfCredits(500));
    const after = (await moneyReport(db, [], 1)).summary;
    assert.equal(Math.round((after.by_provider.stripe.gross_usd - before.by_provider.stripe.gross_usd) * 100), 700);
    const cardFees = (summary: typeof before) => summary.by_payment_method.find(row => row.payment_method === "card")?.fee_usd ?? 0;
    assert.equal(Math.round((cardFees(after) - cardFees(before)) * 100), Math.round(700 * 0.029 + 30));
  });

  it("renews, replaces the Plus lot on upgrade, trims Pro on downgrade and keeps the last paid period", async () => {
    const who = "400000000000000022", sub = "sub_lifecycle", now = Math.floor(Date.now() / 1000);
    let changes = 0;
    stripe.onPlan = user => { if (user === who) changes++; };
    const invoice = (id: string, reason: string, product: "plan" | "pro", start: number, end: number, amount: number): StripeObject => ({
      id, billing_reason: reason, amount_paid: Math.max(0, amount), customer: "cus_lifecycle", parent: { subscription_details: { subscription: sub, metadata: { owner: who } } },
      lines: { data: [{ pricing: { price_details: { price: prices.price[product] } }, amount, period: { start, end } }] },
    });
    const first = invoice("in_first", "subscription_create", "plan", now - 5000, now + 5000, 999);
    const renewal = invoice("in_renewal", "subscription_cycle", "plan", now - 3000, now + 9000, 999);
    const upgrade = invoice("in_upgrade", "subscription_update", "pro", now - 1000, now + 9000, 999);
    await stripe.processEvent(event("invoice.paid", first));
    assert.equal(await balance(who), microOfCredits(1000));
    await stripe.processEvent(event("invoice.paid", renewal));
    await credits.spend(who, { amount: microOfCredits(150), key: "usage-test", reference: "Spend" });
    await stripe.processEvent(event("invoice.paid", upgrade));
    await stripe.processEvent(event("invoice.paid", upgrade));
    await stripe.processEvent(event("invoice.paid", { ...upgrade, id: "in_same_product" }));
    assert.equal(await balance(who), microOfCredits(2200));
    const periods = (await db.query("select * from credit_plan_months where owner=$1 order by period_start", [who])).rows;
    assert.equal(periods.length, 3);
    assert.deepEqual(periods.map(m => Number(m.expired)), [microOfCredits(1000), microOfCredits(850), 0]);
    assert.deepEqual(periods.map(m => m.credits), [1000, 1000, 2200]);
    assert.equal((await discord.wallet(who)).plan?.left, 2200);
    const view = await new CreditLedger({ db, credits }).view(who);
    assert.ok(view.lots?.some(lot => lot.plan && lot.credits === 2200));
    assert.ok(view.history.rows.some(row => row.kind === "expiry"));
    assert.ok(view.history.rows.some(row => row.kind === "plan"));
    const support = supportTools(db, { credits }, [owner], []);
    const read = await support.find(tool => tool.name === "customer_purchases")!.run({ user: who, reason: "billing test", limit: 3 }, owner);
    assert.ok((read.periods as { provider: string; lot_key: string }[]).every(m => m.provider === "stripe" && m.lot_key.startsWith("stripe-plan:")));
    await assert.rejects(stripe.createCheckout(who, { product: "plan" }), deny(409, "already_subscribed"));
    const downgrade = invoice("in_credit", "subscription_update", "plan", now - 500, now + 9000, -100);
    await stripe.processEvent(event("invoice.paid", downgrade));
    // The credit note returns unused Pro credits and the paid Plus period survives a later failure or cancellation.
    assert.equal(await balance(who), microOfCredits(1000));
    const update = { id: sub, metadata: { owner: who }, cancel_at_period_end: true, status: "active",
      items: { data: [{ price: { id: prices.price.plan }, current_period_end: now + 9000 }] } };
    await stripe.processEvent(event("customer.subscription.updated", update));
    assert.equal((await discord.wallet(who)).plan?.endsAt, new Date((now + 9000) * 1000).toISOString());
    const failed = { ...downgrade, id: "in_failed", next_payment_attempt: now + 5 };
    await stripe.processEvent(event("invoice.payment_failed", failed));
    assert.equal((await stripe.activeSubscription(who))?.provider, "stripe");
    await stripe.processEvent(event("customer.subscription.deleted", update));
    await stripe.processEvent(event("invoice.payment_failed", { ...failed, next_payment_attempt: null }, "evt_lifecycle_final"));
    assert.equal(await balance(who), microOfCredits(1000));
    assert.equal((await discord.wallet(who)).plan?.endsAt, new Date((now + 9000) * 1000).toISOString());
    assert.equal((await stripe.activeSubscription(who))?.product, "plan");
    assert.ok(changes >= 8);
    const cfg = await service("off").billingConfig(who);
    assert.ok(cfg.hasPortal, "subscription customer remains available after cancellation");
  });

  it("takes only the cumulative refund delta, records spent credit as debt, and replays disputes once", async () => {
    for (const who of ["r1", "r2", "r3", "r4"]) await stripe.processEvent(event("checkout.session.completed", pack(who, who, "card")));
    const refund = (who: string, cents: number) => event("charge.refunded", { id: "ch_" + who, payment_intent: "pi_" + who,
      amount: 499, amount_refunded: cents }, "evt_" + who + cents);
    await stripe.processEvent(refund("r1", 499));
    assert.equal(await balance("r1"), 0);
    for (const cents of [125, 125, 300, 125]) await stripe.processEvent(refund("r2", cents));
    assert.equal(await balance("r2"), microOfCredits(500) - Math.round(microOfCredits(500) * 300 / 499));
    await stripe.processEvent(refund("r2", 499));
    assert.equal(await balance("r2"), 0);
    await credits.spend("r3", { amount: microOfCredits(250), key: "r3-spend", reference: "Spend" });
    await stripe.processEvent(refund("r3", 499));
    await stripe.processEvent(refund("r3", 499));
    assert.equal(await balance("r3"), -microOfCredits(250));
    const debt = (await credits.ledger("r3", { limit: 10 })).entries.find(row => row.key.startsWith("stripe-refund-debt:"))!;
    assert.equal(historyKind(debt), "refund");
    const dispute = event("charge.dispute.created", { id: "dp_four", charge: { id: "ch_r4", amount: 499, payment_intent: "pi_r4" } });
    await stripe.processEvent(dispute);
    await stripe.processEvent(dispute);
    assert.equal(await balance("r4"), 0);
    assert.equal((await db.query("select deleted from credit_purchases where entitlement='stripe:pi_r4'")).rows[0].deleted, true);
    assert.ok((await db.query("select 1 from ops_events where kind='stripe_dispute_clawback'")).rowCount);
    const summary = (await moneyReport(db, [], 1)).summary;
    assert.equal(summary.by_provider.stripe.refunds_usd, 19.96);
    assert.ok(summary.by_payment_method.find(m => m.payment_method === "card")!.fee_usd > 0.45);
  });

  it("rolls back a monthly credit grant and entitlement together when invoice bookkeeping fails", async () => {
    const who = "invoice-rollback", sub = "sub_rollback", now = Math.floor(Date.now() / 1000);
    const paid = event("invoice.paid", { id: "in_rollback", subscription: sub, billing_reason: "subscription_create",
      metadata: { owner: who }, amount_paid: 999, lines: { data: [{ price: { id: prices.price.plan }, amount: 999,
        period: { start: now - 100, end: now + 2000 } }] } });
    await db.query("alter table stripe_invoices add constraint simulate_failure check (invoice <> 'in_rollback')");
    try {
      await assert.rejects(stripe.processEvent(paid), /simulate_failure/);
      assert.equal(await balance(who), 0);
      assert.equal(await stripe.activeSubscription(who), null);
    } finally { await db.query("alter table stripe_invoices drop constraint simulate_failure"); }
    await stripe.processEvent(paid);
    assert.equal(await balance(who), microOfCredits(1000));
  });

  it("resumes a refund after a transient debt-post failure without taking the recovered amount twice", async t => {
    const who = "refund-retry";
    await stripe.processEvent(event("checkout.session.completed", pack(who, who, "card")));
    await credits.spend(who, { amount: microOfCredits(350), key: "spend-before-retry", reference: "Spend" });
    const adjust = t.mock.method(credits, "adjust");
    adjust.mock.mockImplementationOnce(async () => { throw new Error("Temporary ledger failure"); });
    const refund = event("charge.refunded", { id: "ch_retry", payment_intent: "pi_" + who, amount: 499, amount_refunded: 499 });
    await assert.rejects(stripe.processEvent(refund), /Temporary ledger failure/);
    assert.equal(await balance(who), 0);
    await stripe.processEvent(refund);
    await stripe.processEvent(refund);
    assert.equal(await balance(who), -microOfCredits(350));
    const { rows: [record] } = await db.query("select clawed_back,unrecovered from credit_purchases where owner=$1", [who]);
    assert.equal(Number(record.clawed_back), microOfCredits(150));
    assert.equal(Number(record.unrecovered), microOfCredits(350));
  });

  it("confirms a paid subscription invoice before its webhook and refunds its original lot", async () => {
    const who = "invoice-return", sub = "sub_return", now = Math.floor(Date.now() / 1000);
    const invoice: StripeObject = { id: "in_return", status: "paid", subscription: sub, customer: "cus_return", billing_reason: "subscription_create",
      amount_paid: 1999, metadata: { owner: who }, payment_intent: "pi_invoice", lines: { data: [{ price: { id: prices.price.pro! }, amount: 1999,
        period: { start: now - 200, end: now + 10000 } }] } };
    offers.set("invoices/in_return", invoice);
    offers.set("checkout/sessions/cs_test_subreturn", { id: "cs_test_subreturn", status: "complete", mode: "subscription", payment_status: "paid",
      client_reference_id: who, metadata: { owner: who, product: "pro" }, invoice: invoice.id, subscription: { id: sub, status: "active" } });
    const confirmation = await stripe.confirmCheckout(who, "cs_test_subreturn");
    assert.equal(confirmation.balance, 2200);
    await stripe.processEvent(event("invoice.paid", invoice));
    assert.equal(await balance(who), microOfCredits(2200));
    await stripe.processEvent(event("charge.refunded", { id: "ch_invoice", invoice: invoice.id, amount: 1999, amount_refunded: 1000 }));
    assert.equal(await balance(who), microOfCredits(2200) - Math.round(microOfCredits(2200) * 1000 / 1999));
    // An unexpanded dispute reads its charge: the charge's full amount, not the dispute's (what is left after the refund).
    offers.set("charges/ch_invoice", { id: "ch_invoice", invoice: invoice.id, payment_intent: "pi_invoice", amount: 1999, amount_refunded: 1000 });
    await stripe.processEvent(event("charge.dispute.created", { id: "dp_invoice", charge: "ch_invoice", payment_intent: "pi_invoice", amount: 999 }));
    assert.equal(await balance(who), 0);
    assert.equal(await stripe.activeSubscription(who), null);
    assert.ok((await db.query("select clawed_back from credit_plan_months where subscription=$1", [sub])).rows[0].clawed_back);
    const { rows: [record] } = await db.query("select ended_at,deleted from credit_purchases where entitlement=$1", ["stripe:" + sub]);
    assert.ok(record.deleted && record.ended_at);
    // A current-period dispute also stops future invoices at Stripe.
    assert.equal(requests.filter(r => r.method === "DELETE" && r.path === "subscriptions/" + sub).length, 1);
  });

  it("preserves a deletion received before the first invoice during reconciliation", async () => {
    const sub = "sub_deleted_first", who = "deleted-first", now = Math.floor(Date.now() / 1000);
    await stripe.processEvent({ ...event("customer.subscription.deleted", { id: sub, status: "canceled", metadata: { owner: who },
      items: { data: [{ price: { id: prices.price.plan }, current_period_end: now + 10000 }] } }), created: now });
    await stripe.processEvent({ ...event("invoice.paid", { id: "in_deleted_first", billing_reason: "subscription_create", subscription: sub,
      metadata: { owner: who }, amount_paid: 999, lines: { data: [{ price: { id: prices.price.plan }, amount: 999, period: { start: now - 200, end: now + 10000 } }] } }), created: now - 10 });
    // Stripe ended the subscription after payment, so that period still belongs to the customer.
    assert.equal((await stripe.activeSubscription(who))?.product, "plan");
    assert.equal(await balance(who), microOfCredits(1000));
  });

  it("polls for missed events, retries due work, and honors backoff", async () => {
    const due = event("checkout.session.completed", pack("other", "due", "card"), "evt_due");
    const later = event("checkout.session.completed", pack("other", "later", "card"), "evt_later");
    for (const [e, wait] of [[due, 0], [later, 60]] as const) await db.query(`insert into credit_events(key,type,data,tries,next_at)
      values($1,$2,$3,1,now()+make_interval(secs=>$4))`, ["stripe:" + e.id, e.type, JSON.stringify(e), wait]);
    missed = [later, event("checkout.session.completed", pack("other", "missed", "card"), "evt_missed")];
    await stripe.reconcileRecent({ nowMs: 100000, lookbackMs: 60000 });
    await stripe.reconcileRecent();
    const polled = requests.find(r => r.path === "events")!.form;
    assert.equal(polled.get("created[gte]"), "40");
    assert.equal(polled.get("limit"), "50");
    assert.equal(polled.get("types[7]"), STRIPE_WEBHOOK_EVENTS[7]);
    assert.equal(await balance("other"), microOfCredits(1000));
    assert.equal((await db.query("select done_at from credit_events where key='stripe:evt_later'")).rows[0].done_at, null);
  });

  it("abandons a persistently failing Stripe event after its thirtieth attempt", async () => {
    const broken = event("checkout.session.completed", { ...pack(owner, "broken", "card"), payment_intent: null });
    await db.query("insert into credit_events(key,type,data,tries) values($1,$2,$3,29)", ["stripe:" + broken.id, broken.type, JSON.stringify(broken)]);
    await stripe.reconcileRecent();
    const row = (await db.query("select tries,done_at,error from credit_events where key=$1", ["stripe:" + broken.id])).rows[0];
    assert.equal(row.tries, 30);
    assert.ok(row.done_at && row.error);
    assert.ok((await db.query("select 1 from ops_events where kind='stripe_event_abandoned'")).rowCount);
  });

  it("authenticates billing routes, enforces rollout and checkout guards, confirms instantly, and always allows portal access", async () => {
    let user: string | null = null;
    const api = (mode: TierRolloutMode) => createApi({ stripePurchases: service(mode), auth: { session: async () => user ? { user: { id: user, name: user } } : null },
      bots: {}, ideas: {}, directory: {}, publicUrl: site, discord: { clientId: "1", clientSecret: "test" } } as unknown as ApiConfig);
    const request = async (handle: ReturnType<typeof api>, path: string, input?: object) => (await handle(new Request(site + "/api/billing/" + path, {
      method: input ? "POST" : "GET", ...(input && { body: JSON.stringify(input), headers: { "x-requested-with": "fetch", "content-type": "application/json" } }),
    })))!;
    const team = api("team"), on = api("on"), off = api("off");
    assert.equal((await request(team, "config")).status, 401);
    user = "guard";
    assert.equal((await (await request(team, "config")).json()).enabled, false);
    assert.equal((await request(off, "checkout", { product: "pack500" })).status, 404);
    user = "pw_fixture";
    assert.equal((await (await request(team, "config")).json()).enabled, true);
    user = owner;
    assert.deepEqual((await (await request(team, "config")).json()).products, stripe.availableProducts());
    user = "guard";
    await db.query("insert into credit_purchases(entitlement,owner,sku,product,type,subscription) values ('discord-plan','guard','sku','plan',8,'discord-sub')");
    assert.equal((await (await request(on, "config")).json()).subscriptionProvider, "discord");
    for (const product of ["plan", "pro"]) {
      const response = await request(on, "checkout", { product });
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error.code, "already_subscribed");
    }
    for (const path of ["//elsewhere.test", "/\\evil.test", "/\t/elsewhere.test", "https://elsewhere.test"]) {
      assert.equal((await request(on, "checkout", { product: "pack500", returnPath: path })).status, 400);
    }
    const started = await request(on, "checkout", { product: "pack500", returnPath: "/credits?a=b#paid" });
    assert.equal(started.status, 200);
    const sessionId = (await started.json()).sessionId;
    const form = requests.find(r => r.path === "checkout/sessions")!.form;
    assert.equal(form.get("success_url"), site + "/credits?a=b&checkout=ok&session_id={CHECKOUT_SESSION_ID}#paid");
    assert.equal(form.get("cancel_url"), site + "/credits?a=b&checkout=canceled#paid");
    const session = { ...pack(user, "api", "link"), id: sessionId };
    offers.set("checkout/sessions/" + sessionId, session);
    const confirmed = await request(on, "checkout/" + sessionId);
    assert.deepEqual(await confirmed.json(), { status: "paid", product: "pack500", credits: 500, paymentMethod: "link", balance: 500 });
    await stripe.processEvent(event("checkout.session.completed", session));
    assert.equal(await balance(user), microOfCredits(500));
    for (const [sessionStatus, status] of [["complete", "pending"], ["open", "open"], ["expired", "expired"]]) {
      offers.set("checkout/sessions/" + sessionId, { ...session, status: sessionStatus, payment_status: "unpaid" });
      const details = await (await request(on, "checkout/" + sessionId)).json();
      assert.equal(details.status, status);
      assert.equal(details.credits, null);
    }
    user = "other";
    assert.equal((await request(on, "checkout/" + sessionId)).status, 404);
    assert.equal((await request(on, "checkout/nope")).status, 400);
    user = "guard";
    assert.equal((await request(off, "portal", { returnPath: "//other.test" })).status, 400);
    assert.equal((await request(off, "portal", {})).status, 200);
    for (let i = 0; i < 8; i++) assert.equal((await request(off, "portal", {})).status, 200);
    assert.equal((await request(api("off"), "portal", {})).status, 429);
    for (let i = 0; i < 2; i++) assert.equal((await request(on, "checkout", { product: "pack500" })).status, 200);
    assert.equal((await request(api("on"), "checkout", { product: "pack500" })).status, 429);
  });

  it("handles missing secrets, wrong methods, malformed signed events, and oversized webhook bodies", async () => {
    const webhook = (raw: string) => new Request(site + "/webhooks/stripe", { method: "POST", body: raw, headers: { "Stripe-Signature": signature(raw) } });
    assert.equal((await stripe.receiveWebhook(new Request(site))).status, 405);
    const disabled = new StripePurchases({ db, client, credits, prices, publicUrl: site });
    assert.equal((await disabled.receiveWebhook(webhook("{}"))).status, 404);
    for (const raw of ["{", "null", '{"id":3,"type":"invoice.paid"}']) assert.equal((await stripe.receiveWebhook(webhook(raw))).status, 400);
    assert.equal((await stripe.receiveWebhook(webhook(".".repeat(1024 * 1024 + 1)))).status, 413);
    const result = await stripe.receiveWebhook(new Request(site, { method: "POST", body: "invalid JSON" }));
    assert.deepEqual(await result.json(), { ok: false, error: "invalid_signature" });
  });

  it("verifies the Worker webhook, durably records duplicates and enqueues transient failures on the slow queue", async () => {
    const { handleWorkerRequest } = await import("../cloudflare-worker/src/worker-node.ts");
    const sent: unknown[] = [], pending: Promise<unknown>[] = [];
    const call = async (raw: string, header: string) => {
      const response = await handleWorkerRequest(new Request(site + "/webhooks/stripe", {
        method: "POST", headers: { "Stripe-Signature": header }, body: raw,
      }), { STRIPE_SECRET_KEY: "test", STRIPE_WEBHOOK_SECRET: secret, STRIPE_PRICES: config, STRIPE_CHECKOUT: "off",
        SLOW_QUEUE: { send: async (message, opts) => { sent.push([message, opts]); }, sendBatch: async () => assert.fail() } },
      { waitUntil: p => pending.push(p) }, { db, fetch: async () => Response.json({}, { status: 503 }) });
      await Promise.all(pending);
      return response;
    };
    const raw = JSON.stringify(event("checkout.session.completed", pack("other", "worker", "card"), "evt_worker"));
    assert.equal((await call(raw, "bad")).status, 400);
    assert.equal((await call(raw, signature(raw))).status, 200);
    assert.deepEqual(await (await call(raw, signature(raw))).json(), { ok: true, duplicate: true });
    const failure = JSON.stringify(event("charge.dispute.created", { id: "dp_transient", charge: "ch_fetch" }, "evt_transient"));
    assert.equal((await call(failure, signature(failure))).status, 500);
    assert.deepEqual(sent, [[{ kind: "purchases_reconcile" }, { delaySeconds: 10 }]]);
    assert.equal((await db.query("select tries from credit_events where key='stripe:evt_transient'")).rows[0].tries, 1);
  });

  it("passes STRIPE_PORTAL_CONFIGURATION through createPortal and preserves pack credits when replacing plan lots", async () => {
    const portalStripe = service("on", "bpc_1UhGCqGvliMKf4vHxK2ukbTU");
    const who = "400000000000000022";
    const beforeCount = requests.length;
    await portalStripe.createPortal(who, "/credits");
    const portalReq = requests.slice(beforeCount).find(r => r.path === "billing_portal/sessions")!;
    assert.equal(portalReq.form.get("configuration"), "bpc_1UhGCqGvliMKf4vHxK2ukbTU");

    // Verify replacing an expiring plan lot on upgrade never touches non-expiring pack credits.
    const packUser = "pack-plus-pro";
    const now = Math.floor(Date.now() / 1000);
    await stripe.processEvent(event("checkout.session.completed", pack(packUser, "keep500", "card")));
    await stripe.processEvent(event("invoice.paid", {
      id: "in_pack_plus", billing_reason: "subscription_create", subscription: "sub_pack_plus", amount_paid: 999,
      parent: { subscription_details: { subscription: "sub_pack_plus", metadata: { owner: packUser } } },
      lines: { data: [{ pricing: { price_details: { price: prices.price.plan } }, amount: 999, period: { start: now - 1000, end: now + 9000 } }] },
    }));
    assert.equal(await balance(packUser), microOfCredits(1500));
    await stripe.processEvent(event("invoice.paid", {
      id: "in_pack_pro", billing_reason: "subscription_update", subscription: "sub_pack_plus", amount_paid: 1000,
      parent: { subscription_details: { subscription: "sub_pack_plus", metadata: { owner: packUser } } },
      lines: { data: [{ pricing: { price_details: { price: prices.price.pro! } }, amount: 1000, period: { start: now - 500, end: now + 9000 } }] },
    }));
    assert.equal(await balance(packUser), microOfCredits(2700), "500 pack credits preserved + 2200 Pro credits granted");
  });

  it("cleanly ignores non-CamelBots events on the shared camelAI Stripe account with 200 OK and zero errors", async () => {
    const now = Math.floor(Date.now() / 1000);
    const foreignEvents: StripeEvent[] = [
      event("checkout.session.completed", {
        id: "cs_camelai_1", mode: "payment", payment_status: "paid", client_reference_id: "camelai_foreign_user_1",
        customer: "cus_camelai_1", payment_intent: "pi_camelai_1", amount_total: 2900, metadata: { product: "camelai_enterprise" },
      }, "evt_foreign_pack"),
      event("checkout.session.completed", {
        id: "cs_camelai_2", mode: "subscription", payment_status: "paid", client_reference_id: "camelai_foreign_user_2",
        customer: "cus_camelai_2", metadata: { workspace: "ws_123" },
      }, "evt_foreign_sub_checkout"),
      event("invoice.paid", {
        id: "in_camelai_1", billing_reason: "subscription_cycle", subscription: "sub_camelai_1", customer: "cus_camelai_2",
        amount_paid: 4900, lines: { data: [{ pricing: { price_details: { price: "price_camelai_team" } }, amount: 4900, period: { start: now - 100, end: now + 9000 } }] },
      }, "evt_foreign_invoice_paid"),
      event("invoice.payment_failed", {
        id: "in_camelai_2", subscription: "sub_camelai_1", customer: "cus_camelai_2", next_payment_attempt: null,
        lines: { data: [{ pricing: { price_details: { price: "price_camelai_team" } }, amount: 4900, period: { start: now - 100, end: now + 9000 } }] },
      }, "evt_foreign_invoice_failed"),
      // Even if another camelAI product sets metadata.product="pro", its price ID is NOT in CamelBots STRIPE_PRICES!
      event("customer.subscription.updated", {
        id: "sub_camelai_1", customer: "cus_camelai_2", status: "active", metadata: { product: "pro", org: "camelai" },
        items: { data: [{ price: { id: "price_camelai_pro" }, current_period_end: now + 9000 }] },
      }, "evt_foreign_sub_updated"),
      event("customer.subscription.deleted", {
        id: "sub_camelai_1", customer: "cus_camelai_2", status: "canceled",
        items: { data: [{ price: { id: "price_camelai_pro" }, current_period_end: now + 9000 }] },
      }, "evt_foreign_sub_deleted"),
      event("charge.refunded", {
        id: "ch_camelai_1", payment_intent: "pi_camelai_1", customer: "cus_camelai_1", amount: 2900, amount_refunded: 2900, refunded: true,
      }, "evt_foreign_refund"),
      event("charge.dispute.created", {
        id: "dp_camelai_1", charge: { id: "ch_camelai_1", payment_intent: "pi_camelai_1", customer: "cus_camelai_1", amount: 2900 },
      }, "evt_foreign_dispute_expanded"),
      // Dispute closures use the same shared-account ownership checks as openings.
      event("charge.dispute.closed", {
        id: "dp_camelai_1", status: "won", charge: { id: "ch_camelai_1", payment_intent: "pi_camelai_1", customer: "cus_camelai_1", amount: 2900 },
      }, "evt_foreign_dispute_closed"),
      event("charge.dispute.created", {
        id: "dp_camelai_2", charge: "ch_camelai_unexpanded",
      }, "evt_foreign_dispute_unexpanded"),
    ];
    offers.set("charges/ch_camelai_unexpanded", { id: "ch_camelai_unexpanded", payment_intent: "pi_camelai_unexpanded", customer: "cus_camelai_other", amount: 5000 });

    let retries = 0;
    for (const foreign of foreignEvents) {
      const raw = JSON.stringify(foreign);
      const res = await stripe.receiveWebhook(
        new Request(site + "/webhooks/stripe", { method: "POST", body: raw, headers: { "Stripe-Signature": signature(raw) } }),
        { onRetryNeeded: async () => { retries++; } },
      );
      assert.equal(res.status, 200, `foreign event ${foreign.id} must return 200`);
    }
    assert.equal(retries, 0, "foreign events must never trigger retries");
    assert.equal(await balance("camelai_foreign_user_1"), 0);
    assert.equal(await balance("camelai_foreign_user_2"), 0);
    const foreignKeys = foreignEvents.filter(e => e.id !== "evt_foreign_dispute_unexpanded").map(e => "stripe:" + e.id);
    const { rows: storedForeign } = await db.query("select key from credit_events where key = any($1::text[])", [foreignKeys]);
    assert.equal(storedForeign.length, 0, "filtered foreign events must not clutter credit_events");
    const { rows: unexpandedRow } = await db.query("select done_at, error from credit_events where key = 'stripe:evt_foreign_dispute_unexpanded'");
    assert.ok(unexpandedRow[0]?.done_at && unexpandedRow[0]?.error === null, "unexpanded foreign dispute resolved cleanly with no error");

    // reconcileRecent also filters out foreign events while still fulfilling genuine CamelBots events in the same page.
    missed = [
      ...foreignEvents.slice(0, 6),
      event("checkout.session.completed", pack("shared-reconcile", "shared_ok", "card"), "evt_shared_ok"),
    ];
    await stripe.reconcileRecent();
    assert.equal(await balance("shared-reconcile"), microOfCredits(500));
    const { rows: afterReconcileForeign } = await db.query("select key from credit_events where key = any($1::text[])", [foreignKeys]);
    assert.equal(afterReconcileForeign.length, 0, "reconcileRecent must skip foreign account events");
  });

  it("keeps invoice B’s lot and paid coverage when a full refund of invoice A stops renewal", async () => {
    const who = "hist-refund-user", sub = "sub_hist_refund", now = Math.floor(Date.now() / 1000);
    await db.query("insert into users(id,name) values ($1,$1) on conflict do nothing", [who]);
    const invA: StripeObject = {
      id: "in_hist_A", billing_reason: "subscription_create", subscription: sub, customer: "cus_hist",
      amount_paid: 999, payment_intent: "pi_hist_A",
      parent: { subscription_details: { subscription: sub, metadata: { owner: who } } },
      lines: { data: [{ pricing: { price_details: { price: prices.price.plan } }, amount: 999, period: { start: now - 40_000, end: now + 5_000 } }] },
    };
    const invB: StripeObject = {
      id: "in_hist_B", billing_reason: "subscription_cycle", subscription: sub, customer: "cus_hist",
      amount_paid: 999, payment_intent: "pi_hist_B",
      parent: { subscription_details: { subscription: sub, metadata: { owner: who } } },
      lines: { data: [{ pricing: { price_details: { price: prices.price.plan } }, amount: 999, period: { start: now + 5_000, end: now + 45_000 } }] },
    };
    await stripe.processEvent(event("invoice.paid", invA));
    await credits.spend(who, { amount: microOfCredits(200), key: "hist-spend-a", reference: "Spend month 1" });
    await stripe.processEvent(event("invoice.paid", invB));
    // Month 1 unused 800 expired when Month 2 granted 1000.
    assert.equal(await balance(who), microOfCredits(1000));

    // Full refund of historical invoice A: should only claw back the 200 spent from A (as debt), NOT expire B's 1000 or delete the subscription.
    await stripe.processEvent(event("charge.refunded", {
      id: "ch_hist_A", invoice: invA.id, payment_intent: "pi_hist_A", amount: 999, amount_refunded: 999, refunded: true,
    }));
    // Remaining balance = B's 1000 - A's 200 debt = 800 (B's lot was NOT expired!).
    assert.equal(await balance(who), microOfCredits(800));
    assert.equal((await stripe.activeSubscription(who))?.entitlement, "stripe:" + sub);
    const { rows: [subRow] } = await db.query("select status, stripe_deleted from credit_subscriptions where subscription=$1", [sub]);
    // Refunding the older invoice stops renewal while leaving the later paid period live.
    assert.equal(subRow.status, 2);
    assert.equal(subRow.stripe_deleted, true);
    const { rows: [purchaseRow] } = await db.query("select deleted, ended_at from credit_purchases where entitlement=$1", ["stripe:" + sub]);
    assert.equal(purchaseRow.deleted, false);
    assert.equal(purchaseRow.ended_at, null);
  });

  it("does not expire newer invoice B or grant stale invoice A when retrying an incomplete grant for invoice A", async t => {
    const who = "incomplete-retry-user", sub = "sub_incomplete_retry", now = Math.floor(Date.now() / 1000);
    await db.query("insert into users(id,name) values ($1,$1) on conflict do nothing", [who]);
    const invA: StripeObject = {
      id: "in_inc_A", billing_reason: "subscription_create", subscription: sub, customer: "cus_inc",
      amount_paid: 999,
      parent: { subscription_details: { subscription: sub, metadata: { owner: who } } },
      lines: { data: [{ pricing: { price_details: { price: prices.price.plan } }, amount: 999, period: { start: now - 10_000, end: now + 5_000 } }] },
    };
    const invB: StripeObject = {
      id: "in_inc_B", billing_reason: "subscription_cycle", subscription: sub, customer: "cus_inc",
      amount_paid: 1999,
      parent: { subscription_details: { subscription: sub, metadata: { owner: who } } },
      lines: { data: [{ pricing: { price_details: { price: prices.price.pro! } }, amount: 1999, period: { start: now + 5_000, end: now + 45_000 } }] },
    };
    // Simulate invoice A recording stripe_invoices + credit_plan_months (granted_at = null) and failing during credits.grant.
    const grantMock = t.mock.method(credits, "grant");
    grantMock.mock.mockImplementationOnce(async () => { throw new Error("transient grant failure"); });
    await assert.rejects(stripe.processEvent(event("invoice.paid", invA)), /transient grant failure/);
    assert.equal(await balance(who), 0);

    // Later invoice B succeeds and grants 2200 Pro credits.
    await stripe.processEvent(event("invoice.paid", invB));
    assert.equal(await balance(who), microOfCredits(2200));

    // Retrying older incomplete invoice A must NOT expire B's 2200 credits or grant A's 1000 credits.
    await stripe.processEvent(event("invoice.paid", invA));
    assert.equal(await balance(who), microOfCredits(2200));
    const { rows: [monthA] } = await db.query("select granted_at from credit_plan_months where lot_key like $1 order by period_start asc limit 1", [`stripe-plan:${sub}:%`]);
    assert.equal(monthA.granted_at, null);
  });

  describe("Stripe plan webhook sequences", () => {
    async function account(name: string) {
      const who = "sequence-" + name, sub = "sub_" + name, now = Math.floor(Date.now() / 1000);
      const start = now - 2000, end = now + 8000;
      await db.query("insert into users(id,name) values ($1,$1)", [who]);
      const invoice = (id: string, product: "plan" | "pro" = "plan", reason = "subscription_create", amount = product === "plan" ? 999 : 1999,
        from = start, until = end): StripeObject => ({
        id: "in_" + name + "_" + id, subscription: sub, metadata: { owner: who }, customer: "cus_" + name, status: "paid",
        payment_intent: "pi_" + name + "_" + id, amount_paid: Math.max(0, amount), billing_reason: reason,
        lines: { data: [{ price: prices.price[product], amount, period: { start: from, end: until } }] },
      });
      const send = (type: string, object: StripeObject, created = now) => stripe.processEvent({ ...event(type, object), created });
      const refund = (inv: StripeObject, cents: number) => send("charge.refunded", {
        id: "ch_" + inv.id, invoice: inv.id, payment_intent: inv.payment_intent, amount: inv.amount_paid, amount_refunded: cents,
      });
      const disputed = (inv: StripeObject, status: string) => send(status === "open" ? "charge.dispute.created" : "charge.dispute.closed", {
        id: "dp_" + inv.id, status, charge: { id: "ch_" + inv.id, invoice: inv.id, amount: inv.amount_paid, payment_intent: inv.payment_intent },
      });
      const ops = async (kind: string) => (await db.query("select detail from ops_events where kind=$1 and subject=$2 order by id", [kind, who])).rows.map(r => r.detail);
      const cancels = () => requests.filter(r => r.method === "DELETE" && r.path === "subscriptions/" + sub);
      const refundsFor = (inv: StripeObject) => requests.filter(r => r.method === "POST" && r.path === "refunds" && r.form.get("metadata[invoice]") === inv.id);
      const state = async () => (await db.query(`select s.*,p.ends_at,p.ended_at,p.deleted,p.sku from credit_subscriptions s
        left join credit_purchases p on p.entitlement='stripe:'||s.subscription where s.subscription=$1`, [sub])).rows[0];
      const check = async (tier: "plus" | "pro" | "free", amount: number) => {
        assert.equal(await resolveDbPlanTier(db, who), tier);
        assert.equal((await stripe.activeSubscription(who))?.product ?? null, tier === "free" ? null : tier === "plus" ? "plan" : "pro");
        assert.equal(await balance(who), microOfCredits(amount));
      };
      return { who, sub, now, start, end, invoice, send, refund, disputed, ops, cancels, refundsFor, state, check };
    }

    it("revokes a fully refunded month and refunds a later payment once", async () => {
      const a = await account("full"), first = a.invoice("first");
      await a.send("invoice.paid", first);
      await a.refund(first, 999);
      await a.refund(first, 999);
      await a.check("free", 0);
      assert.equal((await a.state()).deleted, true);
      assert.deepEqual(await a.ops("stripe_plan_canceled"), [{ reason: "refund", subscription: a.sub, payment: first.id, current: true }]);
      assert.equal(a.cancels().length, 1);
      assert.equal(a.cancels()[0].key, "camel-cancel:" + a.sub);
      assert.equal(a.cancels()[0].form.get("invoice_now"), "false");
      assert.equal(a.cancels()[0].form.get("prorate"), "false");

      const later = a.invoice("later", "plan", "subscription_cycle", 999, a.end, a.end + 5000);
      for (let i = 0; i < 2; i++) await a.send("invoice.paid", later, a.now + 100);
      assert.equal(a.refundsFor(later).length, 1);
      assert.equal(a.refundsFor(later)[0].form.get("payment_intent"), later.payment_intent);
      assert.equal(a.refundsFor(later)[0].key, "camel-refund:" + later.id);
      await a.refund(later, 999);
      assert.equal(a.cancels().length, 1);
      assert.equal((await a.ops("stripe_plan_canceled")).length, 1);
      assert.deepEqual(await a.ops("stripe_paid_inactive_refunded"), [{ subscription: a.sub, invoice: later.id, reason: "inactive", amount_cents: 999 }]);
      await a.check("free", 0);
    });

    it("takes back only the proportional credits for a partial refund", async () => {
      const a = await account("partial"), first = a.invoice("first");
      await a.send("invoice.paid", first);
      await a.refund(first, 333);
      await a.refund(first, 333);
      const taken = Math.round(microOfCredits(1000) / 3);
      await a.check("plus", (microOfCredits(1000) - taken) / microOfCredits(1));
      assert.equal((await a.state()).ends_at, null);
      assert.equal(a.cancels().length, 0);
      assert.deepEqual(await a.ops("stripe_partial_refund"), [{
        entitlement: "stripe:" + a.sub, payment: first.id, cents: 333, credits_taken: taken / microOfCredits(1),
      }]);
      await a.disputed(first, "open");
      await a.disputed(first, "won");
      assert.deepEqual((await db.query("select clawback::int,clawed_back::int,unrecovered::int from credit_purchases where subscription=$1",
        [a.sub])).rows[0], { clawback: taken, clawed_back: taken, unrecovered: 0 });
    });

    it("restores a won dispute once and ignores an opening delivered after a win", async () => {
      const a = await account("won"), first = a.invoice("first");
      await a.send("invoice.paid", first);
      await credits.spend(a.who, { amount: microOfCredits(300), key: "sequence-dispute-spend", reference: "Spend" });
      await a.disputed(first, "open");
      await a.disputed(first, "open");
      await a.check("free", -300);
      assert.deepEqual(await a.ops("stripe_plan_canceled"), [{ reason: "dispute", subscription: a.sub, payment: first.id, current: true }]);
      assert.equal((await a.ops("stripe_dispute_clawback")).length, 1);
      await a.disputed(first, "won");
      await a.disputed(first, "won");
      await a.check("plus", 700);
      assert.deepEqual((await db.query("select clawback::int,clawed_back::int,unrecovered::int from credit_purchases where subscription=$1",
        [a.sub])).rows[0], { clawback: 0, clawed_back: 0, unrecovered: 0 });
      assert.equal((await a.state()).ends_at.getTime(), a.end * 1000);
      assert.equal((await discord.wallet(a.who)).plan?.left, 700);
      assert.equal(a.cancels().length, 1);
      assert.deepEqual(await a.ops("stripe_dispute_closed"), [{ status: "won", dispute: "dp_" + first.id, restored_credits: 700, debt_reversed: 300 }]);

      const b = await account("won_first"), paid = b.invoice("first");
      await b.send("invoice.paid", paid);
      await b.disputed(paid, "warning_closed");
      await b.disputed(paid, "open");
      await b.check("plus", 1000);
      assert.equal(b.cancels().length, 0);
      assert.equal((await b.ops("stripe_dispute_clawback")).length, 0);
      assert.equal((await b.ops("stripe_dispute_closed"))[0].restored_credits, 0);
    });

    it("keeps a cash refund delivered during a dispute when that dispute is won", async () => {
      const a = await account("cash_during_dispute"), paid = a.invoice("first");
      await a.send("invoice.paid", paid);
      await a.disputed(paid, "open");
      await a.refund(paid, 999);
      await a.disputed(paid, "won");
      await a.refund(paid, 999);
      await a.disputed(paid, "won");
      await a.check("free", 0);
      assert.equal(a.cancels().length, 1);
      assert.deepEqual((await a.ops("stripe_plan_canceled")).map(e => e.reason), ["dispute", "refund"]);
    });

    it("keeps the clawback after a lost dispute", async () => {
      const a = await account("lost"), paid = a.invoice("first");
      await a.send("invoice.paid", paid);
      await a.disputed(paid, "open");
      await a.disputed(paid, "lost");
      await a.disputed(paid, "lost");
      await a.check("free", 0);
      assert.equal(a.cancels().length, 1);
      assert.deepEqual(await a.ops("stripe_dispute_closed"), [{ status: "lost", dispute: "dp_" + paid.id, restored_credits: 0, debt_reversed: 0 }]);
    });

    it("keeps Plus through a failed Pro upgrade and grants Pro when the retry pays", async () => {
      const a = await account("upgrade");
      await a.send("invoice.paid", a.invoice("first"), a.now - 100);
      await a.send("customer.subscription.updated", { id: a.sub, status: "active", items: { data: [{ price: prices.price.pro }] } }, a.now - 50);
      await a.check("plus", 1000);
      const pro = a.invoice("upgrade", "pro", "subscription_update", 1000, a.now - 50);
      await a.send("invoice.payment_failed", { ...pro, next_payment_attempt: a.now + 10 }, a.now - 20);
      const failed = await a.state();
      assert.equal(failed.requested_product, "pro");
      assert.equal(failed.sku, prices.price.plan);
      assert.equal(failed.ends_at.getTime(), a.end * 1000);
      await a.check("plus", 1000);
      assert.deepEqual(await a.ops("stripe_payment_failed"), [{
        subscription: a.sub, invoice: pro.id, billing_reason: "subscription_update", product: "pro", final: false,
      }]);
      await a.send("invoice.paid", pro);
      await a.send("invoice.payment_failed", pro, a.now + 10);
      await a.check("pro", 2200);
      assert.equal((await a.state()).ends_at, null);
      assert.equal(a.cancels().length, 0);
      assert.equal((await a.ops("stripe_payment_failed")).length, 1);
    });

    it("waits for the paid cycle invoice when the portal changes items without an immediate invoice", async () => {
      const a = await account("next_cycle"), plus = a.invoice("first");
      await a.send("customer.subscription.updated", { id: a.sub, metadata: { owner: a.who }, status: "active",
        items: { data: [{ price: prices.price.pro, current_period_end: a.end }] } });
      offers.set("invoices/" + plus.id, plus);
      await a.send("invoice.paid", { ...plus, lines: undefined }, a.now - 50);
      await a.check("plus", 1000);
      assert.equal((await a.state()).requested_product, "pro");
      const cycle = a.invoice("next", "pro", "subscription_cycle", 1999, a.end, a.end + 5000);
      cycle.lines!.data.unshift({ price: prices.price.plan, proration: true, amount: 100, period: { start: a.start, end: a.end } });
      await a.send("invoice.paid", cycle, a.now + 50);
      await a.check("pro", 2200);
      assert.equal(a.cancels().length, 0);
      assert.equal(a.refundsFor(cycle).length, 0);
    });

    it("keeps a failed renewal past due when an older period is paid late", async () => {
      const a = await account("late_payment"), first = a.invoice("first");
      await a.send("invoice.paid", first, a.now - 20);
      // Move the paid month's end into the past before delivering the renewal failure.
      const through = a.now - 1;
      await db.query("update stripe_invoices set period_end=to_timestamp($2) where invoice=$1", [first.id, through]);
      await db.query("update credit_plan_months set period_end=to_timestamp($2) where subscription=$1", [a.sub, through]);
      const renewal = a.invoice("renewal", "plan", "subscription_cycle", 999, through, a.end + 10000);
      await a.send("invoice.payment_failed", renewal, a.now);
      const failed = await a.state();
      assert.equal(failed.stripe_period_end.getTime(), (a.end + 10000) * 1000);
      assert.equal(failed.ends_at.getTime(), through * 1000);
      await a.check("free", 0);
      const late = a.invoice("older", "plan", "subscription_cycle", 999, a.start, through);
      await a.send("invoice.paid", late, a.now + 20);
      const lapsed = await a.state();
      assert.equal(lapsed.stripe_status, "past_due");
      assert.equal(Number(lapsed.stripe_event_time), a.now);
      assert.equal(lapsed.stripe_period_end.getTime(), failed.stripe_period_end.getTime());
      assert.equal(lapsed.paid_through.getTime(), through * 1000);
      await a.check("free", 0);
      await a.send("invoice.paid", renewal, a.now + 10);
      await a.check("plus", 1000);
      const renewed = await a.state();
      assert.equal(renewed.stripe_status, "active");
      assert.equal(renewed.ends_at, null);
      assert.equal(renewed.paid_through.getTime(), (a.end + 10000) * 1000);
    });

    it("uses granted months for legacy coverage and backfills their invoice dates", async () => {
      const a = await account("legacy_period"), first = a.invoice("first");
      await a.send("invoice.paid", first);
      const next = a.invoice("second", "plan", "subscription_cycle", 999, a.end, a.end + 10000);
      await a.send("invoice.paid", next);
      await db.query("update stripe_invoices set period_start=null,period_end=null where entitlement=$1", ["stripe:" + a.sub]);
      await db.query("update credit_subscriptions set paid_through=null where subscription=$1", [a.sub]);
      await a.send("customer.subscription.updated", { id: a.sub, status: "active", cancel_at_period_end: true });
      const state = await a.state();
      assert.equal(state.paid_through.getTime(), (a.end + 10000) * 1000);
      assert.equal(state.ends_at.getTime(), state.paid_through.getTime());
      await a.check("plus", 1000);
      await db.query(readFileSync(new URL("../migrations/202611301711_stripe_plan_state.sql", import.meta.url), "utf8"));
      const { rows } = await db.query("select invoice,period_start,period_end from stripe_invoices where entitlement=$1 order by period_start", ["stripe:" + a.sub]);
      assert.deepEqual(rows.map(r => [r.invoice, r.period_start.getTime() / 1000, r.period_end.getTime() / 1000]), [
        [first.id, a.start, a.end], [next.id, a.end, a.end + 10000],
      ]);
    });

    it("ends a canceled plan at its paid-through date after a final failed upgrade", async () => {
      const a = await account("failed_final");
      await a.send("invoice.paid", a.invoice("first"), a.now - 100);
      await a.send("customer.subscription.updated", { id: a.sub, status: "active", items: { data: [{ price: prices.price.plan }] },
        pending_update: { subscription_items: [{ price: prices.price.pro }] } }, a.now - 20);
      assert.equal((await a.state()).requested_product, "pro");
      await a.send("invoice.payment_failed", { ...a.invoice("upgrade", "pro", "subscription_update"), next_payment_attempt: null });
      await a.check("plus", 1000);
      await a.send("customer.subscription.deleted", { id: a.sub, ended_at: a.now, current_period_end: a.end + 100 });
      await a.check("plus", 1000);
      assert.equal((await a.state()).ends_at.getTime(), a.end * 1000);
      assert.equal((await a.ops("stripe_payment_failed"))[0].final, true);
      assert.equal(a.cancels().length, 0);
      await db.query("update stripe_invoices set period_end=now()-interval '1 second' where entitlement=$1", ["stripe:" + a.sub]);
      await db.query("update credit_subscriptions set paid_through=now()-interval '1 second',period_end=now()-interval '1 second' where subscription=$1", [a.sub]);
      await db.query("update credit_purchases set ends_at=now()-interval '1 second' where subscription=$1", [a.sub]);
      const reconcile = service("on"), changed: string[] = [];
      reconcile.onPlan = owner => changed.push(owner);
      await reconcile.reconcileRecent();
      await reconcile.reconcileRecent();
      assert.ok((await a.state()).ended_at);
      assert.deepEqual(changed.filter(owner => owner === a.who), [a.who]);
      await a.check("free", 0);
    });

    it("reuses concurrent checkouts, expires a replaced session, and recognizes completed payment", async () => {
      const a = await account("checkout");
      const created = () => requests.filter(r => r.method === "POST" && r.path === "checkout/sessions" && r.form.get("client_reference_id") === a.who);
      const [one, two] = await Promise.all([stripe.createCheckout(a.who, { product: "plan" }), stripe.createCheckout(a.who, { product: "plan" })]);
      assert.deepEqual(one, two);
      assert.equal(created().length, 1);
      assert.ok(created()[0].key?.startsWith("camel-checkout:" + a.who + ":"));
      const pro = await stripe.createCheckout(a.who, { product: "pro" });
      assert.notEqual(pro.url, one.url);
      assert.equal(requests.filter(r => r.method === "POST" && r.path === "checkout/sessions/" + one.sessionId + "/expire").length, 1);
      const rows = (await db.query("select status from stripe_checkouts where owner=$1 order by created_at", [a.who])).rows;
      assert.deepEqual(rows.map(r => r.status), ["expired", "open"]);
      await assert.rejects(db.query("insert into stripe_checkouts(session_id,owner,product) values ('extra-open',$1,'plan')", [a.who]), /stripe_checkouts_one_open/);
      const key = "checkout/sessions/" + pro.sessionId;
      offers.set(key, { ...offers.get(key)!, status: "complete", subscription: a.sub });
      await assert.rejects(stripe.createCheckout(a.who, { product: "plan" }), e => deny(409, "checkout_complete")(e) &&
        (e as Error).message === "Your payment for camelBot Pro went through. Your plan will show here in a minute.");
      assert.equal(created().length, 2);
      assert.equal((await db.query("select status from stripe_checkouts where session_id=$1", [pro.sessionId])).rows[0].status, "complete");
      assert.equal((await db.query("select subscription from stripe_checkouts where session_id=$1", [pro.sessionId])).rows[0].subscription, a.sub);
      await a.check("free", 0);
    });

    it("guards a completed checkout until the invoice arrives, the subscription is deleted, or a day passes", async () => {
      for (const until of ["invoice", "deleted", "day"]) {
        const a = await account("checkout_wait_" + until);
        const { sessionId } = await stripe.createCheckout(a.who, { product: "plan" });
        const key = "checkout/sessions/" + sessionId;
        const complete = { ...offers.get(key)!, status: "complete", payment_status: "paid", metadata: { owner: a.who, product: "plan" }, subscription: { id: a.sub } };
        offers.set(key, complete);
        await db.query("update stripe_checkouts set created_at=now()-interval '2 days' where session_id=$1", [sessionId]);
        if (until === "deleted") assert.equal((await stripe.confirmCheckout(a.who, sessionId)).status, "pending");
        else await a.send("checkout.session.completed", complete);
        await assert.rejects(stripe.createCheckout(a.who, { product: "pro" }), e => deny(409, "checkout_complete")(e) &&
          (e as Error).message === "Your payment for camelBot Plus went through. Your plan will show here in a minute.");
        assert.equal((await db.query("select subscription from stripe_checkouts where session_id=$1", [sessionId])).rows[0].subscription, a.sub);
        if (until === "invoice") {
          await a.send("invoice.paid", a.invoice("first"));
          await assert.rejects(stripe.createCheckout(a.who, { product: "pro" }), deny(409, "already_subscribed"));
          await db.query("update stripe_invoices set period_end=now()-interval '1 second' where entitlement=$1", ["stripe:" + a.sub]);
          await a.send("invoice.payment_failed", a.invoice("renewal", "plan", "subscription_cycle", 999, a.end, a.end + 10000));
        } else if (until === "deleted") {
          await a.send("customer.subscription.deleted", { id: a.sub, ended_at: a.now,
            metadata: { app: "camel-bots", owner: a.who } });
        } else {
          await db.query("update stripe_checkouts set completed_at=now()-interval '25 hours' where session_id=$1", [sessionId]);
          await a.send("checkout.session.completed", complete);
        }
        assert.notEqual((await stripe.createCheckout(a.who, { product: "pro" })).sessionId, sessionId);
      }
    });

    it("guards both stores and limits a Stripe renewal to its own lot", async () => {
      const a = await account("discord_first"), paid = a.invoice("duplicate");
      await db.query("insert into credit_purchases(entitlement,owner,sku,product,type) values ('sequence-discord',$1,'sku','pro',8)", [a.who]);
      await assert.rejects(stripe.createCheckout(a.who, { product: "plan" }), e => deny(409, "already_subscribed")(e) &&
        (e as Error).message === "You have camelBot Pro through Discord. To change it, open Discord and go to User Settings, then Subscriptions.");
      await a.send("invoice.paid", paid);
      await a.send("invoice.paid", paid);
      await a.check("pro", 0);
      assert.equal(a.refundsFor(paid).length, 1);
      assert.equal(a.cancels().length, 1);
      assert.deepEqual(await a.ops("stripe_paid_inactive_refunded"), [{ subscription: a.sub, invoice: paid.id, reason: "duplicate", amount_cents: 999 }]);

      const b = await account("stripe_first");
      await b.send("invoice.paid", b.invoice("first"));
      const skus = parseCreditSkus("pack500:600000000000000001,pack1000:600000000000000002,pack2500:600000000000000003,plan:600000000000000004,pro:600000000000000005")!;
      assert.deepEqual((await ownerBuyRow(db, b.who, skus)).components.map(c => c.sku_id), [skus.sku.pack500, skus.sku.pack1000, skus.sku.pack2500]);
      await assert.rejects(stripe.createCheckout(b.who, { product: "pro" }), e => deny(409, "already_subscribed")(e) &&
        (e as Error).message === "You already have camelBot Plus. Use Manage billing to switch plans.");
      const discordSub = "seq-discord-sub", discordLot = "discord-plan:sequence";
      await credits.grant(b.who, { key: discordLot, amount: microOfCredits(1000), reference: "Discord month", expiresAt: b.end * 1000 });
      await db.query(`insert into credit_plan_months(subscription,period_start,owner,entitlement,credits,period_end,lot_key,granted_at)
        values ($1,now(),$2,'seq-second-discord',1000,$3,$4,now())`, [discordSub, b.who, new Date(b.end * 1000), discordLot]);
      const ent = { id: "seq-second-discord", sku_id: skus.sku.plan, user_id: b.who, type: 8, subscription_id: discordSub };
      discord["confirmed"].add("plan");
      await discord.entitlement(ent);
      await discord.entitlement(ent);
      assert.deepEqual(await b.ops("plan_both_providers"), [{ entitlement: ent.id, stripe_entitlement: "stripe:" + b.sub }]);
      await b.send("invoice.paid", b.invoice("renew", "plan", "subscription_cycle", 999, b.end, b.end + 9000));
      await b.check("plus", 2000);
      assert.equal((await db.query("select expired_at from credit_plan_months where subscription=$1", [discordSub])).rows[0].expired_at, null);
      assert.equal(b.cancels().length, 0);
    });

    it("serializes a Discord entitlement with an in-flight Stripe invoice for the same owner", async t => {
      const a = await account("both_at_once");
      const contender = new pg.Pool({ connectionString: db.options.connectionString, lock_timeout: 250 });
      try {
        const store = new Purchases({ ...discord["options"], db: contender, rest: { get: async () => [] } as never });
        store["confirmed"].add("plan");
        const entitlement = { id: "discord-both-at-once", sku_id: store.skus.sku.plan, type: 8, user_id: a.who };
        const grant = credits.grant.bind(credits);
        t.mock.method(credits, "grant").mock.mockImplementationOnce(async (...args: Parameters<typeof grant>) => {
          await assert.rejects(store.entitlement(entitlement), { code: "55P03" });
          return grant(...args);
        });
        await a.send("invoice.paid", a.invoice("first"));
        await store.entitlement(entitlement);
        assert.deepEqual(await a.ops("plan_both_providers"), [{ entitlement: entitlement.id, stripe_entitlement: "stripe:" + a.sub }]);
        assert.equal(await balance(a.who), microOfCredits(1000));
      } finally {
        await contender.end();
      }
    });

    it("compares Stripe's cancellation time with payment time in either delivery order", async () => {
      for (const before of [true, false]) {
        const a = await account(before ? "paid_before" : "paid_after"), inv = a.invoice("first");
        await a.send("customer.subscription.deleted", { id: a.sub, ended_at: a.now, metadata: { owner: a.who },
          items: { data: [{ price: prices.price.plan }] } });
        const paid = { ...inv, status_transitions: { paid_at: before ? a.now - 20 : a.now + 20 } };
        await a.send("invoice.paid", paid, a.now + 80);
        await a.send("invoice.paid", paid, a.now + 90);
        await a.check(before ? "plus" : "free", before ? 1000 : 0);
        assert.equal(a.refundsFor(inv).length, before ? 0 : 1);
        assert.equal(a.cancels().length, 0);
        assert.equal((await a.ops("stripe_paid_inactive_refunded")).length, before ? 0 : 1);
        if (before) assert.equal((await a.state()).ends_at.getTime(), a.end * 1000);
      }
    });

    it("trims a Pro lot exactly once when Stripe credits a downgrade to Plus", async () => {
      const a = await account("downgrade");
      await a.send("invoice.paid", a.invoice("pro", "pro"), a.now - 100);
      await a.check("pro", 2200);
      const note = a.invoice("credit", "plan", "subscription_update", -100, a.now - 50);
      await a.send("invoice.paid", note);
      await a.send("invoice.paid", note);
      await a.send("invoice.paid", { ...note, id: note.id + "_second" }, a.now + 1);
      await a.check("plus", 1000);
      const { rows: [row] } = await db.query("select outcome,credits from stripe_invoices where invoice=$1", [note.id]);
      assert.deepEqual(row, { outcome: "credit_only", credits: 0 });
      assert.equal(a.cancels().length, 0);
      assert.equal(a.refundsFor(note).length, 0);
      assert.equal((await a.ops("stripe_invoice_no_credits")).length, 0);
    });

    it("keeps the original Pro grant through repeated credit-funded downgrades and upgrades", async () => {
      const a = await account("spent_pro");
      await a.send("invoice.paid", a.invoice("pro", "pro"));
      await credits.spend(a.who, { amount: microOfCredits(2200), key: "spent-pro-month", reference: "Spend Pro month" });
      for (const n of [1, 2]) {
        const down = a.invoice("down" + n, "plan", "subscription_update", -100, a.start + 2 * n);
        await a.send("invoice.paid", down, a.now + 2 * n);
        await a.check("plus", 0);
        const up = a.invoice("up" + n, "pro", "subscription_update", 100, a.start + 2 * n + 1);
        await a.send("invoice.paid", { ...up, amount_paid: 0 }, a.now + 2 * n + 1);
        await a.check("pro", 0);
        const { rows: [invoice] } = await db.query("select outcome,lot_key from stripe_invoices where invoice=$1", [up.id]);
        assert.deepEqual(invoice, { outcome: "no_credits:duplicate_period", lot_key: null });
      }
      assert.deepEqual((await db.query("select tier,credits from credit_plan_months where subscription=$1", [a.sub])).rows,
        [{ tier: "pro", credits: 2200 }]);
      assert.deepEqual(await a.ops("stripe_invoice_no_credits"), []);
    });

    it("retries a partial refund after a pending month has been granted", async t => {
      const a = await account("pending_partial"), paid = a.invoice("first");
      t.mock.method(credits, "grant").mock.mockImplementationOnce(async () => { throw new Error("interrupted before grant"); });
      await assert.rejects(a.send("invoice.paid", paid), /interrupted before grant/);
      await assert.rejects(a.refund(paid, 333), /Its credits are still being granted/);
      assert.equal((await db.query("select 1 from stripe_refunds where payment=$1", [paid.id])).rowCount, 0);
      await a.send("invoice.paid", paid);
      await a.check("plus", 1000);
      await a.refund(paid, 333);
      await a.refund(paid, 333);
      const taken = Math.round(microOfCredits(1000) / 3);
      await a.check("plus", (microOfCredits(1000) - taken) / microOfCredits(1));
      assert.equal((await a.ops("stripe_partial_refund")).length, 1);
    });

    it("retries an ungranted invoice and a full refund without refunding a payment twice", async t => {
      const grant = t.mock.method(credits, "grant");
      for (const refunded of [false, true]) {
        const a = await account("retry_" + refunded), paid = a.invoice("first");
        grant.mock.mockImplementationOnce(async () => { throw new Error("interrupted before grant"); });
        await assert.rejects(a.send("invoice.paid", paid), /interrupted before grant/);
        if (refunded) await assert.rejects(a.refund(paid, 999), /Its credits are still being granted/);
        else await a.send("customer.subscription.deleted", { id: a.sub, ended_at: a.now - 1 });
        await a.send("invoice.paid", paid);
        if (refunded) await a.refund(paid, 999);
        await a.send("invoice.paid", paid);
        await a.check("free", 0);
        assert.equal(a.refundsFor(paid).length, refunded ? 0 : 1);
        assert.equal(a.cancels().length, refunded ? 1 : 0);
        // The full refund now claws back a recorded grant. Only cancellation before grant produces an automatic refund.
        assert.equal((await a.ops("stripe_paid_inactive_refunded")).length, refunded ? 0 : 1);
        const { rows: [record] } = await db.query("select credits,outcome from stripe_invoices where invoice=$1", [paid.id]);
        assert.deepEqual(record, refunded ? { credits: 1000, outcome: "granted" } : { credits: 0, outcome: "refunded_inactive" });
      }
    });

    it("audits paid invoices that give no credits", async () => {
      const a = await account("zero");
      const over = a.invoice("over", "plan", "subscription_create", 999, a.start - 200, a.start - 1);
      await a.send("invoice.paid", over);
      await a.send("invoice.paid", a.invoice("current", "plan", "subscription_cycle"));
      const duplicate = a.invoice("duplicate", "plan", "subscription_cycle"), stale = { ...over, id: "in_zero_stale" };
      for (const inv of [duplicate, stale, duplicate, stale]) await a.send("invoice.paid", inv);
      await a.check("plus", 1000);
      assert.deepEqual((await a.ops("stripe_invoice_no_credits")).map(e => [e.invoice, e.why, e.amount_cents]), [
        [over.id, "period_over", 999], [duplicate.id, "duplicate_period", 999], [stale.id, "stale", 999],
      ]);
      assert.equal(a.cancels().length, 0);
    });

    it("reports an unknown price on a paid invoice for a known subscription", async () => {
      const a = await account("retired_price");
      await a.send("invoice.paid", a.invoice("first"));
      for (const short of [false, true]) {
        const invoice = a.invoice(short ? "short" : "full", "pro", "subscription_cycle", 1999, a.end, a.end + 10000);
        invoice.lines!.data[0].price = "price_retired";
        invoice.metadata = { owner: "different-owner" };
        offers.set("invoices/" + invoice.id, invoice);
        const snapshot = short ? { ...invoice, lines: undefined } : invoice;
        assert.ok(await stripe.belongsToCamelBots(event("invoice.paid", snapshot)));
        await a.send("invoice.paid", snapshot);
        assert.equal((await db.query("select 1 from stripe_invoices where invoice=$1", [invoice.id])).rowCount, 0);
      }
      assert.deepEqual(await a.ops("stripe_invoice_no_credits"), ["full", "short"].map(id => ({
        subscription: a.sub, invoice: a.invoice(id).id, why: "unknown_price", amount_cents: 1999,
      })));
      await a.check("plus", 1000);
    });

    it("retries a pending cancellation without repeating the clawback", async t => {
      const a = await account("pending_cancel"), paid = a.invoice("first");
      await a.send("invoice.paid", paid);
      offers.set("subscriptions/" + a.sub, { id: a.sub, status: "active" });
      const cancel = t.mock.method(client, "cancelSubscription");
      cancel.mock.mockImplementationOnce(async () => { throw new StripeApiError(503); });
      await assert.rejects(a.refund(paid, 999), /503/);
      assert.equal((await a.state()).cancel_reason, "refund");
      assert.equal((await a.state()).stripe_deleted, false);
      await a.check("free", 0);
      await db.query("update credit_subscriptions set cancel_requested_at=now()-interval '2 minutes' where subscription=$1", [a.sub]);
      await stripe.reconcileRecent();
      await a.refund(paid, 999);
      await a.check("free", 0);
      assert.equal(cancel.mock.callCount(), 2);
      assert.equal((await a.state()).stripe_deleted, true);
      assert.equal((await a.ops("stripe_plan_canceled")).length, 1);
    });

    it("returns pack credits and reverses debt when a plan dispute is won after expiry", async t => {
      const adjust = t.mock.method(credits, "adjust");
      for (const spent of [1000, 700]) {
        const a = await account("win_after_expiry_" + spent), paid = a.invoice("first");
        await a.send("invoice.paid", paid);
        await credits.spend(a.who, { amount: microOfCredits(spent), key: "spent-before-dispute-" + spent, reference: "Spend plan credits" });
        await a.send("checkout.session.completed", pack(a.who, "pack_before_dispute_" + spent, "card"));
        if (spent === 700) {
          adjust.mock.mockImplementationOnce(async () => { throw new Error("interrupted before debt"); });
          await assert.rejects(a.disputed(paid, "open"), /interrupted before debt/);
        }
        await a.disputed(paid, "open");
        const fromLot = 1000 - spent, owed = spent - 500;
        await a.check("free", -owed);
        const refund = (await db.query("select recovered::int,from_lot::int,owed::int from stripe_refunds where payment=$1", [paid.id])).rows[0];
        assert.deepEqual(refund, { recovered: microOfCredits(fromLot + 500), from_lot: microOfCredits(fromLot), owed: microOfCredits(owed) });
        await db.query("update stripe_invoices set period_end=now()-interval '1 second' where invoice=$1", [paid.id]);
        await a.disputed(paid, "won");
        await a.disputed(paid, "won");
        await a.check("free", 500);
        assert.deepEqual((await new CreditLedger({ db, credits }).view(a.who)).lots, [{ credits: 500, expiresAt: null, plan: false }]);
        assert.deepEqual(await a.ops("stripe_dispute_closed"),
          [{ status: "won", dispute: "dp_" + paid.id, restored_credits: 500, debt_reversed: owed }]);
        assert.deepEqual((await db.query("select clawback::int,clawed_back::int,unrecovered::int from credit_purchases where subscription=$1",
          [a.sub])).rows[0], { clawback: 0, clawed_back: 0, unrecovered: 0 });
      }
    });

    it("restores a won pack and reverses only debt for an expired plan period", async () => {
      const a = await account("won_pack");
      const session = pack(a.who, "won_pack", "card");
      await a.send("checkout.session.completed", session);
      const dispute = { id: "dp_won_pack", charge: { id: "ch_won_pack", payment_intent: "pi_won_pack", amount: 499 } };
      await a.send("charge.dispute.created", dispute);
      await a.check("free", 0);
      await a.send("charge.dispute.closed", { ...dispute, status: "won" });
      await a.check("free", 500);
      assert.equal((await db.query("select deleted from credit_purchases where entitlement='stripe:pi_won_pack'")).rows[0].deleted, false);
      assert.equal(a.cancels().length, 0);
      assert.equal((await a.ops("stripe_dispute_closed"))[0].restored_credits, 500);

      const b = await account("old_win"), paid = b.invoice("first");
      await b.send("invoice.paid", paid);
      await credits.spend(b.who, { amount: microOfCredits(200), key: "sequence-old-spend", reference: "Use plan" });
      await b.disputed(paid, "open");
      await b.check("free", -200);
      await db.query("update stripe_invoices set period_end=now()-interval '1 second' where invoice=$1", [paid.id]);
      await b.disputed(paid, "won");
      await b.check("free", 0);
      assert.deepEqual(await b.ops("stripe_dispute_closed"), [
        { status: "won", dispute: "dp_" + paid.id, restored_credits: 0, debt_reversed: 200 },
      ]);
      assert.equal(b.cancels().length, 1);
    });
  });
});
