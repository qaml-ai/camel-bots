import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import type pg from "pg";
import { migrate } from "../src/db.ts";
import { Referrals } from "../src/app/referrals.ts";
import { Rewards } from "../src/app/rewards.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { Builder } from "../src/api/builder.ts";
import { Bots } from "../src/api/bots.ts";
import { Versions } from "../src/app/versions.ts";
import { Auth } from "../src/api/auth.ts";
import { REFERRAL_CREDITS } from "../src/shared/referral-copy.ts";
import { REWARDS } from "../src/shared/rewards.ts";

const pgLite = new PGlite();
const query = async (sql: string, params?: unknown[]) => {
  const result = params ? await pgLite.query<Record<string, any>>(sql, params) : (await pgLite.exec(sql)).at(-1)!;
  return { ...result, rows: result.rows as Record<string, any>[], rowCount: result.affectedRows || result.rows.length };
};
const db = { query, connect: async () => ({ query, release() {} }) } as unknown as pg.Pool;
await migrate(db);
after(() => pgLite.close());
beforeEach(async () => { await pgLite.exec("truncate users, app_bots, bot_versions, reward_codes, credit_rewards_cursor, bot_events, ops_events, discord_guilds cascade"); });
const START = new Date("2026-11-10T12:00:00Z");
async function person(id: string, live = false) {
  await query("insert into users(id,name,created_at) values($1,$1,$2)", [id, START]);
  if (live) {
    await query("insert into app_bots(bot,owner) values($1,$2)", [`bot_${id}`, id]);
    await query("insert into bot_versions(bot,version,script,manifest) values($1,1,'','{}')", [`bot_${id}`]);
  }
}
function fixture() {
  let now = START, fail = false;
  const grants = new Map<string, { owner: string; amount: number }>();
  const credits = { grant: async (owner: string, input: { key: string; amount: number }) => {
    if (fail) throw new Error("offline");
    grants.set(input.key, { owner, amount: input.amount }); return { entry: {}, replayed: false };
  } } as unknown as EndUserCredits;
  const referrals = new Referrals({ db, credits, mode: "on", team: [], monthlyUsd: 10000, now: () => now });
  const rewards = new Rewards({ db, credits, mode: "on", team: [], monthlyCredits: 1000000, now: () => now });
  return { referrals, rewards, grants, fail: (value: boolean) => { fail = value; }, time: (value: Date) => { now = value; } };
}
const row = async (friend: string) => (await query("select * from referrals where friend=$1", [friend])).rows[0];
const claim = (service: Referrals, friend: string, code: string) => service.claim({ friend, code, isNew: true, email: null, verifiedEmail: false });

test("web and ChatGPT sign-up apply the override once, through the account save hook", async () => {
  const created: string[] = [];
  const auth = new Auth({ db, publicUrl: "https://bots.test", clientId: "test", clientSecret: "fake", sessionSecret: "fake-test-session-secret-32-characters",
    credits: { accountCreated: owner => { created.push(owner); } } });
  auth.signupContext = async () => {};
  const save = (auth as unknown as { save(...args: unknown[]): Promise<{ isNew: boolean }> }).save.bind(auth);
  for (const to of ["app", "mcp"]) {
    const args = [{ id: to, username: to }, { access: "fake", refresh: null, expiresAt: Date.now() + 3600000 },
      { referral_code: null, next: null, idea_prompt: null, idea_ref: null, journey_visitor_id: null, terms_version: null },
      { to, started: null, sameBrowser: true, confirmed: false, device: "desktop", inApp: null, startDevice: null, startInApp: null }, null];
    assert.equal((await save(...args)).isNew, true);
    assert.equal((await save(...args)).isNew, false);
  }
  assert.deepEqual(created, ["app", "mcp"]);
});

