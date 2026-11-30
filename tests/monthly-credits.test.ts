import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Builder } from "../src/api/builder.ts";
import { CreditLedger } from "../src/app/credit-ledger.ts";
import { EndUserCredits, microUsd, welcomeGrantKey, type CreditsOptions } from "../src/app/credits.ts";
import { activeOwnerTier } from "../src/app/creator-sql.ts";
import { microOfCredits, parseCreditSkus } from "../src/app/credit-skus.ts";
import { FreeTierAllowances } from "../src/app/free-tier.ts";
import { FOUNDER_IDS } from "../src/app/founders.ts";
import { MONTHLY_FREE_ALLOWANCE_MICROS, FOUNDERS_AI_MICROS } from "../src/app/local-end-user-credits.ts";
import { readOnlyDb } from "../src/app/money-tick.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { creditsLowNotice, freeAiNotice, OwnerNotices } from "../src/ops/owner-notices.ts";
import { FREE_TIER } from "../src/shared/free-tier.ts";
import { Ownership } from "../src/storage/index.ts";
import { testDatabase } from "./storage-helpers.ts";

const DAY = 86_400_000;
const now = Date.parse("2026-11-10T12:00:00Z");
const december = Date.parse("2026-12-01T00:00:00Z");
const FREE = 571_429;
const welcome = microOfCredits(125);
const { pool } = await testDatabase({ now: new Date(now) });
const db = pool();

beforeEach(async () => {
  await db.query(`truncate users, discord_bots, end_users, end_user_settings, end_user_days, end_user_ledger,
    end_user_lots, credit_purchases, credit_subscriptions, credit_resumed, permission_notices cascade`);
});

function service(options: Partial<CreditsOptions> = {}) {
  return new EndUserCredits({ db, camelRun: { url: "https://unused.invalid", apiKey: "unused" },
    builderDailyUsd: FREE_TIER.builderDailyUsd, botDailyUsd: FREE_TIER.botDailyUsd, triageDailyUsd: 10,
    paid: true, monthlyFreeTier: "on", monthlyFreeTierCutoff: null, ...options });
}

async function person(id: string, created = now) {
  await db.query("insert into users(id, name, created_at) values ($1, $1, $2)", [id, new Date(created)]);
  return id;
}

async function subscribe(owner: string, product: "plan" | "pro", until = december) {
  const key = `${owner}-${product}`;
  await db.query(`insert into credit_purchases(entitlement, owner, sku, product, type, subscription)
    values ($1, $2, 'sku', $3, 8, $1)`, [key, owner, product]);
  await db.query(`insert into credit_subscriptions(subscription, owner, status, period_end)
    values ($1, $2, 2, $3)`, [key, owner, new Date(until)]);
}

async function creator(id: string) {
  await db.query(`insert into creators(user_id, status, code, social_url, video_url, disclosure_agreed_at, active_until)
    values ($1, 'approved', upper($1), 'social', 'video', now(), $2)`, [id, new Date(december)]);
}

const bucket = async (c: EndUserCredits, owner: string, name = "builder", at = now) =>
  (await c.local.get(owner, [name], at)).today.buckets.find(row => row.bucket === name)!;

test("off preserves the first two UTC builder days, standard daily pools and no welcome grant", async () => {
  const c = service({ monthlyFreeTier: "off" });
  const owner = await person("daily");
  await c.configure();
  for (const [at, expected] of [[now, FREE], [now + DAY, FREE], [now + 2 * DAY, 342_857]]) {
    await c.applyAllowances(owner, new Date(at));
    assert.equal((await bucket(c, owner, "builder", at)).allowance, expected);
    assert.equal((await bucket(c, owner, "bot:a", at)).allowance, 257_143);
  }
  await c.debit(owner, "bot:a", 0.3, "daily-spend", {}, now);
  assert.equal((await c.remaining(owner, "bot:b", now)).allowed, false);
  assert.equal((await c.remaining(owner, "bot:b", now + DAY)).rawUsd, 0.257143);
  assert.deepEqual(await c.ensureWelcomeGrant(owner, now), { granted: false, reason: "not_covered" });
  assert.equal((await c.get(owner, [], now)).balance, 0);
});

