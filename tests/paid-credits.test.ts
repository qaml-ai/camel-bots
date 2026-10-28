// Paid credits (docs/paid-credits.md; src/app/purchases.ts, src/app/credits.ts): CREDIT_SKUS read; Discord's
// entitlements and subscriptions (a fake store on a FakeRest) turned into camelRun grants, adjustments and refunds (the
// fake camelRun keeps balances, ledger and days as camelRun does); the gateway's events written once and handled on
// the purchases lease, and the reconciler after them; the ops tool's rows; and nothing changed with CREDIT_SKUS unset.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { CREDIT_MICRO_USD, parseCreditSkus } from "../src/app/credit-skus.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { Purchases } from "../src/app/purchases.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { migrate } from "../src/db.ts";
import { DiscordRest, gatewayHandler, type BotDirectory } from "../src/discord/index.ts";
import { Ownership } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, FakeStore } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const APP = "1556800379226951682";
const IDS = { pack500: "1565112043063746720", pack1000: "1565112331611021502", pack2500: "1565112515149570258", plan: "1565112639636373534" };
const SKUS = parseCreditSkus(`pack500:${IDS.pack500},pack1000:${IDS.pack1000},pack2500:${IDS.pack2500},plan:${IDS.plan}`)!;
const DAY = 24 * 3600_000;

const camelRun = await fakeCamelRun();
const { pool } = await testDatabase();
const db = pool();
await migrate(db);
const discord = await new FakeRest().start();
const store = new FakeStore(APP);
for (const product of ["pack500", "pack1000", "pack2500"] as const) store.sku(IDS[product], 3);
store.sku(IDS.plan, 5, "camelBot Plus");
store.sku("1565112639636373533", 6, "camelBot Plus (group)");
discord.handler = req => store.handle(req);
const ownership = new Ownership(db, { node: "paid-credits-test" });
await ownership.start();
after(async () => {
  ownership.stop();
  await discord.stop();
  await camelRun.close();
});

const creditsOf = (paid?: boolean) => new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 10, ...(paid === undefined ? {} : { paid }) });
const credits = creditsOf(true);
await credits.configure();
const purchasesOf = (skus = SKUS, rest = new DiscordRest({ token: "t", baseUrl: discord.url, maxRetries: 0 })) =>
  new Purchases({ db, ownership, rest, credits, skus, applicationId: APP, node: "paid-credits-test" });
const purchases = purchasesOf();
/** One round on the lease, after any a receive started. */
const tick = async (on = purchases) => { await on.settled(); return on.run(); };
const balance = (user: string) => camelRun.endUser(user).balance / CREDIT_MICRO_USD;
const ledger = (user: string, kind?: string) => camelRun.endUser(user).ledger.filter(entry => !kind || entry.kind === kind);
const consumes = (entitlement: string) => discord.find("POST", `/applications/${APP}/entitlements/${entitlement}/consume`).length;
const row = async (entitlement: string) => (await db.query("select * from credit_purchases where entitlement = $1", [entitlement])).rows[0];
const quiet = async <T>(work: () => Promise<T>): Promise<T> => {
  const errors = console.error;
  console.error = () => {};
  try { return await work(); } finally { console.error = errors; }
};

test("CREDIT_SKUS: four products by SKU id, or off; anything malformed stops the node", () => {
  assert.deepEqual(SKUS.sku, IDS);
  assert.equal(SKUS.product.get(IDS.plan), "plan");
  for (const off of [undefined, "", "  "]) assert.equal(parseCreditSkus(off), null);
  for (const [value, says] of [
    [`pack500:${IDS.pack500}`, /missing pack1000, pack2500, plan/],
    [`pack500:${IDS.pack500},pack500:${IDS.pack1000},pack2500:${IDS.pack2500},plan:${IDS.plan}`, /names pack500 twice/],
    [`pack500:${IDS.pack500},pack1000:${IDS.pack500},pack2500:${IDS.pack2500},plan:${IDS.plan}`, /one SKU for two products/],
    [`pack500:123,pack1000:${IDS.pack1000},pack2500:${IDS.pack2500},plan:${IDS.plan}`, /is not <product>:<sku id>/],
    [`pack5000:${IDS.pack500},pack1000:${IDS.pack1000},pack2500:${IDS.pack2500},plan:${IDS.plan}`, /is not <product>:<sku id>/],
  ] as const) assert.throws(() => parseCreditSkus(value), says);
});

