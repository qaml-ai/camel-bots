import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import fc from "fast-check";
import { EndUserCredits, botBucket, botCreditNow, decideBucket } from "../src/app/credits.ts";
import { Teams } from "../src/app/teams.ts";
import { ApiError } from "../src/api/http.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

async function fixture(t: TestContext) {
  const fake = await fakeCamelRun();
  t.after(() => fake.close());
  const { pool } = await testDatabase();
  const db = pool();
  const owner = "pool-owner";
  await db.query("insert into users(id,name) values($1,'Pool owner')", [owner]);
  const credits = new EndUserCredits({ db, camelRun: { url: fake.url, apiKey: fake.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, decideDailyUsd: 0.25, triageDailyUsd: 10, paid: true });
  const teams = new Teams(db, {
    beforeMove: async ({ bot, from, to }) => credits.botFreePools.move(bot, from.subject, to.subject),
    afterMove: async ({ bot }) => credits.botFreePools.reconcile(bot),
  });
  const first = await teams.create(owner, "First"), second = await teams.create(owner, "Second");
  await credits.configure();
  let index = 0;
  const bot = async () => {
    const id = `pool-bot-${++index}`;
    await db.query("insert into app_bots(bot,owner) values($1,$2)", [id, owner]);
    return id;
  };
  const subjects = [owner, first.billingSubject, second.billingSubject];
  for (const subject of subjects) await credits.grant(subject, { amount: 10_000_000, key: `fund:${subject}` });
  const freeSpent = (bot: string, bucket = botBucket(bot)) => subjects.reduce((sum, subject) => sum + fake.endUser(subject).ledger.filter(entry => entry.kind === "usage" && entry.bucket === bucket).reduce((total, entry) => total + entry.allowance, 0), 0);
  const move = (bot: string, target: number) => teams.moveBot(owner, bot, target === 0 ? null : target === 1 ? first.id : second.id);
  return { db, fake, credits, teams, owner, first, second, subjects, bot, freeSpent, move };
}

test("moves carry both free pools, preserve each payer's usage, and bill excess to the current principal", async t => {
  const f = await fixture(t), bot = await f.bot(), bucket = botBucket(bot), decide = decideBucket(bot);
  f.fake.charge(f.owner, bucket, 400_000);
  f.fake.charge(f.owner, decide, 100_000);
  await f.move(bot, 1);
  let current = await f.credits.get(f.first.billingSubject, [bucket, decide]);
  assert.deepEqual(current.today.buckets.map(day => day.allowanceLeft), [600_000, 150_000]);
  assert.equal(f.fake.endUser(f.owner).allowances[bucket], 0);
  f.fake.charge(f.first.billingSubject, bucket, 300_000);
  f.fake.charge(f.first.billingSubject, decide, 100_000);
  await f.move(bot, 0);
  current = await f.credits.get(f.owner, [bucket, decide]);
  assert.deepEqual(current.today.buckets.map(day => day.allowanceLeft), [300_000, 50_000]);
  f.fake.charge(f.owner, bucket, 400_000);
  f.fake.charge(f.owner, decide, 60_000);
  assert.equal(f.freeSpent(bot), 1_000_000);
  assert.equal(f.freeSpent(bot, decide), 250_000);
  assert.equal(f.fake.endUser(f.first.billingSubject).ledger.find(entry => entry.bucket === bucket)?.allowance, 300_000);
  assert.equal(f.fake.endUser(f.owner).ledger.find(entry => entry.bucket === bucket)?.amount, -175_000);
});

test("in-flight holds cannot be granted a second time, and releasing them recovers unused free credit", async t => {
  const f = await fixture(t), bot = await f.bot(), bucket = botBucket(bot);
  f.fake.charge(f.owner, bucket, 200_000);
  f.fake.endUser(f.owner).held[bucket] = 400_000;
  await f.move(bot, 1);
  assert.equal((await f.credits.get(f.first.billingSubject, [bucket])).today.buckets[0].allowanceLeft, 400_000);
  await f.db.query("insert into bot_credit_out(bot,subject,day) values($1,$2,(now() at time zone 'utc')::date)", [bot,f.first.billingSubject]);
  assert.equal((await botCreditNow(f.db,bot)).out,true);
  f.fake.endUser(f.owner).held[bucket] = 0;
  await f.credits.botFreePools.reconcile(bot);
  assert.equal((await f.credits.get(f.first.billingSubject, [bucket])).today.buckets[0].allowanceLeft, 800_000);
  assert.equal((await botCreditNow(f.db,bot)).out,false,"released reservations clear a previous credit refusal");
  assert.equal(f.fake.endUser(f.owner).allowances[bucket], 0);
});

test("a late refusal from the former principal never blocks the new payer", async t => {
  const f=await fixture(t),bot=await f.bot();
  await f.move(bot,1);
  await f.db.query("insert into bot_credit_out(bot,subject,day) values($1,$2,(now() at time zone 'utc')::date)",[bot,f.owner]);
  const credit=await botCreditNow(f.db,bot);
  assert.equal(credit.credit.subject,f.first.billingSubject);
  assert.equal(credit.out,false);
});

test("a lost grant response leaves a durable recovery mark and never adds the pool twice", async t => {
  const f = await fixture(t), bot = await f.bot(), bucket = botBucket(bot);
  f.fake.charge(f.owner, bucket, 300_000);
  const update = f.credits.endUsers.update.bind(f.credits.endUsers);
  let lose = true;
  f.credits.endUsers.update = async (subject, input) => {
    const result = await update(subject, input);
    if (lose && subject === f.first.billingSubject && Number(input.allowances?.[bucket]) > 0) { lose = false; throw new Error("lost grant response"); }
    return result;
  };
  await assert.rejects(f.move(bot, 1), /lost grant response/);
  assert.equal((await f.teams.principal(bot)).subject, f.owner);
  assert.equal((await f.db.query("select dirty from bot_free_pools where bot=$1", [bot])).rows[0].dirty, true);
  await f.credits.botFreePools.refresh();
  assert.equal(f.fake.endUser(f.first.billingSubject).allowances[bucket], 0);
  assert.equal((await f.credits.get(f.owner, [bucket])).today.buckets[0].allowanceLeft, 700_000);
  await f.move(bot, 1);
  assert.equal((await f.credits.get(f.first.billingSubject, [bucket])).today.buckets[0].allowanceLeft, 700_000);
  assert.equal((await f.db.query("select dirty from bot_free_pools where bot=$1", [bot])).rows[0].dirty, false);
});

test("daily refresh uses the active principal's policy while former principals stay fenced", async t => {
  const f = await fixture(t), bot = await f.bot(), bucket = botBucket(bot);
  f.fake.charge(f.owner, bucket, 900_000);
  await f.move(bot, 1);
  // Simulate restart after midnight: the runtime has a fresh day; our durable
  // mark still has the prior day. Its old grant must not be mistaken for policy.
  for (const subject of f.subjects) {
    const account = f.fake.endUser(subject);
    account.spent = {}; account.days.clear(); account.ledger = [];
  }
  await f.db.query("update bot_free_pools set day=day-1 where bot=$1", [bot]);
  await f.credits.botFreePools.refresh();
  assert.equal((await f.credits.get(f.first.billingSubject, [bucket])).today.buckets[0].allowanceLeft, 1_000_000);
  assert.equal(f.fake.endUser(f.owner).allowances[bucket], 0);
});

test("concurrent moves and arbitrary spending never mint another daily free pool", async t => {
  const f = await fixture(t);
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ target: fc.integer({ min: 0, max: 2 }), spend: fc.integer({ min: 0, max: 450_000 }) }), { minLength: 2, maxLength: 14 }), async actions => {
    const bot = await f.bot(), bucket = botBucket(bot);
    for (let i = 0; i < actions.length; i += 2) {
      // SQL admission serializes the same bot. A stale move may get a 409 and
      // its caller must reload; either way only the committed principal spends.
      const outcomes = await Promise.allSettled(actions.slice(i, i + 2).map(action => f.move(bot, action.target)));
      assert.ok(outcomes.some(outcome => outcome.status === "fulfilled"));
      for (const outcome of outcomes) if (outcome.status === "rejected") assert.ok(outcome.reason instanceof ApiError && outcome.reason.status === 409, String(outcome.reason));
      const current = await f.teams.principal(bot);
      f.fake.charge(current.subject, bucket, actions[i].spend);
      assert.ok(f.freeSpent(bot) <= 1_000_000);
      const past = (await f.db.query("select subject from bot_free_pool_subjects where bot=$1 and subject<>$2", [bot, current.subject])).rows;
      for (const { subject } of past) assert.equal(f.fake.endUser(subject).allowances[bucket], 0);
    }
  }), { numRuns: 12, seed: 20261104 });
});

test("more than fifty moved bots retain separate free pools without an app-side quota", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 55; i++) {
    const bot = await f.bot(), bucket = botBucket(bot);
    f.fake.charge(f.owner, bucket, 100_000);
    await f.move(bot, 1);
    assert.equal((await f.credits.get(f.first.billingSubject, [bucket])).today.buckets[0].allowanceLeft, 900_000);
  }
  assert.equal((await f.db.query("select count(*)::int n from bot_free_pools")).rows[0].n, 55);
});
