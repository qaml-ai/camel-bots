// The money jobs' tick (src/app/money-tick.ts), as the Workers deploy runs it from a queue job: dry writes nothing and
// says what each round would do; on runs the rounds within their caps; each job under its actor through the tick's own
// lease; the budget; never throwing. Postgres, with the real credits, rewards, referrals, creators and made-with code.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { transaction } from "../src/db.ts";
import { Ownership } from "../src/storage/ownership.ts";
import { EndUserCredits, BUILDER_BUCKET } from "../src/app/credits.ts";
import { microOfCredits, type CreditSkus, type PaidCredits, type Wallet } from "../src/app/credit-skus.ts";
import { Rewards } from "../src/app/rewards.ts";
import { Referrals } from "../src/app/referrals.ts";
import { Creators } from "../src/app/creators.ts";
import { MadeWithOff } from "../src/app/made-with-off.ts";
import { DEFAULT_REWARDS } from "../src/shared/rewards.ts";
import { RequestScope } from "../cloudflare-worker/src/request-scope.ts";
import {
  MONEY_CAPS, MONEY_STATE_KEY, MONEY_STATE_KEY_DRY, MONEY_TICK_MINUTE, MoneyDryWriteError, buildMoneyJobs, isReadOnlySql, moneyJobDue, moneyJobsMode, moneyTickDue,
  readOnlyDb, runMoneyTick, type MoneyJob,
} from "../src/app/money-tick.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const DAY = 86_400_000;
const credits = new EndUserCredits({ db, camelRun: { url: "https://camelrun.invalid", apiKey: "unused" }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1 });
await credits.configure();

/** PaidCredits as the made-with job reads it: nobody has credits or the plan (its preview reads balances from Postgres). */
class NoPaidCredits implements PaidCredits {
  readonly skus: CreditSkus = { sku: { pack500: "1", pack1000: "2", pack2500: "3", plan: "4" }, product: new Map() };
  readonly applicationId = "app";
  async wallet(): Promise<Wallet> { return { credits: 0, plan: null }; }
  async spend(): Promise<boolean> { return false; }
}

const dms: Array<{ user: string; kind?: string; text?: string }> = [];
const notices = { publicUrl: "https://bots.example", dm: async (user: string, text: string, kind?: string) => { dms.push({ user, kind, text }); } };
const rewards = new Rewards({ db, credits, team: [], ...DEFAULT_REWARDS, notices });
const referrals = new Referrals({ db, credits, mode: "on", team: [], monthlyUsd: 100_000, notices });
const creators = new Creators({ db, credits, mode: "on", team: [], notices });
const madeWithOff = new MadeWithOff({ db, paidCredits: new NoPaidCredits() });
/** camelRun v2 as the tracked runs' reads see it: every run completed at $0.50, started now. */
const v2Fetch: typeof fetch = async () => Response.json({ status: "completed", startedAt: Date.now(), usage: { costUsd: 0.5 } });
const sources = { credits, v2: { baseUrl: "https://v2.invalid", apiKey: "k", fetch: v2Fetch }, rewards, referrals, creators, madeWithOff };

const MONEY_TABLES = ["users", "end_users", "end_user_lots", "end_user_ledger", "end_user_days", "end_user_v2_runs", "credit_rewards", "credit_rewards_cursor", "reward_touches",
  "referrals", "credit_allowances", "creators", "creator_makers", "made_with_off", "made_with_owners", "ops_events", "builder_sends"];
/** Every money table's rows, as one hash each: what a dry tick must leave as it was. */
async function fingerprint(): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const table of MONEY_TABLES) out[table] = (await db.query(`select md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as h from ${table} t`)).rows[0].h;
  return out;
}

