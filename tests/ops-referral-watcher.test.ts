// The referral check follows the watcher's normal opening, digest and resolution rules. It never pays or voids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { detect, digest, fixFor, notify, reconcile, referralSpike } from "../src/ops/watcher.ts";
import type { Db } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";

const settings = { mode: "on" as const, monthlyUsd: 100 };
const now = new Date("2026-10-29T12:00:00Z");
async function claims(db: Db, count: number) {
  await db.query("insert into users(id,name) values('referrer','Referrer')");
  for (let i = 0; i < count; i++) {
    await db.query("insert into users(id,name) values($1,$1)", [`friend${i}`]);
    await db.query("insert into referrals(friend,referrer,code,friend_deferred,claimed_at) values($1,'referrer','CODE2345',false,$2)", [`friend${i}`, now]);
  }
}

test("off skips all queries, and missing settings do too", async () => {
  const db = { query() { throw new Error("off must not query"); } } as unknown as Db;
  assert.deepEqual(await referralSpike(db, { ...settings, mode: "off" }), []);
  assert.deepEqual(await referralSpike(db), []);
});

test("more than 10 claims opens one non-critical finding, appears in the digest, and resolves below both limits", async () => {
  const db = (await testDatabase()).pool();
  await claims(db, 10);
  assert.deepEqual(await referralSpike(db, settings, now), []);
  await db.query("insert into users(id,name) values('extra','Extra')");
  await db.query("insert into referrals(friend,referrer,code,friend_deferred,claimed_at) values('extra','referrer','CODE2345',false,$1)", [now]);
  const found = (await detect(db, { referrals: settings, now })).filter(f => f.check === "referral_spike");
  assert.equal(found.length, 1); assert.equal(found[0].severity, "warn");
  assert.equal((await reconcile(db, found)).opened.length, 1);
  const sent: unknown[] = [];
  const mail = { from: "ops@example.test", to: ["team@example.test"], mailer: { async send(message: unknown) { sent.push(message); } } };
  assert.deepEqual(await notify(db, mail), { opened: 0, resolved: 0 }, "product signals use the digest");
  assert.equal(sent.length, 0);
  assert.match((await digest(db)).text, /Referrals: 1 referrers above 10 claims/);
  assert.equal(fixFor("referral_spike", null), "scripts/ops.ts referrals");
  await db.query("update referrals set claimed_at = $1::timestamptz - interval '24 hours'", [now]);
  assert.deepEqual(await referralSpike(db, settings, now), []);
  await db.query("update ops_findings set last_seen_at=now()-interval '16 minutes' where key='referral_spike'");
  assert.equal((await reconcile(db, await referralSpike(db, settings, now))).resolved.length, 1);
});

test("budget is all reservations, including unpaid, team and void; exactly 80% does not open", async () => {
  const db = (await testDatabase()).pool();
  await claims(db, 10);
  await db.query("update referrals set friend_month='2026-10-01', referrer_month='2026-10-01', state='void' where friend in ('friend0','friend1','friend2','friend3','friend4','friend5','friend6','friend7')");
  assert.deepEqual(await referralSpike(db, settings, now), []);
  await db.query("update referrals set friend_month='2026-10-01' where friend='friend8'");
  const [found] = await referralSpike(db, { ...settings, mode: "team" }, now);
  assert.equal(found.detail?.reserved_credits, 8500);
  assert.equal((await reconcile(db, [found])).opened.length, 1);
  // A month change leaves old reservations behind and the 24-hour claims are old.
  assert.deepEqual(await referralSpike(db, settings, new Date("2026-11-01T00:00Z")), []);
  await db.query("update ops_findings set last_seen_at=now()-interval '16 minutes' where key='referral_spike'");
  assert.equal((await reconcile(db, [])).resolved.length, 1);
  assert.equal((await db.query("select count(*)::int as n from referrals where friend_granted_at is not null")).rows[0].n, 0);
});
