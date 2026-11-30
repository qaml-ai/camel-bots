import { test } from "node:test";
import assert from "node:assert/strict";
import type { ApiConfig } from "../src/api/api.ts";
import { CreditsToday as Schema, CreditLedger as LedgerSchema } from "../src/api/schemas.ts";
import { CreditLedger } from "../src/app/credit-ledger.ts";
import { decideBucket, type EndUserCredits } from "../src/app/credits.ts";
import type { EndUserUsage } from "../src/app/camelrun.ts";
import { LocalEndUserCredits } from "../src/app/local-end-user-credits.ts";

const NOW = Date.parse("2026-11-04T18:30:00Z");
const HOUR = 3_600_000;

function setup(botCount = 1) {
  let clock = NOW;
  let balance = 1_209_999;
  let failGet = false, failUsage = false;
  const gets: Array<{ owner: string; buckets: string[] }> = [];
  const usages: Array<{ owner: string; from: number; to: number; step: string }> = [];
  const bots = Array.from({ length: botCount }, (_, i) => ({ bot: `b${i}`, name: `Bot ${i}` }));
  const db = { query: async (sql: string) => {
    assert.ok(sql.includes("from app_bots") || sql.includes("bot_ai_spend"));
    return { rows: bots };
  } } as unknown as CreditLedger["db"];
  const credits = {
    get: async (owner: string, buckets: string[]) => {
      gets.push({ owner, buckets });
      if (failGet) throw new Error("wallet unavailable");
      return { balance, today: { day: new Date(clock).toISOString().slice(0, 10), buckets: buckets.map(bucket => ({
        bucket, allowance: 1_000_000, allowanceSpent: 1_000_000, allowanceLeft: bucket === "builder" ? 300_000 : 0, paidSpent: bucket === "builder" ? 0 : 420_000,
      })) } };
    },
    usage: async (owner: string, range: { from: number; to: number; step: string }) => {
      usages.push({ owner, ...range });
      if (failUsage) throw new Error("usage unavailable");
      return { rows: [{ bucket: "builder", paid: 300_000 }, { bucket: "bot:b0", paid: 600_000 }, { bucket: decideBucket("b0"), paid: 400_000 }] } as EndUserUsage;
    },
  } as unknown as EndUserCredits;
  return { ledger: new CreditLedger({ db, credits }), gets, usages, clock: (now: number) => { clock = now; },
    balance: (value: number) => { balance = value; }, fail: (get: boolean, usage: boolean) => { failGet = get; failUsage = usage; } };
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
    botsPool: null, bots: [{ bot: "b0", freeCredits: 175, paidCredits: 42, usesAi: true }], botsForecast: null,
    pace: 52, forecast: { fraction: 120 / (52 * 5.5), lastsUntilReset: false, runsOutAt: new Date(NOW + 120 / 52 * HOUR).toISOString() }, low: true,
  });
  assert.deepEqual(gets, [{ owner: "ana", buckets: ["builder", "bot:b0"] }]);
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