let sessions = 0;
const lease = () => new Ownership(db, { node: `cf-worker-${(++sessions).toString(36)}-test`, ttlMs: 60_000 });
/** A tick's minute: at least two minutes from now, on a minute every job is due (the tick's own, every quarter hour). */
function dueAt(): Date {
  const at = new Date(Date.now() + 120_000);
  at.setUTCSeconds(0, 0);
  while (!moneyJobDue(at, 15)) at.setTime(at.getTime() + 60_000);
  return at;
}
let sequence = 0;
const snowflake = (ageDays = 100) => String((BigInt(Date.now() - ageDays * DAY) - 1420070400000n) << 22n | BigInt(++sequence));
async function person(options: { live?: boolean } = {}) {
  const id = snowflake();
  await db.query("insert into users(id,name,created_at) values($1,$1,$2)", [id, new Date(Date.now() - 100 * DAY)]);
  if (options.live) {
    const bot = randomUUID();
    await db.query("insert into app_bots(bot,owner) values($1,$2)", [bot, id]);
    await db.query("insert into bot_versions(bot,version,script,manifest) values($1,1,'','{}')", [bot]);
  }
  return id;
}
const balance = async (user: string) => (await db.query("select balance from end_users where id = $1", [user])).rows[0]?.balance;

/** The backlog a tick finds: a due lot, a tracked v2 run, a reward earned three days ago, a pending referral that qualifies. */
async function backlog(at: Date) {
  const owner = await person();
  await credits.grant(owner, { amount: microOfCredits(200), key: "lot:plus", expiresAt: Date.now() + 60_000 });
  assert.ok(at.getTime() > Date.now() + 60_000);
  await credits.trackV2Run("run-1", "agt-1", owner, BUILDER_BUCKET);
  const maker = await person({ live: true });
  await db.query("insert into credit_rewards_cursor(singleton, event_id) values (true, 0) on conflict do nothing");
  await db.query("insert into credit_rewards(key,user_id,kind,subject,credits,earned_at) values($1,$2,'person',$3,50,$4)", [`person:${maker}:x`, maker, "x", new Date(Date.now() - 3 * DAY)]);
  const referrer = await person({ live: true });
  const friend = await person();
  await db.query("insert into referrals(friend,referrer,code,credits,state,friend_deferred,claimed_at) values($1,$2,'CODE1',100,'pending',false,$3)", [friend, referrer, new Date(Date.now() - 3 * DAY)]);
  await db.query("insert into builder_sends(owner,source) values($1,'web')", [friend]);
  return { owner, maker, referrer, friend };
}

beforeEach(async () => {
  await db.query(`truncate ${MONEY_TABLES.join(", ")}, app_bots, bot_versions, nodes, bot_owners, ops_state cascade`);
  await credits.configure();
  dms.length = 0;
});

test("the mode and the minutes: dry unless set, off for anything unknown; a tick every five minutes two past, the quarter-hour jobs on three of them", () => {
  assert.equal(moneyJobsMode(undefined), "dry");
  assert.equal(moneyJobsMode(" on "), "on");
  assert.equal(moneyJobsMode("off"), "off");
  assert.equal(moneyJobsMode("onn"), "off");
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 28, 20, minute));
  assert.equal(MONEY_TICK_MINUTE, 2);
  assert.deepEqual([0, 2, 5, 7, 17, 57].map(minute => moneyTickDue(at(minute))), [false, true, false, true, true, true]);
  assert.deepEqual([2, 7, 17, 32, 47].map(minute => moneyJobDue(at(minute), 15)), [true, false, true, true, true]);
});

test("the read-only Db: plain reads pass, every write, locking read, advisory lock and transaction is refused before it is sent", async () => {
  assert.equal(isReadOnlySql("select 1"), true);
  assert.equal(isReadOnlySql("\n  -- a note\n  with due as (select 1) select count(*) from due"), true);
  assert.equal(isReadOnlySql("select r.* from credit_rewards r where r.updated_at > now() and r.deleted is null and created_at < now()"), true);
  assert.equal(isReadOnlySql("select ';' as semi"), true);
  assert.equal(isReadOnlySql("select $$; delete from referrals$$"), true);
  assert.equal(isReadOnlySql("select 1;"), true);
  assert.equal(isReadOnlySql("select 1; -- trailing comment"), true);
  assert.equal(isReadOnlySql("select 1; /* trailing comment */"), true);
  assert.equal(isReadOnlySql("select 1 /* ; delete from referrals */"), true);
  for (const sql of [
    "insert into ops_state (key, value) values ('a', 'b')", "update users set name = 'x'", "delete from referrals", "begin", "commit",
    "with w as (update referrals set state = 'void' returning 1) select * from w", "select * from users where id = $1 for update",
    "select pg_advisory_xact_lock(1)", "select nextval('s')", "select * into t from users", "truncate users",
    "select 1; delete from referrals", "select 1; update users set name = 'x'", "select 1; select 2",
    "select 1; /* stacked */ delete from referrals", "select 'a\\' ; delete from referrals", "select $$;$$ ; delete from referrals",
  ]) assert.equal(isReadOnlySql(sql), false, sql);
  const guarded = readOnlyDb(db);
  assert.equal((await guarded.query("select 1 as one")).rows[0].one, 1);
  await assert.rejects(async () => guarded.query("insert into ops_state (key, value) values ('a', 'b')"), MoneyDryWriteError);
  await assert.rejects(transaction(guarded, async () => undefined), MoneyDryWriteError);
  assert.equal((await db.query("select count(*)::int as n from ops_state")).rows[0].n, 0);
});