test("real migrations keep old referral promises and permit message qualification", async () => {
  await person("inviter", true); await person("old");
  await query("insert into referrals(friend,referrer,code,state,friend_deferred,credits,qualified_by) values('old','inviter','OLD','granted',false,100,'reach')");
  const old = await row("old");
  assert.equal(old.credits, 100); assert.equal(old.qualified_by, "reach");
  const f = fixture(); await f.referrals.qualify("old");
  assert.deepEqual(await row("old"), old); assert.equal(f.grants.size, 0);
});

test("web, Discord and ChatGPT messages qualify pending referrals through the builder's shared acceptance hook", async () => {
  const f = fixture(); await person("inviter", true);
  const code = (await f.referrals.codeFor("inviter"))!;
  const pending: Promise<void>[] = [];
  // counted() is the common path after admission for all three user sources. No network request is needed here.
  const builder = new Builder({ db, credits: {} as EndUserCredits, camelRun: { url: "https://run.test", apiKey: "fake" },
    publicUrl: "https://bots.test", bots: {} as never, auth: {} as never,
    qualifyReferral: owner => { const work = f.referrals.qualify(owner); pending.push(work); return work; } });
  const counted = (builder as unknown as { counted(owner: string, source: string): Promise<null> }).counted.bind(builder);
  for (const source of ["web", "dm", "mcp"]) {
    await person(source); await claim(f.referrals, source, code);
    assert.equal((await row(source)).state, "pending"); assert.equal((await row(source)).friend_month, null);
    assert.equal((await f.referrals.summary(source, "https://bots.test")).invitedBy?.credits, "pending");
    await counted(source, "heal"); await f.referrals.round();
    assert.equal((await row(source)).state, "pending");
    await counted(source, source); await Promise.all(pending);
    assert.equal((await row(source)).state, "granted"); assert.equal((await row(source)).qualified_by, "message");
  }
  await f.referrals.round(); assert.equal(f.grants.size, 6);
  assert.ok([...f.grants.values()].every(g => g.amount === REFERRAL_CREDITS * 10000));
});

test("the sweep qualifies missed messages and retries grants; creator codes after messaging pay at once", async () => {
  const f = fixture(); await person("inviter", true); await person("missed"); await person("creator_friend");
  const code = (await f.referrals.codeFor("inviter"))!;
  await claim(f.referrals, "missed", code);
  await query("insert into builder_daily(owner,day,source,messages) values('missed',$1,'dm',1)", [START]);
  f.fail(true); await f.referrals.round();
  assert.equal((await row("missed")).state, "qualified"); assert.equal((await row("missed")).qualified_by, "message");
  f.fail(false); await f.referrals.round(); await f.referrals.round(); assert.equal(f.grants.size, 2);
  await query(`insert into creators(user_id,status,code,social_url,video_url,disclosure_agreed_at)
    values('inviter','approved','CREATOR','https://example.com','https://example.com/video',$1)`, [START]);
  await query("insert into builder_daily(owner,day,source,messages) values('creator_friend',$1,'web',1)", [START]);
  assert.deepEqual(await f.referrals.redeemCreatorCode("creator_friend", "creator"), { credits: REFERRAL_CREDITS, waiting: false, pending: false });
  assert.equal(f.grants.size, 4);
});

