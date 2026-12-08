import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { AppDmsStopped } from "../src/discord/dm-stops.ts";
import { randomUUID } from "node:crypto";
import { Creators, type CreatorsOptions } from "../src/app/creators.ts";
import { creatorActiveSql, CREATOR_STATUS_SQL, dailyAllowanceSql } from "../src/app/creator-sql.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { BotAgents } from "../src/app/agents.ts";
import { PreviewRuns } from "../src/app/preview-runs.ts";
import type { BotEvent } from "../src/types.ts";
import { botDailyUsd } from "../src/app/ai.ts";
import { Referrals } from "../src/app/referrals.ts";
import { CREATORS, CREATOR_COPY, CREATOR_NOTE_MAX, DECLINE_REASONS, DECLINE_WORDS, VIDEO_REASONS, RESERVED_CREATOR_CODES, creatorVideoKey, discordProfileUrl } from "../src/shared/creators.ts";
import { REFERRAL_CREDITS } from "../src/shared/referral-copy.ts";
import { FREE_TIER } from "../src/shared/free-tier.ts";
import { CREATOR_ANNOUNCEMENT, CREATOR_ANNOUNCEMENT_ENDS, announcementsFor } from "../src/shared/announcements.ts";
import { announcements } from "../src/api/announcements.ts";
import { Auth } from "../src/api/auth.ts";
import { ApiError } from "../src/api/http.ts";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { creatorApplicationEmail, creatorVideoEmail } from "../src/api/help-emails.ts";
import { creatorsReport, compactCreatorsReport } from "../src/ops/creators-report.ts";
import { opsHandler } from "../src/ops/api.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { READ_TOKEN_EXCLUDED } from "../src/ops/read-tokens.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { microOfCredits } from "../src/app/credit-skus.ts";
import { Builder, creditsNote, userAgentKey } from "../src/api/builder.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest } from "./discord/fakes.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const { pool } = await testDatabase(), db = pool();
const camelRun = await fakeCamelRun();
after(() => camelRun.close());
const DAY = 86_400_000, START = new Date();
const credits = new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1 });
await credits.configure();
async function endUser(id: string) {
  const view = await credits.get(id, ["builder", "bot:x"]);
  const { rows: [acct] } = await db.query("select allowances, shared_allowances from end_users where tenant = $1 and id = $2", [credits.local.tenant, id]);
  const ledger = (await credits.ledger(id, { limit: 100 })).entries;
  return {
    balance: view.balance,
    allowances: (acct?.allowances ?? {}) as Record<string, number>,
    sharedAllowances: (acct?.shared_allowances ?? {}) as Record<string, number>,
    ledger,
  };
}
let sequence = 0;
const snowflake = (age: number) => String((BigInt(START.getTime() - age * DAY) - 1420070400000n) << 22n | BigInt(++sequence));
const input = { socialUrl: "https://www.tiktok.com/@sky", videoUrl: "https://www.youtube.com/watch?v=camel", code: "sky", disclosure: true };
const creatorRow = async (user: string) => (await db.query("select * from creators where user_id=$1", [user])).rows[0];
const expectError = (work: Promise<unknown>, code: string, status?: number) => assert.rejects(work, (error: unknown) => error instanceof ApiError && error.code === code && (!status || error.status === status));
beforeEach(async () => {
  await db.query("truncate users, app_bots, bot_versions, ops_events, reward_codes, end_users, end_user_ledger, end_user_lots, end_user_days cascade");
  takeLimitHits();
});
async function person(options: { age?: number; days?: number; live?: boolean; created?: Date; name?: string; username?: string } = {}) {
  const id = snowflake(options.age ?? 100);
  await db.query("insert into users(id,name,created_at,username) values($1,$2,$3,$4)", [id, options.name ?? "Sky", options.created ?? START, options.username ?? null]);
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
  const service = new Creators({ db, credits, mode: "on", team: [], now: () => now, fetch: async () => new Response(null, { status: 503 }),
    notices: { publicUrl: "https://bots.example", dm: async (user, text) => { messages.push({ user, text }); } },
    onApplied: async application => { applied.push(application.id); }, ...options });
  const referrals = new Referrals({ db, credits, mode: "on", team: [], monthlyUsd: 10000, now: () => now });
  const user = await person({ days: 3, live: true });
  const apply = () => service.apply(user, input);
  const approve = async () => { await apply(); await service.approve(user, { author: "Miguel" }); };
  const addApprovedVideo = async (url: string) => {
    const added = await service.addVideo(user, url);
    return service.approveVideo(user, { video: added.videos[0].id, author: "Miguel" });
  };
  const maker = async (changes: { age?: number; claimed?: Date; state?: string; code?: string } = {}) => {
    const friend = await person({ age: changes.age, live: true });
    await db.query("insert into referrals(friend,referrer,code,claimed_at,state,friend_deferred) values($1,$2,$3,$4,$5,false)", [friend, user, changes.code ?? "SKY", changes.claimed ?? now, changes.state ?? "qualified"]);
    return friend;
  };
  return { service, referrals, user, messages, applied, apply, approve, addApprovedVideo, maker, time: (value: Date) => { now = value; }, clock: () => now.getTime() };
}

test("offer needs a published bot and three active days; coverage hides it", async () => {
  const f = await fixture();
  const user = await person({ days: 2, live: true });
  assert.equal((await f.service.status(user)).status, "locked");
  await db.query("insert into user_days(owner,day) values($1,$2)", [user, new Date(START.getTime() - 2 * DAY)]);
  const offered = await f.service.status(user);
  assert.equal(offered.status, "offer"); assert.equal(offered.activeDays, 3); assert.equal(offered.freeAiMultiplier, CREATORS.freeAiMultiplier);
  assert.equal((await f.service.status(await person({ days: 3 }))).status, "locked");
  const off = new Creators({ ...f.service.options, mode: "off" });
  assert.equal((await off.status(user)).enabled, false); assert.equal((await off.status(user)).status, "locked");
  const team = new Creators({ ...f.service.options, mode: "team", team: [f.user] });
  assert.equal(team.covered(user), false); assert.equal(team.covered(f.user), true); assert.equal(team.covered("pw_test"), true);
  await expectError(team.apply(user, input), "not_eligible", 403);
});

test("the offer is a soft limit: someone sent to the page on their first day, with no bot, can apply", async () => {
  const f = await fixture();
  const user = await person({ days: 1 });
  assert.equal((await f.service.status(user)).status, "locked");
  assert.equal((await f.service.apply(user, input)).status, "pending");
  assert.deepEqual(f.applied, [user]);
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
  assert.equal(row.social_url, "https://www.tiktok.com/@sky"); assert.equal(row.video_url, "https://youtu.be/camel");
  await expectError(f.service.apply(f.user, { ...input, socialUrl: "@sky" }), "bad_social_url", 400);
  await f.service.approve(f.user, { author: "Miguel" });
  const status = await f.service.addVideo(f.user, "www.tiktok.com/@sky/video/2");
  assert.equal(status.videos[0].url, "https://www.tiktok.com/@sky/video/2");
  await f.service.approveVideo(f.user, { video: status.videos[0].id, author: "Miguel" });
  await expectError(f.service.addVideo(f.user, "https://www.youtube.com/watch?v=camel"), "video_used", 409);
});

