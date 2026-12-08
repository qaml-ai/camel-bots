import { after, afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { AppDmsStopped } from "../src/discord/dm-stops.ts";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Referrals, type ReferralClaim, type ReferralsOptions, type ReferralReward } from "../src/app/referrals.ts";
import { invitePreview } from "../src/app/invite-preview.ts";
import { serveWeb } from "../src/app/static.ts";
import { REFERRAL_COPY as copy, REFERRAL_CREDITS } from "../src/shared/referral-copy.ts";
import { FREE_CREDIT_DAYS } from "../src/shared/rewards.ts";
import { opsHandler } from "../src/ops/api.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { microOfCredits } from "../src/app/credit-skus.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const { pool } = await testDatabase();
const db = pool();
beforeEach(async () => { await db.query("truncate referrals, referral_codes, app_bots, bot_versions, users, end_users, end_user_lots, end_user_ledger, end_user_days cascade"); });
const camelRun = await fakeCamelRun();
after(() => camelRun.close());
// The fake validates grant expiry against Date.now(); these fixtures use a fixed program clock.
beforeEach(() => { mock.method(Date, "now", () => START.getTime()); });
afterEach(() => mock.restoreAll());
const credits = new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1 });
const DAY = 86_400_000;
const START = new Date("2026-10-10T12:00:00Z");
const webDir = fileURLToPath(new URL("../web", import.meta.url));
let sequence = 0;
const balance = async (user: string) => (await credits.get(user)).balance / microOfCredits(1);
const grants = async (user: string) => (await credits.ledger(user, { limit: 100 })).entries.filter(entry => entry.kind === "grant");
const lots = async (user: string) => (await credits.local.get(user, [])).lots.filter(lot => lot.key !== null);
const ledgerEntries = async (user: string) => (await credits.ledger(user, { limit: 100 })).entries;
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
  const claim = async (friend: string, changes: Partial<ReferralClaim> = {}) => service.claim({ friend, code, isNew: true, email: `${friend}@example.org`, verifiedEmail: true, ...changes });
  const startBuilding = async (friend: string, changes: Partial<ReferralClaim> = {}) => {
    await claim(friend, changes);
    await db.query("insert into builder_sends(owner,source) values($1,'web')", [friend]);
    await service.qualify(friend);
  };
  return { service, referrer, code, claim, startBuilding, events, time: (value: Date) => { now = value; } };
}
test("codes are idempotent, case insensitive and require a live referrer at claim time", async () => {
  const f = await fixture();
  assert.equal(await f.service.codeFor(f.referrer), f.code);
  assert.equal(f.code.length, 8);
  assert.deepEqual(await f.service.lookup(f.code.toLowerCase()), { referrer: { id: f.referrer, name: f.referrer }, creator: false });
  const nobody = await person();
  assert.equal(await f.service.codeFor(nobody), null);
  await db.query("delete from bot_versions where bot in (select bot from app_bots where owner=$1)", [f.referrer]);
  assert.equal(await f.service.lookup(f.code), null);
  await f.startBuilding(nobody);
  assert.equal(await row(nobody), undefined);
});

test("a live rewarding invite unfurls with its name, credits and own address, including lowercase paths", async () => {
  const f = await fixture();
  await db.query("update users set name='Ada' where id=$1", [f.referrer]);
  const index = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const serve = serveWeb(webDir, { preview: invitePreview({ referrals: f.service, publicUrl: "https://bots.example" }) });
  for (const code of [f.code, f.code.toLowerCase()]) {
    const page = await serve(new Request(`https://bots.example/r/${code}`));
    assert.equal(page?.status, 200);
    const html = await page!.text();
    assert.ok(html.includes('<meta property="og:title" content="Ada invited you to camelBot" />'));
    assert.ok(html.includes(`<meta property="og:description" content="${copy.preview}" />`));
    assert.ok(html.includes(`<meta property="og:url" content="https://bots.example/r/${f.code}" />`));
    assert.ok(html.includes(`    <meta name="twitter:card" content="summary_large_image" />\n    <meta name="twitter:title" content="Ada invited you to camelBot" />\n    <meta name="twitter:description" content="${copy.preview}" />`));
    assert.deepEqual(html.match(/<meta property="og:image[^>]*>/g), index.match(/<meta property="og:image[^>]*>/g));
    assert.deepEqual(html.match(/<meta name="description"[^>]*>/g), index.match(/<meta name="description"[^>]*>/g));
    assert.ok(html.includes("<title>Camel</title>"));
  }
});