test("a dry tick writes nothing to the money tables, and says what each round would do, in ops_state too", async () => {
  const at = dueAt();
  await backlog(at);
  const before = await fingerprint();
  const result = await runMoneyTick({ db, ownership: lease(), mode: "dry", jobs: buildMoneyJobs(sources), now: at });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(await fingerprint(), before);
  assert.deepEqual(dms, []);
  assert.deepEqual(Object.fromEntries(Object.entries(result.jobs).map(([name, job]) => [name, job.status])),
    { credits_expire: "ran", v2_runs: "ran", free_tier: "ran", made_with: "ran", creators: "ran", rewards: "ran", referrals: "ran" });
  const jobs = result.jobs as Record<string, { summary: any }>;
  assert.deepEqual(jobs.credits_expire.summary, { people: 1, wouldExpirePeople: 1, lots: 1, lostMicroUsd: microOfCredits(200), lostUsd: 2 });
  assert.deepEqual(jobs.v2_runs.summary, { tracked: 1, read: 1, wouldSettle: 1, settleUsd: 0.5, rawUsd: 0.5, cutoffFree: 0, missing: 0, stale: 0, running: 0, unknown: 0 });
  assert.ok(jobs.free_tier.summary.due >= 4, "everyone without allowances written is due");
  assert.equal(jobs.free_tier.summary.wouldApply, jobs.free_tier.summary.selected - jobs.free_tier.summary.skipped);
  assert.deepEqual(jobs.made_with.summary, { ownersToCheck: 0, renewalsDue: 0, plan: 0, wouldCharge: 0, wouldChargeCredits: 0, wouldRevert: 0, appsDue: 0 });
  assert.deepEqual(jobs.creators.summary, { mode: "on", expiring: 0, makers: 0, looked: 0, wouldSetAllowances: 0 });
  const rewardsSummary = jobs.rewards.summary;
  assert.equal(rewardsSummary.launch, false);
  assert.deepEqual([rewardsSummary.wouldPay, rewardsSummary.wouldPayCredits, rewardsSummary.wouldPayUsd, rewardsSummary.waitingPays], [1, 50, 0.5, 0]);
  // Earned three days ago: paid now, its DM would be skipped (MONEY_STALE_NOTICE_MS).
  assert.deepEqual(rewardsSummary.notices, { immediate: 0, digestPeople: 0, staleSkipped: 1 });
  const referralsSummary = jobs.referrals.summary;
  assert.deepEqual([referralsSummary.wouldQualify, referralsSummary.dueClaims, referralsSummary.wouldPaySides, referralsSummary.wouldPayCredits, referralsSummary.wouldPayUsd, referralsSummary.capped, referralsSummary.notices],
    [1, 1, 2, 200, 2, 0, 0]);
  // The summary for the ops `money` tool, and the lease gone.
  const { rows: [state] } = await db.query("select key, value from ops_state order by key");
  assert.equal(state.key, MONEY_STATE_KEY_DRY);
  assert.equal(JSON.parse(state.value).jobs.rewards.summary.wouldPayCredits, 50);
  assert.equal((await db.query("select count(*)::int as n from ops_state")).rows[0].n, 1);
  assert.equal((await db.query("select count(*)::int as n from nodes")).rows[0].n, 0);
});

