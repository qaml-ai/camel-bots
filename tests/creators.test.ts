import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Creators, type CreatorsOptions } from "../src/app/creators.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { BotAgents } from "../src/app/agents.ts";
import { PreviewRuns } from "../src/app/preview-runs.ts";
import type { BotEvent } from "../src/types.ts";
import { botDailyUsd } from "../src/app/ai.ts";
import { Referrals } from "../src/app/referrals.ts";
import { CREATORS, CREATOR_COPY, CREATOR_DAILY_CREDITS, RESERVED_CREATOR_CODES, creatorVideoKey } from "../src/shared/creators.ts";
import { REFERRAL_CREDITS } from "../src/shared/referral-copy.ts";
import { CREATOR_ANNOUNCEMENT, announcementsFor } from "../src/shared/announcements.ts";
import { announcements } from "../src/api/announcements.ts";
import { Auth } from "../src/api/auth.ts";
import { ApiError } from "../src/api/http.ts";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { creatorApplicationEmail } from "../src/api/help-emails.ts";
import { creatorsReport } from "../src/ops/creators-report.ts";
import { opsHandler } from "../src/ops/api.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { READ_TOKEN_EXCLUDED } from "../src/ops/read-tokens.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { microOfCredits } from "../src/app/credit-skus.ts";
import { Builder, creditsNote, userAgentKey } from "../src/api/builder.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase(), db = pool();
const camelRun = await fakeCamelRun();
after(() => camelRun.close());
const DAY = 86_400_000, START = new Date();
const credits = new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1 });
let sequence = 0;
const snowflake = (age: number) => String((BigInt(START.getTime() - age * DAY) - 1420070400000n) << 22n | BigInt(++sequence));
const input = { socialUrl: "https://www.tiktok.com/@sky", videoUrl: "https://www.youtube.com/watch?v=camel", code: "sky", disclosure: true };
const creatorRow = async (user: string) => (await db.query("select * from creators where user_id=$1", [user])).rows[0];
const expectError = (work: Promise<unknown>, code: string, status?: number) => assert.rejects(work, (error: unknown) => error instanceof ApiError && error.code === code && (!status || error.status === status));
beforeEach(async () => {
  await db.query("truncate users, app_bots, bot_versions, ops_events, reward_codes cascade");
  takeLimitHits();
});
async function person(options: { age?: number; days?: number; live?: boolean; created?: Date; name?: string } = {}) {
  const id = snowflake(options.age ?? 100);
  await db.query("insert into users(id,name,created_at) values($1,$2,$3)", [id, options.name ?? "Sky", options.created ?? START]);
  for (let i = 0; i < (options.days ?? 0); i++) await db.query("insert into user_days(owner,day) values($1,$2)", [id, new Date(START.getTime() - i * DAY).toISOString().slice(0, 10)]);
  if (options.live) await bot(id);
  return id;
}
async function bot(owner: string) {
  const id = randomUUID();
  await db.query("insert into app_bots(bot,owner) values($1,$2)", [id, owner]);
  await db.query("insert into bot_versions(bot,version,script,manifest) values($1,1,'','{}')", [id]);
  return id;
}
async function fixture(options: Partial<CreatorsOptions> = {}) {
  let now = START;
  const messages: Array<{ user: string; text: string }> = [], applied: string[] = [];
  const service = new Creators({ db, credits, mode: "on", team: [], now: () => now,
    notices: { publicUrl: "https://bots.example", dm: async (user, text) => { messages.push({ user, text }); } },
    onApplied: async application => { applied.push(application.id); }, ...options });
  const referrals = new Referrals({ db, credits, mode: "on", team: [], monthlyUsd: 10000, now: () => now });
  const user = await person({ days: 3, live: true });
  const apply = () => service.apply(user, input);
  const approve = async () => { await apply(); await service.approve(user, { author: "Miguel" }); };
  const maker = async (changes: { age?: number; claimed?: Date; state?: string; code?: string } = {}) => {
    const friend = await person({ age: changes.age, live: true });
    await db.query("insert into referrals(friend,referrer,code,claimed_at,state,friend_deferred) values($1,$2,$3,$4,$5,false)", [friend, user, changes.code ?? "SKY", changes.claimed ?? now, changes.state ?? "qualified"]);
    return friend;
  };
  return { service, referrals, user, messages, applied, apply, approve, maker, time: (value: Date) => { now = value; } };
}

test("offer needs a published bot and three active days; coverage hides it", async () => {
  const f = await fixture();
  const user = await person({ days: 2, live: true });
  assert.equal((await f.service.status(user)).status, "locked");
  await expectError(f.service.apply(user, input), "not_eligible", 403);
  await db.query("insert into user_days(owner,day) values($1,$2)", [user, new Date(START.getTime() - 2 * DAY)]);
  const offered = await f.service.status(user);
  assert.equal(offered.status, "offer"); assert.equal(offered.activeDays, 3); assert.equal(offered.dailyCredits, CREATOR_DAILY_CREDITS);
  assert.equal((await f.service.status(await person({ days: 3 }))).status, "locked");
  const off = new Creators({ ...f.service.options, mode: "off" });
  assert.equal((await off.status(user)).enabled, false); assert.equal((await off.status(user)).status, "locked");
  const team = new Creators({ ...f.service.options, mode: "team", team: [f.user] });
  assert.equal(team.covered(user), false); assert.equal(team.covered(f.user), true); assert.equal(team.covered("pw_test"), true);
});

test("code checks normalize available codes and ignore the person's own pending or declined code", async () => {
  const f = await fixture();
  assert.deepEqual(await f.service.checkCode(f.user, " nova "), { code: "NOVA", available: true, reason: null, suggestion: null });
  await f.apply();
  assert.deepEqual(await f.service.checkCode(f.user, "sky"), { code: "SKY", available: true, reason: null, suggestion: null });
  await f.service.decline(f.user, { author: "Miguel" });
  assert.equal((await f.service.checkCode(f.user, "SKY")).available, true);
});

test("code checks suggest the first free suffix across creator, referral and reward codes", async () => {
  const f = await fixture(), other = await person();
  await f.apply();
  assert.deepEqual(await f.service.checkCode(other, "SKY"), { code: "SKY", available: false, reason: "taken", suggestion: "SKY1" });
  await db.query("insert into referral_codes(user_id,code) values($1,'SKY1')", [other]);
  assert.equal((await f.service.checkCode(other, "SKY")).suggestion, "SKY2");
  const reserve = (codes: string[]) => db.query(`insert into reward_codes(code,credits,max_uses,expires_at)
    select code,50,10,now()+interval '1 day' from unnest($1::text[]) as codes(code)`, [codes]);
  await reserve(["SKY2", "SKY3", "SKY4", "SKY5", "SKY6", "SKY7", "SKY8", "SKY9"]);
  assert.equal((await f.service.checkCode(other, "SKY")).suggestion, "SKYTV");
  await reserve(["SKYTV"]);
  assert.equal((await f.service.checkCode(other, "SKY")).suggestion, "SKYBOT");
  await reserve(["SKYBOT"]);
  assert.equal((await f.service.checkCode(other, "SKY")).suggestion, null);
});

test("code checks reject invalid and reserved names and require coverage", async () => {
  const f = await fixture();
  for (const code of ["", "AB", "WITH-DASH", "A".repeat(21), ...RESERVED_CREATOR_CODES]) {
    assert.deepEqual(await f.service.checkCode(f.user, code), { code, available: false, reason: "bad_code", suggestion: null });
  }
  for (const mode of ["off", "team"] as const) {
    await expectError(new Creators({ ...f.service.options, mode }).checkCode(f.user, "NOVA"), "not_eligible", 403);
  }
});

