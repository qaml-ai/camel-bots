// Paid credits (docs/paid-credits.md; src/app/purchases.ts, src/app/credits.ts): CREDIT_SKUS read; Discord's
// entitlements and subscriptions (a fake store on a FakeRest) turned into camelRun grants, adjustments and refunds (the
// fake camelRun keeps balances, ledger and days as camelRun does); the gateway's events written once and handled on
// the purchases lease, and the reconciler after them; the ops tool's rows; and nothing changed with CREDIT_SKUS unset.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { buyRow, CREDIT_MICRO_USD, parseCreditSkus } from "../src/app/credit-skus.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { Purchases, purchasesReport } from "../src/app/purchases.ts";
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
const PRO = "1565112639636373535";
const skuConfig = Object.entries(IDS).map(([product, id]) => `${product}:${id}`).join(",");
const withPro = parseCreditSkus(`${skuConfig},pro:${PRO}`)!;
const DAY = 24 * 3600_000;

const camelRun = await fakeCamelRun({ listen: false });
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
await credits.local.setSettings({ enabled: true, dailyLimit: 5_000_000 });
await credits.configure();
const purchasesOf = (skus = SKUS, rest = new DiscordRest({ token: "t", baseUrl: discord.url, maxRetries: 0 })) =>
  new Purchases({ db, ownership, rest, credits, skus, applicationId: APP, node: "paid-credits-test" });
const purchases = purchasesOf();
/** One round on the lease, after any a receive started. */
const tick = async (on = purchases) => { await on.settled(); return on.run(); };
const balance = async (user: string) => (await credits.get(user)).balance / CREDIT_MICRO_USD;
const CREDIT = 10_000;
const ledger = async (user: string, kind?: string) => (await credits.ledger(user, { limit: 100 })).entries.filter(entry => !kind || entry.kind === kind);
const paidCharge = async (user: string, rawMicro: number, at = Date.now()) => {
  await credits.local.update(user, { sharedAllowances: { "bot:*": 0 } });
  await credits.local.debit(user, "bot:paid-test", rawMicro / 1e6, undefined, {}, at);
};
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
  assert.equal(withPro.product.get(PRO), "pro");
  assert.deepEqual(buyRow(SKUS).components.map(button => button.sku_id), Object.values(IDS));
  assert.deepEqual(buyRow(withPro).components.map(button => button.sku_id), [...Object.values(IDS), PRO]);
  for (const pro of ["123", IDS.plan, `${PRO},pro:${PRO}`]) assert.throws(() => parseCreditSkus(`${skuConfig},pro:${pro}`));
  for (const off of [undefined, "", "  "]) assert.equal(parseCreditSkus(off), null);
  for (const [value, says] of [
    [`pack500:${IDS.pack500}`, /missing pack1000, pack2500, plan/],
    [`pack500:${IDS.pack500},pack500:${IDS.pack1000},pack2500:${IDS.pack2500},plan:${IDS.plan}`, /names pack500 twice/],
    [`pack500:${IDS.pack500},pack1000:${IDS.pack500},pack2500:${IDS.pack2500},plan:${IDS.plan}`, /one SKU for two products/],
    [`pack500:123,pack1000:${IDS.pack1000},pack2500:${IDS.pack2500},plan:${IDS.plan}`, /is not <product>:<sku id>/],
    [`pack5000:${IDS.pack500},pack1000:${IDS.pack1000},pack2500:${IDS.pack2500},plan:${IDS.plan}`, /is not <product>:<sku id>/],
  ] as const) assert.throws(() => parseCreditSkus(value), says);
});