test("unknown, disabled and no longer live invites serve the generic HTML unchanged", async () => {
  const f = await fixture();
  const index = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const generic = async (code: string) => {
    const serve = serveWeb(webDir, { preview: invitePreview({ referrals: f.service, publicUrl: "https://bots.example" }) });
    const page = await serve(new Request(`https://bots.example/r/${code}`));
    assert.equal(page?.status, 200);
    assert.equal(await page!.text(), index);
  };
  await generic("unknown");
  await db.query("update referral_codes set disabled_at=now() where user_id=$1", [f.referrer]);
  await generic(f.code);
  await db.query("update referral_codes set disabled_at=null where user_id=$1", [f.referrer]);
  await db.query("delete from bot_versions where bot in (select bot from app_bots where owner=$1)", [f.referrer]);
  await generic(f.code);
});

test("invites with no reward serve the generic HTML unchanged, off and outside the team", async () => {
  const index = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  for (const mode of ["off", "team"] as const) {
    const f = await fixture({ mode });
    assert.ok(await f.service.lookup(f.code));
    assert.equal(f.service.covered(f.referrer), false);
    const serve = serveWeb(webDir, { preview: invitePreview({ referrals: f.service, publicUrl: "https://bots.example" }) });
    const page = await serve(new Request(`https://bots.example/r/${f.code}`));
    assert.equal(page?.status, 200);
    assert.equal(await page!.text(), index);
  }
});

test("self, unknown, disabled and normalised-email claims are refused", async () => {
  const f = await fixture();
  await f.startBuilding(f.referrer);
  assert.equal(await row(f.referrer), undefined);
  const friend = await person();
  await f.startBuilding(friend, { code: "unknown" });
  await db.query("update referral_codes set disabled_at=now() where user_id=$1", [f.referrer]);
  await f.startBuilding(friend);
  await db.query("update referral_codes set disabled_at=null where user_id=$1", [f.referrer]);
  await db.query("update users set email=' First.Last+owner@googlemail.com ' where id=$1", [f.referrer]);
  await f.startBuilding(friend, { email: "firstlast+friend@gmail.com" });
  assert.equal(await row(friend), undefined);
  await db.query("update users set contact_email='someone+owner@example.org', contact_email_verified_at=now() where id=$1", [f.referrer]);
  await f.startBuilding(friend, { email: "Someone+friend@example.org" });
  assert.equal(await row(friend), undefined);
  const reasons = (await db.query("select detail->>'reason' as reason from ops_events where kind='referral_refused'")).rows.map(r => r.reason);
  for (const reason of ["self", "unknown_code", "same_email"]) assert.ok(reasons.includes(reason));
  const attributed = await db.query("select detail from ops_events where kind='referral_refused' and detail->>'reason' = 'same_email'");
  assert.ok(attributed.rows.length >= 2);
  assert.ok(attributed.rows.every(r => r.detail.referrer === f.referrer), "refusals keep attribution without a successful claim");
});

test("only new accounts or Discord-made accounts under 24 hours with no prior session may claim", async () => {
  const f = await fixture();
  for (const ref of [null, "discord-dm", "camel-create"]) {
    for (const hours of [1, 25]) for (const sessions of [1, 2]) {
      const friend = await person(100, { ref: ref ?? undefined, created: new Date(START.getTime() - hours * 3600000), sessions });
      await f.startBuilding(friend, { isNew: false });
      assert.equal(!!await row(friend), ref !== null && hours < 24 && sessions === 1);
    }
  }
});

test("a new friend's first message pays both sides once, with their keys; a second claim and a round post nothing more", async () => {
  const f = await fixture();
  const friend = await person(1);
  await f.startBuilding(friend, { code: f.code.toLowerCase(), verifiedEmail: false, email: null });
  assert.equal((await balance(friend)), REFERRAL_CREDITS); assert.equal((await balance(f.referrer)), REFERRAL_CREDITS);
  assert.equal((await row(friend)).state, "granted");
  for (const [user, side] of [[friend, "friend"], [f.referrer, "referrer"]]) {
    const lot = (await lots(user))[0];
    assert.equal(lot.key, `referral:${friend}:${side}`);
    assert.equal(lot.amount, microOfCredits(REFERRAL_CREDITS));
    assert.equal(lot.expiresAt, START.getTime() + FREE_CREDIT_DAYS * DAY);
  }
  f.time(new Date(START.getTime() + DAY));
  await f.startBuilding(friend);
  await db.query("update referrals set friend_granted_at=null where friend=$1", [friend]);
  await f.service.round();
  assert.equal((await grants(friend)).length, 1); assert.equal((await grants(f.referrer)).length, 1);
  assert.equal((await grants(friend))[0].key, `referral:${friend}:friend`);
  assert.equal((await lots(friend))[0].expiresAt, START.getTime() + FREE_CREDIT_DAYS * DAY, "replay keeps the original expiry");
  assert.equal((await grants(f.referrer))[0].key, `referral:${friend}:referrer`);
  assert.deepEqual(f.events.map(e => [e.monthCount, e.capped]), [[1, false]]);
});