test("suggestions are cut to twenty characters and cannot suggest the taken code itself", async () => {
  const f = await fixture(), other = await person(), code = "A".repeat(19);
  await f.service.apply(f.user, { ...input, code });
  assert.equal((await f.service.checkCode(other, code)).suggestion, code + "1");
  await f.service.apply(f.user, { ...input, code: code + "A" });
  assert.equal((await f.service.checkCode(other, code + "A")).suggestion, null);
});

test("application validation, code ownership, reapplication and notification", async () => {
  const f = await fixture();
  for (const [field, value, code] of [
    ["socialUrl", "ftp://example.org", "bad_social_url"], ["socialUrl", "http://localhost", "bad_social_url"],
    ["videoUrl", "https://example.org/" + "x".repeat(500), "bad_video_url"], ["videoUrl", "oops", "bad_video_url"],
    ["code", "ab", "bad_code"], ["code", "with-dash", "bad_code"], ["code", "A".repeat(21), "bad_code"],
  ]) await expectError(f.service.apply(f.user, { ...input, [field]: value }), code, 400);
  for (const code of RESERVED_CREATOR_CODES) await expectError(f.service.apply(f.user, { ...input, code }), "bad_code", 400);
  await expectError(f.service.apply(f.user, { ...input, disclosure: false }), "no_disclosure", 400);
  const other = await person({ days: 3, live: true });
  await db.query("insert into referral_codes(user_id,code) values($1,'INVITE')", [other]);
  await db.query("insert into reward_codes(code,credits,max_uses,expires_at) values('REWARD',50,10,now()+interval '1 day')");
  for (const code of ["INVITE", "REWARD"]) await expectError(f.service.apply(f.user, { ...input, code }), "code_taken", 409);
  const pending = await f.apply();
  assert.equal(pending.status, "pending"); assert.equal(pending.code, "SKY"); assert.equal(pending.link, null); assert.equal(pending.suggestedCode, null);
  await expectError(f.service.apply(other, input), "code_taken", 409);
  assert.equal((await f.apply()).status, "pending");
  await f.service.decline(f.user, { author: "Miguel", reason: "not_found" });
  assert.equal((await f.service.status(f.user)).declineReason, "not_found");
  f.time(new Date(START.getTime() + DAY));
  await f.service.apply(f.user, { ...input, code: "NEW", videoUrl: "http://example.org/video" });
  const row = await creatorRow(f.user);
  assert.equal(row.status, "pending"); assert.equal(row.code, "NEW"); assert.equal(row.decline_reason, null);
  assert.equal(row.disclosure_agreed_at.getTime(), START.getTime() + DAY); assert.equal(f.applied.length, 2);
});

test("links work as people type them, without https:// or www.", async () => {
  const f = await fixture();
  await f.service.apply(f.user, { ...input, socialUrl: " tiktok.com/@sky ", videoUrl: "youtu.be/camel" });
  const row = await creatorRow(f.user);
  assert.equal(row.social_url, "https://tiktok.com/@sky"); assert.equal(row.video_url, "https://youtu.be/camel");
  await expectError(f.service.apply(f.user, { ...input, socialUrl: "@sky" }), "bad_social_url", 400);
  await f.service.approve(f.user, { author: "Miguel" });
  const status = await f.service.addVideo(f.user, "www.tiktok.com/@sky/video/2");
  assert.equal(status.videos[0].url, "https://www.tiktok.com/@sky/video/2");
  await expectError(f.service.addVideo(f.user, "https://www.youtube.com/watch?v=camel"), "video_used", 409);
});

