import assert from "node:assert/strict";
import { test } from "node:test";
import { BotAgents } from "../src/app/agents.ts";
import { V2_COMPACT_ON_IDLE } from "../src/app/builder-v2.ts";
import { migrate } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";

test("BotAgents with v2Agents skips v1 definitions and runs live turns, aborts, and resets on v2", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  await db.query("insert into users (id, name) values ('owner1', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ('bot1', 'owner1')");
  await db.query("insert into discord_bots (bot, name) values ('bot1', 'Helper')");

  const manifest = {
    agents: { helper: { instructions: "Help people concisely.", builtins: ["web", "files"] as const } },
    tools: [{ name: "ping", description: "Ping", input: { type: "object", properties: {} } }],
  };
  const versions = {
    releasedManifest: async () => ({ version: 1, manifest }),
  } as any;

  const calls: Array<{ method: string; path: string; auth: string | null; body: any }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    const text = req.method === "GET" || req.method === "DELETE" ? "" : await req.text();
    const body = text ? JSON.parse(text) : undefined;
    calls.push({ method: req.method, path, auth: req.headers.get("authorization"), body });

    if (req.method === "PUT" && path.startsWith("/v2/agents/cb-bot1-")) {
      return Response.json({ id: "agt_1234567890abcdef" });
    }
    if (req.method === "PUT" && path === "/v2/agents/agt_1234567890abcdef/repo") {
      return Response.json({ repoId: "repo_1", branch: "main" });
    }
    if (req.method === "POST" && path === "/v2/agents/agt_1234567890abcdef/runs") {
      return Response.json({
        id: "run_1", agentId: "agt_1234567890abcdef", idempotencyKey: body.idempotencyKey,
        startedAt: Date.now(), status: "running", text: "", output: null, batchedInto: null,
        inputs: [], usage: { costUsd: 0 }, error: null,
      });
    }
    if (req.method === "POST" && path === "/v2/agents/agt_1234567890abcdef/abort") {
      return Response.json({ ok: true });
    }
    if (req.method === "DELETE" && path === "/v2/agents/agt_1234567890abcdef") {
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request: ${req.method} ${path}`);
  };

  const agents = new BotAgents({
    db,
    camelRun: { url: "https://legacy.invalid", apiKey: "legacy-key", fetch: fetcher },
    versions,
    node: "node-1",
    dailyUsd: 1,
    publicUrl: "https://bots.camelai.com",
    model: "azure/gpt-6.1-terra",
    v2Tenant: { tenantId: "tnt_v2", apiKey: "cr_live_v2_key" },
  });

  // 1. Release prepare/apply does zero v1 /v1/definitions calls.
  const prepared = await agents.prepare("bot1", "Helper", manifest as any);
  assert.deepEqual(prepared, [{ name: "helper", id: "v2", revision: 1 }]);
  await agents.apply("bot1", prepared);
  assert.equal(calls.length, 0);

  // 2. First send provisions agt_... on v2 and starts a v2 run.
  const { turn } = await agents.send({
    bot: "bot1",
    event: { kind: "message", bot: "bot1", at: Date.now(), guild: "g1", channel: "c1", user: { id: "u1", name: "User" }, message: { id: "m1", content: "hi" } } as any,
    name: "helper",
    key: "conv-1",
    text: "Hello!",
    options: {},
  });
  assert.ok(turn.startsWith("t"));
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), [
    `PUT /v2/agents/${agents.agentKey("bot1", "helper", "conv-1")}`,
    "PUT /v2/agents/agt_1234567890abcdef/repo",
    "POST /v2/agents/agt_1234567890abcdef/runs",
  ]);
  assert.equal(calls[0]!.auth, "Bearer cr_live_v2_key");
  assert.equal(calls[0]!.body.model, "azure/gpt-6.1-terra");
  assert.deepEqual(calls[0]!.body.compactOnIdle, V2_COMPACT_ON_IDLE);
  assert.equal(calls[0]!.body.thinking, undefined);
  assert.equal(calls[0]!.body.thinkingLevel, undefined);
  assert.equal(calls[0]!.body.reasoning, undefined);
  assert.deepEqual(calls[0]!.body.builtins, ["web_search", "web_fetch", "files"]);
  assert.equal(calls[0]!.body.mcpServers[0].url, "https://bots.camelai.com/agents/mcp/bot1");
  assert.deepEqual(calls[0]!.body.mcpServers[0].allowTools, ["ping"]);
  assert.deepEqual(calls[0]!.body.toolIdentity, { subject: "owner1", context: { bot: "bot1", agent: "helper", key: "conv-1" } });

  const { rows: stored } = await db.query("select agent_id from bot_agents where bot = 'bot1'");
  assert.equal(stored[0].agent_id, "agt_1234567890abcdef");

  // 2b. Changing BOT_MODEL re-provisions existing v2 agents via followModel on next send.
  const upgraded = new BotAgents({
    db,
    camelRun: { url: "https://legacy.invalid", apiKey: "legacy-key", fetch: fetcher },
    versions,
    node: "node-1",
    dailyUsd: 1,
    publicUrl: "https://bots.camelai.com",
    model: "azure/gpt-6.1-terra-next",
    v2Tenant: { tenantId: "tnt_v2", apiKey: "cr_live_v2_key" },
  });
  const beforeUpgrade = calls.length;
  await upgraded.send({
    bot: "bot1",
    event: { kind: "message", bot: "bot1", at: Date.now(), guild: "g1", channel: "c1", user: { id: "u1", name: "User" }, message: { id: "m2", content: "hi again" } } as any,
    name: "helper",
    key: "conv-1",
    text: "Hello again!",
    options: {},
  });
  assert.deepEqual(calls.slice(beforeUpgrade).map(c => `${c.method} ${c.path}`), [
    `PUT /v2/agents/${agents.agentKey("bot1", "helper", "conv-1")}`,
    "PUT /v2/agents/agt_1234567890abcdef/repo",
    "POST /v2/agents/agt_1234567890abcdef/runs",
  ]);
  assert.equal(calls[beforeUpgrade]!.body.model, "azure/gpt-6.1-terra-next");
  assert.deepEqual(calls[beforeUpgrade]!.body.compactOnIdle, V2_COMPACT_ON_IDLE);

  // 3. Stop and reset route through v2 abort and delete.
  const beforeStop = calls.length;
  await agents.stop("bot1", "helper", "conv-1");
  await agents.reset("bot1", "helper", "conv-1");
  assert.deepEqual(calls.slice(beforeStop).map(c => `${c.method} ${c.path}`), [
    "POST /v2/agents/agt_1234567890abcdef/abort",
    "DELETE /v2/agents/agt_1234567890abcdef",
  ]);
  assert.equal((await db.query("select count(*)::int as n from bot_agents where bot = 'bot1'")).rows[0].n, 0);
});

test("BotAgents with v2Agents skips CamelFS repo provisioning when agent has no files builtin", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  await db.query("insert into users (id, name) values ('owner2', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ('bot2', 'owner2')");
  await db.query("insert into discord_bots (bot, name) values ('bot2', 'Chatter')");

  const manifest = {
    agents: { chat: { instructions: "Chat concisely.", builtins: ["web"] as const, tools: ["allowed_tool"] } },
    tools: [
      { name: "allowed_tool", description: "Allowed", input: { type: "object", properties: {} } },
      { name: "other_tool", description: "Other", input: { type: "object", properties: {} } },
    ],
  };
  const versions = { releasedManifest: async () => ({ version: 1, manifest }) } as any;

  const calls: Array<{ method: string; path: string; body: any }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    const text = req.method === "GET" || req.method === "DELETE" ? "" : await req.text();
    const body = text ? JSON.parse(text) : undefined;
    calls.push({ method: req.method, path, body });
    if (req.method === "PUT" && path.startsWith("/v2/agents/cb-bot2-")) {
      return Response.json({ id: "agt_nofiles_1", agentToken: "tok_nofiles" });
    }
    if (req.method === "POST" && path === "/v2/agents/agt_nofiles_1/runs") {
      return Response.json({
        id: "run_nofiles_1", agentId: "agt_nofiles_1", idempotencyKey: body.idempotencyKey,
        startedAt: Date.now(), status: "running", text: "", output: null, batchedInto: null,
        inputs: [], usage: { costUsd: 0 }, error: null,
      });
    }
    throw new Error(`Unexpected request: ${req.method} ${path}`);
  };

  const agents = new BotAgents({
    db,
    camelRun: { url: "https://legacy.invalid", apiKey: "legacy-key", fetch: fetcher },
    versions,
    node: "node-1",
    dailyUsd: 1,
    publicUrl: "https://bots.camelai.com",
    model: "azure/gpt-6.1-terra",
    v2Tenant: { tenantId: "tnt_v2", apiKey: "cr_live_v2_key" },
  });

  await agents.send({
    bot: "bot2",
    event: { kind: "message", bot: "bot2", at: Date.now(), guild: "g1", channel: "c1", user: { id: "u1", name: "User" }, message: { id: "m1", content: "hi" } } as any,
    name: "chat",
    key: "conv-1",
    text: "Hello!",
    options: {},
  });
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), [
    `PUT /v2/agents/${agents.agentKey("bot2", "chat", "conv-1")}`,
    "POST /v2/agents/agt_nofiles_1/runs",
  ]);
  assert.deepEqual(calls[0]!.body.compactOnIdle, V2_COMPACT_ON_IDLE);
  assert.deepEqual(calls[0]!.body.mcpServers[0].allowTools, ["allowed_tool"]);
});