test("paid on, local credits get the markup, no daily limit and bucket limits; with CREDIT_SKUS unset, those are left as they were", async () => {
  let settings = await credits.local.settings();
  assert.deepEqual([settings.markupBps, settings.dailyLimit, settings.bucketLimits], [7_500, null, { "*": 0, builder: 1_000_000_000_000, "bot:*": 1_000_000_000_000, "decide:*": 0 }]);
  await credits.local.setSettings({ markupBps: 0, dailyLimit: 5_000_000, bucketLimits: {} });
  const withoutPaid = creditsOf();
  const puts: any[] = [];
  const origSet = withoutPaid.local.setSettings.bind(withoutPaid.local);
  withoutPaid.local.setSettings = async (body, sql) => { puts.push(body); return origSet(body, sql); };
  await withoutPaid.configure();
  assert.deepEqual(Object.keys(puts[0]).sort(), ["allowances", "enabled", "sharedAllowances"]);
  settings = await credits.local.settings();
  assert.deepEqual([settings.markupBps, settings.dailyLimit, settings.bucketLimits], [0, 5_000_000, {}]);
  await credits.configure();
  settings = await credits.local.settings();
  assert.deepEqual([settings.markupBps, settings.dailyLimit, settings.bucketLimits], [7_500, null, { "*": 0, builder: 1_000_000_000_000, "bot:*": 1_000_000_000_000, "decide:*": 0 }]);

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
  assert.equal((await balance("300000000000000101")), 500);
  assert.equal(consumes(pack.id), 1);
  assert.equal(pack.consumed, true);
  const recorded = await row(pack.id);
  assert.deepEqual([recorded.owner, recorded.product, recorded.credits, recorded.test, recorded.consumed_at !== null], ["300000000000000101", "pack500", 500, false, true]);
  assert.equal(await purchases.receive("ENTITLEMENT_UPDATE", { ...pack }), true);
  await tick();
  await purchases.reconcile();
  assert.equal((await balance("300000000000000101")), 500);
  assert.equal((await ledger("300000000000000101", "grant")).length, 1);
  assert.equal(consumes(pack.id), 1);
  const { rows: [events] } = await db.query("select count(*)::int as n, count(*) filter (where done_at is not null)::int as done from credit_events where data->>'id' = $1", [pack.id]);
  assert.deepEqual(events, { n: 2, done: 2 });

  // One no event told us of: the reconciler grants and consumes it.
  const missed = store.buy(IDS.pack2500, "300000000000000101");
  await purchases.reconcile();
  assert.equal((await balance("300000000000000101")), 3_150);
  assert.equal(consumes(missed.id), 1);
});

test("a consume Discord refused is tried again; the credit was granted first, once", async () => {
  store.consumeFails = 1;
  const pack = store.buy(IDS.pack1000, "300000000000000102");
  await quiet(async () => { await purchases.receive("ENTITLEMENT_CREATE", { ...pack }); await tick(); });
  assert.equal((await balance("300000000000000102")), 1_050);
  let recorded = await row(pack.id);
  assert.deepEqual([recorded.consumed_at, recorded.consume_tries, pack.consumed], [null, 1, false]);
  assert.match(recorded.consume_error, /500/);
  // Not before its wait is over.
  await tick();
  assert.equal(consumes(pack.id), 1);
  await db.query("update credit_purchases set consume_after = now() where entitlement = $1", [pack.id]);
  await tick();
  recorded = await row(pack.id);
  assert.deepEqual([recorded.consumed_at !== null, consumes(pack.id), pack.consumed, (await balance("300000000000000102"))], [true, 2, true, 1_050]);
});