test("concurrent applications cannot claim the same code, including reward code creation", async () => {
  const f = await fixture(), other = await person({ days: 3, live: true });
  const results = await Promise.allSettled([f.apply(), f.service.apply(other, input)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason.code, "code_taken");
  const ops = opsHandler({ db, token: "test-token", creators: f.service });
  const res = await ops(new Request("https://test/ops/reward/code/new", { method: "POST", headers: { authorization: "Bearer test-token" }, body: JSON.stringify({ code: "SKY" }) }));
  assert.equal(res?.status, 409);
});

test("approval writes both allowances and decisions always DM; a failed allowance is retried in the round", async t => {
  const f = await fixture(); await f.apply();
  await db.query("update users set notify_referrals=false where id=$1", [f.user]);
  let fail = true;
  const update = credits.endUsers.update.bind(credits.endUsers);
  t.mock.method(credits.endUsers, "update", async (...args: Parameters<typeof update>) => {
    if (fail) { fail = false; throw new Error("camelRun offline"); } return update(...args);
  });
  assert.equal((await f.service.approve(f.user, { author: "Miguel", code: "SKY2" })).status, "approved");
  assert.equal((await creatorRow(f.user)).limits_on, false); assert.equal(f.messages.length, 1);
  assert.equal((await creatorRow(f.user)).limits_dirty, true);
  await f.service.round();
  assert.deepEqual(camelRun.endUser(f.user).allowances, { builder: CREATORS.builderDailyUsd * 1e6, "bot:*": CREATORS.botDailyUsd * 1e6 });
  assert.equal((await creatorRow(f.user)).limits_on, true);
  assert.equal((await creatorRow(f.user)).limits_dirty, false);
  const event = (await db.query("select detail from ops_events where kind='creator_approved'")).rows[0];
  assert.equal(event.detail.author, "Miguel"); assert.equal(f.messages.length, 1);
  await expectError(f.service.approve(f.user, { author: "Miguel" }), "creator_state", 409);
});

test("a lost approval answer and failed removal leave a retry mark that clears both allowances", async t => {
  const f = await fixture();
  const update = credits.endUsers.update.bind(credits.endUsers);
  let applied = false;
  const lost = t.mock.method(credits.endUsers, "update", async (...args: Parameters<typeof update>) => {
    assert.equal((await creatorRow(f.user)).limits_dirty, true, "the retry mark is already committed");
    if (applied) throw new Error("camelRun offline");
    await update(...args); applied = true;
    throw new Error("camelRun answer lost");
  });
  await f.approve();
  assert.deepEqual(camelRun.endUser(f.user).allowances, { builder: 5_000_000, "bot:*": 5_000_000 });
  assert.equal((await creatorRow(f.user)).limits_on, false);
  await f.service.remove(f.user, { author: "Miguel" });
  assert.equal((await creatorRow(f.user)).status, "removed");
  assert.equal((await creatorRow(f.user)).limits_dirty, true);
  lost.mock.restore();
  await f.service.round();
  assert.deepEqual(camelRun.endUser(f.user).allowances, {});
  assert.deepEqual(camelRun.calls.filter(c => c.method === "PATCH" && c.path === `/v1/end-users/${f.user}`).at(-1)?.body,
    { allowances: { builder: null, "bot:*": null } });
  assert.equal((await creatorRow(f.user)).limits_on, false);
  assert.equal((await creatorRow(f.user)).limits_dirty, false);
});

test("startup after expiry records limits off, so a new video posts creator allowances again", async () => {
  const f = await fixture(); await f.approve();
  await db.query("update creators set active_until=$2 where user_id=$1", [f.user, new Date(START.getTime() - DAY)]);
  await credits.configure();
  assert.deepEqual(camelRun.endUser(f.user).allowances, {});
  assert.equal((await creatorRow(f.user)).limits_on, false);
  assert.equal((await creatorRow(f.user)).limits_dirty, false);
  await f.service.addVideo(f.user, "https://youtu.be/return");
  assert.deepEqual(camelRun.endUser(f.user).allowances, { builder: 5_000_000, "bot:*": 5_000_000 });
  assert.equal((await creatorRow(f.user)).limits_on, true);
});

test("a maker round does not wait for a referral row locked by a concurrent void", async () => {
  const f = await fixture(); await f.approve(); const friend = await f.maker();
  const roundDb = pool();
  await roundDb.query("set lock_timeout='1s'");
  const voiding = await db.connect();
  try {
    await voiding.query("begin");
    await voiding.query("update referrals set state='void' where friend=$1", [friend]);
    await new Creators({ ...f.service.options, db: roundDb }).round();
    assert.equal((await db.query("select count(*)::int as n from creator_makers where friend=$1", [friend])).rows[0].n, 1);
    await voiding.query("commit");
  } finally { await voiding.query("rollback"); voiding.release(); }
  await f.service.round();
  assert.equal((await db.query("select count(*)::int as n from creator_makers where friend=$1", [friend])).rows[0].n, 1);
  assert.equal((await creatorRow(f.user)).active_until.getTime(), START.getTime() + CREATORS.weekDays * DAY);
});

test("makers are recorded once without changing dates, allowances or sending a creator DM", async () => {
  const f = await fixture(); await f.approve();
  await f.maker();
  await Promise.all([f.service.round(), new Creators(f.service.options).round()]);
  await f.maker(); await f.maker(); await f.service.round();
  assert.equal((await creatorRow(f.user)).active_until.getTime(), START.getTime() + CREATORS.weekDays * DAY);
  assert.equal((await f.service.status(f.user)).stats.makers, 3);
  assert.equal(takeLimitHits().length, 0);
  await f.service.extend(f.user, { days: 100, author: "Miguel" });
  const extended = (await creatorRow(f.user)).active_until.getTime();
  await f.maker(); await f.service.round();
  assert.equal((await creatorRow(f.user)).active_until.getTime(), extended);
  assert.equal(f.messages.length, 1, "only the approval DM");
});

test("void and pre-application referrals do not count; old invite links do; young Discord accounts stay uncounted", async () => {
  const f = await fixture(); await f.approve();
  const old = await f.maker({ claimed: new Date(START.getTime() - 1) }), voided = await f.maker({ state: "void" });
  const young = await f.maker({ age: CREATORS.makerAccountAgeDays - 1 });
  const enough = await f.maker({ age: CREATORS.makerAccountAgeDays, code: "OLDLINK" });
  await f.service.round();
  const rows = (await db.query("select friend,counted from creator_makers order by friend")).rows;
  assert.equal(rows.some(r => r.friend === old || r.friend === voided), false);
  assert.equal(rows.find(r => r.friend === young)?.counted, false); assert.equal(rows.find(r => r.friend === enough)?.counted, true);
  f.time(new Date(START.getTime() + 20 * DAY)); await f.service.round();
  assert.equal((await f.service.status(f.user)).stats.makers, 1);
});

test("expiry restores the owner's budget, and a video after expiry restores creator allowances", async () => {
  const f = await fixture();
  await db.query("update users set ai_daily_usd=2 where id=$1", [f.user]); await f.approve();
  f.time(new Date(START.getTime() + (CREATORS.weekDays + 1) * DAY)); await f.service.round();
  assert.equal((await f.service.status(f.user)).status, "ended"); assert.equal((await creatorRow(f.user)).limits_on, false);
  assert.deepEqual(camelRun.endUser(f.user).allowances, { "bot:*": 2_000_000 });
  assert.equal(await f.referrals.isCreatorCode("SKY"), true);
  await f.maker(); await f.service.round();
  assert.equal((await creatorRow(f.user)).limits_on, false, "makers do not restart limits");
  await expectError(f.apply(), "already_applied", 409);
  await f.service.addVideo(f.user, "https://youtu.be/returned");
  assert.equal((await creatorRow(f.user)).limits_on, true);
  assert.deepEqual(camelRun.endUser(f.user).allowances, { builder: 5_000_000, "bot:*": 5_000_000 });
  assert.equal((await creatorRow(f.user)).active_until.getTime(), START.getTime() + (2 * CREATORS.weekDays + 1) * DAY);
});

test("a creator gets the greatest allowance, a team budget stays in place otherwise; startup reapplies creators and botDailyUsd agrees", async () => {
  const f = await fixture(); await f.approve(); const live = await bot(f.user);
  assert.equal(await botDailyUsd(db, live, 1), CREATORS.botDailyUsd);
  await db.query("update users set ai_daily_usd=8 where id=$1", [f.user]); await credits.applyAllowances(f.user, START);
  assert.equal(await botDailyUsd(db, live, 1), 8);
  assert.equal(camelRun.endUser(f.user).allowances["bot:*"], 8_000_000);
  const high = new EndUserCredits({ ...credits.options, builderDailyUsd: 50, botDailyUsd: 10 });
  await high.applyAllowances(f.user, START); assert.deepEqual(camelRun.endUser(f.user).allowances, {});
  assert.equal(await botDailyUsd(db, live, 10), 10);
  await db.query("update users set ai_daily_usd=null where id=$1", [f.user]); await credits.configure();
  assert.equal(camelRun.endUser(f.user).allowances.builder, 5_000_000);
  await f.service.remove(f.user, { author: "Miguel", reason: "operator request" });
  assert.equal(await botDailyUsd(db, live, 1), 1); assert.deepEqual(camelRun.endUser(f.user).allowances, {});
  // Not a creator now: the team's budget replaces everyone's, even a lower one.
  await db.query("update users set ai_daily_usd=0.5 where id=$1", [f.user]); await credits.applyAllowances(f.user, START);
  assert.equal(await botDailyUsd(db, live, 1), 0.5); assert.equal(camelRun.endUser(f.user).allowances["bot:*"], 500_000);
  await db.query("update users set ai_daily_usd=null where id=$1", [f.user]); await credits.applyAllowances(f.user, START);
  assert.equal(await f.referrals.isCreatorCode("SKY"), false); assert.equal(await f.referrals.lookup("SKY"), null);
  await expectError(f.apply(), "creator_removed", 403);
  await f.service.approve(f.user, { author: "Miguel" }); assert.equal((await creatorRow(f.user)).limits_on, true);
});

test("typed codes enforce age on both sides of fourteen days, attribution, own accounts and coverage", async () => {
  const f = await fixture(); await f.approve();
  const before = await person({ created: new Date(START.getTime() - CREATORS.codeWindowDays * DAY + 1) });
  assert.deepEqual(await f.referrals.redeemCreatorCode(before, "sky"), { credits: REFERRAL_CREDITS, waiting: false });
  for (const past of [0, 1]) {
    const old = await person({ created: new Date(START.getTime() - CREATORS.codeWindowDays * DAY - past) });
    await expectError(f.referrals.redeemCreatorCode(old, "SKY"), "code_new_accounts", 409);
  }
  await expectError(f.referrals.redeemCreatorCode(before, "SKY"), "code_already_referred", 409);
  await expectError(f.referrals.redeemCreatorCode(f.user, "SKY"), "own_code", 409);
  const same = await person(); await db.query("update users set contact_email='s.k.y+tag@gmail.com',contact_email_verified_at=now() where id=$1", [f.user]);
  await db.query("update users set email='sky@googlemail.com' where id=$1", [same]);
  await expectError(f.referrals.redeemCreatorCode(same, "SKY"), "own_code", 409);
  await db.query("update users set email=null,contact_email='sky+other@gmail.com',contact_email_verified_at=now() where id=$1", [same]);
  await expectError(f.referrals.redeemCreatorCode(same, "SKY"), "own_code", 409);
  const off = new Referrals({ ...f.referrals.options, mode: "off" });
  await expectError(off.redeemCreatorCode(await person(), "SKY"), "unknown_code", 404);
  await expectError(f.referrals.redeemCreatorCode(await person(), "UNKNOWN"), "unknown_code", 404);
});

test("creator links and typed codes keep working after the creator deletes their only bot", async () => {
  const f = await fixture(); await f.approve();
  const invite = await f.referrals.codeFor(f.user);
  await db.query("delete from app_bots where owner=$1", [f.user]);
  assert.equal(await f.referrals.eligible(f.user), false);
  assert.deepEqual(await f.referrals.lookup("SKY", { count: true }), { referrer: { id: f.user, name: "Sky" }, creator: true });
  assert.equal((await creatorRow(f.user)).views, 1);
  const linked = await person();
  await f.referrals.claim({ friend: linked, code: "SKY", isNew: true, email: null, verifiedEmail: false });
  const typed = await person();
  assert.deepEqual(await f.referrals.redeemCreatorCode(typed, "SKY"), { credits: REFERRAL_CREDITS, waiting: false });
  for (const friend of [linked, typed]) {
    assert.equal((await db.query("select referrer from referrals where friend=$1", [friend])).rows[0].referrer, f.user);
    assert.equal(camelRun.endUser(friend).balance, microOfCredits(REFERRAL_CREDITS));
  }
  assert.equal(await f.referrals.lookup(invite!), null, "normal invite codes still need a live bot");
  const refused = await person();
  await f.referrals.claim({ friend: refused, code: invite!, isNew: true, email: null, verifiedEmail: false });
  assert.equal((await db.query("select 1 from referrals where friend=$1", [refused])).rowCount, 0);
});

test("link and typed claims pay the friend once; failed typed payments return waiting and retry", async () => {
  const f = await fixture(); await f.approve(); const friend = await person();
  await Promise.allSettled([
    f.referrals.claim({ friend, code: "SKY", isNew: true, email: null, verifiedEmail: false }),
    f.referrals.redeemCreatorCode(friend, "SKY"),
  ]);
  await f.referrals.round();
  assert.equal(camelRun.endUser(friend).balance, microOfCredits(REFERRAL_CREDITS));
  assert.equal(camelRun.endUser(friend).ledger.filter(e => e.kind === "grant").length, 1);
  const waiting = await person();
  const fail = new Referrals({ ...f.referrals.options, credits: { grant: async () => { throw new Error("offline"); } } as unknown as EndUserCredits });
  assert.deepEqual(await fail.redeemCreatorCode(waiting, "SKY"), { credits: REFERRAL_CREDITS, waiting: true });
  await f.referrals.round(); assert.equal(camelRun.endUser(waiting).balance, microOfCredits(REFERRAL_CREDITS));
  assert.equal((await f.referrals.summary(f.user, "https://bots.example")).link, "https://bots.example/r/SKY");
  await f.referrals.lookup("SKY"); assert.equal((await creatorRow(f.user)).views, 0);
  await f.referrals.lookup("SKY", { count: true }); assert.equal((await creatorRow(f.user)).views, 1);
});

test("creator announcements are first, only for eligible people without a row, and stop at their end", async () => {
  const f = await fixture();
  assert.equal((await announcements(db, f.user))[0], CREATOR_ANNOUNCEMENT);
  const two = await person({ days: 2, live: true }); assert.equal((await announcements(db, two)).includes(CREATOR_ANNOUNCEMENT), false);
  await f.apply(); assert.equal((await announcements(db, f.user)).includes(CREATOR_ANNOUNCEMENT), false);
  await f.service.decline(f.user, { author: "Miguel" }); assert.equal((await announcements(db, f.user)).includes(CREATOR_ANNOUNCEMENT), false);
  const facts = { liveBot: true, voiceBot: false, creatorOffer: true, closed: [] };
  assert.equal(announcementsFor(facts, Date.parse("2027-03-01T00:00:00Z")).includes(CREATOR_ANNOUNCEMENT), false);
});

test("ending and ended notices claim before send, honour opt-out and follow each week's date", async () => {
  const f = await fixture(); await f.approve();
  assert.equal(CREATORS.endingNoticeDays, 2);
  f.time(new Date(START.getTime() + (CREATORS.weekDays - 2) * DAY - 1)); await f.service.round();
  assert.equal(f.messages.length, 1);
  f.time(new Date(START.getTime() + (CREATORS.weekDays - 2) * DAY));
  await Promise.all([f.service.round(), new Creators(f.service.options).round()]);
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.ending(new Date(START.getTime() + CREATORS.weekDays * DAY), "https://bots.example/creators"));
  assert.equal(f.messages.filter(m => m.text.includes("end on")).length, 1);
  f.time(new Date(START.getTime() + CREATORS.weekDays * DAY)); await f.service.round(); await f.service.round();
  assert.equal(f.messages.filter(m => m.text.includes("ended today")).length, 1);
  await f.service.addVideo(f.user, "https://youtu.be/week-two");
  f.time(new Date(START.getTime() + (2 * CREATORS.weekDays - 2) * DAY)); await f.service.round(); await f.service.round();
  assert.equal(f.messages.filter(m => m.text.includes("end on")).length, 2);
  await db.query("update users set notify_referrals=false where id=$1", [f.user]);
  f.time(new Date(START.getTime() + 2 * CREATORS.weekDays * DAY)); await f.service.round();
  await f.service.addVideo(f.user, "https://youtu.be/week-three");
  f.time(new Date(START.getTime() + (3 * CREATORS.weekDays - 2) * DAY)); await f.service.round();
  await db.query("update users set notify_referrals=true where id=$1", [f.user]); await f.service.round();
  assert.equal(f.messages.filter(m => m.text.includes("ended today")).length, 1);
  assert.equal(f.messages.filter(m => m.text.includes("end on")).length, 2);
  let attempts = 0;
  f.service.options.notices!.dm = async () => { attempts++; throw new Error("DM closed"); };
  f.time(new Date(START.getTime() + 3 * CREATORS.weekDays * DAY)); await f.service.round(); await f.service.round(); assert.equal(attempts, 1);
  await f.service.addVideo(f.user, "https://youtu.be/week-four");
  const until = (await creatorRow(f.user)).active_until;
  f.time(new Date(until.getTime() - CREATORS.endingNoticeDays * DAY)); await f.service.round(); await f.service.round(); assert.equal(attempts, 2);
  f.time(until); await f.service.round(); await f.service.round(); assert.equal(attempts, 3);
});