test("concurrent applications cannot claim the same code, including reward code creation", async () => {
  const f = await fixture(), other = await person({ days: 3, live: true });
  const results = await Promise.allSettled([f.apply(), f.service.apply(other, input)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason.code, "code_taken");
  const ops = opsHandler({ db, token: "test-token", operator: tokenOperator("test-token"), creators: f.service });
  const res = await ops(new Request("https://test/ops/reward/code/new", { method: "POST", headers: { authorization: "Bearer test-token" }, body: JSON.stringify({ code: "SKY" }) }));
  assert.equal(res?.status, 409);
});

test("approval writes both allowances and decisions always DM; a failed allowance is retried in the round", async t => {
  const f = await fixture(); await f.apply();
  await db.query("update users set notify_referrals=false where id=$1", [f.user]);
  let fail = true;
  const update = credits.local.update.bind(credits.local);
  t.mock.method(credits.local, "update", async (...args: Parameters<typeof update>) => {
    if (fail) { fail = false; throw new Error("camelRun offline"); } return update(...args);
  });
  assert.equal((await f.service.approve(f.user, { author: "Miguel", code: "SKY2" })).status, "approved");
  assert.equal((await creatorRow(f.user)).limits_on, false); assert.equal(f.messages.length, 1);
  assert.equal((await creatorRow(f.user)).limits_dirty, true);
  await f.service.round();
  assert.deepEqual((await endUser(f.user)).allowances, { builder: (credits.options.builderDailyUsd * CREATORS.freeAiMultiplier) * 1e6 });
  assert.deepEqual((await endUser(f.user)).sharedAllowances, { "bot:*": (credits.options.botDailyUsd * CREATORS.freeAiMultiplier) * 1e6 });
  assert.equal((await creatorRow(f.user)).limits_on, true);
  assert.equal((await creatorRow(f.user)).limits_dirty, false);
  const event = (await db.query("select detail from ops_events where kind='creator_approved'")).rows[0];
  assert.equal(event.detail.author, "Miguel"); assert.equal(f.messages.length, 1);
  await expectError(f.service.approve(f.user, { author: "Miguel" }), "creator_state", 409);
});

test("a lost approval answer and failed removal leave a retry mark that clears both allowances", async t => {
  const f = await fixture();
  const update = credits.local.update.bind(credits.local);
  let applied = false;
  const lost = t.mock.method(credits.local, "update", async (...args: Parameters<typeof update>) => {
    assert.equal((await creatorRow(f.user)).limits_dirty, true, "the retry mark is already committed");
    if (applied) throw new Error("camelRun offline");
    await update(args[0], args[1]); applied = true;
    throw new Error("camelRun answer lost");
  });
  await f.approve();
  assert.deepEqual((await endUser(f.user)).allowances, { builder: 5_000_000 });
  assert.deepEqual((await endUser(f.user)).sharedAllowances, { "bot:*": 5_000_000 });
  assert.equal((await creatorRow(f.user)).limits_on, false);
  await f.service.remove(f.user, { author: "Miguel" });
  assert.equal((await creatorRow(f.user)).status, "removed");
  assert.equal((await creatorRow(f.user)).limits_dirty, true);
  lost.mock.restore();
  await f.service.round();
  assert.deepEqual((await endUser(f.user)).allowances, {});
  assert.deepEqual((await endUser(f.user)).sharedAllowances, {});
  assert.equal((await creatorRow(f.user)).limits_on, false);
  assert.equal((await creatorRow(f.user)).limits_dirty, false);
});

test("startup after expiry records limits off, so approving a video posts creator allowances again", async () => {
  const f = await fixture(); await f.approve();
  await db.query("update creators set active_until=$2 where user_id=$1", [f.user, new Date(START.getTime() - DAY)]);
  await credits.configure();
  assert.deepEqual((await endUser(f.user)).allowances, {});
  assert.equal((await creatorRow(f.user)).limits_on, false);
  assert.equal((await creatorRow(f.user)).limits_dirty, false);
  await f.addApprovedVideo("https://youtu.be/return");
  assert.deepEqual((await endUser(f.user)).allowances, { builder: 5_000_000 });
  assert.deepEqual((await endUser(f.user)).sharedAllowances, { "bot:*": 5_000_000 });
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

test("expiry restores the owner's budget, and approving a video after expiry restores creator allowances", async () => {
  const f = await fixture();
  await db.query("update users set ai_daily_usd=2 where id=$1", [f.user]); await f.approve();
  f.time(new Date(START.getTime() + (CREATORS.weekDays + 1) * DAY)); await f.service.round();
  assert.equal((await f.service.status(f.user)).status, "ended"); assert.equal((await creatorRow(f.user)).limits_on, false);
  assert.deepEqual((await endUser(f.user)).sharedAllowances, { "bot:*": 2_000_000 });
  assert.equal(await f.referrals.isCreatorCode("SKY"), true);
  await f.maker(); await f.service.round();
  assert.equal((await creatorRow(f.user)).limits_on, false, "makers do not restart limits");
  await expectError(f.apply(), "already_applied", 409);
  await f.addApprovedVideo("https://youtu.be/returned");
  assert.equal((await creatorRow(f.user)).limits_on, true);
  assert.deepEqual((await endUser(f.user)).allowances, { builder: 5_000_000 });
  assert.deepEqual((await endUser(f.user)).sharedAllowances, { "bot:*": 5_000_000 });
  assert.equal((await creatorRow(f.user)).active_until.getTime(), START.getTime() + (2 * CREATORS.weekDays + 1) * DAY);
});

test("a creator gets the greatest allowance, a team budget stays in place otherwise; startup reapplies creators and botDailyUsd agrees", async () => {
  const f = await fixture(); await f.approve(); const live = await bot(f.user);
  assert.equal(await botDailyUsd(db, live, 1), (credits.options.botDailyUsd * CREATORS.freeAiMultiplier));
  await db.query("update users set ai_daily_usd=8 where id=$1", [f.user]); await credits.applyAllowances(f.user, START);
  assert.equal(await botDailyUsd(db, live, 1), 8);
  assert.equal((await endUser(f.user)).sharedAllowances["bot:*"], 8_000_000);
  const high = new EndUserCredits({ ...credits.options, builderDailyUsd: 50, botDailyUsd: 10 });
  await high.applyAllowances(f.user, START); assert.deepEqual((await endUser(f.user)).allowances, { builder: 250_000_000 });
  assert.deepEqual((await endUser(f.user)).sharedAllowances, { "bot:*": 50_000_000 });
  assert.equal(await botDailyUsd(db, live, 10), 50);
  await db.query("update users set ai_daily_usd=null where id=$1", [f.user]); await credits.configure();
  assert.equal((await endUser(f.user)).allowances.builder, 5_000_000);
  await f.service.remove(f.user, { author: "Miguel", reason: "operator request" });
  assert.equal(await botDailyUsd(db, live, 1), 1); assert.deepEqual((await endUser(f.user)).allowances, {});
  // Not a creator now: the team's budget replaces everyone's, even a lower one.
  await db.query("update users set ai_daily_usd=0.5 where id=$1", [f.user]); await credits.applyAllowances(f.user, START);
  assert.equal(await botDailyUsd(db, live, 1), 0.5); assert.equal((await endUser(f.user)).sharedAllowances["bot:*"], 500_000);
  await db.query("update users set ai_daily_usd=null where id=$1", [f.user]); await credits.applyAllowances(f.user, START);
  assert.equal(await f.referrals.isCreatorCode("SKY"), false); assert.equal(await f.referrals.lookup("SKY"), null);
  await expectError(f.apply(), "creator_removed", 403);
  await expectError(f.service.approve(f.user, { author: "Miguel" }), "creator_state", 409);
});

test("typed codes enforce age on both sides of fourteen days, attribution, own accounts and coverage", async () => {
  const f = await fixture(); await f.approve();
  const before = await person({ created: new Date(START.getTime() - CREATORS.codeWindowDays * DAY + 1) });
  await messaged(before);
  assert.deepEqual(await f.referrals.redeemCreatorCode(before, "sky"), { credits: REFERRAL_CREDITS, waiting: false, pending: false });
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
  const linked = await person(); await messaged(linked);
  await f.referrals.claim({ friend: linked, code: "SKY", isNew: true, email: null, verifiedEmail: false });
  const typed = await person(); await messaged(typed);
  assert.deepEqual(await f.referrals.redeemCreatorCode(typed, "SKY"), { credits: REFERRAL_CREDITS, waiting: false, pending: false });
  for (const friend of [linked, typed]) {
    assert.equal((await db.query("select referrer from referrals where friend=$1", [friend])).rows[0].referrer, f.user);
    assert.equal((await endUser(friend)).balance, microOfCredits(REFERRAL_CREDITS));
  }
  assert.equal(await f.referrals.lookup(invite!), null, "normal invite codes still need a live bot");
  const refused = await person();
  await f.referrals.claim({ friend: refused, code: invite!, isNew: true, email: null, verifiedEmail: false });
  assert.equal((await db.query("select 1 from referrals where friend=$1", [refused])).rowCount, 0);
});

test("link and typed claims pay the friend once; failed typed payments return waiting and retry", async () => {
  const f = await fixture(); await f.approve(); const friend = await person(); await messaged(friend);
  await Promise.allSettled([
    f.referrals.claim({ friend, code: "SKY", isNew: true, email: null, verifiedEmail: false }),
    f.referrals.redeemCreatorCode(friend, "SKY"),
  ]);
  await f.referrals.round();
  assert.equal((await endUser(friend)).balance, microOfCredits(REFERRAL_CREDITS));
  assert.equal((await endUser(friend)).ledger.filter(e => e.kind === "grant").length, 1);
  const waiting = await person(); await messaged(waiting);
  const fail = new Referrals({ ...f.referrals.options, credits: { grant: async () => { throw new Error("offline"); } } as unknown as EndUserCredits });
  assert.deepEqual(await fail.redeemCreatorCode(waiting, "SKY"), { credits: REFERRAL_CREDITS, waiting: true, pending: false });
  await f.referrals.round(); assert.equal((await endUser(waiting)).balance, microOfCredits(REFERRAL_CREDITS));
  assert.equal((await f.referrals.summary(f.user, "https://bots.example")).link, "https://bots.example/r/SKY");
  await f.referrals.lookup("SKY"); assert.equal((await creatorRow(f.user)).views, 0);
  await f.referrals.lookup("SKY", { count: true }); assert.equal((await creatorRow(f.user)).views, 1);
});

test("the creator announcement stops at its end (2026-11-30, with the plans launch)", () => {
  const facts = { liveBot: true, voiceBot: false, ownPage: false, webBefore: false, shown: [], creatorOffer: true, closed: [] };
  assert.equal(announcementsFor(facts, CREATOR_ANNOUNCEMENT_ENDS - 1)[0], CREATOR_ANNOUNCEMENT);
  assert.equal(announcementsFor(facts, CREATOR_ANNOUNCEMENT_ENDS).includes(CREATOR_ANNOUNCEMENT), false);
});

// /api/me answers at the node's own time: past the end, the creator announcement is never offered, and this skips.
test("creator announcements are first, only for eligible people without a row, and stop at their end", { skip: Date.now() >= CREATOR_ANNOUNCEMENT_ENDS ? "the creator announcement ended on 2026-11-30" : false }, async () => {
  const f = await fixture();
  assert.equal((await announcements(db, f.user))[0], CREATOR_ANNOUNCEMENT);
  const two = await person({ days: 2, live: true }); assert.equal((await announcements(db, two)).includes(CREATOR_ANNOUNCEMENT), false);
  await f.apply(); assert.equal((await announcements(db, f.user)).includes(CREATOR_ANNOUNCEMENT), false);
  await f.service.decline(f.user, { author: "Miguel" }); assert.equal((await announcements(db, f.user)).includes(CREATOR_ANNOUNCEMENT), false);
  const facts = { liveBot: true, voiceBot: false, ownPage: false, webBefore: false, shown: [], creatorOffer: true, closed: [] };
  assert.equal(announcementsFor(facts, Date.parse("2027-03-01T00:00:00Z")).includes(CREATOR_ANNOUNCEMENT), false);
});

test("a stopped creator approval takes effect and its DM is attempted once", async () => {
  const f = await fixture();
  let attempts = 0;
  f.service.options.notices!.dm = async () => {
    attempts++;
    throw new AppDmsStopped("camel", 40004, null);
  };
  await f.approve();
  await f.service.round();
  assert.equal((await creatorRow(f.user)).status, "approved");
  assert.equal(attempts, 1);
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
  assert.equal(f.messages.filter(m => m.text.includes("camelCreator role ended")).length, 1);
  await f.addApprovedVideo("https://youtu.be/week-two");
  f.time(new Date(START.getTime() + (2 * CREATORS.weekDays - 2) * DAY)); await f.service.round(); await f.service.round();
  assert.equal(f.messages.filter(m => m.text.includes("end on")).length, 2);
  await db.query("update users set notify_referrals=false where id=$1", [f.user]);
  f.time(new Date(START.getTime() + 2 * CREATORS.weekDays * DAY)); await f.service.round();
  await f.addApprovedVideo("https://youtu.be/week-three");
  f.time(new Date(START.getTime() + (3 * CREATORS.weekDays - 2) * DAY)); await f.service.round();
  await db.query("update users set notify_referrals=true where id=$1", [f.user]); await f.service.round();
  assert.equal(f.messages.filter(m => m.text.includes("camelCreator role ended")).length, 1);
  assert.equal(f.messages.filter(m => m.text.includes("end on")).length, 2);
  let attempts = 0;
  f.service.options.notices!.dm = async () => { attempts++; throw new Error("DM closed"); };
  f.time(new Date(START.getTime() + 3 * CREATORS.weekDays * DAY)); await f.service.round(); await f.service.round(); assert.equal(attempts, 1);
  await f.addApprovedVideo("https://youtu.be/week-four");
  const until = (await creatorRow(f.user)).active_until;
  f.time(new Date(until.getTime() - CREATORS.endingNoticeDays * DAY)); await f.service.round(); await f.service.round(); assert.equal(attempts, 3);
  f.time(until); await f.service.round(); await f.service.round(); assert.equal(attempts, 4);
});

test("off and uncovered rounds leave days, allowances and notices alone", async () => {
  const f = await fixture(); await f.approve(); await f.maker();
  f.time(new Date(START.getTime() + 100 * DAY));
  for (const mode of ["off", "team"] as const) await new Creators({ ...f.service.options, mode }).round();
  assert.equal((await db.query("select * from creator_makers")).rowCount, 0);
  assert.equal((await creatorRow(f.user)).limits_on, true); assert.equal(f.messages.length, 1);
  await db.query("update creators set active_until=now()-interval '1 day' where user_id=$1", [f.user]);
  await new EndUserCredits({ ...credits.options, creatorCovered: () => false }).configure();
  assert.equal((await endUser(f.user)).allowances.builder, 5_000_000);
  await credits.configure(); assert.deepEqual((await endUser(f.user)).allowances, {});
});

test("report reuses all three spend sources, keeps team, reports flags and excludes void or old signups", async () => {
  const f = await fixture(); await f.approve();
  for (let i = 0; i < 5; i++) await f.maker();
  await f.maker({ state: "void" }); await f.maker({ claimed: new Date(START.getTime() - 1) });
  await f.service.round();
  const pending = await person({ days: 3, live: true }); await f.service.apply(pending, { ...input, socialUrl: "https://www.tiktok.com/@pending", code: "PENDING", videoUrl: "https://youtu.be/pending" });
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
    publicUrl: "https://bots.example", discord: { clientId: "1", clientSecret: "test" }, now: f.clock,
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
  await messaged(friend); api.signIn(friend);
  const response = await api.call("/api/rewards/redeem", { code: "SKY" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { credits: REFERRAL_CREDITS, waiting: false, pending: false });
  assert.equal((await endUser(friend)).balance, microOfCredits(REFERRAL_CREDITS));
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

test("creator status without a configured creator service returns a valid disabled account with no profiles", async () => {
  const f = await fixture();
  const handle = createApi({ auth: { session: async () => ({ user: { id: f.user, name: "Sky", avatarUrl: null } }) },
    bots: {}, ideas: {}, directory: {}, publicUrl: "https://bots.example", discord: { clientId: "1", clientSecret: "test" },
  } as unknown as ApiConfig);
  const response = (await handle(new Request("https://bots.example/api/creators/me")))!;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { enabled: false, status: "locked", activeDays: 0, needDays: CREATORS.minActiveDays, live: false,
    code: null, link: null, socialUrl: null, videoUrl: null, appliedAt: null, activeUntil: null, declineReason: null, declineNote: null, suggestedCode: null,
    profiles: [], videos: [], stats: { views: 0, signups: 0, makers: 0 }, freeAiMultiplier: CREATORS.freeAiMultiplier });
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
  // The limit's minute is the API's clock (pinned here), not the wall clock, so these eleven share one minute.
  for (let i = 1; i < 10; i++) assert.equal((await api.call("/api/creators/apply", input)).status, 409);
  const limited = await api.call("/api/creators/apply", input); assert.equal(limited.status, 429); assert.ok(limited.headers.get("retry-after"));
  f.time(new Date(f.clock() + 60_000));
  assert.equal((await api.call("/api/creators/apply", input)).status, 409, "the next minute starts a new count");
  const signIn = new URL(await api.auth.start(undefined, { prompt: null, ref: "outside", referral: "SKY" }));
  assert.equal((await db.query("select idea_ref from oauth_states where state=$1", [signIn.searchParams.get("state")])).rows[0].idea_ref, "creator");
});

test("team emails are escaped, failures never undo applications; builder wording limits unsolicited offers", async () => {
  const f = await fixture({ onApplied: async () => { throw new Error("email offline"); } });
  assert.equal((await f.apply()).status, "pending");
  const email = creatorApplicationEmail({ ...input, id: f.user, username: "sky", name: "Sky\r\n<header>" }, "https://bots.example");
  assert.equal(email.subject, "New creator application: Sky <header>"); assert.ok(email.text.includes("https://bots.example/ops?tab=creators"));
  assert.ok(!email.html.includes("<header>"));
  const note = creditsNote("app", { builderUsd: 1, botUsd: 1 }, true, true);
  assert.ok(note.includes(`${CREATORS.freeAiMultiplier} times the free AI`)); assert.ok(note.includes("Don't bring it up."));
  assert.ok(!creditsNote("app", { builderUsd: 1, botUsd: 1 }, true).includes("creator"));
});

/** Builder.admit records spend asynchronously; wait for that write before the next test truncates its rows. */
async function waitForBuilderSpend(owner: string, agent: string, atLeastUsd: number) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { rows: [row] } = await db.query("select usd from builder_spend_daily where owner=$1 and agent=$2 and day=(now() at time zone 'utc')::date", [owner, agent]);
    if (row && Number(row.usd) >= atLeastUsd) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`Builder spend write for ${owner} did not reach $${atLeastUsd.toFixed(2)} before the test cleanup`);
}

test("a creator can keep using the builder past the standard dollar without an agent limit", async () => {
  const f = await fixture(); await f.approve();
  const builder = new Builder({ db, auth: null as never, bots: {} as never, credits,
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch }, publicUrl: "https://bots.example", limits: { dailyUsd: 1 } });
  const agent = await builder.ensureAgent(f.user);
  assert.equal(camelRun.agents.get(userAgentKey("https://bots.example", f.user))!.spendLimit, undefined);
  await credits.debit(f.user, "builder", 2, "creator-builder-spend-1");
  assert.equal(await builder.admit(f.user, agent, "web", false), null);
  await waitForBuilderSpend(f.user, agent, 2);
  assert.equal((await builder.budget(f.user)).dailyUsd, (credits.options.builderDailyUsd * CREATORS.freeAiMultiplier));
  assert.equal(Number((await db.query("select spend_usd from builder_agents where owner=$1", [f.user])).rows[0].spend_usd), (credits.options.builderDailyUsd * CREATORS.freeAiMultiplier));
  await credits.debit(f.user, "builder", (credits.options.builderDailyUsd * CREATORS.freeAiMultiplier) - 2, "creator-builder-spend-2");
  assert.equal((await builder.admit(f.user, agent, "web", false))?.credit, true);
  await waitForBuilderSpend(f.user, agent, (credits.options.builderDailyUsd * CREATORS.freeAiMultiplier));
});


test("operator budgets retain creator allowances, higher personal budgets and reset both buckets", async () => {
  const f = await fixture(); await f.approve();
  const handle = opsHandler({ db, token: "test-token", operator: tokenOperator("test-token"), credits, aiDailyUsd: 1, creators: f.service });
  for (const [usd, daily] of [[2, 5], [8, 8], [null, 5]]) {
    const response = await handle(new Request("https://test/ops/budget", { method: "POST", headers: { authorization: "Bearer test-token" },
      body: JSON.stringify({ user: f.user, usd, author: "Miguel" }) }));
    assert.equal(response?.status, 200); assert.equal((await response!.json()).dailyUsd, daily);
    assert.deepEqual((await endUser(f.user)).allowances, { builder: 5_000_000 });
    assert.deepEqual((await endUser(f.user)).sharedAllowances, { "bot:*": daily! * 1e6 });
  }
  await f.service.remove(f.user, { author: "Miguel" });
  assert.deepEqual((await endUser(f.user)).allowances, {});
});

test("the operator budget reports the monthly pool for free accounts, creators and paid plans", async () => {
  const monthly = new EndUserCredits({ ...credits.options, monthlyFreeTier: "on" });
  const f = await fixture({ credits: monthly });
  const handle = opsHandler({ db, token: "test-token", operator: tokenOperator("test-token"), credits: monthly, aiDailyUsd: 1 });
  const budget = async (usd?: number | null) => {
    const headers = { authorization: "Bearer test-token" };
    const response = usd === undefined
      ? await handle(new Request(`https://test/ops/budget/${f.user}`, { headers }))
      : await handle(new Request("https://test/ops/budget", { method: "POST", headers, body: JSON.stringify({ user: f.user, usd, author: "test" }) }));
    assert.equal(response?.status, 200);
    const body = await response!.json();
    assert.equal(body.period, "month");
    assert.equal(body.defaultUsd, FREE_TIER.monthlyUsd);
    assert.equal(body.dailyUsd, body.allowanceUsd);
    return body;
  };
  await db.query(`insert into end_user_days(tenant,end_user,day,bucket,allowance_spent)
    select $1, b.owner, (now() at time zone 'utc')::date + days, 'bot:' || b.bot, raw
    from app_bots b cross join (values (-1, 300000), (0, 50000)) spend(days,raw) where b.owner = $2`, [monthly.local.tenant, f.user]);
  const base = await budget();
  assert.deepEqual([base.ownUsd, base.plan, base.allowanceUsd, base.bots[0].spentTodayUsd], [null, null, FREE_TIER.monthlyUsd, 0.05]);
  const own = await budget(4);
  assert.deepEqual([own.ownUsd, own.allowanceUsd, own.credit.ownUsd], [4, 4, 4]);
  await f.approve();
  assert.equal((await budget()).allowanceUsd, 4);
  assert.equal((await budget(null)).allowanceUsd, FREE_TIER.monthlyUsd * FREE_TIER.creatorMultiplier);

  await db.query("insert into credit_purchases(entitlement,owner,sku,product,type) values ('budget-plan',$1,'sku','plan',8)", [f.user]);
  const paid = await budget(4);
  assert.deepEqual([paid.plan, paid.ownUsd, paid.allowanceUsd, paid.credit.ownUsd], ["plus", 4, 0, 0]);
  await db.query("update credit_purchases set product='pro' where entitlement='budget-plan'");
  assert.equal((await budget()).plan, "pro");
  await db.query("update credit_purchases set ended_at=now() where entitlement='budget-plan'");
  const ended = await budget();
  assert.deepEqual([ended.plan, ended.allowanceUsd], [null, 4]);
});

test("operator budget reset records creator limits after a failed post, and a failed budget write rolls back", async t => {
  const f = await fixture();
  await db.query("update users set ai_daily_usd=2 where id=$1", [f.user]);
  let fail = true;
  const update = credits.local.update.bind(credits.local);
  t.mock.method(credits.local, "update", async (...args: Parameters<typeof update>) => {
    if (fail) throw new Error("camelRun offline");
    return update(...args);
  });
  await f.approve();
  assert.equal((await creatorRow(f.user)).limits_on, false);
  assert.equal((await creatorRow(f.user)).limits_dirty, true);
  const handle = opsHandler({ db, token: "test-token", operator: tokenOperator("test-token"), credits, aiDailyUsd: 1 });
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
  assert.deepEqual((await endUser(f.user)).allowances, { builder: 5_000_000 });
  assert.deepEqual((await endUser(f.user)).sharedAllowances, { "bot:*": 5_000_000 });
  assert.equal((await creatorRow(f.user)).limits_on, true);
  assert.equal((await creatorRow(f.user)).limits_dirty, false);
  f.time(new Date(START.getTime() + (CREATORS.weekDays + 1) * DAY)); await f.service.round();
  assert.deepEqual((await endUser(f.user)).allowances, {});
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
  await f.approve(); assert.equal(await send(), (credits.options.builderDailyUsd * CREATORS.freeAiMultiplier) * 0.25);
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
  assert.deepEqual(status.videos, [{ id: status.videos[0].id, url: input.videoUrl, addedAt: now.toISOString(), rejected: false, state: "approved", note: null, reason: null, author: null, authorCheck: "unchecked", newProfile: null }]);
  const video = (await db.query("select * from creator_videos where creator=$1", [f.user])).rows[0];
  assert.equal(video.url_key, "youtube.com/watch?v=camel");
  assert.equal(video.approved_at.getTime(), now.getTime()); assert.equal(video.approved_by, "Miguel");
  await f.service.remove(f.user, { author: "Miguel" });
  const removed = await creatorRow(f.user), messages = f.messages.length;
  const events = (await db.query("select * from ops_events where subject=$1", [f.user])).rows;
  for (const work of [() => f.service.approve(f.user, { author: "Miguel" }), () => f.service.extend(f.user, { author: "Miguel", days: 7 })]) {
    await assert.rejects(work(), (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === "creator_state"
      && error.message === "Removed accounts can't be approved again.");
  }
  assert.deepEqual(await creatorRow(f.user), removed);
  assert.deepEqual((await f.service.status(f.user)).profiles, []);
  assert.equal(f.messages.length, messages);
  assert.deepEqual((await db.query("select * from ops_events where subject=$1", [f.user])).rows, events);
  assert.equal((await db.query("select * from creator_videos where creator=$1", [f.user])).rowCount, 1);
});

test("approving videos starts a week from approval without stacking or shortening an extension", async () => {
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + 3 * DAY));
  const added = await f.service.addVideo(f.user, "https://youtu.be/day-three");
  assert.equal(added.activeUntil, new Date(START.getTime() + 7 * DAY).toISOString());
  f.time(new Date(START.getTime() + 4 * DAY));
  const first = await f.service.approveVideo(f.user, { video: added.videos[0].id, author: "Miguel" });
  assert.equal(first.activeUntil, new Date(START.getTime() + 11 * DAY).toISOString());
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.videoApproved(new Date(first.activeUntil!), "https://bots.example/creators"));
  const second = await f.addApprovedVideo("https://youtu.be/day-four-second");
  assert.equal(second.activeUntil, first.activeUntil);
  assert.deepEqual(second.videos.map(v => v.url), ["https://youtu.be/day-four-second", "https://youtu.be/day-three", input.videoUrl]);
  await f.service.extend(f.user, { days: 50, author: "Miguel" });
  const extended = (await creatorRow(f.user)).active_until.toISOString();
  assert.equal((await f.addApprovedVideo("https://youtu.be/day-four-third")).activeUntil, extended);
  for (let i = 0; i < 10; i++) await f.addApprovedVideo(`https://example.org/video/${i}`);
  const status = await f.service.status(f.user);
  assert.equal(status.videos.length, 10); assert.equal(status.videos[0].url, "https://example.org/video/9");
  assert.equal((await db.query("select * from creator_videos where creator=$1", [f.user])).rowCount, 14);
});

