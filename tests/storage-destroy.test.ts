import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { collectSnapshots, NotOwner } from "../src/storage/index.ts";
import { event, testCluster } from "./storage-helpers.ts";

const DAY = 24 * 60 * 60_000;

test("destroy deletes a bot's local file, log, snapshots and ownership, leaves other bots alone, and is idempotent", async () => {
  const { node, objects, admin } = await testCluster();
  const a = await node("http://a");
  const counts = async (bot: string) => {
    const { rows: [row] } = await admin.query(`
      select (select count(*) from bot_log where bot = $1)::int as log, (select count(*) from bot_snapshots where bot = $1)::int as snapshots,
        (select count(*) from bot_owners where bot = $1)::int as owners`, [bot]);
    return { ...row, objects: [...objects.objects.keys()].filter(key => key.startsWith(`snapshots/${bot}/`)).length };
  };
  const bots = ["bot", "bot--g123", "bot--preview-1", "bot--preview-1--g123", "other"];
  for (const bot of bots) {
    const db = await a.store.open(bot);
    await event(db, () => db.exec("create table t (id integer primary key, v text)"));
    for (let index = 0; index < 3; index++) {
      await event(db, () => db.exec("insert into t (v) values (?)", [bot]));
      await db.compact();
    }
    await event(db, () => db.exec("insert into t (v) values ('after the snapshot')"));
  }
  const kept = await a.store.open("other");
  assert.deepEqual(await counts("bot"), { log: 1, snapshots: 1, owners: 1, objects: 3 });

  await a.store.destroy("bot--preview-1");
  await a.store.destroy("bot");
  assert.deepEqual(await counts("bot"), { log: 0, snapshots: 0, owners: 0, objects: 0 });
  assert.deepEqual(readdirSync(a.dir).filter(name => name.startsWith("bot.")), []);
  for (const bot of bots.filter(bot => bot !== "other")) {
    assert.deepEqual(await counts(bot), { log: 0, snapshots: 0, owners: 0, objects: 0 });
    assert.ok(!existsSync(`${a.dir}/${bot}.sqlite`));
  }
  assert.deepEqual(await counts("other"), { log: 1, snapshots: 1, owners: 1, objects: 3 });
  assert.ok(existsSync(`${a.dir}/other.sqlite`));
  await event(kept, async () => assert.deepEqual(await kept.query("select count(*) as n from t", []), [{ n: 4 }]));

  // Again, and for a bot that never existed: nothing to do, nothing left behind.
  await a.store.destroy("bot");
  await a.store.destroy("never");
  assert.deepEqual(await counts("bot"), { log: 0, snapshots: 0, owners: 0, objects: 0 });
  assert.deepEqual(await counts("never"), { log: 0, snapshots: 0, owners: 0, objects: 0 });

  // Opened again, it starts empty: camel's own tables alone, with no rows.
  const fresh = await a.store.open("bot");
  await event(fresh, async () => {
    assert.deepEqual((await fresh.query("select name from sqlite_schema where type = 'table' order by name", [])).map(row => row.name), ["_camel_deliveries", "_camel_page_calls"]);
    assert.deepEqual(await fresh.query("select (select count(*) from _camel_deliveries) + (select count(*) from _camel_page_calls) as n", []), [{ n: 0 }]);
  });
});

test("destroy on a node that does not own the bot: NotOwner while the owner lives, a takeover once it is dead", async () => {
  const { node, kill, admin } = await testCluster();
  const a = await node("http://a"), b = await node("http://b");
  const db = await a.store.open("bot");
  await event(db, () => db.exec("create table t (id integer primary key)"));
  await assert.rejects(b.store.destroy("bot"), (error: Error) => error instanceof NotOwner && error.owner === "http://a");
  assert.equal((await admin.query("select count(*)::int as n from bot_log where bot = 'bot'")).rows[0].n, 1);

  // An event in flight on a stale owner cannot land after the bot is destroyed.
  await db.beginEvent();
  await db.exec("insert into t default values");
  await kill(a);
  await b.store.destroy("bot");
  await assert.rejects(db.commitEvent(), /lost ownership/);
  const { rows } = await admin.query("select (select count(*) from bot_log where bot = 'bot')::int as log, (select count(*) from bot_owners where bot = 'bot')::int as owners");
  assert.deepEqual(rows, [{ log: 0, owners: 0 }]);
});

test("snapshot GC deletes what a destroyed bot left behind, keeping none of it", async () => {
  const { node, objects, admin } = await testCluster();
  const a = await node("http://a");
  const db = await a.store.open("bot");
  await event(db, () => db.exec("create table t (id integer primary key)"));
  await a.store.destroy("bot");
  // Uploads a fenced owner made after the destroy: no bot owns them.
  for (const key of ["snapshots/bot/7-1.sqlite.gz", "snapshots/bot/8-1.sqlite.gz"]) await objects.put(key, new Uint8Array([1]));
  assert.deepEqual((await collectSnapshots({ db: admin, objects })).deleted, []);
  assert.deepEqual((await collectSnapshots({ db: admin, objects, now: Date.now() + DAY + 60_000 })).deleted.sort(), ["snapshots/bot/7-1.sqlite.gz", "snapshots/bot/8-1.sqlite.gz"]);
});
