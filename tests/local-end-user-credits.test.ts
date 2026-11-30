import { test } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/db.ts";
import {
  BUILDER_BUCKET,
  DEFAULT_GPT_COST_MULTIPLIER,
  EndUserCredits,
  LocalCreditError,
  V2_RUN_BILLING_CUTOFF_MS,
  botBucket,
  creditError,
  creditRefused,
  decideBucket,
  microUsd,
  parseGptCostMultiplier,
} from "../src/app/credits.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
await migrate(db);

const makeCredits = (opts: Partial<ConstructorParameters<typeof EndUserCredits>[0]> = {}) =>
  new EndUserCredits({
    db,
    camelRun: { url: "https://unused.invalid", apiKey: "unused" },
    builderDailyUsd: 0.6,
    botDailyUsd: 0.45,
    decideDailyUsd: 0.25,
    triageDailyUsd: 10,
    paid: true,
    ...opts,
  });

test("local credits: configure, shared bot pool, markup, lots, expiry, remaining rawUsd, and v2 run settlement", async () => {
  const credits = makeCredits();

  const first = await credits.configure();
  assert.equal(first.paused, false);
  const settings = await credits.local!.settings();
  assert.equal(settings.enabled, true);
  assert.equal(settings.allowances[BUILDER_BUCKET], 600_000);
  assert.equal(settings.sharedAllowances["bot:*"], 450_000);
  assert.equal(settings.allowances["decide:*"], 250_000);
  assert.equal(settings.markupBps, 7_500);

  const owner = "local-u1";
  const now = Date.now();

  // Initial remaining raw USD equals daily free allowance.
  const rem0 = await credits.remaining(owner, BUILDER_BUCKET, now);
  assert.equal(rem0.enabled, true);
  assert.equal(rem0.allowed, true);
  assert.equal(rem0.rawUsd, 0.6);

  // Shared bot pool across two bots: $0.30 + $0.15 exhausts $0.45 shared pool.
  await credits.debit(owner, botBucket("b1"), 0.3, "turn:b1:1", { call: "response" }, now);
  await credits.debit(owner, botBucket("b2"), 0.15, "turn:b2:1", { call: "response" }, now);
  // Idempotent replay does not double-charge.
  await credits.debit(owner, botBucket("b2"), 0.15, "turn:b2:1", { call: "response" }, now);

  const refusedBot = await credits.refusal(owner, botBucket("b1"), now);
  assert.ok(refusedBot);
  assert.equal(refusedBot.reason, "balance");
  assert.equal(creditRefused(new LocalCreditError(402, refusedBot.message, "END_USER_CREDIT", refusedBot)), true);

  // decide:* has its own $0.25 allowance and cannot spend paid credits.
  const remDecide = await credits.remaining(owner, decideBucket("b1"), now);
  assert.equal(remDecide.allowed, true);
  assert.equal(remDecide.rawUsd, 0.25);

  // Grant $1.75 charged paid credit (with +75% markup -> $1.00 raw spendable).
  const granted = await credits.grant(owner, { amount: microUsd(1.75), key: "grant:1", description: "Pack" });
  assert.equal(granted.replayed, false);
  const replayed = await credits.grant(owner, { amount: microUsd(1.75), key: "grant:1", description: "Pack" });
  assert.equal(replayed.replayed, true);

  // Now bot bucket has $0 free + $1.00 raw from $1.75 charged balance.
  const remBot = await credits.remaining(owner, botBucket("b1"), now);
  assert.equal(remBot.allowed, true);
  assert.equal(remBot.rawUsd, 1.0);

  // Builder bucket has $0.60 free + $1.00 raw = $1.60 raw.
  const remBuilder = await credits.remaining(owner, BUILDER_BUCKET, now);
  assert.equal(remBuilder.allowed, true);
  assert.equal(remBuilder.rawUsd, 1.6);

  // Debit $0.80 raw on builder: $0.60 free + $0.20 raw * 1.75 = $0.35 charged -> $1.40 balance left.
  await credits.debit(owner, BUILDER_BUCKET, 0.8, "v2run:run_1", { call: "response", agent: "agt_1" }, now);
  const userAfter = await credits.get(owner, [BUILDER_BUCKET, botBucket("b1")]);
  assert.equal(userAfter.balance, microUsd(1.4));

  // Expiring lot: grant $0.50 expiring in 60s, then expireDue removes it.
  const expAt = Date.now() + 60_000;
  await credits.grant(owner, { amount: microUsd(0.5), key: "grant:exp", expiresAt: expAt });
  assert.equal((await credits.get(owner)).balance, microUsd(1.9));
  const expiredCount = await credits.expireDue(100, expAt + 1);
  assert.equal(expiredCount, 1);
  assert.equal((await credits.get(owner)).balance, microUsd(1.4));

  // Spend & refund insufficient balance returns { refundable }.
  const tooMuch = await credits.spend(owner, { amount: microUsd(10), key: "spend:too-much" });
  assert.deepEqual(tooMuch, { refundable: microUsd(1.4) });
  const spent = await credits.spend(owner, { amount: microUsd(0.4), key: "spend:ok" });
  assert.ok("entry" in spent && spent.entry.balanceAfter === microUsd(1.0));

  // Track + sweep v2 runs idempotently.
  await credits.trackV2Run("run_sweep_1", "agt_builder_1", owner, BUILDER_BUCKET);
  const fakeFetch: typeof fetch = async () =>
    Response.json({ id: "run_sweep_1", status: "completed", usage: { costUsd: 0.1 } });
  const swept = await credits.sweepV2Runs("https://v2.invalid", "key", fakeFetch);
  assert.equal(swept, 1);
  // $0.10 raw * 1.75 = $0.175 charged -> $0.825 balance left.
  assert.equal((await credits.get(owner)).balance, microUsd(0.825));
  const { rows: leftRuns } = await db.query("select 1 from end_user_v2_runs where run_id = 'run_sweep_1'");
  assert.equal(leftRuns.length, 0);

  // Ledger, days, and usage queries work cleanly.
  const ledger = await credits.ledger(owner, { limit: 20 });
  assert.ok(ledger.entries.length >= 4);
  const days = await credits.days(owner);
  assert.ok(days.days.length >= 1);
  const usage = await credits.usage(owner, { from: now - 3_600_000, to: now + 3_600_000, step: "hour" });
  assert.ok(usage.rows.length >= 1);
});

