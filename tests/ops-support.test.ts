import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { OAuth } from "../src/api/oauth.ts";
import { createOpsMcp, opsTools } from "../src/ops/mcp.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { PURCHASES_LEASE_KEY, Purchases } from "../src/app/purchases.ts";
import { parseCreditSkus, CREDIT_MICRO_USD } from "../src/app/credit-skus.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { Ownership } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, FakeStore } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const actor = "300000000000000001", reader = "300000000000000002", owner = "300000000000000003";
const app = "500000000000000001";
const ids = { pack500: "600000000000000001", pack1000: "600000000000000002", pack2500: "600000000000000003", plan: "600000000000000004" };
const skus = parseCreditSkus(Object.entries(ids).map(([name,id]) => `${name}:${id}`).join(","))!;
const { pool } = await testDatabase();
const db = pool();
const camel = await fakeCamelRun();
const rest = await new FakeRest().start();
const store = new FakeStore(app);
for (const [product,id] of Object.entries(ids)) store.sku(id, product === "plan" ? 5 : 3);
rest.handler = req => store.handle(req);
const credits = new EndUserCredits({ db, camelRun: { url: camel.url, apiKey: camel.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 10, paid: true });
const purchases = new Purchases({ db, credits, ownership: new Ownership(db, { node: "support-test" }), rest: new DiscordRest({ token: "fake", baseUrl: rest.url, maxRetries: 0 }), skus, applicationId: app, node: "support-test" });
after(async () => { await rest.stop(); await camel.close(); });
await db.query("insert into users(id,name) values($1,'Customer'),($2,'Operator')", [owner, actor]);
await db.query("insert into issue_reports(id,owner,kind,summary,details,context) values('support-report',$1,'bug','Missing purchase','test','{}')", [owner]);
let who = actor;
const oauth = {
  authenticate: async (header: string | null, resource: string) => header === "Bearer ops" && resource === "ops" ? { owner: who } : undefined,
  opsUser: (user: string) => [actor,reader].includes(user), reached: () => "https://bots.example",
} as unknown as OAuth;
const config = { db, oauth, team: [actor,reader], supportUsers: [actor], support: { credits, purchases }, node: "support-test" };
const handle = createOpsMcp(config);
const args = { user: owner, reason: "isolated support test" };
async function rpc(name: string, input: object, handler = handle, token = "ops") {
  const response = await handler(new Request("https://bots.example/ops/mcp", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }) }));
  return { status: response.status, ...(await response.json()) };
}
const good = (reply: any) => { assert.ok(!reply.result.isError, JSON.stringify(reply)); return reply.result.structuredContent; };
const bad = (reply: any) => assert.equal(reply.result.isError, true, JSON.stringify(reply));
const balance = async (user = owner, src = credits) => (await src.local.get(user)).balance / CREDIT_MICRO_USD;
const ledger = async (user = owner) => (await credits.local.ledger(user, { limit: 200 })).entries;
const lots = async (user = owner) => (await credits.local.get(user)).lots;

test("support is MCP-only; ops OAuth, team membership and separate opt-in write authorization", async () => {
  assert.ok(!opsTools(db, [actor]).some(tool => tool.name.startsWith("customer_") || tool.name === "report_reply" || tool.name === "purchase_reconcile"));
  for (const name of ["customer_purchases", "customer_credit_ledger", "report_reply", "purchase_reconcile"]) {
    assert.equal((await rpc(name, args, handle, "read-token")).status, 401);
    who = "outsider";
    assert.equal((await rpc(name, args)).status, 403);
    who = actor;
  }
  const reply = { report: "support-report", text: "We are checking", request_key: "permission-test", reason: "test" };
  who = reader;
  good(await rpc("customer_purchases", args));
  bad(await rpc("report_reply", reply));
  const pack = store.buy(ids.pack500, owner);
  bad(await rpc("purchase_reconcile", { ...args, entitlement: pack.id }));
  who = actor;
  for (const supportUsers of [undefined, []]) bad(await rpc("report_reply", reply, createOpsMcp({ ...config, supportUsers })));
  bad(await rpc("report_reply", reply, createOpsMcp({ ...config, team: [reader] })));
  assert.equal(await balance(), 0);
});

