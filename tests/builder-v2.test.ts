import assert from "node:assert/strict";
import { test } from "node:test";
import { testRuntime } from "@camelai/run/testing";
import { Builder } from "../src/api/builder.ts";
import { BuilderV2, builderV2FromEnv, BUILDER_V2_RUNTIME } from "../src/app/builder-v2.ts";
import { CamelRun } from "../src/app/camelrun.ts";

const config = {
  owner: "300000000000000001", tenantId: "test", agentId: "agt_v2", apiKey: "test-v2-key",
};
const other = {
  owner: "300000000000000002", tenantId: "other-test", agentId: "agt_other", apiKey: "other-v2-key",
};
const publicUrl = "https://bots.example";
const toolsUrl = publicUrl + "/builder/mcp/v2";

test("the deployment secret accepts the original entry and rejects conflicting cohort entries", () => {
  assert.deepEqual(builderV2FromEnv(JSON.stringify(config)), [config]);
  assert.deepEqual(builderV2FromEnv(JSON.stringify({ ...config, additional: [other] })), [config, other]);
  for (const field of ["owner", "tenantId", "agentId"] as const) {
    assert.throws(() => builderV2FromEnv(JSON.stringify({ ...config, additional: [{ ...other, [field]: config[field] }] })), /Invalid BUILDER_V2_CANARY/);
  }
  assert.throws(() => builderV2FromEnv(JSON.stringify({ ...config, additional: other })), /Invalid BUILDER_V2_CANARY/);
  assert.throws(() => builderV2FromEnv("invalid"), /Invalid BUILDER_V2_CANARY/);
});

test("the app routes two isolated builders and verifies their signed tools", async () => {
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  let route = "v1";
  let sessionOwner = config.owner;
  const builder = new Builder({
    db: { query: async (sql: string, params: string[]) => {
      if (sql.includes("select runtime")) return { rows: [{ runtime: params[0] === config.owner ? route : "v2" }] };
      if (sql.includes("select a.agent")) return { rows: [{ agent: "v1-ag", banned_at: null }] };
      if (sql.includes("select banned_at")) return { rows: [{ banned_at: null }] };
      throw new Error("Unexpected query");
    } } as never,
    bots: {} as never,
    auth: { session: async () => ({ user: { id: sessionOwner, name: "Test owner" } }) } as never,
    credits: {} as never,
    publicUrl,
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: runtime.fetch },
    v2Canary: [config, other],
  });
  const list = async (subject: string, agent = config.agentId, audience = toolsUrl, tenant = config.tenantId) => {
    const original = await runtime.request(audience, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
      subject, agent, tenant, context: { builder: "user" },
    });
    return builder.toolServerV2(new Request(toolsUrl, { method: "POST", headers: original.headers, body: await original.text() }));
  };
  await assert.rejects(() => list(config.owner), { status: 403 });
  route = "hold";
  await assert.rejects(() => builder.ensureAgent(config.owner), /Your builder is moving/);
  route = "v2";
  assert.equal(await builder.ensureAgent(config.owner), config.agentId);
  const token = (owner: string) => builder.handleChat(new Request(publicUrl + "/api/builder/chat", {
    method: "POST",
    headers: { origin: publicUrl, "content-type": "application/json" },
    body: JSON.stringify({ action: "token" }),
  }), owner);
  const tokenResponse = await token(config.owner);
  assert.equal(tokenResponse.status, 200);
  assert.deepEqual(Object.entries(await tokenResponse.json()).filter(([key]) => key !== "expiresAt").sort(), [
    ["agentId", config.agentId], ["proxy", true], ["token", ""],
  ]);
  const accepted = await (await list(config.owner)).json();
  assert.ok(accepted.result.tools.some(({ name }: { name: string }) => name === "write_draft_file"));
  assert.ok(accepted.result.tools.some(({ name }: { name: string }) => name === "publish_bot"));
  assert.equal((await list(config.owner, config.agentId, publicUrl + "/builder/mcp")).status, 401);
  for (const [subject, agent] of [[other.owner, config.agentId], [config.owner, other.agentId]]) {
    await assert.rejects(() => list(subject!, agent), { status: 403 });
  }
  assert.equal(await builder.ensureAgent(other.owner), other.agentId);
  assert.equal((await list(other.owner, other.agentId, toolsUrl, other.tenantId)).status, 200);
  await assert.rejects(() => list(other.owner, other.agentId), { status: 403 });
  assert.equal((await token(other.owner)).status, 401);
  sessionOwner = other.owner;
  assert.equal((await (await token(other.owner)).json()).agentId, other.agentId);
  await assert.rejects(() => builder.ensureAgent("300000000000000003"), { status: 503, code: "builder_unavailable" });
});