test("a plan: each month a camelRun lot spent first and expiring at its period's end; a renewal grants the next; its end takes the rest", async () => {
  const user = "300000000000000103";
  const now = Date.now();
  const { subscription, entitlement } = store.subscribe(IDS.plan, user, new Date(now - 3_600_000), new Date(now + 30 * DAY));
  // A pack too: plan credits are spent before it, and it outlives the plan.
  const pack = store.buy(IDS.pack500, user);
  await purchases.receive("ENTITLEMENT_CREATE", { ...pack });
  await purchases.receive("ENTITLEMENT_CREATE", { ...entitlement });
  await purchases.receive("SUBSCRIPTION_CREATE", { ...subscription });
  await tick();
  assert.equal((await balance(user)), 1_500);
  const months = async () => (await credits.local.get(user, [])).lots.filter(lot => lot.key !== null && lot.remaining > 0).map(lot => [lot.key, lot.remaining / CREDIT, lot.expiresAt]);
  const firstKey = `discord-plan:${subscription.id}:${new Date(subscription.current_period_start).toISOString()}`;
  assert.deepEqual((await months()), [[firstKey, 1_000, Date.parse(subscription.current_period_end)]], "the month is a lot that expires at its period's end");
  assert.deepEqual(await purchases.wallet(user), { credits: 1_500, plan: { tier: "plus", provider: "discord", left: 1_000, renewsAt: subscription.current_period_end, endsAt: null } });

  // 350 credits of paid AI (200 raw, +75%): from the month first.
  await paidCharge(user, 2_000_000, Date.now() - DAY);
  assert.equal((await balance(user)), 1_150);
  assert.deepEqual((await purchases.wallet(user)).plan?.left, 650);

  // Its period ends and Discord renews it: a SUBSCRIPTION_UPDATE, and no entitlement event. Local credits take away what is
  // left of the month (an expiry), not camel-bots; the pack's 500 untouched.
  const ended = async (key: string) => {
    await db.query("update end_user_lots set expires_at = $1 where tenant = $2 and end_user = $3 and key in ($4, $5)",
      [Date.now() - 1, credits.local.tenant, user, `entry:${key}`, `lot:${key}`]);
  };
  await ended(firstKey);
  store.renew(subscription, new Date(now + 60 * DAY));
  await purchases.receive("SUBSCRIPTION_UPDATE", { ...subscription });
  await tick();
  assert.equal((await balance(user)), 1_500);
  assert.deepEqual((await ledger(user, "expiry")).map(entry => [entry.amount, entry.metadata.lot]), [[-6_500_000, firstKey]]);
  assert.deepEqual((await ledger(user, "adjustment")), [], "nothing taken away here");
  assert.equal((await ledger(user, "grant")).filter(entry => entry.key.startsWith("discord-plan:")).length, 2);
  const { rows: rowsNow } = await db.query("select lot, expired_at is not null as ended from credit_plan_months where subscription = $1 order by period_start", [subscription.id]);
  assert.deepEqual(rowsNow, [{ lot: true, ended: true }, { lot: true, ended: false }]);
  assert.deepEqual(await purchases.wallet(user), { credits: 1_500, plan: { tier: "plus", provider: "discord", left: 1_000, renewsAt: subscription.current_period_end, endsAt: null } });
  // The reconciler and a repeat change nothing.
  await purchases.receive("SUBSCRIPTION_UPDATE", { ...subscription, status: 0, canceled_at: null, renewal_sku_ids: [] });
  await tick();
  await purchases.reconcile();
  assert.equal((await balance(user)), 1_500);

  // Cancelled, then its period ends: local credits take what is left of the month, 70 credits spent today first.
  await paidCharge(user, 400_000);
  await ended(`discord-plan:${subscription.id}:${new Date(subscription.current_period_start).toISOString()}`);
  entitlement.ends_at = new Date(Date.now() - 60_000).toISOString();
  subscription.status = 1;
  await purchases.receive("ENTITLEMENT_UPDATE", { ...entitlement });
  await tick();
  assert.equal((await balance(user)), 500);
  assert.equal((await row(entitlement.id)).ended_at !== null, true);
  assert.deepEqual(await purchases.wallet(user), { credits: 500, plan: null });
  await purchases.reconcile();
  assert.equal((await balance(user)), 500);
  assert.equal((await ledger(user, "expiry")).length, 2);
});

