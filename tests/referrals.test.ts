import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Referrals, type ReferralClaim, type ReferralsOptions, type ReferralReward } from "../src/app/referrals.ts";
import { opsHandler } from "../src/ops/api.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { microOfCredits } from "../src/app/credit-skus.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
beforeEach(async () => { await db.query("truncate referrals, referral_codes, app_bots, bot_versions, users cascade"); });
const camelRun = await fakeCamelRun();
after(() => camelRun.close());
const credits = new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1 });
const DAY = 86_400_000;
const START = new Date("2026-10-10T12:00:00Z");
let sequence = 0;
const balance = (user: string) => camelRun.endUser(user).balance / microOfCredits(1);
const grants = (user: string) => camelRun.endUser(user).ledger.filter(entry => entry.kind === "grant");
const row = async (friend: string) => (await db.query("select * from referrals where friend = $1", [friend])).rows[0];
async function person(age = 100, options: { live?: boolean; ref?: string; created?: Date; sessions?: number; id?: string } = {}) {
  const id = options.id ?? String((BigInt(START.getTime() - age * DAY) - 1420070400000n) << 22n | BigInt(++sequence));
  await db.query("insert into users(id,name,created_at,signup_ref) values ($1,$1,$2,$3)", [id, options.created ?? START, options.ref ?? null]);
  if (options.live) await live(id);
  for (let i = 0; i < (options.sessions ?? 0); i++) await db.query("insert into sessions(id,user_id,discord_tokens,expires_at) values($1,$2,'test',$3)", [randomUUID(), id, new Date(START.getTime() + DAY)]);
  return id;
}
async function live(owner: string) {
  const bot = randomUUID();
  await db.query("insert into app_bots(bot,owner) values($1,$2)", [bot, owner]);
  await db.query("insert into bot_versions(bot,version,script,manifest) values($1,1,'', '{}')", [bot]);
  return bot;
}
async function fixture(overrides: Partial<ReferralsOptions> = {}) {
  let now = START;
  const events: ReferralReward[] = [];
  const service = new Referrals({ db, credits, mode: "on", team: [], monthlyUsd: 100000, now: () => now, onReward: event => events.push(event), ...overrides });
  const referrer = await person(100, { live: true });
  const code = (await service.codeFor(referrer))!;
  const claim = async (friend: string, changes: Partial<ReferralClaim> = {}) => service.claim({ friend, code, isNew: true, visitor: null, email: `${friend}@example.org`, verifiedEmail: true, ...changes });
  return { service, referrer, code, claim, events, time: (value: Date) => { now = value; } };
}
async function reach(friend: string, people: string[], at = new Date(START.getTime() + 1000)) {
  const bot = await live(friend);
  const day = at.toISOString().slice(0, 10);
  await db.query("insert into ops_event_days(day,through) values($1,$2) on conflict do nothing", [day, at]);
  for (const user of people) await db.query("insert into ops_event_people(day,bot,user_id,last_at) values($1,$2,$3,$4)", [day, bot, user, at]);
}
async function qualify(friend: string) { await db.query("update referrals set state='qualified',qualified_at=$2,qualified_by='reach' where friend=$1", [friend, START]); }
async function purchase(friend: string, extra = "", at = new Date(START.getTime() + 1000)) {
  await db.query(`insert into credit_purchases(entitlement,owner,sku,product,type,starts_at,received_at${extra ? ',' + extra.split('=')[0] : ''})
    values($1,$2,'test','pack500',1,$3,$3${extra ? ',' + extra.split('=')[1] : ''})`, [randomUUID(), friend, at]);
}

test("codes are idempotent, case insensitive and require a live referrer at claim time", async () => {
  const f = await fixture();
  assert.equal(await f.service.codeFor(f.referrer), f.code);
  assert.equal(f.code.length, 8);
  assert.deepEqual(await f.service.lookup(f.code.toLowerCase()), { referrer: { id: f.referrer, name: f.referrer } });
  const nobody = await person();
  assert.equal(await f.service.codeFor(nobody), null);
  await db.query("delete from bot_versions where bot in (select bot from app_bots where owner=$1)", [f.referrer]);
  assert.equal(await f.service.lookup(f.code), null);
  await f.claim(nobody);
  assert.equal(await row(nobody), undefined);
});

