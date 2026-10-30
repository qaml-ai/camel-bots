// Referral reports use the real tables; dates are fixed so UTC boundaries don't depend on when tests run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { referralsReport } from "../src/ops/referrals-report.ts";
import { opsHandler } from "../src/ops/api.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { READ_TOKEN_EXCLUDED } from "../src/ops/read-tokens.ts";
import type { Db } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";

const NOW = new Date("2026-10-29T12:00:00Z");
const SETTINGS = { mode: "on" as const, monthlyUsd: 100 };
async function world() { return (await testDatabase()).pool(); }
async function person(db: Db, id: string, name = id) {
  await db.query("insert into users(id,name) values($1,$2) on conflict do nothing", [id, name]);
}
async function referral(db: Db, friend: string, referrer = "owner", fields: Record<string, unknown> = {}) {
  await person(db, referrer); await person(db, friend);
  const values = { friend, referrer, code: "CODE2345", friend_deferred: false, claimed_at: "2026-10-27T12:00:00Z", ...fields };
  await db.query(`insert into referrals(${Object.keys(values).join(",")}) values(${Object.keys(values).map((_, i) => `$${i + 1}`).join(",")})`, Object.values(values));
}

test("UTC buckets count lifecycle dates, deferred grants, refusals and completed refunds; team pairs stay apart", async () => {
  const db = await world();
  await referral(db, "paid", "owner", { state: "granted", friend_granted_at: "2026-10-27T23:59:00-01:00", qualified_at: "2026-10-28T13:00Z", qualified_by: "reach", referrer_granted_at: "2026-10-29T10:00Z", friend_month: "2026-10-01", referrer_month: "2026-10-01" });
  await referral(db, "deferred", "owner", { state: "qualified", friend_deferred: true, qualified_at: "2026-10-29T09:00Z", qualified_by: "purchase", friend_granted_at: "2026-10-29T09:00Z", friend_month: "2026-10-01" });
  await referral(db, "capped", "owner", { state: "capped", qualified_at: "2026-10-28T10:00Z", qualified_by: "reach" });
  await referral(db, "expired", "owner", { state: "expired", claimed_at: "2026-10-14T12:00Z", friend_deferred: true });
  await referral(db, "void", "owner", { state: "void", friend_granted_at: "2026-10-27T12:00Z", friend_month: "2026-10-01", voided_at: "2026-10-29T10:00Z", friend_refunded_at: "2026-10-29T10:00Z", friend_refund_amount: 2_501_000, referrer_refund_amount: 5_000_000 });
  await referral(db, "teamfriend", "teammate", { friend_granted_at: "2026-10-29T10:00Z", friend_month: "2026-10-01" });
  await referral(db, "pw_friend", "owner", { friend_granted_at: "2026-10-29T10:00Z", friend_month: "2026-10-01" });
  await db.query("insert into referral_codes(user_id,code,created_at) values('owner','CODE2345','2026-10-27T00:00Z'),('teammate','TEAM2345','2026-10-28T10:00Z')");
  await db.query(`insert into ops_events(kind,subject,detail,at) values
    ('referral_refused','paid','{"reason":"same_email","referrer":"owner"}','2026-10-28T10:00Z'),
    ('referral_refused','paid','{"reason":"same_visitor","referrer":"teammate"}','2026-10-28T10:00Z'),
    ('referral_refused','paid','{"reason":"self","referrer":"owner"}','2026-10-26T23:59Z')`);
  const report = await referralsReport(db, ["teammate"], 3, SETTINGS, undefined, NOW);
  assert.deepEqual(report.rows.map(row => row.day), ["2026-10-27", "2026-10-28", "2026-10-29"]);
  const [a, b, c] = report.rows;
  assert.equal(a.codes, 1); assert.equal(a.claims, 4); assert.equal(a.friend_grants, 1); assert.equal(a.friend_deferred, 1);
  assert.equal(b.friend_grants, 1); assert.equal(b.qualified_reach, 2); assert.equal(b.capped, 1); assert.equal(b.expired, 1);
  assert.deepEqual(b.refused_by_reason, { same_email: 1 }); assert.deepEqual(b.team.refused_by_reason, { same_visitor: 1 });
  assert.equal(c.deferred_grants, 1); assert.equal(c.qualified_purchase, 1); assert.equal(c.referrer_grants, 1); assert.equal(c.void, 1);
  assert.equal(report.summary.credits_granted, 2000); assert.equal(report.summary.credits_refunded, 250);
  assert.equal(report.summary.team.claims, 2); assert.equal(report.summary.team.credits_granted, 1000);
  assert.equal(report.month.reserved_credits, 3000, "includes team and void reservations");
  assert.equal(report.month.budget_credits, 10000);
});

test("top referrers flag five friends without bots, shared others across friends, same-person refusals and team", async () => {
  const db = await world();
  for (let i = 0; i < 5; i++) await referral(db, `friend${i}`, "owner", { signals: { others: i < 2 ? ["shared"] : [] } });
  await referral(db, "one", "solo", { signals: { others: ["duplicate", "duplicate"] } });
  await referral(db, "teamfriend", "pw_owner");
  await db.query(`insert into ops_events(kind,subject,detail,at) values
    ('referral_refused','never_claimed','{"reason":"same_visitor","referrer":"owner"}','2026-10-28T10:00Z')`);
  let report = await referralsReport(db, [], 3, SETTINGS, undefined, NOW);
  assert.deepEqual(report.top_referrers.find(r => r.id === "owner")?.flags, ["no_bot_friends", "shared_others", "refused_same"]);
  assert.deepEqual(report.top_referrers.find(r => r.id === "solo")?.flags, []);
  assert.deepEqual(report.top_referrers.find(r => r.id === "pw_owner")?.flags, ["team"]);
  await db.query("insert into app_bots(bot,owner) values('b000000000000001','friend0')");
  report = await referralsReport(db, [], 3, SETTINGS, undefined, NOW);
  assert.ok(!report.top_referrers.find(r => r.id === "owner")?.flags.includes("no_bot_friends"));
  for (let i = 0; i < 21; i++) await referral(db, `newfriend${i}`, `newowner${i}`);
  assert.equal((await referralsReport(db, [], 3, SETTINGS, undefined, NOW)).top_referrers.length, 20);
});

