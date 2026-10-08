import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeRecord, encodeRecord } from "../src/storage/log.ts";
import { classify } from "../src/storage/sql-text.ts";
import { NoSuchKey, type S3Client } from "@aws-sdk/client-s3";
import { FsObjectStore, MemoryObjectStore, S3ObjectStore, SqlRefused } from "../src/storage/index.ts";
import { tempDir } from "./storage-helpers.ts";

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

test("log records round-trip every kind of step", () => {
  const steps = [
    { type: "changeset" as const, bytes: new Uint8Array([1, 2, 3]) },
    { type: "schema" as const, sql: "create table t (id integer primary key, v text default 'é')" },
    { type: "sequence" as const, rows: [{ name: "t", seq: 7 }] },
  ];
  assert.deepEqual(decodeRecord(encodeRecord(steps)), steps);
  assert.throws(() => decodeRecord(encodeRecord(steps).subarray(0, 8)), /Truncated/);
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