test("team rollout covers explicit team and the literal pw_ prefix", async () => {
  const c = service({ monthlyFreeTier: "team", team: ["operator"] });
  await c.configure();
  for (const [id, monthly, amount] of [["operator", true, FREE], [FOUNDER_IDS[0], false, FOUNDERS_AI_MICROS], ["pw_test", true, FREE],
    ["pwXtest", false, 342_857], ["ordinary", false, 342_857]] as const) {
    await person(id, now - 30 * DAY);
    assert.equal(c.isMonthlyCovered(id), monthly);
    await c.applyAllowances(id, new Date(now));
    assert.equal((await bucket(c, id)).allowance, amount);
    assert.equal((await bucket(c, id)).pool?.key ?? null, monthly ? "monthly" : null);
  }
});

for (const mode of ["off", "on"] as const) test(`founders spend past $1,000 from the allowance with monthly mode ${mode}`, async () => {
  const c = service({ monthlyFreeTier: mode, team: ["operator"] });
  const owner = await person(FOUNDER_IDS[0], now - 30 * DAY);
  await subscribe(owner, "plan");
  await c.configure();
  const round = new FreeTierAllowances(c, undefined, () => new Date(now));
  assert.equal((await round.preview(db)).due, 0);
  await c.grant(owner, { key: "paid-pack", amount: microUsd(5) });
  for (const name of ["builder", "bot:a", "decide:a"]) {
    for (const i of [1, 2]) {
      assert.deepEqual(await c.remaining(owner, name, now), { enabled: true, allowed: true, rawUsd: 1_000 });
      await c.debit(owner, name, 650, `${name}-${i}`, {}, now);
    }
    assert.equal(await c.refusal(owner, name, now), undefined);
    assert.equal((await c.remaining(owner, name, now)).rawUsd, 1_000);
    const used = await bucket(c, owner, name);
    assert.equal(used.allowance, FOUNDERS_AI_MICROS);
    assert.equal(used.allowanceSpent, microUsd(1_300));
  }
  const { entries } = await c.local.ledger(owner, { kinds: ["usage"] });
  assert.equal(entries.length, 6);
  for (const entry of entries) {
    assert.deepEqual([entry.raw, entry.allowance, entry.amount, entry.writtenOff], [microUsd(650), microUsd(650), 0, 0]);
  }
  assert.equal((await c.get(owner, [], now)).balance, microUsd(5));
});

test("signup and concurrent first AI checks across workers post exactly one 14-day welcome lot per owner", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const c = service(), other = service();
  await c.configure();
  for (const id of ["signup", "first-use"]) {
    await person(id);
    if (id === "signup") c.accountCreated(id);
    await Promise.all([c.remaining(id, "bot:a", now), other.remaining(id, "builder", now), c.remaining(id, "builder", now)]);
    await c.settled();
    assert.deepEqual(await service().ensureWelcomeGrant(id, now + DAY), { granted: false, replayed: true });
    const snapshot = await c.local.get(id, [], now);
    assert.deepEqual(snapshot.lots, [{ key: welcomeGrantKey(id), remaining: welcome, amount: welcome, createdAt: now, expiresAt: now + 14 * DAY }]);
    assert.equal(snapshot.balance, welcome);
    const { entries } = await c.local.ledger(id);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].reference, "Welcome credits");
    assert.equal(entries[0].description, "125 free welcome credits");
    assert.deepEqual(entries[0].metadata, { kind: "welcome", credits: 125, days: 14 });
  }
});

test("welcome eligibility uses the inclusive cutoff or the last 14 days and retries missing accounts", async () => {
  const c = service();
  assert.deepEqual(await c.ensureWelcomeGrant("late", now), { granted: false, reason: "no_user" });
  await person("late", now - 14 * DAY);
  assert.equal((await c.ensureWelcomeGrant("late", now)).granted, true);
  const legacy = await person("legacy", now - 14 * DAY - 1);
  assert.deepEqual(await c.ensureWelcomeGrant(legacy, now), { granted: false, reason: "legacy" });
  const cutoff = now - 40 * DAY;
  const staged = service({ monthlyFreeTierCutoff: new Date(cutoff).toISOString() });
  assert.equal((await staged.ensureWelcomeGrant(await person("boundary", cutoff), now)).granted, true);
  assert.equal((await staged.ensureWelcomeGrant(await person("before", cutoff - 1), now)).reason, "legacy");
  assert.equal((await staged.ensureWelcomeGrant("bot:subject", now)).reason, "bot_subject");
  const disabled = await person("disabled");
  await c.remaining(disabled, "builder", now);
  assert.equal((await c.get(disabled, [], now)).balance, 0);
});

