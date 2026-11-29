import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { ApiError, bodyLimited } from "../src/api/http.ts";
import { PublicApiLimits, TELEMETRY_BODY_BYTES } from "../src/api/public-limits.ts";

const origin = "https://bots.example";
const report = { stage: "startup", reason: "asset", page: "home", error: "A chunk failed" };

test("bounded JSON reads enforce bytes without trusting Content-Length and stop the stream", async () => {
  const schema = z.object({ text: z.string() });
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"text":"'));
      controller.enqueue(new TextEncoder().encode("é".repeat(20)));
    },
    cancel() { cancelled = true; },
  });
  const request = new Request(origin, { method: "POST", body: stream, duplex: "half", headers: { "content-length": "1" } } as RequestInit);
  await assert.rejects(bodyLimited(request, schema, 30), (error: unknown) => error instanceof ApiError && error.status === 413);
  assert.equal(cancelled, true);
  assert.deepEqual(await bodyLimited(new Request(origin, { method: "POST", body: '{"text":"ok"}' }), schema, 30), { text: "ok" });
  await assert.rejects(bodyLimited(new Request(origin, { method: "POST", body: "not JSON" }), schema, 30), (error: unknown) => error instanceof ApiError && error.status === 400);
});

function fixture() {
  let now = 120_001;
  const limiter = new PublicApiLimits(() => now);
  const reports: unknown[] = [], counts: unknown[] = [];
  const makeApi = () => createApi({
    publicUrl: origin, discord: { clientId: "test", clientSecret: "test" },
    auth: { session: async () => null, appError: (...args: unknown[]) => reports.push(args) },
    bots: {}, ideas: {}, directory: {},
    publicRequestLimiter: limiter,
    frontDoor: { add: async (...args: unknown[]) => { counts.push(args); return true; } },
  } as unknown as ApiConfig);
  const post = async (path: string, value: unknown, ip = "192.0.2.1") => {
    const response = await makeApi()(new Request(origin + path, {
      method: "POST", body: JSON.stringify(value),
      headers: { origin, "x-requested-with": "fetch", "content-type": "application/json", "cf-connecting-ip": ip },
    }));
    assert.ok(response);
    return response;
  };
  return { post, reports, counts, advance: () => { now += 60_000; } };
}

test("public writers share injected budgets across separate API instances, isolate IPs and reset", async () => {
  const f = fixture();
  for (const [path, input] of [["/api/app-error", report], ["/api/front-door", { event: "view", source: "direct" }]] as const) {
    for (let i = 0; i < 10; i++) assert.equal((await f.post(path, input)).status, 204);
    const limited = await f.post(path, input);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    assert.equal((await f.post(path, input, "192.0.2.2")).status, 204);
  }
  assert.equal(f.reports.length, 11);
  assert.equal(f.counts.length, 11);
  f.advance();
  assert.equal((await f.post("/api/app-error", report)).status, 204);
});

test("public writers reject oversized bodies and invalid enums without recording them", async () => {
  const f = fixture();
  for (const [path, input] of [["/api/app-error", report], ["/api/front-door", { event: "view", source: "direct" }]] as const) {
    assert.equal((await f.post(path, { ...input, padding: "x".repeat(TELEMETRY_BODY_BYTES) })).status, 413);
  }
  assert.equal((await f.post("/api/app-error", { ...report, stage: "anything" })).status, 400);
  assert.equal((await f.post("/api/front-door", { event: "anything", source: "direct" })).status, 400);
  assert.equal((await f.post("/api/front-door", { event: "view", source: "anything" })).status, 400);
  assert.equal(f.reports.length, 0);
  assert.equal(f.counts.length, 0);
});