test("local credits: debit never pushes free-tier balance negative and accumulates written_off", async () => {
  const credits = makeCredits();
  await credits.configure();

  const owner = "local-free-overshoot";
  const now = Date.now();
  const bucket = botBucket("b-free");

  // Free user (balance 0, $0.45 shared bot allowance) overshoots with a $0.60 raw turn.
  await credits.debit(owner, bucket, 0.6, "turn:free:1", { call: "response" }, now);

  const afterFirst = await credits.get(owner, [bucket]);
  assert.equal(afterFirst.balance, 0);
  const dayFirst = afterFirst.today.buckets.find(b => b.bucket === bucket);
  assert.ok(dayFirst);
  assert.equal(dayFirst.allowanceSpent, microUsd(0.45));
  assert.equal(dayFirst.paidSpent, 0);
  assert.equal(dayFirst.writtenOff, microUsd(0.15));

  // Second overshoot on the same UTC day accumulates written_off (exercises ON CONFLICT DO UPDATE).
  await credits.debit(owner, bucket, 0.1, "turn:free:2", { call: "response" }, now);

  const afterSecond = await credits.get(owner, [bucket]);
  assert.equal(afterSecond.balance, 0);
  const daySecond = afterSecond.today.buckets.find(b => b.bucket === bucket);
  assert.ok(daySecond);
  assert.equal(daySecond.allowanceSpent, microUsd(0.45));
  assert.equal(daySecond.paidSpent, 0);
  assert.equal(daySecond.writtenOff, microUsd(0.25));

  const ledger = await credits.local!.ledger(owner, { kinds: ["usage"], limit: 10 });
  assert.equal(ledger.entries.length, 2);
  assert.equal(ledger.entries[0].amount, 0);
  assert.equal(ledger.entries[0].balanceAfter, 0);
  assert.equal(ledger.entries[0].writtenOff, microUsd(0.1));
  assert.equal(ledger.entries[1].amount, 0);
  assert.equal(ledger.entries[1].balanceAfter, 0);
  assert.equal(ledger.entries[1].writtenOff, microUsd(0.15));

  const days = await credits.days(owner);
  assert.equal(days.days[0].freeRaw, microUsd(0.45));
  assert.equal(days.days[0].paidCharged, 0);
  assert.equal(days.days[0].writtenOff, microUsd(0.25));

  const usage = await credits.usage(owner, { from: now - 3_600_000, to: now + 3_600_000, step: "hour" });
  assert.equal(usage.rows.length, 1);
  assert.equal(usage.rows[0].paid, 0);
  assert.equal(usage.rows[0].writtenOff, microUsd(0.25));
});

test("local credits: paid user overshoot floors balance at 0, consumes only available lot, and writes off raw remainder", async () => {
  const credits = makeCredits();
  await credits.configure();

  const owner = "local-paid-overshoot";
  const now = Date.now();
  const bucket = botBucket("b-paid");
  const expAt = now + 86_400_000;

  // Grant $0.05 (50,000 charged micros) as an expiring lot.
  await credits.grant(owner, { amount: microUsd(0.05), key: "grant:small-lot", expiresAt: expAt });

  // Debit $0.65 raw: $0.45 covered by free allowance, $0.20 raw uncovered ($0.35 charged at +75% markup).
  // Only $0.05 charged is available -> balance drops to 0, lot consumed by $0.05, remainder written off in raw micro-USD.
  await credits.debit(owner, bucket, 0.65, "turn:paid:1", { call: "response" }, now);

  const expectedPaidRaw = Math.floor((microUsd(0.05) * 10_000) / 17_500); // 28_571
  const expectedWrittenOff = microUsd(0.2) - expectedPaidRaw; // 171_429

  const user = await credits.get(owner, [bucket]);
  assert.equal(user.balance, 0);
  const bDay = user.today.buckets.find(b => b.bucket === bucket);
  assert.ok(bDay);
  assert.equal(bDay.allowanceSpent, microUsd(0.45));
  assert.equal(bDay.paidSpent, microUsd(0.05));
  assert.equal(bDay.writtenOff, expectedWrittenOff);

  const { rows: lots } = await db.query(
    "select amount, remaining from end_user_lots where end_user = $1",
    [owner],
  );
  assert.equal(lots.length, 1);
  assert.equal(Number(lots[0].amount), microUsd(0.05));
  assert.equal(Number(lots[0].remaining), 0);

  const ledger = await credits.local!.ledger(owner, { kinds: ["usage"], limit: 5 });
  assert.equal(ledger.entries.length, 1);
  assert.equal(ledger.entries[0].amount, -microUsd(0.05));
  assert.equal(ledger.entries[0].balanceAfter, 0);
  assert.equal(ledger.entries[0].raw, microUsd(0.65));
  assert.equal(ledger.entries[0].allowance, microUsd(0.45));
  assert.equal(ledger.entries[0].writtenOff, expectedWrittenOff);
});