test("an on tick runs the rounds: the lot expires, the run settles, the reward and the referral are paid, the stale reward's DM is skipped", async () => {
  const at = dueAt();
  const { owner, maker, referrer, friend } = await backlog(at);
  const result = await runMoneyTick({ db, ownership: lease(), mode: "on", jobs: buildMoneyJobs(sources), now: at });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(Object.values(result.jobs).map(job => job.status), ["ran", "ran", "ran", "ran", "ran", "ran", "ran"]);
  const jobs = result.jobs as Record<string, { summary: any }>;
  assert.deepEqual(jobs.credits_expire.summary, { people: 1 });
  assert.deepEqual(jobs.v2_runs.summary, { settled: 1 });
  // The lot's 200 credits are gone, then the run's $0.50 is debited: an expiry entry and a debit.
  const { rows: entries } = await db.query("select kind from end_user_ledger where end_user = $1 order by id", [owner]);
  assert.deepEqual(entries.map(row => row.kind), ["grant", "expiry", "usage"]);
  assert.equal((await db.query("select count(*)::int as n from end_user_v2_runs")).rows[0].n, 0);
  assert.deepEqual(jobs.rewards.summary, { scans: 1, paid: 1, waiting: 0, staleNotices: 1 });
  const { rows: [reward] } = await db.query("select granted_at is not null as granted, notified_at is not null as notified from credit_rewards where user_id = $1", [maker]);
  assert.deepEqual(reward, { granted: true, notified: true });
  assert.equal(Number(await balance(maker)), microOfCredits(50));
  assert.deepEqual(jobs.referrals.summary, { qualified: 1, reservedSides: 0, claims: 1 });
  const { rows: [referral] } = await db.query("select state, friend_granted_at is not null as friend_paid, referrer_granted_at is not null as referrer_paid from referrals where friend = $1", [friend]);
  assert.deepEqual(referral, { state: "granted", friend_paid: true, referrer_paid: true });
  assert.equal(Number(await balance(friend)), microOfCredits(100));
  assert.equal(Number(await balance(referrer)), microOfCredits(100));
  // No DM for the stale reward; the referrer's reward notice goes out as the round sends it.
  assert.deepEqual(dms.map(({ user, kind }) => ({ user, kind })), [{ user: referrer, kind: "referral_reward" }]);
  const { rows: [state] } = await db.query("select key from ops_state");
  assert.equal(state.key, MONEY_STATE_KEY);
});

test("the caps bound an on tick: one reward paid a tick with rewardPays 1, the next tick pays the other", async () => {
  const at = dueAt();
  const maker = await person({ live: true });
  await db.query("insert into credit_rewards_cursor(singleton, event_id) values (true, 0)");
  for (const n of [1, 2]) await db.query("insert into credit_rewards(key,user_id,kind,subject,credits,earned_at) values($1,$2,'person',$3,50,$4)", [`person:${maker}:${n}`, maker, String(n), new Date(Date.now() - n * 60_000)]);
  const jobs = buildMoneyJobs(sources, { ...MONEY_CAPS, rewardPays: 1 }).filter(job => job.name === "rewards");
  const dry = await runMoneyTick({ db, ownership: lease(), mode: "dry", jobs, now: at });
  assert.deepEqual([(dry.jobs.rewards!.summary as any).wouldPay, (dry.jobs.rewards!.summary as any).waitingPays], [1, 1]);
  const first = await runMoneyTick({ db, ownership: lease(), mode: "on", jobs, now: at });
  assert.deepEqual(first.jobs.rewards!.summary, { scans: 1, paid: 1, waiting: 1, staleNotices: 0 });
  assert.equal((await db.query("select count(*)::int as n from credit_rewards where granted_at is not null")).rows[0].n, 1);
  const second = await runMoneyTick({ db, ownership: lease(), mode: "on", jobs, now: at });
  assert.deepEqual(second.jobs.rewards!.summary, { scans: 1, paid: 1, waiting: 0, staleNotices: 0 });
  assert.equal((await db.query("select count(*)::int as n from credit_rewards where granted_at is not null")).rows[0].n, 2);
});

