import { test } from "node:test";
import assert from "node:assert/strict";
import { workerdAvailable } from "../src/runtime/index.ts";
import { event, testCluster } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const first = "create table items (id integer primary key, value text); insert into items values (1, 'a;b');";
const second = "alter table items add column enabled integer; update items set enabled = 1;";

test("migrations apply once per shard, preserve checksums across release/reopen, and refuse edits", { skip }, async () => {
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
      await assert.rejects(db.exec("delete from _camel_migrations"), /Not allowed|authorized/);
    });
  }
  await a.store.release("bot");
  const reopened = await a.store.open("bot--g123");
  await reopened.migrate([first, second]);
  await assert.rejects(reopened.migrate([first + " ", second]), /changed/);
  await assert.rejects(reopened.migrate([first]), /removed/);
});

test("failed migrations roll back all pending scripts and remain retryable", { skip }, async () => {
  const { node } = await testCluster();
  const a = await node("http://a");
  const db = await a.store.open("bot-fail");
  await assert.rejects(db.migrate([first, "insert into missing values (1)"]), /migration failed/i);
  await event(db, async () => assert.deepEqual(await db.query("select name from sqlite_schema where name in ('items', '_camel_migrations')"), []));
  await db.migrate([first]);
  await assert.rejects(db.migrate([first, "attach database ':memory:' as outside"]), /Not allowed|authorized/);
  await event(db, async () => assert.deepEqual(await db.query("select count(*) as n from _camel_migrations"), [{ n: 1 }]));
});

test("migration DML with triggers and semicolons in strings persists across reopen", { skip }, async () => {
  const { node } = await testCluster();
  const a = await node("http://a");
  const db = await a.store.open("clock--g123");
  const script = `
    -- A semicolon in a string and trigger body is not a script boundary.
    create table clock (id integer primary key, at text, nonce integer, note text);
    create table audit (id integer primary key, at text, nonce integer);
    create trigger clock_insert after insert on clock begin
      insert into audit values (new.id, datetime('now'), (random() % 1000000));
      update clock set note = 'one;two' where id = new.id;
    end;
    insert into clock (id, at, nonce) values (1, datetime('now'), (random() % 1000000));
    update clock set nonce = (random() % 1000000) where id = 1;
    /* A trailing comment is not an empty statement to execute. */
  `;
  await db.migrate([script]);
  let original: unknown;
  await event(db, async () => { original = [await db.query("select * from clock"), await db.query("select * from audit")]; });
  await a.store.release("clock");
  const reopened = await a.store.open("clock--g123");
  await event(reopened, async () => assert.deepEqual([await reopened.query("select * from clock"), await reopened.query("select * from audit")], original));
});