test("approving a video after expiry reconciles committed active status immediately", async t => {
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
  const added = await f.service.addVideo(f.user, "https://youtu.be/back");
  assert.equal(added.status, "ended"); assert.equal(called.mock.callCount(), 0);
  assert.equal((await f.service.approveVideo(f.user, { video: added.videos[0].id, author: "Miguel" })).status, "approved");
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
  await f.service.apply(other, { ...input, socialUrl: "https://www.tiktok.com/@other", code: "OTHER", videoUrl: "https://example.org/other" });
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
  const added = await f.addApprovedVideo("https://youtu.be/newest");
  await db.query("update users set notify_referrals=false where id=$1", [f.user]);
  const video = added.videos[0];
  const status = await f.service.rejectVideo(f.user, { video: video.id, reason: "not_new", author: "Miguel" });
  assert.equal(status.activeUntil, new Date(START.getTime() + CREATORS.weekDays * DAY).toISOString());
  assert.equal(status.videos[0].rejected, true); assert.equal(status.videos[0].reason, "not_new");
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.videoRejected(video.url, "not_new", new Date(status.activeUntil!), "https://bots.example/creators"));
  const row = (await db.query("select * from creator_videos where id=$1", [video.id])).rows[0];
  assert.equal(row.rejected_by, "Miguel"); assert.equal(row.rejected_at.getTime(), START.getTime() + 3 * DAY);
  const event = (await db.query("select subject,detail from ops_events where kind='creator_video_rejected'")).rows[0];
  assert.deepEqual(event, { subject: f.user, detail: { author: "Miguel", video: video.id, url: video.url, reason: "not_new", note: null, freed_profile: null, activeUntil: status.activeUntil } });
  await expectError(f.service.rejectVideo(f.user, { video: video.id, author: "Miguel" }), "creator_state", 409);
  const ended = await f.service.rejectVideo(f.user, { video: added.videos[1].id, author: "Miguel" });
  assert.equal(ended.activeUntil, new Date(START.getTime() + 3 * DAY).toISOString());
  assert.equal(ended.status, "ended"); assert.deepEqual((await endUser(f.user)).allowances, {});
  assert.equal(ended.videos[1].reason, "other");
});

test("rejecting an old video does not shorten the current week and rejection never extends a date", async () => {
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + 3 * DAY));
  const status = await f.addApprovedVideo("https://youtu.be/valid");
  assert.equal((await f.service.rejectVideo(f.user, { video: status.videos[1].id, author: "Miguel" })).activeUntil, status.activeUntil);
  await f.service.extend(f.user, { days: 30, author: "Miguel" });
  const extended = (await creatorRow(f.user)).active_until;
  const another = await f.addApprovedVideo("https://youtu.be/another");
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
  await f.service.apply(other, { ...input, socialUrl: "https://www.tiktok.com/@other", code: "OTHER", videoUrl: "https://youtu.be/other" });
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
  const ops = opsHandler({ db, token: "test-token", operator: tokenOperator("test-token"), creators: f.service });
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
  assert.deepEqual(report.creators[0].history.map(h => [h.url, h.state, h.reason]), [["https://youtu.be/report", "rejected", "other"], [input.videoUrl, "approved", null]]);
  const later = await creatorsReport(db, [], new Date(START.getTime() + 16 * DAY));
  assert.equal(later.recent_videos.length, 0);
  assert.equal(later.creators[0].history.length, 2, "a creator's own history outlasts the 14-day list");
  await db.query(`insert into creator_videos(creator,url,url_key,added_at)
    select $1, 'https://example.org/' || n, 'example.org/' || n, $2 from generate_series(1,205) n`, [f.user, START]);
  const many = await creatorsReport(db, [], START);
  assert.equal(many.recent_videos.length, 200);
  assert.equal(many.creators[0].history.length, 5); assert.equal(many.creators[0].history[0].url, "https://youtu.be/report"); assert.equal(many.creators[0].history[1].url, "https://example.org/205");
});

test("profile claims accept one to three, collapse duplicates and blanks, and replace pending claims in order", async () => {
  const f = await fixture();
  const profiles = [{ platform: "youtube" as const, handle: "Sky" }, { platform: "tiktok" as const, handle: "@sky" }, { platform: "x" as const, handle: "sky" }];
  for (const length of [1, 2, 3]) {
    const status = await f.service.apply(f.user, { ...input, profiles: profiles.slice(0, length) });
    assert.deepEqual(status.profiles.map(p => [p.platform, p.handle]), profiles.slice(0, length).map(p => [p.platform, p.handle.replace(/^@/, "")]));
    assert.equal(status.socialUrl, "https://www.youtube.com/@Sky");
  }
  const deduped = await f.service.apply(f.user, { ...input, profiles: [...profiles, { platform: "other", handle: "youtube.com/@sky/?track=1" }, { platform: "x", handle: " " }] });
  assert.equal(deduped.profiles.length, 3);
  await expectError(f.service.apply(f.user, { ...input, profiles: [...profiles, { platform: "instagram", handle: "sky" }] }), "bad_profiles", 400);
  assert.ok(takeLimitHits().some(hit => hit.limit === "creator_profiles" && hit.value === 3));
  await expectError(f.service.apply(f.user, { ...input, profiles: [] }), "bad_profiles", 400);
  await expectError(f.service.apply(f.user, { ...input, profiles: [{ platform: "tiktok", handle: " " }] }), "bad_profiles", 400);
  await assert.rejects(f.service.apply(f.user, { ...input, profiles: [profiles[0], { platform: "other", handle: "bad" }] }),
    (error: unknown) => error instanceof ApiError && error.code === "bad_profile" && /profile 2/.test(error.message));
  assert.equal((await f.service.status(f.user)).profiles.length, 3, "failed edits keep the claims");
  const edited = await f.service.apply(f.user, { ...input, socialUrl: "invalid legacy link", profiles: [profiles[2]] });
  assert.deepEqual(edited.profiles, [{ platform: "x", handle: "sky", url: "https://x.com/sky" }]);
  assert.equal((await db.query("select count(*)::int as n from creator_profiles where user_id=$1", [f.user])).rows[0].n, 1);
});

