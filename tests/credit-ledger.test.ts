// The Credits page's ledger (src/app/credit-ledger.ts, GET /api/credits), read from camelRun's end-user credits (faked at
// its HTTP API by tests/camelrun.ts, whose usage entries name their call and agent as camelRun's do): the balance and
// its lots, today's free pools, spend per pool and resource (never one row per call), the last days, and the history of
// entries, named by the keys camel-bots posts them under.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { CreditLedger, historyKind, resourceOf } from "../src/app/credit-ledger.ts";
import { EndUserCredits, decideBucket, guestBucket } from "../src/app/credits.ts";
import { migrate } from "../src/db.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const camelRun = await fakeCamelRun();
const { pool } = await testDatabase();
const db = pool();
await migrate(db);
after(() => camelRun.close());

const credits = new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1, paid: true });
await credits.configure();
const ledger = new CreditLedger({ db, credits });
const HOUR = 3_600_000;

await db.query("insert into users (id, name) values ('ana', 'Ana'), ('bo', 'Bo')");
await db.query("insert into app_bots (bot, owner) values ('b1', 'ana'), ('b2', 'ana'), ('b9', 'bo')");
await db.query("insert into discord_bots (bot, name) values ('b1', 'dice'), ('b2', 'radio')").catch(async () => {
  // discord_bots has more required columns in some schemas: name them as the app does.
  const { rows } = await db.query("select column_name from information_schema.columns where table_name = 'discord_bots' and is_nullable = 'NO' and column_default is null");
  throw new Error(`discord_bots needs ${rows.map(row => row.column_name).join(", ")}`);
});
await db.query("insert into bot_agents (bot, name, key, agent_id) values ('b1', 'helper', 'k', 'agent_b1')").catch(async () => {
  const { rows } = await db.query("select column_name from information_schema.columns where table_name = 'bot_agents' and is_nullable = 'NO' and column_default is null");
  throw new Error(`bot_agents needs ${rows.map(row => row.column_name).join(", ")}`);
});

test("an entry's kind comes from its key; a usage's resource from its bucket, call and agent", () => {
  const entry = (kind: string, key: string, metadata: Record<string, unknown> = {}) => ({ kind, key, metadata }) as never;
  assert.deepEqual([
    historyKind(entry("grant", "discord:123")), historyKind(entry("grant", "discord-plan:s1:2026-11-01")), historyKind(entry("adjustment", "discord-plan-expire:s1:2026-10-01")),
    historyKind(entry("refund", "discord-refund:123")), historyKind(entry("adjustment", "discord-refund-debt:123")), historyKind(entry("grant", "reward:server:1")),
    historyKind(entry("grant", "referral:f:friend")), historyKind(entry("refund", "made-with:b1:2026-11-01", { spend: true })), historyKind(entry("spend", "made-with:b1:2026-12-01")),
    historyKind(entry("expiry", "lot:1")), historyKind(entry("adjustment", "ops:fix")), historyKind(entry("grant", "anything")),
  ], ["purchase", "plan", "expiry", "refund", "refund", "reward", "referral", "spend", "spend", "expiry", "adjustment", "grant"]);
  const agents = new Set(["agent_b1"]);
  const usage = (bucket: string, call: string, agent?: string) => ({ bucket, metadata: { call, ...(agent ? { agent } : {}) } }) as never;
  assert.deepEqual([
    resourceOf(usage("bot:b1", "response", "agent_b1"), agents), resourceOf(usage("bot:b1", "response", "run_x"), agents), resourceOf(usage("bot:b1", "compaction"), agents),
    resourceOf(usage("bot:b1", "image"), agents), resourceOf(usage("bot:b1", "voice_realtime"), agents), resourceOf(usage("bot:b1", "voice"), agents),
    resourceOf(usage(decideBucket("b1"), "decision"), agents), resourceOf(usage("bot:b1", "decision"), agents), resourceOf(usage("builder", "response"), agents),
    resourceOf(usage("builder", "image"), agents), resourceOf(usage("bot:b1", "computer"), agents),
  ], ["agent", "ai", "ai", "images", "voice", "voice", "decide", "decide", "builder", "images", "other"]);
});

