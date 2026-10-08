import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSnapshots, SnapshotGc } from "../src/storage/index.ts";
import { event, testCluster } from "./storage-helpers.ts";

const DAY = 24 * 60 * 60_000;

test("snapshot GC deletes unreferenced snapshots past the grace period, keeping each bot's newest two", async () => {
  const { node, kill, objects, admin } = await testCluster();
  const a = await node("http://a");
  const db = await a.store.open("bot");
  await event(db, () => db.exec("create table t (id integer primary key)"));
  for (let index = 0; index < 4; index++) {
    await event(db, () => db.exec("insert into t default values"));
    await db.compact();
  }
  // Compaction leaves the snapshots it supersedes to the collector.
  assert.deepEqual([...objects.objects.keys()].sort(), ["snapshots/bot/2-1.sqlite.gz", "snapshots/bot/3-1.sqlite.gz", "snapshots/bot/4-1.sqlite.gz", "snapshots/bot/5-1.sqlite.gz"]);
  // Orphans of a bot with no recorded snapshot (uploads whose owners were fenced; it exists: it has an ownership row),
  // those of a destroyed bot (none), and a key the collector does not know.
  await admin.query("insert into bot_owners (bot, epoch) values ('fenced', 2)");
  for (const key of ["snapshots/fenced/3-1.sqlite.gz", "snapshots/fenced/9-2.sqlite.gz", "snapshots/fenced/9-1.sqlite.gz", "snapshots/gone/4-1.sqlite.gz", "snapshots/gone/notes.txt"]) {
    await objects.put(key, new Uint8Array([1]));
  }

  // Within the grace period nothing goes.
  assert.deepEqual((await collectSnapshots({ db: admin, objects })).deleted, []);
  const { deleted, kept } = await collectSnapshots({ db: admin, objects, now: Date.now() + DAY + 60_000 });
  assert.deepEqual(deleted.sort(), ["snapshots/bot/2-1.sqlite.gz", "snapshots/bot/3-1.sqlite.gz", "snapshots/fenced/3-1.sqlite.gz", "snapshots/gone/4-1.sqlite.gz"]);
  assert.equal(kept, 4);
  assert.deepEqual([...objects.objects.keys()].sort(), ["snapshots/bot/4-1.sqlite.gz", "snapshots/bot/5-1.sqlite.gz", "snapshots/fenced/9-1.sqlite.gz", "snapshots/fenced/9-2.sqlite.gz", "snapshots/gone/notes.txt"]);

  // The referenced snapshot survives even when it is not among the newest two (a fenced owner's later uploads).
  for (const key of ["snapshots/bot/8-1.sqlite.gz", "snapshots/bot/9-1.sqlite.gz"]) await objects.put(key, new Uint8Array([1]));
  await collectSnapshots({ db: admin, objects, now: Date.now() + DAY + 60_000 });
  assert.deepEqual([...objects.objects.keys()].filter(key => key.startsWith("snapshots/bot/")).sort(), ["snapshots/bot/5-1.sqlite.gz", "snapshots/bot/8-1.sqlite.gz", "snapshots/bot/9-1.sqlite.gz"]);

  // And the bot still restores from it.
  await kill(a);
  const b = await node("http://b");
  const copy = await b.store.open("bot");
  await event(copy, async () => assert.deepEqual(await copy.query("select count(*) as n from t", []), [{ n: 4 }]));
});

test("one node collects at a time: the lease on gc:snapshots", async () => {
  const { node, kill, objects, admin } = await testCluster();
  const a = await node("http://a"), b = await node("http://b");
  const gcA = new SnapshotGc({ db: a.db, objects, ownership: a.ownership });
  const gcB = new SnapshotGc({ db: b.db, objects, ownership: b.ownership });
  const logs = console.log;
  console.log = () => {};
  try {
    await admin.query("insert into bot_owners (bot, epoch) values ('x', 1)");
    await objects.put("snapshots/x/1-1.sqlite.gz", new Uint8Array([1]));
    for (const seq of [2, 3]) await objects.put(`snapshots/x/${seq}-1.sqlite.gz`, new Uint8Array([1]));
    assert.deepEqual(await gcA.run(Date.now() + 2 * DAY), { deleted: ["snapshots/x/1-1.sqlite.gz"], kept: 2 });
    assert.equal(await gcB.run(Date.now() + 2 * DAY), undefined);
    await kill(a);
    assert.deepEqual(await gcB.run(Date.now() + 2 * DAY), { deleted: [], kept: 2 });
    const { rows } = await admin.query("select node from bot_owners where bot = 'gc:snapshots'");
    assert.deepEqual(rows, [{ node: "http://b" }]);
  } finally { console.log = logs; }
});
