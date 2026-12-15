import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  R2ObjectStore,
  presignS3Get,
  type R2BucketLike,
  type R2ListOptionsLike,
  type R2ObjectBodyLike,
  type R2ObjectsLike,
} from "../src/storage/r2-object-store.ts";
import {
  CfWorkerdClient,
  CfWorkerdExec,
  CfWorkerdHttpError,
  type CfWebSocketLike,
  type ServiceBindingFetcher,
} from "../src/runtime/cf-workerd-client.ts";

class FakeR2Bucket implements R2BucketLike {
  readonly items = new Map<string, { bytes: Uint8Array; uploaded: Date }>();
  readonly pageSize: number;

  constructor(pageSize = 1000) {
    this.pageSize = pageSize;
  }

  async put(key: string, value: Uint8Array): Promise<void> {
    this.items.set(key, { bytes: new Uint8Array(value), uploaded: new Date("2026-11-26T00:00:00Z") });
  }

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    const entry = this.items.get(key);
    if (!entry) return null;
    const copy = new Uint8Array(entry.bytes);
    return {
      key,
      uploaded: entry.uploaded,
      async arrayBuffer() {
        return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
      },
    };
  }

  async delete(key: string): Promise<void> {
    this.items.delete(key);
  }

  async list(options: R2ListOptionsLike = {}): Promise<R2ObjectsLike> {
    const prefix = options.prefix ?? "";
    const matching = [...this.items.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const offset = options.cursor ? Number(options.cursor) : 0;
    const limit = Math.min(options.limit ?? this.pageSize, this.pageSize);
    const slice = matching.slice(offset, offset + limit);
    const nextOffset = offset + slice.length;
    const truncated = nextOffset < matching.length;
    return {
      objects: slice.map(([key, v]) => ({ key, uploaded: v.uploaded })),
      truncated,
      ...(truncated ? { cursor: String(nextOffset) } : {}),
    };
  }
}

