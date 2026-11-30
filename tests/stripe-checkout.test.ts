import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { before, describe, it } from "node:test";
import { StripeClient, StripeApiError, parseStripePrices, verifyStripeWebhookSignature, detectStripePaymentMethod,
  extractInvoiceProductAndPeriod, extractInvoiceSubscriptionId, extractSubscriptionPeriod, extractSubscriptionPriceId,
  type StripeObject, type StripeEvent } from "../src/app/stripe-client.ts";
import { STRIPE_WEBHOOK_EVENTS, StripePurchases } from "../src/app/stripe-purchases.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { CreditLedger, historyKind } from "../src/app/credit-ledger.ts";
import { Purchases } from "../src/app/purchases.ts";
import { microOfCredits, parseCreditSkus } from "../src/app/credit-skus.ts";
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
const requests: { path: string; form: URLSearchParams }[] = [];
let missed: StripeEvent[] = [];
const client = new StripeClient({ secretKey: "test", fetch: async (input, init) => {
  const url = new URL(String(input));
  const path = url.pathname.replace("/v1/", "");
  const form = init?.body ? new URLSearchParams(String(init.body)) : url.searchParams;
  requests.push({ path, form });
  if (path === "events") return Response.json({ data: missed, has_more: false });
  if (path === "customers") return Response.json({ id: "cus_" + form.get("metadata[owner]") });
  if (path === "checkout/sessions" || path === "billing_portal/sessions") return Response.json({ id: "cs_test_12345678", url: "https://checkout.example/session" });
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

  it("renews, replaces the unspent Plus lot on upgrade, skips credit-only invoices and ends the plan", async () => {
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
    assert.equal(await balance(who), microOfCredits(2200));
    const update = { id: sub, metadata: { owner: who }, cancel_at_period_end: true, status: "active",
      items: { data: [{ price: { id: prices.price.plan }, current_period_end: now + 9000 }] } };
    await stripe.processEvent(event("customer.subscription.updated", update));
    assert.equal((await discord.wallet(who)).plan?.endsAt, new Date((now + 9000) * 1000).toISOString());
    const failed = { ...downgrade, id: "in_failed", next_payment_attempt: now + 5 };
    await stripe.processEvent(event("invoice.payment_failed", failed));
    assert.equal((await stripe.activeSubscription(who))?.provider, "stripe");
    await stripe.processEvent(event("customer.subscription.deleted", update));
    await stripe.processEvent(event("invoice.payment_failed", { ...failed, next_payment_attempt: null }));
    assert.equal(await balance(who), 0);
    assert.equal((await discord.wallet(who)).plan, null);
    assert.equal(await stripe.activeSubscription(who), null);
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
    await stripe.processEvent(event("charge.dispute.created", { id: "dp_invoice", charge: "ch_invoice", payment_intent: "pi_invoice" }));
    assert.equal(await balance(who), 0);
    assert.equal(await stripe.activeSubscription(who), null);
    assert.ok((await db.query("select clawed_back from credit_plan_months where subscription=$1", [sub])).rows[0].clawed_back);
    const { rows: [record] } = await db.query("select ended_at,deleted from credit_purchases where entitlement=$1", ["stripe:" + sub]);
    assert.ok(record.deleted && record.ended_at);
  });

  it("preserves a deletion received before the first invoice during reconciliation", async () => {
    const sub = "sub_deleted_first", who = "deleted-first", now = Math.floor(Date.now() / 1000);
    await stripe.processEvent({ ...event("customer.subscription.deleted", { id: sub, status: "canceled", metadata: { owner: who },
      items: { data: [{ price: { id: prices.price.plan }, current_period_end: now + 10000 }] } }), created: now });
    await stripe.processEvent({ ...event("invoice.paid", { id: "in_deleted_first", billing_reason: "subscription_create", subscription: sub,
      metadata: { owner: who }, amount_paid: 999, lines: { data: [{ price: { id: prices.price.plan }, amount: 999, period: { start: now - 200, end: now + 10000 } }] } }), created: now - 10 });
    assert.equal(await stripe.activeSubscription(who), null);
    assert.equal(await balance(who), 0);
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

  it("scopes historical full refund strictly to invoice A without expiring later invoice B or deleting the subscription", async () => {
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
    assert.equal(subRow.status, 0);
    assert.equal(subRow.stripe_deleted, false);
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
});