test("paid on, camelRun gets the markup, the day's cap and bucket limits; with CREDIT_SKUS unset, those are left as they were", async () => {
  const settings = camelRun.credits.settings;
  assert.deepEqual([settings.markupBps, settings.dailyLimit, settings.bucketLimits], [7_500, 5_000_000, { "*": 0, builder: 5_000_000, "bot:*": 5_000_000 }]);
  Object.assign(settings, { markupBps: 0, dailyLimit: null, bucketLimits: {} });
  const calls = camelRun.calls.length;
  await creditsOf().configure();
  const put = camelRun.calls.slice(calls).find(call => call.method === "PUT" && call.path === "/v1/end-user-settings")!;
  assert.deepEqual(Object.keys(put.body).sort(), ["allowances", "enabled"]);
  assert.deepEqual([settings.markupBps, settings.dailyLimit, settings.bucketLimits], [0, null, {}]);
  await credits.configure();
  assert.equal(settings.markupBps, 7_500);

  // The gateway: purchase events go to `purchases` when there is one, else nowhere.
  const seen: string[] = [];
  const directory = {} as BotDirectory;
  const errors: unknown[] = [];
  await gatewayHandler({ directory, dispatch: () => {}, onError: error => errors.push(error) })("ENTITLEMENT_CREATE", { id: "1", sku_id: IDS.pack500 });
  await gatewayHandler({ directory, dispatch: () => {}, onError: error => errors.push(error), purchases: async type => { seen.push(type); } })("SUBSCRIPTION_UPDATE", { id: "2" });
  assert.deepEqual([seen, errors], [["SUBSCRIPTION_UPDATE"], []]);
});

test("a pack: granted once and consumed, though its event came twice, again changed, and the reconciler saw it", async () => {
  const pack = store.buy(IDS.pack500, "300000000000000101");
  assert.equal(await purchases.receive("ENTITLEMENT_CREATE", { ...pack }), true);
  // The same event from a second connection (a deploy's overlap) is one row.
  assert.equal(await purchases.receive("ENTITLEMENT_CREATE", { ...pack }), false);
  assert.equal(await purchases.receive("GUILD_CREATE", { id: "1" }), false);
  await tick();
  assert.equal(balance("300000000000000101"), 500);
  assert.equal(consumes(pack.id), 1);
  assert.equal(pack.consumed, true);
  const recorded = await row(pack.id);
  assert.deepEqual([recorded.owner, recorded.product, recorded.credits, recorded.test, recorded.consumed_at !== null], ["300000000000000101", "pack500", 500, false, true]);
  assert.equal(await purchases.receive("ENTITLEMENT_UPDATE", { ...pack }), true);
  await tick();
  await purchases.reconcile();
  assert.equal(balance("300000000000000101"), 500);
  assert.equal(ledger("300000000000000101", "grant").length, 1);
  assert.equal(consumes(pack.id), 1);
  const { rows: [events] } = await db.query("select count(*)::int as n, count(*) filter (where done_at is not null)::int as done from credit_events where data->>'id' = $1", [pack.id]);
  assert.deepEqual(events, { n: 2, done: 2 });

  // One no event told us of: the reconciler grants and consumes it.
  const missed = store.buy(IDS.pack2500, "300000000000000101");
  await purchases.reconcile();
  assert.equal(balance("300000000000000101"), 3_000);
  assert.equal(consumes(missed.id), 1);
});