test("one monthly pool covers builder and every bot across days, then resets at midnight UTC without rollover", async () => {
  const c = service(), owner = await person("meter", now - 30 * DAY);
  assert.equal(MONTHLY_FREE_ALLOWANCE_MICROS, FREE);
  await c.configure();
  await c.debit(owner, "builder", 0.2, "first", {}, now);
  await c.debit(owner, "bot:a", 0.1, "second", {}, now + DAY);
  assert.equal((await c.remaining(owner, "bot:b", december - 1)).rawUsd, 0.271429);
  const byBucket = (await c.today(owner, ["builder", "bot:a", "bot:b"], undefined, now + DAY)).today.buckets;
  for (const [name, spent] of [["builder", 200_000], ["bot:a", 100_000], ["bot:b", 0]] as const) {
    const row = byBucket.find(b => b.bucket === name)!;
    assert.deepEqual([row.allowance, row.allowanceSpent, row.allowanceLeft], [FREE, spent, 271_429]);
  }
  const view = await c.local.get(owner, [], now + DAY);
  for (const key of ["monthly", "bot:*"]) {
    assert.deepEqual(view.today.pools.find(p => p.key === key), { key, allowance: FREE, allowanceSpent: 300_000, allowanceLeft: 271_429, held: 0 });
  }
  await Promise.all(["bot:b", "builder"].map(name => c.debit(owner, name, 0.2, `last:${name}`, {}, december - 1)));
  assert.equal((await bucket(c, owner, "bot:b", december - 1)).pool?.allowanceSpent, FREE);
  assert.match((await c.refusal(owner, "builder", december - 1))!.message, /^This end user is out of credit: .*for this month.*their balance is \$0\.00/);
  assert.equal((await c.remaining(owner, "bot:b", december)).rawUsd, FREE / 1e6);
  assert.equal((await c.get(owner, ["builder"], december)).today.buckets.find(b => b.bucket === "builder")!.allowanceSpent, 0);
  assert.equal((await c.remaining(owner, "builder", Date.parse("2027-01-01T00:00:00Z"))).rawUsd, FREE / 1e6);
});

test("spend consumes monthly free AI, then welcome credits, then the pack; unused welcome credit expires", async () => {
  const c = service();
  await c.configure();
  for (const id of ["spends", "expires"]) {
    await person(id);
    await c.grant(id, { amount: microOfCredits(500), key: `pack:${id}` }, now);
    await c.remaining(id, "builder", now);
    await c.debit(id, "builder", FREE / 1e6, `free:${id}`, {}, now);
    assert.equal((await c.get(id, [], now)).balance, welcome + microOfCredits(500));
    await c.debit(id, "bot:a", 0.4, `paid:${id}`, {}, now + DAY); // 70 charged credits
    const { lots } = await c.local.get(id, [], now + DAY);
    assert.deepEqual(lots.map(l => [l.key, l.remaining]), [[welcomeGrantKey(id), microOfCredits(55)], [null, microOfCredits(500)]]);
  }
  await c.debit("spends", "builder", 0.4, "use-pack", {}, now + DAY);
  assert.equal((await c.get("spends", [], now + DAY)).balance, microOfCredits(485));
  assert.equal(await c.expireDue(100, now + 14 * DAY - 1), 0);
  assert.equal(await c.expireDue(100, now + 14 * DAY), 1);
  assert.equal((await c.get("expires", [], now + 14 * DAY)).balance, microOfCredits(500));
  assert.equal((await c.local.ledger("expires", { kinds: ["expiry"] })).entries[0].amount, -microOfCredits(55));
});

test("creator gets 500 credits per month or a higher operator override", async () => {
  const c = service(), owner = await person("maker");
  await creator(owner);
  await c.configure();
  await c.applyAllowances(owner, new Date(now));
  const base = microUsd(500 / 175);
  assert.equal((await bucket(c, owner)).allowance, base);
  for (const [usd, expected] of [[5, 5_000_000], [0.1, base]]) {
    await db.query("update users set ai_daily_usd=$2 where id=$1", [owner, usd]);
    await c.applyAllowances(owner, new Date(now));
    assert.equal((await bucket(c, owner, "bot:a")).allowance, expected);
  }
});