test("local credits: decide:* bucket never debits paid balance and dailyLimit caps paid spend", async () => {
  const credits = makeCredits();
  await credits.configure();

  const owner = "local-decide-and-limit";
  const now = Date.now();
  const expAt = now + 86_400_000;

  // Give the user $1.00 paid credit in an expiring lot.
  await credits.grant(owner, { amount: microUsd(1.0), key: "grant:decide-lot", expiresAt: expAt });

  // decide:* has $0.25 free allowance and bucketLimit = 0 -> overshoot must NOT touch paid balance or lots.
  const decide = decideBucket("b-dec");
  await credits.debit(owner, decide, 0.4, "turn:decide:1", { call: "decision" }, now);

  const afterDecide = await credits.get(owner, [decide]);
  assert.equal(afterDecide.balance, microUsd(1.0));
  const decideDay = afterDecide.today.buckets.find(b => b.bucket === decide);
  assert.ok(decideDay);
  assert.equal(decideDay.allowanceSpent, microUsd(0.25));
  assert.equal(decideDay.paidSpent, 0);
  assert.equal(decideDay.writtenOff, microUsd(0.15));

  const { rows: lotsAfterDecide } = await db.query(
    "select remaining from end_user_lots where end_user = $1",
    [owner],
  );
  assert.equal(Number(lotsAfterDecide[0].remaining), microUsd(1.0));

  // Set per-user dailyLimit = $0.10 charged: overshoot on builder must cap paid spend at $0.10.
  await credits.local!.update(owner, { dailyLimit: microUsd(0.1) });
  // Builder allowance is $0.60; debit $0.80 raw -> $0.20 raw uncovered ($0.35 charged), capped at $0.10 paid.
  await credits.debit(owner, BUILDER_BUCKET, 0.8, "turn:builder:limit", { call: "response" }, now);

  const afterLimit = await credits.get(owner, [BUILDER_BUCKET]);
  assert.equal(afterLimit.balance, microUsd(0.9));
  const builderDay = afterLimit.today.buckets.find(b => b.bucket === BUILDER_BUCKET);
  assert.ok(builderDay);
  assert.equal(builderDay.allowanceSpent, microUsd(0.6));
  assert.equal(builderDay.paidSpent, microUsd(0.1));
  assert.equal(builderDay.writtenOff, microUsd(0.2) - Math.floor((microUsd(0.1) * 10_000) / 17_500));

  // Explicit negative adjustment still works as intended, and subsequent debits do not push it further negative.
  const adj = await credits.local!.post(owner, { kind: "adjustment", amount: -microUsd(1.0), key: "adj:neg" });
  assert.equal(adj.entry.balanceAfter, -microUsd(0.1));
  await credits.debit(owner, BUILDER_BUCKET, 0.05, "turn:builder:after-neg", { call: "response" }, now);
  assert.equal((await credits.get(owner)).balance, -microUsd(0.1));
});

test("local credits: a builder brief's cap leaves out its running builder turn's spend", async t => {
  const credits = makeCredits({ builderDailyUsd: 0.4 });
  await credits.configure();
  const owner = "local-live-builder";
  await credits.grant(owner, { amount: microUsd(0.07), key: "grant:live-builder" });
  const fakeFetch = t.mock.fn(async () => Response.json({ status: "running", usage: { costUsd: 0.093 } }));
  credits.useV2Runtime("https://v2.invalid", "key", fakeFetch);
  const baseline = await credits.remaining(owner, BUILDER_BUCKET);
  assert.equal(baseline.rawUsd, 0.44);
  assert.equal(fakeFetch.mock.callCount(), 0);

  await credits.trackV2Run("run_live_builder", "agt_builder", owner, BUILDER_BUCKET);
  const left = await credits.remaining(owner, BUILDER_BUCKET);
  assert.equal(left.allowed, true);
  assert.equal(left.rawUsd, baseline.rawUsd - 0.093);
  assert.equal(fakeFetch.mock.callCount(), 1);
  assert.equal((await credits.get(owner)).balance, microUsd(0.07));
});

test("local credits: remaining settles a completed run and reads the new paid balance", async () => {
  const credits = makeCredits();
  await credits.configure();
  const owner = "local-live-completed";
  await credits.grant(owner, { amount: microUsd(0.7), key: "grant:live-completed" });
  await credits.trackV2Run("run_live_completed", "agt_builder", owner, BUILDER_BUCKET);
  credits.useV2Runtime("https://v2.invalid", "key", async () =>
    Response.json({ status: "completed", usage: { costUsd: 0.8 } }));

  // $0.60 free, then $0.20 raw at 1.75x takes $0.35 from the $0.70 balance.
  const left = await credits.remaining(owner, BUILDER_BUCKET);
  assert.equal(left.allowed, true);
  assert.equal(left.rawUsd, 0.2);
  assert.equal((await credits.get(owner)).balance, microUsd(0.35));
  assert.equal((await db.query("select 1 from end_user_v2_runs where end_user = $1", [owner])).rowCount, 0);
});

