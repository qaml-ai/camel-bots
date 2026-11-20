import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Builder } from "../src/api/builder.ts";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { BuilderReadUnavailable, readBuilder } from "../src/app/builder-read.ts";
import { BuilderV2 } from "../src/app/builder-v2.ts";

const owner = "300000000000000001";
const config = { owner, tenantId: "test", agentId: "agt_test", apiKey: "test-key" };
const origin = "https://bots.example";
const failed = () => new TypeError("fetch failed", { cause: Object.assign(new Error("private error detail"), { code: "ECONNRESET" }) });

/** This read's only abort listener is the one installed by the actual timers/promises backoff. */
function backoffEntered(t: TestContext, signal: AbortSignal): Promise<void> {
  const addEventListener = signal.addEventListener.bind(signal);
  return new Promise(resolve => {
    t.mock.method(signal, "addEventListener", (...args: Parameters<AbortSignal["addEventListener"]>) => {
      addEventListener(...args);
      if (args[0] === "abort") resolve();
    });
  });
}

function builder(fetcher: typeof fetch, runtime: "v1" | "v2" = "v2", credits: unknown = {}) {
  const writes: string[] = [];
  const app = new Builder({
    db: { query: async (sql: string) => {
      if (!sql.trimStart().startsWith("select")) { writes.push(sql); throw new Error("Unexpected database write"); }
      if (sql.includes("from builder_agents")) return { rows: [{ owner, runtime, agent: "client_legacy", v2_agent: config.agentId }] };
      if (sql.includes("as banned")) return { rows: [{ banned: false }] };
      if (sql.includes("select banned_at")) return { rows: [{ banned_at: null }] };
      if (sql.includes("select count(*)::int as n")) return { rows: [{ n: 0 }] };
      if (sql.includes("builder_preview_spend") || sql.includes("builder_calls")) return { rows: [] };
      throw new Error("Unexpected database read");
    } } as never,
    bots: {} as never,
    auth: { session: async () => ({ user: { id: owner, name: "Test owner" } }) } as never,
    credits: credits as never,
    publicUrl: origin,
    camelRun: { url: "https://v1.example", apiKey: "test-v1-key", fetch: fetcher },
    v2Tenant: { tenantId: config.tenantId, apiKey: config.apiKey },
  });
  return { app, writes };
}

test("one transient GET retry retains the same deadline and emits only static metadata", async () => {
  const signal = AbortSignal.timeout(1_000);
  let calls = 0;
  const warn = console.warn;
  const lines: unknown[] = [];
  console.warn = value => { lines.push(JSON.parse(value)); };
  try {
    assert.equal(await readBuilder("history", signal, async () => {
      calls++;
      if (calls === 1) throw failed();
      return 7;
    }), 7);
  } finally { console.warn = warn; }
  assert.equal(calls, 2);
  assert.deepEqual(lines, [{ type: "builder_read_retry", operation: "history", category: "transport", code: "ECONNRESET", attempt: 1 }]);
});

test("HTTP failures, invalid JSON, TLS rejection and application errors are not retried", async () => {
  for (const error of [Object.assign(new Error("busy"), { status: 503 }), new SyntaxError("bad JSON"),
    new TypeError("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } }), new TypeError("wrong argument"), new Error("fetch failed")]) {
    let calls = 0;
    await assert.rejects(readBuilder("state", AbortSignal.timeout(1_000), async () => { calls++; throw error; }), candidate => candidate === error);
    assert.equal(calls, 1);
  }
});

test("caller cancellation during backoff stops before a second request", { timeout: 1_000 }, async t => {
  const abort = new AbortController();
  const entered = backoffEntered(t, abort.signal);
  let calls = 0;
  const pending = readBuilder("state", abort.signal, async () => { calls++; throw failed(); });
  await entered;
  assert.equal(calls, 1);
  assert.equal(abort.signal.aborted, false);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(calls, 1);
});

test("deadline during an open read preserves its reason and never starts another attempt", async () => {
  const abort = new AbortController();
  const reason = new DOMException("Deadline", "TimeoutError");
  let calls = 0;
  const pending = readBuilder("state", abort.signal, () => {
    calls++;
    return new Promise((_, reject) => abort.signal.addEventListener("abort", () => reject(failed()), { once: true }));
  });
  abort.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(calls, 1);
});

test("deadline during backoff preserves the timeout reason", { timeout: 1_000 }, async t => {
  const abort = new AbortController();
  const entered = backoffEntered(t, abort.signal);
  const reason = new DOMException("Deadline", "TimeoutError");
  let calls = 0;
  const pending = readBuilder("state", abort.signal, async () => { calls++; throw failed(); });
  await entered;
  assert.equal(calls, 1);
  assert.equal(abort.signal.aborted, false);
  abort.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(calls, 1);
});

test("native history retries a failed JSON body under the same signal", async () => {
  const signals: Array<AbortSignal | null | undefined> = [];
  const client = new BuilderV2(config, async (_input, init) => {
    signals.push(init?.signal);
    if (signals.length === 1) return new Response(new ReadableStream({ start(controller) {
      controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
    } }));
    return Response.json({ messages: [], nextBefore: null });
  });
  assert.deepEqual(await client.history("latest", 50), { entries: [], next: null });
  assert.equal(signals.length, 2);
  assert.equal(signals[0], signals[1]);
});

test("exhausted native history returns typed 503 through the real SDK proxy", async () => {
  let calls = 0;
  const { app } = builder(async () => { calls++; throw failed(); });
  const response = await app.handleChat(new Request(origin + "/api/builder/chat/v1/agents/client_legacy/history"), owner);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Couldn't reach your builder just now. Try again in a moment.", code: "builder_runtime_unavailable" });
  assert.equal(calls, 2);
});

test("the SDK history proxy preserves a recovered page and its cursor", async () => {
  const calls: string[] = [];
  const { app } = builder(async (input, init) => {
    assert.equal(init?.method, "GET");
    calls.push(String(input));
    if (calls.length === 1) throw failed();
    return Response.json({ messages: [{ seq: 7, runId: null, role: "assistant", createdAt: 1, content: { text: "Synthetic" } }], nextBefore: 6 });
  });
  const response = await app.handleChat(new Request(origin + "/api/builder/chat/v1/agents/client_legacy/history?before=8&limit=50"), owner);
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.equal(page.next, 6);
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].index, 7);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
  assert.equal(new URL(calls[0]!).searchParams.get("before"), "8");
});