test("off records claims and pays nothing; team covers the referrer only; turning it on pays what waited", async () => {
  const f = await fixture({ mode: "off" });
  const friend = await person();
  await f.startBuilding(friend);
  await f.service.round();
  assert.equal((await row(friend)).state, "qualified");
  assert.equal((await balance(friend)), 0);
  f.service.options.mode = "team";
  f.service.options.team = [friend];
  await f.service.round(); assert.equal((await balance(friend)), 0);
  f.service.options.team = [f.referrer];
  await f.service.round(); assert.equal((await balance(friend)), REFERRAL_CREDITS); assert.equal((await balance(f.referrer)), REFERRAL_CREDITS);
  assert.equal(f.service.covered("pw_operator"), true);
  f.service.options.mode = "on";
  assert.equal(f.service.covered("outsider"), true);
});

test("two nodes reserve exactly ten rewards and cap the rest permanently, without blocking friend grants", async () => {
  const f = await fixture({ mode: "off" });
  const friends: string[] = [];
  for (let i = 0; i < 12; i++) { const friend = await person(); friends.push(friend); await f.startBuilding(friend); }
  f.service.options.mode = "on";
  const other = new Referrals({ ...f.service.options, db: pool() });
  await Promise.all([f.service.round(), other.round()]);
  const rows = (await db.query("select * from referrals where referrer=$1", [f.referrer])).rows;
  assert.equal(rows.filter(r => r.referrer_month).length, 10);
  assert.equal(rows.filter(r => r.state === "capped").length, 2);
  assert.equal((await balance(f.referrer)), 10 * REFERRAL_CREDITS);
  assert.equal(f.events.filter(e => e.capped).length, 2);
  assert.ok((await Promise.all(friends.map(balance))).every(b => b === REFERRAL_CREDITS));
  f.time(new Date("2026-11-01T00:00:00Z")); await f.service.round();
  assert.equal((await balance(f.referrer)), 10 * REFERRAL_CREDITS);
});

test("budget counts both reservations; waiting grants move to next month oldest first", async () => {
  const f = await fixture({ monthlyUsd: 2 * REFERRAL_CREDITS / 100 });
  // Isolate this month's global budget from the other cases, which use October.
  f.time(new Date("2027-01-02T12:00:00Z"));
  const friends: string[] = [];
  for (let i = 0; i < 4; i++) {
    const friend = await person(); friends.push(friend); await f.startBuilding(friend);
    await db.query("update referrals set claimed_at=$2 where friend=$1", [friend, new Date(`2027-01-02T12:0${i}:00Z`)]);
  }
  // The budget holds two grants: the first friend's and their referrer's; the rest wait.
  assert.deepEqual(await Promise.all(friends.map(balance)), [REFERRAL_CREDITS, 0, 0, 0]);
  assert.equal((await balance(f.referrer)), REFERRAL_CREDITS);
  f.time(new Date("2027-02-01T00:00:00Z"));
  await f.service.round();
  assert.deepEqual(await Promise.all(friends.map(balance)), [REFERRAL_CREDITS, REFERRAL_CREDITS, 0, 0]);
  assert.equal((await row(friends[1])).state, "granted");
  assert.equal((await balance(f.referrer)), 2 * REFERRAL_CREDITS);
  assert.equal((await lots(friends[1]))[0].expiresAt, Date.parse("2027-02-01T00:00:00Z") + FREE_CREDIT_DAYS * DAY, "expiry starts when paid, not when claimed");
});

test("a failed grant keeps its budget reservation and retries the same key once", async () => {
  const localCredits = new EndUserCredits(credits.options);
  const original = localCredits.grant.bind(localCredits);
  let failed = false;
  localCredits.grant = async (...args) => { if (!failed) { failed = true; throw new Error("offline"); } return original(...args); };
  const f = await fixture({ credits: localCredits }); const friend = await person();
  await f.startBuilding(friend);
  assert.ok((await row(friend)).friend_month); assert.equal((await row(friend)).friend_granted_at, null);
  await f.service.round(); await f.service.round();
  assert.equal((await balance(friend)), REFERRAL_CREDITS); assert.equal((await grants(friend)).length, 1);
});