test("user view includes both roles outside the day window, dates, others count and refund amounts", async () => {
  const db = await world();
  await referral(db, "owner", "upstream", { state: "void", claimed_at: "2026-08-01T12:00Z", voided_at: "2026-08-03T12:00Z", friend_refund_amount: 1_500_000, friend_refunded_at: "2026-08-03T12:00Z", signals: { others: ["a", "b", "c"] } });
  await referral(db, "friend", "owner", { qualified_at: "2026-10-28T12:00Z", qualified_by: "reach", state: "qualified" });
  const report = await referralsReport(db, [], 1, SETTINGS, "owner", NOW);
  assert.equal(report.user?.as_friend.length, 1); assert.equal(report.user?.as_referrer.length, 1);
  const row = report.user!.as_friend[0];
  assert.equal(row.state, "void"); assert.equal(row.others_count, 3); assert.equal(row.friend_refund_credits, 150);
  assert.equal(row.claimed_at.toISOString(), "2026-08-01T12:00:00.000Z");
  assert.equal(report.user!.as_referrer[0].qualified_by, "reach");
});

test("waiting counts only eligible unreserved work, not deferred pending friends, reserved retries, capped or void", async () => {
  const db = await world();
  await referral(db, "waiting");
  await referral(db, "deferred", "owner", { friend_deferred: true });
  await referral(db, "retry", "owner", { friend_month: "2026-10-01" });
  await referral(db, "qualified", "owner", { state: "qualified", friend_month: "2026-10-01", friend_granted_at: NOW });
  await referral(db, "void", "owner", { state: "void" });
  await referral(db, "capped", "owner", { state: "capped", friend_month: "2026-10-01" });
  const report = await referralsReport(db, [], 1, SETTINGS, undefined, NOW);
  assert.equal(report.month.waiting_for_budget, 2);
  assert.equal((await referralsReport(db, [], 1, { ...SETTINGS, mode: "off" }, undefined, NOW)).month.waiting_for_budget, 0);
  assert.equal((await referralsReport(db, [], 1, { ...SETTINGS, mode: "team" }, undefined, NOW)).month.waiting_for_budget, 0);
});

test("operator API validates days, resolves user names, carries the node budget; MCP is excluded from read-token tools", async () => {
  const db = await world(); await referral(db, "friend"); await person(db, "owner", "Owner");
  await db.query("update users set name='Owner' where id='owner'");
  const token = randomBytes(32).toString("hex");
  const handler = opsHandler({ db, token, referralSettings: SETTINGS });
  const get = (query: string, authorized = true) => handler(new Request(`https://test/ops/referrals${query}`, { headers: authorized ? { authorization: `Bearer ${token}` } : {} }));
  assert.equal((await get("", false))?.status, 401);
  for (const days of ["0", "91", "1.5", "abc"]) assert.equal((await get(`?days=${days}`))?.status, 400);
  const report = await (await get("?user=Owner"))!.json();
  assert.equal(report.days, 30); assert.equal(report.month.budget_credits, 10000); assert.equal(report.user.id, "owner");
  assert.equal((await get("?user=unknown"))?.status, 404);
  await person(db, "owner2", "Owner"); assert.equal((await get("?user=Owner"))?.status, 409);
  const tool = opsTools(db, [], { referrals: SETTINGS }).find(tool => tool.name === "referrals")!;
  assert.ok(READ_TOKEN_EXCLUDED.includes(tool.name));
  assert.equal((await tool.run(tool.input.parse({}))).days, 30);
  assert.throws(() => tool.input.parse({ days: 91 }));
});

test("month totals include rewards for earlier claims; refund rounding follows the summed micro-USD", async () => {
  const db = await world();
  for (const friend of ["old1", "old2"]) await referral(db, friend, "owner", {
    claimed_at: "2026-09-30T23:00Z", state: "void", referrer_granted_at: "2026-10-29T01:00Z",
    referrer_refunded_at: "2026-10-29T02:00Z", referrer_refund_amount: 6_000,
  });
  const report = await referralsReport(db, [], 1, SETTINGS, undefined, NOW);
  assert.equal(report.summary.credits_refunded, 1);
  assert.equal(report.rows[0].credits_refunded, 1);
  assert.equal(report.top_referrers[0].friends_claimed, 0);
  assert.equal(report.top_referrers[0].granted, 2);
});

test("account deletion cascades codes and referrals on either side", async () => {
  const db = await world();
  await referral(db, "friend");
  await db.query("insert into referral_codes(user_id,code) values('owner','CODE2345')");
  await db.query("delete from users where id='friend'");
  assert.equal((await db.query("select count(*)::int as n from referrals")).rows[0].n, 0);
  await referral(db, "friend2");
  await db.query("delete from users where id='owner'");
  for (const table of ["referral_codes", "referrals"]) assert.equal((await db.query(`select count(*)::int as n from ${table}`)).rows[0].n, 0);
});