test("self, unknown, disabled, normalised email and shared visitor claims are refused", async () => {
  const f = await fixture();
  await f.claim(f.referrer);
  assert.equal(await row(f.referrer), undefined);
  const friend = await person();
  await f.claim(friend, { code: "unknown" });
  await db.query("update referral_codes set disabled_at=now() where user_id=$1", [f.referrer]);
  await f.claim(friend);
  await db.query("update referral_codes set disabled_at=null where user_id=$1", [f.referrer]);
  await db.query("update users set email=' First.Last+owner@googlemail.com ' where id=$1", [f.referrer]);
  await f.claim(friend, { email: "firstlast+friend@gmail.com" });
  assert.equal(await row(friend), undefined);
  await db.query("update users set contact_email='someone+owner@example.org', contact_email_verified_at=now() where id=$1", [f.referrer]);
  await f.claim(friend, { email: "Someone+friend@example.org" });
  assert.equal(await row(friend), undefined);
  for (const source of ["visitor_id", "active_visitor_id", "event"]) {
    const visitor = randomUUID();
    await db.query("insert into bot_journey_visitors(visitor_id,analytics_consent,ads_consent) values($1,'unknown','unknown')", [visitor]);
    if (source === "event") await db.query("insert into bot_journey_events(event_id,user_id,visitor_id,name,payload) values($1,$2,$3,'bot_created','{}')", [randomUUID(), f.referrer, visitor]);
    else await db.query(`insert into bot_journey_accounts(user_id,account_ref,${source},signup_at,analytics_consent,ads_consent)
      values($1,$2,$3,$4,'unknown','unknown') on conflict(user_id) do update set ${source}=$3`, [f.referrer, randomUUID(), visitor, START]);
    await f.claim(friend, { visitor });
    assert.equal(await row(friend), undefined);
  }
  const reasons = (await db.query("select detail->>'reason' as reason from ops_events where kind='referral_refused'")).rows.map(r => r.reason);
  for (const reason of ["self", "unknown_code", "same_email", "same_visitor"]) assert.ok(reasons.includes(reason));
  const attributed = await db.query("select detail from ops_events where kind='referral_refused' and detail->>'reason' in ('same_email','same_visitor')");
  assert.ok(attributed.rows.length >= 2);
  assert.ok(attributed.rows.every(r => r.detail.referrer === f.referrer), "refusals keep attribution without a successful claim");
});

test("only new accounts or Discord-made accounts under 24 hours with no prior session may claim", async () => {
  const f = await fixture();
  for (const ref of [null, "discord-dm", "camel-create"]) {
    for (const hours of [1, 25]) for (const sessions of [1, 2]) {
      const friend = await person(100, { ref: ref ?? undefined, created: new Date(START.getTime() - hours * 3600000), sessions });
      await f.claim(friend, { isNew: false });
      assert.equal(!!await row(friend), ref !== null && hours < 24 && sessions === 1);
    }
  }
});

test("young accounts and unverified emails wait; ordinary friends get exactly one grant", async () => {
  const f = await fixture();
  for (const [age, verifiedEmail] of [[10, true], [100, false]] as const) {
    const friend = await person(age);
    await f.claim(friend, { verifiedEmail });
    assert.equal((await row(friend)).friend_deferred, true);
    assert.equal(balance(friend), 0);
    await qualify(friend); await f.service.round();
    assert.equal(balance(friend), 500);
  }
  const friend = await person();
  await f.claim(friend, { code: f.code.toLowerCase() });
  assert.equal(balance(friend), 500);
  await f.claim(friend);
  await db.query("update referrals set friend_granted_at=null where friend=$1", [friend]);
  await f.service.round();
  assert.equal(grants(friend).length, 1);
  assert.equal(grants(friend)[0].key, `referral:${friend}:friend`);
});