test("local credits: running spend that uses all remaining credit refuses the next run", async () => {
  const credits = makeCredits();
  await credits.configure();
  const owner = "local-live-held";
  await credits.trackV2Run("run_live_held_1", "agt_builder", owner, BUILDER_BUCKET);
  await credits.trackV2Run("run_live_held_2", "agt_manager", owner, BUILDER_BUCKET);
  credits.useV2Runtime("https://v2.invalid", "key", async () =>
    Response.json({ status: "running", usage: { costUsd: 0.3 } }));

  const left = await credits.remaining(owner, BUILDER_BUCKET);
  assert.equal(left.allowed, false);
  assert.equal(left.rawUsd, 0);
  assert.ok(left.refusal);
  assert.equal(left.refusal.reason, "balance");
  assert.match(left.refusal.message, /^This end user\b/);
  assert.equal(creditRefused(creditError(left.refusal)), true);
});

for (const failure of ["throw", "500"]) {
  test(`local credits: remaining fails open and keeps the tracked run on ${failure}`, async t => {
    const credits = makeCredits();
    await credits.configure();
    const owner = `local-live-failure-${failure}`;
    const run = `run_live_failure_${failure}`;
    const baseline = await credits.remaining(owner, BUILDER_BUCKET);
    await credits.trackV2Run(run, "agt_builder", owner, BUILDER_BUCKET);
    const log = t.mock.method(console, "error", () => {});
    credits.useV2Runtime("https://v2.invalid", "key", async () => {
      if (failure === "throw") throw new Error("fetch failed");
      return new Response(null, { status: 500 });
    });

    assert.deepEqual(await credits.remaining(owner, BUILDER_BUCKET), baseline);
    assert.equal((await db.query("select 1 from end_user_v2_runs where run_id = $1", [run])).rowCount, 1);
    assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), {
      type: "local_credit_v2_live_read_failed", owner, run, ...(failure === "throw" ? { error: "fetch failed" } : { status: 500 }),
    });
  });
}

test("local credits: remaining clears a missing run and leaves the cap unchanged", async () => {
  const credits = makeCredits();
  await credits.configure();
  const owner = "local-live-missing";
  const baseline = await credits.remaining(owner, BUILDER_BUCKET);
  await credits.trackV2Run("run_live_missing", "agt_builder", owner, BUILDER_BUCKET);
  credits.useV2Runtime("https://v2.invalid", "key", async () => new Response(null, { status: 404 }));

  assert.deepEqual(await credits.remaining(owner, BUILDER_BUCKET), baseline);
  assert.equal((await db.query("select 1 from end_user_v2_runs where end_user = $1", [owner])).rowCount, 0);
});

test("local credits: remaining ignores tracked runs for another bucket or owner", async t => {
  const credits = makeCredits();
  await credits.configure();
  const owner = "local-live-scope";
  const baseline = await credits.remaining(owner, BUILDER_BUCKET);
  await credits.trackV2Run("run_live_bot", "agt_bot", owner, botBucket("b1"));
  await credits.trackV2Run("run_live_other", "agt_builder", "local-live-other", BUILDER_BUCKET);
  const fakeFetch = t.mock.fn(async () => Response.json({ status: "running", usage: { costUsd: 0.1 } }));
  credits.useV2Runtime("https://v2.invalid", "key", fakeFetch);

  assert.deepEqual(await credits.remaining(owner, BUILDER_BUCKET), baseline);
  assert.equal(fakeFetch.mock.callCount(), 0);
});

test("local credits: remaining skips live reads without a v2 runtime", async t => {
  const fakeFetch = t.mock.fn(async () => Response.json({ status: "running", usage: { costUsd: 0.1 } }));
  const credits = makeCredits({ camelRun: { url: "https://unused.invalid", apiKey: "unused", fetch: fakeFetch } });
  await credits.configure();
  const owner = "local-live-no-runtime";
  const baseline = await credits.remaining(owner, BUILDER_BUCKET);
  await credits.trackV2Run("run_live_no_runtime", "agt_builder", owner, BUILDER_BUCKET);

  assert.deepEqual(await credits.remaining(owner, BUILDER_BUCKET), baseline);
  assert.equal(fakeFetch.mock.callCount(), 0);
});

test("local credits: a settle that fails inside remaining holds the run's cost and keeps the row", async t => {
  const credits = makeCredits();
  await credits.configure();
  const owner = "local-live-settle-fails";
  const run = "run_live_settle_fails";
  const baseline = await credits.remaining(owner, BUILDER_BUCKET);
  await credits.trackV2Run(run, "agt_builder", owner, BUILDER_BUCKET);
  credits.useV2Runtime("https://v2.invalid", "key", async () => Response.json({ status: "completed", usage: { costUsd: 0.1 } }));
  t.mock.method(credits.local!, "debit", async () => { throw new Error("lock timeout"); });
  const log = t.mock.method(console, "error", () => {});

  const left = await credits.remaining(owner, BUILDER_BUCKET);
  assert.equal(left.allowed, true);
  assert.equal(left.rawUsd, baseline.rawUsd - 0.1);
  assert.equal((await db.query("select 1 from end_user_v2_runs where run_id = $1", [run])).rowCount, 1);
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).type, "local_credit_v2_live_settle_failed");
});