test("a renewal the gateway missed: the reconciler reads the subscription once the month is over", async () => {
  const user = "300000000000000104";
  const now = Date.now();
  const { subscription, entitlement } = store.subscribe(IDS.plan, user, new Date(now - 30 * DAY), new Date(now - 60_000));
  await quiet(async () => { await purchases.receive("ENTITLEMENT_CREATE", { ...entitlement }); await tick(); });
  // Seen only once its period was over: nothing granted (its credits would expire as they came).
  assert.equal((await balance(user)), 0);
  const reads = () => discord.find("GET", new RegExp(`^/skus/${IDS.plan}/subscriptions\\?user_id=${user}$`)).length;
  const before = reads();
  store.renew(subscription, new Date(now + 30 * DAY));
  await purchases.reconcile();
  assert.equal(reads(), before + 1);
  assert.equal((await balance(user)), 1_000, "the next month's granted");
  assert.equal((await ledger(user, "grant")).length, 1);
  // Now the month runs to the period's end: no read until then.
  await purchases.reconcile();
  assert.equal(reads(), before + 1);
});

test("a refund takes back what was granted, at most the balance; the rest is owed (below zero), and the next purchase repays it", async () => {
  const user = "300000000000000105";
  const pack = store.buy(IDS.pack1000, user);
  await purchases.receive("ENTITLEMENT_CREATE", { ...pack });
  await tick();
  // 700 credits spent.
  await paidCharge(user, 4_000_000);
  assert.equal((await balance(user)), 350);
  pack.deleted = true;
  await quiet(async () => { await purchases.receive("ENTITLEMENT_DELETE", { ...pack }); await tick(); });
  // 350 taken back; the 700 spent are owed: a negative adjustment, the balance below zero.
  assert.equal((await balance(user)), -700);
  const recorded = await row(pack.id);
  assert.deepEqual([recorded.deleted, recorded.clawed_back, recorded.unrecovered], [true, "3500000", "7000000"]);
  assert.deepEqual((await ledger(user, "refund")).map(entry => [entry.amount, entry.key]), [[-3_500_000, `discord-refund:${pack.id}`]]);
  assert.deepEqual((await ledger(user, "adjustment")).map(entry => [entry.amount, entry.key]), [[-7_000_000, `discord-refund-debt:${pack.id}`]]);
  await purchases.reconcile();
  assert.deepEqual([(await ledger(user, "refund")).length, (await ledger(user, "adjustment")).length, (await balance(user))], [1, 1, -700]);
  // Their next pack repays it first: nothing to spend until then, and the wallet says what they owe (below zero).
  assert.deepEqual(await purchases.wallet(user), { credits: -700, plan: null });
  const next = store.buy(IDS.pack1000, user);
  await purchases.receive("ENTITLEMENT_CREATE", { ...next });
  await tick();
  assert.equal((await balance(user)), 350);

  // A plan refunded in its first days, seen only by the reconciler: its month's credits taken back.
  const { entitlement } = store.subscribe(IDS.plan, "300000000000000106", new Date(Date.now() - 3_600_000), new Date(Date.now() + 30 * DAY));
  await purchases.reconcile();
  assert.equal((await balance("300000000000000106")), 1_000);
  entitlement.deleted = true;
  await purchases.reconcile();
  assert.equal((await balance("300000000000000106")), 0);
  assert.deepEqual((await row(entitlement.id)).unrecovered, "0");
  assert.deepEqual(await purchases.wallet("300000000000000106"), { credits: 0, plan: null });
});

test("Application Test Mode purchases are granted, and recorded as tests; the ops tool counts them apart", async () => {
  const user = "300000000000000107";
  const pack = store.buy(IDS.pack2500, user, { type: 4 });
  await purchases.receive("ENTITLEMENT_CREATE", { ...pack });
  await tick();
  assert.equal((await balance(user)), 2_650);
  assert.equal((await row(pack.id)).test, true);
  assert.match((await ledger(user, "grant"))[0]!.reference ?? "", /\(test\)$/);

  const tool = opsTools(db, []).find(entry => entry.name === "purchases")!;
  const report = await tool.run({ days: 2 }) as { rows: Array<Record<string, number | string>>; summary: Record<string, unknown> };
  assert.equal(report.rows.length, 2);
  const today = report.rows.at(-1)!;
  assert.equal(today.day, new Date().toISOString().slice(0, 10));
  // The earlier tests' sales: packs 500 x2 (one with the plan), 1,050 x3 (one after a refund), 2,650 x1; two plan
  // starts today (the third was granted two days ago), and a missed renewal's month, seen first, counted as a start too;
  // one renewal; two refunds, one a plan's month.
  assert.deepEqual([today.pack500, today.pack1000, today.pack2500, today.plan_starts, today.plan_renewals, today.tests], [2, 3, 1, 3, 1, 1]);
  assert.equal(today.gross_usd, Math.round((2 * 4.99 + 3 * 9.99 + 24.99 + 4 * 9.99) * 100) / 100);
  assert.equal(today.refunds, 2);
  assert.equal(today.credits_clawed_back, 350 + 1_000);
  assert.equal(today.credits_unrecovered, 700);
  assert.deepEqual([report.summary.live_plans, report.summary.events_failing, report.summary.unconsumed], [1, 0, 0]);
});

