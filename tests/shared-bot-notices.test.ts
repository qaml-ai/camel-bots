import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { AppDmsStopped } from "../src/discord/dm-stops.ts";
import { PGlite } from "@electric-sql/pglite";
import type pg from "pg";
import { OwnerNotices, freeAiNotice } from "../src/ops/owner-notices.ts";
import { parseCreditSkus } from "../src/app/credit-skus.ts";

// Exercise the production SQL without a network listener or real delivery channels.
const sql = new PGlite();
after(() => sql.close());
await sql.exec(`
  create table users(id text primary key, name text, email text, contact_email text, notify_offline boolean default true, ai_daily_usd numeric);
  create table creators(user_id text, status text, active_until timestamptz);
  create table creator_videos(creator text, approved_at timestamptz, rejected_at timestamptz, added_at timestamptz);
  create table app_bots(bot text primary key, owner text);
  create table discord_bots(bot text primary key, name text);
  create table bot_ai_spend(bot text, day date default (now() at time zone 'utc')::date, usd numeric, decide_usd numeric default 0);
  create table permission_notices(id serial primary key, bot text, user_id text, channels text[], permission text, via text, result text, detail text, kind text, incident text, at timestamptz default now(), unique(bot,kind,incident,via));
  create table owner_notices(user_id text, result text, at timestamptz);
  create table placement_notices(user_id text, result text, at timestamptz);
  create table moderation_breakers(bot text, notified_at timestamptz, notice text);
  -- The DM's buy row reads the owner's plan (activeDiscordPlan): a Stripe plan leaves out Discord's plan buttons.
  create table credit_purchases(entitlement text primary key, owner text, product text, provider text default 'discord', subscription text,
    ends_at timestamptz, deleted boolean default false, ended_at timestamptz, received_at timestamptz default now());
  create table credit_subscriptions(subscription text primary key, owner text, provider text default 'discord', status int,
    period_end timestamptz, tier text, updated_at timestamptz default now());
`);
const query = async (text: string, values?: unknown[]) => {
  const result = await sql.query<Record<string, any>>(text, values);
  return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
};
const db = { query, connect: async () => ({ query, release() {} }) } as unknown as pg.Pool;
const dms: string[] = [], emails: string[] = [], buyRows: string[][] = [];
let balance = 0, unread = false;
const options = {
  db, ownership: {} as any, publicUrl: "https://bots.example", send: true, botDailyUsd: 1,
  rest: { post: async (path: string, input: any) => {
    if (path === "/users/@me/channels") return { id: "test-channel" };
    dms.push(input.body.content);
    buyRows.push((input.body.components?.[0]?.components ?? []).map((button: { sku_id: string }) => button.sku_id));
    return {};
  } } as any,
  mail: { from: "camel@example.org", mailer: { send: async (mail: any) => { emails.push(mail.text); } } as any },
  paidCredits: { skus: parseCreditSkus("pack500:100000000000000501,pack1000:100000000000000502,pack2500:100000000000000503,plan:100000000000000504")!, applicationId: "100000000000000777", wallet: async () => { if (unread) throw new Error("offline"); return { credits: balance, plan: null }; }, spend: async () => false },
};
const notices = new OwnerNotices(options);
beforeEach(async () => {
  await sql.exec("truncate users, app_bots, discord_bots, bot_ai_spend, permission_notices, owner_notices, placement_notices, moderation_breakers, creators, creator_videos, credit_purchases, credit_subscriptions");
  await query("insert into users(id,name,email) values('owner','Owner','owner@example.org')");
  await query("insert into app_bots values('a','owner'),('b','owner')");
  await query("insert into discord_bots values('a','A'),('b','B')");
  dms.length = 0; emails.length = 0; buyRows.length = 0; balance = 0; unread = false;
});