test("local credits: remaining settles an ended run, reads the balance again, then holds a running one's spend", async t => {
  const credits = makeCredits();
  await credits.configure();
  const owner = "local-live-mixed";
  await credits.grant(owner, { amount: microUsd(0.7), key: "grant:live-mixed" });
  await credits.trackV2Run("run_live_mixed_done", "agt_builder", owner, BUILDER_BUCKET);
  await credits.trackV2Run("run_live_mixed_running", "agt_manager", owner, BUILDER_BUCKET);
  const fakeFetch = t.mock.fn(async (url: string | URL | Request) => String(url).includes("run_live_mixed_done")
    ? Response.json({ status: "completed", usage: { costUsd: 0.8 } })
    : Response.json({ status: "running", usage: { costUsd: 0.05 } }));
  credits.useV2Runtime("https://v2.invalid", "key", fakeFetch as typeof fetch);

  // The ended run: $0.60 free, then $0.20 raw at 1.75x takes $0.35, leaving $0.35 (= $0.20 raw); the running one holds $0.05.
  const left = await credits.remaining(owner, BUILDER_BUCKET);
  assert.equal(left.allowed, true);
  assert.equal(left.rawUsd, 0.2 - 0.05);
  assert.equal((await credits.get(owner)).balance, microUsd(0.35));
  const { rows } = await db.query("select run_id from end_user_v2_runs where end_user = $1", [owner]);
  assert.deepEqual(rows.map(row => row.run_id), ["run_live_mixed_running"]);

  // A bot's bucket never looks up builder runs.
  const calls = fakeFetch.mock.callCount();
  await credits.remaining(owner, botBucket("b1"));
  assert.equal(fakeFetch.mock.callCount(), calls);
});

test("local credits: team accounts automatically get $1,000/day allowances even with null ai_daily_usd or after resets", async () => {
  const adminInDb = "team-admin-db";
  const adminFresh = "team-admin-fresh";
  const regular = "regular-user-cap";
  await db.query("insert into users (id, name, ai_daily_usd) values ($1, 'Admin', null), ($2, 'Regular', null) on conflict (id) do nothing", [adminInDb, regular]);

  const credits = makeCredits({ team: [adminInDb, adminFresh] });
  await credits.configure();

  // Both DB-backed and fresh team accounts get $1,000/day overrides on configure.
  for (const admin of [adminInDb, adminFresh]) {
    const view = await credits.get(admin, [BUILDER_BUCKET, botBucket("b1"), decideBucket("b1")]);
    assert.equal(view.overrides.allowances[BUILDER_BUCKET], microUsd(1_000));
    assert.equal(view.overrides.allowances["decide:*"], microUsd(1_000));
    assert.equal(view.overrides.sharedAllowances["bot:*"], microUsd(1_000));
    assert.equal((await credits.remaining(admin, BUILDER_BUCKET)).rawUsd, 1_000);
    assert.equal((await credits.remaining(admin, botBucket("b1"))).rawUsd, 1_000);
    assert.equal((await credits.remaining(admin, decideBucket("b1"))).rawUsd, 1_000);
  }

  // Re-applying allowances (e.g. after ops/budget reset or free-tier sync) preserves the $1,000/day floor.
  await credits.applyAllowances(adminInDb);
  assert.equal((await credits.remaining(adminInDb, BUILDER_BUCKET)).rawUsd, 1_000);
  assert.equal((await credits.remaining(adminInDb, botBucket("b1"))).rawUsd, 1_000);

  // Even if end_users overrides are wiped manually, LocalEndUserCredits still protects team accounts.
  await db.query("delete from end_users where id = $1", [adminFresh]);
  assert.equal((await credits.remaining(adminFresh, BUILDER_BUCKET)).rawUsd, 1_000);
  assert.equal((await credits.remaining(adminFresh, botBucket("b1"))).rawUsd, 1_000);
  assert.equal((await credits.remaining(adminFresh, decideBucket("b1"))).rawUsd, 1_000);

  // Regular users remain capped at normal daily allowances.
  assert.equal((await credits.remaining(regular, BUILDER_BUCKET)).rawUsd, 0.6);
  assert.equal((await credits.remaining(regular, botBucket("b1"))).rawUsd, 0.45);
});