test("strict bad inputs reject unknown fields, names, amounts, unsafe pagination and blank reasons before work", async () => {
  for (const input of [{ ...args, user: "Customer" }, { ...args, reason: " " }, { ...args, limit: 101 }, { ...args, limit: 1.1 }, { ...args, sql: "select 1" }]) bad(await rpc("customer_purchases", input));
  for (const before of [-1, 1.1, Number.MAX_SAFE_INTEGER + 1]) bad(await rpc("customer_credit_ledger", { ...args, before }));
  for (const extra of [{ entitlement: "guess" }, { entitlement: "600000000000000009", credits: 500 }, { entitlement: "600000000000000009", period: "2026-01" }]) bad(await rpc("purchase_reconcile", { ...args, ...extra }));
  for (const extra of [{ text: " " }, { text: "x".repeat(4001) }, { author: "spoof" }, { request_key: "short" }, { report: "bad report" }]) bad(await rpc("report_reply", { report: "support-report", text: "Test", request_key: "validation-test", reason: "test", ...extra }));
});

test("reply retries and concurrent calls queue once, authenticated author and audit commit together", async () => {
  const input = { report: "support-report", text: "We are investigating the purchase.", request_key: "reply-once", reason: "operator request" };
  const results = await Promise.all([rpc("report_reply", input), rpc("report_reply", input)]);
  const a = good(results[0]), b = good(results[1]);
  assert.equal(a.message, b.message);
  assert.deepEqual([a.replayed,b.replayed].sort(), [false,true]);
  assert.equal(good(await rpc("report_reply", input)).message, a.message);
  bad(await rpc("report_reply", { ...input, text: "Changed" }));
  bad(await rpc("report_reply", { ...input, report: owner, request_key: "no-user-fallback" }));
  const { rows: [message] } = await db.query("select * from team_messages where id=$1", [a.message]);
  assert.equal(message.author, actor);
  assert.equal(message.owner, owner);
  const { rows } = await db.query("select detail from ops_events where kind='team_reply' and detail->>'message'=$1", [a.message]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].detail.by, actor);
  assert.ok(!JSON.stringify(rows).includes(input.text));
});

test("reply insertion/audit failure rolls back; retry after failure succeeds once", async () => {
  await db.query(`create function reject_support_reply() returns trigger language plpgsql as $$ begin
    if NEW.kind='team_reply' then raise exception 'test audit unavailable'; end if; return NEW; end $$`);
  await db.query("create trigger reject_support_reply before insert on ops_events for each row execute function reject_support_reply()");
  const input = { report: "support-report", text: "Failure test", request_key: "reply-failure", reason: "test" };
  const before = (await db.query("select count(*)::int as n from team_messages")).rows[0].n;
  bad(await rpc("report_reply", input));
  assert.equal((await db.query("select count(*)::int as n from team_messages")).rows[0].n, before);
  assert.equal((await db.query("select * from support_reply_requests where key=$1", [input.request_key])).rows.length, 0);
  await db.query("drop trigger reject_support_reply on ops_events");
  good(await rpc("report_reply", input));
  bad(await rpc("report_reply", { ...input, report: "missing-report", request_key: "reply-missing" }));
});