test("off and uncovered rounds leave days, allowances and notices alone", async () => {
  const f = await fixture(); await f.approve(); await f.maker();
  f.time(new Date(START.getTime() + 100 * DAY));
  for (const mode of ["off", "team"] as const) await new Creators({ ...f.service.options, mode }).round();
  assert.equal((await db.query("select * from creator_makers")).rowCount, 0);
  assert.equal((await creatorRow(f.user)).limits_on, true); assert.equal(f.messages.length, 1);
  await db.query("update creators set active_until=now()-interval '1 day' where user_id=$1", [f.user]);
  await new EndUserCredits({ ...credits.options, creatorCovered: () => false }).configure();
  assert.equal(camelRun.endUser(f.user).allowances.builder, 5_000_000);
  await credits.configure(); assert.deepEqual(camelRun.endUser(f.user).allowances, {});
});

test("report reuses all three spend sources, keeps team, reports flags and excludes void or old signups", async () => {
  const f = await fixture(); await f.approve();
  for (let i = 0; i < 5; i++) await f.maker();
  await f.maker({ state: "void" }); await f.maker({ claimed: new Date(START.getTime() - 1) });
  await f.service.round();
  const pending = await person({ days: 3, live: true }); await f.service.apply(pending, { ...input, code: "PENDING", videoUrl: "https://youtu.be/pending" });
  const botId = (await db.query("select bot from app_bots where owner=$1", [f.user])).rows[0].bot;
  await db.query("insert into builder_spend_daily(owner,day,agent,usd,source) values($1,$2,'agent',2,'limit')", [f.user, START]);
  await db.query("insert into builder_preview_spend(owner,day,usd) values($1,$2,3)", [f.user, START]);
  await db.query("insert into bot_ai_spend(bot,day,usd) values($1,$2,4)", [botId, START]);
  await db.query("insert into builder_spend_daily(owner,day,agent,usd,source) values($1,$2,'pending-agent',10,'limit')", [pending, START]);
  const report = await creatorsReport(db, [f.user], START);
  assert.equal(report.pending[0].id, pending); assert.equal(report.pending[0].active_days, 3);
  assert.equal(report.summary.ai_usd_30d, 9); assert.equal(report.summary.makers_30d, 5); assert.equal(report.summary.usd_per_maker_30d, 1.8);
  assert.equal(report.creators[0].signups, 5); assert.deepEqual(report.creators[0].flags, ["idle_friends", "team"]);
  const tool = opsTools(db, []).find(t => t.name === "creators")!;
  assert.ok(READ_TOKEN_EXCLUDED.includes(tool.name)); assert.equal((await tool.run(tool.input.parse({})) as Awaited<ReturnType<typeof creatorsReport>>).summary.active, 1);
});