test("the ledger: balance, today's free pools with their reset, spend per hour per pool and resource, the days, and the history", async () => {
  // Keep the one- and two-hours-ago usage on today's UTC date, including runs just after midnight.
  const now = Math.floor(Date.now() / (24 * HOUR)) * 24 * HOUR + 12 * HOUR;
  // Bought, earned and spent credit, as camel-bots posts it (keys and references of src/app/purchases.ts and friends).
  await credits.grant("ana", { amount: 5_000_000, key: "discord:900", reference: "500 credits bought in Discord" });
  await credits.grant("ana", { amount: 1_000_000, key: "reward:server:1", reference: "Earned credits: server" });
  await credits.refund("ana", { amount: 1_000_000, key: "made-with:b2:2026-11-01", reference: "No \"Made with camelAI\" on radio for 30 days", metadata: { spend: true } });
  // AI: camel-builder's turn; the bot's agent turn, ctx.ai, an image and voice; its decisions; and a deleted bot's.
  camelRun.charge("ana", "builder", 50_000, now - 2 * HOUR, "response");
  camelRun.charge("ana", "bot:b1", 300_000, now - HOUR, "response", "agent_b1");
  camelRun.charge("ana", "bot:b1", 200_000, now - HOUR, "response", "run_stateless");
  camelRun.charge("ana", "bot:b1", 100_000, now - HOUR, "image");
  camelRun.charge("ana", "bot:b1", 600_000, now - HOUR, "voice_realtime");
  camelRun.charge("ana", decideBucket("b1"), 10_000, now - HOUR, "decision");
  camelRun.charge("ana", "bot:gone", 20_000, now - HOUR, "response");
  // Another person's spend is never Ana's.
  camelRun.charge("bo", "bot:b9", 70_000, now - HOUR, "response");

  const view = await ledger.view("ana", { now });
  // The balance: 500 bought + 100 earned - 100 spent, less b1's paid AI past its free $1 (0.2 raw at +75% = 35 credits).
  assert.equal(view.balance, 465);
  assert.deepEqual(view.lots, [{ credits: 465, expiresAt: null, plan: false }], "credit that never expires: one lot");
  assert.equal(view.expiring, null);
  // Pools: camel-builder, both bots by name, and the deleted bot's spend under its own name.
  assert.deepEqual(view.pools.map(pool => [pool.id, pool.name, pool.deleted]), [["builder", "camel-builder", false], ["bot:b1", "dice", false], ["bot:b2", "radio", false], ["bot:gone", "A deleted bot", true]]);
  // Today: the free amounts in credits ($1 = 175), what each used and has left, its decisions apart, and when they come back.
  const b1 = view.today!.pools.find(row => row.pool === "bot:b1")!;
  assert.deepEqual([b1.freeCredits, b1.usedCredits, b1.leftCredits, b1.paidCredits], [175, 175, 0, 35]);
  assert.deepEqual(b1.decide, { freeCredits: 43.75, usedCredits: 1.75, leftCredits: 42 });
  const builder = view.today!.pools.find(row => row.pool === "builder")!;
  assert.deepEqual([builder.freeCredits, builder.usedCredits, builder.leftCredits, builder.decide], [175, 8.75, 166.25, null]);
  assert.equal(view.today!.resetsAt, `${view.today!.day}T00:00:00.000Z`.replace(view.today!.day, new Date(Date.parse(view.today!.day) + 86_400_000).toISOString().slice(0, 10)));
  // Spend: per hour, pool and resource, summed (both of b1's model calls apart: its agent's turn and ctx.ai), never per call.
  const spent = (pool: string, resource: string) => view.spend!.rows.filter(row => row.pool === pool && row.resource === resource).reduce((sum, row) => sum + row.credits, 0);
  assert.deepEqual([spent("bot:b1", "agent"), spent("bot:b1", "ai"), spent("bot:b1", "images"), spent("bot:b1", "voice"), spent("bot:b1", "decide"), spent("builder", "builder"), spent("bot:gone", "ai")],
    [52.5, 35, 17.5, 105, 1.75, 8.75, 3.5]);
  assert.equal(view.spend!.truncated, false);
  assert.ok(view.spend!.rows.every(row => new Date(row.at).getTime() % HOUR === 0), "on the hour");
  assert.ok(!view.spend!.rows.some(row => row.pool === "bot:b9"), "only Ana's");
  // The days: per pool, free and paid (b1's decisions with b1).
  const today = view.days.filter(row => row.day === view.today!.day);
  assert.deepEqual(today.find(row => row.pool === "bot:b1"), { day: view.today!.day, pool: "bot:b1", freeCredits: 176.75, paidCredits: 35 });
  // The history: each entry by itself, newest first, in camel-bots' own words; usage never.
  assert.deepEqual(view.history.rows.map(row => [row.kind, row.credits, row.label]), [
    ["spend", -100, "No \"Made with camelAI\" on radio for 30 days"],
    ["reward", 100, "Earned credits: server"],
    ["purchase", 500, "500 credits bought in Discord"],
  ]);
});

test("lots: the plan's credits that expire first, said with their date", async () => {
  const expires = Date.UTC(2026, 11, 1);
  const lotted = new CreditLedger({ db, credits: Object.assign(Object.create(credits), {
    get: async (...args: Parameters<EndUserCredits["get"]>) => ({ ...await credits.get(...args), lots: [
      { key: "discord-plan:s1:2026-11-01", amount: 12_500_000, remaining: 3_000_000, expiresAt: expires, createdAt: 1 },
      { key: null, amount: 1_650_000, remaining: 1_650_000, expiresAt: null, createdAt: null },
    ] }),
  }) });
  const view = await lotted.view("ana");
  assert.deepEqual(view.lots, [{ credits: 300, expiresAt: new Date(expires).toISOString(), plan: true }, { credits: 165, expiresAt: null, plan: false }]);
  assert.deepEqual(view.expiring, { credits: 300, at: new Date(expires).toISOString() });
});

