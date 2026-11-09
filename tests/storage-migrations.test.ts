import { test } from "node:test";
import assert from "node:assert/strict";
import { event, testCluster } from "./storage-helpers.ts";

const first = "create table items (id integer primary key, value text); insert into items values (1, 'a;b');";
const second = "alter table items add column enabled integer; update items set enabled = 1;";

test("migrations apply once per store, preserve checksums through restore, and refuse edits", async () => {
  const { node } = await testCluster();
  const a = await node("http://a");
  for (const id of ["bot--g123", "bot--g456", "bot"]) {
    const db = await a.store.open(id);
    await db.migrate([first]);
    await db.migrate([first]);
    await db.migrate([first, second]);
    await event(db, async () => {
      assert.deepEqual(await db.query("select * from items"), [{ id: 1, value: "a;b", enabled: 1 }]);
      assert.deepEqual(await db.query("select count(*) as n from _camel_migrations"), [{ n: 2 }]);
      await assert.rejects(db.exec("delete from _camel_migrations"), /authorized/);
    });
  }
  await a.store.release("bot");
  const restored = await a.store.open("bot--g123");
  await restored.migrate([first, second]);
  await assert.rejects(restored.migrate([first + " ", second]), /changed/);
  await assert.rejects(restored.migrate([first]), /removed/);
});

test("failed migrations roll back all pending scripts and remain retryable", async () => {
  const { node } = await testCluster();
  const a = await node("http://a");
  const db = await a.store.open("bot");
  await assert.rejects(db.migrate([first, "insert into missing values (1)"]), /migration failed/i);
  await event(db, async () => assert.deepEqual(await db.query("select name from sqlite_schema where name in ('items', '_camel_migrations')"), []));
  await db.migrate([first]);
  await assert.rejects(db.migrate([first, "attach database ':memory:' as outside"]), /authorized/);
  await event(db, async () => assert.deepEqual(await db.query("select count(*) as n from _camel_migrations"), [{ n: 1 }]));
});

test("idle handles close while active events stay open, and guilds keep routing to their bot owner", async () => {
  const { node } = await testCluster();
  const a = await node("http://a"), b = await node("http://b");
  const db = await a.store.open("bot--g123");
  assert.deepEqual(await b.store.route("bot--g456"), { node: "http://a" });
  await assert.rejects(b.store.open("bot--g456"), /served by/);
  await db.beginEvent();
  await a.store.evictIdle(Infinity);
  await db.exec("create table t (id integer primary key)");
  await db.commitEvent();
  await a.store.evictIdle(Infinity);
  const reopened = await a.store.open("bot--g123");
  assert.notEqual(reopened, db);
  await event(reopened, async () => assert.deepEqual(await reopened.query("select * from t"), []));
  const sibling = await a.store.open("bot--g456");
  assert.equal(reopened.worker, sibling.worker);
});