test("claims belong to one user in any status; declining retains them and reapplying keeps one's own claims", async () => {
  const f = await fixture(), other = await person({ days: 3, live: true });
  const otherInput = { ...input, code: "OTHER", profiles: [{ platform: "tiktok" as const, handle: "SKY" }] };
  await f.apply();
  for (const status of ["pending", "declined", "approved"] as const) {
    if (status === "declined") await f.service.decline(f.user, { author: "Miguel" });
    if (status === "approved") { await f.apply(); await f.service.approve(f.user, { author: "Miguel" }); }
    await assert.rejects(f.service.apply(other, { ...otherInput, videoUrl: "https://example.org/other" }),
      (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === "profile_taken" && /@sky on TikTok.*Get help/.test(error.message));
  }
  await expectError(f.apply(), "already_applied", 409);
  f.time(new Date(START.getTime() + 8 * DAY));
  await expectError(f.apply(), "already_applied", 409);
});

test("concurrent profile claims with different codes have one winner", async () => {
  const f = await fixture(), other = await person({ days: 3, live: true });
  const results = await Promise.allSettled([f.apply(), f.service.apply(other, { ...input, code: "OTHER" })]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const error = (results.find(r => r.status === "rejected") as PromiseRejectedResult).reason;
  assert.equal(error.code, "profile_taken"); assert.equal(error.status, 409);
  assert.equal((await db.query("select * from creator_profiles")).rowCount, 1);
  assert.equal((await db.query("select * from creators")).rowCount, 1);
});

test("removal and withdrawal free profiles for someone else", async () => {
  const f = await fixture(), other = await person({ days: 3, live: true });
  await f.apply(); await f.service.withdraw(f.user);
  assert.deepEqual((await f.service.status(f.user)).profiles, []);
  await f.service.apply(other, { ...input, code: "OTHER" });
  await f.service.approve(other, { author: "Miguel" });
  await f.service.remove(other, { author: "Miguel" });
  assert.deepEqual((await f.service.status(other)).profiles, []);
  const state = await f.service.apply(f.user, { ...input, videoUrl: "https://example.org/new" });
  assert.equal(state.profiles[0].handle, "sky");
});

test("known link authors must match claims on applications and weekly videos and are reported", async () => {
  const f = await fixture({ fetch: async () => { throw new Error("link authors should not need fetch"); } });
  await expectError(f.service.apply(f.user, { ...input, videoUrl: "tiktok.com/@other/video/1" }), "video_not_yours", 400);
  assert.equal(await creatorRow(f.user), undefined);
  const applied = await f.service.apply(f.user, { ...input, videoUrl: "tiktok.com/@SKY/video/1" });
  assert.deepEqual(applied.profiles, [{ platform: "tiktok", handle: "sky", url: "https://www.tiktok.com/@sky" }]);
  assert.equal((await creatorRow(f.user)).video_author, "SKY"); assert.equal((await creatorRow(f.user)).video_check, "link");
  const pending = (await creatorsReport(db, [], START)).pending[0];
  assert.deepEqual(pending.profiles, applied.profiles); assert.equal(pending.video_author, "SKY"); assert.equal(pending.video_check, "link");
  const approved = await f.service.approve(f.user, { author: "Miguel" });
  assert.equal(approved.videos[0].author, "SKY"); assert.equal(approved.videos[0].authorCheck, "link");
  await expectError(f.service.addVideo(f.user, "tiktok.com/@other/video/2"), "video_new_profile", 409);
  assert.equal((await f.service.status(f.user)).activeUntil, approved.activeUntil);
  const added = await f.service.addVideo(f.user, "tiktok.com/@sky/video/2");
  assert.equal(added.videos[0].author, "sky"); assert.equal(added.videos[0].authorCheck, "link");
  const report = await creatorsReport(db, [], START);
  assert.deepEqual(report.creators[0].profiles, applied.profiles.map(p => ({ ...p, waiting: false })));
  assert.equal(report.recent_videos[0].author, "sky"); assert.equal(report.recent_videos[0].author_check, "link");
});

test("YouTube and TikTok oEmbed authors match claims before taking transaction locks", async () => {
  let author = "sky";
  const requested: URL[] = [];
  const f = await fixture({ fetch: async (url, options) => {
    const request = new URL(String(url)); requested.push(request);
    assert.ok(options?.signal); assert.ok(request.searchParams.get("url"));
    // No creator lock is held across the lookup: another transaction can take it nowait.
    const client = await db.connect();
    try { await client.query("begin"); await client.query("select * from creators for update nowait"); }
    finally { await client.query("rollback"); client.release(); }
    return Response.json(request.hostname === "www.youtube.com" ? { author_url: `https://www.youtube.com/@${author}` } : { author_unique_id: author });
  } });
  const profiles = [{ platform: "youtube" as const, handle: "sky" }, { platform: "tiktok" as const, handle: "sky" }];
  await f.service.apply(f.user, { ...input, profiles });
  assert.equal((await creatorRow(f.user)).video_check, "lookup"); assert.equal((await creatorRow(f.user)).video_author, "sky");
  const approved = await f.service.approve(f.user, { author: "Miguel" });
  assert.equal(approved.videos[0].authorCheck, "lookup");
  for (const url of ["https://youtu.be/new", "https://youtube.com/shorts/newer", "https://vm.tiktok.com/short", "https://vt.tiktok.com/short", "https://tiktok.com/t/short"]) {
    const state = await f.service.addVideo(f.user, url);
    assert.equal(state.videos[0].author, "sky"); assert.equal(state.videos[0].authorCheck, "lookup");
    await f.service.approveVideo(f.user, { video: state.videos[0].id, author: "Miguel" });
  }
  assert.equal(requested[0].origin + requested[0].pathname, "https://www.youtube.com/oembed");
  assert.equal(requested[0].searchParams.get("format"), "json");
  assert.equal(requested.at(-1)!.origin + requested.at(-1)!.pathname, "https://www.tiktok.com/oembed");
  author = "other";
  await assert.rejects(f.service.addVideo(f.user, "https://youtu.be/mismatch"),
    (error: unknown) => error instanceof ApiError && error.code === "video_new_profile" && error.message === "That video is from @other on YouTube. Add it to your profiles to use it.");
  const other = await person({ days: 3, live: true });
  await expectError(f.service.apply(other, { ...input, code: "OTHER", profiles, videoUrl: "https://youtu.be/mismatch" }), "video_not_yours", 400);
});

test("YouTube alias claims accept known application and weekly authors as unchecked, including mixed handle claims", async () => {
  for (const [index, alias] of ["channel/UCabc", "c/name", "user/name"].entries()) {
    const author = `sky${index}`;
    const f = await fixture({ fetch: async () => Response.json({ author_url: `https://www.youtube.com/@${author}` }) });
    const profile = { platform: "youtube" as const, handle: `https://youtube.com/${alias}${index}` };
    for (const handle of [null, author, `different${index}`]) {
      const profiles = [profile, ...(handle ? [{ platform: "youtube" as const, handle }] : [])];
      for (const videoUrl of [`https://youtu.be/alias-app-${index}`, `https://youtube.com/@${author}/shorts/alias-app-${index}`]) {
        await f.service.apply(f.user, { ...input, code: `ALIAS${index}`, profiles, videoUrl });
        const row = await creatorRow(f.user);
        assert.equal(row.video_author, author); assert.equal(row.video_check, "unchecked");
      }
    }
    const approved = await f.service.approve(f.user, { author: "Miguel" });
    assert.equal(approved.videos[0].author, author); assert.equal(approved.videos[0].authorCheck, "unchecked");
    for (const url of [`https://youtu.be/alias-week-${index}`, `https://youtube.com/@${author}/shorts/alias-week-${index}`]) {
      const added = await f.service.addVideo(f.user, url);
      assert.equal(added.videos[0].author, author); assert.equal(added.videos[0].authorCheck, "unchecked");
      await f.service.approveVideo(f.user, { video: added.videos[0].id, author: "Miguel" });
    }
    await expectError(f.service.addVideo(f.user, `https://tiktok.com/@${author}/video/1`), "video_new_profile", 409);
  }
});

test("failed lookups and non-handle authors are accepted and stored as unchecked", async () => {
  const f = await fixture(); await f.approve();
  const lookups: Array<typeof fetch> = [
    async () => { throw new Error("offline"); }, async () => new Response(null, { status: 503 }),
    async () => new Response("not json"), async () => Response.json(null),
    async () => Response.json({ author_url: "https://www.youtube.com/channel/UCabc" }),
    async () => Response.json({ author_url: "https://example.org/@sky" }),
    async () => Response.json({ author_name: "sky" }),
  ];
  for (const [index, fetch] of lookups.entries()) {
    const service = new Creators({ ...f.service.options, fetch });
    const state = await service.addVideo(f.user, `https://youtu.be/unchecked-${index}`);
    assert.equal(state.videos[0].author, null); assert.equal(state.videos[0].authorCheck, "unchecked");
    await service.approveVideo(f.user, { video: state.videos[0].id, author: "Miguel" });
  }
  const app = await creatorRow(f.user);
  assert.equal(app.video_author, null); assert.equal(app.video_check, "unchecked");
  const unchecked = await f.service.addVideo(f.user, "https://instagram.com/reel/123");
  assert.equal(unchecked.videos[0].authorCheck, "unchecked");
});

test("oEmbed times out at four seconds, aborts fetch and accepts the video unchecked", async t => {
  const f = await fixture(); await f.approve();
  let started!: () => void, signal: AbortSignal | undefined;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const service = new Creators({ ...f.service.options, fetch: async (_url, options) => {
    signal = options!.signal!; started(); return await new Promise<Response>(() => {});
  } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const work = service.addVideo(f.user, "https://youtu.be/timeout");
  await ready; t.mock.timers.tick(4_000); t.mock.timers.reset();
  const state = await work;
  assert.equal(signal!.aborted, true); assert.equal(state.videos[0].author, null); assert.equal(state.videos[0].authorCheck, "unchecked");
});

test("apply schema accepts profiles or a legacy URL and bounds rows before deduplication", async () => {
  const f = await fixture(), api = apiFor(f);
  const { socialUrl: _url, ...base } = input;
  const profile = { platform: "tiktok", handle: "sky" };
  assert.equal((await api.call("/api/creators/apply", base)).status, 400);
  assert.equal((await api.call("/api/creators/apply", { ...base, profiles: [profile] })).status, 200);
  assert.equal((await api.call("/api/creators/apply", { ...base, profiles: Array(10).fill(profile) })).status, 200);
  assert.equal((await api.call("/api/creators/apply", { ...base, profiles: Array(11).fill(profile) })).status, 400);
  assert.equal((await api.call("/api/creators/apply", { ...base, profiles: [{ platform: "unknown", handle: "sky" }] })).status, 400);
  assert.equal((await api.call("/api/creators/apply", { ...base, profiles: [{ platform: "tiktok", handle: "s".repeat(301) }] })).status, 400);
});

const GUILD = "1223823540038668450", ROLE = "1300000000000000001";
/** The camelAI Discord as far as the camelCreator role goes: its roles, and each member's roles (absent: not in it). */
async function roleServer(t: { after: (fn: () => Promise<void>) => void }, members: Map<string, string[]>, roles = [{ id: "5", name: "Mods" }, { id: ROLE, name: "camelcreator" }]) {
  const discord = await new FakeRest().start(); t.after(() => discord.stop());
  const refuse = new Set<string>();
  discord.handler = req => {
    if (req.method === "GET" && req.path === `/guilds/${GUILD}/roles`) return { body: roles };
    const match = /^\/guilds\/(\d+)\/members\/(\d+)(?:\/roles\/(\d+))?$/.exec(req.path);
    if (!match || match[1] !== GUILD) throw new Error(`Unexpected Discord request: ${req.method} ${req.path}`);
    if (refuse.has(req.method)) return { status: 403, body: { code: 50013, message: "Missing Permissions" } };
    const [, , user, role] = match, has = members.get(user);
    if (!has) return { status: 404, body: { code: 10007, message: "Unknown Member" } };
    if (req.method === "GET") return { body: { roles: [...has] } };
    if (req.method === "PUT") { if (!has.includes(role)) has.push(role); return { status: 204 }; }
    if (req.method === "DELETE") { members.set(user, has.filter(id => id !== role)); return { status: 204 }; }
    throw new Error(`Unexpected Discord request: ${req.method} ${req.path}`);
  };
  return { discord, refuse, role: { rest: new DiscordRest({ token: "t", baseUrl: discord.url, maxRetries: 0 }), guild: GUILD, name: "camelCreator" } };
}

test("the camelCreator role follows the limits: on at approval, off at the minute check after the date, back with an approved video", async t => {
  const members = new Map<string, string[]>(), server = await roleServer(t, members);
  const f = await fixture({ role: server.role });
  members.set(f.user, ["5"]);
  await f.approve();
  assert.deepEqual(members.get(f.user), ["5", ROLE]);
  assert.equal((await creatorRow(f.user)).discord_role, "on");
  assert.equal(f.messages.at(-1)!.text, CREATOR_COPY.approved((await creatorRow(f.user)).active_until, "SKY", "https://bots.example/creators"));
  assert.match(f.messages.at(-1)!.text, /discord\.gg\//);
  await f.service.expire();
  assert.deepEqual(members.get(f.user), ["5", ROLE], "nothing ends before the date");
  // A minute past the date, the minute check (no round) takes the limits and the role, and sends the ended DM.
  f.time(new Date((await creatorRow(f.user)).active_until.getTime() + 60_000));
  await f.service.expire();
  const ended = await creatorRow(f.user);
  assert.equal(ended.limits_on, false); assert.equal(ended.discord_role, null);
  assert.deepEqual(members.get(f.user), ["5"]);
  assert.equal(f.messages.at(-1)!.text, CREATOR_COPY.ended("SKY", "https://bots.example/creators"));
  const [requests, messages] = [server.discord.requests.length, f.messages.length];
  await f.service.expire(); await f.service.round();
  assert.equal(server.discord.requests.length, requests, "nothing left to take"); assert.equal(f.messages.length, messages, "one ended DM");
  // The video waits until approval before giving both back.
  await f.addApprovedVideo("https://youtu.be/back");
  assert.deepEqual(members.get(f.user), ["5", ROLE]); assert.equal((await creatorRow(f.user)).limits_on, true);
});

test("the camelCreator role reaches people who join later or lose it, and goes at once on removal", async t => {
  const members = new Map<string, string[]>(), server = await roleServer(t, members);
  const f = await fixture({ role: server.role });
  await f.approve();
  assert.equal((await creatorRow(f.user)).discord_role, "not_in_server");
  members.set(f.user, []);
  await f.service.round();
  assert.deepEqual(members.get(f.user), [ROLE]); assert.equal((await creatorRow(f.user)).discord_role, "on");
  members.set(f.user, []);
  await f.service.round();
  assert.deepEqual(members.get(f.user), [ROLE], "the round gives back a role taken by hand or lost by leaving");
  await f.service.remove(f.user, { author: "Miguel" });
  assert.deepEqual(members.get(f.user), []); assert.equal((await creatorRow(f.user)).discord_role, null);
});

test("a refused role removal stays on and is tried again the next minute", async t => {
  const members = new Map<string, string[]>(), server = await roleServer(t, members);
  const logs: string[] = [];
  t.mock.method(console, "error", (line: string) => { logs.push(String(line)); });
  const f = await fixture({ role: server.role });
  members.set(f.user, []);
  await f.approve();
  server.refuse.add("DELETE");
  f.time(new Date((await creatorRow(f.user)).active_until.getTime() + 1));
  await f.service.expire();
  assert.equal((await creatorRow(f.user)).discord_role, "on"); assert.deepEqual(members.get(f.user), [ROLE]);
  assert.equal((await creatorRow(f.user)).limits_on, false, "the limits end whatever Discord says");
  assert.ok(logs.some(line => line.includes("creator_role_failed")));
  server.refuse.clear();
  await f.service.expire();
  assert.equal((await creatorRow(f.user)).discord_role, null); assert.deepEqual(members.get(f.user), []);
});

test("without a camelCreator role in the server, limits still run and nothing is given", async t => {
  const members = new Map<string, string[]>(), server = await roleServer(t, members, [{ id: "5", name: "Mods" }, { id: "6", name: "Creator" }]);
  const logs: string[] = [];
  t.mock.method(console, "error", (line: string) => { logs.push(String(line)); });
  const f = await fixture({ role: server.role });
  members.set(f.user, []);
  await f.approve();
  const row = await creatorRow(f.user);
  assert.equal(row.limits_on, true); assert.equal(row.discord_role, null); assert.deepEqual(members.get(f.user), []);
  assert.ok(logs.some(line => line.includes("creator_role_missing")));
});

test("the round waits for a minute check in progress, and a minute check during a round is skipped", async () => {
  const f = await fixture();
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const expire = f.service.expire.bind(f.service), round = f.service.round.bind(f.service);
  f.service.expire = async () => { calls.push("expire"); await gate; await expire(); calls.push("expired"); };
  f.service.round = async () => { calls.push("round"); await round(); };
  const expiring = f.service.runExpiry(), running = f.service.run();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, ["expire"]);
  release(); await Promise.all([expiring, running]);
  assert.deepEqual(calls, ["expire", "expired", "round"]);
  const during = f.service.run(); assert.equal(f.service.runExpiry(), during); await during;
  assert.equal(calls.filter(call => call === "expire").length, 1);
});

test("weekly videos wait without moving the date, email after commit, and allow only one waiting video", async () => {
  const emails: Array<Parameters<NonNullable<CreatorsOptions["onVideo"]>>[0]> = [];
  const f = await fixture({ onVideo: async video => {
    assert.equal((await db.query("select approved_at from creator_videos where id=$1", [video.id])).rows[0].approved_at, null);
    emails.push(video);
  } });
  await db.query("update users set username='sky' where id=$1", [f.user]);
  await f.approve();
  const before = await creatorRow(f.user);
  f.time(new Date(START.getTime() + DAY));
  const added = await f.service.addVideo(f.user, "https://youtu.be/waiting");
  assert.equal(added.activeUntil, before.active_until.toISOString());
  assert.equal(added.videos[0].state, "waiting"); assert.equal(added.videos[0].note, null); assert.equal(added.videos[0].rejected, false);
  assert.equal(f.messages.length, 1);
  assert.deepEqual(emails, [{ id: added.videos[0].id, creator: f.user, name: "Sky", username: "sky", url: "https://youtu.be/waiting", previousUrl: input.videoUrl, newProfile: null }]);
  await expectError(f.service.addVideo(f.user, "https://youtu.be/second"), "video_waiting", 409);
  assert.equal(emails.length, 1); assert.ok(takeLimitHits().some(h => h.limit === "creator_video_waiting"));
  await f.service.rejectVideo(f.user, { video: added.videos[0].id, author: "Miguel" });
  const results = await Promise.allSettled([f.service.addVideo(f.user, "https://youtu.be/race-a"), f.service.addVideo(f.user, "https://youtu.be/race-b")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason.code, "video_waiting");
  assert.equal(emails.length, 2);
});

test("video approval stores its author and note, records an event and DMs despite opt-out", async () => {
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + DAY));
  const added = await f.service.addVideo(f.user, "https://youtu.be/review");
  await db.query("update users set notify_referrals=false where id=$1", [f.user]);
  const now = new Date(START.getTime() + 3 * DAY); f.time(now);
  const state = await f.service.approveVideo(f.user, { video: added.videos[0].id, note: "  Thanks for showing the setup!\r\n\r\n\r\nKeep it up.  ", author: "Reviewer" });
  const note = "Thanks for showing the setup!\n\nKeep it up.", video = state.videos[0];
  assert.equal(video.state, "approved"); assert.equal(video.note, note);
  assert.equal(state.activeUntil, new Date(now.getTime() + CREATORS.weekDays * DAY).toISOString());
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.videoApproved(new Date(state.activeUntil!), "https://bots.example/creators", note));
  const row = (await db.query("select approved_at,approved_by,note from creator_videos where id=$1", [video.id])).rows[0];
  assert.deepEqual(row, { approved_at: now, approved_by: "Reviewer", note });
  assert.deepEqual((await db.query("select subject,detail from ops_events where kind='creator_video_approved'")).rows, [
    { subject: f.user, detail: { author: "Reviewer", video: video.id, url: video.url, note, activeUntil: state.activeUntil } },
  ]);
});

test("video approvals require a waiting video of an approved creator and validate ids", async () => {
  const f = await fixture(); await f.approve();
  const original = (await f.service.status(f.user)).videos[0];
  const waiting = (await f.service.addVideo(f.user, "https://youtu.be/review")).videos[0];
  for (const video of ["", "0", "-1", "x", "1.5", "9223372036854775808"]) {
    await expectError(f.service.approveVideo(f.user, { video, author: "Miguel" }), "bad_video", 400);
    await expectError(f.service.rejectVideo(f.user, { video, author: "Miguel" }), "bad_video", 400);
  }
  await expectError(f.service.approveVideo(f.user, { video: "9223372036854775807", author: "Miguel" }), "not_found", 404);
  await expectError(f.service.approveVideo(f.user, { video: original.id, author: "Miguel" }), "creator_state", 409);
  const other = await person();
  await f.service.apply(other, { ...input, code: "OTHER", socialUrl: "https://tiktok.com/@other", videoUrl: "https://youtu.be/other" });
  await expectError(f.service.approveVideo(other, { video: waiting.id, author: "Miguel" }), "creator_state", 409);
  await f.service.approve(other, { author: "Miguel" });
  await expectError(f.service.approveVideo(other, { video: waiting.id, author: "Miguel" }), "creator_state", 409);
  await f.service.rejectVideo(f.user, { video: waiting.id, author: "Miguel" });
  await expectError(f.service.approveVideo(f.user, { video: waiting.id, author: "Miguel" }), "creator_state", 409);
  const next = (await f.service.addVideo(f.user, "https://youtu.be/next")).videos[0];
  await f.service.remove(f.user, { author: "Miguel" });
  await expectError(f.service.approveVideo(f.user, { video: next.id, author: "Miguel" }), "creator_state", 409);
  assert.equal((await db.query("select 1 from ops_events where kind='creator_video_approved'")).rowCount, 0);
});

test("an on-time waiting video holds allowances, status and role, suppresses notices and starts a new week on approval", async t => {
  const members = new Map<string, string[]>(), server = await roleServer(t, members);
  const f = await fixture({ role: server.role }); members.set(f.user, []); await f.approve();
  const until = (await creatorRow(f.user)).active_until;
  f.time(new Date(until.getTime() - 1));
  const added = await f.service.addVideo(f.user, "https://youtu.be/on-time");
  await f.service.round(); assert.equal(f.messages.length, 1, "no ending reminder while waiting");
  const now = new Date(until.getTime() + 5 * DAY); f.time(now);
  const requests = server.discord.requests.length;
  await f.service.expire();
  assert.equal(server.discord.requests.length, requests, "the minute check leaves held creators alone");
  await f.service.round();
  const row = await creatorRow(f.user);
  assert.equal(row.limits_on, true); assert.equal(row.discord_role, "on"); assert.equal(row.ended_notified_for, null);
  assert.deepEqual(members.get(f.user), [ROLE]); assert.equal(f.messages.length, 1);
  assert.equal((await f.service.status(f.user)).status, "approved");
  const sql = (await db.query(`select ${creatorActiveSql("users.id", "$2")} as active,
    ${CREATOR_STATUS_SQL(true).replaceAll("now()", "$2::timestamptz")}, ${dailyAllowanceSql("users", "1", "bot", "$2")} as daily from users where id=$1`, [f.user, now])).rows[0];
  assert.equal(sql.active, true); assert.equal(sql.creator, "approved"); assert.equal(Number(sql.daily), 5);
  await credits.applyAllowances(f.user, now);
  assert.deepEqual((await endUser(f.user)).allowances, { builder: 5_000_000 });
  assert.deepEqual((await endUser(f.user)).sharedAllowances, { "bot:*": 5_000_000 });
  const report = await creatorsReport(db, [], now);
  assert.equal(report.creators[0].status, "approved"); assert.equal(report.creators[0].held, true); assert.equal(report.creators[0].waiting, true);
  assert.equal(report.waiting_videos[0].held, true); assert.equal(report.summary.active, 1); assert.equal(report.summary.ended, 0);
  const approved = await f.service.approveVideo(f.user, { video: added.videos[0].id, author: "Miguel" });
  assert.equal(approved.activeUntil, new Date(now.getTime() + CREATORS.weekDays * DAY).toISOString());
  assert.equal((await creatorsReport(db, [], now)).creators[0].held, false);
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.videoApproved(new Date(approved.activeUntil!), "https://bots.example/creators"));
});

test("rejecting a held video ends limits and the role at once, with one decision DM and no second ended notice", async t => {
  const members = new Map<string, string[]>(), server = await roleServer(t, members);
  const f = await fixture({ role: server.role }); members.set(f.user, []); await f.approve();
  f.time(new Date(START.getTime() + 6 * DAY));
  const added = await f.service.addVideo(f.user, "https://youtu.be/held");
  f.time(new Date(START.getTime() + 8 * DAY));
  const rejected = await f.service.rejectVideo(f.user, { video: added.videos[0].id, reason: "not_found", note: "Please make it public.", author: "Miguel" });
  assert.equal(rejected.status, "ended"); assert.equal(rejected.activeUntil, added.activeUntil);
  assert.equal(rejected.videos[0].state, "rejected"); assert.equal(rejected.videos[0].note, "Please make it public.");
  assert.deepEqual((await endUser(f.user)).allowances, {}); assert.deepEqual(members.get(f.user), []);
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.videoRejected(added.videos[0].url, "not_found", "ended", "https://bots.example/creators", "Please make it public."));
  assert.equal((await creatorRow(f.user)).ended_notified_for.toISOString(), added.activeUntil);
  const count = f.messages.length; await f.service.expire(); await f.service.round(); assert.equal(f.messages.length, count);
});