test("void refunds both sides once, limits recovery to the balance, and no round revives it", async () => {
  const f = await fixture(); const friend = await person();
  await f.startBuilding(friend); await f.service.round();
  // Real use would spend this balance; setting the balance models it without a negative adjustment call.
  await db.query("update end_users set balance = $1 where tenant = $2 and id = $3", [microOfCredits(15), credits.local.tenant, friend]);
  const posted: Array<{ id: string; input: any }> = [];
  const origPost = credits.local.post.bind(credits.local);
  credits.local.post = async (id, input) => { posted.push({ id, input }); return origPost(id, input); };
  try {
    await f.service.void(friend, "abuse");
    assert.equal((await balance(friend)), 0); assert.equal((await balance(f.referrer)), 0);
    assert.equal((await row(friend)).state, "void");
    for (const side of ["friend", "referrer"]) {
      const refunds = posted.filter(call => call.input.key === `referral-void:${friend}:${side}`);
      assert.ok(refunds.length > 0);
      assert.ok(refunds.every(call => call.input.lot === `referral:${friend}:${side}`));
    }
    assert.equal(Number((await row(friend)).friend_refund_amount), microOfCredits(15));
    assert.equal((await ledgerEntries(friend)).filter(e => e.kind === "adjustment").length, 0);
    await f.service.void(friend, "again"); await f.service.round();
    assert.equal((await ledgerEntries(friend)).filter(e => e.kind === "refund").length, 1);
    assert.equal((await grants(friend)).length, 1); assert.equal((await row(friend)).void_reason, "abuse");
  } finally {
    credits.local.post = origPost;
  }
});

test("void replays a reserved grant after a crash and never takes a later purchase after a zero refund", async () => {
  const f = await fixture(); const friend = await person();
  await f.startBuilding(friend); await db.query("update referrals set friend_granted_at=null where friend=$1", [friend]);
  await db.query("update end_users set balance = 0 where tenant = $1 and id = $2", [credits.local.tenant, friend]);
  await f.service.void(friend, "abuse");
  assert.equal(Number((await row(friend)).friend_refund_amount), 0);
  await credits.grant(friend, { amount: microOfCredits(100), key: `later:${friend}` });
  await f.service.void(friend, "again"); await f.service.round();
  assert.equal((await balance(friend)), 100);
});

test("void takes each referral's own lot before bought credits or another expiring lot", async () => {
  const f = await fixture(), friend = await person();
  await f.startBuilding(friend);
  for (const user of [friend, f.referrer]) {
    await credits.grant(user, { amount: microOfCredits(500), key: `discord:${user}` });
    await credits.grant(user, { amount: microOfCredits(50), key: `reward:other:${user}`, expiresAt: START.getTime() + DAY });
  }
  await f.service.void(friend, "abuse");
  for (const [user, side] of [[friend, "friend"], [f.referrer, "referrer"]]) {
    assert.equal((await balance(user)), 550);
    assert.equal((await lots(user)).find(lot => lot.key === `referral:${friend}:${side}`)?.remaining ?? 0, 0);
    assert.equal((await lots(user)).find(lot => lot.key === `reward:other:${user}`)?.remaining, microOfCredits(50));
  }
});

test("void accepts legacy grants without lots and spent or expired lots, keeping the existing refund fallback", async () => {
  for (const state of ["legacy", "spent", "expired"]) {
    const local = new EndUserCredits(credits.options), grant = local.grant.bind(local);
    if (state === "legacy") local.grant = (owner, { expiresAt, ...input }) => grant(owner, input);
    const f = await fixture({ credits: local }), friend = await person();
    await f.startBuilding(friend);
    local.grant = grant; // A legacy grant is replayed through the new path, without creating a lot.
    for (const user of [friend, f.referrer]) {
      if (state === "legacy") assert.deepEqual(await lots(user), []);
      else if (state === "spent") await local.spend(user, { amount: microOfCredits(REFERRAL_CREDITS), key: `spent:${user}` });
      else {
        await db.query("update end_user_lots set expires_at = $1 where tenant = $2 and end_user = $3", [START.getTime() - 1, credits.local.tenant, user]);
        await local.get(user); // Sweeps the expired lot.
      }
      await credits.grant(user, { amount: microOfCredits(500), key: `discord:${user}` });
    }
    await f.service.void(friend, "abuse");
    for (const user of [friend, f.referrer]) {
      assert.equal((await balance(user)), state === "legacy" ? 500 : 500 - REFERRAL_CREDITS);
      if (state === "legacy") assert.deepEqual(await lots(user), []);
    }
  }
});