test("Plus and Pro immediately replace free AI, spend subscription lots before packs, and restore Free after expiry", async () => {
  const c = service();
  await c.configure();
  for (const [product, tier, credits] of [["plan", "plus", 1000], ["pro", "pro", 2200]] as const) {
    const owner = await person(tier);
    await c.applyAllowances(owner, new Date(now));
    await subscribe(owner, product);
    assert.equal(await activeOwnerTier(db, owner, new Date(now)), tier);
    assert.equal((await bucket(c, owner)).allowance, 0, "live status wins before any reconciliation");
    assert.deepEqual(await c.ensureWelcomeGrant(owner, now), { granted: false, reason: "paid" });
    await c.grant(owner, { key: `pack:${tier}`, amount: microOfCredits(500) }, now);
    await c.grant(owner, { key: `discord-plan:${tier}`, amount: microOfCredits(credits), expiresAt: december }, now);
    const applied = (await db.query("select builder, bot from credit_allowances where user_id=$1", [owner])).rows[0];
    assert.deepEqual([Number(applied.builder), Number(applied.bot)], [0, 0]);
    await c.debit(owner, "bot:a", 1, `paid:${tier}`, {}, now);
    const snapshot = await c.local.get(owner, ["bot:a"], now);
    assert.equal(snapshot.today.pools[0].allowanceSpent, 0);
    assert.deepEqual(snapshot.lots.map(l => l.remaining), [microOfCredits(credits - 175), microOfCredits(500)]);
    assert.equal(await activeOwnerTier(db, owner, new Date(december)), "free");
  }
  const round = new FreeTierAllowances(c, undefined, () => new Date(december));
  await round.round();
  assert.equal(round.lastRound?.applied, 2);
  for (const owner of ["plus", "pro"]) {
    assert.equal((await bucket(c, owner, "bot:b", december)).allowance, FREE);
    assert.equal((await c.get(owner, [], december)).balance, microOfCredits(500));
  }
});

test("startup applies paid allowances and the newest owner subscription is used for an unlinked entitlement", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const c = service(), id = await person("dual");
  await subscribe(id, "plan");
  await subscribe(id, "pro");
  assert.equal(await activeOwnerTier(db, id, new Date(now)), "pro");
  await c.configure();
  const { rows: [applied] } = await db.query("select pool_version, builder, bot from credit_allowances where user_id=$1", [id]);
  assert.deepEqual([applied.pool_version, Number(applied.builder), Number(applied.bot)], [2, 0, 0]);
  await db.query("update credit_purchases set deleted=true where product='pro'");
  assert.equal(await activeOwnerTier(db, id, new Date(now)), "plus");
  await db.query("update credit_purchases set subscription=null where product='plan'");
  await db.query("update credit_subscriptions set updated_at=$1, period_end=$1 where subscription=$2", [new Date(december), `${id}-plan`]);
  assert.equal(await activeOwnerTier(db, id, new Date(december)), "free");
  await db.query("update credit_subscriptions set status=0 where owner=$1", [id]);
  assert.equal(await activeOwnerTier(db, id, new Date(december)), "plus");
  await db.query("update credit_purchases set ends_at=$1 where owner=$2", [new Date(december), id]);
  assert.equal(await activeOwnerTier(db, id, new Date(december)), "free");
});

test("an injected paid plan immediately removes free room and a subscription grant refreshes the applied allowance", async () => {
  let tier: "free" | "plus" = "free";
  const c = service({ resolvePlanTier: async () => tier });
  const owner = await person("subscriber");
  await c.configure();
  await c.applyAllowances(owner, new Date(now));
  tier = "plus";
  assert.equal((await c.remaining(owner, "bot:a", now)).allowed, false);
  assert.equal((await c.get(owner, [], now)).balance, 0);
  await c.grant(owner, { amount: microOfCredits(1000), key: "stripe-plan:period", expiresAt: december }, now);
  assert.equal((await bucket(c, owner)).allowance, 0);
  assert.deepEqual((await c.local.get(owner, [], now)).overrides.sharedAllowances, { monthly: 0 });
});

