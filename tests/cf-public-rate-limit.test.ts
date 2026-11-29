import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ApiError, errorResponse } from "../src/api/http.ts";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { PUBLIC_REQUEST_LIMITS, type PublicLimitKind } from "../src/api/public-limits.ts";
import {
  PublicRateLimitDO, createPublicRequestLimiter,
  type PublicRateLimitNamespaceLike, type PublicRateLimitSql,
} from "../cloudflare-worker/src/public-rate-limit-do.ts";

const SECRET = "test-public-rate-limit-secret";

class SqliteStorage {
  readonly db: DatabaseSync;
  fail = false;
  readonly sql: PublicRateLimitSql;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.sql = {
      exec: <T>(query: string, ...bindings: Array<string | number>) => {
        if (this.fail) throw new Error("storage unavailable");
        const rows = this.db.prepare(query).all(...bindings);
        return { toArray: () => rows as T[] };
      },
    };
  }
}

/** Reopens the SQLite file on restart, rather than copying an in-memory counter into the next object. */
function namespace(t: TestContext, clock: () => number) {
  const dir = mkdtempSync(join(tmpdir(), "public-rate-limit-"));
  const objects = new Map<string, { storage: SqliteStorage; object: PublicRateLimitDO }>();
  const paths = new Map<string, string>();
  const requests: Array<{ name: string; body: string }> = [];
  t.after(() => { for (const { storage } of objects.values()) storage.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const load = (name: string) => {
    let entry = objects.get(name);
    if (!entry) {
      const path = paths.get(name) ?? join(dir, `${paths.size}.sqlite`);
      paths.set(name, path);
      const storage = new SqliteStorage(path);
      entry = { storage, object: new PublicRateLimitDO({ storage }, { INTERNAL_SECRET: SECRET }, clock) };
      objects.set(name, entry);
    }
    return entry;
  };
  const ns: PublicRateLimitNamespaceLike = {
    idFromName: name => ({ toString: () => name }),
    get: id => ({
      async fetch(input, init) {
        const request = new Request(input, init), name = id.toString();
        requests.push({ name, body: await request.clone().text() });
        return load(name).object.fetch(request);
      },
    }),
  };
  return {
    ns, requests, objects,
    restart() { for (const { storage } of objects.values()) storage.db.close(); objects.clear(); },
  };
}

const denied = (kind: PublicLimitKind, status = 429) => (error: unknown) => {
  assert.ok(error instanceof ApiError);
  assert.equal(error.status, status);
  assert.equal(error.code, status === 429 ? PUBLIC_REQUEST_LIMITS[kind].code : "rate_limit_unavailable");
  assert.ok(error.retryAfter! > 0);
  return true;
};

test("public limits atomically share the last slot across clients and survive an object and SQLite restart", async t => {
  const env = namespace(t, () => 1_800_000);
  const first = createPublicRequestLimiter(env.ns, { secret: SECRET });
  const second = createPublicRequestLimiter(env.ns, { secret: SECRET });
  const results = await Promise.allSettled(Array.from({ length: 31 }, (_, index) => (index % 2 ? first : second).take("app_error", "198.51.100.77")));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 10);
  for (const result of results) if (result.status === "rejected") denied("app_error")(result.reason);
  const [{ storage }] = [...env.objects.values()];
  assert.equal(storage.db.prepare("select count from public_rate_limit").get()!.count, 10);
  env.restart();
  await assert.rejects(createPublicRequestLimiter(env.ns, { secret: SECRET }).take("app_error", "198.51.100.77"), denied("app_error"));
  assert.equal([...env.objects.values()][0].storage.db.prepare("select count from public_rate_limit").get()!.count, 10);
});

test("separate API instances enforce the same durable telemetry limit", async t => {
  const env = namespace(t, () => 1_800_000);
  let written = 0;
  const origin = "https://bots.example";
  const request = (path: string) => new Request(origin + path, {
    method: "POST", headers: { origin, "x-requested-with": "fetch", "cf-connecting-ip": "192.0.2.44" },
    body: JSON.stringify(path === "/api/app-error" ? { stage: "startup", reason: "asset", page: "home" } : { event: "view", source: "direct" }),
  });
  for (const path of ["/api/app-error", "/api/front-door"]) {
    const calls = Array.from({ length: 20 }, async () => {
      const api = createApi({
        publicUrl: origin, discord: { clientId: "test", clientSecret: "test" },
        auth: { session: async () => null, appError: () => { written++; } },
        bots: {}, ideas: {}, directory: {},
        frontDoor: { add: async () => { written++; return true; } },
        publicRequestLimiter: createPublicRequestLimiter(env.ns, { secret: SECRET }),
      } as unknown as ApiConfig);
      return (await api(request(path)))!.status;
    });
    const statuses = await Promise.all(calls);
    assert.equal(statuses.filter(status => status === 204).length, 10);
    assert.equal(statuses.filter(status => status === 429).length, 10);
  }
  assert.equal(written, 20);
});

test("public limits reset exactly at the next fixed minute and do not reset on a clock rollback", async t => {
  let now = 1_859_999;
  const env = namespace(t, () => now), limiter = createPublicRequestLimiter(env.ns, { secret: SECRET });
  for (let i = 0; i < 10; i++) await limiter.take("front_door", "one-ip");
  await assert.rejects(limiter.take("front_door", "one-ip"), error => {
    denied("front_door")(error);
    const response = errorResponse(error as ApiError);
    assert.equal(response.headers.get("retry-after"), "1");
    return true;
  });
  now++;
  for (let i = 0; i < 10; i++) await limiter.take("front_door", "one-ip");
  await assert.rejects(limiter.take("front_door", "one-ip"), denied("front_door"));
  now--;
  await assert.rejects(limiter.take("front_door", "one-ip"), denied("front_door"));
});

test("each kind and identity gets its own budget, and routing and storage never contain the identity", async t => {
  const env = namespace(t, () => 1_800_000), limiter = createPublicRequestLimiter(env.ns, { secret: SECRET });
  const identity = "203.0.113.159";
  for (const kind of ["app_error", "front_door"] as const) {
    for (let i = 0; i < 10; i++) await limiter.take(kind, identity);
    await assert.rejects(limiter.take(kind, identity), denied(kind));
    await limiter.take(kind, "203.0.113.160");
  }
  assert.equal(env.objects.size, 4);
  for (const request of env.requests) {
    assert.match(request.name, /^public-rate-limit:v1:(app_error|front_door):[a-f0-9]{64}$/);
    assert.equal(`${request.name}${request.body}`.includes(identity), false);
  }
  for (const { storage } of env.objects.values()) {
    const rows = storage.db.prepare("select * from public_rate_limit").all();
    assert.deepEqual(Object.keys(rows[0]), ["id", "kind", "minute", "count"]);
    assert.equal(JSON.stringify(rows).includes(identity), false);
  }
});

test("Activity IP and instance quotas are enforced independently across fresh clients", async t => {
  const env = namespace(t, () => 1_800_000);
  for (const kind of ["activity_ip", "activity_instance"] as const) {
    const cap = PUBLIC_REQUEST_LIMITS[kind].perMinute;
    const results = await Promise.allSettled(Array.from({ length: cap + 11 }, () =>
      createPublicRequestLimiter(env.ns, { secret: SECRET }).take(kind, "same-key")));
    assert.equal(results.filter(result => result.status === "fulfilled").length, cap);
    assert.equal(results.filter(result => result.status === "rejected").length, 11);
  }
});

test("missing configuration, failed bindings, malformed replies and storage failures allow with a safe warning", async t => {
  const env = namespace(t, () => 1_800_000);
  const warnings: Array<Record<string, unknown>> = [];
  const warn = console.warn;
  console.warn = message => { warnings.push(JSON.parse(String(message))); };
  t.after(() => { console.warn = warn; });
  const identity = "198.51.100.99";
  const cases = [
    createPublicRequestLimiter(undefined, { secret: SECRET }),
    createPublicRequestLimiter(env.ns),
    createPublicRequestLimiter(env.ns, { secret: "wrong-secret" }),
    createPublicRequestLimiter({ idFromName() { throw new Error(`binding failed ${identity} ${SECRET}`); }, get() { throw new Error("not reached"); } }, { secret: SECRET }),
    ...[
      new Response("broken", { status: 503 }), Response.json({}), Response.json({ allowed: false, retryAfter: 0 }, { status: 429 }),
      new Response("private upstream text", { status: 400 }), new Response("private upstream text", { status: 401 }),
      new Response("broken JSON", { status: 200 }),
    ].map(response =>
      createPublicRequestLimiter({ idFromName: name => ({ toString: () => name }), get: () => ({ fetch: async () => response }) }, { secret: SECRET })),
  ];
  for (const limiter of cases) await limiter.take("app_error", identity);
  const limiter = createPublicRequestLimiter(env.ns, { secret: SECRET });
  await limiter.take("app_error", "storage-ip");
  const entry = [...env.objects.values()].find(value => value.storage.db.prepare("select count(*) as n from public_rate_limit").get()!.n === 1)!;
  entry.storage.fail = true;
  await limiter.take("app_error", "storage-ip");
  entry.storage.fail = false;
  assert.equal(entry.storage.db.prepare("select count from public_rate_limit").get()!.count, 1);
  assert.equal(warnings.length, cases.length + 1);
  assert.ok(warnings.every(event => event.type === "public_rate_limit_unavailable" && event.kind === "app_error" && event.outcome === "allowed"));
  assert.ok(warnings.every(event => ["missing_binding", "missing_secret", "request_failed", "invalid_response", "unexpected_status"].includes(String(event.reason))));
  assert.equal(JSON.stringify(warnings).includes(identity), false);
  assert.equal(JSON.stringify(warnings).includes(SECRET), false);
  assert.equal(JSON.stringify(warnings).includes("private upstream text"), false);
});

test("a timed-out limiter allows the request and emits a warning", async t => {
  const warnings: Array<Record<string, unknown>> = [];
  const warn = console.warn;
  console.warn = message => { warnings.push(JSON.parse(String(message))); };
  t.after(() => { console.warn = warn; });
  let aborted = false;
  const ns: PublicRateLimitNamespaceLike = {
    idFromName: name => ({ toString: () => name }),
    get: () => ({
      fetch: (_input, init) => new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("abort did not arrive")), 100);
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          clearTimeout(timer);
          reject(new Error("upstream timed out"));
        }, { once: true });
      }),
    }),
  };
  await createPublicRequestLimiter(ns, { secret: SECRET, timeoutMs: 1 }).take("activity_ip", "private-ip");
  assert.equal(aborted, true);
  assert.deepEqual(warnings, [{ type: "public_rate_limit_unavailable", kind: "activity_ip", outcome: "allowed", reason: "request_failed" }]);
});

test("the object rejects unauthenticated callers, unknown kinds and attempts to switch its kind", async t => {
  const dir = mkdtempSync(join(tmpdir(), "public-limit-auth-"));
  const storage = new SqliteStorage(join(dir, "limit.sqlite"));
  t.after(() => { storage.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const object = new PublicRateLimitDO({ storage }, { INTERNAL_SECRET: SECRET }, () => 1_800_000);
  const request = (kind: string, secret = SECRET) => new Request("https://do/take", {
    method: "POST", headers: { "x-internal-secret": secret }, body: JSON.stringify({ kind }),
  });
  assert.equal((await object.fetch(request("app_error", "wrong"))).status, 403);
  assert.equal((await object.fetch(request("__proto__"))).status, 400);
  assert.equal((await object.fetch(request("app_error"))).status, 200);
  assert.equal((await object.fetch(request("activity_ip"))).status, 400);
  assert.equal(storage.db.prepare("select count from public_rate_limit").get()!.count, 1);
  assert.equal((await new PublicRateLimitDO({ storage }, {}).fetch(request("app_error"))).status, 503);
});