test("a refund of an older pack takes and names the credits it granted", async () => {
  const user = "300000000000000115";
  const pack = store.buy(IDS.pack1000, user, { consumed: true });
  await db.query(`insert into credit_purchases (entitlement, owner, sku, product, type, test, credits, granted_at, consumed_at)
    values ($1, $2, $3, 'pack1000', 1, false, 1000, now(), now())`, [pack.id, user, pack.sku_id]);
  await credits.grant(user, { amount: 10_000_000, key: `discord:${pack.id}`, reference: "1000 credits bought in Discord" });
  pack.deleted = true;
  await purchases.receive("ENTITLEMENT_DELETE", { ...pack });
  await tick();
  assert.equal((await balance(user)), 0);
  assert.deepEqual((await ledger(user, "refund")).map(entry => [entry.amount, entry.reference]), [[-10_000_000, "Refunded in Discord: 1000 credits"]]);
  await purchases.reconcile();
  assert.equal((await ledger(user, "refund")).length, 1);
});

test("a spend: taken once per key, refused whole when the balance is short, recorded", async () => {
  const user = "300000000000000108";
  const pack = store.buy(IDS.pack500, user);
  await purchases.receive("ENTITLEMENT_CREATE", { ...pack });
  await tick();
  assert.equal(await purchases.spend(user, 100, "made-with:bot1:2026-10-28", "No Made with camelAI on @mochi for 30 days"), true);
  assert.equal((await balance(user)), 400);
  assert.equal(await purchases.spend(user, 100, "made-with:bot1:2026-10-28", "No Made with camelAI on @mochi for 30 days"), true);
  assert.equal((await balance(user)), 400);
  assert.equal(await purchases.spend(user, 500, "made-with:bot2:2026-10-28", "No Made with camelAI on @quizzy for 30 days"), false);
  assert.equal((await balance(user)), 400);
  // camelRun refuses a key used again with other words (a bot renamed, were its name in them): why the made-with
  // switch's reference names the bot by its id.
  await assert.rejects(purchases.spend(user, 100, "made-with:bot1:2026-10-28", "No Made with camelAI on @mochi2 for 30 days"), /another entry|IDEMPOTENCY_CONFLICT|409/);
  assert.equal((await balance(user)), 400);
  const { rows } = await db.query("select key, credits from credit_spends where owner = $1", [user]);
  assert.deepEqual(rows, [{ key: "made-with:bot1:2026-10-28", credits: 100 }]);
  await assert.rejects(purchases.spend(user, 0.5, "made-with:bot3:2026-10-28", "x"), /whole number/);
  // camelRun's ledger says what it was: a spend, not a refund.
  assert.deepEqual((await ledger(user)).filter(entry => entry.key === "made-with:bot1:2026-10-28").map(entry => [entry.kind, entry.amount]), [["spend", -1_000_000]]);
  // A spend posted as a refund before spends: its key again (a renewal retried) is camelRun's conflict, and taken already.
  await credits.refund(user, { amount: 1_000_000, key: "made-with:bot4:2026-10-01", reference: "No Made with camelAI on bot4 for 30 days", metadata: { spend: true } });
  await db.query("insert into credit_spends (key, owner, credits, reference) values ('made-with:bot4:2026-10-01', $1, 100, 'No Made with camelAI on bot4 for 30 days')", [user]);
  assert.equal((await balance(user)), 300);
  assert.equal(await purchases.spend(user, 100, "made-with:bot4:2026-10-01", "No Made with camelAI on bot4 for 30 days"), true);
  assert.equal((await balance(user)), 300, "not taken twice");
});