test("local credits: gptCostMultiplier discounts GPT response/decision calls, scales spendLimitUsd and in-flight holds, leaves voice/images full price, and skips pre-cutoff v2 runs", async () => {
  assert.equal(DEFAULT_GPT_COST_MULTIPLIER, 1);
  assert.equal(parseGptCostMultiplier(undefined, 0.2), 0.2);
  assert.equal(parseGptCostMultiplier("0.25", 1), 0.25);
  assert.equal(parseGptCostMultiplier("1", 0.2), 1);
  assert.throws(() => parseGptCostMultiplier("0", 1), /GPT_CREDIT_MULTIPLIER/);
  assert.throws(() => parseGptCostMultiplier("1.5", 1), /GPT_CREDIT_MULTIPLIER/);
  assert.throws(() => parseGptCostMultiplier("abc", 1), /GPT_CREDIT_MULTIPLIER/);

  const owner = "gpt-discount-user";
  const credits = makeCredits({ gptCostMultiplier: 0.2 });
  await credits.configure();

  // spendLimitUsd scales remaining rawUsd inversely (5x at 0.2), capped at max(remaining, $5).
  assert.equal(credits.gptSpendLimitUsd(0.34), 0.34 / 0.2);
  assert.equal(credits.gptSpendLimitUsd(2.0), 5);
  assert.equal(credits.gptSpendLimitUsd(10.0), 10.0);

  // Pre-cutoff Nov 20-21 Sol run must NOT be retroactively billed, and is removed from tracking.
  await credits.trackV2Run("run_old_sol", "agt_old", owner, BUILDER_BUCKET);
  await credits.settleV2Run("run_old_sol", owner, BUILDER_BUCKET, 24.48, "agt_old", V2_RUN_BILLING_CUTOFF_MS - 1_000);
  assert.equal((await credits.remaining(owner, BUILDER_BUCKET)).rawUsd, 0.6);
  const { rows: trackedAfterOld } = await db.query("select run_id from end_user_v2_runs where run_id = 'run_old_sol'");
  assert.equal(trackedAfterOld.length, 0);

  // Post-cutoff GPT builder run of $0.50 raw list cost debits $0.10 discounted ($0.60 -> $0.50 left).
  await credits.settleV2Run("run_terra_post", owner, BUILDER_BUCKET, 0.50, "agt_terra", V2_RUN_BILLING_CUTOFF_MS + 60_000);
  const remAfterTerra = await credits.remaining(owner, BUILDER_BUCKET);
  assert.ok(Math.abs(remAfterTerra.rawUsd - 0.50) < 1e-6, `expected ~0.50 left, got ${remAfterTerra.rawUsd}`);

  // Non-GPT calls (voice_realtime, image) stay at 1.0x full price.
  await credits.debit(owner, botBucket("b1"), 0.10, "voice_1", { call: "voice_realtime" });
  await credits.debit(owner, botBucket("b1"), 0.05, "img_1", { call: "image" });
  // GPT bot response call of $0.25 raw debits $0.05 discounted.
  await credits.debit(owner, botBucket("b1"), 0.25, "resp_1", { call: "response" });
  const remBot = await credits.remaining(owner, botBucket("b1"));
  assert.ok(Math.abs(remBot.rawUsd - (0.45 - 0.10 - 0.05 - 0.05)) < 1e-6, `expected ~0.25 left, got ${remBot.rawUsd}`);

  // In-flight v2 run hold in remaining() is also scaled by gptCostMultiplier (0.50 * 0.2 = 0.10 held).
  await credits.trackV2Run("run_inflight_scaled", "agt_terra", owner, BUILDER_BUCKET);
  credits.useV2Runtime("https://v2.invalid", "tok", (async () =>
    new Response(JSON.stringify({ status: "running", startedAt: V2_RUN_BILLING_CUTOFF_MS + 120_000, usage: { costUsd: 0.50 } }), { status: 200 })) as typeof fetch);
  const remInflight = await credits.remaining(owner, BUILDER_BUCKET);
  assert.ok(Math.abs(remInflight.rawUsd - (0.50 - 0.10)) < 1e-6, `expected ~0.40 left, got ${remInflight.rawUsd}`);
  await db.query("delete from end_user_v2_runs where run_id = 'run_inflight_scaled'");

  await credits.debit(owner, BUILDER_BUCKET, 0.25, "describe_1", { call: "describe_picture" });
  await credits.debit(owner, BUILDER_BUCKET, 0.05, "transcribe_1", { call: "transcription" });
  const { rows } = await db.query(`select raw::int, metadata->>'call' as call from end_user_ledger
    where tenant = $1 and end_user = $2 and idempotency_key in ('describe_1','transcribe_1') order by id`, [credits.local.tenant, owner]);
  assert.deepEqual(rows, [{ raw: 50000, call: "describe_picture" }, { raw: 50000, call: "transcription" }]);
});

test("local credits: remaining() clamps expired-lot subtraction identically to expireLots()", async () => {
  const credits = makeCredits();
  await credits.configure();
  const owner = "local-expired-lot-clamp";
  const now = Date.now();
  const expAt = now + 60_000;

  // Grant $1.00 expiring lot, then apply a negative adjustment of -$0.80 leaving balance = $0.20 while lot.remaining is still $1.00.
  await credits.grant(owner, { amount: microUsd(1.0), key: "grant:clamp-lot", expiresAt: expAt });
  await credits.local!.post(owner, { kind: "adjustment", amount: -microUsd(0.8), key: "adj:clamp-down" });

  // After the lot expires (before expireDue has run), remaining() must clamp balance at 0 (not -$0.80!),
  // so the user still has their full $0.60 free builder allowance and balance matches post-expireDue.
  const beforeExpire = await credits.remaining(owner, BUILDER_BUCKET, expAt + 1);
  assert.equal(beforeExpire.allowed, true);
  assert.equal(beforeExpire.rawUsd, 0.6);

  await credits.expireDue(100, expAt + 1);
  const afterExpire = await credits.remaining(owner, BUILDER_BUCKET, expAt + 1);
  assert.deepEqual(beforeExpire, afterExpire);
  assert.equal((await credits.local!.get(owner, [BUILDER_BUCKET], expAt + 1)).balance, 0);
});

