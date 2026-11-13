import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_LIMITS, LocalDatabase } from "../src/storage/local-db.ts";
import { decodeRecord, encodeRecord } from "../src/storage/log.ts";
import { classify } from "../src/storage/sql-text.ts";
import { NoSuchKey, type S3Client } from "@aws-sdk/client-s3";
import { FsObjectStore, MemoryObjectStore, S3ObjectStore, SqlRefused } from "../src/storage/index.ts";
import { dump, tempDir } from "./storage-helpers.ts";

test("classify: schema changes, one statement per call, no CREATE TABLE ... AS", () => {
  for (const sql of ["create table t (id integer primary key)", "  -- note\n/* x */ CREATE INDEX i ON t(v);", "drop table t", "alter table t add column v", "create unique index i on t(v)"]) {
    assert.equal(classify(sql), "schema", sql);
  }
  for (const sql of ["select 1", "insert into t values ('create table x; drop table y')", "with c as (select 1) select * from c;", "select \"create\" from t", "explain create table t (id)"]) {
    assert.equal(classify(sql), "other", sql);
  }
  assert.equal(classify("create trigger tr after insert on t begin insert into a values (case when new.v then 1 else 2 end); update b set n = n + 1; end"), "schema");
  for (const sql of ["select 1; select 2", "insert into t values (1);drop table t", "", " ; ", "-- only a comment"]) {
    assert.throws(() => classify(sql), SqlRefused, JSON.stringify(sql));
  }
  assert.throws(() => classify("create table c as select * from t"), /AS SELECT/);
  assert.throws(() => classify("create table if not exists main.c as select 1"), /AS SELECT/);
  assert.equal(classify("create table c (id integer primary key, v text check (v in ('as')))"), "schema");
  assert.equal(classify("create table c (id integer primary key, total integer generated always as (id * 2))"), "schema");
});

test("commitTransaction at depth 0 is refused as out of order, as rollbackTransaction does, and a real depth still commits", () => {
  const local = new LocalDatabase(join(tempDir(), "depth.sqlite"), DEFAULT_LIMITS);
  local.restore({ rows: [] });
  // With none open, depth 0 matched the empty stack and released a savepoint that was never made.
  local.begin();
  assert.throws(() => local.commitTransaction(0), (error: Error) => error instanceof SqlRefused && /a transaction ended out of order/.test(error.message));
  assert.throws(() => local.rollbackTransaction(0), /a transaction ended out of order/);
  local.abort();
  // The depth beginTransaction gave commits; nested, the innermost first.
  local.begin();
  assert.equal(local.beginTransaction(), 1);
  assert.equal(local.beginTransaction(), 2);
  local.commitTransaction(2);
  local.commitTransaction(1);
  assert.throws(() => local.commitTransaction(), /No transaction is open/);
  local.abort();
  local.close();
});

test("log records round-trip every kind of step", () => {
  const steps = [
    { type: "changeset" as const, bytes: new Uint8Array([1, 2, 3]) },
    { type: "schema" as const, sql: "create table t (id integer primary key, v text default 'é')" },
    { type: "sequence" as const, rows: [{ name: "t", seq: 7 }] },
  ];
  assert.deepEqual(decodeRecord(encodeRecord(steps)), steps);
  assert.throws(() => decodeRecord(encodeRecord(steps).subarray(0, 8)), /Truncated/);
});