function apiFor(f: Awaited<ReturnType<typeof fixture>>, auth = new Auth({ db, creators: f.service, referrals: f.referrals, publicUrl: "https://bots.example", clientId: "1", clientSecret: "test", sessionSecret: "test".repeat(8) })) {
  let user: string | null = f.user;
  const handle = createApi({ auth: { session: async () => user ? { user: { id: user, name: "Miguel", avatarUrl: null } } : null,
    account: (id: string) => auth.account(id), start: auth.start.bind(auth), startCookie: auth.startCookie.bind(auth) },
    bots: {}, ideas: {}, directory: {}, creators: f.service, referrals: f.referrals, ops: { db, team: [f.user] },
    publicUrl: "https://bots.example", discord: { clientId: "1", clientSecret: "test" },
  } as unknown as ApiConfig);
  return { auth, signIn: (id: string | null) => { user = id; }, call: async (path: string, input?: unknown, method = input === undefined ? "GET" : "POST") => (await handle(new Request(`https://bots.example${path}`, {
    method, headers: method === "GET" ? {} : { "x-requested-with": "fetch" }, ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  })))! };
}

test("a failed creator-code lookup still redirects to Discord and saves referral signup attribution", async t => {
  const f = await fixture(); await f.approve();
  const discord = await new FakeRest().start(); t.after(() => discord.stop());
  const friend = snowflake(100), logs: string[] = [];
  discord.handler = req => {
    if (req.path === "/oauth2/token") return { body: { access_token: "test-access", expires_in: 3600 } };
    if (req.path === "/users/@me") return { body: { id: friend, username: "new-maker", global_name: "New maker", avatar: null } };
    if (req.path === "/users/@me/guilds") return { body: [] };
    throw new Error(`Unexpected Discord request: ${req.path}`);
  };
  const lookup = t.mock.method(f.referrals, "isCreatorCode", async () => { throw new Error("lookup offline"); });
  t.mock.method(console, "error", (line: string) => { logs.push(line); });
  const api = apiFor(f, new Auth({ db, creators: f.service, referrals: f.referrals, apiBase: discord.url,
    publicUrl: "https://bots.example", clientId: "1", clientSecret: "test", sessionSecret: "test".repeat(8) }));
  api.signIn(null);
  const response = await api.call("/auth/discord?referral=SKY");
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get("location")!);
  assert.equal(location.origin, "https://discord.com"); assert.equal(location.pathname, "/oauth2/authorize");
  assert.equal(lookup.mock.callCount(), 1);
  assert.ok(logs.some(line => JSON.parse(line).type === "creator_code_lookup_failed"));
  const callback = new URL(`https://bots.example/auth/discord/callback?state=${location.searchParams.get("state")}&code=test-code`);
  const finished = await api.auth.finish(callback, new Request(callback, {
    headers: { cookie: response.headers.getSetCookie().map(line => line.split(";")[0]).join("; ") },
  }));
  assert.equal(finished.held, false);
  if (finished.held) throw new Error("Expected sign-in in the same browser");
  await finished.signupContext;
  assert.equal((await db.query("select signup_ref from users where id=$1", [friend])).rows[0].signup_ref, "referral");
});

test("typed creator codes redeem with credit rewards off", async () => {
  const f = await fixture(); await f.approve(); const api = apiFor(f), friend = await person();
  api.signIn(friend);
  const response = await api.call("/api/rewards/redeem", { code: "SKY" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { credits: REFERRAL_CREDITS, waiting: false });
  assert.equal(camelRun.endUser(friend).balance, microOfCredits(REFERRAL_CREDITS));
});

test("code check API requires sign-in and limits each user to thirty checks separately from applications", async t => {
  t.mock.method(Date, "now", () => START.getTime());
  const f = await fixture(), api = apiFor(f);
  api.signIn(null);
  assert.equal((await api.call("/api/creators/code?code=SKY")).status, 401);
  api.signIn(f.user);
  for (let i = 0; i < 30; i++) {
    const response = await api.call("/api/creators/code?code=sky");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { code: "SKY", available: true, reason: null, suggestion: null });
  }
  const limited = await api.call("/api/creators/code?code=SKY");
  assert.equal(limited.status, 429); assert.ok(limited.headers.get("retry-after"));
  assert.equal((await limited.json()).error.code, "rate_limited");
  assert.deepEqual(takeLimitHits(), [{ limit: "creator_code_checks", bot: null, owner: f.user, value: 30, n: 1 }]);
  assert.equal((await api.call("/api/creators/apply", input)).status, 200);
  api.signIn(await person());
  const taken = await api.call("/api/creators/code?code=SKY");
  assert.equal(taken.status, 200);
  assert.deepEqual(await taken.json(), { code: "SKY", available: false, reason: "taken", suggestion: "SKY1" });
  f.service.options.mode = "off";
  assert.equal((await api.call("/api/creators/code?code=NEW")).status, 403);
});

test("API contract: creator state is optional on me, application rate, team writes, invite views and typed routing", async () => {
  const f = await fixture(), api = apiFor(f);
  assert.equal((await (await api.call("/api/me")).json()).creator, "offer");
  assert.equal((await (await api.call("/api/creators/me")).json()).status, "offer");
  api.signIn(null); assert.equal((await api.call("/api/creators/me")).status, 401);
  const locked = await person(); api.signIn(locked);
  assert.equal("creator" in await (await api.call("/api/me")).json(), false);
  assert.equal((await api.call(`/api/ops/creators/${f.user}`, { action: "approve" })).status, 403);
  api.signIn(f.user);
  assert.equal((await api.call("/api/creators/apply", input)).status, 200);
  assert.equal((await api.call(`/api/ops/creators/${f.user}`, { action: "approve" })).status, 200);
  assert.equal((await creatorRow(f.user)).decided_by, "Miguel");
  const invite = await (await api.call("/api/referrals/invite/SKY")).json(); assert.equal(invite.creator, true); assert.equal((await creatorRow(f.user)).views, 1);
  assert.equal((await api.call("/api/ops/creators")).status, 200);
  api.signIn(await person()); assert.equal((await api.call("/api/rewards/redeem", { code: "SKY" })).status, 200);
  api.signIn(f.user);
  for (let i = 1; i < 10; i++) assert.equal((await api.call("/api/creators/apply", input)).status, 409);
  const limited = await api.call("/api/creators/apply", input); assert.equal(limited.status, 429); assert.ok(limited.headers.get("retry-after"));
  const signIn = new URL(await api.auth.start(undefined, { prompt: null, ref: "outside", referral: "SKY" }));
  assert.equal((await db.query("select idea_ref from oauth_states where state=$1", [signIn.searchParams.get("state")])).rows[0].idea_ref, "creator");
});