test("each job runs under its actor through the tick's lease: one another registration holds is skipped, the rest run; the lease is freed after", async () => {
  const at = dueAt();
  const holder = new Ownership(db, { node: "node-elsewhere", ttlMs: 60_000 });
  assert.ok("claim" in await holder.acquire("credits:rewards"));
  const result = await runMoneyTick({ db, ownership: lease(), mode: "dry", jobs: buildMoneyJobs(sources), now: at });
  assert.equal(result.jobs.rewards!.status, "skipped");
  assert.equal(result.jobs.referrals!.status, "ran");
  assert.equal(result.jobs.credits_expire!.status, "ran");
  const { rows } = await db.query("select bot, node from bot_owners order by bot");
  assert.equal(rows.find(row => row.bot === "credits:rewards")?.node, "node-elsewhere");
  assert.match(rows.find(row => row.bot === "credits:lots")?.node, /^cf-worker-/);
  await holder.close();
  assert.equal((await db.query("select count(*)::int as n from nodes")).rows[0].n, 0);
});

test("a tick never throws: a job that fails or runs past the budget is reported, jobs off their minute are not due, off runs nothing", async () => {
  const at = dueAt();
  const jobs: MoneyJob[] = [
    { name: "broken", actor: "credits:broken", everyMin: 5, dry: async () => { throw new Error("no such table"); }, on: async () => ({}) },
    { name: "slow", actor: "credits:slow", everyMin: 5, dry: async () => { await new Promise(resolve => setTimeout(resolve, 400)); return {}; }, on: async () => ({}) },
    { name: "quarterly", actor: "credits:quarterly", everyMin: 15, dry: async () => ({ ran: true }), on: async () => ({}) },
  ];
  const result = await runMoneyTick({ db, ownership: lease(), mode: "dry", jobs, budgetMs: 300, now: at });
  assert.equal(result.jobs.broken!.status, "failed");
  assert.match(result.jobs.broken!.error!, /no such table/);
  assert.equal(result.jobs.slow!.status, "timed_out");
  assert.equal(result.jobs.quarterly!.status, "timed_out");
  assert.deepEqual(result.errors, ["broken: no such table"]);
  const offMinute = new Date(at.getTime() + 5 * 60_000);
  const notDue = await runMoneyTick({ db, ownership: lease(), mode: "dry", jobs: jobs.slice(2), now: offMinute });
  assert.equal(notDue.jobs.quarterly!.status, "not_due");
  const off = await runMoneyTick({ db, ownership: lease(), mode: "off", jobs, now: at });
  assert.deepEqual(off.jobs, {});
  assert.equal((await db.query("select count(*)::int as n from ops_state where key = $1", [MONEY_STATE_KEY])).rows[0].n, 0);
});

test("a timed-out rewards round finishes its grant and releases its lease before the request's pool ends", { timeout: 10_000 }, async () => {
  const maker = await person({ live: true });
  const key = `person:${maker}:late`;
  await db.query("insert into credit_rewards_cursor(singleton, event_id) values (true, 0)");
  await db.query("insert into credit_rewards(key,user_id,kind,subject,credits,earned_at) values($1,$2,'person','late',50,$3)", [key, maker, new Date(Date.now() - 3 * DAY)]);

  const scopedDb = pool();
  const scopedCredits = new EndUserCredits({ db: scopedDb, camelRun: { url: "https://camelrun.invalid", apiKey: "unused" }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1 });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const granting = new Promise<void>(resolve => { entered = resolve; });
  const grant = scopedCredits.grant.bind(scopedCredits);
  scopedCredits.grant = async (...args) => {
    entered();
    await gate;
    return grant(...args);
  };
  const scopedRewards = new Rewards({ db: scopedDb, credits: scopedCredits, team: [], ...DEFAULT_REWARDS, notices });
  const scope = new RequestScope("money-late");
  let ended = false;
  scope.defer(async () => { ended = true; await scopedDb.end(); });
  const ownership = new Ownership(scopedDb, { node: "cf-worker-money-late", ttlMs: 60_000 });
  try {
    const jobs = buildMoneyJobs({ ...sources, rewards: scopedRewards }).filter(job => job.name === "rewards");
    const result = await runMoneyTick({ db: scopedDb, ownership, mode: "on", jobs, now: dueAt(), budgetMs: 10, background: (work, label) => scope.fork(work, label) });
    assert.equal(result.jobs.rewards!.status, "timed_out");
    await granting;
    const draining = scope.close();
    await Promise.resolve();
    assert.equal(ended, false, "the request still owns the paused reward grant");
    assert.equal((await db.query("select count(*)::int as n from nodes where node = 'cf-worker-money-late'")).rows[0].n, 1, "the running round still holds its lease");
    release();
    await draining;
    assert.equal(ended, true);
    assert.deepEqual(result.errors, []);
    assert.equal(Number(await balance(maker)), microOfCredits(50));
    assert.equal((await db.query("select granted_at is not null as paid from credit_rewards where key = $1", [key])).rows[0].paid, true);
    assert.equal((await db.query("select count(*)::int as n from nodes where node = 'cf-worker-money-late'")).rows[0].n, 0);
  } finally {
    release();
    await scope.close();
  }
});

