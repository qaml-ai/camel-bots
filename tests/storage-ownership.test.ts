import { test } from "node:test";
import assert from "node:assert/strict";
import { LostClaim, NotOwner, Ownership } from "../src/storage/index.ts";
import { event, testCluster, testDatabase } from "./storage-helpers.ts";

test("one owner per bot: others are told who it is, and route there", async () => {
  const { node } = await testCluster();
  const a = await node("http://a"), b = await node("http://b");
  assert.equal(await a.store.route("bot"), "self");
  await a.store.open("bot");
  assert.equal(await a.store.route("bot"), "self");
  assert.deepEqual(await b.store.route("bot"), { node: "http://a" });
  await assert.rejects(b.store.open("bot"), (error: Error) => error instanceof NotOwner && error.owner === "http://a");
  // A release frees it at once.
  await a.store.release("bot");
  assert.equal(await b.store.route("bot"), "self");
  const database = await b.store.open("bot");
  assert.equal(database.claim.epoch, 2);
  assert.deepEqual(await a.store.route("bot"), { node: "http://b" });
});

test("fencing: a stale owner's commit and compaction are refused once another node took the bot", async () => {
  const { node, kill, admin } = await testCluster();
  const a = await node("http://a"), b = await node("http://b");
  const stale = await a.store.open("bot");
  await event(stale, () => stale.exec("create table t (id integer primary key, v text)"));
  // a is taken for dead (its heartbeat expired), though it still runs and still thinks it owns the bot.
  await stale.beginEvent();
  await stale.exec("insert into t (v) values ('stale')");
  await kill(a);
  const fresh = await b.store.open("bot");
  assert.equal(fresh.claim.epoch, 2);
  await assert.rejects(stale.commitEvent(), LostClaim);
  // Both snapshot the same position; the stale one's upload must not replace the one its successor recorded.
  assert.deepEqual(await fresh.compact(), { seq: 1 });
  await assert.rejects(stale.compact(), LostClaim);
  await event(fresh, () => fresh.exec("insert into t (v) values ('fresh')"));
  const { rows } = await admin.query("select seq, epoch from bot_log order by seq");
  assert.deepEqual(rows.map(row => [Number(row.seq), Number(row.epoch)]), [[2, 2]]);
  await kill(b);
  const c = await node("http://c");
  const third = await c.store.open("bot");
  await event(third, async () => assert.deepEqual(await third.query("select v from t", []), [{ v: "fresh" }]));
});

test("a node that cannot renew its heartbeat fences itself and stops serving", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  // The heartbeat's timers run on the test's clock, under a TTL no stalled machine reaches: with a real 600 ms one, a
  // busy runner had the node fence before it took the bot, and the fence was given a fixed 700 ms to come.
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const ownership = new Ownership(db, { node: "http://a", ttlMs: 60_000 });
  await ownership.start();
  const taken = await ownership.acquire("bot");
  assert.ok("claim" in taken);
  const reasons: string[] = [];
  ownership.onFence(reason => reasons.push(reason));
  assert.ok(ownership.holds(taken.claim));
  // The database stops answering this node: every renewal fails, until the time to renew by has passed.
  const query = db.query.bind(db);
  let refused = 0;
  (db as { query: unknown }).query = async () => { refused++; throw new Error("connection refused"); };
  const errors = console.error;
  console.error = () => {};
  try {
    for (let passed = 0; passed < ownership.ttlMs; passed += ownership.heartbeatMs) {
      t.mock.timers.tick(ownership.heartbeatMs);
      // The renewal that came due fails before the next does.
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally {
    console.error = errors;
    (db as { query: unknown }).query = query;
  }
  assert.ok(refused > 1, `${refused} renewals tried`);
  assert.deepEqual(reasons, ["heartbeat_expired"]);
  assert.ok(!ownership.holds(taken.claim));
  // It rejoins under a new session, and takes the bot back under a later epoch.
  const again = await ownership.acquire("bot");
  assert.ok("claim" in again && again.claim.epoch === 2 && again.claim.session !== taken.claim.session);
  ownership.stop();
});

test("a heartbeat that expired is never renewed: its node fences instead", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const ownership = new Ownership(db, { node: "http://a" });
  await ownership.start();
  const reasons: string[] = [];
  ownership.onFence(reason => reasons.push(reason));
  await db.query("update nodes set expires_at = now() - interval '1 millisecond'");
  const errors = console.error;
  console.error = () => {};
  try { await ownership.renew(); } finally { console.error = errors; }
  assert.deepEqual(reasons, ["heartbeat_replaced"]);
  ownership.stop();
});