test("videos added at or after the date hold nothing and limits return only on approval", async () => {
  const f = await fixture(); await f.approve();
  const until = (await creatorRow(f.user)).active_until;
  for (const offset of [0, DAY]) {
    const now = new Date(until.getTime() + offset); f.time(now);
    const added = await f.service.addVideo(f.user, `https://youtu.be/late-${offset}`);
    assert.equal(added.status, "ended"); assert.equal(added.activeUntil, until.toISOString());
    assert.equal((await db.query(`select ${creatorActiveSql("$1", "$2")} as active`, [f.user, now])).rows[0].active, false);
    await f.service.expire(); assert.equal((await creatorRow(f.user)).limits_on, false);
    const report = await creatorsReport(db, [], now);
    assert.equal(report.summary.ended, 1); assert.equal(report.creators[0].held, false); assert.equal(report.waiting_videos[0].held, false);
    if (offset === 0) {
      // Their limits had already ended: the DM doesn't say this video ended them.
      await f.service.rejectVideo(f.user, { video: added.videos[0].id, author: "Miguel" });
      assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.videoRejected(added.videos[0].url, "other", "off", "https://bots.example/creators"));
      assert.ok(!f.messages.at(-1)?.text.includes("so your creator limits"));
    } else {
      const approved = await f.service.approveVideo(f.user, { video: added.videos[0].id, author: "Miguel" });
      assert.equal(approved.status, "approved"); assert.equal((await creatorRow(f.user)).limits_on, true);
    }
  }
});

