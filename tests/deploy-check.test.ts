// The deploy check (src/ops/deploy-check.ts): gateway messages since a time, by lateness (inbox time less the time in
// the Discord id) and whether they ran; own apps that can't be used now are left out. Real Postgres.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { deployCheck } from "../src/ops/deploy-check.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
after(async () => { await pg?.close(); });
beforeEach(async () => { await pg?.db.query("delete from event_inbox"); });

/** A Discord id made `agoMs` ago. */
const idAt = (agoMs: number) => String((BigInt(Date.now() - agoMs) - 1420070400000n) << 22n);

async function row(key: string, { createdAgoMs = 0, done = true, dropped = null as string | null } = {}) {
  await pg!.db.query(`insert into event_inbox (key, events, created_at, done_at, dropped) values ($1, '[]', now() - make_interval(secs => $2), case when $3 then now() end, $4)`,
    [key, createdAgoMs / 1000, done, dropped]);
}

test("ok, late, lost and none; other events and unusable own apps don't count", { skip }, async () => {
  const since = new Date(Date.now() - 600_000);
  assert.equal((await deployCheck(pg!.db, { since })).state, "none");

  await row(`shared:MESSAGE_CREATE:${idAt(200)}`);
  await row(`app:700000000000000001:MESSAGE_CREATE:${idAt(1_000)}`);
  await row(`interaction:${idAt(0)}`, { done: false, createdAgoMs: 400_000 });
  let report = await deployCheck(pg!.db, { since, lateMs: 15_000 });
  assert.equal(report.state, "ok", JSON.stringify(report));
  assert.equal(report.messages, 2, "messages only");
  assert.ok(report.lateMs!.max >= 900 && report.lateMs!.max < 5_000, JSON.stringify(report.lateMs));

  const fresh = `shared:MESSAGE_CREATE:${idAt(500)}`;
  await row(fresh, { done: false });
  report = await deployCheck(pg!.db, { since });
  assert.deepEqual([report.state, report.pending], ["lost", 1], "even a fresh pending message keeps the deploy gate closed");
  await pg!.db.query("delete from event_inbox where done_at is null");

  await row(`shared:MESSAGE_CREATE:${idAt(40_000)}`);
  report = await deployCheck(pg!.db, { since, lateMs: 15_000 });
  assert.deepEqual([report.state, report.late], ["late", 1]);

  await row(`shared:MESSAGE_CREATE:${idAt(300_000)}`, { createdAgoMs: 299_000, done: false });
  report = await deployCheck(pg!.db, { since, lateMs: 15_000, pendingMs: 180_000 });
  assert.deepEqual([report.state, report.pending], ["lost", 1], "not run 3 minutes on");

  await pg!.db.query("delete from event_inbox where done_at is null");
  await row(`shared:MESSAGE_CREATE:${idAt(500)}`, { dropped: "attempts" });
  report = await deployCheck(pg!.db, { since });
  assert.deepEqual([report.state, report.dropped], ["lost", 1]);

  // A given-up message of an own app that isn't ready (here: not known at all) is the app's, not the deploy's.
  await pg!.db.query("delete from event_inbox where dropped is not null");
  await row(`app:700000000000000009:MESSAGE_CREATE:${idAt(500)}`, { dropped: "attempts" });
  report = await deployCheck(pg!.db, { since });
  assert.equal(report.dropped, 0);

  // Before `since`: not this deploy's.
  report = await deployCheck(pg!.db, { since: new Date(Date.now() + 1_000) });
  assert.equal(report.state, "none");
});