test("native send preadmission failure is typed 503 with no turn or accounting write", async () => {
  const calls: string[] = [];
  const { app, writes } = builder(async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push(`${init?.method} ${path}`);
    assert.equal(path, "/v2/billing");
    throw failed();
  });
  const response = await app.handleChat(new Request(origin + "/api/builder/chat", {
    method: "POST", headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ action: "send", clientId: "same-request-id", text: "Synthetic" }),
  }), owner);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "1");
  assert.equal((await response.json()).error.code, "builder_runtime_unavailable");
  assert.deepEqual(calls, ["GET /v2/billing", "GET /v2/billing"]);
  assert.deepEqual(writes, []);
});

test("caller cancellation stops native send preadmission with no retry or turn", { timeout: 2_000 }, async () => {
  const abort = new AbortController();
  let calls = 0;
  const { app, writes } = builder(async (_input, init) => {
    calls++;
    return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(failed()), { once: true }));
  });
  const pending = app.handleChat(new Request(origin + "/api/builder/chat", {
    method: "POST", headers: { "content-type": "application/json", origin }, signal: abort.signal,
    body: JSON.stringify({ action: "send", clientId: "same-request-id", text: "Synthetic" }),
  }), owner);
  for (let i = 0; i < 100 && calls === 0; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(calls, 1);
  abort.abort();
  assert.equal((await pending).status, 499);
  assert.equal(calls, 1);
  assert.deepEqual(writes, []);
});

// This mock counts outer readBuilder attempts. Production EndUserCredits.today also uses the unchanged node-wide
// retryHandoffs wrapper: up to four fetches for the exact ownership-handoff 503, within the same call's signal.
test("legacy builder budget retries only its credit read and returns no invented values", async () => {
  const signals: Array<AbortSignal | undefined> = [];
  const { app } = builder(async () => { throw new Error("Unexpected native call"); }, "v1", {
    today: async (_owner: string, _buckets: string[], signal?: AbortSignal) => { signals.push(signal); throw failed(); },
  });
  await assert.rejects(app.budget(owner), { status: 503, code: "builder_runtime_unavailable", retryAfter: 1 });
  assert.equal(signals.length, 2);
  assert.equal(signals[0], signals[1]);
  const api = createApi({ auth: { session: async () => ({ user: { id: owner, name: "Test owner" } }) },
    bots: {}, ideas: {}, directory: {}, builder: app, publicUrl: origin, discord: { clientId: "test", clientSecret: "test" },
  } as unknown as ApiConfig);
  const response = await api(new Request(origin + "/api/builder/budget"));
  assert.equal(response!.status, 503);
  assert.equal(response!.headers.get("retry-after"), "1");
  assert.equal((await response!.json()).error.code, "builder_runtime_unavailable");
  assert.equal(signals.length, 4);
});

test("legacy budget returns the authoritative credit values after recovery", async () => {
  let calls = 0;
  const { app } = builder(async () => { throw new Error("Unexpected native call"); }, "v1", {
    today: async () => {
      calls++;
      if (calls === 1) throw failed();
      return { today: { buckets: [{ bucket: "builder", allowance: 3_000_000, allowanceSpent: 1_000_000, paidSpent: 0 }] } };
    },
  });
  assert.deepEqual(await app.budget(owner), { dailyUsd: 3, spentUsd: 1, previewsUsd: 0 });
  assert.equal(calls, 2);
});

test("native provisioning, send and abort mutations remain single attempt", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; throw failed(); };
  const client = new BuilderV2(config, fetcher);
  for (const request of [
    () => BuilderV2.provision(config, "synthetic", {}, fetcher),
    () => client.send({ text: "Synthetic", requestId: "same-request-id" }),
    () => client.abort(),
  ]) {
    calls = 0;
    await assert.rejects(request(), error => error instanceof TypeError && !(error instanceof BuilderReadUnavailable));
    assert.equal(calls, 1);
  }
});