test("a consume Discord refused is tried again; the credit was granted first, once", async () => {
  store.consumeFails = 1;
  const pack = store.buy(IDS.pack1000, "300000000000000102");
  await quiet(async () => { await purchases.receive("ENTITLEMENT_CREATE", { ...pack }); await tick(); });
  assert.equal(balance("300000000000000102"), 1_000);
  let recorded = await row(pack.id);
  assert.deepEqual([recorded.consumed_at, recorded.consume_tries, pack.consumed], [null, 1, false]);
  assert.match(recorded.consume_error, /500/);
  // Not before its wait is over.
  await tick();
  assert.equal(consumes(pack.id), 1);
  await db.query("update credit_purchases set consume_after = now() where entitlement = $1", [pack.id]);
  await tick();
  recorded = await row(pack.id);
  assert.deepEqual([recorded.consumed_at !== null, consumes(pack.id), pack.consumed, balance("300000000000000102")], [true, 2, true, 1_000]);
});

test("a plan: its first month granted; a renewal takes what is left of the last month (plan credits first) and grants the next; its end takes the rest", async () => {
  const user = "300000000000000103";
  const now = Date.now();
  const { subscription, entitlement } = store.subscribe(IDS.plan, user, new Date(now - 3_600_000), new Date(now + 30 * DAY));
  // A pack too: plan credits are spent before it, and it outlives the plan.
  const pack = store.buy(IDS.pack500, user);
  await purchases.receive("ENTITLEMENT_CREATE", { ...pack });
  await purchases.receive("ENTITLEMENT_CREATE", { ...entitlement });
  await purchases.receive("SUBSCRIPTION_CREATE", { ...subscription });
  await tick();
  assert.equal(balance(user), 1_750);
  assert.equal(ledger(user, "grant").filter(entry => entry.key.startsWith("discord-plan:")).length, 1);
  assert.deepEqual(await purchases.wallet(user), { credits: 1_750, plan: { left: 1_250, renewsAt: subscription.current_period_end, endsAt: null } });

  // The month was granted two days ago, and 350 credits of paid AI (200 raw, +75%) were spent yesterday.
  await db.query("update credit_plan_months set granted_at = now() - interval '2 days' where subscription = $1", [subscription.id]);
  camelRun.charge(user, "other", 2_000_000, Date.now() - DAY);
  assert.equal(balance(user), 1_400);
  assert.deepEqual((await purchases.wallet(user)).plan?.left, 900);

  // Discord renews it: a SUBSCRIPTION_UPDATE, and no entitlement event.
  const firstStart = subscription.current_period_start;
  store.renew(subscription, new Date(now + 60 * DAY));
  await purchases.receive("SUBSCRIPTION_UPDATE", { ...subscription });
  await tick();
  // 900 taken away, 1,250 granted: the pack's 500 untouched.
  assert.equal(balance(user), 1_750);
  const [expired] = ledger(user, "adjustment");
  assert.deepEqual([expired?.amount, expired?.key], [-9_000_000, `discord-plan-expire:${subscription.id}:${new Date(firstStart).toISOString()}`]);
  assert.equal(ledger(user, "grant").filter(entry => entry.key.startsWith("discord-plan:")).length, 2);
  const { rows: months } = await db.query("select expired, expired_at is not null as ended from credit_plan_months where subscription = $1 order by period_start", [subscription.id]);
  assert.deepEqual(months, [{ expired: "9000000", ended: true }, { expired: null, ended: false }]);
  assert.deepEqual(await purchases.wallet(user), { credits: 1_750, plan: { left: 1_250, renewsAt: subscription.current_period_end, endsAt: null } });
  // The reconciler and a repeat change nothing.
  await purchases.receive("SUBSCRIPTION_UPDATE", { ...subscription, status: 0, canceled_at: null, renewal_sku_ids: [] });
  await tick();
  await purchases.reconcile();
  assert.equal(balance(user), 1_750);

  // Cancelled, then its end passes: what is left of the month goes, 70 credits spent today first.
  camelRun.charge(user, "other", 400_000);
  entitlement.ends_at = new Date(Date.now() - 60_000).toISOString();
  subscription.status = 1;
  await purchases.receive("ENTITLEMENT_UPDATE", { ...entitlement });
  await tick();
  assert.equal(balance(user), 500);
  assert.equal((await row(entitlement.id)).ended_at !== null, true);
  assert.deepEqual(await purchases.wallet(user), { credits: 500, plan: null });
  await purchases.reconcile();
  assert.equal(balance(user), 500);
  assert.equal(ledger(user, "adjustment").length, 2);
});