test("weekly reward DM includes timely-paid rewards earned > 2 days before the digest and never marks them notified early", async () => {
  const maker = await person({ live: true });
  await db.query("insert into credit_rewards_cursor(singleton, event_id) values (true, 0)");
  // The credit ledger checks grant expiry against wall time, so start the simulated week now.
  let now = new Date();
  const weeklyDms: Array<{ user: string; text: string; kind?: string }> = [];
  const clockRewards = new Rewards({
    db, credits, team: [], ...DEFAULT_REWARDS, now: () => now,
    notices: { publicUrl: "https://bots.example", dm: async (user, text, kind) => { weeklyDms.push({ user, text, kind }); } },
  });
  const staleBefore = () => new Date(now.getTime() - 48 * 3600_000);

  // Day 0: initial reward paid and first DM sent, starting the 7-day weekly digest clock.
  await db.query("insert into credit_rewards(key,user_id,kind,subject,credits,earned_at) values($1,$2,'person','d0',1,$3)", [`person:${maker}:d0`, maker, now]);
  assert.deepEqual(await clockRewards.round({ staleNoticesBefore: staleBefore() }), { scans: 1, paid: 1, waiting: 0, staleNotices: 0 });
  assert.equal(weeklyDms.length, 1);
  assert.equal(weeklyDms[0]!.kind, "reward_first");

  // Day 1: 5 credits earned and paid promptly; waits for the weekly digest.
  now = new Date(now.getTime() + 1 * DAY);
  await db.query("insert into credit_rewards(key,user_id,kind,subject,credits,earned_at) values($1,$2,'person','d1',5,$3)", [`person:${maker}:d1`, maker, now]);
  assert.deepEqual(await clockRewards.round({ staleNoticesBefore: staleBefore() }), { scans: 1, paid: 1, waiting: 0, staleNotices: 0 });
  assert.equal(weeklyDms.length, 1);

  // Day 4 (> 48h after Day 1): preview & round with staleNoticesBefore MUST NOT mark Day 1's waiting reward notified!
  now = new Date(now.getTime() + 3 * DAY);
  await db.query("insert into credit_rewards(key,user_id,kind,subject,credits,earned_at) values($1,$2,'server','d4',10,$3)", [`server:${maker}:d4`, maker, now]);
  const midPreview = await clockRewards.preview(readOnlyDb(db), { staleNoticesBefore: staleBefore() });
  assert.equal(midPreview.notices.staleSkipped, 0);
  assert.equal(midPreview.notices.digestPeople, 1);
  assert.deepEqual(await clockRewards.round({ staleNoticesBefore: staleBefore() }), { scans: 1, paid: 1, waiting: 0, staleNotices: 0 });
  assert.equal(weeklyDms.length, 1);
  const { rows: stillWaiting } = await db.query("select key, notified_at from credit_rewards where user_id = $1 and key <> $2 order by key", [maker, `person:${maker}:d0`]);
  assert.deepEqual(stillWaiting.map(r => [r.key, r.notified_at]), [[`person:${maker}:d1`, null], [`server:${maker}:d4`, null]]);

  // Day 6: 2 more credits earned and paid promptly.
  now = new Date(now.getTime() + 2 * DAY);
  await db.query("insert into credit_rewards(key,user_id,kind,subject,credits,earned_at) values($1,$2,'person','d6',2,$3)", [`person:${maker}:d6`, maker, now]);
  assert.deepEqual(await clockRewards.round({ staleNoticesBefore: staleBefore() }), { scans: 1, paid: 1, waiting: 0, staleNotices: 0 });
  assert.equal(weeklyDms.length, 1);

  // Day 7: weekly digest is due; DM includes ALL 17 credits from Days 1, 4, and 6 (not just the last 2 days).
  now = new Date(now.getTime() + 1 * DAY);
  assert.deepEqual(await clockRewards.round({ staleNoticesBefore: staleBefore() }), { scans: 1, paid: 0, waiting: 0, staleNotices: 0 });
  assert.equal(weeklyDms.length, 2);
  assert.equal(weeklyDms[1]!.kind, "reward_weekly");
  assert.match(weeklyDms[1]!.text, /17 more free credits/);
  const { rows: allNotified } = await db.query("select key, notified_at is not null as notified from credit_rewards where user_id = $1", [maker]);
  assert.ok(allNotified.every(r => r.notified));
});