test("team emails are escaped, failures never undo applications; builder wording limits unsolicited offers", async () => {
  const f = await fixture({ onApplied: async () => { throw new Error("email offline"); } });
  assert.equal((await f.apply()).status, "pending");
  const email = creatorApplicationEmail({ ...input, name: "Sky\r\n<header>" }, "https://bots.example");
  assert.equal(email.subject, "New creator application: Sky <header>"); assert.ok(email.text.includes("https://bots.example/ops?tab=creators"));
  assert.ok(!email.html.includes("<header>"));
  const note = creditsNote("app", { builderUsd: 1, botUsd: 1 }, true, true);
  assert.ok(note.includes(`${CREATOR_DAILY_CREDITS} credits a day`)); assert.ok(note.includes("Don't bring it up."));
  assert.ok(!creditsNote("app", { builderUsd: 1, botUsd: 1 }, true).includes("creator"));
});

test("a creator can keep using the builder past the standard dollar without an agent limit", async () => {
  const f = await fixture(); await f.approve();
  const builder = new Builder({ db, auth: null as never, bots: {} as never, credits,
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch }, publicUrl: "https://bots.example", limits: { dailyUsd: 1 } });
  const agent = await builder.ensureAgent(f.user);
  assert.equal(camelRun.agents.get(userAgentKey("https://bots.example", f.user))!.spendLimit, undefined);
  camelRun.endUser(f.user).spent.builder = 2_000_000;
  assert.equal(await builder.admit(f.user, agent, "web", false), null);
  assert.equal((await builder.budget(f.user)).dailyUsd, CREATORS.builderDailyUsd);
  assert.equal(Number((await db.query("select spend_usd from builder_agents where owner=$1", [f.user])).rows[0].spend_usd), CREATORS.builderDailyUsd);
  camelRun.endUser(f.user).spent.builder = CREATORS.builderDailyUsd * 1e6;
  assert.equal((await builder.admit(f.user, agent, "web", false))?.credit, true);
});


test("operator budgets retain creator allowances, higher personal budgets and reset both buckets", async () => {
  const f = await fixture(); await f.approve();
  const handle = opsHandler({ db, token: "test-token", credits, aiDailyUsd: 1, creators: f.service });
  for (const [usd, daily] of [[2, 5], [8, 8], [null, 5]]) {
    const response = await handle(new Request("https://test/ops/budget", { method: "POST", headers: { authorization: "Bearer test-token" },
      body: JSON.stringify({ user: f.user, usd, author: "Miguel" }) }));
    assert.equal(response?.status, 200); assert.equal((await response!.json()).dailyUsd, daily);
    assert.deepEqual(camelRun.endUser(f.user).allowances, { builder: 5_000_000, "bot:*": daily! * 1e6 });
  }
  await f.service.remove(f.user, { author: "Miguel" });
  assert.deepEqual(camelRun.endUser(f.user).allowances, {});
});

test("operator budget reset records creator limits after a failed post, and a failed budget write rolls back", async t => {
  const f = await fixture();
  await db.query("update users set ai_daily_usd=2 where id=$1", [f.user]);
  let fail = true;
  const update = credits.endUsers.update.bind(credits.endUsers);
  t.mock.method(credits.endUsers, "update", async (...args: Parameters<typeof update>) => {
    if (fail) throw new Error("camelRun offline");
    return update(...args);
  });
  await f.approve();
  assert.equal((await creatorRow(f.user)).limits_on, false);
  assert.equal((await creatorRow(f.user)).limits_dirty, true);
  const handle = opsHandler({ db, token: "test-token", credits, aiDailyUsd: 1 });
  const budget = (usd: number | null) => handle(new Request("https://test/ops/budget", { method: "POST",
    headers: { authorization: "Bearer test-token" }, body: JSON.stringify({ user: f.user, usd, author: "Miguel" }) }));
  assert.equal((await budget(8))?.status, 502);
  assert.equal(Number((await db.query("select ai_daily_usd from users where id=$1", [f.user])).rows[0].ai_daily_usd), 2);
  assert.equal((await db.query("select 1 from ops_events where kind='ai_budget_set'")).rowCount, 0);
  fail = false;
  assert.equal((await budget(null))?.status, 200);
  assert.equal((await db.query("select ai_daily_usd from users where id=$1", [f.user])).rows[0].ai_daily_usd, null);
  assert.deepEqual((await db.query("select detail from ops_events where kind='ai_budget_set'")).rows[0].detail,
    { usd: null, before: 2, author: "Miguel" });
  assert.deepEqual(camelRun.endUser(f.user).allowances, { builder: 5_000_000, "bot:*": 5_000_000 });
  assert.equal((await creatorRow(f.user)).limits_on, true);
  assert.equal((await creatorRow(f.user)).limits_dirty, false);
  f.time(new Date(START.getTime() + (CREATORS.weekDays + 1) * DAY)); await f.service.round();
  assert.deepEqual(camelRun.endUser(f.user).allowances, {});
  assert.equal((await creatorRow(f.user)).limits_on, false);
});


test("preview turn budgets follow the creator builder allowance and preserve explicit caps", async () => {
  const f = await fixture(), botId = await bot(f.user);
  const agents = new BotAgents({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    versions: {} as never, node: "creator-test", dailyUsd: 1, previewDailyUsd: 1, runs: new PreviewRuns(db) });
  const event: BotEvent = { kind: "message", bot: botId, guild: "100000000000000001", channel: "200000000000000001",
    user: { id: f.user, name: "Sky" }, at: START.getTime(), message: { id: "300000000000000001", content: "hello", mentionsBot: true } };
  const send = async (maxUsd?: number) => {
    const { turn } = await agents.sendPreview({ bot: botId, manifest: { agents: { helper: { instructions: "Help." } } },
      preview: { owner: f.user, actor: "person", code: "draft", generation: 1 }, event, name: "helper", key: "test", text: "hello", options: { maxUsd } });
    const prompt = [...camelRun.agents.values()].flatMap(agent => agent.prompts).find(prompt => prompt.requestId === turn)!;
    await db.query("update bot_agent_turns set state='ended', ended_at=now() where id=$1", [turn]);
    return (prompt as unknown as { spendLimit: { usd: number } }).spendLimit.usd;
  };
  assert.equal(await send(), 0.25);
  await f.approve(); assert.equal(await send(), CREATORS.builderDailyUsd * 0.25);
  assert.equal(await send(0.1), 0.1);
  await db.query("update creators set active_until=now()-interval '1 day' where user_id=$1", [f.user]);
  assert.equal(await send(), 0.25);
});