test("the commit says whether the handler wrote, the delivery's row aside, building the changeset once; the record replays the same", () => {
  const dir = tempDir();
  // This checks changeset accounting, not statement speed; leave room for shared runners.
  const limits = { ...DEFAULT_LIMITS, statementMs: 10_000 };
  const local = new LocalDatabase(join(dir, "once.sqlite"), limits);
  local.restore({ rows: [] });
  const records: Array<{ seq: number; record: Uint8Array; hash: Uint8Array }> = [];
  const commit = (delivery?: string) => {
    const prepared = local.prepareCommit(delivery)!;
    local.finishCommit({ seq: prepared.seq, hash: prepared.hash });
    records.push(prepared);
    return { wrote: prepared.wrote, steps: decodeRecord(prepared.record).map(step => step.type) };
  };
  local.begin();
  local.exec("create table big (id integer primary key, v text not null)", []);
  // The first delivery: its row (its table is there from the restore), not the handler's.
  assert.deepEqual(commit("inbox:0"), { wrote: false, steps: ["schema", "changeset"] });

  // Count what each changeset built: the handler's 2,000 rows must be built once.
  const session = Object.getPrototypeOf(new DatabaseSync(":memory:").createSession()) as { changeset(): Uint8Array };
  const original = session.changeset;
  const built: number[] = [];
  session.changeset = function (this: unknown) { const bytes = original.call(this); built.push(bytes.byteLength); return bytes; };
  try {
    local.begin();
    local.exec("with recursive n(i) as (select 1 union all select i + 1 from n where i < 2000) insert into big (id, v) select i, hex(randomblob(50)) from n", []);
    // Its rows, then the delivery's in a step of its own.
    assert.deepEqual(commit("inbox:1"), { wrote: true, steps: ["changeset", "changeset"] });
  } finally { session.changeset = original; }
  assert.equal(built.filter(bytes => bytes > 10_000).length, 1, `changesets built: ${built.join(", ")}`);
  // Nothing but the delivery's row: it didn't write. Nor in a transaction it left open, which the commit rolls back.
  local.begin();
  assert.deepEqual(commit("inbox:2"), { wrote: false, steps: ["changeset"] });
  local.begin();
  local.beginTransaction();
  local.exec("delete from big", []);
  assert.deepEqual(commit("inbox:3"), { wrote: false, steps: ["changeset"] });
  // Without a delivery: one step, as before.
  local.begin();
  local.exec("update big set v = 'x' where id = 1", []);
  assert.deepEqual(commit(), { wrote: true, steps: ["changeset"] });

  // Replaying the log gives the same database.
  const copy = new LocalDatabase(join(dir, "copy.sqlite"), limits);
  copy.restore({ rows: records.map(({ seq, record, hash }) => ({ seq, record, hash })) });
  copy.close();
  local.close();
  assert.equal(dump(join(dir, "copy.sqlite")), dump(join(dir, "once.sqlite")));
});

for (const [name, make] of [["memory", () => new MemoryObjectStore()], ["filesystem", () => new FsObjectStore(tempDir())]] as const) {
  test(`${name} object store: put, get, overwrite, delete, missing`, async () => {
    const store = make();
    assert.equal(await store.get("snapshots/a/1.sqlite.gz"), undefined);
    await store.put("snapshots/a/1.sqlite.gz", new Uint8Array([1, 2]));
    await store.put("snapshots/a/1.sqlite.gz", new Uint8Array([3]));
    assert.deepEqual(await store.get("snapshots/a/1.sqlite.gz"), new Uint8Array([3]));
    await store.put("snapshots/b/2.sqlite.gz", new Uint8Array([4]));
    await store.put("other/c", new Uint8Array([5]));
    const listed = [];
    for await (const object of store.list("snapshots/")) listed.push(object);
    assert.deepEqual(listed.map(object => object.key).sort(), ["snapshots/a/1.sqlite.gz", "snapshots/b/2.sqlite.gz"]);
    assert.ok(listed.every(object => Math.abs(object.modified.getTime() - Date.now()) < 60_000));
    await store.delete("snapshots/a/1.sqlite.gz");
    await store.delete("snapshots/a/1.sqlite.gz");
    assert.equal(await store.get("snapshots/a/1.sqlite.gz"), undefined);
  });
}

test("filesystem object store keeps keys inside its root", async () => {
  const store = new FsObjectStore(tempDir());
  await assert.rejects(store.put("../escape", new Uint8Array([1])), /outside the store/);
});