test("internal and unknown buckets cannot spend a pack; paid limits and write-offs stay daily", async () => {
  const c = service(), id = await person("limits", now - 30 * DAY);
  await c.configure();
  await c.grant(id, { key: "pack", amount: microOfCredits(500) }, now);
  await c.debit(id, "decide:a", 1, "decide", {}, now);
  for (const [name, amount] of [["decide:a", 250_000], ["triage", 10_000_000], ["heal", 20_000_000], ["other", 0], ["*", 0]] as const) {
    const row = await bucket(c, id, name, now + DAY);
    assert.deepEqual([row.pool, row.allowanceLeft, row.paidLimit, row.writtenOff], [null, amount, 0, 0]);
  }
  assert.equal((await c.remaining(id, "other", now)).allowed, false);
  assert.equal((await c.remaining(id, "decide:a", now)).allowed, false);
  assert.equal((await bucket(c, id)).allowanceLeft, FREE);
  assert.equal((await c.get(id, [], now)).balance, microOfCredits(500));
  await c.local.update(id, { dailyLimit: 30_000, bucketLimits: { builder: 20_000 } });
  await c.debit(id, "builder", 1, "limit-builder", {}, now);
  await c.debit(id, "bot:a", 1, "limit-bot", {}, now);
  assert.equal((await c.refusal(id, "builder", now))?.reason, "bucket_limit");
  assert.equal((await c.refusal(id, "bot:b", now))?.reason, "daily_limit");
  const next = await bucket(c, id, "builder", now + DAY);
  assert.deepEqual([next.allowanceLeft, next.paidSpent, next.writtenOff], [0, 0, 0]);
  assert.equal((await c.remaining(id, "builder", now + DAY)).rawUsd, 0.011428);
});

test("dry money previews and rounds migrate pool versions once and detect upgrades and expiries", async () => {
  const c = service({ monthlyFreeTier: "team", creatorCovered: () => false });
  const owner = await person("pw_paid");
  await person("pw_free");
  await creator(await person("ordinary"));
  await creator(await person("pw_creator"));
  let at = now;
  const round = new FreeTierAllowances(c, undefined, () => new Date(at));
  const preview = () => round.preview(readOnlyDb(db));
  assert.deepEqual(await preview(), { due: 4, selected: 4, wouldApply: 4, skipped: 0 });
  assert.equal((await db.query("select * from credit_allowances")).rowCount, 0);
  await round.round();
  assert.equal((await preview()).due, 0);
  const versions = (await db.query("select user_id, pool_version from credit_allowances order by user_id")).rows;
  assert.deepEqual(versions.map(r => r.pool_version), [1, 2, 2, 2]);
  await subscribe(owner, "pro");
  assert.equal((await preview()).wouldApply, 1);
  await round.round();
  assert.equal((await preview()).due, 0);
  at = december;
  assert.equal((await preview()).wouldApply, 1); // the paid account; the two creators are outside the creator rollout
  await round.round();
  assert.equal((await bucket(c, owner, "builder", at)).allowance, FREE);
  const all = service({ creatorCovered: () => false });
  const migrate = new FreeTierAllowances(all, undefined, () => new Date(at));
  await migrate.round();
  assert.equal((await db.query("select pool_version from credit_allowances where user_id='ordinary'")).rows[0].pool_version, 2);
});