test("the friend's welcome says how long the granted credits last", () => {
  assert.equal(copy.welcome.granted("Alex"), `Welcome! Alex's invite added ${REFERRAL_CREDITS} credits to your balance. They last ${FREE_CREDIT_DAYS} days.`);
});


test("two nodes cannot reserve more than the global budget", async () => {
  const f = await fixture({ monthlyUsd: 2 * REFERRAL_CREDITS / 100, mode: "off" });
  const friends: string[] = [];
  for (let i = 0; i < 4; i++) { const friend = await person(); friends.push(friend); await f.startBuilding(friend); }
  f.service.options.mode = "on";
  const other = new Referrals({ ...f.service.options, db: pool() });
  await Promise.all([f.service.round(), other.round()]);
  const counts = (await db.query("select count(friend_month)::int + count(referrer_month)::int as n from referrals")).rows[0];
  assert.equal(counts.n, 2);
  assert.equal((await balance(friends[0])), REFERRAL_CREDITS);
  assert.equal((await balance(f.referrer)), REFERRAL_CREDITS);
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
  await f.startBuilding(friend);
  await f.service.round();
  assert.equal((await balance(friend)), REFERRAL_CREDITS);
  assert.equal((await grants(friend)).length, 1);
});


test("a new month's claim leaves budget for older waiting rewards", async () => {
  const f = await fixture({ monthlyUsd: 2 * REFERRAL_CREDITS / 100, mode: "off" });
  const older = await person(); await f.startBuilding(older);
  f.time(new Date("2027-03-01T00:00:00Z")); f.service.options.mode = "on";
  const newer = await person(); await f.startBuilding(newer);
  assert.equal((await balance(newer)), 0);
  await f.service.round();
  assert.equal((await balance(older)), REFERRAL_CREDITS); assert.equal((await balance(f.referrer)), REFERRAL_CREDITS);
  assert.equal((await balance(newer)), 0);
});


test("the ops void route requires the operator token and refunds both full grants", async () => {
  const f = await fixture(); const friend = await person();
  await f.startBuilding(friend); await f.service.round();
  const handler = opsHandler({ db, token: "test-operator", operator: tokenOperator("test-operator"), referrals: f.service });
  const request = (authorized: boolean) => new Request("https://bots.example/ops/referral/void", { method: "POST",
    headers: { "content-type": "application/json", ...(authorized ? { authorization: "Bearer test-operator" } : {}) },
    body: JSON.stringify({ friend, reason: "operator requested" }) });
  assert.equal((await handler(request(false)))?.status, 401);
  assert.equal((await row(friend)).state, "granted");
  assert.equal((await handler(request(true)))?.status, 200);
  assert.equal((await balance(friend)), 0); assert.equal((await balance(f.referrer)), 0);
  assert.equal(Number((await row(friend)).friend_refund_amount), microOfCredits(REFERRAL_CREDITS));
});

function noticeFixture() {
  const dms: { user: string; text: string }[] = [];
  const notices: NonNullable<ReferralsOptions["notices"]> = {
    publicUrl: "https://bots.example", dm: async (user, text) => { dms.push({ user, text }); },
  };
  return { dms, notices };
}

test("reward notices are one DM, claimed once across rounds and two instances; never an email", async () => {
  const sent = noticeFixture();
  const f = await fixture({ notices: sent.notices });
  await db.query("update users set email='discord@example.com',contact_email='added@example.com',contact_email_verified_at=now() where id=$1", [f.referrer]);
  const friend = await person();
  await f.startBuilding(friend);
  const other = new Referrals(f.service.options);
  await Promise.all([f.service.round(), other.round()]);
  await f.service.round();
  assert.equal(sent.dms.length, 1);
  assert.match(sent.dms[0].text, /25 credits added.*\(1\/10 this month\)/);
  assert.ok(sent.dms[0].text.endsWith(`They last ${FREE_CREDIT_DAYS} days.`));
  assert.ok((await row(friend)).referrer_notified_at);
  assert.ok(!("mail" in sent.notices), "Discord's Developer Policy: no email with its users' addresses");
});