test("off records and qualifies; turning on pays, and team covers the referrer only", async () => {
  const f = await fixture({ mode: "off" });
  const friend = await person();
  await f.claim(friend);
  await reach(friend, ["one", "two", "three"]);
  f.time(new Date(START.getTime() + DAY));
  await f.service.round();
  assert.equal((await row(friend)).state, "qualified");
  assert.equal(balance(friend), 0);
  f.service.options.mode = "team";
  f.service.options.team = [friend];
  await f.service.round(); assert.equal(balance(friend), 0);
  f.service.options.team = [f.referrer];
  await f.service.round(); assert.equal(balance(friend), 500); assert.equal(balance(f.referrer), 500);
  assert.equal(f.service.covered("pw_operator"), true);
  f.service.options.mode = "on";
  assert.equal(f.service.covered("outsider"), true);
});

test("reach needs three distinct others in the claim window and records their ids", async () => {
  const f = await fixture({ mode: "off" });
  const friend = await person(); await f.claim(friend);
  await reach(friend, [friend, f.referrer, "one", "two"]);
  await reach(friend, ["old"], new Date(START.getTime() - 1000));
  f.time(new Date(START.getTime() + DAY));
  await f.service.round(); assert.equal((await row(friend)).state, "pending");
  await reach(friend, ["one", "three"]);
  await f.service.round();
  assert.equal((await row(friend)).qualified_by, "reach");
  assert.deepEqual((await row(friend)).signals.others, ["one", "three", "two"]);
});

test("a real post-claim purchase qualifies; test, refunded, team and old purchases do not; purchase wins", async () => {
  const f = await fixture({ mode: "off" });
  for (const kind of ["real", "test", "deleted", "team", "old", "pw", "both"]) {
    const friend = await person(100, kind === "pw" ? { id: `pw_${randomUUID()}` } : {});
    await f.claim(friend);
    if (kind === "team") f.service.options.team.push(friend);
    await purchase(friend, kind === "test" ? "test=true" : kind === "deleted" ? "deleted=true" : "", kind === "old" ? new Date(START.getTime() - 1000) : undefined);
    if (kind === "both") await reach(friend, ["one", "two", "three"]);
    f.time(new Date(START.getTime() + DAY));
    await f.service.round();
    assert.equal((await row(friend)).qualified_by, ["real", "both"].includes(kind) ? "purchase" : null, kind);
    f.time(START);
  }
});

test("pack qualification uses Discord creation time rather than when reconciliation received it", async () => {
  const f = await fixture({ mode: "off" });
  for (const offset of [-DAY, 0, 1000]) {
    const friend = await person(); await f.claim(friend);
    const entitlement = String((BigInt(START.getTime() + offset) - 1420070400000n) << 22n | BigInt(++sequence));
    await db.query("insert into credit_purchases(entitlement,owner,sku,product,type,received_at) values($1,$2,'test','pack500',1,$3)",
      [entitlement, friend, new Date(START.getTime() + DAY)]);
    f.time(new Date(START.getTime() + 2 * DAY)); await f.service.round();
    assert.equal((await row(friend)).qualified_by, offset > 0 ? "purchase" : null);
    f.time(START);
  }
});

test("day 14 expires a pending referral without paying a deferred friend; late rounds still check the window", async () => {
  const f = await fixture();
  const expired = await person(10); await f.claim(expired);
  const active = await person(10); await f.claim(active); await reach(active, ["one", "two", "three"]);
  const late = await person(10); await f.claim(late); await reach(late, ["one", "two", "three"], new Date(START.getTime() + 14 * DAY));
  f.time(new Date(START.getTime() + 14 * DAY)); await f.service.round();
  assert.equal((await row(expired)).state, "expired"); assert.equal(balance(expired), 0);
  assert.equal((await row(active)).state, "granted");
  assert.equal((await row(late)).state, "expired");
});