test("a renewal the gateway missed: the reconciler reads the subscription once the month is over", async () => {
  const user = "300000000000000104";
  const now = Date.now();
  const { subscription, entitlement } = store.subscribe(IDS.plan, user, new Date(now - 30 * DAY), new Date(now - 60_000));
  await purchases.receive("ENTITLEMENT_CREATE", { ...entitlement });
  await tick();
  assert.equal(balance(user), 1_250);
  const reads = () => discord.find("GET", new RegExp(`^/skus/${IDS.plan}/subscriptions\\?user_id=${user}$`)).length;
  const before = reads();
  store.renew(subscription, new Date(now + 30 * DAY));
  await purchases.reconcile();
  assert.equal(reads(), before + 1);
  assert.equal(balance(user), 1_250, "the first month's 1,250 unspent: taken away; the next month's granted");
  assert.equal(ledger(user, "grant").length, 2);
  // Now the month runs to the period's end: no read until then.
  await purchases.reconcile();
  assert.equal(reads(), before + 1);
});

test("a refund takes back what was granted, at most the balance; the rest is recorded as unrecovered", async () => {
  const user = "300000000000000105";
  const pack = store.buy(IDS.pack1000, user);
  await purchases.receive("ENTITLEMENT_CREATE", { ...pack });
  await tick();
  // 700 credits spent.
  camelRun.charge(user, "other", 4_000_000);
  assert.equal(balance(user), 300);
  pack.deleted = true;
  await quiet(async () => { await purchases.receive("ENTITLEMENT_DELETE", { ...pack }); await tick(); });
  assert.equal(balance(user), 0);
  const recorded = await row(pack.id);
  assert.deepEqual([recorded.deleted, recorded.clawed_back, recorded.unrecovered], [true, "3000000", "7000000"]);
  assert.deepEqual(ledger(user, "refund").map(entry => [entry.amount, entry.key]), [[-3_000_000, `discord-refund:${pack.id}`]]);
  await purchases.reconcile();
  assert.equal(ledger(user, "refund").length, 1);

  // A plan refunded in its first days, seen only by the reconciler: its month's credits taken back.
  const { entitlement } = store.subscribe(IDS.plan, "300000000000000106", new Date(Date.now() - 3_600_000), new Date(Date.now() + 30 * DAY));
  await purchases.reconcile();
  assert.equal(balance("300000000000000106"), 1_250);
  entitlement.deleted = true;
  await purchases.reconcile();
  assert.equal(balance("300000000000000106"), 0);
  assert.deepEqual((await row(entitlement.id)).unrecovered, "0");
  assert.deepEqual(await purchases.wallet("300000000000000106"), { credits: 0, plan: null });
});