/** Independent Node `node:crypto` SigV4 reference verifier. */
function computeReferenceSigV4(params: {
  url: string;
  secretAccessKey: string;
  region: string;
}): string {
  const parsed = new URL(params.url);
  const rawQuery = parsed.search.slice(1);
  const pairs = rawQuery
    .split("&")
    .filter((part) => part.length > 0 && !part.startsWith("X-Amz-Signature="));
  const canonicalQuery = pairs.join("&");
  const canonicalHeaders = `host:${parsed.host.toLowerCase()}\n`;
  const signedHeaders = "host";
  const canonicalRequest = [
    "GET",
    parsed.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const amzDate = parsed.searchParams.get("X-Amz-Date")!;
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`;
  const canonicalHash = createHash("sha256").update(canonicalRequest).digest("hex");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    canonicalHash,
  ].join("\n");

  const hmac = (key: Buffer | string, data: string) =>
    createHmac("sha256", key).update(data).digest();
  const kDate = hmac(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, params.region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  return hmac(kSigning, stringToSign).toString("hex");
}

class FakeCfWebSocket implements CfWebSocketLike {
  accepted = false;
  closedCode?: number;
  closedReason?: string;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: any) => void>>();

  accept(): void {
    this.accepted = true;
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    this.sent.push(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
  }

  close(code?: number, reason?: string): void {
    this.closedCode = code;
    this.closedReason = reason;
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }
}

// ============================================================================
// R2ObjectStore tests
// ============================================================================

test("R2ObjectStore: put, get, delete, and paginated list with prefix", async () => {
  const bucket = new FakeR2Bucket(2); // force pagination across pages of 2
  const store = new R2ObjectStore(bucket, { prefix: "snapshots/" });

  assert.equal(await store.get("missing.bin"), undefined);

  const payload = new Uint8Array([1, 2, 3, 4, 5]);
  await store.put("bot-a/v1.bin", payload);
  await store.put("bot-a/v2.bin", new Uint8Array([9, 8]));
  await store.put("bot-a/v3.bin", new Uint8Array([7]));
  await store.put("bot-b/v1.bin", new Uint8Array([42]));

  // Verify underlying R2 keys include the configured prefix.
  assert.ok(bucket.items.has("snapshots/bot-a/v1.bin"));

  const got = await store.get("bot-a/v1.bin");
  assert.deepEqual(got, payload);

  // List only "bot-a/" and ensure prefix is stripped and pagination collects all 3 entries.
  const listed: string[] = [];
  for await (const entry of store.list("bot-a/")) {
    listed.push(entry.key);
    assert.ok(entry.modified instanceof Date);
  }
  assert.deepEqual(listed, ["bot-a/v1.bin", "bot-a/v2.bin", "bot-a/v3.bin"]);

  await store.delete("bot-a/v2.bin");
  assert.equal(await store.get("bot-a/v2.bin"), undefined);
  assert.equal(bucket.items.has("snapshots/bot-a/v2.bin"), false);
});

test("R2ObjectStore: pure Web Crypto SigV4 signedGet URL format & cryptographic verification", async () => {
  const bucket = new FakeR2Bucket();
  const fixedDate = new Date("2026-11-26T01:45:30.000Z");
  const secretAccessKey = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
  const store = new R2ObjectStore(bucket, {
    prefix: "p/",
    endpoint: "https://acct123.r2.cloudflarestorage.com",
    bucket: "camel-bots-pictures",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey,
    region: "auto",
    forcePathStyle: true,
    now: () => fixedDate,
  });

  assert.equal(await store.host(), "acct123.r2.cloudflarestorage.com");

  // Include RFC 3986 special chars (! ' ( ) * space) to ensure exact SigV4 encoding.
  const signed = await store.signedGet("bot1/guild2/pic (1)!'*.jpg", "image/jpeg", 600);
  const parsed = new URL(signed);

  assert.equal(parsed.protocol, "https:");
  assert.equal(parsed.host, "acct123.r2.cloudflarestorage.com");
  assert.equal(parsed.pathname, "/camel-bots-pictures/p/bot1/guild2/pic%20%281%29%21%27%2A.jpg");
  assert.equal(parsed.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.equal(parsed.searchParams.get("X-Amz-Credential"), "AKIAIOSFODNN7EXAMPLE/20261126/auto/s3/aws4_request");
  assert.equal(parsed.searchParams.get("X-Amz-Date"), "20261126T014530Z");
  assert.equal(parsed.searchParams.get("X-Amz-Expires"), "600");
  assert.equal(parsed.searchParams.get("X-Amz-SignedHeaders"), "host");
  assert.equal(parsed.searchParams.get("response-content-type"), "image/jpeg");
  assert.equal(parsed.searchParams.get("response-content-disposition"), "inline");
  assert.equal(parsed.searchParams.get("response-cache-control"), "private, max-age=600");

  const sig = parsed.searchParams.get("X-Amz-Signature");
  assert.ok(sig && /^[0-9a-f]{64}$/.test(sig), `Expected 64-char hex signature, got ${sig}`);

  const expectedSig = computeReferenceSigV4({
    url: signed,
    secretAccessKey,
    region: "auto",
  });
  assert.equal(sig, expectedSig);
});

test("R2ObjectStore: virtual-hosted style, sessionToken, and custom publicUrl / signUrl for PagePictures", async () => {
  const bucket = new FakeR2Bucket();
  const secret = "test-secret-key";

  // Virtual-hosted style + session token
  const virtualUrl = await presignS3Get({
    endpoint: "https://my-bucket.s3.us-east-1.amazonaws.com",
    bucket: "my-bucket",
    key: "folder/img.jpg",
    accessKeyId: "AKIA_TEST",
    secretAccessKey: secret,
    region: "us-east-1",
    sessionToken: "FwoGZXIvYXdzEBY",
    forcePathStyle: false,
    contentType: "image/jpeg",
    expiresIn: 300,
    now: new Date("2026-11-26T12:00:00Z"),
  });
  const parsedVirtual = new URL(virtualUrl);
  assert.equal(parsedVirtual.pathname, "/folder/img.jpg");
  assert.equal(parsedVirtual.searchParams.get("X-Amz-Security-Token"), "FwoGZXIvYXdzEBY");
  assert.equal(
    parsedVirtual.searchParams.get("X-Amz-Signature"),
    computeReferenceSigV4({ url: virtualUrl, secretAccessKey: secret, region: "us-east-1" }),
  );

  // Public custom domain host
  const publicStore = new R2ObjectStore(bucket, {
    prefix: "p/",
    publicUrl: "https://pics.camelai.com/assets",
  });
  assert.equal(await publicStore.host(), "pics.camelai.com");
  assert.equal(
    await publicStore.signedGet("bot/g/pic.jpg", "image/jpeg", 600),
    "https://pics.camelai.com/assets/p/bot/g/pic.jpg",
  );

  // Custom signer callback
  const customSignedStore = new R2ObjectStore(bucket, {
    prefix: "p/",
    publicUrl: "https://cdn.camelai.com",
    signUrl: (fullKey, contentType, expiresIn) =>
      `https://cdn.camelai.com/${fullKey}?ct=${encodeURIComponent(contentType)}&exp=${expiresIn}`,
  });
  assert.equal(await customSignedStore.host(), "cdn.camelai.com");
  assert.equal(
    await customSignedStore.signedGet("a/b.jpg", "image/jpeg", 120),
    "https://cdn.camelai.com/p/a/b.jpg?ct=image%2Fjpeg&exp=120",
  );

  // Missing signing config throws cleanly
  const bareStore = new R2ObjectStore(bucket);
  await assert.rejects(() => bareStore.host(), /requires endpoint or publicUrl/);
  await assert.rejects(() => bareStore.signedGet("a.jpg", "image/jpeg"), /requires SigV4 credentials/);
});