test("pack repair uses original entitlement key across concurrent retries and normal reconciliation", async () => {
  const pack = store.buy(ids.pack500, owner);
  const input = { ...args, entitlement: pack.id };
  const before = await balance();
  const concurrent = await Promise.all([rpc("purchase_reconcile", input), rpc("purchase_reconcile", input)]);
  assert.ok(concurrent.some(result => !result.result.isError));
  for (const result of concurrent.filter(result => result.result.isError)) assert.match(result.result.content[0].text, /busy/);
  good(await rpc("purchase_reconcile", input));
  await purchases.entitlement(pack);
  assert.equal((await balance()) - before, 500);
  assert.equal((await ledger(owner)).filter(e => e.key === `discord:${pack.id}`).length, 1);
  assert.equal(good(await rpc("customer_purchases", args)).purchases.filter((p: any) => p.entitlement === pack.id).length, 1);
  const page = good(await rpc("customer_credit_ledger", { ...args, limit: 1 }));
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].key, `discord:${pack.id}`);
  assert.equal(page.rows[0].credits, 500);
  assert.ok(!JSON.stringify(page).includes('"metadata"'));
});

test("repair refuses wrong owner/app/SKU/id/type, revoked, expired, future and unconfirmed consumed packs", async () => {
  const before = await balance();
  for (const extra of [{ user_id: reader }, { application_id: "500000000000000002" }, { sku_id: "600000000000000009" }, { type: 5 }, { ends_at: new Date(Date.now()-1000).toISOString() }, { starts_at: new Date(Date.now()+60000).toISOString() }, { starts_at: "invalid" }, { consumed: true }]) {
    const pack = store.buy(ids.pack500, owner, extra);
    bad(await rpc("purchase_reconcile", { ...args, entitlement: pack.id }));
  }
  const revoked = store.buy(ids.pack500, owner, { deleted: true });
  bad(await rpc("purchase_reconcile", { ...args, entitlement: revoked.id }));
  const localRevoked = store.buy(ids.pack500, owner);
  await db.query("insert into credit_purchases(entitlement,owner,sku,product,type,test,deleted) values($1,$2,$3,'pack500',1,false,true)", [localRevoked.id,owner,ids.pack500]);
  bad(await rpc("purchase_reconcile", { ...args, entitlement: localRevoked.id }));
  const pack = store.buy(ids.pack500, owner);
  store.skus.find(s => s.id === ids.pack500)!.type = 5;
  bad(await rpc("purchase_reconcile", { ...args, entitlement: pack.id }));
  store.skus.find(s => s.id === ids.pack500)!.type = 3;
  assert.equal(await balance(), before);
});

test("plan repair retains original subscription period key and expiry, refuses expired/inactive/mismatched periods", async () => {
  const start = new Date(Date.now()-86400000), end = new Date(Date.now()+86400000);
  const { subscription, entitlement } = store.subscribe(ids.plan, owner, start, end);
  const input = { ...args, entitlement: entitlement.id };
  const before = await balance();
  good(await rpc("purchase_reconcile", input));
  good(await rpc("purchase_reconcile", input));
  assert.equal((await balance()) - before, 1000);
  const entry = (await ledger(owner)).find(e => e.key === `discord-plan:${subscription.id}:${start.toISOString()}`)!;
  assert.ok(entry);
  assert.equal((await lots(owner)).find(l => l.key === entry.key)?.expiresAt, end.getTime());
  for (const mutate of [() => { subscription.user_id=reader; }, () => { subscription.status=1; }, () => { subscription.current_period_end=new Date(Date.now()-1000).toISOString(); }, () => { subscription.sku_ids=[ids.pack500]; }]) {
    Object.assign(subscription, { user_id: owner, status: 0, current_period_end: end.toISOString(), sku_ids: [ids.plan] });
    mutate();
    bad(await rpc("purchase_reconcile", input));
  }
  Object.assign(subscription, { user_id: owner, status: 0, current_period_end: end.toISOString(), sku_ids: [ids.plan] });
  await db.query("update credit_plan_months set expired_at=now() where subscription=$1", [subscription.id]);
  bad(await rpc("purchase_reconcile", input));
  assert.equal((await balance()) - before, 1000);
});