test("two nodes reserve exactly ten rewards and cap the rest permanently, without blocking friend grants", async () => {
  const f = await fixture();
  const friends: string[] = [];
  for (let i = 0; i < 12; i++) { const friend = await person(); friends.push(friend); await f.claim(friend); await qualify(friend); }
  const other = new Referrals({ ...f.service.options, db: pool() });
  await Promise.all([f.service.round(), other.round()]);
  const rows = (await db.query("select * from referrals where referrer=$1", [f.referrer])).rows;
  assert.equal(rows.filter(r => r.referrer_month).length, 10);
  assert.equal(rows.filter(r => r.state === "capped").length, 2);
  assert.equal(balance(f.referrer), 5000);
  assert.equal(f.events.filter(e => e.capped).length, 2);
  assert.ok(friends.every(friend => balance(friend) === 500));
  f.time(new Date("2026-11-01T00:00:00Z")); await f.service.round();
  assert.equal(balance(f.referrer), 5000);
});

test("budget counts both reservations; waiting grants move to next month oldest first", async () => {
  const f = await fixture({ monthlyUsd: 10 });
  // Isolate this month's global budget from the other cases, which use October.
  f.time(new Date("2027-01-02T12:00:00Z"));
  const friends: string[] = [];
  for (let i = 0; i < 4; i++) {
    const friend = await person(); friends.push(friend); await f.claim(friend);
    await db.query("update referrals set claimed_at=$2 where friend=$1", [friend, new Date(`2027-01-02T12:0${i}:00Z`)]);
  }
  assert.deepEqual(friends.map(balance), [500, 500, 0, 0]);
  f.time(new Date("2027-02-01T00:00:00Z"));
  // Qualified referrals retain both sides' due grants when budget delays them past day 14.
  for (const friend of friends.slice(2)) await qualify(friend);
  await f.service.round();
  assert.equal(balance(friends[2]), 500);
  assert.equal((await row(friends[2])).state, "granted");
  assert.equal(balance(friends[3]), 0);
  assert.equal(balance(f.referrer), 500);
});

test("a failed grant keeps its budget reservation and retries the same key once", async () => {
  const localCredits = new EndUserCredits(credits.options);
  const original = localCredits.grant.bind(localCredits);
  let failed = false;
  localCredits.grant = async (...args) => { if (!failed) { failed = true; throw new Error("offline"); } return original(...args); };
  const f = await fixture({ credits: localCredits }); const friend = await person();
  await assert.rejects(f.claim(friend), /offline/);
  assert.ok((await row(friend)).friend_month); assert.equal((await row(friend)).friend_granted_at, null);
  await f.service.round(); await f.service.round();
  assert.equal(balance(friend), 500); assert.equal(grants(friend).length, 1);
});

test("void refunds both sides once, limits recovery to the balance, and no round revives it", async () => {
  const f = await fixture(); const friend = await person();
  await f.claim(friend); await qualify(friend); await f.service.round();
  // Real use would spend this balance; setting the fake's balance models it without a negative adjustment call.
  camelRun.endUser(friend).balance = microOfCredits(125);
  await f.service.void(friend, "abuse");
  assert.equal(balance(friend), 0); assert.equal(balance(f.referrer), 0);
  assert.equal((await row(friend)).state, "void");
  assert.equal(Number((await row(friend)).friend_refund_amount), microOfCredits(125));
  assert.equal(camelRun.endUser(friend).ledger.filter(e => e.kind === "adjustment").length, 0);
  await f.service.void(friend, "again"); await f.service.round();
  assert.equal(camelRun.endUser(friend).ledger.filter(e => e.kind === "refund").length, 1);
  assert.equal(grants(friend).length, 1); assert.equal((await row(friend)).void_reason, "abuse");
});