// ============================================================================
// CfWorkerdClient & CfWorkerdExec tests
// ============================================================================

test("CfWorkerdClient: migrations back off with jitter and share one attempt budget across failure types", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0.5);
  const signals: AbortSignal[] = [];
  const client = new CfWorkerdClient({ baseUrl: "https://do.internal", maxAttempts: 3, retryBaseMs: 200, fetch: async (_, init) => {
    signals.push(init!.signal!);
    if (signals.length === 1) throw new DOMException("aborted", "AbortError");
    return new Response(null, { status: signals.length === 2 ? 503 : 504 });
  } });
  const pending = assert.rejects(client.shardMigrate("busy", []), (e: unknown) => e instanceof CfWorkerdHttpError && e.status === 504);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  await flush();
  t.mock.timers.tick(149);
  await flush();
  assert.equal(signals.length, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(signals.length, 2);
  t.mock.timers.tick(300);
  await pending;
  assert.equal(signals.length, 3);
  assert.equal(new Set(signals).size, 3, "each attempt has a fresh timeout");
});

test("CfWorkerdClient: caller cancellation stops migration retries, ordinary SQL cannot replay after abort", async () => {
  let calls = 0;
  const caller = new AbortController();
  const client = new CfWorkerdClient({ baseUrl: "https://do.internal", retryBaseMs: 0, fetch: async () => {
    calls++;
    caller.abort(new Error("lease lost"));
    throw new DOMException("aborted", "AbortError");
  } });
  await assert.rejects(client.shardMigrate("busy", [], { signal: caller.signal }), /lease lost/);
  await assert.rejects(client.shardMigrate("busy", [], { signal: caller.signal }), /lease lost/);
  assert.equal(calls, 1);
  await assert.rejects(client.shardSql("busy", [{ sql: "insert into t values (1)" }]), { name: "AbortError" });
  assert.equal(calls, 2);
});

test("CfWorkerdClient: migration retries transient responses but never a quota refusal", async () => {
  for (const status of [408, 500, 502, 503, 504, 507]) {
    let calls = 0;
    const client = new CfWorkerdClient({ baseUrl: "https://do.internal", retryBaseMs: 0, fetch: async () => {
      if (++calls === 1) return new Response(null, { status });
      return Response.json({ ok: true, applied: 0 });
    } });
    if (status === 507) {
      await assert.rejects(client.shardMigrate("bot", []), (e: unknown) => e instanceof CfWorkerdHttpError && e.status === 507);
      assert.equal(calls, 1);
    } else {
      assert.equal((await client.shardMigrate("bot", [])).applied, 0);
      assert.equal(calls, 2);
    }
  }
});