test("live lookup discovers missing purchases without granting, excludes other users and arbitrary fields", async () => {
  const pack = store.buy(ids.pack1000, owner);
  const other = store.buy(ids.pack1000, reader);
  Object.assign(pack, { token: "secret-not-returned" });
  const before = await balance();
  const result = good(await rpc("customer_purchases", { ...args, limit: 100 }));
  assert.ok(result.discord_entitlements.some((e: any) => e.id === pack.id));
  assert.ok(!result.purchases.some((e: any) => e.entitlement === pack.id));
  assert.ok(!JSON.stringify(result).includes(other.id));
  assert.ok(!JSON.stringify(result).includes("secret-not-returned"));
  assert.equal(await balance(), before);
  assert.equal(good(await rpc("customer_purchases", { ...args, limit: 1 })).discord_may_have_more, true);
});

test("Discord/SKU read failures and audit failure stop repair before a grant", async () => {
  const pack = store.buy(ids.pack500, owner);
  const input = { ...args, entitlement: pack.id };
  const before = await balance();
  // A previous confirmation must not allow repair while a fresh SKU read fails.
  await purchases.checkSkus();
  rest.handler = req => req.path.endsWith("/skus") ? { status: 503, body: { message: "unavailable", code: 0 } } : store.handle(req);
  bad(await rpc("purchase_reconcile", input));
  assert.equal(await balance(), before);
  rest.handler = req => req.path.includes("/entitlements") ? { status: 503, body: { message: "unavailable", code: 0 } } : store.handle(req);
  bad(await rpc("customer_purchases", args));
  rest.handler = req => store.handle(req);
  await db.query(`create function reject_support_attempt() returns trigger language plpgsql as $$ begin
    if NEW.kind='support_purchase_reconcile_attempt' then raise exception 'audit unavailable'; end if; return NEW; end $$`);
  await db.query("create trigger reject_support_attempt before insert on ops_events for each row execute function reject_support_attempt()");
  bad(await rpc("purchase_reconcile", input));
  assert.equal(await balance(), before);
  await db.query("drop trigger reject_support_attempt on ops_events");
  good(await rpc("purchase_reconcile", input));
  assert.equal((await balance()) - before, 500);
  const { rows } = await db.query("select kind, detail from ops_events where detail->>'entitlement'=$1 order by id", [pack.id]);
  assert.ok(rows.some(r => r.kind === "support_purchase_reconcile_failed"));
  assert.ok(rows.some(r => r.kind === "support_purchase_reconcile_ok" && r.detail.by === actor));
});

test("reply storage failure queues nothing and can be retried with the same key", async () => {
  await db.query(`create function fail_support_message() returns trigger language plpgsql as $$ begin raise exception 'test reply storage failed'; end $$`);
  await db.query("create trigger fail_support_message before insert on team_messages for each row execute function fail_support_message()");
  const input = { report: "support-report", text: "Storage recovery test", request_key: "reply-storage-failure", reason: "test" };
  bad(await rpc("report_reply", input));
  assert.equal((await db.query("select * from support_reply_requests where key=$1", [input.request_key])).rows.length, 0);
  await db.query("drop trigger fail_support_message on team_messages");
  const sent = good(await rpc("report_reply", input));
  assert.equal(good(await rpc("report_reply", input)).message, sent.message);
});

test("local ownership and revocation mismatches cannot receive support grants", async () => {
  const before = await balance();
  for (const [field, value] of [["owner", reader], ["sku", ids.pack1000], ["type", 4], ["clawed_back_at", new Date()], ["ended_at", new Date()]] as const) {
    const pack = store.buy(ids.pack500, owner);
    await db.query("insert into credit_purchases(entitlement,owner,sku,product,type,test) values($1,$2,$3,'pack500',1,false)", [pack.id,owner,ids.pack500]);
    // Fixed column names above, never caller input.
    await db.query(`update credit_purchases set ${field}=$2 where entitlement=$1`, [pack.id,value]);
    bad(await rpc("purchase_reconcile", { ...args, entitlement: pack.id }));
  }
  assert.equal(await balance(), before);
});