test("rejecting waiting videos preserves an extension and claims an ending reminder when its date is near", async () => {
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + DAY));
  const added = await f.service.addVideo(f.user, "https://youtu.be/waiting");
  const extended = await f.service.extend(f.user, { days: 7, author: "Miguel" });
  const rejected = await f.service.rejectVideo(f.user, { video: added.videos[0].id, note: "Show how you made the bot.", author: "Miguel" });
  assert.equal(rejected.activeUntil, extended.activeUntil);
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.videoRejected(added.videos[0].url, "other", new Date(extended.activeUntil!), "https://bots.example/creators", "Show how you made the bot."));
  assert.ok(!f.messages.at(-1)?.text.includes("right fit")); assert.equal((await creatorRow(f.user)).ending_notified_for, null);
  f.time(new Date(Date.parse(extended.activeUntil!) - CREATORS.endingNoticeDays * DAY));
  const next = await f.service.addVideo(f.user, "https://youtu.be/near-date");
  await f.service.rejectVideo(f.user, { video: next.videos[0].id, author: "Miguel" });
  assert.equal((await creatorRow(f.user)).ending_notified_for.toISOString(), extended.activeUntil);
  const count = f.messages.length; await f.service.round(); assert.equal(f.messages.length, count);
});

test("rejecting an approved video rolls back to the last approval date, not its submission date", async () => {
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + DAY));
  const first = await f.service.addVideo(f.user, "https://youtu.be/first");
  f.time(new Date(START.getTime() + 3 * DAY));
  await f.service.approveVideo(f.user, { video: first.videos[0].id, author: "Miguel" });
  f.time(new Date(START.getTime() + 9 * DAY));
  const second = await f.addApprovedVideo("https://youtu.be/second");
  const rejected = await f.service.rejectVideo(f.user, { video: second.videos[0].id, author: "Miguel" });
  const until = new Date(START.getTime() + 10 * DAY);
  assert.equal(rejected.activeUntil, until.toISOString());
  assert.equal((await creatorRow(f.user)).ending_notified_for.toISOString(), until.toISOString());
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.videoRejected(second.videos[0].url, "other", until, "https://bots.example/creators"));
});

test("rejecting an approved video while another holds limits sends no next deadline", async () => {
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + DAY));
  const approved = await f.addApprovedVideo("https://youtu.be/approved");
  f.time(new Date(START.getTime() + 2 * DAY));
  await f.service.addVideo(f.user, "https://youtu.be/waiting");
  f.time(new Date(START.getTime() + 9 * DAY));
  const rejected = await f.service.rejectVideo(f.user, { video: approved.videos[0].id, author: "Miguel" });
  assert.equal(rejected.status, "approved"); assert.equal((await creatorRow(f.user)).limits_on, true);
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.videoRejected(approved.videos[0].url, "other", null, "https://bots.example/creators"));
  const count = f.messages.length; await f.service.expire(); await f.service.round(); assert.equal(f.messages.length, count);
});

test("the approval DM lists the video basics after the code and fits with a full team note", () => {
  const code = "X".repeat(20), note = "x".repeat(CREATOR_NOTE_MAX);
  const text = CREATOR_COPY.approved(new Date("2026-09-30T00:00:00Z"), code, "https://bots.camelai.com/creators", note);
  assert.ok(text.includes(`Your code is **${code}**. In every video, say camelBot is a Discord bot builder, tag @usecamelAI, add #ad or #sponsored and put your code in the caption.`));
  assert.ok(text.endsWith(`**A note from the team:**\n>>> ${note}`));
  assert.ok(text.length < 2000, `Approval DM with a full note is ${text.length} characters`);
});

test("both ops APIs accept missing_basics for applications and weekly videos and DM the listed words", async () => {
  assert.deepEqual(DECLINE_REASONS, ["not_about_camelbot", "missing_basics", "not_found", "other"]);
  assert.deepEqual(VIDEO_REASONS, [...DECLINE_REASONS, "not_new", "not_yours"]);
  const words = "It's missing some of the basics every video needs. Your creator page lists them.";
  assert.equal(DECLINE_WORDS.missing_basics, words);
  const f = await fixture(), api = apiFor(f), ops = opsHandler({ db, token: "test-token", operator: tokenOperator("test-token"), creators: f.service });
  const operator = async (body: object) => (await ops(new Request("https://test/ops/creators", { method: "POST", headers: { authorization: "Bearer test-token" },
    body: JSON.stringify({ user: f.user, author: "Operator", ...body }) })))!;
  const web = (body: object) => api.call(`/api/ops/creators/${f.user}`, body);
  for (const decide of [web, operator]) {
    await f.apply();
    const declined = await decide({ action: "decline", reason: "missing_basics" });
    assert.equal(declined.status, 200);
    assert.equal((await declined.json()).declineReason, "missing_basics");
    assert.equal((await creatorRow(f.user)).decline_reason, "missing_basics");
    assert.ok(f.messages.at(-1)?.text.includes(words));
    assert.equal((await db.query("select detail from ops_events where kind='creator_declined' order by id desc limit 1")).rows[0].detail.reason, "missing_basics");
  }
  await f.approve();
  for (const [index, decide] of [web, operator].entries()) {
    const added = await f.service.addVideo(f.user, `https://youtu.be/missing-basics-${index}`), video = added.videos[0].id;
    const rejected = await decide({ action: "reject_video", video, reason: "missing_basics" });
    assert.equal(rejected.status, 200);
    assert.equal((await rejected.json()).videos[0].reason, "missing_basics");
    assert.equal((await db.query("select reject_reason from creator_videos where id=$1", [video])).rows[0].reject_reason, "missing_basics");
    assert.ok(f.messages.at(-1)?.text.includes(words));
    assert.equal((await db.query("select detail from ops_events where kind='creator_video_rejected' order by id desc limit 1")).rows[0].detail.reason, "missing_basics");
  }
});

test("application notes are stored, sent, cleared on reapply, and left alone by extensions and removal", async () => {
  let application: Parameters<NonNullable<CreatorsOptions["onApplied"]>>[0] | undefined;
  const f = await fixture({ onApplied: async value => { application = value; } });
  await db.query("update users set username='sky' where id=$1", [f.user]);
  await f.apply(); assert.equal(application?.username, "sky");
  const declined = await f.service.decline(f.user, { note: "  Please show the bot working.  ", author: "Miguel" });
  const note = "Please show the bot working.";
  assert.equal(declined.declineNote, note); assert.equal((await creatorRow(f.user)).decision_note, note);
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.declined("other", "https://bots.example/creators", note));
  assert.ok(!f.messages.at(-1)?.text.includes("right fit"));
  assert.equal((await db.query("select detail from ops_events where kind='creator_declined'")).rows[0].detail.note, note);
  const reapplied = await f.apply(); assert.equal(reapplied.declineNote, null); assert.equal(reapplied.declineReason, null);
  assert.equal((await creatorRow(f.user)).decision_note, null);
  const approved = await f.service.approve(f.user, { note: "Welcome!", author: "Miguel" });
  assert.equal(approved.declineNote, null); assert.equal((await creatorRow(f.user)).decision_note, "Welcome!");
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.approved(new Date(approved.activeUntil!), "SKY", "https://bots.example/creators", "Welcome!"));
  assert.equal((await db.query("select detail from ops_events where kind='creator_approved'")).rows[0].detail.note, "Welcome!");
  await f.service.extend(f.user, { days: 7, author: "Miguel" }); assert.equal((await creatorRow(f.user)).decision_note, "Welcome!");
  await f.service.remove(f.user, { author: "Miguel" }); assert.equal((await creatorRow(f.user)).decision_note, "Welcome!");
});

test("all decisions reject oversized notes before a transaction and whitespace is no note", async t => {
  const f = await fixture(); await f.apply();
  const connects = t.mock.method(db, "connect"), note = "x".repeat(CREATOR_NOTE_MAX + 1);
  await expectError(f.service.approve(f.user, { note, author: "Miguel" }), "bad_note", 400);
  await expectError(f.service.decline(f.user, { note, author: "Miguel" }), "bad_note", 400);
  await expectError(f.service.approveVideo(f.user, { video: "1", note, author: "Miguel" }), "bad_note", 400);
  await expectError(f.service.rejectVideo(f.user, { video: "1", note, author: "Miguel" }), "bad_note", 400);
  assert.equal(connects.mock.callCount(), 0); connects.mock.restore();
  const declined = await f.service.decline(f.user, { note: " \r\n\t ", author: "Miguel" });
  assert.equal(declined.declineNote, null); assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.declined("other", "https://bots.example/creators"));
  await f.apply(); const approved = await f.service.approve(f.user, { note: " \n ", author: "Miguel" });
  assert.equal((await creatorRow(f.user)).decision_note, null);
  assert.equal(f.messages.at(-1)?.text, CREATOR_COPY.approved(new Date(approved.activeUntil!), "SKY", "https://bots.example/creators"));
  const added = await f.service.addVideo(f.user, "https://youtu.be/blank-note");
  const video = await f.service.approveVideo(f.user, { video: added.videos[0].id, note: " \n ", author: "Miguel" });
  assert.equal(video.videos[0].note, null); assert.ok(!f.messages.at(-1)?.text.includes("A note"));
  const rejected = await f.service.rejectVideo(f.user, { video: added.videos[0].id, note: " \n ", author: "Miguel" });
  assert.equal(rejected.videos[0].note, null); assert.ok(!f.messages.at(-1)?.text.includes("A note"));
});

test("reports show declined applications, waiting comparisons, decisions and Discord identities", async () => {
  const f = await fixture();
  await db.query("update users set username='sky' where id=$1", [f.user]);
  await f.approve();
  for (let day = 1; day <= 4; day++) {
    f.time(new Date(START.getTime() + day * DAY));
    await f.addApprovedVideo(`https://youtu.be/approved-${day}`);
  }
  const fourth = (await f.service.status(f.user)).videos[0];
  await f.service.rejectVideo(f.user, { video: fourth.id, reason: "not_new", note: "Already used.", author: "Reviewer" });
  const pending = await person({ username: "pending" }), declined = await person({ username: "declined" });
  for (const [user, code] of [[pending, "PENDING"], [declined, "DECLINED"]]) {
    await f.service.apply(user, { ...input, code, socialUrl: `https://tiktok.com/@${code}`, videoUrl: `https://youtu.be/${code}` });
  }
  await f.service.decline(declined, { reason: "not_found", note: "Make it public.", author: "Reviewer" });
  const waiting = await f.service.addVideo(f.user, "https://youtu.be/waiting");
  const now = new Date(START.getTime() + 20 * DAY), report = await creatorsReport(db, [], now);
  assert.equal(report.summary.declined, 1); assert.equal(report.summary.videos_waiting, 1); assert.equal(report.summary.pending, 1);
  assert.equal(report.summary.active, 1); assert.equal(report.summary.ended, 0);
  assert.equal(report.pending[0].username, "pending"); assert.equal(report.pending[0].discord_url, discordProfileUrl(pending));
  assert.deepEqual(report.declined[0], { id: declined, name: "Sky", username: "declined", discord_url: discordProfileUrl(declined),
    applied_at: new Date(START.getTime() + 4 * DAY).toISOString(), decided_at: new Date(START.getTime() + 4 * DAY).toISOString(),
    decided_by: "Reviewer", reason: "not_found", note: "Make it public.", code: "DECLINED", video_url: "https://youtu.be/DECLINED",
    profiles: [{ platform: "tiktok", handle: "DECLINED", url: "https://www.tiktok.com/@DECLINED" }], video_author: null, video_check: "unchecked" });
  assert.equal(report.creators[0].username, "sky"); assert.equal(report.creators[0].discord_url, discordProfileUrl(f.user));
  assert.equal(report.creators[0].videos, 4); assert.equal(report.creators[0].last_video_at, new Date(START.getTime() + 3 * DAY).toISOString());
  assert.equal(report.recent_videos.length, 0, "old videos leave recent history but stay in the review queue");
  const review = report.waiting_videos[0];
  assert.equal(review.id, waiting.videos[0].id); assert.equal(review.held, true); assert.equal(review.username, "sky");
  assert.equal(review.discord_url, discordProfileUrl(f.user)); assert.equal(review.active_until, waiting.activeUntil);
  assert.deepEqual(review.previous.map(p => p.url), [3, 2, 1].map(day => `https://youtu.be/approved-${day}`));
  assert.ok(review.previous.every(p => typeof p.id === "string" && p.added_at.endsWith("Z")));
  const compact = compactCreatorsReport(report);
  assert.equal(compact.declined[0].profiles, "tiktok @DECLINED"); assert.equal(compact.declined[0].video_owner, "owner not checked");
  assert.equal(compact.waiting_videos[0].previous, review.previous.map(p => p.url).join(", "));
  assert.equal(compact.waiting_videos[0].owner, "owner not checked");
  const recent = (await creatorsReport(db, [], new Date(START.getTime() + 4 * DAY))).recent_videos;
  assert.equal(recent[0].state, "waiting"); assert.equal(recent[0].decided_at, null); assert.equal(recent[0].decided_by, null);
  assert.equal(recent[1].state, "rejected"); assert.equal(recent[1].reason, "not_new"); assert.equal(recent[1].note, "Already used.");
  assert.equal(recent[1].decided_by, "Reviewer"); assert.equal(recent[1].decided_at, new Date(START.getTime() + 4 * DAY).toISOString());
  assert.equal(recent[2].state, "approved"); assert.equal(recent[2].decided_by, "Miguel");
  assert.equal(recent[0].username, "sky"); assert.equal(recent[0].discord_url, discordProfileUrl(f.user));
});