test("Application Test Mode purchases are granted, and recorded as tests; the ops tool counts them apart", async () => {
  const user = "300000000000000107";
  const pack = store.buy(IDS.pack2500, user, { type: 4 });
  await purchases.receive("ENTITLEMENT_CREATE", { ...pack });
  await tick();
  assert.equal(balance(user), 2_500);
  assert.equal((await row(pack.id)).test, true);
  assert.match(ledger(user, "grant")[0]!.reference, /\(test\)$/);

  const tool = opsTools(db, []).find(entry => entry.name === "purchases")!;
  const report = await tool.run({ days: 2 }) as { rows: Array<Record<string, number | string>>; summary: Record<string, unknown> };
  assert.equal(report.rows.length, 2);
  const today = report.rows.at(-1)!;
  assert.equal(today.day, new Date().toISOString().slice(0, 10));
  // The earlier tests' sales: packs 500 x2 (one with the plan), 1,000 x2, 2,500 x1; two plan starts today (the third
  // was granted two days ago) and two renewals; two refunds, one a plan's month.
  assert.deepEqual([today.pack500, today.pack1000, today.pack2500, today.plan_starts, today.plan_renewals, today.tests], [2, 2, 1, 2, 2, 1]);
  assert.equal(today.gross_usd, Math.round((2 * 4.99 + 2 * 9.99 + 24.99 + 4 * 9.99) * 100) / 100);
  assert.equal(today.refunds, 2);
  assert.equal(today.credits_clawed_back, 300 + 1_250);
  assert.equal(today.credits_unrecovered, 700);
  assert.deepEqual([report.summary.live_plans, report.summary.events_failing, report.summary.unconsumed], [1, 0, 0]);
});

test("a spend: taken once per key, refused whole when the balance is short, recorded", async () => {
  const user = "300000000000000108";
  const pack = store.buy(IDS.pack500, user);
  await purchases.receive("ENTITLEMENT_CREATE", { ...pack });
  await tick();
  assert.equal(await purchases.spend(user, 100, "made-with:bot1:2026-10-28", "No Made with camelAI on @mochi for 30 days"), true);
  assert.equal(balance(user), 400);
  assert.equal(await purchases.spend(user, 100, "made-with:bot1:2026-10-28", "No Made with camelAI on @mochi for 30 days"), true);
  assert.equal(balance(user), 400);
  assert.equal(await purchases.spend(user, 500, "made-with:bot2:2026-10-28", "No Made with camelAI on @quizzy for 30 days"), false);
  assert.equal(balance(user), 400);
  const { rows } = await db.query("select key, credits from credit_spends where owner = $1", [user]);
  assert.deepEqual(rows, [{ key: "made-with:bot1:2026-10-28", credits: 100 }]);
  await assert.rejects(purchases.spend(user, 0.5, "made-with:bot3:2026-10-28", "x"), /whole number/);
});

test("a SKU id Discord lists with another type (the plan's group) holds that product, says so, and grants the others", async () => {
  // The plan named by its subscription group's id (type 6), not its own.
  const wrong = parseCreditSkus(`pack500:${IDS.pack500},pack1000:${IDS.pack1000},pack2500:${IDS.pack2500},plan:1565112639636373533`)!;
  await db.query("delete from bot_owners where bot = 'ops:purchases'");
  const other = purchasesOf(wrong);
  const user = "300000000000000109";
  const { entitlement } = store.subscribe("1565112639636373533", user, new Date(Date.now() - 3_600_000), new Date(Date.now() + 30 * DAY));
  const pack = store.buy(IDS.pack500, user);
  await quiet(async () => {
    await other.receive("ENTITLEMENT_CREATE", { ...entitlement });
    await other.receive("ENTITLEMENT_CREATE", { ...pack });
    await tick(other);
  });
  assert.equal(balance(user), 500);
  const { rows: [held] } = await db.query("select done_at, error from credit_events where data->>'id' = $1", [entitlement.id]);
  assert.equal(held.done_at, null);
  assert.match(held.error, /plan's SKU is not confirmed/);
  const { rows: [said] } = await db.query("select detail from ops_events where kind = 'credit_skus_wrong' order by id desc limit 1");
  assert.deepEqual(said.detail.wrong, [{ product: "plan", sku: "1565112639636373533", type: 6, want: 5 }]);
  // That event is ours to leave for the right configuration.
  await db.query("update credit_events set done_at = now() where done_at is null");
});