test("repair and background rounds refuse the same active purchase lock without side effects", async () => {
  const pack = store.buy(ids.pack500, owner);
  const before = await balance();
  try {
    await db.query(
      "insert into ops_state (key, value, updated_at) values ($1, 'held-by-test', now()) on conflict (key) do update set value = excluded.value, updated_at = now()",
      [PURCHASES_LEASE_KEY],
    );
    const result = await rpc("purchase_reconcile", { ...args, entitlement: pack.id });
    bad(result);
    assert.match(result.result.content[0].text, /busy/);
    assert.equal(await purchases.run(), undefined);
    assert.equal(await balance(), before);
  } finally {
    await db.query("delete from ops_state where key = $1 and value = 'held-by-test'", [PURCHASES_LEASE_KEY]);
  }
  good(await rpc("purchase_reconcile", { ...args, entitlement: pack.id }));
  assert.equal((await balance()) - before, 500);
});

test("account deletion removes its reply but preserves retry tombstone", async () => {
  const deletedOwner = "300000000000000099";
  await db.query("insert into users(id,name) values($1,'Deletion test')", [deletedOwner]);
  await db.query("insert into issue_reports(id,owner,kind,summary,details,context) values('deletion-report',$1,'bug','Test','Test','{}')", [deletedOwner]);
  const input = { report: "deletion-report", text: "Test reply", request_key: "account-deletion-test", reason: "isolated test" };
  const original = good(await rpc("report_reply", input));
  await db.query("delete from users where id=$1", [deletedOwner]);
  assert.equal((await db.query("select * from team_messages where id=$1", [original.message])).rows.length, 0);
  const replay = good(await rpc("report_reply", input));
  assert.equal(replay.message, original.message);
  assert.equal(replay.replayed, true);
  assert.equal((await db.query("select * from team_messages where id=$1", [original.message])).rows.length, 0);
});

test("repaired ending plan persists its subscription and shows an end rather than a renewal", async () => {
  const endingOwner = "300000000000000098";
  const start = new Date(Date.now()-86400000), end = new Date(Date.now()+86400000);
  const { subscription, entitlement } = store.subscribe(ids.plan, endingOwner, start, end);
  subscription.status = 2;
  good(await rpc("purchase_reconcile", { user: endingOwner, entitlement: entitlement.id, reason: "isolated test" }));
  const { rows: [purchase] } = await db.query("select subscription from credit_purchases where entitlement=$1", [entitlement.id]);
  assert.equal(purchase.subscription, subscription.id);
  const { rows: [saved] } = await db.query("select status, period_end from credit_subscriptions where subscription=$1", [subscription.id]);
  assert.equal(saved.status, 2);
  assert.equal(saved.period_end.toISOString(), end.toISOString());
  const wallet = await purchases.wallet(endingOwner);
  assert.equal(wallet.plan?.renewsAt, null);
  assert.equal(wallet.plan?.endsAt, end.toISOString());
});

