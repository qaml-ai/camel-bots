import assert from "node:assert/strict";
import { test } from "node:test";
import { testRuntime } from "@camelai/run/testing";
import { Builder } from "../src/api/builder.ts";
import { BuilderV2, BUILDER_V2_RUNTIME } from "../src/app/builder-v2.ts";
import { CamelRun } from "../src/app/camelrun.ts";

const config = {
  owner: "300000000000000001", tenantId: "test", agentId: "agt_v2", apiKey: "test-v2-key",
};
const publicUrl = "https://bots.example";
const toolsUrl = publicUrl + "/builder/mcp/v2";

test("the app enables a v2 builder for the configured account and verifies its signed tools", async () => {
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  let route = "v1";
  const builder = new Builder({
    db: { query: async (sql: string, params: string[]) => {
      assert.deepEqual(params, [config.owner]);
      if (sql.includes("select runtime")) return { rows: [{ runtime: route }] };
      if (sql.includes("select a.agent")) return { rows: [{ agent: "v1-ag", banned_at: null }] };
      if (sql.includes("select banned_at")) return { rows: [{ banned_at: null }] };
      throw new Error("Unexpected query");
    } } as never,
    bots: {} as never,
    auth: { session: async () => ({ user: { id: config.owner, name: "Test owner" } }) } as never,
    credits: {} as never,
    publicUrl,
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: runtime.fetch },
    v2Canary: config,
  });
  const list = async (subject: string, agent = config.agentId, audience = toolsUrl) => {
    const original = await runtime.request(audience, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
      subject, agent, tenant: config.tenantId, context: { builder: "user" },
    });
    return builder.toolServerV2(new Request(toolsUrl, { method: "POST", headers: original.headers, body: await original.text() }));
  };
  const before = await (await list(config.owner)).json();
  assert.ok(!before.result?.tools?.length);
  route = "hold";
  await assert.rejects(() => builder.ensureAgent(config.owner), /Your builder is moving/);
  route = "v2";
  assert.equal(await builder.ensureAgent(config.owner), config.agentId);
  const tokenResponse = await builder.handleChat(new Request(publicUrl + "/api/builder/chat", {
    method: "POST",
    headers: { origin: publicUrl, "content-type": "application/json" },
    body: JSON.stringify({ action: "token" }),
  }), config.owner);
  assert.equal(tokenResponse.status, 200);
  assert.deepEqual(Object.entries(await tokenResponse.json()).filter(([key]) => key !== "expiresAt").sort(), [
    ["agentId", config.agentId], ["proxy", true], ["token", ""],
  ]);
  const accepted = await (await list(config.owner)).json();
  assert.ok(accepted.result.tools.some(({ name }: { name: string }) => name === "write_draft_file"));
  assert.ok(accepted.result.tools.some(({ name }: { name: string }) => name === "publish_bot"));
  assert.equal((await list(config.owner, config.agentId, publicUrl + "/builder/mcp")).status, 401);
  for (const response of [await list("300000000000000002"), await list(config.owner, "another-agent")]) {
    assert.ok(!(await response.json()).result?.tools?.length);
  }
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
  const client = new CamelRun({ url: "https://v1.example", apiKey: "v1-key", fetch: v1, builderV2: v2 });
  assert.equal((await client.prompt(config.agentId, { text: "hello", requestId })).id, requestId);
  assert.equal((await client.request(config.agentId, requestId)).outcome?.result?.reply, "reply");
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
