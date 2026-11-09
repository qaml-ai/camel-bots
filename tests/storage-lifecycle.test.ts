import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { BotDatabase } from "../src/storage/bot-database.ts";
import { event, testCluster } from "./storage-helpers.ts";

const write = async (db: BotDatabase) => {
  await event(db, async () => {
    await db.exec("create table t (id integer primary key, value text)");
    await db.exec("insert into t values (1, 'kept')");
  });
};

test("only guild handles idle-close; unchanged local caches reopen without snapshot reads", async () => {
  const { node, objects } = await testCluster();
  const a = await node("http://a");
  const root = await a.store.open("bot"), preview = await a.store.open("bot--preview-1");
  const guild = await a.store.open("bot--g123");
  await write(guild);
  await guild.compact();
  let reads = 0;
  const get = objects.get.bind(objects);
  objects.get = async key => { reads++; return get(key); };
  await a.store.evictIdle(Infinity);
  assert.equal(await a.store.open("bot"), root);
  assert.equal(await a.store.open("bot--preview-1"), preview);
  const reopened = await a.store.open("bot--g123");
  assert.notEqual(reopened, guild);
  await event(reopened, async () => assert.deepEqual(await reopened.query("select value from t"), [{ value: "kept" }]));
  assert.equal(reads, 0);
  await event(reopened, () => reopened.exec("insert into t values (2, 'later')"));
  await a.store.evictIdle(Infinity);
  const again = await a.store.open("bot--g123");
  await event(again, async () => assert.equal((await again.query("select * from t")).length, 2));
  assert.equal(reads, 0, "post-snapshot log position is reusable too");
});

test("missing, changed and stale idle caches restore from durable storage", async () => {
  const { node, objects, workers } = await testCluster();
  const a = await node("http://a");
  let reads = 0;
  const get = objects.get.bind(objects);
  objects.get = async key => { reads++; return get(key); };
  for (const cause of ["missing", "corrupt", "stale"] as const) {
    const id = `bot-${cause}--g123`;
    const db = await a.store.open(id);
    await write(db);
    await db.compact();
    await a.store.evictIdle(Infinity);
    if (cause === "missing") rmSync(`${a.dir}/${id}.sqlite`);
    if (cause === "corrupt") writeFileSync(`${a.dir}/${id}.sqlite`, "broken");
    if (cause === "stale") {
      // A different cache under the same owner advanced the log after this handle closed.
      mkdirSync(a.dir + "/other", { recursive: true });
      const other = await BotDatabase.open({ bot: id, dir: a.dir + "/other", db: a.db, objects, ownership: a.ownership, claim: db.claim, workers });
      await event(other, () => other.exec("insert into t values (2, 'advanced')"));
      await other.close();
    }
    const before = reads;
    const restored = await a.store.open(id);
    await event(restored, async () => assert.deepEqual(await restored.query("select value from t where id = 1"), [{ value: "kept" }]));
    assert.equal(reads, before + 1);
    if (cause === "stale") await event(restored, async () => assert.equal((await restored.query("select * from t")).length, 2));
  }
});

test("drain snapshots 74 stores and groups in parallel before releasing routing ownership", { timeout: 60_000 }, async t => {
  const { node, objects } = await testCluster();
  const a = await node("http://a");
  const ids = ["first", "second"].flatMap(bot => [bot, ...Array.from({ length: 36 }, (_, i) => `${bot}--g${i + 1}`)]);
  for (const id of ids) await write(await a.store.open(id));
  let proceed!: () => void, allStarted!: () => void;
  const gate = new Promise<void>(resolve => { proceed = resolve; });
  const started = new Promise<void>(resolve => { allStarted = resolve; });
  const put = objects.put.bind(objects);
  let count = 0;
  objects.put = async (key, data) => {
    if (++count === ids.length) allStarted();
    await gate;
    return put(key, data);
  };
  t.after(() => proceed());
  const closing = a.store.close();
  let timeout!: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([started, new Promise<void>((_, reject) => { timeout = setTimeout(() => reject(new Error("compactions ran serially")), 10000); })]);
  } finally { clearTimeout(timeout); proceed(); }
  assert.equal(count, ids.length);
  assert.equal(await a.ownership.owner("first"), "http://a");
  proceed();
  await closing;
  assert.equal(await a.ownership.owner("first"), undefined);
});

test("failed restoration releases the newly acquired store claim", async () => {
  const { node, objects } = await testCluster();
  const a = await node("http://a");
  const db = await a.store.open("bot");
  await write(db);
  await db.compact();
  await a.store.release("bot");
  const get = objects.get.bind(objects);
  objects.get = async () => { throw new Error("snapshot unavailable"); };
  await assert.rejects(a.store.open("bot"), /snapshot unavailable/);
  assert.equal(await a.ownership.owner("bot"), undefined);
  objects.get = get;
  await a.store.open("bot");
});