test("CfWorkerdClient: HTTP shard endpoints, auth headers, and error handling over Service Binding fetcher", async () => {
  const calls: Array<{ url: string; method: string; headers: Headers; body: string | undefined }> = [];
  let sqlAttempts = 0;

  const mockFetcher: ServiceBindingFetcher = {
    async fetch(input, init) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method, headers, body });

      const parsed = new URL(url);
      if (parsed.pathname === "/health" && method === "GET") {
        return Response.json({ ok: true, runtime: "workerd-quickjs" });
      }
      if (parsed.pathname === "/ready" && method === "GET") {
        return Response.json({ ready: true });
      }
      if (headers.get("authorization") !== "Bearer secret-token") {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      if (parsed.pathname === "/v1/shards/bot%3A1%2Fg2" && method === "GET") {
        return Response.json({
          shardId: "bot:1/g2",
          databaseSizeBytes: 16384,
          maxDatabaseSizeBytes: 419430400,
          alarmAt: null,
        });
      }
      if (parsed.pathname === "/v1/shards/bot1/sql" && method === "POST") {
        sqlAttempts++;
        if (sqlAttempts === 1) {
          return new Response("temporarily unavailable", { status: 503 });
        }
        return Response.json({
          results: [{ rows: [{ n: 1 }], changes: 0, lastInsertRowid: null }],
          databaseSizeBytes: 8192,
        });
      }
      if (parsed.pathname === "/v1/shards/bot1/migrate" && method === "POST") {
        return Response.json({ ok: true, shardId: "bot1", applied: 2, total: 2, databaseSizeBytes: 8192 });
      }
      if (parsed.pathname === "/v1/shards/bot1" && method === "DELETE") {
        return Response.json({ ok: true, wiped: true });
      }
      if (parsed.pathname === "/v1/shards/bot1/export" && method === "POST") {
        return Response.json({ ok: true, shardId: "bot1", chunks: [], nextCursor: null, done: true });
      }
      if (parsed.pathname === "/v1/shards/bot1/import" && method === "POST") {
        return Response.json({ ok: true, shardId: "bot1", mode: "finalize", databaseSizeBytes: 4096 });
      }
      if (parsed.pathname === "/v1/shards/bad-shard" && method === "GET") {
        return new Response("shard not found", { status: 404 });
      }
      return new Response("not found", { status: 404 });
    },
  };

  const client = new CfWorkerdClient({
    fetcher: mockFetcher,
    authToken: "secret-token",
    retryBaseMs: 1,
    maxAttempts: 3,
  });

  // Health & ready (no auth header sent)
  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(calls[0]!.headers.get("authorization"), null);

  const ready = await client.ready();
  assert.equal(ready.ready, true);

  // shardInfo with encoded shard ID
  const info = await client.shardInfo("bot:1/g2");
  assert.equal(info.shardId, "bot:1/g2");
  assert.equal(info.databaseSizeBytes, 16384);
  assert.equal(calls[2]!.headers.get("authorization"), "Bearer secret-token");

  // shardSql retries once on 503 and succeeds on attempt 2
  const sqlRes = await client.shardSql(
    "bot1",
    [{ sql: "select 1 as n", kind: "query" }],
    true,
    { trusted: true, maxStorageBytes: 1024 * 1024 },
  );
  assert.equal(sqlAttempts, 2);
  assert.deepEqual(sqlRes.results?.[0]?.rows, [{ n: 1 }]);
  const sqlBody = JSON.parse(calls[calls.length - 1]!.body!);
  assert.equal(sqlBody.readOnly, true);
  assert.equal(sqlBody.trusted, true);
  assert.equal(sqlBody.maxStorageBytes, 1024 * 1024);

  // shardMigrate
  const mig = await client.shardMigrate("bot1", ["create table a (id int)", "create table b (id int)"]);
  assert.equal(mig.applied, 2);

  // shardDelete (and wipeShard)
  const del = await client.shardDelete("bot1");
  assert.equal(del.wiped, true);

  // shardExport & shardImport
  const exp = await client.shardExport("bot1", { includeSchema: true });
  assert.equal(exp.done, true);
  const imp = await client.shardImport("bot1", { mode: "finalize" });
  assert.equal(imp.ok, true);

  // 404 throws CfWorkerdHttpError immediately without retrying
  const callsBefore404 = calls.length;
  await assert.rejects(
    () => client.shardInfo("bad-shard"),
    (err: unknown) => {
      assert.ok(err instanceof CfWorkerdHttpError);
      assert.equal(err.name, "WorkerdHttpError");
      assert.equal(err.status, 404);
      assert.equal(err.body, "shard not found");
      return true;
    },
  );
  assert.equal(calls.length, callsBefore404 + 1);

  // Also verify standard fetch + baseUrl + authToken mode (no Service Binding fetcher).
  const fetchCalls: Array<{ url: string; auth: string | null }> = [];
  const baseUrlClient = new CfWorkerdClient({
    baseUrl: "https://workerd.example.com/prefix/",
    authToken: "direct-token",
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return Response.json({ shardId: "s1", databaseSizeBytes: 512, maxDatabaseSizeBytes: 1024, alarmAt: null });
    },
  });
  const directInfo = await baseUrlClient.shardInfo("s1");
  assert.equal(directInfo.databaseSizeBytes, 512);
  assert.equal(fetchCalls[0]!.url, "https://workerd.example.com/prefix/v1/shards/s1");
  assert.equal(fetchCalls[0]!.auth, "Bearer direct-token");

  // Unauthorized throws CfWorkerdHttpError(401) without retrying
  const unauthClient = new CfWorkerdClient({
    fetcher: mockFetcher,
    authToken: "wrong-token",
    retryBaseMs: 1,
  });
  await assert.rejects(
    () => unauthClient.shardInfo("bot1"),
    (err: unknown) => err instanceof CfWorkerdHttpError && err.status === 401,
  );
});