test("void replays a reserved grant after a crash and never takes a later purchase after a zero refund", async () => {
  const f = await fixture(); const friend = await person();
  await f.claim(friend); await db.query("update referrals set friend_granted_at=null where friend=$1", [friend]);
  camelRun.endUser(friend).balance = 0;
  await f.service.void(friend, "abuse");
  assert.equal(Number((await row(friend)).friend_refund_amount), 0);
  await credits.grant(friend, { amount: microOfCredits(100), key: `later:${friend}` });
  await f.service.void(friend, "again"); await f.service.round();
  assert.equal(balance(friend), 100);
});


test("two nodes cannot reserve more than the global budget", async () => {
  const f = await fixture({ monthlyUsd: 10, mode: "off" });
  const friends: string[] = [];
  for (let i = 0; i < 4; i++) { const friend = await person(); friends.push(friend); await f.claim(friend); await qualify(friend); }
  f.service.options.mode = "on";
  const other = new Referrals({ ...f.service.options, db: pool() });
  await Promise.all([f.service.round(), other.round()]);
  const counts = (await db.query("select count(friend_month)::int + count(referrer_month)::int as n from referrals")).rows[0];
  assert.equal(counts.n, 2);
  assert.equal(balance(friends[0]), 500);
  assert.equal(balance(f.referrer), 500);
});

test("a posted grant with a lost answer is replayed without another credit entry", async () => {
  const localCredits = new EndUserCredits(credits.options);
  const original = localCredits.grant.bind(localCredits);
  let lost = false;
  localCredits.grant = async (...args) => {
    const posted = await original(...args);
    if (!lost) { lost = true; throw new Error("lost answer"); }
    return posted;
  };
  const f = await fixture({ credits: localCredits }); const friend = await person();
  await assert.rejects(f.claim(friend), /lost answer/);
  await f.service.round();
  assert.equal(balance(friend), 500);
  assert.equal(grants(friend).length, 1);
});


test("a new month's claim leaves budget for older waiting rewards", async () => {
  const f = await fixture({ monthlyUsd: 10, mode: "off" });
  const older = await person(); await f.claim(older); await qualify(older);
  f.time(new Date("2027-03-01T00:00:00Z")); f.service.options.mode = "on";
  const newer = await person(); await f.claim(newer);
  assert.equal(balance(newer), 0);
  await f.service.round();
  assert.equal(balance(older), 500); assert.equal(balance(f.referrer), 500);
  assert.equal(balance(newer), 0);
});


test("the ops void route requires the operator token and refunds both full grants", async () => {
  const f = await fixture(); const friend = await person();
  await f.claim(friend); await qualify(friend); await f.service.round();
  const handler = opsHandler({ db, token: "test-operator", referrals: f.service });
  const request = (authorized: boolean) => new Request("https://bots.example/ops/referral/void", { method: "POST",
    headers: { "content-type": "application/json", ...(authorized ? { authorization: "Bearer test-operator" } : {}) },
    body: JSON.stringify({ friend, reason: "operator requested" }) });
  assert.equal((await handler(request(false)))?.status, 401);
  assert.equal((await row(friend)).state, "granted");
  assert.equal((await handler(request(true)))?.status, 200);
  assert.equal(balance(friend), 0); assert.equal(balance(f.referrer), 0);
  assert.equal(Number((await row(friend)).friend_refund_amount), microOfCredits(500));
});

test("a friend promised credits at sign-up is paid once covered even after the referral expired; the referrer isn't", async () => {
  const f = await fixture({ mode: "off" });
  const friend = await person();
  await f.claim(friend);
  f.time(new Date(START.getTime() + 15 * DAY));
  await f.service.round();
  assert.equal((await row(friend)).state, "expired");
  f.service.options.mode = "on";
  await f.service.round();
  await f.service.round();
  assert.equal(balance(friend), 500);
  assert.equal(grants(friend).length, 1);
  assert.equal(balance(f.referrer), 0);
  assert.equal((await row(friend)).state, "expired");
});
