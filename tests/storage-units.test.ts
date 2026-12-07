import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "../src/storage/sql-text.ts";
import { DEFAULT_LIMITS, FsObjectStore, MemoryObjectStore, S3ObjectStore, SqlRefused } from "../src/storage/index.ts";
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

test("S3 object store: prefixed keys, SigV4 headers, pagination, and missing key reads as undefined", async () => {
  const objects = new Map<string, Uint8Array>();
  const requests: Array<{ method: string; url: string; auth: string | null }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    requests.push({ method, url: url.toString(), auth: headers.get("authorization") });
    assert.match(headers.get("authorization") ?? "", /^AWS4-HMAC-SHA256 Credential=test-key\/\d{8}\/auto\/s3\/aws4_request,/);
    assert.ok(headers.get("x-amz-date"));
    assert.ok(headers.get("x-amz-content-sha256"));
    if (method === "GET" && url.searchParams.get("list-type") === "2") {
      assert.equal(url.pathname, "/bots");
      const prefix = url.searchParams.get("prefix") ?? "";
      // One key per page, to walk the continuation.
      const keys = [...objects.keys()].filter(key => key.startsWith(prefix)).sort();
      const index = Number(url.searchParams.get("continuation-token") ?? 0);
      const slice = keys.slice(index, index + 1);
      const truncated = index + 1 < keys.length;
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<ListBucketResult>",
        ...slice.map(key => `<Contents><Key>${key}</Key><LastModified>1970-01-01T00:00:00.000Z</LastModified></Contents>`),
        `<IsTruncated>${truncated}</IsTruncated>`,
        ...(truncated ? [`<NextContinuationToken>${index + 1}</NextContinuationToken>`] : []),
        "</ListBucketResult>",
      ].join("");
      return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
    }
    assert.ok(url.pathname.startsWith("/bots/"));
    const key = url.pathname.slice("/bots/".length).split("/").map(decodeURIComponent).join("/");
    if (method === "PUT") {
      const body = init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array(await new Response(init?.body).arrayBuffer());
      objects.set(key, body);
      return new Response(null, { status: 200 });
    }
    if (method === "DELETE") {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    const body = objects.get(key);
    if (!body) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    return new Response(new Uint8Array(body), { status: 200 });
  }) as typeof globalThis.fetch;

  const store = new S3ObjectStore({
    bucket: "bots",
    endpoint: "https://acct123.r2.cloudflarestorage.com",
    accessKeyId: "test-key",
    secretAccessKey: "test-secret",
    prefix: "prod/",
    fetch: fakeFetch,
  });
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

test("S3ObjectStore with R2 endpoint uses custom host and path-style SigV4 presigned GET", async () => {
  const store = new S3ObjectStore({
    bucket: "camel-bots-pictures",
    endpoint: "https://acct123.r2.cloudflarestorage.com",
    region: "auto",
    forcePathStyle: true,
    accessKeyId: "r2-key",
    secretAccessKey: "r2-secret",
  });
  assert.equal(await store.host(), "acct123.r2.cloudflarestorage.com");
  const url = new URL(await store.signedGet("p/bot/guild/pic_test.jpg", "image/jpeg", 600));
  assert.equal(url.protocol, "https:");
  assert.equal(url.host, "acct123.r2.cloudflarestorage.com");
  assert.equal(url.pathname, "/camel-bots-pictures/p/bot/guild/pic_test.jpg");
  assert.equal(url.searchParams.get("X-Amz-Expires"), "600");
  assert.equal(url.searchParams.get("response-content-type"), "image/jpeg");
  assert.equal(url.searchParams.get("response-content-disposition"), "inline");
  assert.match(url.searchParams.get("X-Amz-Signature")!, /^[a-f0-9]{64}$/);
});

test("the default database cap is 400 MiB", () => {
  assert.equal(DEFAULT_LIMITS.maxBytes, 400 * 1024 * 1024);
});