test("migration retries preserve the exact list after a DO reset without replaying ordinary writes", async () => {
  function setup(status: number, error: string, recover = true) {
    const bodies: string[] = [];
    const client = new CfWorkerdClient({
      baseUrl: "https://workerd.example.com",
      retryBaseMs: 0, maxAttempts: 3,
      fetch: async (_input, init) => {
        bodies.push(String(init?.body));
        if (recover && bodies.length === 2) {
          return Response.json({ ok: true, applied: 0, total: 1, shardId: "s", databaseSizeBytes: 4096 });
        }
        return Response.json({ ok: false, error }, { status });
      },
    });
    const migrate = () => client.shardMigrate("s", ["create table t(id integer)"], { maxStorageBytes: 8192 });
    return { client, bodies, migrate };
  }
  for (const [status, error] of [
    [500, "internal error; reference = example"],
    [500, "Internal error in Durable Object storage caused object to reset"],
    [400, "Durable Object reset because its code was updated."],
  ] as const) {
    const { client, bodies, migrate } = setup(status, error);
    assert.equal((await migrate()).applied, 0);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1], bodies[0]);
    bodies.length = 0;
    await assert.rejects(client.shardSql("s", [{ sql: "insert into t values (1)", kind: "exec" }]), CfWorkerdHttpError);
    assert.equal(bodies.length, 1);
  }
  for (const [status, error] of [
    [409, "Migration 1 changed after it was applied"],
    [400, "no such table: t"],
    [500, "unexpected application error"],
  ] as const) {
    const { bodies, migrate } = setup(status, error);
    await assert.rejects(migrate(), CfWorkerdHttpError);
    assert.equal(bodies.length, 1);
  }
  const persistent = setup(500, "internal error; reference = example", false);
  await assert.rejects(persistent.migrate(), CfWorkerdHttpError);
  assert.equal(persistent.bodies.length, 3);
});