test("a plan month bought later in a day: what was spent that day before it (from packs, an earlier month) isn't taken from the new month", async () => {
  const user = "300000000000000110";
  const pack = store.buy(IDS.pack500, user);
  await purchases.receive("ENTITLEMENT_CREATE", { ...pack });
  await tick();
  // 350 credits of paid AI (200 raw, +75%) spent today, from the pack, before the plan.
  await paidCharge(user, 2_000_000);
  assert.equal((await balance(user)), 150);
  const { subscription, entitlement } = store.subscribe(IDS.plan, user, new Date(Date.now() - 60_000), new Date(Date.now() + 30 * DAY));
  await purchases.receive("ENTITLEMENT_CREATE", { ...entitlement });
  await purchases.receive("SUBSCRIPTION_CREATE", { ...subscription });
  await tick();
  assert.equal((await balance(user)), 1_150);
  assert.equal((await purchases.wallet(user)).plan?.left, 1_000, "the morning's 350 were the pack's");
  // Spent after it: the month's.
  await paidCharge(user, 400_000);
  assert.equal((await purchases.wallet(user)).plan?.left, 930);
});

test("a cancelled plan: the wallet says when it ends, not that it renews; resumed, it renews again; past its end, it's over", async () => {
  const user = "300000000000000111";
  const now = Date.now();
  const { subscription, entitlement } = store.subscribe(IDS.plan, user, new Date(now - 3_600_000), new Date(now + 30 * DAY));
  await purchases.receive("ENTITLEMENT_CREATE", { ...entitlement });
  await purchases.receive("SUBSCRIPTION_CREATE", { ...subscription });
  await tick();
  assert.deepEqual((await purchases.wallet(user)).plan, { tier: "plus", provider: "discord", left: 1_000, renewsAt: subscription.current_period_end, endsAt: null });
  // Cancelled in Discord: ENDING (2), paid to its period's end; Discord sends no entitlement event.
  await purchases.receive("SUBSCRIPTION_UPDATE", { ...subscription, status: 2, canceled_at: new Date().toISOString() });
  await tick();
  assert.deepEqual((await purchases.wallet(user)).plan, { tier: "plus", provider: "discord", left: 1_000, renewsAt: null, endsAt: subscription.current_period_end });
  // Resumed: ACTIVE (0) again.
  await purchases.receive("SUBSCRIPTION_UPDATE", { ...subscription, status: 0, canceled_at: null });
  await tick();
  assert.deepEqual((await purchases.wallet(user)).plan, { tier: "plus", provider: "discord", left: 1_000, renewsAt: subscription.current_period_end, endsAt: null });
  // Cancelled again, and its period over before Discord says the entitlement ended: no plan.
  await purchases.receive("SUBSCRIPTION_UPDATE", { ...subscription, status: 2, current_period_end: new Date(Date.now() - 60_000).toISOString() });
  await tick();
  assert.equal((await purchases.wallet(user)).plan, null);
});

test("more than 100 plan entitlements: the reconciler lists them all, oldest first, and grants the oldest one no event told of", async () => {
  const user = "300000000000000112";
  // The oldest: a live plan the gateway never told of.
  const { entitlement: oldest } = store.subscribe(IDS.plan, user, new Date(Date.now() - 3_600_000), new Date(Date.now() + 30 * DAY));
  // Then 101 plans of others, ended long ago (newer ids: Discord lists these first without `after`).
  for (let i = 0; i < 101; i++) {
    store.buy(IDS.plan, `3000000000001${String(i).padStart(5, "0")}`, { type: 8, starts_at: new Date(Date.now() - 90 * DAY).toISOString(), ends_at: new Date(Date.now() - 60 * DAY).toISOString() });
  }
  const pages = () => discord.find("GET", new RegExp(`^/applications/${APP}/entitlements\\?sku_ids=${IDS.plan}&`));
  const before = pages().length;
  const logs = console.log;
  console.log = () => {};
  try { await purchases.reconcile(); } finally { console.log = logs; }
  assert.equal((await balance(user)), 1_000);
  assert.equal((await row(oldest.id)).owner, user);
  const asked = pages().slice(before);
  assert.ok(asked.length >= 2 && asked.every(request => /[?&]after=\d+/.test(request.path)), asked.map(request => request.path).join(" "));
  assert.match(asked[0]!.path, /[?&]after=0(&|$)/);
});

