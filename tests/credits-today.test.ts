import { test } from "node:test";
import assert from "node:assert/strict";
import type { ApiConfig } from "../src/api/api.ts";
import { CreditsToday as Schema } from "../src/api/schemas.ts";
import { CreditLedger } from "../src/app/credit-ledger.ts";
import { decideBucket, type EndUserCredits } from "../src/app/credits.ts";
import type { EndUserUsage } from "../src/app/camelrun.ts";

const NOW = Date.parse("2026-11-04T18:30:00Z");
const HOUR = 3_600_000;

function setup(botCount = 1) {
  let clock = NOW;
  let failGet = false, failUsage = false;
  const gets: Array<{ owner: string; buckets: string[] }> = [];
  const usages: Array<{ owner: string; from: number; to: number; step: string }> = [];
  const bots = Array.from({ length: botCount }, (_, i) => ({ bot: `b${i}`, name: `Bot ${i}` }));
  const db = { query: async (sql: string) => {
    assert.ok(sql.includes("from app_bots"), "today only needs the owned bots query");
    return { rows: bots };
  } } as unknown as CreditLedger["db"];
  const credits = {
    get: async (owner: string, buckets: string[]) => {
      gets.push({ owner, buckets });
      if (failGet) throw new Error("wallet unavailable");
      return { balance: 1_209_999, today: { day: new Date(clock).toISOString().slice(0, 10), buckets: buckets.map(bucket => ({
        bucket, allowance: 1_000_000, allowanceLeft: bucket === "builder" ? 300_000 : 0, paidSpent: bucket === "builder" ? 0 : 420_000,
      })) } };
    },
    camelRun: { endUserUsage: async (owner: string, range: { from: number; to: number; step: string }) => {
      usages.push({ owner, ...range });
      if (failUsage) throw new Error("usage unavailable");
      return { rows: [{ bucket: "builder", paid: 300_000 }, { bucket: "bot:b0", paid: 600_000 }, { bucket: decideBucket("b0"), paid: 400_000 }] } as EndUserUsage;
    } },
  } as unknown as EndUserCredits;
  return { ledger: new CreditLedger({ db, credits }), gets, usages, clock: (now: number) => { clock = now; }, fail: (get: boolean, usage: boolean) => { failGet = get; failUsage = usage; } };
}

test("today's pools exclude decisions, but the paid pace counts every bucket", async () => {
  const { ledger, gets, usages } = setup();
  const view = await ledger.today("ana", NOW);
  assert.deepEqual(Schema.parse(view), view);
  assert.deepEqual(view, {
    day: "2026-11-04", resetsAt: "2026-11-05T00:00:00.000Z", balance: 120,
    pools: [
      { pool: "builder", freeCredits: 175, usedCredits: 122.5, leftCredits: 52.5, paidCredits: 0 },
      { pool: "bot:b0", freeCredits: 175, usedCredits: 175, leftCredits: 0, paidCredits: 42 },
    ],
    pace: 52, forecast: { fraction: 120 / (52 * 5.5), lastsUntilReset: false, runsOutAt: new Date(NOW + 120 / 52 * HOUR).toISOString() }, low: true,
  });
  assert.deepEqual(gets, [{ owner: "ana", buckets: ["builder", "bot:b0", decideBucket("b0")] }]);
  assert.deepEqual(usages, [{ owner: "ana", from: Date.parse("2026-11-04T16:00:00Z"), to: NOW, step: "hour" }]);
});

test("today shares concurrent reads and caches each owner for 30 seconds", async () => {
  const { ledger, gets, usages } = setup();
  const [first, second] = await Promise.all([ledger.today("ana", NOW), ledger.today("ana", NOW)]);
  assert.equal(first, second);
  assert.equal(await ledger.today("ana", NOW + 29_999), first);
  assert.equal(gets.length, 1);
  await ledger.today("bo", NOW);
  assert.equal(gets.at(-1)!.owner, "bo");
  await ledger.today("ana", NOW + 30_000);
  assert.equal(gets.length, 3);
  assert.equal(usages.length, 3);
});