test("monthly notices name the UTC reset, use one incident per month, and exclude active subscribers", async t => {
  const publicUrl = "https://bots.example";
  assert.match(freeAiNotice(0, "store", publicUrl, false, now, { monthly: true }).dm, /monthly allowance resets on December 1/);
  assert.match(freeAiNotice(5, "store", publicUrl, false, now, { monthly: true }).dm, /Your bots and camel-builder are using your credits now/);
  const reset = new Date(december).toISOString(), runsOut = new Date(december - 3_600_000).toISOString();
  assert.match(creditsLowNotice(5, runsOut, reset, december - DAY, { monthly: true }), /at this pace they run out in about 23 hours\. Free AI resets on December 1\./);
  assert.match(creditsLowNotice(5, runsOut, reset, december - DAY / 2, { monthly: true }), /at this pace they run out in about 11 hours\. Free AI resets in 12 hours\./);

  const team = ["notice-operator", FOUNDER_IDS[0]];
  const c = service({ monthlyFreeTier: "team", team });
  await c.configure();
  const owner = "notice-operator", paid = "pw_subscriber", external = "pw_external", daily = "ordinary";
  for (const id of [owner, paid, external, daily, FOUNDER_IDS[0], FOUNDER_IDS[1]]) {
    await person(id, now - 30 * DAY);
    await db.query("insert into discord_bots(bot,name) values($1,$1)", [`bot-${id}`]);
    await db.query("insert into app_bots(bot,owner) values($1,$2)", [`bot-${id}`, id]);
    await c.debit(id, "builder", 0.3, `builder:${id}`, {}, now - DAY);
    await c.debit(id, "bot:a", FREE / 1e6 - 0.3, `bot:${id}`, {}, now);
    await db.query("insert into bot_ai_spend(bot, day, usd) values ($1,$2,1)", [`bot-${id}`, "2026-11-10"]);
  }
  await subscribe(paid, "pro", december + DAY);
  const rest = new DiscordRest({ token: "unused" });
  const messages: string[] = [];
  t.mock.method(rest, "post", async (path: string, options: { body: { content?: string } }) => {
    if (options.body.content) messages.push(options.body.content);
    return { id: path.endsWith("channels") ? "channel" : "message" };
  });
  const notices = new OwnerNotices({
    db, publicUrl, ownership: new Ownership(db, { node: "notices" }), rest, send: true, monthlyFreeTier: "team", team,
    resolvePlanTier: async id => id === external ? "plus" : "free",
    paidCredits: { skus: parseCreditSkus("pack500:100000000000000501,pack1000:100000000000000502,pack2500:100000000000000503,plan:100000000000000504")!,
      applicationId: "app", wallet: async () => ({ credits: 0, plan: null }), spend: async () => false },
  });
  await Promise.all([notices.deliverFreeAi(), notices.deliverFreeAi()]);
  assert.equal(messages.length, 2);
  assert.ok(messages.some(m => m.includes("monthly allowance resets on December 1")));
  assert.ok(messages.some(m => m.includes("Your bots used today's free AI.")));
  const incidents = () => db.query("select user_id, incident from permission_notices where kind='free_ai_used' order by user_id, incident");
  assert.deepEqual((await incidents()).rows, [
    { user_id: owner, incident: "2026-11" }, { user_id: daily, incident: "2026-11-10" },
  ]);
  await db.query("update permission_notices set at=at-interval '2 days'");
  assert.equal(await notices.deliverFreeAi(), 0, "the month incident still holds after the quiet period");
  await db.query("create or replace function now() returns timestamptz language sql stable as $$select '2026-12-01T00:00:00Z'::timestamptz$$");
  t.after(() => db.query("create or replace function now() returns timestamptz language sql stable as $$select '2026-11-10T12:00:00Z'::timestamptz$$").then(() => {}));
  assert.equal(await notices.deliverFreeAi(), 0, "November spend does not trigger December's notice");
  await c.debit(owner, "builder", FREE / 1e6, "december", {}, december);
  assert.equal(await notices.deliverFreeAi(), 1);
  assert.match(messages.at(-1)!, /monthly allowance resets on January 1/);
  assert.ok((await incidents()).rows.some(row => row.user_id === owner && row.incident === "2026-12"));
});

test("a new account that already used its allowance gets its welcome credits before camel-builder's admission and on the first credits read", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const c = service();
  await c.configure();
  const builder = new Builder({ db, bots: {} as never, auth: {} as never, credits: c, publicUrl: "https://bots.example", camelRun: { url: "https://v1.example", apiKey: "test" }, limits: { messages: 100 } });
  const ledger = new CreditLedger({ db, credits: c });
  const spendAllowance = async (id: string) => {
    await c.applyAllowances(id, new Date(now));
    await c.debit(id, "builder", (await bucket(c, id)).allowance / 1e6, `used-up:${id}`, {}, now);
    assert.equal((await c.local.get(id, [], now)).balance, 0);
  };
  const first = await person("admit-first");
  await db.query("insert into builder_agents (owner, agent, setup, runtime) values ($1, 'agent-1', '', 'v2')", [first]);
  await spendAllowance(first);
  assert.equal(await builder.admit(first, "agent-1", "web", false), null);
  assert.equal((await c.local.get(first, [], now)).balance, welcome);
  const looked = await person("web-first");
  await spendAllowance(looked);
  assert.equal((await ledger.today(looked, now)).balance, 125);
  assert.equal((await c.local.ledger(looked)).entries.filter(entry => entry.reference === "Welcome credits").length, 1);
});
