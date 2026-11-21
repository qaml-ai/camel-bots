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
  const now = Date.UTC(2026, 10, 21, 12, 0, 0);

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