test("sweepV2Runs retains & rotates >24h active running runs until terminal, settles >7d zombie running runs, and quarantines >7d unknown runs", async t => {
  const credits = makeCredits();
  await credits.configure();
  const owner = "local-sweep-rotate";
  await credits.grant(owner, { amount: microUsd(2.0), key: "grant:sweep-rotate" });
  const baseNow = Date.parse("2026-11-30T12:00:00Z");

  // Clean any leftover rows from earlier tests in this file.
  await db.query("delete from end_user_v2_runs");

  // 1) Two unknown (<7d) runs and one running (<24h) run at the head, followed by a newer completed run behind them.
  await db.query(
    `insert into end_user_v2_runs (run_id, agent_id, end_user, bucket, created_at) values
      ('run_unk_1', 'agt_1', $1, $2, $3),
      ('run_unk_2', 'agt_1', $1, $2, $4),
      ('run_act_1', 'agt_1', $1, $2, $5),
      ('run_done_behind', 'agt_1', $1, $2, $6)`,
    [owner, BUILDER_BUCKET, new Date(baseNow - 4 * 3600_000), new Date(baseNow - 3 * 3600_000), new Date(baseNow - 2 * 3600_000), new Date(baseNow - 1 * 3600_000)],
  );

  const seen: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    const id = url.split("/").pop()!;
    seen.push(id);
    if (id.startsWith("run_unk_")) return new Response(null, { status: 500 });
    if (id === "run_act_1") return Response.json({ status: "running", usage: { costUsd: 0.05 } });
    if (id === "run_done_behind") return Response.json({ status: "completed", startedAt: baseNow - 3600_000, usage: { costUsd: 0.8 } });
    return new Response(null, { status: 404 });
  };

  // Sweep 1 (limit=2): reads the two unknown runs, rotates their last_checked_at so they don't wedge the head.
  assert.equal(await credits.sweepV2Runs("https://v2.invalid", "key", fakeFetch, 2, baseNow), 0);
  assert.deepEqual(seen, ["run_unk_1", "run_unk_2"]);

  // Sweep 2 (limit=2): MUST reach run_act_1 and run_done_behind (nulls first!), settling run_done_behind!
  assert.equal(await credits.sweepV2Runs("https://v2.invalid", "key", fakeFetch, 2, baseNow + 60_000), 1);
  assert.deepEqual(seen.slice(2), ["run_act_1", "run_done_behind"]);
  // $0.60 free builder allowance + $0.20 raw * 1.75 = $0.35 charged -> $1.65 balance left.
  assert.equal((await credits.get(owner)).balance, microUsd(1.65));
  assert.equal((await db.query("select 1 from end_user_v2_runs where run_id = 'run_done_behind'")).rowCount, 0);

  // 2) Active >24h (25h) running run MUST NOT be prematurely settled under `v2run:<id>` or deleted:
  //    rotate its last_checked_at so newer runs behind it still sweep, retain tracking, and bill the full final
  //    cost once it actually finishes later at a higher spend.
  await db.query("delete from end_user_v2_runs");
  await db.query(
    `insert into end_user_v2_runs (run_id, agent_id, end_user, bucket, created_at) values
      ('run_long_running', 'agt_1', $1, $2, $3),
      ('run_after_long', 'agt_1', $1, $2, $4)`,
    [owner, BUILDER_BUCKET, new Date(baseNow - 25 * 3600_000), new Date(baseNow - 1 * 3600_000)],
  );
  let longFinished = false;
  const longSeen: string[] = [];
  const longFetch: typeof fetch = async (input) => {
    const id = String(input).split("/").pop()!;
    longSeen.push(id);
    if (id === "run_long_running") {
      return Response.json(
        longFinished
          ? { status: "completed", startedAt: baseNow - 25 * 3600_000, usage: { costUsd: 0.5 } }
          : { status: "running", startedAt: baseNow - 25 * 3600_000, usage: { costUsd: 0.2 } },
      );
    }
    if (id === "run_after_long") {
      return Response.json({ status: "completed", startedAt: baseNow - 3600_000, usage: { costUsd: 0.1 } });
    }
    return new Response(null, { status: 404 });
  };
  const previewLong = await credits.previewV2Runs(db, "https://v2.invalid", "key", longFetch, 1, baseNow);
  assert.equal(previewLong.running, 1);
  assert.equal(previewLong.stale, 0);
  assert.equal(previewLong.settleUsd, 0);
  longSeen.length = 0;

  // Sweep with limit=1 checks the 25h running run, rotates it without settling/deleting.
  assert.equal(await credits.sweepV2Runs("https://v2.invalid", "key", longFetch, 1, baseNow), 0);
  assert.deepEqual(longSeen, ["run_long_running"]);
  assert.equal((await credits.get(owner)).balance, microUsd(1.65));
  const { rows: [keptLong] } = await db.query("select last_checked_at from end_user_v2_runs where run_id = 'run_long_running'");
  assert.ok(keptLong?.last_checked_at, "25h running run must stay tracked with updated last_checked_at");

  // Next sweep with limit=1 rotates past run_long_running and settles run_after_long ($0.10 * 1.75 = $0.175 -> $1.475 left).
  assert.equal(await credits.sweepV2Runs("https://v2.invalid", "key", longFetch, 1, baseNow + 60_000), 1);
  assert.deepEqual(longSeen.slice(1), ["run_after_long"]);
  assert.equal((await credits.get(owner)).balance, microUsd(1.475));

  // Once run_long_running actually finishes at 26h with higher final cost ($0.50), full $0.50 is billed ($0.875 charged -> $0.60 left).
  longFinished = true;
  assert.equal(await credits.sweepV2Runs("https://v2.invalid", "key", longFetch, 10, baseNow + 3600_000), 1);
  assert.equal((await credits.get(owner)).balance, microUsd(0.6));
  assert.equal((await db.query("select 1 from end_user_v2_runs where run_id = 'run_long_running'")).rowCount, 0);

  // 3) Zombie >7d running run settles accrued cost, removes tracking row, and writes a v2_run_abandoned ops event.
  const errLog = t.mock.method(console, "error", () => {});
  await db.query(
    "insert into end_user_v2_runs (run_id, agent_id, end_user, bucket, created_at) values ('run_zombie_running', 'agt_1', $1, $2, $3)",
    [owner, BUILDER_BUCKET, new Date(baseNow - 8 * 24 * 3600_000)],
  );
  const zombieFetch: typeof fetch = async () => Response.json({ status: "running", startedAt: baseNow - 8 * 24 * 3600_000, usage: { costUsd: 0.2 } });
  const previewZombie = await credits.previewV2Runs(db, "https://v2.invalid", "key", zombieFetch, 10, baseNow);
  assert.equal(previewZombie.stale, 1);
  assert.equal(previewZombie.running, 0);
  assert.equal(previewZombie.rawUsd, 0.2);
  assert.equal(previewZombie.settleUsd, 0.2);
  assert.equal(await credits.sweepV2Runs("https://v2.invalid", "key", zombieFetch, 10, baseNow), 1);
  // $0.20 raw * 1.75 = $0.35 charged -> $0.25 balance left, row deleted, ops event recorded.
  assert.equal((await credits.get(owner)).balance, microUsd(0.25));
  assert.equal((await db.query("select 1 from end_user_v2_runs where run_id = 'run_zombie_running'")).rowCount, 0);
  const { rows: zombieAbandoned } = await db.query("select subject, detail from ops_events where kind = 'v2_run_abandoned' and detail->>'runId' = 'run_zombie_running'");
  assert.equal(zombieAbandoned.length, 1);
  assert.equal(zombieAbandoned[0].subject, owner);
  assert.equal(zombieAbandoned[0].detail.state, "running");

  // 4) Persistently unknown run >7 days old is quarantined/deleted and writes a v2_run_abandoned ops event.
  await db.query(
    "insert into end_user_v2_runs (run_id, agent_id, end_user, bucket, created_at) values ('run_unk_old', 'agt_1', $1, $2, $3)",
    [owner, BUILDER_BUCKET, new Date(baseNow - 8 * 24 * 3600_000)],
  );
  const failFetch: typeof fetch = async () => new Response(null, { status: 502 });
  assert.equal(await credits.sweepV2Runs("https://v2.invalid", "key", failFetch, 10, baseNow), 0);
  assert.equal((await db.query("select 1 from end_user_v2_runs where run_id = 'run_unk_old'")).rowCount, 0);
  const { rows: abandoned } = await db.query("select subject, detail from ops_events where kind = 'v2_run_abandoned' and detail->>'runId' = 'run_unk_old'");
  assert.equal(abandoned.length, 1);
  assert.equal(abandoned[0].subject, owner);
  assert.equal(abandoned[0].detail.status, 502);
  assert.ok(errLog.mock.callCount() >= 2);
});