test("video keys collapse alternate hosts, tracking, fragments, slashes and YouTube forms", () => {
  for (const url of ["https://youtu.be/AbC?si=share", "http://www.YouTube.com/watch/?v=AbC&utm_source=foo#comments",
    "https://m.youtube.com/shorts/AbC///?feature=share", "https://youtube.com/watch?v=AbC&list=123"]) {
    assert.equal(creatorVideoKey(url), "youtube.com/watch?v=AbC");
  }
  assert.equal(creatorVideoKey("https://WWW.Example.org/Video///?v=gone&utm_source=x#fragment"), "example.org/Video");
  assert.equal(creatorVideoKey("http://m.example.org/?a=1"), "example.org");
  assert.equal(creatorVideoKey("https://youtube.com/@Sky/?v=ignored"), "youtube.com/@Sky");
  assert.notEqual(creatorVideoKey("https://youtu.be/abc"), creatorVideoKey("https://youtu.be/AbC"));
});

test("approval records the application video once and starts one week from approval", async () => {
  const f = await fixture(); await f.apply();
  const now = new Date(START.getTime() + 2 * DAY); f.time(now);
  const status = await f.service.approve(f.user, { author: "Miguel" });
  assert.equal(status.activeUntil, new Date(now.getTime() + CREATORS.weekDays * DAY).toISOString());
  assert.equal(status.videoUrl, input.videoUrl);
  assert.deepEqual(status.videos, [{ id: status.videos[0].id, url: input.videoUrl, addedAt: now.toISOString(), rejected: false, reason: null }]);
  const video = (await db.query("select * from creator_videos where creator=$1", [f.user])).rows[0];
  assert.equal(video.url_key, "youtube.com/watch?v=camel");
  await f.service.remove(f.user, { author: "Miguel" });
  await f.service.approve(f.user, { author: "Miguel" });
  assert.equal((await db.query("select * from creator_videos where creator=$1", [f.user])).rowCount, 1);
});

test("new videos extend to a week from now without stacking or shortening an extension", async () => {
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + 3 * DAY));
  const first = await f.service.addVideo(f.user, "https://youtu.be/day-three");
  assert.equal(first.activeUntil, new Date(START.getTime() + 10 * DAY).toISOString());
  const second = await f.service.addVideo(f.user, "https://youtu.be/day-three-second");
  assert.equal(second.activeUntil, first.activeUntil);
  assert.deepEqual(second.videos.map(v => v.url), ["https://youtu.be/day-three-second", "https://youtu.be/day-three", input.videoUrl]);
  await f.service.extend(f.user, { days: 50, author: "Miguel" });
  const extended = (await creatorRow(f.user)).active_until.toISOString();
  assert.equal((await f.service.addVideo(f.user, "https://youtu.be/day-three-third")).activeUntil, extended);
  for (let i = 0; i < 10; i++) await f.service.addVideo(f.user, `https://example.org/video/${i}`);
  const status = await f.service.status(f.user);
  assert.equal(status.videos.length, 10); assert.equal(status.videos[0].url, "https://example.org/video/9");
  assert.equal((await db.query("select * from creator_videos where creator=$1", [f.user])).rowCount, 14);
});

test("adding a video after expiry reconciles committed active status immediately", async t => {
  const f = await fixture(); await f.approve();
  const now = new Date(START.getTime() + 9 * DAY); f.time(now); await f.service.round();
  assert.equal((await creatorRow(f.user)).limits_on, false);
  const apply = credits.applyAllowances.bind(credits);
  const called = t.mock.method(credits, "applyAllowances", async (user: string, at?: Date) => {
    const row = await creatorRow(user);
    assert.equal(row.status, "approved"); assert.ok(row.active_until > now);
    assert.equal((await db.query("select 1 from creator_videos where url_key='youtube.com/watch?v=back'")).rowCount, 1);
    return apply(user, at);
  });
  assert.equal((await f.service.addVideo(f.user, "https://youtu.be/back")).status, "approved");
  assert.equal(called.mock.callCount(), 1);
  assert.equal((await creatorRow(f.user)).limits_on, true);
});

test("videos must be new across creators, including rejected videos and equivalent links", async () => {
  const f = await fixture(); await f.approve();
  for (const url of ["https://youtu.be/camel", "https://m.youtube.com/shorts/camel/", "http://youtube.com/watch/?v=camel&utm_source=one#foo"])
    await expectError(f.service.addVideo(f.user, url), "video_used", 409);
  await expectError(f.service.addVideo(f.user, "oops"), "bad_video_url", 400);
  await expectError(f.service.addVideo(f.user, "https://example.org/" + "x".repeat(500)), "bad_video_url", 400);
  const other = await person({ days: 3, live: true });
  await expectError(f.service.apply(other, { ...input, code: "OTHER", videoUrl: "https://youtu.be/camel?si=x" }), "video_used", 409);
  await f.service.apply(other, { ...input, code: "OTHER", videoUrl: "https://example.org/other" });
  await f.service.approve(other, { author: "Miguel" });
  await expectError(f.service.addVideo(other, "https://youtu.be/camel"), "video_used", 409);
  await f.service.rejectVideo(f.user, { video: (await f.service.status(f.user)).videos[0].id, author: "Miguel" });
  await expectError(f.service.addVideo(other, "https://youtube.com/watch?v=camel"), "video_used", 409);
  const results = await Promise.allSettled([
    f.service.addVideo(f.user, "https://example.org/new/?tracking=1"), f.service.addVideo(other, "https://www.example.org/new"),
  ]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason.code, "video_used");
});

test("only approved creators can add videos, and only pending applications can be withdrawn", async () => {
  const f = await fixture();
  assert.deepEqual((await f.service.status(f.user)).videos, []);
  await expectError(f.service.addVideo(f.user, "https://youtu.be/new"), "creator_state", 409);
  await expectError(f.service.withdraw(f.user), "creator_state", 409);
  await f.apply();
  await expectError(f.service.addVideo(f.user, "https://youtu.be/new"), "creator_state", 409);
  assert.equal((await f.service.withdraw(f.user)).status, "offer");
  assert.equal(await creatorRow(f.user), undefined);
  await f.apply(); await f.service.decline(f.user, { author: "Miguel" });
  await expectError(f.service.withdraw(f.user), "creator_state", 409);
  await expectError(f.service.addVideo(f.user, "https://youtu.be/new"), "creator_state", 409);
  await f.service.approve(f.user, { author: "Miguel" });
  await expectError(f.service.withdraw(f.user), "creator_state", 409);
  await expectError(f.apply(), "already_applied", 409);
  await f.service.remove(f.user, { author: "Miguel" });
  await expectError(f.service.withdraw(f.user), "creator_state", 409);
  await expectError(f.service.addVideo(f.user, "https://youtu.be/new"), "creator_state", 409);
});

test("pending edits keep their queue date, refresh disclosure, check codes and send no second email", async () => {
  const f = await fixture(); await f.apply();
  const original = await creatorRow(f.user), other = await person();
  await db.query("insert into referral_codes(user_id,code) values($1,'TAKEN')", [other]);
  const now = new Date(START.getTime() + DAY); f.time(now);
  await expectError(f.service.apply(f.user, { ...input, code: "TAKEN" }), "code_taken", 409);
  await expectError(f.service.apply(f.user, { ...input, code: "CAMEL" }), "bad_code", 400);
  const edit = { ...input, code: "EDITED", socialUrl: "https://example.org/profile", videoUrl: "https://youtu.be/edited" };
  const status = await f.service.apply(f.user, edit);
  assert.equal(status.code, "EDITED"); assert.equal(status.socialUrl, edit.socialUrl); assert.equal(status.videoUrl, edit.videoUrl);
  assert.equal(status.appliedAt, original.applied_at.toISOString());
  assert.equal((await creatorRow(f.user)).disclosure_agreed_at.toISOString(), now.toISOString());
  assert.equal(f.applied.length, 1);
  await f.service.decline(f.user, { author: "Miguel" });
  const fresh = await f.service.apply(f.user, edit);
  assert.equal(fresh.appliedAt, now.toISOString()); assert.equal(f.applied.length, 2);
});