test("an event that keeps failing is given up after 30 tries, loudly; the reconciler still grants it", async () => {
  const user = "300000000000000113";
  const pack = store.buy(IDS.pack500, user);
  const origPost = credits.local.post.bind(credits.local);
  let failPost = true;
  credits.local.post = async (...args) => { if (failPost) throw new Error("400 bad post"); return origPost(...args); };
  try {
    await quiet(async () => { await purchases.receive("ENTITLEMENT_CREATE", { ...pack }); await tick(); });
    const event = async () => (await db.query("select tries, done_at, error from credit_events where data->>'id' = $1", [pack.id])).rows[0];
    assert.deepEqual([(await event()).tries, (await event()).done_at], [1, null]);
    // Its 29th failure was the last but one.
    await db.query("update credit_events set tries = 29, next_at = now() where data->>'id' = $1", [pack.id]);
    await quiet(() => tick());
    const given = await event();
    assert.equal(given.tries, 30);
    assert.ok(given.done_at !== null);
    assert.match(given.error, /^given up after 30 tries: /);
    const { rows: [said] } = await db.query("select detail from ops_events where kind = 'purchase_event_abandoned' order by id desc limit 1");
    assert.equal(said.detail.id, pack.id);
    assert.equal((await balance(user)), 0);
    failPost = false;
    await purchases.reconcile();
    assert.equal((await balance(user)), 500);
  } finally {
    credits.local.post = origPost;
  }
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
  assert.equal((await balance(user)), 500);
  const { rows: [held] } = await db.query("select done_at, error from credit_events where data->>'id' = $1", [entitlement.id]);
  assert.equal(held.done_at, null);
  assert.match(held.error, /plan's SKU is not confirmed/);
  const { rows: [said] } = await db.query("select detail from ops_events where kind = 'credit_skus_wrong' order by id desc limit 1");
  assert.deepEqual(said.detail.wrong, [{ product: "plan", sku: "1565112639636373533", type: 6, want: 5 }]);
  // That event is ours to leave for the right configuration.
  await db.query("update credit_events set done_at = now() where done_at is null");
});

test("stopped (a drain): an event received is written down but starts no round here; the round under way is waited for", async () => {
  // A node that takes the lease (the test before left it to another).
  await db.query("delete from bot_owners where bot = 'ops:purchases'");
  const holder = purchasesOf();
  assert.ok(await quiet(() => tick(holder)), "it holds the lease");
  const user = "300000000000000114";
  const pack = store.buy(IDS.pack500, user);
  holder.stop();
  assert.equal(await holder.receive("ENTITLEMENT_CREATE", { ...pack }), true);
  assert.equal(await holder.run(), undefined);
  await holder.settled();
  const { rows: [event] } = await db.query("select done_at from credit_events where data->>'id' = $1", [pack.id]);
  assert.equal(event.done_at, null, "left for the node that holds the lease next");
  assert.equal((await balance(user)), 0);
});

test("Discord subscription groups grant only the upgrade delta, keep the highest active tier, and refund once", async () => {
  store.sku(PRO, 5, "camelBot Pro");
  const on = purchasesOf(withPro);
  await on.checkSkus();
  const user = "300000000000000871";
  const start = new Date(Date.now() - DAY), end = new Date(Date.now() + 29 * DAY);
  const { subscription, entitlement: plus } = store.subscribe(IDS.plan, user, start, end);
  await on.entitlement(plus);
  const pro = store.buy(PRO, user);
  subscription.sku_ids.push(PRO);
  subscription.entitlement_ids.push(pro.id);
  await on.subscription(subscription);
  await on.entitlement(pro);
  await on.subscription(subscription);
  assert.equal(consumes(pro.id), 0);
  assert.deepEqual(await on.wallet(user), {
    credits: 2200, plan: { tier: "pro", provider: "discord", left: 2200, renewsAt: end.toISOString(), endsAt: null },
  });
  const lots = (await credits.local.get(user, [])).lots;
  assert.equal(lots.find(lot => lot.key === `discord-plan-upgrade:${subscription.id}:${start.toISOString()}:pro`)?.remaining, 1200 * CREDIT);
  assert.deepEqual((await db.query("select credits, tier, entitlement from credit_plan_months where subscription = $1", [subscription.id])).rows,
    [{ credits: 2200, tier: "pro", entitlement: pro.id }]);

  // An old entitlement's final event must leave the upgraded month alone.
  await on.entitlement({ ...plus, deleted: true });
  assert.equal((await on.wallet(user)).plan?.left, 2200);
  await on.entitlement(store.buy(IDS.pack500, user));
  await on.entitlement({ ...pro, deleted: true });
  await on.entitlement({ ...pro, deleted: true });
  assert.deepEqual(await on.wallet(user), { credits: 500, plan: null });
  assert.deepEqual((await credits.local.get(user, [])).lots.filter(lot => lot.remaining > 0).map(lot => [lot.key, lot.remaining]), [[null, 500 * CREDIT]]);
});

test("Pro grants 2,200 per period and outranks a more recent Plus entitlement until its paid-through date", async () => {
  store.sku(PRO, 5, "camelBot Pro");
  const on = purchasesOf(withPro);
  await on.checkSkus();
  const user = "300000000000000872";
  const before = (await purchasesReport(db, 1)).summary;
  const { subscription, entitlement } = store.subscribe(PRO, user, new Date(Date.now() - DAY), new Date(Date.now() + 29 * DAY));
  await on.entitlement(entitlement);
  const plus = store.subscribe(IDS.plan, user, new Date(), new Date(Date.now() + 30 * DAY));
  await on.entitlement(plus.entitlement);
  const after = (await purchasesReport(db, 1)).summary;
  assert.equal(after.plan_starts - before.plan_starts, 2);
  assert.equal(Math.round((after.gross_usd - before.gross_usd) * 100), 1999 + 999);
  assert.equal(after.credits_granted - before.credits_granted, 3200);
  assert.deepEqual((await on.wallet(user)).plan, { tier: "pro", provider: "discord", left: 2200, renewsAt: subscription.current_period_end, endsAt: null });
  await on.subscription({ ...subscription, status: 2, current_period_end: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await on.wallet(user)).plan?.tier, "plus");
});

test("a Pro replacement is funded when Discord delivers the Plus refund first", async () => {
  store.sku(PRO, 5, "camelBot Pro");
  const on = purchasesOf(withPro);
  await on.checkSkus();
  const user = "300000000000000873";
  const { subscription, entitlement: plus } = store.subscribe(IDS.plan, user, new Date(Date.now() - DAY), new Date(Date.now() + 29 * DAY));
  await on.entitlement(plus);
  await on.entitlement({ ...plus, deleted: true });
  assert.equal((await on.wallet(user)).credits, 0);
  const pro = store.buy(PRO, user);
  subscription.sku_ids = [PRO];
  subscription.entitlement_ids = [pro.id];
  await on.subscription(subscription);
  await on.subscription(subscription);
  assert.deepEqual(await on.wallet(user), { credits: 2200,
    plan: { tier: "pro", provider: "discord", left: 2200, renewsAt: subscription.current_period_end, endsAt: null } });
  await on.entitlement({ ...pro, deleted: true });
  assert.deepEqual(await on.wallet(user), { credits: 0, plan: null });
});