test("configure isolates per-user applyAllowances failures, still applies remaining users, and throws AggregateError", async t => {
  const uFail = "cfg-u1-fail";
  const uOk = "cfg-u2-ok";
  const teamOk = "cfg-team-ok";
  await db.query(
    "insert into users (id, name, ai_daily_usd) values ($1, 'Fail', 5), ($2, 'Ok', 5) on conflict (id) do update set ai_daily_usd = excluded.ai_daily_usd",
    [uFail, uOk],
  );
  const credits = makeCredits({ team: [teamOk] });
  const origApply = credits.applyAllowances.bind(credits);
  const applied: string[] = [];
  t.mock.method(console, "error", () => {});
  t.mock.method(credits, "applyAllowances", async (owner: string, now?: Date, change?: any) => {
    if (owner === uFail) throw new Error("boom for uFail");
    applied.push(owner);
    return origApply(owner, now, change);
  });

  await assert.rejects(
    () => credits.configure(),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 1);
      assert.match(error.message, new RegExp(uFail));
      return true;
    },
  );
  assert.ok(applied.includes(uOk), "subsequent DB user still got overrides applied");
  assert.ok(applied.includes(teamOk), "subsequent team user still got overrides applied");
  assert.equal((await credits.remaining(uOk, botBucket("b1"))).rawUsd, 5);
  assert.equal((await credits.remaining(teamOk, BUILDER_BUCKET)).rawUsd, 1_000);
});