test("today's light view has the ledger's exact balance and free and paid pool amounts", async () => {
  const now = Date.now();
  const [full, today] = await Promise.all([ledger.view("ana", { now }), ledger.today("ana", now)]);
  assert.equal(today.balance, full.balance);
  assert.equal(today.day, full.today!.day);
  assert.equal(today.resetsAt, full.today!.resetsAt);
  assert.deepEqual(today.pools, full.today!.pools.map(({ decide, ...pool }) => pool));
});

test("spend is camelRun's sums, whatever the number of calls: one read, nothing cut off", async () => {
  const now = Date.now();
  for (let i = 0; i < 3_005; i++) camelRun.charge("bo", "bot:b9", 1_000, now - 1_000, "response");
  const reads = (pattern: RegExp) => camelRun.calls.filter(call => pattern.test(call.path)).length;
  const [usage, paged] = [reads(/^\/v1\/end-users\/bo\/usage\?/), reads(/^\/v1\/end-users\/bo\/ledger\?.*kind=usage/)];
  const view = await ledger.view("bo", { now });
  assert.equal(reads(/^\/v1\/end-users\/bo\/usage\?/), usage + 1, "one read of camelRun's sums");
  assert.equal(reads(/^\/v1\/end-users\/bo\/ledger\?.*kind=usage/), paged, "no usage paged from the ledger");
  assert.equal(view.spend!.truncated, false);
  const b9 = view.spend!.rows.filter(row => row.pool === "bot:b9");
  assert.deepEqual([...new Set(b9.map(row => row.resource))], ["ai"]);
  assert.ok(b9.reduce((sum, row) => sum + row.credits, 0) > 0);
});

test("GET /api/credits: the signed-in person's own ledger; week by day; a bad range or page refused; 503 without camelRun", async () => {
  let user: string | null = null;
  const api = (config: Partial<ApiConfig>) => createApi({ auth: { session: async () => user ? { user: { id: user, name: user } } : null },
    bots: {}, ideas: {}, directory: {}, publicUrl: "https://bots.example", discord: { clientId: "1", clientSecret: "test" }, ...config } as unknown as ApiConfig);
  const handle = api({ creditLedger: ledger });
  const get = async (path: string) => (await handle(new Request(`https://bots.example${path}`)))!;
  assert.equal((await get("/api/credits")).status, 401);
  user = "ana";
  const day = await (await get("/api/credits")).json();
  assert.equal(day.balance, 465);
  assert.equal(day.spend.range, "day");
  const week = await (await get("/api/credits?range=week")).json();
  assert.equal(week.spend.range, "week");
  assert.ok(week.spend.rows.every((row: { at: string }) => row.at.endsWith("T00:00:00.000Z")), "per day");
  assert.equal((await get("/api/credits?range=year")).status, 400);
  assert.equal((await get("/api/credits?before=abc")).status, 400);
  const paged = await (await get("/api/credits?before=2")).json();
  assert.deepEqual(paged.history.rows.map((row: { kind: string }) => row.kind), ["purchase"]);
  user = "bo";
  assert.equal((await (await get("/api/credits")).json()).history.rows.length, 0, "Bo sees none of Ana's");
  assert.equal((await (await api({})(new Request("https://bots.example/api/credits")))!).status, 503);
});


test("guest pools stay with their bot, including hashed ids and owners whose buckets need several reads", async () => {
  await db.query("insert into users (id, name) values ('many', 'Many bots')");
  const ids = Array.from({ length: 18 }, (_, i) => i === 17 ? "b".repeat(128) : `many-${i}`);
  for (const bot of ids) {
    await db.query("insert into app_bots (bot, owner) values ($1, 'many')", [bot]);
    await db.query("insert into discord_bots (bot, name) values ($1, $2)", [bot, bot === ids[17] ? "long" : bot]);
    await db.query("insert into bot_public_servers (bot, guild) values ($1, 'guest')", [bot]);
  }
  const bucket = guestBucket(ids[17]!);
  camelRun.charge("many", bucket, 100_000, Date.now(), "response");
  const view = await ledger.view("many");
  assert.equal(view.pools.length, 37);
  assert.equal(view.today!.pools.length, 37, "all 55 buckets are read in batches of at most 50");
  assert.equal(view.pools.find(pool => pool.id === bucket)?.name, "long in other servers");
  assert.equal(view.today!.pools.find(pool => pool.pool === bucket)?.usedCredits, 17.5);
  assert.ok(view.spend!.rows.some(row => row.pool === bucket && row.resource === "ai"));
  assert.ok(view.days.some(row => row.pool === bucket));
});