test("the shared Camel Bots client sends the selected builder to v2 and keeps other agents on v1", async () => {
  const requestId = "dm_b90349226";
  const run = {
    id: "run_v2", agentId: config.agentId, idempotencyKey: requestId, startedAt: 1000,
    status: "completed", text: "reply", inputs: [], usage: { costUsd: 0.001 }, batchedInto: null,
  };
  const fetchV2: typeof fetch = async (input, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + config.apiKey);
    const url = new URL(String(input));
    assert.equal(url.origin + "/v2", BUILDER_V2_RUNTIME);
    if (init?.method === "POST") {
      assert.equal(url.pathname, "/v2/agents/agt_v2/runs");
      assert.deepEqual(JSON.parse(String(init.body)), { prompt: "hello", idempotencyKey: requestId, wait: false });
      return Response.json(run);
    }
    assert.equal(url.pathname, "/v2/agents/agt_v2/runs/" + requestId);
    assert.equal(url.searchParams.get("by"), "idempotency-key");
    return Response.json(run);
  };
  const v2 = new BuilderV2(config, fetchV2);
  const v1: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://v1.example/v1/agents/other/prompt");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer v1-key");
    return Response.json({ id: requestId, state: "running" });
  };
  const second = new BuilderV2(other, async (input, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + other.apiKey);
    assert.equal(new URL(String(input)).pathname, "/v2/agents/agt_other/runs");
    return Response.json({ ...run, agentId: other.agentId });
  });
  const client = new CamelRun({ url: "https://v1.example", apiKey: "v1-key", fetch: v1, builderV2: new Map([[config.agentId, v2], [other.agentId, second]]) });
  assert.equal((await client.prompt(config.agentId, { text: "hello", requestId })).id, requestId);
  assert.equal((await client.request(config.agentId, requestId)).outcome?.result?.reply, "reply");
  assert.equal((await client.prompt(other.agentId, { text: "hello", requestId })).id, requestId);
  assert.equal((await client.prompt("other", { text: "hello", requestId })).state, "running");
});

test("the v2 browser bridge preserves imported messages and pins attachments to the uploaded commit", async () => {
  const previous = { role: "user", content: "old message", timestamp: 600, requestId: "cm_original" };
  const commit = "a".repeat(64);
  const fetchV2: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    switch (url.pathname) {
      case "/v2/agents/agt_v2":
        return Response.json({ repoId: "repo_v2", branch: "refs/heads/main" });
      case "/v2/repos/repo_v2/write":
        assert.match(JSON.parse(String(init?.body)).puts[0].path, /^uploads\/web\/[a-f0-9]{8}-hello\.txt$/);
        return Response.json({ commit });
      case "/v2/agents/agt_v2/history":
        assert.equal(url.searchParams.get("before"), "latest");
        return Response.json({ messages: [{ seq: 42, role: "user", content: { meta: { v1: previous } } }], nextBefore: 42 });
      case "/v2/agents/agt_v2/runs": {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.files[0].commit, commit);
        assert.equal(body.files[0].contentType, "text/plain");
        return Response.json({ id: "run_v2", idempotencyKey: body.idempotencyKey, status: "queued" });
      }
      default:
        throw new Error("Unexpected test request " + url.pathname);
    }
  };
  const v2 = new BuilderV2(config, fetchV2);
  const file = await v2.upload("uploads/web", "hello.txt", new TextEncoder().encode("read me"), "text/plain");
  assert.deepEqual(await v2.history("latest", 50), { next: 42, entries: [{ index: 42, message: previous }] });
  assert.equal((await v2.send({ text: "read it", files: [file], requestId: "cm_with_attachment" })).state, "running");
});

test("the v2 browser bridge starts a streaming reply and signals a failed run", async () => {
  const runId = "run_v2";
  const requestId = "cm_failed";
  const v2 = new BuilderV2(config, async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/runs/" + runId)) return Response.json({ id: runId, idempotencyKey: requestId });
    assert.ok(path.endsWith("/events"));
    return Response.json({ nextAfter: 6, events: [
      { seq: 2, runId, type: "run_started", createdAt: 1000, data: {} },
      { seq: 3, runId, type: "text_delta", createdAt: 1001, data: { delta: "working" } },
      { seq: 4, runId, type: "tool_call_start", createdAt: 1002, data: { callId: "call_1", name: "bot__list_bots" } },
      { seq: 5, runId, type: "tool_call_end", createdAt: 1003, data: { callId: "call_1", name: "bot__list_bots", ok: true } },
      { seq: 6, runId, type: "run_failed", createdAt: 1004, data: { error: { message: "test failure" } } },
    ] });
  });
  const { events } = await v2.events("1", 0);
  assert.deepEqual(events[0]?.data.turn.partial.content, []);
  assert.equal(events[0]?.data.turn.partial.role, "assistant");
  assert.equal(events[1]?.data.event.assistantMessageEvent.delta, "working");
  assert.deepEqual(events.slice(2).map(({ data }) => data.event?.type ?? data.type), [
    "tool_execution_start", "snapshot", "tool_execution_end", "snapshot", "builder_run_failed", "response",
  ]);
  assert.deepEqual(events.at(-2)?.data.event, { type: "builder_run_failed", requestId });
});