for (const path of ["publish hook", "sweep"]) test(`${path} qualifies a first publication without messaging before the friend bonus`, async () => {
  const f = fixture(); await person("inviter", true); await person("publisher");
  const code = (await f.referrals.codeFor("inviter"))!;
  await claim(f.referrals, "publisher", code);
  await query("insert into app_bots(bot,owner) values('published','publisher')");
  await f.referrals.qualify("publisher"); await f.referrals.round();
  assert.equal((await row("publisher")).state, "pending", "a draft does not qualify");
  await query("insert into bot_versions(bot,version,script,manifest) values('published',1,'','{}')");
  // The rewards worker may notice the publication before the referral worker does.
  await f.rewards.round();
  assert.equal(f.grants.size, 0);
  assert.equal((await query("select * from credit_rewards where kind='friend_bot'")).rows.length, 0);
  if (path === "publish hook") {
    const versions = new Versions(db), pending: Promise<void>[] = [];
    const bots = new Bots({ db, versions, rest: {} as never, admin: {} as never, dispatcher: {} as never, drafts: {} as never,
      release: async (bot, version) => { await versions.release(bot, version); },
      qualifyReferral: owner => { const work = f.referrals.qualify(owner); pending.push(work); return work; } });
    await bots.release("published", 1, "publisher"); await Promise.all(pending);
    assert.equal(pending.length, 1);
    await bots.release("published", 1, "publisher"); await Promise.all(pending);
  } else {
    await f.referrals.round(); await f.referrals.round();
  }
  assert.equal((await row("publisher")).state, "granted");
  assert.equal((await row("publisher")).qualified_by, "publish");
  assert.equal((await query("select * from builder_daily where owner='publisher'")).rows.length, 0);
  assert.equal((await query("select * from builder_sends where owner='publisher'")).rows.length, 0);
  const inviteKeys = ["referral:publisher:friend", "referral:publisher:referrer"];
  assert.deepEqual([...f.grants.keys()], inviteKeys);
  assert.ok([...f.grants.values()].every(grant => grant.amount === REFERRAL_CREDITS * 10000));
  await f.rewards.round(); await f.rewards.round();
  assert.deepEqual([...f.grants.keys()], [...inviteKeys, "reward:friend_bot:publisher:friend", "reward:friend_bot:publisher:referrer"]);
  assert.ok([...f.grants.values()].slice(2).every(grant => grant.amount === REWARDS.friend_bot.credits * 10000));
});

test("code limit follows earning UTC month, includes unpaid rewards, and preserves existing code amounts", async () => {
  const f = fixture(); await person("coder");
  for (const [code, amount] of [["OLD", 50], ["NEW", REWARDS.code.credits]]) {
    await query("insert into reward_codes(code,credits,max_uses,expires_at) values($1,$2,100,'2027-01-01')", [code, amount]);
  }
  f.rewards.options.monthlyCredits = 0;
  f.time(new Date("2026-11-30T23:59:59.999Z"));
  assert.deepEqual(await f.rewards.redeem("coder", "OLD"), { credits: 50, waiting: true });
  await assert.rejects(f.rewards.redeem("coder", "NEW"), (e: any) => e.code === "code_monthly" && e.message === "You already used a code this month. You can use another one next month.");
  f.time(new Date("2026-12-01T00:00:00Z"));
  assert.deepEqual(await f.rewards.redeem("coder", "NEW"), { credits: 25, waiting: true });
  assert.equal(f.grants.size, 0);
});

test("real reward rounds enforce the smaller person, server and maker amounts and caps", async () => {
  const f = fixture(); await person("owner", true); await f.rewards.round();
  const ids: string[] = [];
  for (let i = 0; i <= REWARDS.person.cap; i++) {
    const id = String(((BigInt(START.getTime() - 100 * 86400000) - 1420070400000n) << 22n) + BigInt(i));
    ids.push(id);
    const guild = i <= REWARDS.server.cap ? `guild_${i}` : null;
    if (guild) await query("insert into discord_guilds(guild,name,installed,member_count) values($1,$1,true,10)", [guild]);
    await query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,user_id,guild,at,acted,user_chose)
      values('bot_owner',1,'command',true,1,'test',$1,$2,$3,true,true)`, [id, guild, new Date(START.getTime() - 120000)]);
  }
  await f.rewards.round();
  let summary = await f.rewards.summary("owner");
  assert.equal(summary.people.thisMonth, 15); assert.equal(summary.people.earnedCredits, 15);
  assert.equal(summary.servers.thisMonth, 5); assert.equal(summary.servers.earnedCredits, 10);
  assert.equal(summary.people.earnedCredits + summary.servers.earnedCredits, 25);
  for (const id of ids.slice(0, REWARDS.maker.cap + 1)) await person(id, true);
  await f.rewards.round();
  summary = await f.rewards.summary("owner");
  assert.equal(summary.makers.thisMonth, 10); assert.equal(summary.makers.earnedCredits, 100);
});