test("review queues are ordered and capped while summary counts include every row", async () => {
  const f = await fixture(); await f.approve();
  await db.query(`insert into creator_videos(creator,url,url_key,added_at)
    select $1, 'https://example.org/' || n, 'example.org/' || n, $2::timestamptz + n * interval '1 minute' from generate_series(1,205) n`, [f.user, START]);
  await db.query("insert into users(id,name) select 'declined-' || n, 'Declined' from generate_series(1,205) n");
  await db.query(`insert into creators(user_id,status,code,social_url,video_url,disclosure_agreed_at,decided_at)
    select 'declined-' || n,'declined','DECLINED' || n,'https://example.org','https://example.org',now(),$1::timestamptz + n * interval '1 minute'
    from generate_series(1,205) n`, [START]);
  const report = await creatorsReport(db, [], START);
  assert.equal(report.waiting_videos.length, 200); assert.equal(report.summary.videos_waiting, 205);
  assert.equal(report.waiting_videos[0].url, "https://example.org/1"); assert.equal(report.waiting_videos.at(-1)?.url, "https://example.org/200");
  assert.equal(report.declined.length, 200); assert.equal(report.summary.declined, 205);
  assert.equal(report.declined[0].id, "declined-205"); assert.equal(report.declined.at(-1)?.id, "declined-6");
  assert.equal(report.declined[0].discord_url, null); assert.equal(report.declined[0].username, null); assert.equal(report.declined[0].reason, "other");
  await f.service.remove(f.user, { author: "Miguel" });
  const removed = await creatorsReport(db, [], START);
  assert.equal(removed.waiting_videos.length, 0); assert.equal(removed.summary.videos_waiting, 0);
});

test("team emails include escaped Discord identities and weekly comparisons, and failed mail leaves videos waiting", async () => {
  const f = await fixture({ onVideo: async () => { throw new Error("email offline"); } });
  const account = { id: f.user, name: "Sky\r\n<header>", username: "sky<handle>" };
  const application = creatorApplicationEmail({ ...account, ...input }, "https://bots.example");
  assert.ok(application.text.includes(`Discord: @sky<handle> (https://discord.com/users/${f.user})`));
  assert.ok(application.html.includes("@sky&lt;handle&gt;")); assert.ok(!application.html.includes("<handle>"));
  assert.ok(application.text.indexOf("Discord:") < application.text.indexOf("Social profile:"));
  const email = creatorVideoEmail({ ...account, url: "https://example.org/video?a=1&b=2", previousUrl: input.videoUrl }, "https://bots.example");
  assert.equal(email.subject, "New creator video: Sky <header>"); assert.ok(!email.html.includes("<header>"));
  assert.ok(email.html.includes("?a=1&amp;b=2")); assert.ok(email.html.includes(`href="https://discord.com/users/${f.user}"`));
  assert.ok(email.text.includes(`Last approved video: ${input.videoUrl}`)); assert.ok(email.text.includes("Review: https://bots.example/ops?tab=creators"));
  const noPrevious = creatorVideoEmail({ ...account, username: null, url: input.videoUrl, previousUrl: null }, "https://bots.example");
  assert.ok(noPrevious.text.includes(`Discord: https://discord.com/users/${f.user}`)); assert.ok(!noPrevious.text.includes("Last approved video"));
  assert.ok(!creatorVideoEmail({ ...account, id: "pw_test", url: input.videoUrl, previousUrl: null }, "https://bots.example").text.includes("Discord:"));
  assert.ok(!creatorApplicationEmail({ ...account, ...input, id: "pw_test" }, "https://bots.example").text.includes("Discord:"));
  await f.approve();
  assert.equal((await f.service.addVideo(f.user, "https://youtu.be/email-failed")).videos[0].state, "waiting");
});

test("both ops APIs accept video approval and decision notes and reject missing ids or oversized notes", async () => {
  const f = await fixture(), api = apiFor(f), ops = opsHandler({ db, token: "test-token", operator: tokenOperator("test-token"), creators: f.service });
  const operator = async (body: object) => (await ops(new Request("https://test/ops/creators", { method: "POST", headers: { authorization: "Bearer test-token" },
    body: JSON.stringify({ user: f.user, author: "Operator", ...body }) })))!;
  const web = (body: object) => api.call(`/api/ops/creators/${f.user}`, body);
  for (const [index, decide] of [web, operator].entries()) {
    if (index === 0) {
      await f.apply();
      assert.equal((await decide({ action: "decline", note: "Show the bot." })).status, 200);
      assert.equal((await creatorRow(f.user)).decision_note, "Show the bot.");
      await f.apply();
      assert.equal((await decide({ action: "approve", note: "Welcome." })).status, 200);
      assert.equal((await creatorRow(f.user)).decision_note, "Welcome.");
    }
    const added = await f.service.addVideo(f.user, `https://youtu.be/api-${index}`), video = added.videos[0].id;
    assert.equal((await decide({ action: "approve_video" })).status, 400);
    assert.equal((await decide({ action: "approve_video", video, note: "x".repeat(CREATOR_NOTE_MAX + 1) })).status, 400);
    const approved = await decide({ action: "approve_video", video, note: "Good walkthrough." });
    assert.equal(approved.status, 200); assert.equal((await approved.json()).videos[0].note, "Good walkthrough.");
    assert.equal((await decide({ action: "reject_video", video, reason: "other", note: "That link changed." })).status, 200);
    const row = (await db.query("select approved_by,rejected_by,note from creator_videos where id=$1", [video])).rows[0];
    assert.deepEqual(row, { approved_by: index ? "Operator" : "Miguel", rejected_by: index ? "Operator" : "Miguel", note: "That link changed." });
  }
});

test("creator reminders log only notices that were sent", async t => {
  const logs: string[] = []; t.mock.method(console, "log", (...args: unknown[]) => { logs.push(args.join(" ")); });
  const f = await fixture(); await f.approve();
  f.time(new Date(START.getTime() + 5 * DAY)); await f.service.round(); await f.service.round();
  f.time(new Date(START.getTime() + 7 * DAY)); await f.service.expire();
  assert.deepEqual(logs.filter(s => s.includes('"type":"creator_notice"')).map(s => JSON.parse(s)), [
    { type: "creator_notice", owner: f.user, kind: "ending" }, { type: "creator_notice", owner: f.user, kind: "ended" },
  ]);
  await f.addApprovedVideo("https://youtu.be/next");
  f.service.options.notices!.dm = async () => { throw new Error("DM closed"); };
  f.time(new Date(START.getTime() + 12 * DAY)); await f.service.round();
  assert.equal(logs.filter(s => s.includes('"type":"creator_notice"')).length, 2);
});

for (const withRole of [false, true]) test(`a hold committed while ${withRole ? "the role check waits" : "notices wait"} on the creator lock is seen`, async t => {
  const members = new Map<string, string[]>(), server = withRole ? await roleServer(t, members) : null;
  // Allowance posts may still be pending; role and notice checks must read the hold after taking the lock too.
  const f = await fixture({ credits: { applyAllowances: async () => {} }, ...(server ? { role: server.role } : {}) });
  members.set(f.user, []); await f.approve();
  const client = await db.connect();
  let work: Promise<void> | undefined;
  try {
    await client.query("begin");
    await client.query("select user_id from creators where user_id=$1 for update", [f.user]);
    const { rows: [{ pid }] } = await client.query("select pg_backend_pid() as pid");
    await client.query(`insert into creator_videos(creator,url,url_key,added_at) values($1,'https://youtu.be/hold','hold',$2)`, [f.user, new Date(START.getTime() + 6 * DAY)]);
    f.time(new Date(START.getTime() + 8 * DAY));
    work = f.service.round();
    const deadline = Date.now() + 5_000;
    while (!(await db.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [pid])).rowCount) {
      assert.ok(Date.now() < deadline, "the check should reach the locked row");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await client.query("commit");
  } finally { await client.query("rollback"); client.release(); await work; }
  if (withRole) assert.deepEqual(members.get(f.user), [ROLE]);
  assert.equal(f.messages.length, 1, "only the application's approval DM");
  assert.equal((await creatorRow(f.user)).ended_notified_for, null);
});

test("new video profiles ask for confirmation without writes or email, then claim with the video", async t => {
  const emails: Array<Parameters<NonNullable<CreatorsOptions["onVideo"]>>[0]> = [], logs: string[] = [];
  t.mock.method(console, "log", (line: string) => { logs.push(line); });
  const f = await fixture({ onVideo: async video => {
    const saved = (await db.query("select new_profile from creator_videos where id=$1", [video.id])).rows[0];
    assert.equal(saved.new_profile, "youtube:sky_clips");
    assert.equal((await db.query("select user_id from creator_profiles where key=$1", [saved.new_profile])).rows[0].user_id, f.user);
    emails.push(video);
  } });
  await f.approve();
  const service = new Creators({ ...f.service.options, fetch: async () => Response.json({ author_url: "https://youtube.com/@Sky_Clips" }) });
  const api = apiFor({ ...f, service }), url = "https://youtu.be/new-account";
  const profile = { platform: "youtube", handle: "Sky_Clips", url: "https://www.youtube.com/@Sky_Clips" };
  const before = await f.service.status(f.user);
  for (const confirmed of [undefined, "youtube:different"]) {
    const response = await api.call("/api/creators/videos", { url, profile: confirmed });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: { code: "video_new_profile", profile,
      message: "That video is from @Sky_Clips on YouTube. Add it to your profiles to use it." } });
    assert.deepEqual(await f.service.status(f.user), before);
    assert.equal((await db.query("select * from creator_profiles")).rowCount, 1);
    assert.equal((await db.query("select * from creator_videos")).rowCount, 1);
    assert.equal(emails.length, 0); assert.equal(logs.length, 0);
  }
  const response = await api.call("/api/creators/videos", { url, profile: "youtube:sky_clips" });
  assert.equal(response.status, 200);
  const added = await response.json(), id = added.videos[0].id;
  assert.ok(added.profiles.some((p: typeof profile) => p.handle === "Sky_Clips"));
  assert.equal(added.videos[0].authorCheck, "lookup");
  const claim = (await db.query("select * from creator_profiles where key='youtube:sky_clips'")).rows[0];
  assert.equal(claim.added_at.getTime(), START.getTime()); assert.equal(claim.url, profile.url);
  assert.equal(emails.length, 1); assert.deepEqual(emails[0].newProfile, profile);
  assert.deepEqual(logs.map(line => JSON.parse(line)), [{ type: "creator_profile_added", owner: f.user, key: "youtube:sky_clips", video: id }]);
  const email = creatorVideoEmail({ ...emails[0], id: f.user }, "https://bots.example");
  assert.equal(email.subject, `New creator video: ${emails[0].name} (new profile)`);
  assert.ok(email.text.includes("New profile: YouTube @Sky_Clips (https://www.youtube.com/@Sky_Clips). Check it's the same person, and that the video says their code."));
  assert.ok(email.html.includes("New profile"));
});

test("video profile claims refuse another person's claim with the detected profile", async () => {
  const f = await fixture(); await f.approve();
  const other = await person();
  await f.service.apply(other, { ...input, code: "OTHER", socialUrl: "https://tiktok.com/@someoneelse", videoUrl: "https://example.org/other" });
  const api = apiFor(f), profile = { platform: "tiktok", handle: "SomeoneElse", url: "https://www.tiktok.com/@SomeoneElse" };
  for (const status of ["pending", "declined", "approved"] as const) {
    if (status === "declined") await f.service.decline(other, { author: "Reviewer" });
    if (status === "approved") await f.service.approve(other, { author: "Reviewer" });
    for (const confirmed of [undefined, "tiktok:someoneelse"]) {
      const response = await api.call("/api/creators/videos", { url: "https://tiktok.com/@SomeoneElse/video/new", profile: confirmed });
      assert.equal(response.status, 409);
      const error = (await response.json()).error;
      assert.equal(error.code, "profile_taken"); assert.deepEqual(error.profile, profile);
      assert.equal((await f.service.status(f.user)).videos.length, 1);
    }
  }
});

