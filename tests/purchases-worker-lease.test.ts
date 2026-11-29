import assert from "node:assert/strict";
import { after, test } from "node:test";
import { CREDIT_MICRO_USD, parseCreditSkus } from "../src/app/credit-skus.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { PURCHASES_LEASE_KEY, PURCHASES_RECONCILED_AT_KEY, Purchases } from "../src/app/purchases.ts";
import { migrate } from "../src/db.ts";
import { DiscordRest } from "../src/discord/index.ts";
import { Ownership } from "../src/storage/index.ts";
import { handleWorkerRequest, type WorkerEnv } from "../cloudflare-worker/src/worker-node.ts";
import type { WorkerQueueJob } from "../cloudflare-worker/src/request-scope.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, FakeStore } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const APP = "1556800379226951699";
const IDS = {
  pack500: "1565112043063746730",
  pack1000: "1565112331611021532",
  pack2500: "1565112515149570238",
  plan: "1565112639636373534",
};
const SKUS = parseCreditSkus(`pack500:${IDS.pack500},pack1000:${IDS.pack1000},pack2500:${IDS.pack2500},plan:${IDS.plan}`)!;

const camelRun = await fakeCamelRun();
const { pool } = await testDatabase();
const db = pool();
await migrate(db);
const discord = await new FakeRest().start();
const store = new FakeStore(APP);
for (const product of ["pack500", "pack1000", "pack2500"] as const) store.sku(IDS[product], 3);
store.sku(IDS.plan, 5, "camelBot Plus");
discord.handler = (req) => store.handle(req);

const credits = new EndUserCredits({
  db,
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey },
  builderDailyUsd: 1,
  botDailyUsd: 1,
  triageDailyUsd: 10,
  paid: true,
});
await credits.configure();

after(async () => {
  await discord.stop();
  await camelRun.close();
});

const entitlementListCalls = () =>
  discord.find("GET", new RegExp(`^/applications/${APP}/entitlements\\?`));

const balance = async (user: string) => (await credits.get(user)).balance / CREDIT_MICRO_USD;

test("Purchases persists purchases_reconciled_at in ops_state so fresh Worker invocations reconcile at most once per 5m", async () => {
  await db.query("delete from ops_state where key in ($1, $2)", [PURCHASES_RECONCILED_AT_KEY, PURCHASES_LEASE_KEY]);
  await db.query("delete from bot_owners where bot = 'ops:purchases'");

  // Worker 1: first run in fresh DB runs full 31-day reconcile and persists `purchases_reconciled_at`.
  const own1 = new Ownership(db, { node: "cf-worker-p1" });
  const p1 = new Purchases({
    db, ownership: own1, rest: new DiscordRest({ token: "t", baseUrl: discord.url, maxRetries: 0 }),
    credits, skus: SKUS, applicationId: APP, node: "cf-worker-p1",
  });
  const before1 = entitlementListCalls().length;
  assert.ok(await p1.run());
  await own1.close();
  const after1 = entitlementListCalls().length;
  assert.ok(after1 > before1, "first run performed full entitlement reconciliation");
  const { rows: [persisted] } = await db.query<{ value: string }>("select value from ops_state where key = $1", [PURCHASES_RECONCILED_AT_KEY]);
  assert.ok(persisted && Number(persisted.value) > 0, "purchases_reconciled_at persisted in ops_state");

  // Worker 2 (fresh isolate seconds later): receives a new pack purchase and runs.
  // Must grant & consume the pack immediately via handleEvents() WITHOUT running full 31-day reconcile!
  const user = "300000000000000901";
  const pack = store.buy(IDS.pack500, user);
  const own2 = new Ownership(db, { node: "cf-worker-p2" });
  const p2 = new Purchases({
    db, ownership: own2, rest: new DiscordRest({ token: "t", baseUrl: discord.url, maxRetries: 0 }),
    credits, skus: SKUS, applicationId: APP, node: "cf-worker-p2",
  });
  assert.equal(await p2.receive("ENTITLEMENT_CREATE", { ...pack }, { run: false }), true);
  assert.ok(await p2.run());
  await own2.close();
  assert.equal(await balance(user), 500, "purchase event was granted immediately");
  assert.equal(entitlementListCalls().length, after1, "fresh Worker skipped full 31-day reconcile within 5m window");

  // Backdate `purchases_reconciled_at` by 6 minutes: Worker 3 MUST run full reconcile again.
  const sixMinAgo = Date.now() - 6 * 60_000;
  await db.query("update ops_state set value = $2, updated_at = now() - interval '6 minutes' where key = $1", [PURCHASES_RECONCILED_AT_KEY, String(sixMinAgo)]);
  const own3 = new Ownership(db, { node: "cf-worker-p3" });
  const p3 = new Purchases({
    db, ownership: own3, rest: new DiscordRest({ token: "t", baseUrl: discord.url, maxRetries: 0 }),
    credits, skus: SKUS, applicationId: APP, node: "cf-worker-p3",
  });
  assert.ok(await p3.run());
  await own3.close();
  assert.ok(entitlementListCalls().length > after1, "reconcile ran again once 5m window elapsed");
  const { rows: [updated] } = await db.query<{ value: string }>("select value from ops_state where key = $1", [PURCHASES_RECONCILED_AT_KEY]);
  assert.ok(Number(updated!.value) > sixMinAgo, "purchases_reconciled_at updated after reconcile");
});

