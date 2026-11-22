import { test } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/db.ts";
import {
  BUILDER_BUCKET,
  EndUserCredits,
  LocalCreditError,
  botBucket,
  creditRefused,
  decideBucket,
  microUsd,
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
    local: true,
    ...opts,
  });

test("local credits: configure, shared bot pool, markup, lots, expiry, remaining rawUsd, and v2 run settlement", async () => {
  const credits = makeCredits();
  assert.equal(credits.isLocal, true);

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