test("opt-out is marked without sending; missing transports mark nothing", async () => {
  const sent = noticeFixture();
  const f = await fixture();
  const friend = await person(); await f.startBuilding(friend); await f.service.round();
  assert.equal((await row(friend)).referrer_notified_at, null);
  await db.query("update users set notify_referrals=false where id=$1", [f.referrer]);
  f.service.options.notices = sent.notices;
  await f.service.round();
  assert.ok((await row(friend)).referrer_notified_at);
  assert.equal(sent.dms.length, 0);
  await db.query("update users set notify_referrals=true where id=$1", [f.referrer]);
  await f.service.round();
  assert.equal(sent.dms.length, 0);
});

test("a stopped referral DM is claimed once", async () => {
  const sent = noticeFixture();
  const f = await fixture({ notices: sent.notices });
  const friend = await person(); await f.startBuilding(friend); await f.service.round();
  assert.equal(sent.dms.length, 1);
  const second = await person(); await f.startBuilding(second);
  let attempts = 0;
  sent.notices.dm = async () => { attempts++; throw new AppDmsStopped("camel", 40004, null); };
  await f.service.round(); await f.service.round();
  assert.equal(attempts, 1);
});

test("the tenth notice names next month; capped and uncovered referrals send nothing", async () => {
  const sent = noticeFixture();
  const f = await fixture({ notices: sent.notices });
  const friends: string[] = [];
  for (let i = 0; i < 11; i++) {
    const friend = await person(); friends.push(friend); await f.startBuilding(friend);
  }
  await f.service.round();
  assert.equal(sent.dms.length, 10);
  assert.equal(sent.dms.filter(dm => dm.text.includes("That's 10 this month")).length, 1);
  assert.match(sent.dms.find(dm => dm.text.includes("That's 10"))!.text, /November 1/);
  assert.ok(sent.dms.find(dm => dm.text.includes("That's 10"))!.text.includes(`credits added. They last ${FREE_CREDIT_DAYS} days. That's 10`));
  assert.equal((await row(friends[10])).state, "capped");
  const unannounced = friends[0];
  await db.query("update referrals set referrer_notified_at=null where friend=$1", [unannounced]);
  f.service.options.mode = "team";
  await f.service.round();
  assert.equal(sent.dms.length, 10);
  assert.equal((await row(unannounced)).referrer_notified_at, null);
  f.service.options.mode = "off";
  await f.service.round();
  assert.equal(sent.dms.length, 10);
});

test("a budget-delayed reward carries the last-month suffix", async () => {
  const sent = noticeFixture();
  const f = await fixture({ notices: sent.notices, monthlyUsd: 0 });
  const friend = await person(); await f.startBuilding(friend); await f.service.round();
  assert.equal(sent.dms.length, 0);
  f.time(new Date("2026-11-01T12:00:00Z")); f.service.options.monthlyUsd = 100;
  await f.service.round();
  assert.match(sent.dms[0].text, / \(from last month\)$/);
});

test("summary counts reservations, limits newest names, hides void, and gates friend attribution by referrer", async () => {
  const f = await fixture();
  const friend = await person(1); await f.startBuilding(friend);
  const first = await f.service.summary(friend, "https://bots.example");
  assert.deepEqual(first.invitedBy, { name: f.referrer, amount: REFERRAL_CREDITS, credits: "granted" });
  const summary = await f.service.summary(f.referrer, "https://bots.example");
  assert.equal(summary.thisMonth, 1); assert.equal(summary.totalCredits, REFERRAL_CREDITS);
  assert.deepEqual(summary.friends, [{ name: friend, credits: REFERRAL_CREDITS, status: "granted" }]);
  assert.equal(summary.resetsOn, "2026-11-01");
  assert.equal((await f.service.summary(friend, "https://bots.example")).invitedBy?.credits, "granted");
  await db.query("update referrals set state='void' where friend=$1", [friend]);
  assert.deepEqual((await f.service.summary(f.referrer, "https://bots.example")).friends, []);
  await db.query("update referrals set state='qualified',referrer_granted_at=null,referrer_month=null,friend_granted_at=null,friend_deferred=false where friend=$1", [friend]);
  assert.equal((await f.service.summary(friend, "https://bots.example")).invitedBy?.credits, "waiting");
  const waiting = await f.service.summary(f.referrer, "https://bots.example");
  assert.equal(waiting.waiting, 1); assert.equal(waiting.friends[0].status, "waiting_budget");
  f.service.options.mode = "off";
  const hidden = await f.service.summary(f.referrer, "https://bots.example");
  assert.equal(hidden.enabled, false); assert.equal(hidden.link, null); assert.deepEqual(hidden.friends, []);
  assert.equal((await f.service.summary(friend, "https://bots.example")).invitedBy, null);
});