test("the cache stops at midnight; the paid window starts there with at least ten minutes of denominator", async () => {
  const fake = setup();
  const midnight = Date.parse("2026-11-05T00:00:00Z");
  fake.clock(midnight - 1);
  await fake.ledger.today("ana", midnight - 1);
  fake.clock(midnight);
  const next = await fake.ledger.today("ana", midnight);
  assert.equal(next.day, "2026-11-05");
  assert.equal(next.resetsAt, "2026-11-06T00:00:00.000Z");
  assert.equal(fake.gets.length, 2);
  const early = await fake.ledger.today("bo", midnight + 5 * 60_000);
  assert.equal(fake.usages.at(-1)!.from, midnight);
  assert.equal(early.pace, 130 / (1 / 6));
});

test("today uses the ledger's 50-bucket slice and drops the oldest cached owner above 5,000", async () => {
  const { ledger, gets } = setup(30);
  const view = await ledger.today("first", NOW);
  assert.equal(gets[0].buckets.length, 50);
  assert.equal(view.pools.length, 26);
  assert.equal(view.pools.at(-1)!.pool, "bot:b24");
  for (let i = 0; i < 5_000; i++) await ledger.today(`other${i}`, NOW);
  const count = gets.length;
  await ledger.today("other0", NOW);
  assert.equal(gets.length, count, "the second-oldest entry is still cached");
  await ledger.today("first", NOW);
  assert.equal(gets.length, count + 1);
});

test("a failed wallet or usage read, or a stale UTC day, leaves today's snapshot unread", async () => {
  for (const [wallet, usage] of [[true, false], [false, true], [true, true]]) {
    const fake = setup();
    fake.fail(wallet, usage);
    const view = await fake.ledger.today("ana", NOW);
    assert.deepEqual(view, { day: "2026-11-04", resetsAt: "2026-11-05T00:00:00.000Z", balance: null, pools: [], pace: null, forecast: null, low: false });
    assert.equal(await fake.ledger.today("ana", NOW + 1_000), view, "failed reads are cached too");
    fake.fail(false, false);
    assert.equal((await fake.ledger.today("ana", NOW + 30_000)).balance, 120);
  }
  const fake = setup();
  fake.clock(NOW - 86_400_000);
  assert.equal((await fake.ledger.today("ana", NOW)).balance, null, "yesterday's pools are never today's free AI");
});

test("GET /api/credits/today needs sign-in and a ledger; failed reads return an unread snapshot", async () => {
  const { createApi } = await import("../src/api/api.ts");
  let owner: string | null = null;
  const api = (creditLedger?: CreditLedger) => createApi({
    auth: { session: async () => owner ? { user: { id: owner, name: owner } } : null },
    bots: {}, ideas: {}, directory: {}, publicUrl: "https://bots.example", discord: { clientId: "1", clientSecret: "test" }, creditLedger,
  } as unknown as ApiConfig);
  const get = async (handle: ReturnType<typeof api>) => (await handle(new Request("https://bots.example/api/credits/today")))!;
  const fake = setup();
  fake.clock(Date.now());
  const handle = api(fake.ledger);
  assert.equal((await get(handle)).status, 401);
  owner = "ana";
  const response = await get(handle);
  assert.equal(response.status, 200);
  assert.equal(Schema.parse(await response.json()).balance, 120);
  await get(handle);
  assert.equal(fake.gets.length, 1);
  owner = "bo";
  await get(handle);
  assert.equal(fake.gets.at(-1)!.owner, "bo");
  const unavailable = await get(api());
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.code, "credits_unavailable");
  for (const [wallet, usage] of [[true, false], [false, true], [true, true]]) {
    const broken = setup();
    broken.fail(wallet, usage);
    const response = await get(api(broken.ledger));
    assert.equal(response.status, 200);
    const view = Schema.parse(await response.json());
    assert.deepEqual([view.balance, view.pools, view.pace, view.forecast, view.low], [null, [], null, null, false]);
  }
});