test("a unique profile race returns profile_taken and rolls back the video", async t => {
  let emails = 0;
  const f = await fixture({ onVideo: async () => { emails++; } }); await f.approve();
  const other = await person();
  await f.service.apply(other, { ...input, code: "OTHER", socialUrl: "https://tiktok.com/@other", videoUrl: "https://example.org/other" });
  const raceDb = pool(), connect = raceDb.connect.bind(raceDb);
  t.mock.method(raceDb, "connect", async () => {
    const client = await connect(), query = client.query.bind(client);
    t.mock.method(client, "query", async (sql: string, values?: unknown[]) => {
      if (sql.startsWith("insert into creator_profiles")) {
        // Another user claims after our pre-check, so the actual unique index decides the race.
        await db.query("insert into creator_profiles(user_id,platform,handle,url,key) values($1,'tiktok','Race','https://www.tiktok.com/@Race','tiktok:race')", [other]);
      }
      return query(sql, values);
    });
    return client;
  });
  const service = new Creators({ ...f.service.options, db: raceDb });
  await assert.rejects(service.addVideo(f.user, "https://tiktok.com/@Race/video/1", "tiktok:race"), (error: unknown) => {
    assert.ok(error instanceof ApiError); assert.equal(error.code, "profile_taken"); assert.equal(error.status, 409);
    assert.deepEqual(error.profile, { platform: "tiktok", handle: "Race", url: "https://www.tiktok.com/@Race" }); return true;
  });
  assert.equal((await db.query("select user_id from creator_profiles where key='tiktok:race'")).rows[0].user_id, other);
  assert.equal((await f.service.status(f.user)).profiles.length, 1);
  assert.equal((await f.service.status(f.user)).videos.length, 1); assert.equal(emails, 0);
});

test("creator state, waiting videos and used videos precede the new profile question", async () => {
  const f = await fixture(), url = "https://tiktok.com/@NewProfile/video/used";
  await expectError(f.service.addVideo(f.user, url), "creator_state", 409);
  await f.approve();
  await expectError(new Creators({ ...f.service.options, mode: "off" }).addVideo(f.user, url), "creator_state", 409);
  const other = await person();
  await f.service.apply(other, { ...input, code: "OTHER", socialUrl: "https://tiktok.com/@NewProfile", videoUrl: url });
  await f.service.approve(other, { author: "Reviewer" });
  const added = await f.service.addVideo(f.user, "https://youtu.be/waiting");
  await expectError(f.service.addVideo(f.user, url), "video_waiting", 409);
  await expectError(f.service.addVideo(f.user, "https://tiktok.com/@Unclaimed/video/1"), "video_waiting", 409);
  await f.service.rejectVideo(f.user, { video: added.videos[0].id, author: "Reviewer" });
  await f.service.remove(other, { author: "Reviewer" });
  await expectError(f.service.addVideo(f.user, url), "video_used", 409);
  assert.equal((await f.service.status(f.user)).profiles.length, 1);
});

test("a confirmed profile with a failed lookup adds an unchecked video without claiming", async () => {
  const f = await fixture(); await f.approve();
  const added = await f.service.addVideo(f.user, "https://youtu.be/unavailable", "youtube:sky_clips");
  assert.equal(added.profiles.length, 1);
  assert.equal(added.videos[0].author, null); assert.equal(added.videos[0].authorCheck, "unchecked");
  assert.equal((await db.query("select new_profile from creator_videos where id=$1", [added.videos[0].id])).rows[0].new_profile, null);
});

test("Don't count frees a waiting video's profile and records the event and log", async t => {
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => { logs.push(line); });
  const f = await fixture(); await f.approve();
  const added = await f.service.addVideo(f.user, "https://tiktok.com/@NewProfile/video/1", "tiktok:newprofile"), id = added.videos[0].id;
  const rejected = await f.service.rejectVideo(f.user, { video: id, reason: "not_new", author: "Reviewer" });
  assert.deepEqual(rejected.profiles.map(p => p.handle), ["sky"]);
  const event = (await db.query("select detail from ops_events where kind='creator_video_rejected'")).rows[0].detail;
  assert.equal(event.freed_profile, "tiktok:newprofile");
  assert.deepEqual(JSON.parse(logs.at(-1)!), { type: "creator_profile_freed", owner: f.user, key: "tiktok:newprofile", video: id });
  const report = await creatorsReport(db, [], START);
  assert.equal(report.recent_videos[0].new_profile?.handle, "NewProfile", "history keeps the profile after it is freed");
});

test("approval keeps a new profile; only not_yours frees it after approval", async () => {
  const f = await fixture(); await f.approve();
  for (const reason of ["not_new", "missing_basics", "not_yours"] as const) {
    const handle = `New_${reason}`, key = `tiktok:${handle.toLowerCase()}`;
    const added = await f.service.addVideo(f.user, `https://tiktok.com/@${handle}/video/1`, key), id = added.videos[0].id;
    const approved = await f.service.approveVideo(f.user, { video: id, author: "Reviewer" });
    assert.ok(approved.profiles.some(p => p.handle === handle));
    const rejected = await f.service.rejectVideo(f.user, { video: id, reason, author: "Reviewer" });
    assert.equal(rejected.profiles.some(p => p.handle === handle), reason !== "not_yours");
    const event = (await db.query("select detail from ops_events where kind='creator_video_rejected' and detail->>'video'=$1", [id])).rows[0].detail;
    assert.equal(event.freed_profile, reason === "not_yours" ? key : null);
  }
  assert.ok(f.messages.at(-1)!.text.includes("We couldn't tell that account is yours."));
});

test("applications include profiles on ownership and taken errors and reject not_yours as a decline reason", async () => {
  const f = await fixture(), api = apiFor(f);
  const mismatch = await api.call("/api/creators/apply", { ...input, videoUrl: "https://tiktok.com/@Other/video/1" });
  assert.equal(mismatch.status, 400);
  assert.deepEqual((await mismatch.json()).error, { code: "video_not_yours", message: "That video is from @Other on TikTok, not one of your profiles.",
    profile: { platform: "tiktok", handle: "Other", url: "https://www.tiktok.com/@Other" } });
  await f.apply();
  await expectError(f.service.decline(f.user, { author: "Reviewer", reason: "not_yours" as never }), "bad_reason", 400);
  api.signIn(await person());
  const taken = await api.call("/api/creators/apply", { ...input, code: "OTHER", videoUrl: "https://tiktok.com/@SKY/video/application" });
  assert.equal(taken.status, 409);
  assert.deepEqual((await taken.json()).error.profile, { platform: "tiktok", handle: "SKY", url: "https://www.tiktok.com/@SKY" });
});

test("applying refuses a used video, then another creator's account, before offering to add the video's account", async () => {
  const f = await fixture(); await f.approve();
  const other = await person({ days: 3, live: true }), mine = { code: "MINE", disclosure: true, profiles: [{ platform: "tiktok" as const, handle: "mine" }] };
  await expectError(f.service.apply(other, { ...mine, videoUrl: "https://www.tiktok.com/@SKY/video/9" }), "profile_taken", 409);
  await f.service.addVideo(f.user, "https://www.tiktok.com/@sky/video/used");
  await expectError(f.service.apply(other, { ...mine, videoUrl: "https://www.tiktok.com/@sky/video/used" }), "video_used", 409);
  await expectError(f.service.apply(other, { ...mine, videoUrl: "https://www.tiktok.com/@free/video/1" }), "video_not_yours", 400);
});

test("a video from a handle no profile can hold goes to the team unchecked, claiming nothing", async () => {
  const f = await fixture(); await f.approve();
  const before = (await f.service.status(f.user)).profiles;
  const added = await f.service.addVideo(f.user, "https://www.tiktok.com/@x.com/video/1");
  assert.deepEqual([added.videos[0].state, added.videos[0].author, added.videos[0].authorCheck, added.videos[0].newProfile], ["waiting", "x.com", "unchecked", null]);
  assert.deepEqual(added.profiles, before);
  const other = await person({ days: 3, live: true });
  const applied = await f.service.apply(other, { code: "ODD", disclosure: true, profiles: [{ platform: "tiktok", handle: "odd" }], videoUrl: "https://www.tiktok.com/@x.com/video/2" });
  assert.equal(applied.status, "pending");
});

test("reports show new profiles and waiting claims, and approval clears waiting", async () => {
  const f = await fixture(); await f.approve();
  const added = await f.service.addVideo(f.user, "https://youtube.com/@NewChannel/shorts/1", "youtube:newchannel"), id = added.videos[0].id;
  const profile = { platform: "youtube", handle: "NewChannel", url: "https://www.youtube.com/@NewChannel" };
  const report = await creatorsReport(db, [], START);
  assert.deepEqual(report.waiting_videos[0].new_profile, profile);
  assert.deepEqual(report.recent_videos[0].new_profile, profile);
  assert.deepEqual(report.creators[0].history[0].new_profile, profile);
  assert.deepEqual(report.creators[0].profiles.find(p => p.handle === "NewChannel"), { ...profile, waiting: true });
  assert.equal(report.creators[0].profiles.find(p => p.handle === "sky")!.waiting, false);
  assert.equal(report.recent_videos[1].new_profile, null); assert.equal(report.creators[0].history[1].new_profile, null);
  const compact = compactCreatorsReport(report), text = "new profile @NewChannel on YouTube (https://www.youtube.com/@NewChannel)";
  assert.equal(compact.waiting_videos[0].new_profile, text); assert.equal(compact.recent_videos[0].new_profile, text);
  assert.ok(compact.creators[0].history.includes(text));
  await f.service.approveVideo(f.user, { video: id, author: "Reviewer" });
  const after = await creatorsReport(db, [], START);
  assert.equal(after.waiting_videos.length, 0); assert.ok(after.creators[0].profiles.every(p => !p.waiting));
  assert.deepEqual(after.recent_videos[0].new_profile, profile);
});

test("video confirmation is loosely bounded and approved creators can exceed three profiles after expiry", async () => {
  const f = await fixture(); await f.approve(); f.time(new Date(START.getTime() + 8 * DAY));
  assert.equal((await f.service.status(f.user)).status, "ended");
  const api = apiFor(f), url = "https://tiktok.com/@second/video/1";
  for (const profile of ["x".repeat(121), 42]) assert.equal((await api.call("/api/creators/videos", { url, profile })).status, 400);
  for (const profile of ["", "x".repeat(120)]) assert.equal((await api.call("/api/creators/videos", { url, profile })).status, 409);
  for (const handle of ["second", "third", "fourth"]) {
    const response = await api.call("/api/creators/videos", { url: `https://tiktok.com/@${handle}/video/1`, profile: `tiktok:${handle}` });
    assert.equal(response.status, 200);
    await f.service.approveVideo(f.user, { video: (await response.json()).videos[0].id, author: "Reviewer" });
  }
  assert.equal((await f.service.status(f.user)).profiles.length, 4);
});

test("a video URL race rolls back its new profile and sends no email", async t => {
  let emails = 0;
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => { logs.push(line); });
  const f = await fixture({ onVideo: async () => { emails++; } }); await f.approve();
  const other = await person();
  await f.service.apply(other, { ...input, code: "OTHER", socialUrl: "https://tiktok.com/@other", videoUrl: "https://example.org/other" });
  const raceDb = pool(), connect = raceDb.connect.bind(raceDb);
  const url = "https://tiktok.com/@NewProfile/video/race";
  t.mock.method(raceDb, "connect", async () => {
    const client = await connect(), query = client.query.bind(client);
    t.mock.method(client, "query", async (sql: string, values?: unknown[]) => {
      if (sql.startsWith("insert into creator_videos")) {
        await db.query("insert into creator_videos(creator,url,url_key,added_at) values($1,$2,$3,$4)", [other, url, creatorVideoKey(url), START]);
      }
      return query(sql, values);
    });
    return client;
  });
  const service = new Creators({ ...f.service.options, db: raceDb });
  await expectError(service.addVideo(f.user, url, "tiktok:newprofile"), "video_used", 409);
  assert.equal((await db.query("select * from creator_profiles where key='tiktok:newprofile'")).rowCount, 0);
  assert.equal((await f.service.status(f.user)).videos.length, 1);
  assert.equal(emails, 0); assert.equal(logs.length, 0);
});

async function messaged(owner: string) {
  await db.query("insert into builder_daily(owner,day,source,messages) values($1,(now() at time zone 'utc')::date,'web',1) on conflict do nothing", [owner]);
}

test("a creator code waits for a message; an already messaged friend qualifies at redemption", async () => {
  const f = await fixture(); await f.approve();
  const fresh = await person();
  assert.deepEqual(await f.referrals.redeemCreatorCode(fresh, "SKY"), { credits: REFERRAL_CREDITS, waiting: true, pending: true });
  assert.equal((await endUser(fresh)).balance, 0);
  await messaged(fresh); await f.referrals.qualify(fresh);
  assert.equal((await endUser(fresh)).balance, microOfCredits(REFERRAL_CREDITS));
  const existing = await person(); await messaged(existing);
  assert.deepEqual(await f.referrals.redeemCreatorCode(existing, "SKY"), { credits: REFERRAL_CREDITS, waiting: false, pending: false });
  assert.equal((await db.query("select qualified_by from referrals where friend=$1", [existing])).rows[0].qualified_by, "message");
});

test("a received bot does not qualify its owner or count them as a creator's maker", async () => {
  const f = await fixture();
  await f.approve();
  const friend = await f.maker();
  await db.query(`insert into bot_transfers(id,bot,from_owner,to_person,outcome,ended_at)
    select 'received',bot,$2,$1,'accepted',now() from app_bots where owner=$1`, [friend, f.user]);
  assert.equal((await f.service.status(friend)).live, false);
  await f.service.round();
  assert.equal((await db.query("select 1 from creator_makers where friend=$1", [friend])).rowCount, 0);
  await bot(friend);
  assert.equal((await f.service.status(friend)).live, true);
  await f.service.round();
  assert.equal((await db.query("select 1 from creator_makers where friend=$1", [friend])).rowCount, 1);
});