test("summary shows the newest 50 names, keeps monthly reservations, and separates budget waits", async () => {
  const f = await fixture();
  const friends: string[] = [];
  for (let i = 0; i < 52; i++) {
    const friend = await person(); friends.push(friend);
    await db.query(`insert into referrals(friend,referrer,code,claimed_at,state,friend_deferred) values($1,$2,$3,$4,'pending',false)`,
      [friend, f.referrer, f.code, new Date(START.getTime() + i * 1000)]);
  }
  await db.query("update referrals set state='qualified',qualified_at=$2 where friend=$1", [friends[51], START]);
  await db.query("update referrals set state='qualified',qualified_at=$2,referrer_month='2026-10-01' where friend=$1", [friends[50], START]);
  let summary = await f.service.summary(f.referrer, "https://bots.example");
  assert.equal(summary.friends.length, 50);
  assert.deepEqual(summary.friends[0], { name: friends[51], status: "waiting_budget", credits: 500 });
  assert.deepEqual(summary.friends[1], { name: friends[50], status: "pending", credits: 500 });
  assert.equal(summary.friends.at(-1)?.name, friends[2]);
  assert.equal(summary.waiting, 52); assert.equal(summary.thisMonth, 1);
  await db.query("update referrals set state='void' where friend=$1", [friends[50]]);
  summary = await f.service.summary(f.referrer, "https://bots.example");
  assert.equal(summary.thisMonth, 1);
  assert.equal(summary.waiting, 51);
  assert.ok(!summary.friends.some(friend => friend.name === friends[50]));
});

test("a prior-month reservation paid later still gets the last-month suffix", async () => {
  const f = await fixture();
  const friend = await person(); await f.startBuilding(friend); await f.service.round();
  await db.query("update referrals set referrer_granted_at='2026-11-01T12:00:00Z' where friend=$1", [friend]);
  const sent = noticeFixture();
  f.service.options.notices = sent.notices;
  f.time(new Date("2026-11-01T12:00:00Z"));
  await f.service.round();
  assert.match(sent.dms[0].text, / \(from last month\)$/);
});

test("old promises stay 500, new claims give 25 per side, and mixed amounts reserve and queue by credits", async () => {
  const sent = noticeFixture();
  const f = await fixture({ mode: "off", monthlyUsd: (500 + REFERRAL_CREDITS) / 100, notices: sent.notices });
  const old = await person(), fresh = await person();
  await db.query(`insert into referrals(friend,referrer,code,state,claimed_at,qualified_at,friend_deferred)
    values($1,$2,$3,'qualified',$4,$4,false)`, [old, f.referrer, f.code, new Date(START.getTime() - 1000)]);
  await f.startBuilding(fresh);
  assert.equal((await row(old)).credits, 500); assert.equal((await row(fresh)).credits, REFERRAL_CREDITS);
  f.service.options.mode = "on";
  // Both old sides are ahead of this new claim; a count times the current amount would wrongly let it through.
  const later = await person(); await f.startBuilding(later); assert.equal((await balance(later)), 0);
  await f.service.round();
  assert.equal((await balance(old)), 500); assert.equal((await balance(f.referrer)), 0); assert.equal((await balance(fresh)), 0);
  f.time(new Date("2026-11-01T00:00:00Z")); await f.service.round();
  assert.equal((await balance(f.referrer)), 500); assert.equal((await balance(fresh)), REFERRAL_CREDITS);
  assert.match(sent.dms[0].text, /500 credits added.*1\/10/);
  const reserved = await db.query(`select coalesce(sum(credits) filter(where friend_month='2026-11-01'),0)
    + coalesce(sum(credits) filter(where referrer_month='2026-11-01'),0) as credits from referrals`);
  assert.equal(Number(reserved.rows[0].credits), 500 + REFERRAL_CREDITS);
  f.service.options.monthlyUsd = REFERRAL_CREDITS / 100;
  f.time(new Date("2026-12-01T00:00:00Z")); await f.service.round();
  assert.equal((await balance(f.referrer)), 500 + REFERRAL_CREDITS); assert.equal((await balance(later)), 0);
  assert.match(sent.dms[1].text, /25 credits added.*1\/10/);
  const summary = await f.service.summary(f.referrer, "https://bots.example");
  assert.equal(summary.totalCredits, 500 + REFERRAL_CREDITS);
  assert.equal(summary.friends.find(friend => friend.name === old)?.credits, 500);
  assert.equal((await f.service.summary(old, "https://bots.example")).invitedBy?.amount, 500);
  await f.service.void(old, "operator requested");
  assert.equal((await balance(old)), 0); assert.equal((await balance(f.referrer)), REFERRAL_CREDITS);
  assert.equal(Number((await row(old)).referrer_refund_amount), microOfCredits(500));
});