test("a fresh read bypasses the owner's cache and replaces its entry", async () => {
  const fake = setup();
  const first = await fake.ledger.today("ana", NOW);
  const other = await fake.ledger.today("bo", NOW);
  fake.balance(21_209_999);
  assert.equal(await fake.ledger.today("ana", NOW + 1_000), first);
  const fresh = await fake.ledger.today("ana", NOW + 1_000, true);
  assert.equal(fresh.balance, 2_120);
  assert.equal(await fake.ledger.today("ana", NOW + 30_000), fresh, "the refreshed entry gets a new cache lifetime");
  assert.equal(await fake.ledger.today("bo", NOW + 1_000), other, "other owners keep their cache");
  assert.equal(fake.gets.length, 3);
  assert.equal(fake.usages.length, 3);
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

test("today includes every bot in batches of 50 and drops the oldest cached owner above 5,000", async () => {
  const { ledger, gets } = setup(60);
  const view = await ledger.today("first", NOW);
  assert.equal(gets[0].buckets.length, 50);
  assert.equal(gets[1].buckets.length, 11);
  assert.equal(view.bots.length, 60);
  assert.equal(view.pools.length, 61);
  assert.equal(view.pools.at(-1)!.pool, "bot:b59");
  for (let i = 0; i < 5_000; i++) await ledger.today(`other${i}`, NOW);
  const count = gets.length;
  await ledger.today("other0", NOW);
  assert.equal(gets.length, count, "the second-oldest entry is still cached");
  await ledger.today("first", NOW);
  assert.equal(gets.length, count + 2);
});

test("a failed wallet read or a stale UTC day leaves today's snapshot unread", async () => {
  for (const [wallet, usage] of [[true, false], [true, true]]) {
    const fake = setup();
    fake.fail(wallet, usage);
    const view = await fake.ledger.today("ana", NOW);
    assert.deepEqual(view, { day: "2026-11-04", resetsAt: "2026-11-05T00:00:00.000Z", balance: null, pools: [], botsPool: null, bots: [], botsForecast: null, pace: null, forecast: null, low: false });
    assert.equal(await fake.ledger.today("ana", NOW + 1_000), view, "failed reads are cached too");
    fake.fail(false, false);
    assert.equal((await fake.ledger.today("ana", NOW + 30_000)).balance, 120);
  }
  const fake = setup();
  fake.clock(NOW - 86_400_000);
  assert.deepEqual(await fake.ledger.today("ana", NOW), { day: "2026-11-04", resetsAt: "2026-11-05T00:00:00.000Z", balance: null, pools: [], botsPool: null, bots: [], botsForecast: null, pace: null, forecast: null, low: false }, "yesterday's pools are never today's free AI");
});

test("a failed usage read keeps the wallet and pools, without a forecast or low warning", async () => {
  const expected = await setup().ledger.today("ana", NOW);
  for (const balance of [1_209_999, 0, -10_000]) {
    const fake = setup();
    fake.balance(balance);
    fake.fail(false, true);
    const view = await fake.ledger.today("ana", NOW);
    assert.deepEqual(view, { ...expected, balance: Math.floor(balance / 10_000), pace: null, forecast: null, low: false });
    assert.equal(await fake.ledger.today("ana", NOW + 1_000), view, "partial reads are cached too");
    fake.fail(false, false);
    assert.equal((await fake.ledger.today("ana", NOW + 30_000)).pace, 52 * 2.5 / (2.5 + 30_000 / HOUR));
  }
});

test("GET /api/credits/today needs sign-in and a ledger; failed reads return an unread snapshot", async () => {
  const { createApi } = await import("../src/api/api.ts");
  let owner: string | null = null;
  const api = (creditLedger?: CreditLedger) => createApi({
    auth: { session: async () => owner ? { user: { id: owner, name: owner } } : null },
    bots: {}, ideas: {}, directory: {}, publicUrl: "https://bots.example", discord: { clientId: "1", clientSecret: "test" }, creditLedger,
  } as unknown as ApiConfig);
  const get = async (handle: ReturnType<typeof api>, query = "") => (await handle(new Request(`https://bots.example/api/credits/today${query}`)))!;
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
  fake.balance(21_209_999);
  assert.equal(Schema.parse(await (await get(handle)).json()).balance, 120);
  assert.equal(Schema.parse(await (await get(handle, "?fresh=1")).json()).balance, 2_120);
  assert.equal(Schema.parse(await (await get(handle)).json()).balance, 2_120);
  assert.equal(fake.gets.length, 2);
  for (const query of ["?fresh=0", "?fresh=true", "?fresh=", "?fresh=2"]) {
    assert.equal((await get(handle, query)).status, 400);
  }
  assert.equal(fake.gets.length, 2, "invalid query values never read the wallet");
  owner = "bo";
  await get(handle);
  assert.equal(fake.gets.at(-1)!.owner, "bo");
  const unavailable = await get(api());
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.code, "credits_unavailable");
  for (const [wallet, usage] of [[true, false], [false, true], [true, true]]) {
    const broken = setup();
    broken.clock(Date.now());
    broken.fail(wallet, usage);
    const response = await get(api(broken.ledger));
    assert.equal(response.status, 200);
    const view = Schema.parse(await response.json());
    assert.deepEqual([view.pace, view.forecast, view.low], [null, null, false]);
    if (wallet) assert.deepEqual([view.balance, view.pools], [null, []]);
    else {
      assert.equal(view.balance, 120);
      assert.deepEqual(view.pools, (await setup().ledger.today("bo", NOW)).pools);
    }
  }
});

test("the latest grant read uses camelRun's ledger, restricted to the newest grant", async () => {
  let entries: Array<{ createdAt: number }> = [];
  let unreadable = false;
  const credits = { endUsers: { ledger: async (owner: string, options: unknown) => {
    assert.equal(owner, "ana");
    assert.deepEqual(options, { kind: ["grant"], limit: 1 });
    if (unreadable) throw new Error("ledger unavailable");
    return { entries };
  } } } as unknown as EndUserCredits;
  const ledger = new CreditLedger({ db: {} as CreditLedger["db"], credits });
  assert.equal(await ledger.latestGrantAt("ana"), null);
  entries = [{ createdAt: NOW }];
  assert.equal(await ledger.latestGrantAt("ana"), NOW);
  unreadable = true;
  await assert.rejects(ledger.latestGrantAt("ana"), /ledger unavailable/);
});

test("the shared snapshot is counted once; bot spend is its own, the recent-AI flag is per bot, and free AI precedes credits in the forecast", async () => {
  const db = { query: async (sql: string) => ({ rows: sql.includes("bot_ai_spend") ? [{ bot: "a" }] : [{ bot: "a", name: "A" }, { bot: "b", name: "B" }] }) } as unknown as CreditLedger["db"];
  const pool = { key: "bot:*", allowance: 250_000, allowanceSpent: 100_000, held: 50_000, allowanceLeft: 100_000 };
  const credits = {
    get: async () => ({ balance: 350_000, available: 350_000, today: { day: new Date(NOW).toISOString().slice(0,10), pools: [pool], buckets: [
      { bucket: "builder", allowance: 1_000_000, allowanceSpent: 0, paidSpent: 0, allowanceLeft: 1_000_000 },
      ...["a", "b"].map(bot => ({ bucket: `bot:${bot}`, allowance: pool.allowance, allowanceLeft: pool.allowanceLeft, allowanceSpent: 50_000, paidSpent: bot === "a" ? 10_000 : 0, pool })),
    ] } }),
    usage: async () => ({ rows: [{ bucket: "bot:a", raw: 250_000, paid: 0 }, { bucket: "decide:a", raw: 9_000_000, paid: 0 }] }),
  } as unknown as EndUserCredits;
  const today = await new CreditLedger({ db, credits }).today("owner", NOW);
  assert.deepEqual(today.botsPool, { freeCredits: 43.75, usedCredits: 17.5, leftCredits: 17.5, heldCredits: 8.75 });
  assert.deepEqual(today.bots, [{ bot: "a", freeCredits: 8.75, paidCredits: 1, usesAi: true }, { bot: "b", freeCredits: 8.75, paidCredits: 0, usesAi: false }]);
  assert.deepEqual(today.botsForecast, { poolRunsOutAt: new Date(NOW + HOUR).toISOString(), repliesStopAt: new Date(NOW + 3 * HOUR).toISOString(), lastsUntilReset: false });
});

test("monthly owners with free AI reset on the 1st without a plan lookup", async () => {
  const start = Date.parse("2026-11-01"), now = start + 3 * HOUR;
  let planReads = 0;
  const db = { query: async (sql: string) => {
    if (sql.includes("from credit_purchases")) planReads++;
    return { rows: sql.includes("bot_ai_spend") ? [{ bot: "a" }] : [{ bot: "a", name: "A" }] };
  } } as unknown as CreditLedger["db"];
  const monthlyPool = { key: "monthly", allowance: 571_429, allowanceSpent: 100_000, held: 0, allowanceLeft: 471_429 };
  const credits = {
    isMonthlyCovered: () => true,
    get: async () => ({
      balance: 0,
      available: 0,
      today: {
        day: "2026-11-01",
        pools: [monthlyPool],
        buckets: [
          { bucket: "builder", allowance: monthlyPool.allowance, allowanceSpent: 50_000, paidSpent: 240_000, allowanceLeft: monthlyPool.allowanceLeft },
          { bucket: "bot:a", allowance: monthlyPool.allowance, allowanceSpent: 50_000, paidSpent: 0, allowanceLeft: monthlyPool.allowanceLeft },
        ],
      },
    }),
    usage: async (_owner: string, range: unknown) => {
      assert.deepEqual(range, { from: start, to: now, step: "day" });
      return { rows: [{ bucket: "builder", raw: 200_000, paid: 240_000 }] };
    },
  } as unknown as EndUserCredits;
  const today = await new CreditLedger({ db, credits }).today("owner", now);
  assert.equal(today.period, "month");
  assert.equal("plan" in today, false);
  assert.equal(planReads, 0);
  assert.equal(today.resetsAt, "2026-12-01T00:00:00.000Z");
  assert.equal(today.botsPool?.freeCredits, 100);
  assert.equal(today.pace, 1, "24 credits in the first three hours are averaged over 24 hours");
  assert.equal(today.pools[0].paidCredits, 24, "missing days keeps today's paid spend");
});

test("monthly forecasts and both ledger views use the shared pace and each bucket's month-to-date spend", async () => {
  const now = Date.parse("2026-11-14T03:30:00Z");
  const db = { query: async (sql: string) => ({ rows: sql.includes("bot_agents") ? [] : [{ bot: "a", name: "A" }] }) } as unknown as CreditLedger["db"];
  const pool = { key: "monthly", allowance: 571_429, allowanceLeft: 160_000, allowanceSpent: 400_000, held: 11_429 };
  const daysRead: unknown[] = [], usageRead: unknown[] = [];
  let balance = 120, failDays = false;
  const credits = {
    isMonthlyCovered: () => true,
    get: async () => ({ balance: balance * 10_000, available: balance * 10_000, today: { day: "2026-11-14", pools: [pool], buckets: [
      { ...pool, bucket: "builder", allowanceSpent: 80_000, paidSpent: 20_000 },
      { ...pool, bucket: "bot:a", allowanceSpent: 320_000, paidSpent: 30_000 },
      { bucket: decideBucket("a"), allowance: 100_000, allowanceLeft: 40_000, allowanceSpent: 60_000, paidSpent: 0 },
    ] } }),
    days: async (owner: string, options: { limit?: number; from?: string }) => {
      daysRead.push({ owner, options });
      if (failDays) throw new Error("days unavailable");
      const day = (date: string, builder: number, bot: number) => ({ day: date, writtenOff: 0, buckets: [
        { bucket: "builder", paidCharged: builder, freeRaw: 0 }, { bucket: "bot:a", paidCharged: bot, freeRaw: 0 },
      ] });
      return { days: [day("2026-11-14", 20_000, 30_000), day("2026-11-13", 400_000, 390_000), day("2026-11-01", 100_000, 200_000),
        ...(options.limit ? [day("2026-10-31", 1_000_000, 1_000_000)] : [])] };
    },
    usage: async (owner: string, range: unknown) => {
      usageRead.push({ owner, range });
      return { rows: [
        { bucket: "builder", raw: 800_000, paid: 420_000 }, { bucket: "bot:a", raw: 1_120_000, paid: 420_000 },
        { bucket: decideBucket("a"), raw: 480_000, paid: 840_000 },
      ].map(row => ({ ...row, at: now - HOUR, allowance: 0 })) };
    },
    endUsers: { ledger: async () => ({ entries: [] }) },
  } as unknown as EndUserCredits;
  const ledger = new CreditLedger({ db, credits });
  const today = await ledger.today("owner", now);
  assert.deepEqual(usageRead, [{ owner: "owner", range: { from: now - 7 * 24 * HOUR, to: now, step: "day" } }]);
  assert.deepEqual(daysRead, [{ owner: "owner", options: { from: "2026-11-01" } }]);
  assert.equal(today.pace, 1);
  assert.equal(today.forecast?.runsOutAt, new Date(now + 5 * 24 * HOUR).toISOString());
  assert.equal(today.low, false);
  // Builder and bot spend 2 credits/hour of free AI. Decisions spend 0.5 credits/hour from the wallet.
  assert.deepEqual(today.botsForecast, { poolRunsOutAt: new Date(now + 14 * HOUR).toISOString(),
    repliesStopAt: new Date(now + 59.2 * HOUR).toISOString(), lastsUntilReset: false });
  assert.deepEqual(today.pools.map(row => [row.pool, row.usedCredits, row.paidCredits]), [["builder", 14, 52], ["bot:a", 56, 62]]);
  assert.deepEqual(today.bots, [{ bot: "a", freeCredits: 56, paidCredits: 62, usesAi: true }]);
  const view = await ledger.view("owner", { now });
  assert.ok(view.today && !("plan" in view.today));
  assert.equal(view.today.resetsAt, "2026-12-01T00:00:00.000Z");
  assert.deepEqual(view.today?.pools.map(({ decide, ...row }) => row), today.pools);
  assert.deepEqual(view.today?.pools[1].decide, { freeCredits: 17.5, usedCredits: 10.5, leftCredits: 7 });
  assert.deepEqual(daysRead.slice(1), [{ owner: "owner", options: { limit: 31 } }]);

  balance = 48;
  failDays = true;
  const low = await ledger.today("owner", now, true);
  assert.equal(low.forecast?.runsOutAt, new Date(now + 2 * 24 * HOUR).toISOString());
  assert.equal(low.low, true);
  assert.deepEqual(low.pools.map(row => row.paidCredits), [2, 3]);
  assert.equal(low.bots[0].paidCredits, 3);
});

const PLAN_NOW = Date.parse("2026-11-30T12:00:00Z");
const DEC_15 = new Date("2026-12-15T00:00:00Z");
const boughtLot = { key: "stripe:pack", remaining: 1_200_000, expiresAt: null };

function paidLedger(plan: { ends_at: Date | null; period_end: Date | null } | null,
  lots: Array<{ key: string; remaining: number; expiresAt: number | null }>, lotExpiry: Date | null = null) {
  let expiryReads = 0;
  const db = { query: async (sql: string, params: unknown[]) => {
    if (sql.includes("from credit_purchases")) {
      assert.deepEqual(params, ["owner"]);
      return { rows: plan ? [plan] : [] };
    }
    if (sql.includes("from end_user_lots")) {
      expiryReads++;
      assert.deepEqual(params.slice(0, 3), ["camel-bots", "owner", PLAN_NOW]);
      return { rows: [{ expires_at: lotExpiry?.getTime().toString() ?? null }] };
    }
    return { rows: [] };
  } } as unknown as CreditLedger["db"];
  const pool = { key: "monthly", allowance: 0, allowanceLeft: 0, allowanceSpent: 0, held: 0 };
  const balance = lots.reduce((sum, lot) => sum + lot.remaining, 0);
  const credits = {
    isMonthlyCovered: () => true,
    local: new LocalEndUserCredits(db),
    get: async () => ({ balance, available: balance, lots, today: { day: "2026-11-30", pools: [pool],
      buckets: [{ ...pool, bucket: "builder", paidSpent: 0 }] } }),
    usage: async () => ({ rows: [{ bucket: "builder", at: PLAN_NOW, allowance: 0, raw: 19_200_000, paid: 33_600_000 }] }),
    days: async () => ({ days: [] }),
    endUsers: { ledger: async () => ({ entries: [] }) },
  } as unknown as EndUserCredits;
  return { ledger: new CreditLedger({ db, credits }), expiryReads: () => expiryReads };
}

test("the paid monthly forecast and Credits page use the plan renewal", async () => {
  const { ledger, expiryReads } = paidLedger({ ends_at: null, period_end: DEC_15 }, [
    { key: "discord-plan:sub", remaining: 6_000_000, expiresAt: DEC_15.getTime() }, boughtLot,
  ]);
  const today = Schema.parse(await ledger.today("owner", PLAN_NOW));
  const page = LedgerSchema.parse(await ledger.view("owner", { now: PLAN_NOW }));
  for (const snapshot of [today, page.today]) {
    assert.equal(snapshot?.period, "month");
    assert.deepEqual(snapshot?.plan, { credits: 600, renewsAt: DEC_15.toISOString(), endsAt: null });
    assert.equal(snapshot?.resetsAt, DEC_15.toISOString());
  }
  assert.equal(expiryReads(), 0);
  // At 20 credits/hour the wallet lasts past December 1, but it runs out before renewal.
  const runsOutAt = "2026-12-02T00:00:00.000Z";
  assert.equal(today.balance, 720);
  assert.deepEqual(today.forecast, { fraction: 36 / 348, lastsUntilReset: false, runsOutAt });
  assert.deepEqual(today.botsForecast, { poolRunsOutAt: new Date(PLAN_NOW).toISOString(), repliesStopAt: runsOutAt, lastsUntilReset: false });
  assert.equal(today.low, true);
});

test("an ending plan uses its end date and sums plan lots before rounding", async () => {
  const end = new Date("2026-12-10T08:00:00Z");
  const { ledger, expiryReads } = paidLedger({ ends_at: end, period_end: DEC_15 }, [
    { key: "entry:discord-plan-upgrade:sub", remaining: 6_000, expiresAt: DEC_15.getTime() },
    { key: "lot:stripe-plan:sub", remaining: 6_000, expiresAt: DEC_15.getTime() }, boughtLot,
  ]);
  const today = await ledger.today("owner", PLAN_NOW);
  assert.deepEqual(today.plan, { credits: 1, renewsAt: null, endsAt: end.toISOString() });
  assert.equal(today.resetsAt, end.toISOString());
  assert.equal(expiryReads(), 0);
});

test("a spent plan lot gives the renewal when the plan or its period end is missing", async () => {
  for (const plan of [null, { ends_at: null, period_end: null }]) {
    const { ledger, expiryReads } = paidLedger(plan, [boughtLot], DEC_15);
    const today = await ledger.today("owner", PLAN_NOW);
    assert.deepEqual(today.plan, { credits: 0, renewsAt: DEC_15.toISOString(), endsAt: null });
    assert.equal(today.resetsAt, DEC_15.toISOString());
    assert.equal(expiryReads(), 1);
  }
  const { ledger } = paidLedger(null, [boughtLot]);
  const today = await ledger.today("owner", PLAN_NOW);
  assert.deepEqual(today.plan, { credits: 0, renewsAt: null, endsAt: null });
  assert.equal(today.resetsAt, "2026-12-01T00:00:00.000Z");
});