test("Rewards.sendNotices respects the notices cap on both immediate and weekly digest queries without starving due users", async () => {
  await db.query("insert into credit_rewards_cursor(singleton, event_id) values (true, 0)");
  const now = new Date("2026-11-29T12:00:00Z");
  const sent: Array<{ user: string; kind?: string }> = [];
  const boundedRewards = new Rewards({
    db, credits, team: [], ...DEFAULT_REWARDS, now: () => now,
    notices: { publicUrl: "https://bots.example", dm: async (user, _text, kind) => { sent.push({ user, kind }); } },
  });

  // 3 users with immediate (maker) rewards already granted and unnotified.
  const immUsers = [await person(), await person(), await person()];
  for (const [i, u] of immUsers.entries()) {
    await db.query(
      "insert into credit_rewards(key,user_id,kind,subject,credits,earned_at,granted_at) values($1,$2,'maker',$3,50,$4,$4)",
      [`maker:s${i}`, u, `s${i}`, new Date(now.getTime() - (3 - i) * 60_000)],
    );
  }

  // 2 users who are NOT due for a weekly digest yet (notified 1 day ago) + 3 users who ARE due (never notified).
  const notDue = [await person(), await person()];
  for (const [i, u] of notDue.entries()) {
    await db.query("update users set rewards_notified_at = $2 where id = $1", [u, new Date(now.getTime() - 1 * DAY)]);
    await db.query(
      "insert into credit_rewards(key,user_id,kind,subject,credits,earned_at,granted_at) values($1,$2,'person',$3,10,$4,$4)",
      [`person:${u}:nd${i}`, u, `nd${i}`, now],
    );
  }
  const dueUsers = [await person(), await person(), await person()];
  for (const [i, u] of dueUsers.entries()) {
    await db.query(
      "insert into credit_rewards(key,user_id,kind,subject,credits,earned_at,granted_at) values($1,$2,'person',$3,10,$4,$4)",
      [`person:${u}:d${i}`, u, `d${i}`, now],
    );
  }

  // Round 1 with notices: 2 sends at most 2 immediate + 2 due digest DMs (not starved by notDue users).
  await boundedRewards.round({ notices: 2 });
  assert.equal(sent.filter(d => d.kind === "reward_maker").length, 2);
  assert.equal(sent.filter(d => d.kind === "reward_first").length, 2);
  assert.ok(sent.every(d => !notDue.includes(d.user)));

  // Round 2 with notices: 2 finishes the remaining 1 immediate + 1 due digest DM.
  await boundedRewards.round({ notices: 2 });
  assert.equal(sent.filter(d => d.kind === "reward_maker").length, 3);
  assert.equal(sent.filter(d => d.kind === "reward_first").length, 3);
  assert.equal(MONEY_CAPS.rewardNotices, 40);
});