test("claims stay pending without a human message; the first message and sweep qualify once", async () => {
  const f = await fixture(), friend = await person();
  await f.claim(friend);
  assert.equal((await row(friend)).state, "pending");
  assert.equal((await row(friend)).qualified_at, null);
  assert.equal((await balance(friend)), 0); assert.equal((await balance(f.referrer)), 0);
  assert.equal((await f.service.summary(friend, "https://bots.example")).invitedBy?.credits, "pending");
  assert.equal((await f.service.summary(f.referrer, "https://bots.example")).friends[0].status, "pending");
  await db.query("insert into builder_sends(owner,source) values($1,'heal')", [friend]);
  await f.service.qualify(friend); await f.service.round();
  assert.equal((await row(friend)).state, "pending");
  await db.query("insert into builder_sends(owner,source) values($1,'mcp')", [friend]);
  await Promise.all([f.service.qualify(friend), f.service.qualify(friend)]);
  assert.equal((await row(friend)).qualified_by, "message");
  assert.equal((await row(friend)).qualified_at.getTime(), START.getTime());
  assert.equal((await balance(friend)), REFERRAL_CREDITS); assert.equal((await balance(f.referrer)), REFERRAL_CREDITS);
  const missed = await person(); await f.claim(missed);
  await db.query("insert into builder_daily(owner,day,source,messages) values($1,$2,'dm',1)", [missed, START]);
  await f.service.round(); await f.service.round();
  assert.equal((await row(missed)).qualified_by, "message");
  assert.equal((await grants(missed)).length, 1);
});

test("receiving a published bot neither qualifies a referral nor unlocks a referral code", async () => {
  const f = await fixture(), friend = await person();
  await f.claim(friend);
  const received = await live(friend);
  await db.query("insert into bot_transfers(id,bot,from_owner,to_person,ended_at,outcome) values($1,$2,$3,$4,now(),'accepted')",
    [randomUUID(), received, f.referrer, friend]);
  await f.service.qualify(friend);
  await f.service.round();
  assert.equal((await row(friend)).state, "pending");
  assert.equal(await f.service.codeFor(friend), null);
  await live(friend);
  await f.service.qualify(friend);
  assert.equal((await row(friend)).qualified_by, "publish");
});

test("round({ limit }) and preview({ limit }) order by qualified_at before claimed_at so earlier-qualified claims are not starved", async () => {
  // Budget holds exactly 1 referral (friend + referrer = 2 grants).
  const f = await fixture({ mode: "off", monthlyUsd: 2 * REFERRAL_CREDITS / 100 });
  f.time(new Date("2027-03-01T12:00:00Z"));
  const earlyClaim1 = await person();
  const earlyClaim2 = await person();
  const earlyQual = await person();
  for (const friend of [earlyClaim1, earlyClaim2, earlyQual]) await f.startBuilding(friend);
  // earlyClaim1 & earlyClaim2 were claimed earlier, but qualified LATER than earlyQual.
  await db.query("update referrals set claimed_at = $2, qualified_at = $3 where friend = $1", [earlyClaim1, new Date("2027-03-01T12:01:00Z"), new Date("2027-03-01T12:10:00Z")]);
  await db.query("update referrals set claimed_at = $2, qualified_at = $3 where friend = $1", [earlyClaim2, new Date("2027-03-01T12:02:00Z"), new Date("2027-03-01T12:11:00Z")]);
  await db.query("update referrals set claimed_at = $2, qualified_at = $3 where friend = $1", [earlyQual,   new Date("2027-03-01T12:03:00Z"), new Date("2027-03-01T12:05:00Z")]);
  f.service.options.mode = "on";

  // With limit: 2, ordering by claimed_at would pick only [earlyClaim1, earlyClaim2], both blocked behind earlyQual's budget ahead count!
  const prev = await f.service.preview(db, { limit: 2 });
  assert.equal(prev.wouldPaySides, 2);
  const res = await f.service.round({ limit: 2 });
  assert.equal(res.claims, 2);
  assert.equal(await balance(earlyQual), REFERRAL_CREDITS, "earlier-qualified claim is paid, not starved");
  assert.equal(await balance(f.referrer), REFERRAL_CREDITS);
  assert.equal(await balance(earlyClaim1), 0);
  assert.equal(await balance(earlyClaim2), 0);
});