test("Purchases.exclusive uses an expiring ops_state lease with zero idle-in-transaction Postgres sessions and serializes concurrent Workers", async () => {
  await db.query("delete from ops_state where key in ($1, $2)", [PURCHASES_RECONCILED_AT_KEY, PURCHASES_LEASE_KEY]);
  await db.query("delete from bot_owners where bot = 'ops:purchases'");

  let releaseRest!: () => void;
  const restGate = new Promise<void>((resolve) => { releaseRest = resolve; });
  let enteredRest!: () => void;
  const restEntered = new Promise<void>((resolve) => { enteredRest = resolve; });

  const prevHandler = discord.handler;
  let heldOnce = false;
  discord.handler = async (req) => {
    if (!heldOnce && req.path === `/applications/${APP}/skus`) {
      heldOnce = true;
      enteredRest();
      await restGate;
    }
    return store.handle(req);
  };

  const own1 = new Ownership(db, { node: "cf-worker-excl-1" });
  const own2 = new Ownership(db, { node: "cf-worker-excl-2" });
  const p1 = new Purchases({
    db, ownership: own1, rest: new DiscordRest({ token: "t", baseUrl: discord.url, maxRetries: 0 }),
    credits, skus: SKUS, applicationId: APP, node: "cf-worker-excl-1",
  });
  const p2 = new Purchases({
    db, ownership: own2, rest: new DiscordRest({ token: "t", baseUrl: discord.url, maxRetries: 0 }),
    credits, skus: SKUS, applicationId: APP, node: "cf-worker-excl-2",
  });

  try {
    const run1 = p1.run();
    await restEntered;

    // Lease row exists in ops_state while p1 is awaiting external Discord REST.
    const { rows: leaseRows } = await db.query("select key, value from ops_state where key = $1", [PURCHASES_LEASE_KEY]);
    assert.equal(leaseRows.length, 1);

    // Zero Postgres connections are held `idle in transaction` during external HTTP calls!
    const { rows: [idleTx] } = await db.query<{ n: number }>(
      "select count(*)::int as n from pg_stat_activity where datname = current_database() and state = 'idle in transaction'",
    );
    assert.equal(idleTx!.n, 0, "no open idle-in-transaction Postgres session during Discord REST calls");

    // Concurrent support repair on another Worker sees the active lease and refuses rather than racing.
    const user = "300000000000000902";
    const pack = store.buy(IDS.pack500, user);
    await assert.rejects(p2.reconcilePurchase(user, pack.id), /Purchases are busy/);

    releaseRest();
    assert.ok(await run1);

    // Lease released cleanly once work finishes.
    const { rows: afterRows } = await db.query("select key from ops_state where key = $1", [PURCHASES_LEASE_KEY]);
    assert.equal(afterRows.length, 0);

    // Expired lease (crashed Worker) is taken over automatically.
    await db.query("insert into ops_state (key, value, updated_at) values ($1, 'crashed-token', now() - interval '3 minutes')", [PURCHASES_LEASE_KEY]);
    const repaired = await p2.reconcilePurchase(user, pack.id);
    assert.equal(repaired.entitlement, pack.id);
    assert.equal(await balance(user), 500);
  } finally {
    discord.handler = prevHandler;
    await own1.close();
    await own2.close();
  }
});

test("/_internal/gateway/dispatch records ENTITLEMENT_CREATE without inline reconcile and enqueues purchases_reconcile immediately on SLOW_QUEUE", async () => {
  await db.query("delete from ops_state where key in ($1, $2)", [PURCHASES_RECONCILED_AT_KEY, PURCHASES_LEASE_KEY]);
  await db.query("delete from bot_owners where bot = 'ops:purchases'");

  const sent: Array<{ body: WorkerQueueJob; delaySeconds?: number }> = [];
  const slowQueue: NonNullable<WorkerEnv["SLOW_QUEUE"]> = {
    async send(body, opts) { sent.push({ body, delaySeconds: opts?.delaySeconds }); },
    async sendBatch(items) { for (const item of items) sent.push({ body: item.body, delaySeconds: item.delaySeconds }); },
  };
  const user = "300000000000000903";
  const pack = store.buy(IDS.pack500, user);
  const requestsBefore = discord.requests.length;

  const env: WorkerEnv = {
    INTERNAL_SECRET: "gw-secret",
    DISCORD_APPLICATION_ID: APP,
    DISCORD_BOT_TOKEN: "t",
    CREDIT_SKUS: `pack500:${IDS.pack500},pack1000:${IDS.pack1000},pack2500:${IDS.pack2500},plan:${IDS.plan}`,
    SLOW_QUEUE: slowQueue,
  };
  const req = new Request("https://internal/_internal/gateway/dispatch", {
    method: "POST",
    headers: { "content-type": "application/json", "x-internal-secret": "gw-secret" },
    body: JSON.stringify({ source: "shared", type: "ENTITLEMENT_CREATE", data: { ...pack } }),
  });
  const fetchCalls: string[] = [];
  const res = await handleWorkerRequest(req, env, undefined, {
    db,
    fetch: (input, init) => {
      fetchCalls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return globalThis.fetch(input, init);
    },
    mode: "dispatch",
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; purchaseRecorded: boolean };
  assert.equal(body.ok, true);
  assert.equal(body.purchaseRecorded, true);

  // Zero Discord REST / outbound HTTP calls during gateway dispatch HTTP request!
  assert.deepEqual(fetchCalls, [], "gateway dispatch must not call Discord REST or reconcile inline");
  assert.equal(discord.requests.length, requestsBefore, "gateway dispatch must not call Discord REST or reconcile inline");
  // Recorded durably in credit_events and enqueued onto SLOW_QUEUE with no artificial delay.
  const { rows } = await db.query("select done_at from credit_events where data->>'id' = $1", [pack.id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.done_at, null);
  assert.deepEqual(sent, [{ body: { kind: "purchases_reconcile" }, delaySeconds: undefined }]);
});