test("purchase work completes with a one-connection pool, including creditResumed bookkeeping", { timeout: 10000 }, async () => {
  const isolated = await testDatabase();
  const single = isolated.pool();
  single.options.max = 1;
  const singleOwner = "300000000000000097";
  const singleCredits = new EndUserCredits({ db: single, camelRun: { url: camel.url, apiKey: camel.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 10, paid: true });
  const ownership = new Ownership(single, { node: "support-single-connection" });
  const onSingle = new Purchases({ db: single, credits: singleCredits, ownership, rest: new DiscordRest({ token: "fake", baseUrl: rest.url, maxRetries: 0 }), skus, applicationId: app, node: "support-single-connection" });
  try {
    const pack = store.buy(ids.pack500, singleOwner);
    await onSingle.reconcilePurchase(singleOwner, pack.id);
    assert.equal(await balance(singleOwner, singleCredits), 500);
    // Run the normal background path with an empty live listing to keep this test isolated.
    const fresh = new Purchases({ db: single, credits: singleCredits, ownership, rest: new DiscordRest({ token: "fake", baseUrl: rest.url, maxRetries: 0 }), skus, applicationId: app, node: "support-single-connection" });
    // An empty Discord listing keeps this isolated from other tests' live fake entitlements.
    const previousHandler = rest.handler;
    rest.handler = req => req.path.startsWith(`/applications/${app}/entitlements?`) ? { body: [] } : store.handle(req);
    try { assert.ok(await fresh.run()); } finally { rest.handler = previousHandler; }
  } finally { ownership.stop(); await single.end(); }
});

test("current PURCHASE plan entitlements and legacy/test plans retain verified period keys, expiry and duplicate protection", async () => {
  const start = new Date(Date.now()-86400000), end = new Date(Date.now()+86400000);
  for (const type of [1,4,8]) {
    const person = `30000000000000008${type}`;
    const { subscription, entitlement } = store.subscribe(ids.plan,person,start,end,{ type });
    const input = { user: person, entitlement: entitlement.id, reason: "isolated entitlement-type regression" };
    const before = (await credits.local.get(person)).balance;
    good(await rpc("purchase_reconcile",input));
    good(await rpc("purchase_reconcile",input));
    await purchases.entitlement(entitlement);
    await purchases.subscription(subscription);
    const entries = (await ledger(person)).filter(e => e.key === `discord-plan:${subscription.id}:${start.toISOString()}`);
    assert.equal(entries.length,1);
    assert.equal((await credits.local.get(person)).balance - before, 1000*CREDIT_MICRO_USD);
    assert.equal((await lots(person)).find(l => l.key === entries[0]!.key)?.expiresAt, end.getTime());
    const { rows: [row] } = await db.query("select type,test,subscription from credit_purchases where entitlement=$1",[entitlement.id]);
    assert.equal(row.type,type);
    assert.equal(row.test,type === 4);
    assert.equal(row.subscription,subscription.id);
  }
});

test("PURCHASE plan type does not bypass ownership, application, SKU, subscription, period or revocation checks", async () => {
  const person = "300000000000000079";
  const start = new Date(Date.now()-86400000), end = new Date(Date.now()+86400000);
  const { subscription, entitlement } = store.subscribe(ids.plan,person,start,end,{ type: 1 });
  const input = { user: person, entitlement: entitlement.id, reason: "isolated safety regression" };
  const original = { ...entitlement };
  for (const fields of [{ user_id: reader },{ application_id: "500000000000000002" },{ sku_id: "600000000000000009" },{ deleted: true },{ ends_at: new Date(Date.now()-1000).toISOString() }]) {
    Object.assign(entitlement,original,fields);
    bad(await rpc("purchase_reconcile",input));
    assert.equal((await credits.local.get(person)).balance, 0);
  }
  Object.assign(entitlement,original);
  for (const fields of [{ user_id: reader },{ sku_ids: [ids.pack500] },{ entitlement_ids: [] },{ status: 1 },{ current_period_start: new Date(Date.now()+60000).toISOString() },{ current_period_end: new Date(Date.now()-1000).toISOString() }]) {
    const saved = { ...subscription };
    Object.assign(subscription,fields);
    bad(await rpc("purchase_reconcile",input));
    assert.equal((await credits.local.get(person)).balance, 0);
    Object.assign(subscription,saved);
  }
  for (const type of [0,2,3,5,6,7,9]) {
    entitlement.type = type;
    bad(await rpc("purchase_reconcile",input));
    assert.equal((await credits.local.get(person)).balance, 0);
  }
  entitlement.type = 1;
  good(await rpc("purchase_reconcile",input));
  assert.equal((await credits.local.get(person)).balance, 1000*CREDIT_MICRO_USD);
});