test("CfWorkerdExec & CfWorkerdClient: zero-ws WebSocket upgrade via Service Binding fetch(), buffering, scoping, and concurrency", async () => {
  const upgradeRequests: Array<{ url: string; headers: Headers; ws: FakeCfWebSocket }> = [];
  let failFirstUpgrade = true;

  const mockFetcher: ServiceBindingFetcher = {
    async fetch(input, init) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      if (failFirstUpgrade) {
        failFirstUpgrade = false;
        return new Response("overloaded", { status: 503 });
      }
      const ws = new FakeCfWebSocket();
      upgradeRequests.push({ url, headers, ws });
      // Cloudflare Workers fetch() WebSocket upgrade returns a Response with `.webSocket`.
      const res = new Response(null, { status: 200 });
      Object.defineProperty(res, "webSocket", { value: ws });
      return res;
    },
  };

  const exec = new CfWorkerdExec({
    fetcher: mockFetcher,
    authToken: "ws-secret",
    max: 1,
    connectRetryBaseMs: 1,
    maxConnectAttempts: 3,
  });

  const scoped = exec.scoped({ shard: "bot-42", nativeSql: true, readOnly: true, delivery: "del-1" });
  const guest1 = scoped.open();
  const guest2 = exec.open();

  // Concurrency cap max=1: guest1 dispatched, guest2 queued.
  assert.equal(guest1.dispatched, true);
  assert.equal(guest2.dispatched, false);
  assert.equal(exec.running, 1);
  assert.equal(exec.queued, 1);

  // Send message while upgrade (with 503 retry) is still in flight — must buffer and flush once accepted!
  guest1.send({ type: "request", id: "req-1", method: "execute", params: { code: "1 + 1" } });

  const received: unknown[] = [];
  let closedReason: string | undefined;
  guest1.listen(
    (msg) => received.push(msg),
    (reason) => { closedReason = reason; },
  );

  // Wait for retry + async fetch upgrade to complete.
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(upgradeRequests.length, 1);
  const req = upgradeRequests[0]!;
  assert.equal(req.headers.get("upgrade"), "websocket");
  assert.equal(req.headers.get("authorization"), "Bearer ws-secret");

  const reqUrl = new URL(req.url);
  assert.equal(reqUrl.pathname, "/v1/exec");
  assert.equal(reqUrl.searchParams.get("shard"), "bot-42");
  assert.equal(reqUrl.searchParams.get("nativeSql"), "1");
  assert.equal(reqUrl.searchParams.get("readOnly"), "1");
  assert.equal(reqUrl.searchParams.get("delivery"), "del-1");

  assert.equal(req.ws.accepted, true);
  assert.equal(req.ws.sent.length, 1);
  assert.equal(JSON.parse(req.ws.sent[0]!).id, "req-1");

  // Server sends response back over the WebSocket.
  req.ws.emit("message", { data: JSON.stringify({ type: "response", id: "req-1", result: { output: ["2"], truncated: false } }) });
  assert.equal(received.length, 1);
  assert.equal((received[0] as { id: string }).id, "req-1");
  assert.equal(closedReason, undefined);

  // Ending guest1 releases the slot and admits queued guest2!
  guest1.end();
  assert.equal(req.ws.closedCode, 1000);
  assert.equal(guest2.dispatched, true);
  assert.equal(exec.running, 1);
  assert.equal(exec.queued, 0);

  let guest2Closed: string | undefined;
  guest2.listen(() => {}, (reason) => { guest2Closed = reason; });
  exec.close();
  assert.equal(exec.running, 0);
  assert.equal(guest2Closed, "Workerd executor closed");

  // Also verify CfWorkerdClient.exec() + close() works via the same Service Binding path.
  const client = await exec.client();
  const g3 = client.exec({ shard: "bot-99" });
  assert.equal(g3.dispatched, true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(upgradeRequests.length, 3);
  assert.equal(new URL(upgradeRequests[2]!.url).searchParams.get("shard"), "bot-99");
  client.close();
});

test("Pure Workers adapters have zero Node-only, ws, or top-level node:dgram imports", () => {
  const r2Src = readFileSync(new URL("../src/storage/r2-object-store.ts", import.meta.url), "utf8");
  const cfClientSrc = readFileSync(new URL("../src/runtime/cf-workerd-client.ts", import.meta.url), "utf8");
  const gamesStatusSrc = readFileSync(new URL("../src/games/status.ts", import.meta.url), "utf8");

  assert.doesNotMatch(r2Src, /from\s+["']node:/);
  assert.doesNotMatch(cfClientSrc, /from\s+["']ws["']/);
  assert.doesNotMatch(cfClientSrc, /from\s+["']node:/);
  // Ensure cf-workerd-client only uses type-only import from workerd-exec.ts (no runtime ws pull-in).
  assert.doesNotMatch(cfClientSrc, /import\s+(?!type\s).*from\s+["']\.\/workerd-exec\.ts["']/);
  // Ensure games/status.ts has no static/top-level node:dgram import.
  assert.doesNotMatch(gamesStatusSrc, /import\s+.*from\s+["']node:dgram["']/);
});
