import { test } from "node:test";
import assert from "node:assert/strict";
import { Ownership } from "../src/storage/index.ts";
import { testCluster, testDatabase } from "./storage-helpers.ts";

test("one owner per actor lease: others are told who it is, route there, and take over on release or expiry", async () => {
  const { node, kill } = await testCluster();
  const a = await node("http://a"), b = await node("http://b");
  assert.equal(await a.ownership.route("actor:1"), "self");
  const first = await a.ownership.acquire("actor:1");
  assert.ok("claim" in first && first.claim.epoch === 1);
  assert.equal(await a.ownership.route("actor:1"), "self");
  assert.deepEqual(await b.ownership.route("actor:1"), { node: "http://a" });
  const refused = await b.ownership.acquire("actor:1");
  assert.deepEqual(refused, { owner: "http://a" });

  // A release frees the lease at once.
  await a.ownership.release(first.claim);
  assert.equal(await b.ownership.route("actor:1"), "self");
  const second = await b.ownership.acquire("actor:1");
  assert.ok("claim" in second && second.claim.epoch === 2);
  assert.deepEqual(await a.ownership.route("actor:1"), { node: "http://b" });

  // Expiry lets a live node take over under a higher epoch.
  await kill(b);
  assert.equal(await a.ownership.route("actor:1"), "self");
  const third = await a.ownership.acquire("actor:1");
  assert.ok("claim" in third && third.claim.epoch === 3);
  const c = await node("http://c");
  assert.deepEqual(await c.ownership.route("actor:1"), { node: "http://a" });
});

test("a node that cannot renew its heartbeat fences itself and stops serving", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const ownership = new Ownership(db, { node: "http://a", ttlMs: 60_000 });
  await ownership.start();
  const taken = await ownership.acquire("actor:heartbeat");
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
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally {
    console.error = errors;
    (db as { query: unknown }).query = query;
  }
  assert.ok(refused > 1, `${refused} renewals tried`);
  assert.deepEqual(reasons, ["heartbeat_expired"]);
  assert.ok(!ownership.holds(taken.claim));
  // It rejoins under a new session, and takes the actor back under a later epoch.
  const again = await ownership.acquire("actor:heartbeat");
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