test("S3 object store: prefixed keys, and a missing key reads as undefined", async () => {
  const objects = new Map<string, Uint8Array>();
  const client = {
    async send(command: { constructor: { name: string }; input: { Bucket: string; Key: string; Body?: Uint8Array; Prefix?: string; ContinuationToken?: string } }) {
      assert.equal(command.input.Bucket, "bots");
      const { Key } = command.input;
      if (command.constructor.name === "ListObjectsV2Command") {
        // One key per page, to walk the continuation.
        const keys = [...objects.keys()].filter(key => key.startsWith(command.input.Prefix!)).sort();
        const index = Number(command.input.ContinuationToken ?? 0);
        return { Contents: keys.slice(index, index + 1).map(key => ({ Key: key, LastModified: new Date(0) })), IsTruncated: index + 1 < keys.length, NextContinuationToken: String(index + 1) };
      }
      if (command.constructor.name === "PutObjectCommand") { objects.set(Key, command.input.Body!); return {}; }
      if (command.constructor.name === "DeleteObjectCommand") { objects.delete(Key); return {}; }
      const body = objects.get(Key);
      if (!body) throw new NoSuchKey({ message: "missing", $metadata: {} });
      return { Body: { transformToByteArray: async () => body } };
    },
  };
  const store = new S3ObjectStore(client as unknown as S3Client, { bucket: "bots", prefix: "prod/" });
  await store.put("snapshots/a/1-1.sqlite.gz", new Uint8Array([9]));
  assert.deepEqual([...objects.keys()], ["prod/snapshots/a/1-1.sqlite.gz"]);
  assert.deepEqual(await store.get("snapshots/a/1-1.sqlite.gz"), new Uint8Array([9]));
  await store.put("snapshots/b/2-1.sqlite.gz", new Uint8Array([8]));
  const listed = [];
  for await (const object of store.list("snapshots/")) listed.push(object.key);
  assert.deepEqual(listed, ["snapshots/a/1-1.sqlite.gz", "snapshots/b/2-1.sqlite.gz"]);
  await store.delete("snapshots/a/1-1.sqlite.gz");
  assert.equal(await store.get("snapshots/a/1-1.sqlite.gz"), undefined);
});


test("the default database cap is 400 MiB; existing stores get a raised cap on restore and reopen", () => {
  assert.equal(DEFAULT_LIMITS.maxBytes, 400 * 1024 * 1024);
  // Scale the old and new caps down to keep this regression small.
  const oldCap = 128 * 1024;
  const path = join(tempDir(), "raised.sqlite");
  const old = new LocalDatabase(path, { ...DEFAULT_LIMITS, maxBytes: oldCap });
  old.restore({ rows: [] });
  old.begin();
  old.exec("create table t (id integer primary key, value blob)", []);
  old.exec("insert into t values (1, ?)", [Buffer.alloc(64 * 1024, 1)]);
  const first = old.prepareCommit()!;
  old.finishCommit(first);
  old.begin();
  assert.throws(() => old.exec("insert into t values (2, ?)", [Buffer.alloc(oldCap, 2)]), /database is full/);
  old.abort();
  const snapshot = old.snapshot(0)!;
  const idle = old.closeIdle();
  for (const mode of ["reopen", "restore"] as const) {
    const upgraded = new LocalDatabase(path, { ...DEFAULT_LIMITS, maxBytes: oldCap * 4 });
    try {
      if (mode === "reopen") assert.equal(upgraded.reopen(idle), true);
      else upgraded.restore({ snapshot: { ...snapshot, key: "before-upgrade" }, rows: [] });
      upgraded.begin();
      upgraded.exec("insert into t values (2, ?)", [Buffer.alloc(oldCap, 2)]);
      const next = upgraded.prepareCommit()!;
      upgraded.finishCommit(next);
      upgraded.begin();
      assert.deepEqual(upgraded.query("select id, length(value) as bytes from t order by id", []), [
        { id: 1, bytes: 64 * 1024 }, { id: 2, bytes: oldCap },
      ]);
      upgraded.abort();
    } finally { upgraded.close(); }
  }
});