test("two bots exhaust one pool; each channel is sent once per owner/day even if the representative bot changes", async () => {
  await query("insert into bot_ai_spend(bot,usd) values('a',0.6),('b',0.4)");
  assert.equal(await notices.deliverFreeAi(), 2);
  assert.equal(dms.length, 1); assert.equal(emails.length, 1);
  assert.match(dms[0]!, /^\*\*Your bots used today's free AI\.\*\*\nAI replies are off/);
  assert.deepEqual(buyRows, [["100000000000000501", "100000000000000502", "100000000000000503", "100000000000000504"]]);
  await query("update permission_notices set at=now()-interval '7 hours'");
  await query("delete from bot_ai_spend where bot='a'");
  await query("update bot_ai_spend set usd=2 where bot='b'");
  assert.equal(await new OwnerNotices(options).deliverFreeAi(), 0);
  assert.equal(dms.length, 1);
  await query("update permission_notices set incident='yesterday'");
  assert.equal(await notices.deliverFreeAi(), 2);
});

test("an owner on a Stripe plan gets only the packs' buy buttons", async () => {
  await query("insert into credit_purchases(entitlement,owner,product,provider,subscription) values('stripe:sub_1','owner','plan','stripe','sub_1')");
  await query("insert into credit_subscriptions(subscription,owner,provider,status,tier) values('sub_1','owner','stripe',0,'plus')");
  await query("insert into bot_ai_spend(bot,usd) values('a',1)");
  assert.equal(await notices.deliverFreeAi(), 2);
  assert.deepEqual(buyRows, [["100000000000000501", "100000000000000502", "100000000000000503"]]);
});

test("a stopped free AI notice records a failed DM and sends its email once", async t => {
  await query("insert into bot_ai_spend(bot,usd) values('a',1)");
  const post = t.mock.method(options.rest, "post", async () => {
    throw new AppDmsStopped("camel", 40004, null);
  });
  assert.equal(await notices.deliverFreeAi(), 1);
  assert.equal(await notices.deliverFreeAi(), 0);
  assert.equal(post.mock.callCount(), 1);
  assert.equal(emails.length, 1);
  assert.deepEqual((await query("select via, result from permission_notices order by via")).rows,
    [{ via: "dm", result: "failed" }, { via: "email", result: "sent" }]);
});

test("decide is excluded; a refusal below the pool total does not prematurely announce exhaustion", async () => {
  await query("insert into bot_ai_spend(bot,usd,decide_usd) values('a',0.6,0),('b',1.4,1.1)");
  assert.equal(await notices.deliverFreeAi(), 0);
  await query("update bot_ai_spend set decide_usd=1 where bot='b'");
  assert.equal(await notices.deliverFreeAi(), 2);
});

test("credits held get the transition text; unread wallets retry and opted-out owners stay quiet", async () => {
  await query("insert into bot_ai_spend(bot,usd) values('a',1)");
  unread = true; assert.equal(await notices.deliverFreeAi(), 0);
  unread = false; balance = 40;
  assert.equal(await notices.deliverFreeAi(), 2);
  assert.ok(dms[0]!.startsWith("**Your bots used today's free AI.**\nThey're on your credits now."));
  await query("delete from permission_notices");
  await query("update users set notify_offline=false");
  assert.equal(await notices.deliverFreeAi(), 0);
  assert.deepEqual((await query("select result from permission_notices")).rows.map(row => row.result), ["skipped", "skipped"]);
});

test("creator and team amounts are pool amounts; the existing owner quiet period still applies", async () => {
  await query("insert into creators values('owner','approved',now()+interval '1 day')");
  await query("insert into bot_ai_spend(bot,usd) values('a',2.5),('b',2.5)");
  await query("insert into owner_notices values('owner','sent',now())");
  assert.equal(await notices.deliverFreeAi(), 0);
  await query("delete from owner_notices");
  await query("update users set ai_daily_usd=8");
  assert.equal(await notices.deliverFreeAi(), 0);
  await query("update bot_ai_spend set usd=4");
  assert.equal(await notices.deliverFreeAi(), 2);
});

test("the DM and email use the approved balance-specific sentences and the time to midnight", () => {
  const now = Date.parse("2026-11-11T19:00:00Z");
  for (const credits of [0, 20]) {
    const notice = freeAiNotice(credits, "https://store.example", "https://bots.example", false, now);
    const sentence = credits ? "They're on your credits now." : "AI replies are off until it comes back in 5h, or until you buy credits.";
    assert.ok(notice.dm.startsWith(`**Your bots used today's free AI.**\n${sentence}`));
    assert.ok(notice.text.startsWith(`**Your bots used today's free AI.**\n${sentence}`));
    assert.ok(notice.plainDm.includes("Buy credits: https://store.example"));
    assert.ok(notice.html.includes("Buy credits"));
  }
});