test("rejecting newest videos moves expiry back, records the decision and DMs despite opt-out", async () => {
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + 3 * DAY));
  const added = await f.service.addVideo(f.user, "https://youtu.be/newest");
  await db.query("update users set notify_referrals=false where id=$1", [f.user]);
  const video = added.videos[0];
  const status = await f.service.rejectVideo(f.user, { video: video.id, reason: "not_new", author: "Miguel" });
  assert.equal(status.activeUntil, new Date(START.getTime() + CREATORS.weekDays * DAY).toISOString());
  assert.equal(status.videos[0].rejected, true); assert.equal(status.videos[0].reason, "not_new");
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.videoRejected(video.url, "not_new", "https://bots.example/creators"));
  const row = (await db.query("select * from creator_videos where id=$1", [video.id])).rows[0];
  assert.equal(row.rejected_by, "Miguel"); assert.equal(row.rejected_at.getTime(), START.getTime() + 3 * DAY);
  const event = (await db.query("select subject,detail from ops_events where kind='creator_video_rejected'")).rows[0];
  assert.deepEqual(event, { subject: f.user, detail: { author: "Miguel", video: video.id, url: video.url, reason: "not_new", activeUntil: status.activeUntil } });
  await expectError(f.service.rejectVideo(f.user, { video: video.id, author: "Miguel" }), "creator_state", 409);
  const ended = await f.service.rejectVideo(f.user, { video: added.videos[1].id, author: "Miguel" });
  assert.equal(ended.activeUntil, new Date(START.getTime() + 3 * DAY).toISOString());
  assert.equal(ended.status, "ended"); assert.deepEqual(camelRun.endUser(f.user).allowances, {});
  assert.equal(ended.videos[1].reason, "other");
});

test("rejecting an old video does not shorten the current week and rejection never extends a date", async () => {
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + 3 * DAY));
  const status = await f.service.addVideo(f.user, "https://youtu.be/valid");
  assert.equal((await f.service.rejectVideo(f.user, { video: status.videos[1].id, author: "Miguel" })).activeUntil, status.activeUntil);
  await f.service.extend(f.user, { days: 30, author: "Miguel" });
  const extended = (await creatorRow(f.user)).active_until;
  const another = await f.service.addVideo(f.user, "https://youtu.be/another");
  const rejected = await f.service.rejectVideo(f.user, { video: another.videos[0].id, author: "Miguel" });
  assert.ok(Date.parse(rejected.activeUntil!) <= extended.getTime());
  assert.equal(rejected.activeUntil, status.activeUntil);
  // Even with no videos left, an already expired date must not move forward to now.
  f.time(new Date(START.getTime() + 20 * DAY));
  const last = await f.service.rejectVideo(f.user, { video: status.videos[0].id, author: "Miguel" });
  assert.equal(last.activeUntil, status.activeUntil);
});

test("video rejections reject wrong owners and unknown ids, validate reasons and keep removed status", async () => {
  const f = await fixture(); await f.approve();
  const video = (await f.service.status(f.user)).videos[0], other = await person({ days: 3, live: true });
  await f.service.apply(other, { ...input, code: "OTHER", videoUrl: "https://youtu.be/other" });
  await expectError(f.service.rejectVideo(other, { video: video.id, author: "Miguel" }), "creator_state", 409);
  await expectError(f.service.rejectVideo(f.user, { video: "9223372036854775807", author: "Miguel" }), "not_found", 404);
  await expectError(f.service.rejectVideo(f.user, { video: video.id, reason: "invalid" as never, author: "Miguel" }), "bad_reason", 400);
  assert.equal((await f.service.status(f.user)).videos[0].rejected, false);
  assert.equal((await db.query("select 1 from ops_events where kind='creator_video_rejected'")).rowCount, 0);
  await f.service.remove(f.user, { author: "Miguel" });
  assert.equal((await f.service.rejectVideo(f.user, { video: video.id, author: "Miguel" })).status, "removed");
});

test("video and withdrawal routes enforce auth, separate rates and team rejection for both ops APIs", async () => {
  const f = await fixture(), api = apiFor(f);
  api.signIn(null);
  assert.equal((await api.call("/api/creators/videos", { url: "https://youtu.be/new" })).status, 401);
  assert.equal((await api.call("/api/creators/apply", undefined, "DELETE")).status, 401);
  api.signIn(f.user);
  assert.equal((await api.call("/api/creators/apply", input)).status, 200);
  assert.equal((await api.call("/api/creators/apply", { ...input, code: "EDITED" })).status, 200);
  assert.equal((await (await api.call("/api/creators/apply", undefined, "DELETE")).json()).status, "offer");
  await f.approve();
  const response = await api.call("/api/creators/videos", { url: "https://youtu.be/api" });
  assert.equal(response.status, 200); const state = await response.json();
  api.signIn(await person());
  assert.equal((await api.call(`/api/ops/creators/${f.user}`, { action: "reject_video", video: state.videos[0].id })).status, 403);
  api.signIn(f.user);
  const rejected = await api.call(`/api/ops/creators/${f.user}`, { action: "reject_video", video: state.videos[0].id, reason: "not_new" });
  assert.equal(rejected.status, 200); assert.equal((await rejected.json()).videos[0].reason, "not_new");
  assert.equal((await api.call(`/api/ops/creators/${f.user}`, { action: "reject_video" })).status, 400);
  const ops = opsHandler({ db, token: "test-token", creators: f.service });
  const decision = await ops(new Request("https://test/ops/creators", { method: "POST", headers: { authorization: "Bearer test-token" },
    body: JSON.stringify({ user: f.user, action: "reject_video", video: state.videos[1].id, author: "Operator" }) }));
  assert.equal(decision?.status, 200); assert.equal((await decision!.json()).status, "ended");
  for (let i = 1; i < 10; i++) assert.equal((await api.call("/api/creators/videos", { url: "https://youtu.be/api" })).status, 409);
  const limited = await api.call("/api/creators/videos", { url: "https://youtu.be/api" });
  assert.equal(limited.status, 429); assert.ok(limited.headers.get("retry-after"));
  assert.ok(takeLimitHits().some(h => h.limit === "creator_videos"));
  assert.equal((await api.call("/api/creators/apply", input)).status, 409, "application rate is separate");
});

test("ops video counts exclude rejected videos and recent videos include all decisions in newest order", async () => {
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + DAY));
  const status = await f.service.addVideo(f.user, "https://youtu.be/report");
  await f.service.rejectVideo(f.user, { video: status.videos[0].id, author: "Miguel" });
  const report = await creatorsReport(db, [], new Date(START.getTime() + DAY));
  assert.equal(report.creators[0].videos, 1); assert.equal(report.creators[0].last_video_at, START.toISOString());
  assert.deepEqual(report.recent_videos.map(v => [v.url, v.rejected]), [["https://youtu.be/report", true], [input.videoUrl, false]]);
  assert.equal(report.recent_videos[0].creator, f.user); assert.equal(report.recent_videos[0].code, "SKY");
  assert.equal((await creatorsReport(db, [], new Date(START.getTime() + 16 * DAY))).recent_videos.length, 0);
  await db.query(`insert into creator_videos(creator,url,url_key,added_at)
    select $1, 'https://example.org/' || n, 'example.org/' || n, $2 from generate_series(1,205) n`, [f.user, START]);
  assert.equal((await creatorsReport(db, [], START)).recent_videos.length, 200);
});
