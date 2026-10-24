// The web API while the database is away (a failover, a restart): reads are asked again, and what still fails is a
// 503 with Retry-After, not a 500.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { retrying } from "../src/db.ts";

const lost = () => new Error("Connection terminated unexpectedly");
const reset = () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
const SESSION = { user: { id: "100000000000000001", name: "ana" } };

function api(overrides: { session?: () => Promise<unknown>; list?: () => Promise<unknown> }) {
  const calls = { session: 0, list: 0 };
  const config = {
    auth: {
      session: async () => { calls.session++; return overrides.session ? overrides.session() : SESSION; },
      createFlowStep: () => {},
    },
    bots: { list: async () => { calls.list++; return overrides.list ? overrides.list() : []; } },
    ideas: {},
    directory: {},
    publicUrl: "https://bots.example",
    discord: { clientId: "1", clientSecret: "s" },
  } as unknown as ApiConfig;
  const handle = createApi(config);
  const request = (method: string, path: string, body?: unknown) => handle(new Request(`https://bots.example${path}`, {
    method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json", "x-requested-with": "fetch" } } : {}),
  }));
  return { calls, request };
}

test("a read whose database connection failed is asked again, and answers", async () => {
  let failures = 1;
  const { calls, request } = api({ list: async () => { if (failures-- > 0) throw reset(); return [{ id: "b1" }]; } });
  const response = (await request("GET", "/api/bots"))!;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{ id: "b1" }]);
  assert.equal(calls.list, 2);
});

test("a read that keeps failing on the connection is a 503 with Retry-After after two more tries", async () => {
  const { calls, request } = api({ list: async () => { throw lost(); } });
  const started = Date.now();
  const response = (await request("GET", "/api/bots"))!;
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "5");
  assert.deepEqual(await response.json(), { error: { code: "database_unavailable", message: "camel bots can't reach its database right now. Try again in a few seconds.", retryAfter: 5 } });
  assert.equal(calls.list, 3);
  // Two jittered waits: at most 200 + 800 ms.
  assert.ok(Date.now() - started < 1_500);
});

test("the session lookup is part of the read: a failed one is asked again too", async () => {
  let failures = 2;
  const { calls, request } = api({ session: async () => { if (failures-- > 0) throw lost(); return SESSION; } });
  assert.equal((await request("GET", "/api/bots"))!.status, 200);
  assert.equal(calls.session, 3);
});

test("ops timing includes session retries and records the final 503 once", async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    const { calls, request } = api({ session: async () => { throw lost(); } });
    assert.equal((await request("GET", "/api/ops/health"))!.status, 503);
    assert.equal(calls.session, 3);
    const timings = lines.map(line => JSON.parse(line)).filter(line => line.type === "ops_tool");
    assert.equal(timings.length, 1);
    assert.equal(timings[0].tool, "health");
    assert.equal(timings[0].status, 503);
    assert.ok(timings[0].ms >= 0);
  } finally { console.log = original; }
});

test("a write is not asked again: one try, then a 503", async () => {
  const { calls, request } = api({ session: async () => { throw reset(); } });
  const response = (await request("POST", "/api/me/create-flow", { step: "describe" }))!;
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "5");
  assert.equal(calls.session, 1);
});

test("an error that isn't the connection's is still a 500, tried once", async () => {
  const { calls, request } = api({ list: async () => { throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" }); } });
  const response = (await request("GET", "/api/bots"))!;
  assert.equal(response.status, 500);
  assert.equal(calls.list, 1);
});

test("retrying: only connection errors, at most once per delay, each wait jittered between half and all of it", async () => {
  let tries = 0;
  await assert.rejects(retrying(async () => { tries++; throw new Error("syntax error"); }, [1, 1]), /syntax error/);
  assert.equal(tries, 1);
  tries = 0;
  const started = Date.now();
  await assert.rejects(retrying(async () => { tries++; throw reset(); }, [40, 40]), /ECONNRESET/);
  const ms = Date.now() - started;
  assert.equal(tries, 3);
  assert.ok(ms >= 38 && ms < 200, `waited ${ms} ms`);
  assert.equal(await retrying(async () => "ok", []), "ok");
});
