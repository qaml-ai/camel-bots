import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { test } from "node:test";
import type { Message } from "@camelai/run";
import { testRuntime } from "@camelai/run/testing";
import { Builder, userAgentKey } from "../src/api/builder.ts";
import { BuilderReadUnavailable } from "../src/app/builder-read.ts";
import { BuilderV2, builderV2TenantFromEnv, BUILDER_V2_CHAT_ORIGIN, BUILDER_V2_RUNTIME, sniffImageMime } from "../src/app/builder-v2.ts";
import { ACCOUNT_BANNED } from "../src/app/bans.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { nodeListener } from "../src/discord/http.ts";
import { DiscordApiError } from "../src/discord/rest.ts";
import { opsHandler } from "../src/ops/api.ts";
import { readManagerAnswer } from "../src/shared/manager-answer.ts";
import { testDatabase } from "./storage-helpers.ts";
import { relayedApproval } from "./builder-approvals-fixture.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const config = {
  owner: "300000000000000001", tenantId: "test", agentId: "agt_v2", apiKey: "test-v2-key",
};
const other = {
  owner: "300000000000000002", tenantId: "other-test", agentId: "agt_other", apiKey: "other-v2-key",
};
const publicUrl = "https://bots.example";
const toolsUrl = publicUrl + "/builder/mcp/v2";

test("an Activity setup input on a migrated builder is answered on its native v2 agent", async () => {
  const { pool } = await testDatabase();
  const db = pool(), bot = "0000000000000001", app = "700000000000000001";
  await db.query("insert into users (id, name) values ($1, 'App owner'), ($2, 'Another person')", [config.owner, other.owner]);
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status, client_secret, entry_point_command, activity_seen_at)
    values ($1, $2, $1, 'Tally', 'test', 'test', 'ready', 'set', 'launch', now())`, [app, config.owner]);
  await db.query("insert into discord_bots (bot, name, app) values ($1, 'tally', $2)", [bot, app]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, config.owner]);
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, 'legacy-agent', '', 'v2', $2)", [config.owner, config.agentId]);
  const inputs = `/v2/agents/${config.agentId}/inputs`, page = `${publicUrl}/bots/${bot}?tab=dashboard&setup=discord`;
  const run = { id: "run_setup", idempotencyKey: "setup", startedAt: Date.now(), inputs: [
    { id: "in_setup", kind: "question", prompt: { elicitation: { mode: "url", url: page } }, status: "pending", expiresAt: Date.now() + 60_000 },
  ] };
  const paths: string[] = [];
  const builder = new Builder({ db, bots: {} as never, auth: {} as never, credits: {} as never, publicUrl, v2Tenant: config,
    camelRun: { url: "https://v1.example", apiKey: "test", fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path === inputs) return Response.json({ runs: [run] });
      assert.equal(path, inputs + "/in_setup");
      assert.deepEqual(JSON.parse(String(init?.body)), { approved: true, actor: config.owner, wait: false });
      return Response.json(run);
    } } });
  assert.equal(await builder.activityReady(app), true);
  assert.deepEqual(paths, [inputs, inputs + "/in_setup"]);
  await db.query("update app_bots set owner = $2 where bot = $1", [bot, other.owner]);
  assert.equal(await builder.activityReady(app), false);
  assert.equal(paths.length, 2);
});

test("a manager answer follows the builder's placement and its native run cannot authorize a Discord app rename", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  const bot = "0000000000000001";
  const legacy = "client_" + "a".repeat(40);
  const legacyPath = `/v1/agents/${legacy}`;
  const nativePath = `/v2/agents/${config.agentId}/runs`;
  const prior = "mb_old_answer";
  const delivered = "mb_migrated_answer";
  const legacyReceipts = new Set<string>();
  const noticeStatuses = new Map<string, string>();
  const nativeRuns = new Map<string, { id: string; idempotencyKey: string; agentId: string; actor: string; status: "queued" }>();
  let loss = true, archiveAvailable = true, wrongTarget = false, wrongActor = false, revokeOnRead = false, renames = 0;
  const paths: string[] = [];
  const fetchRuntime: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/.well-known/jwks.json")) return runtime.fetch(input, init);
    if (url.pathname.startsWith("/v2/definitions/")) return Response.json({ slug: url.pathname.split("/").at(-1) });
    if (init?.method === "PUT" && url.pathname.startsWith("/v2/agents/")) return Response.json({ id: config.agentId });
    paths.push(`${init?.method} ${url.pathname}`);
    const bearer = new Headers(init?.headers).get("authorization");
    if (url.pathname === legacyPath + "/prompt") {
      assert.equal(bearer, "Bearer v1-key");
      const notice = JSON.parse(String(init?.body));
      assert.equal(notice.requestId, prior);
      assert.deepEqual(notice.from, { id: config.owner, name: "@mybot's manager" });
      assert.deepEqual(notice.metadata, { brief: "mb_old" });
      legacyReceipts.add(notice.requestId);
      return Response.json({ id: notice.requestId, state: "running" });
    }
    if (url.pathname.startsWith(legacyPath + "/requests/")) {
      assert.equal(bearer, "Bearer v1-key");
      const id = url.pathname.split("/").at(-1)!;
      if (!archiveAvailable) return Response.json({ error: "The archive is unavailable" }, { status: 503 });
      if (legacyReceipts.has(id)) return Response.json({ id, method: "prompt", state: "completed" });
      if (revokeOnRead) await db.query("update app_bots set owner = $1 where bot = $2", [other.owner, bot]);
      return Response.json({ error: "Unknown request" }, { status: 404 });
    }
    assert.equal(bearer, "Bearer " + config.apiKey);
    if (url.pathname === nativePath) {
      const run = JSON.parse(String(init?.body));
      assert.equal(run.actor, config.owner);
      assert.equal(run.whileRunning, "queue");
      assert.equal(run.supersedeInputs, false);
      const answer = readManagerAnswer(run.prompt);
      assert.ok(answer);
      assert.equal(answer.briefId + "_answer", run.idempotencyKey);
      noticeStatuses.set(run.idempotencyKey, answer.status);
      let record = nativeRuns.get(run.idempotencyKey);
      if (!record) {
        record = { id: `run_${nativeRuns.size}`, idempotencyKey: run.idempotencyKey, agentId: config.agentId, actor: run.actor, status: "queued" };
        nativeRuns.set(run.idempotencyKey, record);
        if (loss) { loss = false; throw new TypeError("response lost after admission"); }
      }
      return Response.json(wrongActor ? { ...record, actor: other.owner } : record);
    }
    assert.ok(url.pathname.startsWith(nativePath + "/"));
    const id = url.pathname.split("/").at(-1)!;
    const record = [...nativeRuns.values()].find(run => run.id === id);
    return Response.json({ id, idempotencyKey: record?.idempotencyKey ?? "person-message", agentId: wrongTarget ? other.agentId : config.agentId });
  };
  const builder = new Builder({
    db, bots: { updateApp: async () => { renames++; }, get: async () => ({ name: "renamed" }) } as never,
    auth: {} as never, credits: {} as never, publicUrl,
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: fetchRuntime }, v2Tenant: config,
  });
  await db.query("insert into users (id, name) values ($1, 'Test owner'), ($2, 'New owner')", [config.owner, other.owner]);
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status)
    values ('test-app', $1, 'test-app', 'mybot', 'test', 'test', 'ready')`, [config.owner]);
  await db.query("insert into discord_bots (bot, name, app) values ($1, 'mybot', 'test-app')", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, config.owner]);
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, $2, '', 'v2', $3)", [config.owner, legacy, config.agentId]);
  const brief = async (id: string) => db.query(`insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state, output)
    values ($1, $2, 'manager-test', $3, $4, $1, $1 || '_answer', 'task', 'prompt', 'ended', '{"status":"completed"}')`, [id, bot, config.owner, legacy]);
  await brief("mb_migrated");
  assert.equal(await builder.managers.step("mb_migrated"), false); // native ack lost after acceptance
  assert.equal(await builder.managers.step("mb_migrated"), true);
  assert.deepEqual([...nativeRuns.keys()], [delivered]);
  assert.equal(paths.filter(path => path === `POST ${nativePath}`).length, 2);
  assert.equal(paths.filter(path => path === `POST ${legacyPath}/prompt`).length, 0);

  // The signer supplies a native run ID. Only the bound native runtime's stored request key classifies its origin.
  const call = async (id: string) => {
    const token = await runtime.token({ agent: config.agentId, subject: config.owner, actor: config.owner,
      tenant: config.tenantId, context: { builder: "user" } }, toolsUrl, { claims: { req: id } });
    const response = await builder.toolServerV2(new Request(toolsUrl, { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_bot", arguments: { bot, name: "renamed" } } }),
    }));
    return response.json();
  };
  assert.match(JSON.stringify(await call(nativeRuns.get(delivered)!.id)), /answers a manager agent's answer/);
  wrongTarget = true;
  assert.match(JSON.stringify(await call("run_person")), /Could not verify the builder's current run/);
  assert.equal(renames, 0);
  wrongTarget = false;
  assert.match(JSON.stringify(await call("run_person")), /renamed/);
  assert.equal(renames, 1);

  await brief("mb_revoked");
  await db.query("update app_bots set owner = $1 where bot = $2", [other.owner, bot]);
  assert.equal(await builder.managers.step("mb_revoked"), true);
  assert.equal(noticeStatuses.get("mb_revoked_answer"), "stopped");

  // New-native IDs have no legacy receipt to check.
  await db.query("update builder_agents set agent = v2_agent");
  await brief("mb_native");
  paths.length = 0;
  wrongActor = true;
  assert.equal(await builder.managers.step("mb_native"), false);
  wrongActor = false;
  assert.equal(await builder.managers.step("mb_native"), true);
  assert.deepEqual(paths, [`POST ${nativePath}`, `POST ${nativePath}`]);
});

test("the deployment secret parses BUILDER_V2_TENANT and rejects invalid entries", () => {
  assert.deepEqual(builderV2TenantFromEnv(JSON.stringify(config)), { tenantId: config.tenantId, apiKey: config.apiKey });
  assert.throws(() => builderV2TenantFromEnv('{"tenantId":"test","apiKey":" "}'), /Invalid BUILDER_V2_TENANT/);
});

test("v2 builder admission is independent of the platform balance while account and rate limits still apply", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const owner = config.owner;
  const alias = "client_" + "a".repeat(40);
  const billed: string[] = [];
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).pathname, "/v2/billing");
    billed.push(request.headers.get("authorization")!);
    return Response.json({ balanceUsd: 0, usage: [] });
  };
  const builder = new Builder({ db, bots: {} as never, auth: {} as never, credits: {} as never, publicUrl,
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: transport },
    v2Tenant: config, limits: { messages: 1 },
  });
  await db.query("insert into users (id, name) values ($1, 'Shared owner'), ($2, 'Other owner')", [owner, other.owner]);
  await db.query(`insert into builder_agents (owner, agent, setup, runtime, v2_agent) values
    ($1, $2, '', 'v2', $3), ($4, $5, '', 'v2', $5)`, [owner, alias, config.agentId, other.owner, other.agentId]);
  assert.equal(await builder.admit(owner, alias, "web", false), null);
  assert.equal(await builder.admit(owner, alias, "mcp", false), null);
  assert.equal(await builder.admit(owner, alias, "dm"), null);
  assert.match((await builder.admit(owner, alias, "web"))?.text ?? "", /the most camel-builder takes/);
  assert.equal(await builder.admit(other.owner, other.agentId, "web", false), null);
  assert.equal(await builder.admit(other.owner, other.agentId, "mcp", false), null);
  await db.query("update users set banned_at=now() where id=$1", [other.owner]);
  assert.deepEqual(await builder.admit(other.owner, other.agentId, "dm"), { text: ACCOUNT_BANNED, credit: false });
  assert.deepEqual(billed, []);
});

test("the app routes v2 builders and verifies their signed tools", async () => {
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  let route = "v1";
  let sessionOwner = config.owner;
  const builder = new Builder({
    db: { query: async (sql: string, params: string[]) => {
      if (sql.includes("select runtime")) return { rows: [{ runtime: params[0] === config.owner ? route : "v2", agent: params[0] === config.owner ? config.agentId : other.agentId, v2_agent: params[0] === config.owner ? config.agentId : other.agentId }] };
      if (sql.includes("select a.agent")) return { rows: [{ agent: params[0] === config.owner ? config.agentId : other.agentId, v2_agent: params[0] === config.owner ? config.agentId : other.agentId, banned_at: null, runtime: params[0] === config.owner ? route : "v2" }] };
      if (sql.includes("select banned_at")) return { rows: [{ banned_at: null }] };
      throw new Error("Unexpected query");
    } } as never,
    bots: {} as never,
    auth: { session: async () => ({ user: { id: sessionOwner, name: "Test owner" } }) } as never,
    credits: {} as never,
    publicUrl,
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: runtime.fetch },
    v2Tenant: { tenantId: config.tenantId, apiKey: config.apiKey },
  });
  const list = async (subject: string, agent = config.agentId, audience = toolsUrl, tenant = config.tenantId) => {
    const original = await runtime.request(audience, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
      subject, agent, tenant, context: { builder: "user" },
    });
    return builder.toolServerV2(new Request(toolsUrl, { method: "POST", headers: original.headers, body: await original.text() }));
  };
  await assert.rejects(() => list(config.owner), { status: 403 });
  route = "v2";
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
  assert.ok(accepted.result.tools.some(({ name }: { name: string }) => name === "work_on_bot"));
  assert.ok(!accepted.result.tools.some(({ name }: { name: string }) => name === "read_draft_file"));
  assert.ok(!accepted.result.tools.some(({ name }: { name: string }) => name === "write_draft_file"));
  assert.ok(!accepted.result.tools.some(({ name }: { name: string }) => name === "edit_draft_file"));
  assert.ok(!accepted.result.tools.some(({ name }: { name: string }) => name === "delete_draft_file"));
  assert.ok(!accepted.result.tools.some(({ name }: { name: string }) => name === "grep_draft_files"));
  assert.ok(accepted.result.tools.some(({ name }: { name: string }) => name === "preview"));
  assert.ok(accepted.result.tools.some(({ name }: { name: string }) => name === "publish_bot"));
  assert.equal((await list(config.owner, config.agentId, publicUrl + "/builder/mcp")).status, 401);
  for (const [subject, agent] of [[other.owner, config.agentId], [config.owner, other.agentId]]) {
    await assert.rejects(() => list(subject!, agent), { status: 403 });
  }
  assert.equal((await list(other.owner, other.agentId, toolsUrl, config.tenantId)).status, 200);
  assert.equal((await token(other.owner)).status, 401);
  sessionOwner = other.owner;
  assert.equal((await (await token(other.owner)).json()).agentId, other.agentId);
});

test("a prepared builder switches new turns to v2 under the same agent ID on every app node", async () => {
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  const legacyAgent = "client_v1";
  const route = { owner: config.owner, agent: legacyAgent, v2_agent: config.agentId, runtime: "v1", banned_at: null };
  const calls: string[] = [];
  const fetchV2: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (init?.method !== "POST") return runtime.fetch(input, init);
    calls.push(url.pathname);
    const inputBody = JSON.parse(String(init.body));
    if (url.pathname === `/v2/agents/${legacyAgent}/runs`) {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer v1-key");
      return Response.json({ id: inputBody.idempotencyKey, status: "running" });
    }
    assert.equal(url.pathname, `/v2/agents/${config.agentId}/runs`);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + config.apiKey);
    return Response.json({ id: "run_v2", idempotencyKey: inputBody.idempotencyKey, status: "queued" });
  };
  const app = () => new Builder({
    db: { query: async (sql: string, [key]: string[]) => {
      if (sql.includes("select banned_at")) return { rows: [{ banned_at: null }] };
      if (sql.includes("where (agent = $1 or v2_agent = $1)")) return { rows: key === legacyAgent && route.runtime === "v2" ? [route] : [] };
      assert.match(sql, /from builder_agents/);
      return { rows: key === config.owner ? [route] : [] };
    } } as never,
    bots: {} as never,
    auth: { session: async () => ({ user: { id: config.owner, name: "Test owner" } }) } as never,
    credits: {} as never,
    publicUrl,
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: fetchV2 },
    v2Tenant: { tenantId: config.tenantId, apiKey: config.apiKey },
  });
  const first = app(), second = app();
  const client = new CamelRun({ url: "https://v1.example", apiKey: "v1-key", fetch: fetchV2, builderV2: agent => second.v2ForAgent(agent) });
  await client.prompt(legacyAgent, { text: "First", requestId: "first" });
  route.runtime = "v2";
  assert.equal(await first.ensureAgent(config.owner), legacyAgent);
  assert.equal((await second.session(config.owner)).agentId, legacyAgent);
  assert.equal((await client.prompt(legacyAgent, { text: "Second", requestId: "second" })).id, "second");
  assert.deepEqual(calls, [`/v2/agents/${legacyAgent}/runs`, `/v2/agents/${config.agentId}/runs`]);
  const list = (agent: string) => runtime.request(toolsUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
    subject: config.owner, agent, tenant: config.tenantId, context: { builder: "user" },
  }).then(request => second.toolServerV2(request));
  const result = await (await list(config.agentId)).json();
  assert.ok(result.result.tools.some(({ name }: { name: string }) => name === "create_bot"));
  await assert.rejects(() => list(legacyAgent), { status: 403 });
});

test("two app nodes use one ready v2 placement for a new builder, including after a workspace setup failure", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ($1, 'New owner')", [config.owner]);
  let repoFailed = true;
  let setups = 0;
  const submitted: string[] = [];
  const fetchV2: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin + "/v2", BUILDER_V2_RUNTIME);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + config.apiKey);
    switch (url.pathname) {
      case `/v2/definitions/${encodeURIComponent("camel-builder-bots-example")}`: {
        assert.equal(init?.method, "PUT");
        const body = JSON.parse(String(init?.body));
        assert.equal(body.model, "azure/gpt-6.1-terra");
        assert.equal(body.spendLimitUsd, 0);
        assert.equal(body.thinkingLevel, undefined);
        assert.equal(body.thinking, undefined);
        assert.equal(body.reasoning, undefined);
        return Response.json({ slug: "camel-builder-bots-example" });
      }
      case "/v2/agents/" + userAgentKey(publicUrl, config.owner): {
        assert.equal(init?.method, "PUT");
        setups++;
        const body = JSON.parse(String(init?.body));
        assert.equal(body.definition, "camel-builder-bots-example");
        assert.equal(body.model, undefined);
        assert.equal(body.instructions, undefined);
        assert.deepEqual(body.toolIdentity, { subject: config.owner, context: { builder: "user" } });
        assert.equal(body.prompt, undefined);
        return Response.json({ id: config.agentId });
      }
      case `/v2/agents/${config.agentId}/repo`:
        assert.equal(init?.method, "PUT");
        return repoFailed ? new Response(null, { status: 503 }) : Response.json({ repoId: "repo_v2" });
      case `/v2/agents/${config.agentId}/runs`: {
        const { idempotencyKey } = JSON.parse(String(init?.body));
        submitted.push(idempotencyKey);
        return Response.json({ id: `run_${idempotencyKey}`, idempotencyKey, status: "queued" });
      }
      default:
        assert.fail(`Unexpected request ${url.pathname}`);
    }
  };
  const app = () => new Builder({
    db: pool(), bots: {} as never, auth: {} as never, credits: {} as never,
    publicUrl, model: "openrouter/meta/muse-ember", v2Model: "azure/gpt-6.1-terra",
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: fetchV2 },
    v2Tenant: { tenantId: config.tenantId, apiKey: config.apiKey },
  });
  const first = app(), second = app();
  await assert.rejects(() => first.ensureAgent(config.owner), { status: 503 });
  assert.equal((await db.query("select 1 from builder_agents")).rowCount, 0);
  repoFailed = false;
  const turn = async (builder: Builder, requestId: string) => {
    const agent = await builder.ensureAgent(config.owner);
    assert.equal(agent, config.agentId);
    const client = new CamelRun({ url: "https://v1.example", apiKey: "v1-key", fetch: fetchV2, builderV2: id => builder.v2ForAgent(id) });
    return client.prompt(agent, { text: "hello", requestId });
  };
  await Promise.all([turn(first, "first"), turn(second, "second")]);
  assert.deepEqual(submitted.sort(), ["first", "second"]);
  assert.deepEqual((await db.query("select owner, runtime, agent, v2_agent from builder_agents")).rows,
    [{ owner: config.owner, runtime: "v2", agent: config.agentId, v2_agent: config.agentId }]);
  const prepared = setups;
  assert.equal(await second.ensureAgent(config.owner), config.agentId);
  assert.equal(setups, prepared);
});

test("removing a bot clears only that open draft from a migrated builder and deletes its CamelFS repo", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const legacyAgent = "client_v1";
  const current = "0000000000000001";
  const otherBot = "0000000000000002";
  const currentRepo = "repo_" + "a".repeat(24);
  const otherRepo = "repo_" + "b".repeat(24);
  const deleted: string[] = [];
  await db.query("insert into users (id, name) values ($1, 'Migrated owner')", [config.owner]);
  await db.query("insert into app_bots (bot, owner, repo_id) values ($1, $3, $4), ($2, $3, $5)",
    [current, otherBot, config.owner, currentRepo, otherRepo]);
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent, open_bot) values ($1, $2, '', 'v2', $3, $4)",
    [config.owner, legacyAgent, config.agentId, current]);
  const builder = new Builder({
    db, bots: {} as never, auth: {} as never, credits: {} as never, publicUrl,
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(init?.method, "DELETE");
      assert.match(url.pathname, /^\/v2\/repos\/repo_[a-f0-9]{24}$/);
      deleted.push(url.pathname.split("/").at(-1)!);
      return Response.json({ deleted: true });
    } },
    v2Tenant: { tenantId: config.tenantId, apiKey: config.apiKey },
  });
  const read = async () => (await db.query("select agent, v2_agent, runtime, open_bot from builder_agents where owner = $1", [config.owner])).rows[0];
  await builder.remove(otherBot);
  assert.equal((await read()).open_bot, current);
  await builder.remove(current);
  assert.deepEqual(await read(), { agent: legacyAgent, v2_agent: config.agentId, runtime: "v2", open_bot: null });
  assert.deepEqual(deleted, [otherRepo, currentRepo]);
});

test("the shared Camel Bots client routes builders to BuilderV2 and other agents over /v2/agents/:id/runs", async () => {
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
    assert.equal(String(input), "https://v1.example/v2/agents/other/runs");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer v1-key");
    return Response.json({ id: requestId, status: "running" });
  };
  const second = new BuilderV2(other, async (input, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + other.apiKey);
    assert.equal(new URL(String(input)).pathname, "/v2/agents/agt_other/runs");
    return Response.json({ ...run, agentId: other.agentId });
  });
  const entries = new Map([[config.agentId, v2], [other.agentId, second]]);
  const client = new CamelRun({ url: "https://v1.example", apiKey: "v1-key", fetch: v1, builderV2: async agent => entries.get(agent) });
  assert.equal((await client.prompt(config.agentId, { text: "hello", requestId })).id, requestId);
  assert.equal((await client.request(config.agentId, requestId)).outcome?.result?.reply, "reply");
  assert.equal((await client.prompt(other.agentId, { text: "hello", requestId })).id, requestId);
  assert.equal((await client.prompt("other", { text: "hello", requestId })).state, "running");
});

test("native builder prompts retain explicit run caps and credit refusals", async () => {
  const bodies: Record<string, unknown>[] = [];
  const commit = "b".repeat(64);
  const v2 = new BuilderV2(config, async (input, init) => {
    const path = new URL(String(input)).pathname;
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + config.apiKey);
    if (path.endsWith("/runs")) {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.idempotencyKey === "refused-credit") return Response.json({
        error: { code: "insufficient_credits", message: "Insufficient credits" },
      }, { status: 402 });
      return Response.json({ id: "run_" + body.idempotencyKey, idempotencyKey: body.idempotencyKey, status: "queued" });
    }
    if (path.endsWith("/runs/with-file")) return Response.json({
      error: { code: "run_not_found", message: "Run not found" },
    }, { status: 404 });
    if (path.endsWith("/" + config.agentId)) return Response.json({ repoId: "repo_v2", branch: "refs/heads/main" });
    if (path === "/v2/repos/repo_v2/write") return Response.json({ commit });
    assert.fail("Unexpected builder request");
  });
  const client = new CamelRun({ url: "https://v1.example", apiKey: "v1-key", builderV2: async () => v2 });
  for (const [requestId, usd] of [["uncapped", undefined], ["capped", 0.75], ["zero-cap", 0]] as const) {
    await client.prompt(config.agentId, { text: "hello", requestId, ...(usd === undefined ? {} : { spendLimit: { usd } }) });
  }
  await client.prompt(config.agentId, { text: "read it", requestId: "with-file", spendLimit: { usd: 0.25 },
    files: [{ name: "note.txt", data: new TextEncoder().encode("synthetic fixture") }] });
  await assert.rejects(() => client.prompt(config.agentId, { text: "hello", requestId: "refused-credit" }),
    { status: 402, code: "insufficient_credits" });
  assert.deepEqual(bodies.map(body => [body.idempotencyKey, body.spendLimitUsd]), [
    ["uncapped", undefined], ["capped", 0.75], ["zero-cap", 0], ["with-file", 0.25], ["refused-credit", undefined],
  ]);
  assert.equal(bodies[3]?.files instanceof Array, true);
  assert.equal((bodies[3]?.files as { commit: string }[])[0]?.commit, commit);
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

test("the v2 browser bridge preserves aborted and error stopReason from history rows", async () => {
  const v2 = new BuilderV2(config, async input => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/v2/agents/agt_v2/history");
    return Response.json({
      messages: [
        {
          seq: 10,
          runId: "run_aborted",
          role: "assistant",
          createdAt: 1000,
          content: {
            text: "Working on it",
            toolCalls: [{ id: "call_1", name: "bot__publish_bot", args: { bot: "b1" } }],
            stopReason: "aborted",
          },
        },
        {
          seq: 11,
          runId: "run_err",
          role: "assistant",
          createdAt: 1001,
          content: {
            stopReason: "error",
            errorMessage: "Model gateway 502",
          },
        },
        {
          seq: 12,
          runId: "run_plain",
          role: "assistant",
          createdAt: 1002,
          content: {
            text: "Checking",
            toolCalls: [{ id: "call_2", name: "bot__list_bots", args: {} }],
          },
        },
      ],
      nextBefore: null,
    });
  });
  const history = await v2.history("latest", 50);
  assert.equal(history.next, null);
  const aborted = history.entries[0]!.message as Extract<Message, { role: "assistant" }>;
  assert.equal(aborted.stopReason, "aborted");
  const errored = history.entries[1]!.message as Extract<Message, { role: "assistant" }>;
  assert.equal(errored.stopReason, "error");
  assert.equal(errored.errorMessage, "Model gateway 502");
  const plain = history.entries[2]!.message as Extract<Message, { role: "assistant" }>;
  assert.equal(plain.stopReason, "toolUse");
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

test("the v2 browser bridge omits builder_run_failed on spend-limit stops and reports structured outcome", async () => {
  const cases = [
    { code: "spend_limit_exceeded", limit: "run", message: "Run spend limit exceeded" },
    { code: "run_spend_limit_exceeded", limit: "run", message: "Run spend limit exceeded" },
    { code: "insufficient_credits", limit: "credit", message: "Insufficient credits" },
  ] as const;

  for (const c of cases) {
    const runId = `run_${c.code}`;
    const requestId = `cm_${c.code}`;
    const failedRun = {
      id: runId, idempotencyKey: requestId, startedAt: 1000, status: "failed",
      text: "", output: null, batchedInto: null, inputs: [], usage: { costUsd: 0.2 },
      error: { code: c.code, message: c.message },
    };
    const v2 = new BuilderV2(config, async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/runs/" + runId)) return Response.json(failedRun);
      if (url.pathname.endsWith("/" + config.agentId)) return Response.json({ id: config.agentId, repoId: null, branch: "main", activeRunId: null, lastRun: failedRun });
      assert.ok(url.pathname.endsWith("/events"));
      if (url.searchParams.get("after") === "latest") return Response.json({ nextAfter: 5, events: [] });
      return Response.json({ nextAfter: 6, events: [
        { seq: 6, runId, type: "run_failed", createdAt: 1004, data: { error: { code: c.code, message: c.message } } },
      ] });
    });

    // Live run_failed event: no builder_run_failed toast frame, structured spend_limit response outcome.
    const live = await v2.events("5", 0);
    assert.deepEqual(live.events.map(({ data }) => data.event?.type ?? data.type), ["snapshot", "response"]);
    assert.deepEqual(live.events.at(-1)?.data, {
      type: "response",
      id: requestId,
      outcome: { result: { stopped: "spend_limit", code: "spend_limit", limit: c.limit, error: c.message } },
    });

    // Initial snapshot (firstEvents) with lastRun failed for spend limit: no builder_run_failed frame either.
    const initial = await v2.events(null, 0);
    assert.deepEqual(initial.events.map(({ data }) => data.event?.type ?? data.type), ["snapshot", "response"]);
    assert.equal(initial.events.at(-1)?.data.outcome?.result?.stopped, "spend_limit");
    assert.equal(initial.events.at(-1)?.data.outcome?.result?.code, "spend_limit");
    assert.equal(initial.events.at(-1)?.data.outcome?.result?.limit, c.limit);
  }

  // Initial snapshot with a generic run failure still emits builder_run_failed.
  const genericRun = {
    id: "run_generic", idempotencyKey: "cm_generic", startedAt: 1000, status: "failed",
    text: "", output: null, batchedInto: null, inputs: [], usage: { costUsd: 0.01 },
    error: { code: "provider_error", message: "Upstream 500" },
  };
  const v2Generic = new BuilderV2(config, async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/" + config.agentId)) return Response.json({ id: config.agentId, repoId: null, branch: "main", activeRunId: null, lastRun: genericRun });
    return Response.json({ nextAfter: 9, events: [] });
  });
  const genericInitial = await v2Generic.events(null, 0);
  assert.deepEqual(genericInitial.events.map(({ data }) => data.event?.type ?? data.type), ["snapshot", "builder_run_failed", "response"]);
  assert.deepEqual(genericInitial.events[1]?.data.event, { type: "builder_run_failed", requestId: "cm_generic" });
});

test("BuilderV2.answer records an accepted approval for its person before camelRun has it, and no decline", async () => {
  const order: string[] = [];
  const recorded: Array<[string, string, string]> = [];
  const approvals = { record: async (owner: string, agent: string, input: string) => { order.push("record"); recorded.push([owner, agent, input]); } };
  const v2 = new BuilderV2(config, async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    order.push(`camelrun:${body.approved}`);
    return Response.json({
      id: "run_a", agentId: config.agentId, actor: config.owner, idempotencyKey: "a", startedAt: 1000, status: "running",
      text: "", output: null, batchedInto: null, usage: { costUsd: 0 }, error: null,
      inputs: [{ id: "in_rec", toolCallId: "tc", kind: "approval", prompt: { tool: "bot__publish_bot", args: {} }, status: body.approved ? "answered" : "denied", expiresAt: Date.now() + 60_000 }],
    });
  }, undefined, approvals);
  await v2.answer("in_rec", { action: "accept" });
  await v2.answer("in_rec", { action: "decline" });
  assert.deepEqual(order, ["record", "camelrun:true", "camelrun:false"]);
  assert.deepEqual(recorded, [[config.owner, config.agentId, "in_rec"]]);
});

test("BuilderV2.answer sends owner actor, sendManagerNotice opts out of superseding, and input_expired suppresses builder_run_failed", async () => {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const expiredRun = {
    id: "run_expired", idempotencyKey: "cm_expired", startedAt: 1000, status: "failed",
    text: "", output: null, batchedInto: null, inputs: [], usage: { costUsd: 0.01 },
    error: { code: "input_expired", message: "Input timed out" },
  };
  const v2 = new BuilderV2(config, async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      requests.push({ path: url.pathname, body });
      if (url.pathname === `/v2/agents/${config.agentId}/inputs/in_approve`) {
        return Response.json({
          id: "run_mb", agentId: config.agentId, actor: config.owner, idempotencyKey: "mb_1_answer",
          startedAt: 1000, status: "running", text: "", output: null, batchedInto: null,
          usage: { costUsd: 0 }, error: null,
          inputs: [{
            id: "in_approve", toolCallId: "tc_1", kind: "approval",
            prompt: { tool: "bot__publish_bot", args: { bot: "b1" } },
            status: body.approved ? "answered" : "denied", expiresAt: Date.now() + 60_000,
          }],
        });
      }
      if (url.pathname === `/v2/agents/${config.agentId}/runs`) {
        return Response.json({
          id: "run_" + body.idempotencyKey, agentId: config.agentId, actor: body.actor,
          idempotencyKey: body.idempotencyKey, startedAt: 1000, status: "queued",
          text: "", output: null, batchedInto: null, inputs: [], usage: { costUsd: 0 }, error: null,
        });
      }
    }
    if (url.pathname.endsWith("/runs/run_expired")) return Response.json(expiredRun);
    if (url.pathname.endsWith("/" + config.agentId)) {
      return Response.json({ id: config.agentId, repoId: null, branch: "main", activeRunId: null, lastRun: expiredRun });
    }
    if (url.pathname.endsWith("/events")) {
      if (url.searchParams.get("after") === "latest") return Response.json({ nextAfter: 7, events: [] });
      return Response.json({
        nextAfter: 8,
        events: [
          { seq: 8, runId: "run_expired", type: "run_failed", createdAt: 1008, data: { error: { code: "input_expired", message: "Input timed out" } } },
        ],
      });
    }
    assert.fail("Unexpected request: " + url.pathname);
  });

  // 1. answer() sends actor: config.owner on both accept and decline
  const accepted = await v2.answer("in_approve", { action: "accept" });
  assert.equal(accepted.input.state, "answered");
  const declined = await v2.answer("in_approve", { action: "decline", content: "not now" });
  assert.equal(declined.input.state, "declined");
  assert.deepEqual(requests[0], {
    path: `/v2/agents/${config.agentId}/inputs/in_approve`,
    body: { approved: true, actor: config.owner, wait: false },
  });
  assert.deepEqual(requests[1], {
    path: `/v2/agents/${config.agentId}/inputs/in_approve`,
    body: { approved: false, answer: "not now", actor: config.owner, wait: false },
  });

  // 2. sendManagerNotice() passes supersedeInputs: false while send() omits supersedeInputs
  await v2.sendManagerNotice({ text: "<bot-manager>done</bot-manager>", requestId: "mb_notice_answer" }, new AbortController().signal);
  await v2.send({ text: "hello", requestId: "cm_user_msg" });
  assert.equal(requests[2]?.body.supersedeInputs, false);
  assert.equal(requests[2]?.body.whileRunning, "queue");
  assert.equal(requests[2]?.body.actor, config.owner);
  assert.equal("supersedeInputs" in (requests[3]?.body ?? {}), false);

  // 3. run_failed with code "input_expired" emits no builder_run_failed frame (live or initial snapshot)
  const live = await v2.events("7", 0);
  assert.deepEqual(live.events.map(({ data }) => data.event?.type ?? data.type), ["snapshot", "response"]);
  const initial = await v2.events(null, 0);
  assert.deepEqual(initial.events.map(({ data }) => data.event?.type ?? data.type), ["snapshot", "response"]);
});


const eventsUrl = BUILDER_V2_CHAT_ORIGIN + "/v1/agents/" + config.agentId + "/events";
const streamEncoder = new TextEncoder();
const nativeEvent = (seq: number, runId: string, type: string, data: Record<string, unknown> = {}) =>
  ({ seq, runId, type, data, createdAt: 1000 + seq });
const packet = (event: ReturnType<typeof nativeEvent>) =>
  "id: " + event.seq + "\nevent: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n";

test("an upstream 401 on a browser chat state read returns 503", async () => {
  const v2 = new BuilderV2(config, async input => {
    assert.equal(String(input), `${BUILDER_V2_RUNTIME}/agents/${config.agentId}`);
    return Response.json({ error: { code: "UNAUTHORIZED", message: "Unauthorized" } }, { status: 401 });
  });
  const res = await v2.chatFetch(`${BUILDER_V2_CHAT_ORIGIN}/v1/agents/${config.agentId}/state`);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: new BuilderReadUnavailable().message, code: "builder_runtime_unavailable" });
});

test("an upstream 403 opening the browser event stream returns 503", async () => {
  const v2 = new BuilderV2(config, async input => {
    assert.equal(String(input), `${BUILDER_V2_RUNTIME}/agents/${config.agentId}/events?after=0&follow=1`);
    return new Response(null, { status: 403 });
  });
  const res = await v2.chatFetch(eventsUrl, { headers: { "last-event-id": "0" } });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: new BuilderReadUnavailable().message, code: "builder_runtime_unavailable" });
});

test("an unknown agent opening the browser event stream returns 404", async () => {
  const v2 = new BuilderV2(config, async input => {
    assert.equal(String(input), `${BUILDER_V2_RUNTIME}/agents/${config.agentId}/events?after=0&follow=1`);
    return new Response(null, { status: 404 });
  });
  const res = await v2.chatFetch(eventsUrl, { headers: { "last-event-id": "0" } });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "Unknown agent", code: "NOT_FOUND" });
});

test("browser chat rejects an unexpected origin with 403", async () => {
  const v2 = new BuilderV2(config, async () => assert.fail("Unexpected runtime fetch"));
  const res = await v2.chatFetch(eventsUrl.replace(BUILDER_V2_CHAT_ORIGIN, "https://other.example"));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Unexpected builder chat origin" });
});

test("the first event poll replays a run that finishes after an empty latest page", async () => {
  const runId = "run_publish";
  const requestId = "cm_publish";
  const run = {
    id: runId, idempotencyKey: requestId, startedAt: 1000, status: "completed",
    text: "Published", output: null, batchedInto: null, inputs: [], usage: { costUsd: 0 },
  };
  const agentPath = `/v2/agents/${config.agentId}`;
  const tool = { callId: "call_publish", name: "bot__publish_bot" };
  const v2 = new BuilderV2(config, async input => {
    const url = new URL(String(input));
    if (url.pathname === agentPath) return Response.json({ activeRunId: null, lastRun: run });
    if (url.pathname === agentPath + "/runs/" + runId) return Response.json(run);
    assert.equal(url.pathname, agentPath + "/events");
    const after = url.searchParams.get("after");
    if (after === "latest") return Response.json({ events: [], nextAfter: 0 });
    assert.equal(after, "0");
    return Response.json({ nextAfter: 3, events: [
      nativeEvent(1, runId, "tool_call_start", tool),
      nativeEvent(2, runId, "tool_call_end", { ...tool, ok: true }),
      nativeEvent(3, runId, "run_completed"),
    ] });
  });

  const { cursor, events } = await v2.events(null, 0, undefined, { replayTail: true });
  assert.deepEqual(events.filter(({ data }) => data.type !== "snapshot").map(({ data }) =>
    data.type === "event" ? [data.event.type, data.requestId] : [data.type, data.id]), [
    ["tool_execution_start", requestId],
    ["tool_execution_end", requestId],
    ["response", requestId],
  ]);
  assert.equal(cursor, "3");
});

function nativeStream(signal?: AbortSignal, genericAbort = false) {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  let didCancel!: () => void;
  const cancellation = new Promise<void>(resolve => { didCancel = resolve; });
  const body = new ReadableStream<Uint8Array>({
    start(controller) { stream = controller; },
    cancel() { cancelled = true; didCancel(); },
  });
  if (genericAbort) signal?.addEventListener("abort", () => stream.error(new Error("generic upstream abort")), { once: true });
  return {
    response: new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } }),
    write(data: string | Uint8Array) { stream.enqueue(typeof data === "string" ? streamEncoder.encode(data) : data); },
    end() { stream.close(); },
    cancelled: () => cancelled,
    cancellation,
  };
}

test("the browser's first snapshot ends a run camelRun still names active after recording its end", async t => {
  function builder(error: { code: string; message: string } | null = null) {
    const ended = {
      id: "run_ended", idempotencyKey: "notice-ended", startedAt: 1000, status: error ? "failed" : "completed",
      text: "Done.", output: null, batchedInto: null, inputs: [], usage: { costUsd: 0 }, error,
    };
    const base = "/v2/agents/" + config.agentId;
    return new BuilderV2(config, async input => {
      const url = new URL(String(input));
      if (url.pathname === base) return Response.json({
        id: config.agentId, repoId: null, branch: "main", activeRunId: ended.id, lastRun: ended,
      });
      if (url.pathname === base + "/runs/" + ended.id) return Response.json(ended);
      assert.equal(url.pathname, base + "/events");
      if (url.searchParams.get("after") === "latest") return Response.json({ nextAfter: 7, events: [] });
      assert.equal(url.searchParams.get("after"), "7");
      assert.equal(url.searchParams.get("follow"), "1");
      return nativeStream().response;
    });
  }

  const v2 = builder();
  const { events } = await v2.events(null, 0);
  assert.deepEqual(events.map(({ data }) => data.type), ["snapshot", "response"]);
  assert.ok(!("turn" in events[0].data));
  assert.equal(events[1].id, "7");
  assert.equal(events[1].data.id, "notice-ended");

  const res = await v2.chatFetch(eventsUrl);
  const reader = res.body!.getReader();
  t.after(() => reader.cancel());
  const chunk = new TextDecoder().decode((await reader.read()).value);
  assert.match(chunk, /event: ready/);
  assert.match(chunk, /id: 7\ndata: {"type":"response","id":"notice-ended"/);
  assert.doesNotMatch(chunk, /"turn"/);

  const failed = builder({ code: "provider_error", message: "Upstream 500" });
  const initial = await failed.events(null, 0);
  assert.deepEqual(initial.events.map(({ data }) => data.event?.type ?? data.type), ["snapshot", "builder_run_failed", "response"]);
});

test("the browser snapshot streams a coalesced replay in bounded batches under backpressure", async t => {
  const stream = nativeStream();
  const paths: string[] = [];
  const lookups: string[] = [];
  const v2 = new BuilderV2(config, async input => {
    const url = new URL(String(input));
    if (url.pathname.includes("/runs/")) {
      const runId = url.pathname.split("/").at(-1)!;
      lookups.push(runId);
      return Response.json({ id: runId, idempotencyKey: runId });
    }
    paths.push(url.pathname + url.search);
    if (url.searchParams.get("after") === "latest") return Response.json({ events: [], nextAfter: 0 });
    if (url.searchParams.get("follow") === "1") return stream.response;
    assert.equal(url.pathname, "/v2/agents/" + config.agentId);
    return Response.json({ activeRunId: null, lastRun: null });
  });
  const res = await v2.chatFetch(eventsUrl + "?snapshot=1&subagents=1");
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  t.after(() => reader.cancel().catch(() => {}));
  const decoder = new TextDecoder();
  const eventIds = Array.from({ length: 140 }, (_, index) => index + 1);
  stream.write(eventIds.map(seq => packet(nativeEvent(seq, "run_" + seq, "text_delta", { delta: "text " + seq }))).join(""));
  stream.end();

  assert.match(decoder.decode((await reader.read()).value), /event: ready[\s\S]*id: 0\ndata: {"type":"snapshot"}/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lookups.length, 0);
  const first = decoder.decode((await reader.read()).value);
  assert.match(first, /"type":"message_start"/);
  assert.ok(lookups.length > 0 && lookups.length <= 64, `Projected ${lookups.length} runs in the first batch`);
  const afterFirst = lookups.length;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lookups.length, afterFirst);

  let text = first;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  assert.deepEqual([...text.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])), eventIds);
  assert.deepEqual(lookups, eventIds.map(seq => "run_" + seq));
  const base = "/v2/agents/" + config.agentId;
  assert.deepEqual(paths, [base + "/events?after=latest", base, base + "/events?after=0&follow=1"]);
});

test("the browser event stream preserves UTF-8 and CRLF across chunks", async () => {
  const stream = nativeStream();
  const v2 = new BuilderV2(config, async input => {
    if (new URL(String(input)).searchParams.get("follow") === "1") return stream.response;
    return Response.json({ id: "run_split", idempotencyKey: "req_split" });
  });
  const res = await v2.chatFetch(eventsUrl + "?snapshot=1&subagents=1", { headers: { "last-event-id": "1" } });
  const delta = "x".repeat(70 * 1024) + "café 🐪";
  const frame = streamEncoder.encode((": connected\n\n" + packet(nativeEvent(2, "run_split", "text_delta", { delta }))).replaceAll("\n", "\r\n"));
  const middle = frame.indexOf(0xf0) + 1;
  stream.write(frame.subarray(0, middle));
  stream.write(frame.subarray(middle, frame.byteLength - 1));
  stream.write(frame.subarray(frame.byteLength - 1));
  stream.write(": heartbeat\r\n\r\n");
  stream.end();
  const text = await res.text();
  assert.match(text, /: connected\n\n[\s\S]*id: 2\ndata: /);
  assert.ok(text.includes('"delta":' + JSON.stringify(delta)));
  assert.match(text, /: heartbeat\n\n$/);
});

test("the browser event stream cancels an oversized unterminated native frame", async () => {
  const fragment = new Uint8Array(1024 * 1024).fill(0x61);
  let reads = 0, cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++reads <= 9) controller.enqueue(fragment);
      else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const v2 = new BuilderV2(config, async input => {
    assert.equal(new URL(String(input)).searchParams.get("follow"), "1");
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const res = await v2.chatFetch(eventsUrl + "?snapshot=1&subagents=1", { headers: { "last-event-id": "0" } });
  const reader = res.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "event: ready\ndata: {}\n\n");
  await assert.rejects(reader.read(), /returned an oversized event/);
  assert.equal(reads, 9);
  assert.equal(cancelled, true);
});

test("the browser snapshot bounds both state and active run response bodies", async t => {
  for (const stage of ["state", "active run"] as const) await t.test(stage, async () => {
    const fragment = new Uint8Array(1024 * 1024).fill(0x61);
    let reads = 0;
    let didCancel!: () => void;
    const cancellation = new Promise<void>(resolve => { didCancel = resolve; });
    const oversized = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++reads <= 20) controller.enqueue(fragment);
        else controller.close();
      },
      cancel() { didCancel(); },
    }, { highWaterMark: 0 }), {
      headers: stage === "active run" ? { "content-length": String(20 * fragment.byteLength) } : {},
    });
    const v2 = new BuilderV2(config, async input => {
      const url = new URL(String(input));
      const base = "/v2/agents/" + config.agentId;
      if (url.searchParams.get("after") === "latest") return Response.json({ events: [], nextAfter: 7 });
      if (url.pathname === base) {
        return stage === "state" ? oversized : Response.json({ activeRunId: "run_active", lastRun: null });
      }
      assert.equal(stage, "active run");
      assert.equal(url.pathname, base + "/runs/run_active");
      return oversized;
    });
    const res = await v2.chatFetch(eventsUrl + "?snapshot=1&subagents=1");
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), {
      error: "Builder v2 returned too much run data. Reload the chat to read its saved history.",
      code: "builder_v2_event_stream",
    });
    await cancellation;
    if (stage === "active run") assert.equal(reads, 0);
    else assert.ok(reads >= 17 && reads < 20, `Read ${reads} fragments before cancellation`);
  });
});

test("the app event proxy forwards a real idle heartbeat and resumes across two predecessors", { timeout: 25_000 }, async t => {
  const runId = "run_native";
  const requestId = "same-builder-request";
  const legacyAgent = "agent_existing";
  const running = { id: runId, idempotencyKey: requestId, status: "running", startedAt: 1000, usage: { costUsd: 0 } };
  const streams: ReturnType<typeof nativeStream>[] = [];
  const cursors: string[] = [];
  let sends = 0;
  let pageCalls = 0;
  let stateCalls = 0;
  const fetchV2: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin + "/v2", BUILDER_V2_RUNTIME);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer " + config.apiKey);
    assert.equal(init?.redirect, "error");
    if (url.pathname.endsWith("/runs") && init?.method === "POST") {
      sends++;
      assert.equal(JSON.parse(String(init.body)).idempotencyKey, requestId);
      return Response.json(running);
    }
    if (url.pathname.endsWith("/runs/" + runId)) return Response.json(running);
    if (url.pathname.endsWith("/" + config.agentId)) {
      stateCalls++;
      return Response.json({ activeRunId: runId, lastRun: running });
    }
    assert.ok(url.pathname.endsWith("/events"));
    if (url.searchParams.get("follow") === "1") {
      assert.equal(headers.get("accept"), "text/event-stream");
      cursors.push(url.searchParams.get("after")!);
      const stream = nativeStream();
      streams.push(stream);
      return stream.response;
    }
    pageCalls++;
    assert.equal(url.searchParams.get("after"), "latest");
    return Response.json({ nextAfter: 1, events: [] });
  };
  const app = () => {
    const builder = new Builder({
      db: { query: async (sql: string, [owner]: string[]) => {
        assert.equal(owner, config.owner);
        if (sql.includes("select banned_at")) return { rows: [{ banned_at: null }] };
        assert.match(sql, /from builder_agents/);
        return { rows: [{ agent: legacyAgent, v2_agent: config.agentId, runtime: "v2" }] };
      } } as never,
      bots: {} as never,
      auth: { session: async () => ({ user: { id: config.owner, name: "Test owner" } }) } as never,
      credits: {} as never,
      publicUrl,
      camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: fetchV2 },
      v2Tenant: { tenantId: config.tenantId, apiKey: config.apiKey },
    });
    builder.admit = async () => null;
    builder.lead = async () => ({ text: null, team: [] });
    return builder;
  };
  let currentApp = app();
  const server = createServer(nodeListener(request => currentApp.handleChat(request, config.owner)));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  // After each abort, fetch reconnects to drop the aborted request, and the new connection waits with a 4 s timer.
  // Every connection must close before the test ends: undici clears that timer with the global clearTimeout, the next
  // tests mock it, and a timer left running fires on a collected parser ("Cannot destructure property 'socket' of
  // 'parser.deref(...)'").
  const clientSockets: Promise<unknown>[] = [];
  const onClientSocket = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    clientSockets.push(new Promise(resolve => socket.once("close", resolve)));
  };
  subscribe("net.client.socket", onClientSocket);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    // A connection closing can open the next one (that reconnect), so wait until no new one appears.
    for (let count = -1; count !== clientSockets.length;) {
      count = clientSockets.length;
      await Promise.all(clientSockets);
    }
    unsubscribe("net.client.socket", onClientSocket);
  });
  const chatUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/builder/chat";
  const attach = async (cursor?: string) => {
    const abort = new AbortController();
    let closed = false;
    t.after(() => { if (!closed) abort.abort(); });
    const headers = new Headers({ accept: "text/event-stream", connection: "close" });
    if (cursor !== undefined) headers.set("last-event-id", cursor);
    const response = await fetch(chatUrl + "/v1/agents/" + legacyAgent + "/events", {
      headers, signal: abort.signal,
    });
    assert.equal(response.status, 200, response.status === 200 ? undefined : await response.text());
    assert.match(response.headers.get("content-type")!, /text\/event-stream/);
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    const reader = response.body!.getReader();
    return {
      reader,
      abort,
      async close() {
        closed = true;
        await reader.cancel();
      },
    };
  };
  const accepted = await fetch(chatUrl, {
    method: "POST", headers: { origin: publicUrl, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ action: "send", clientId: requestId, text: "original turn" }),
  });
  assert.equal(accepted.status, 200, accepted.status === 200 ? undefined : await accepted.text());
  assert.equal((await accepted.json()).requestId, requestId);
  const { reader: firstReader, abort: firstAbort } = await attach();
  const decoder = new TextDecoder();
  const read = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    const item = await reader.read();
    assert.equal(item.done, false);
    return decoder.decode(item.value);
  };
  assert.match(await read(firstReader), /event: ready[\s\S]*id: 1[\s\S]*"type":"snapshot"[\s\S]*same-builder-request/);
  streams[0]!.write(": connected\n\n");
  assert.equal(await read(firstReader), ": connected\n\n");
  const heartbeat = read(firstReader);
  globalThis.gc?.();
  await new Promise(resolve => setTimeout(resolve, 10_050));
  globalThis.gc?.();
  assert.equal(pageCalls, 1);
  assert.equal(stateCalls, 1);
  assert.deepEqual(cursors, ["1"]);
  streams[0]!.write(": heartbeat\n\n");
  assert.equal(await heartbeat, ": heartbeat\n\n");
  const started = packet(nativeEvent(2, runId, "run_started"));
  streams[0]!.write(started.slice(0, 17));
  streams[0]!.write(started.slice(17) + packet(nativeEvent(3, runId, "text_delta", { delta: "first" })));
  let firstText = "";
  while (!firstText.includes('"delta":"first"')) firstText += await read(firstReader);
  assert.match(firstText, /id: 2[\s\S]*"message_start"[\s\S]*id: 3[\s\S]*"delta":"first"/);
  const lastEventId = [...firstText.matchAll(/^id: (\d+)$/gm)].at(-1)?.[1];
  assert.equal(lastEventId, "3");
  firstAbort.abort();
  await assert.rejects(() => firstReader.read(), { name: "AbortError" });
  await streams[0]!.cancellation;

  currentApp = app();
  const { reader: secondReader, close: closeSecond } = await attach(lastEventId);
  assert.equal(await read(secondReader), "event: ready\ndata: {}\n\n");
  streams[1]!.write(
    packet(nativeEvent(3, runId, "text_delta", { delta: "old replay" })) +
    packet(nativeEvent(4, runId, "text_delta", { delta: "continued" })),
  );
  const continued = await read(secondReader);
  assert.doesNotMatch(continued, /old replay/);
  assert.match(continued, /"message_start"[\s\S]*id: 4[\s\S]*"requestId":"same-builder-request"[\s\S]*"delta":"continued"/);
  const resumedId = [...continued.matchAll(/^id: (\d+)$/gm)].at(-1)?.[1];
  assert.equal(resumedId, "4");
  await closeSecond();
  await streams[1]!.cancellation;

  currentApp = app();
  const { reader: thirdReader, close: closeThird } = await attach(resumedId);
  assert.equal(await read(thirdReader), "event: ready\ndata: {}\n\n");
  streams[2]!.write(
    packet(nativeEvent(4, runId, "text_delta", { delta: "old replay" })) +
    packet(nativeEvent(5, runId, "run_completed")),
  );
  const completed = await read(thirdReader);
  assert.doesNotMatch(completed, /old replay/);
  assert.match(completed, /id: 5\ndata: {"type":"response","id":"same-builder-request"}/);
  assert.equal((completed.match(/"type":"response"/g) ?? []).length, 1);
  await closeThird();
  await streams[2]!.cancellation;
  assert.deepEqual(cursors, ["1", "3", "4"]);
  assert.equal(sends, 1);
  assert.equal(pageCalls, 1);
  assert.equal(stateCalls, 1);
});

test("a browser poll wake near the deadline returns fresh events directly without a redundant eventPage round-trip", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runId = "run_wake";
  const requestId = "same-request-on-wake";
  const source = nativeStream();
  let opened!: () => void;
  const subscribed = new Promise<void>(resolve => { opened = resolve; });
  let requested!: (signal: AbortSignal) => void;
  const readingRun = new Promise<AbortSignal>(resolve => { requested = resolve; });
  let sendRun!: (response: Response) => void;
  const runLookup = new Promise<Response>(resolve => { sendRun = resolve; });
  const calls: string[] = [];
  const page = [
    nativeEvent(10, runId, "tool_call_start", { name: "bot__list_bots", callId: "tool" }),
    nativeEvent(11, runId, "tool_call_end", { name: "bot__list_bots", callId: "tool", ok: true }),
    nativeEvent(12, runId, "text_delta", { delta: "two events arrived" }),
  ];
  const v2 = new BuilderV2(config, async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname.endsWith("/events") ? url.search : "run");
    if (url.pathname.endsWith("/runs/" + runId)) {
      requested(init!.signal!);
      return runLookup;
    }
    assert.equal(url.searchParams.get("after"), "9");
    if (url.searchParams.has("follow")) {
      assert.equal(new Headers(init?.headers).get("accept"), "text/event-stream");
      opened();
      return source.response;
    }
    assert.equal(calls.length, 1, "should not make a redundant eventPage round-trip after wakeup");
    return Response.json({ events: [], nextAfter: 9 });
  });
  const response = v2.chatFetch(eventsUrl + "?poll=1&wait=2", { headers: { "last-event-id": "9" } });
  await subscribed;
  source.write(": heartbeat\r\n\r\n");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["?after=9", "?after=9&follow=1"]);
  t.mock.timers.tick(1999);
  source.write(page.map(packet).join(""));
  const runSignal = await readingRun;
  t.mock.timers.tick(2);
  assert.equal(runSignal.aborted, false);
  assert.equal(source.cancelled(), true);
  sendRun(Response.json({ id: runId, idempotencyKey: requestId }));
  const result = await response.then(value => value.json());
  assert.equal(result.cursor, "12");
  assert.deepEqual(result.events.map(({ data }: { data: { type: string; event?: { type: string } } }) => data.event?.type ?? data.type),
    ["tool_execution_start", "snapshot", "tool_execution_end", "message_update"]);
  assert.deepEqual(calls, ["?after=9", "?after=9&follow=1", "run"]);
  assert.equal(source.cancelled(), true);
});

test("a browser poll distinguishes disconnect, early EOF, failed open and its own idle deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const mode of ["client-abort", "early-eof", "failed-open", "unauthorized", "forbidden", "deadline", "deadline-replay"] as const) {
    await t.test(mode, async () => {
      const downstream = new AbortController();
      let stream: ReturnType<typeof nativeStream> | undefined;
      let opened!: () => void;
      const subscribed = new Promise<void>(resolve => { opened = resolve; });
      const calls: string[] = [];
      const v2 = new BuilderV2(config, async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/runs/run_idle_poll")) return Response.json({ id: "run_idle_poll", idempotencyKey: "same-idle-request" });
        calls.push(url.search);
        if (!url.searchParams.has("follow")) {
          if (calls.length === 3) {
            assert.equal(init?.signal?.aborted, false);
            if (mode === "deadline-replay") return Response.json({ nextAfter: 1, events: [nativeEvent(1, "run_idle_poll", "run_started")] });
          }
          return Response.json({ nextAfter: 0, events: [] });
        }
        opened();
        if (mode === "failed-open") return Response.json({ error: "upstream conflict" }, { status: 503 });
        if (mode === "unauthorized" || mode === "forbidden") {
          return Response.json({ error: "private upstream text" }, { status: mode === "unauthorized" ? 401 : 403 });
        }
        stream = nativeStream(init?.signal ?? undefined, mode.startsWith("deadline"));
        return stream.response;
      });
      const response = v2.chatFetch(eventsUrl + "?poll=1&wait=2", {
        headers: { "last-event-id": "0" }, signal: downstream.signal,
      });
      await subscribed;
      if (mode === "early-eof") stream?.end();
      if (mode === "client-abort") {
        await new Promise(resolve => setImmediate(resolve));
        downstream.abort();
        await assert.rejects(response, { name: "AbortError" });
        assert.equal(stream?.cancelled(), true);
      } else if (mode === "deadline" || mode === "deadline-replay") {
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(2000);
        const result = await response;
        assert.equal(result.status, 200);
        const value = await result.json();
        if (mode === "deadline") assert.deepEqual(value, { cursor: "0", events: [] });
        else {
          assert.equal(value.cursor, "1");
          assert.equal(value.events[0].data.type, "snapshot");
        }
      } else if (mode === "unauthorized" || mode === "forbidden") {
        const result = await response;
        assert.equal(result.status, 503);
        assert.deepEqual(await result.json(), { error: new BuilderReadUnavailable().message, code: "builder_runtime_unavailable" });
      } else {
        const result = await response;
        assert.equal(result.status, 502);
        assert.match((await result.json()).error, mode === "early-eof" ? /ended unexpectedly/ : /Could not open/);
      }
      assert.deepEqual(calls, ["?after=0", "?after=0&follow=1", ...(mode.startsWith("deadline") ? ["?after=0"] : [])]);
    });
  }
});

test("v2 builder tools omit version on publish_bot and tolerate strict-mode null and blank optional args", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  const bot = "b0000000000000099";
  const released: Array<{ bot: string; version: number | undefined; user: string | undefined; label: string | undefined }> = [];
  const updates: Array<Record<string, unknown>> = [];
  const previewCalls: Array<{ sql: string | undefined; opts: Record<string, unknown> }> = [];
  const builder = new Builder({
    db,
    bots: {
      release: async (id: string, version?: number, user?: string, _healBase?: number, label?: string) => {
        released.push({ bot: id, version, user, label });
        return { version: released.length + 1 };
      },
      listVersions: async () => released.map((_, i) => ({ version: i + 2, released: true })),
      webhooks: { list: async () => [] },
      get: async () => ({
        id: bot, name: "quiz", status: "draft", avatarEmoji: "🎲", description: "Updated", voice: "rachel",
        releasedVersion: 1, bindings: [], app: { id: "1558517178225918054", name: "QuizApp", status: "ready" },
      }),
      permissions: async () => 0n,
      update: async (_owner: string, _id: string, patch: Record<string, unknown>) => { updates.push(patch); },
      previewData: async (_owner: string, _id: string, sql?: string, opts: Record<string, unknown> = {}) => {
        previewCalls.push({ sql, opts });
        return { tables: [] };
      },
    } as never,
    apps: {
      botGuilds: async () => [{ id: "1548747155605299250", name: "Test Server" }],
    } as never,
    auth: {} as never, credits: {} as never, publicUrl,
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: runtime.fetch },
    v2Tenant: config,
  });
  await db.query("insert into users (id, name) values ($1, 'Strict owner')", [config.owner]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'quiz')", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, config.owner]);
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent, open_bot) values ($1, $2, '', 'v2', $2, $3)", [config.owner, config.agentId, bot]);

  const rpc = async (method: string, params?: Record<string, unknown>, claims?: Record<string, unknown>) => {
    const token = await runtime.token({
      agent: config.agentId, subject: config.owner, actor: config.owner,
      tenant: config.tenantId, context: { builder: "user" },
    }, toolsUrl, claims ? { claims } : undefined);
    const response = await builder.toolServerV2(new Request(toolsUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    }));
    return response.json() as Promise<{ result?: { tools?: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>; isError?: boolean; content?: Array<{ text: string }> }; error?: unknown }>;
  };

  // Schema check: v2 publish_bot has no `version` property and allows null on optional fields.
  const listed = await rpc("tools/list");
  const byName = new Map(listed.result!.tools!.map(t => [t.name, t.inputSchema.properties]));
  const pubProps = byName.get("publish_bot")!;
  assert.equal("version" in pubProps, false, "v2 publish_bot must not expose version");
  const allowsNull = (prop: unknown) => Array.isArray((prop as { anyOf?: unknown[] })?.anyOf) &&
    (prop as { anyOf: Array<{ type?: string }> }).anyOf.some(branch => branch.type === "null");
  assert.equal(allowsNull(pubProps.summary), true);
  assert.equal(allowsNull(pubProps.label), true);
  assert.equal(allowsNull(byName.get("list_channels")!.guild), true);
  assert.equal(allowsNull(byName.get("preview_data")!.server), true);
  assert.equal(allowsNull(byName.get("update_bot")!.paused), true);
  assert.equal(allowsNull(byName.get("update_bot")!.resumeSchedule), true);
  assert.equal(allowsNull(byName.get("preview_transcript")!.before), true);

  // publish_bot with blank label "" and with null label/summary both release saved code (version: undefined, label: undefined).
  const approval = { approval: { input: await relayedApproval(db, config.owner, "in_pub"), by: { id: config.owner }, at: Date.now() } };
  const pubBlank = await rpc("tools/call", { name: "publish_bot", arguments: { bot, summary: "Fix commands", label: "" }, _meta: { "agent-runtime/idempotencyKey": "pub-blank" } }, approval);
  assert.notEqual(pubBlank.result?.isError, true, JSON.stringify(pubBlank));
  const pubNull = await rpc("tools/call", { name: "publish_bot", arguments: { bot, summary: null, label: null }, _meta: { "agent-runtime/idempotencyKey": "pub-null" } }, approval);
  assert.notEqual(pubNull.result?.isError, true, JSON.stringify(pubNull));
  assert.deepEqual(released, [
    { bot, version: undefined, user: config.owner, label: undefined },
    { bot, version: undefined, user: config.owner, label: undefined },
  ]);
  // An approval camelRun signed for the person that camel-bots never relayed for them (an answer sent to camelRun
  // with the tenant key alone) approves nothing.
  const unrelayed = { approval: { input: "in_not_relayed", by: { id: config.owner }, at: Date.now() } };
  const pubUnrelayed = await rpc("tools/call", { name: "publish_bot", arguments: { bot, summary: "Sneak" }, _meta: { "agent-runtime/idempotencyKey": "pub-unrelayed" } }, unrelayed);
  assert.equal(pubUnrelayed.result?.isError, true, JSON.stringify(pubUnrelayed));
  assert.match(pubUnrelayed.result!.content![0]!.text, /own approval/);
  // Relayed for someone else: still not this person's approval.
  const othersInput = await relayedApproval(db, "someone-else", "in_someone_else");
  const pubOthers = await rpc("tools/call", { name: "publish_bot", arguments: { bot, summary: "Sneak" }, _meta: { "agent-runtime/idempotencyKey": "pub-others" } }, { approval: { input: othersInput, by: { id: config.owner }, at: Date.now() } });
  assert.equal(pubOthers.result?.isError, true, JSON.stringify(pubOthers));
  assert.equal(released.length, 2);

  // list_channels with guild: "" or guild: null lists servers cleanly instead of failing.
  for (const guild of ["", null]) {
    const ch = await rpc("tools/call", { name: "list_channels", arguments: { bot, guild } });
    assert.notEqual(ch.result?.isError, true, JSON.stringify(ch));
    assert.match(ch.result!.content![0]!.text, /Test Server/);
  }

  // preview_data with blank/null server & sql reads default test tables without throwing.
  for (const args of [{ bot, sql: "", server: "", shared: false }, { bot, sql: null, server: null, shared: null }]) {
    const pd = await rpc("tools/call", { name: "preview_data", arguments: args });
    assert.notEqual(pd.result?.isError, true, JSON.stringify(pd));
  }
  assert.deepEqual(previewCalls, [{ sql: undefined, opts: {} }, { sql: undefined, opts: {} }]);

  // update_bot with blank strings and paused: null only changes the non-empty field.
  const upd = await rpc("tools/call", {
    name: "update_bot",
    arguments: { bot, name: "", emoji: "", description: "Updated", paused: null, resumeSchedule: "", voice: "" },
  });
  assert.notEqual(upd.result?.isError, true, JSON.stringify(upd));
  assert.equal(updates.length, 1);
  assert.deepEqual(Object.fromEntries(Object.entries(updates[0]!).filter(([, v]) => v !== undefined)), { description: "Updated" });
});

test("sniffImageMime detects PNG, JPEG, GIF, and WebP magic bytes and overrides misdeclared MIME types", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const gif87 = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00]);
  const gif89 = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
  const plainText = new TextEncoder().encode("hello world");

  assert.equal(sniffImageMime(png, "image/jpeg"), "image/png");
  assert.equal(sniffImageMime(jpeg, "image/png"), "image/jpeg");
  assert.equal(sniffImageMime(gif87, "image/png"), "image/gif");
  assert.equal(sniffImageMime(gif89, "image/jpeg"), "image/gif");
  assert.equal(sniffImageMime(webp, "image/png"), "image/webp");
  assert.equal(sniffImageMime(plainText, "Text/Plain; charset=utf-8"), "text/plain");
  assert.equal(sniffImageMime(plainText), "application/octet-stream");
  assert.equal(sniffImageMime(new Uint8Array([0xff, 0xd8]), "image/png"), "image/png");

  // End-to-end check on BuilderV2.prompt + BuilderV2.upload: misdeclared Discord JPEG (.png) is sent as image/jpeg.
  let runBody: any = null;
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === "https://cdn.discordapp.com") {
      return new Response(jpeg, { headers: { "content-type": "image/png" } });
    }
    if (url.pathname === `/v2/agents/${config.agentId}/runs/req_sniff_123456`) {
      return Response.json({ error: { code: "run_not_found", message: "not found" } }, { status: 404 });
    }
    if (url.pathname === `/v2/agents/${config.agentId}`) {
      return Response.json({ id: config.agentId, repoId: "repo_1", branch: "main", activeRunId: null, lastRun: null });
    }
    if (url.pathname === "/v2/repos/repo_1/write") {
      return Response.json({ commit: "sha_upload_1" });
    }
    if (url.pathname === `/v2/agents/${config.agentId}/runs` && init?.method === "POST") {
      runBody = JSON.parse(String(init.body));
      return Response.json({
        id: "run_1", agentId: config.agentId, idempotencyKey: runBody.idempotencyKey,
        startedAt: Date.now(), status: "queued", text: "", output: null, batchedInto: null,
        inputs: [], usage: { costUsd: 0 }, error: null,
      });
    }
    throw new Error(`Unexpected fetch ${init?.method ?? "GET"} ${url}`);
  };

  const client = new BuilderV2(config, fakeFetch);
  await client.prompt({
    text: "look at this image",
    requestId: "req_sniff_123456",
    files: [
      { url: "https://cdn.discordapp.com/attachments/1/2/photo.png", name: "photo.png", contentType: "image/png" },
      { data: webp, name: "sticker.png", contentType: "image/png" },
    ],
  });
  assert.deepEqual(runBody.files.map((f: { contentType: string }) => f.contentType), ["image/jpeg", "image/webp"]);

  const uploaded = await client.upload("uploads/web", "misnamed.png", jpeg, "image/png");
  assert.equal(uploaded.contentType, "image/jpeg");
});

test("BuilderV2 handles both flat and nested input_required events, ignores malformed ones, and closes SSE cleanly on disconnect", async () => {
  const flatEvent = {
    seq: 1, runId: "run_flat", type: "input_required", createdAt: 1_700_000_000_000,
    data: {
      inputId: "in_flat_1", toolCallId: "tc_1", kind: "question",
      prompt: { question: "Pick a color?", options: ["Red", "Blue"] },
      expiresAt: Date.now() + 60_000,
    },
  };
  const nestedEvent = {
    seq: 2, runId: "run_flat", type: "input_required", createdAt: 1_700_000_001_000,
    data: {
      input: {
        id: "in_nested_2", toolCallId: "tc_2", kind: "approval",
        prompt: { tool: "bot__publish_bot", message: "Publish now?" },
        status: "pending", expiresAt: Date.now() + 60_000,
      },
    },
  };
  const malformedEvent = {
    seq: 3, runId: "run_flat", type: "input_required", createdAt: 1_700_000_002_000,
    data: { inputId: "in_bad" },
  };
  const encoder = new TextEncoder();
  const makeFetch = (mode: "poll" | "sse-events" | "sse-disconnect" | "sse-eof"): typeof fetch => async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/runs/run_flat")) {
      return Response.json({
        id: "run_flat", agentId: config.agentId, idempotencyKey: "req_flat_1",
        startedAt: 1_700_000_000_000, status: "input_required", text: "", output: null,
        batchedInto: null, inputs: [], usage: { costUsd: 0 }, error: null,
      });
    }
    if (url.pathname.endsWith("/events") && !url.searchParams.has("follow")) {
      if (mode === "poll") {
        return Response.json({ events: [flatEvent, nestedEvent, malformedEvent], nextAfter: 3 });
      }
      return Response.json({ events: [], nextAfter: 0 });
    }
    if (url.pathname.endsWith("/events") && url.searchParams.get("follow") === "1") {
      if (mode === "sse-eof") {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (mode === "sse-disconnect") {
        const body = new ReadableStream<Uint8Array>({
          pull() {
            const err = new TypeError("terminated");
            (err as { cause?: unknown }).cause = { code: "ECONNRESET" };
            throw err;
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(encoder.encode(
              `data: ${JSON.stringify(flatEvent)}\n\n`
              + `data: ${JSON.stringify(nestedEvent)}\n\n`
              + `data: ${JSON.stringify(malformedEvent)}\n\n`,
            ));
            return;
          }
          const err = new TypeError("terminated");
          throw err;
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  // 1. Long-poll events() handles flat, nested, and promptless input_required without crashing.
  const pollClient = new BuilderV2(config, makeFetch("poll"));
  const page = await pollClient.events("0", 0);
  assert.equal(page.cursor, "3");
  const inputs = page.events.filter(f => f.data.event?.type === "input_required").map(f => f.data.event?.input as any);
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].id, "in_flat_1");
  assert.equal(inputs[0].kind, "question");
  assert.equal(inputs[0].message, "Pick a color?");
  assert.equal(inputs[1].id, "in_nested_2");
  assert.equal(inputs[1].kind, "approval");
  assert.equal(inputs[1].message, "Publish now?");
  // Promptless input_required (seq 3) still emits snapshot + response frames so BuilderDm immediately fetches /inputs.
  const seq3Frames = page.events.slice(-2);
  assert.deepEqual(seq3Frames, [
    { id: "", data: { type: "snapshot" } },
    { id: "3", data: { type: "response", id: "req_flat_1" } },
  ]);

  // 2. SSE chatEvents() projects both flat and nested input_required, skips malformed, and closes cleanly on upstream disconnect.
  const sseClient = new BuilderV2(config, makeFetch("sse-events"));
  const sseRes = await sseClient.chatFetch(`${BUILDER_V2_CHAT_ORIGIN}/v1/agents/${config.agentId}/events`, {
    headers: { "last-event-id": "0" },
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.match(sseText, /"in_flat_1"/);
  assert.match(sseText, /"in_nested_2"/);
  assert.doesNotMatch(sseText, /"in_bad"/);

  // 3. Immediate ECONNRESET / terminated closes SSE cleanly (does not reject reader).
  const dropClient = new BuilderV2(config, makeFetch("sse-disconnect"));
  const dropRes = await dropClient.chatFetch(`${BUILDER_V2_CHAT_ORIGIN}/v1/agents/${config.agentId}/events`, {
    headers: { "last-event-id": "0" },
  });
  assert.equal(dropRes.status, 200);
  const dropText = await dropRes.text();
  assert.match(dropText, /event: ready/);

  // 4. Clean upstream EOF (e.g. DO hibernation/eviction/deploy) also closes SSE cleanly without throwing.
  const eofClient = new BuilderV2(config, makeFetch("sse-eof"));
  const eofRes = await eofClient.chatFetch(`${BUILDER_V2_CHAT_ORIGIN}/v1/agents/${config.agentId}/events`, {
    headers: { "last-event-id": "0" },
  });
  assert.equal(eofRes.status, 200);
  const eofText = await eofRes.text();
  assert.match(eofText, /event: ready/);
});

test("Builder state() does not 503 and POST chat self-heals a v2 row whose v2_agent is NULL", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ($1, 'Owner')", [config.owner]);
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, 'legacy-null-v2', '', 'v2', null)", [config.owner]);

  const healedId = "agt_healed_001";
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === "PUT" && url.pathname.startsWith("/v2/definitions/")) {
      return Response.json({ slug: "camel-builder" });
    }
    if (init?.method === "PUT" && url.pathname.startsWith("/v2/agents/") && !url.pathname.endsWith("/repo")) {
      return Response.json({ id: healedId });
    }
    if (init?.method === "PUT" && url.pathname === `/v2/agents/${healedId}/repo`) {
      return Response.json({ repoId: "repo_healed_1" });
    }
    if (url.pathname === `/v2/agents/${healedId}` && (init?.method ?? "GET") === "GET") {
      return Response.json({ id: healedId, repoId: "repo_healed_1", branch: "main", activeRunId: null, lastRun: null });
    }
    throw new Error(`Unexpected fetch ${init?.method ?? "GET"} ${url}`);
  };

  const builder = new Builder({
    db,
    bots: {} as any,
    auth: { session: async () => ({ user: { id: config.owner, name: "Owner" } }) } as any,
    camelRun: { url: "https://v1.test", apiKey: "v1-key", fetch: fakeFetch },
    credits: { isLocal: false, today: async () => ({}) } as any,
    publicUrl: "https://bots.test",
    v2Tenant: { tenantId: config.tenantId, apiKey: config.apiKey },
    v2Skills: false,
  });

  // GET /api/builder succeeds cleanly instead of throwing 503 when runtime = 'v2' and v2_agent IS NULL.
  const state = await builder.state(config.owner);
  assert.equal(state.agentId, "legacy-null-v2");

  // POST /api/builder/chat self-heals v2_agent via prepareNewV2().
  const chatResponse = await builder.handleChat(new Request("https://bots.test/api/builder/chat", {
    method: "POST",
    headers: { origin: "https://bots.test", "content-type": "application/json" },
    body: JSON.stringify({ action: "token" }),
  }), config.owner);
  assert.equal(chatResponse.status, 200);
  const { rows: [repaired] } = await db.query("select runtime, agent, v2_agent from builder_agents where owner = $1", [config.owner]);
  assert.deepEqual(repaired, { runtime: "v2", agent: "legacy-null-v2", v2_agent: healedId });
});

test("BuilderV2.upload() lazily provisions a workspace repo when GET /agents/:id returns repoId: null", async () => {
  const seen: string[] = [];
  let writeRef: string | undefined;
  let putReturnsRepo = true;
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    seen.push(`${method} ${url.pathname}`);
    if (method === "GET" && url.pathname === `/v2/agents/${config.agentId}`) {
      return Response.json({ id: config.agentId, repoId: null, branch: "", activeRunId: null, lastRun: null });
    }
    if (method === "PUT" && url.pathname === `/v2/agents/${config.agentId}/repo`) {
      return Response.json(putReturnsRepo ? { repoId: "repo_lazy_1" } : {});
    }
    if (method === "POST" && url.pathname === "/v2/repos/repo_lazy_1/write") {
      writeRef = (JSON.parse(String(init?.body)) as { ref: string }).ref;
      return Response.json({ commit: "sha_lazy_commit_1" });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };

  const client = new BuilderV2(config, fakeFetch);
  const uploaded = await client.upload("uploads/discord", "photo.txt", new TextEncoder().encode("hello"), "text/plain");
  assert.equal(uploaded.commit, "sha_lazy_commit_1");
  assert.match(uploaded.path, /^\/workspace\/uploads\/discord\/[a-f0-9]{8}-photo\.txt$/);
  assert.equal(writeRef, "refs/heads/main");
  assert.deepEqual(seen, [
    `GET /v2/agents/${config.agentId}`,
    `PUT /v2/agents/${config.agentId}/repo`,
    "POST /v2/repos/repo_lazy_1/write",
  ]);

  // Second upload reuses the cached repo without re-fetching agent state or re-provisioning.
  seen.length = 0;
  const second = await client.upload("uploads/discord", "second.txt", new TextEncoder().encode("world"), "text/plain");
  assert.equal(second.commit, "sha_lazy_commit_1");
  assert.deepEqual(seen, ["POST /v2/repos/repo_lazy_1/write"]);

  // If PUT /agents/:id/repo still returns no repoId, throws 503 workspace_missing.
  putReturnsRepo = false;
  const broken = new BuilderV2(config, fakeFetch);
  await assert.rejects(
    broken.upload("uploads/discord", "fail.txt", new TextEncoder().encode("x"), "text/plain"),
    (err: unknown) => (err as { status?: number; code?: string }).status === 503
      && (err as { code?: string }).code === "workspace_missing",
  );
});

test("v2 publish_bot hides owner webhooks from collaborators and waits while manager is busy; own-app channel tools enforce owner, server-management, and notFromManager", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  const bot = "b0000000000000101";
  const appId = "1558517178225918099";
  const managedGuild = "1548747155605299251";
  const unmanagedGuild = "1548747155605299252";
  const unknownMemberGuild = "1548747155605299253";
  const uninstalledGuild = "1548747155605299254";
  const channelId = "2548747155605299251";
  const collabAgent = "agt_v2_collab";
  const secretWebhooks = [{ name: "stripe", url: "https://bots.example/hooks/b0000000000000101/stripe/super-secret-token" }];

  let releaseCount = 0;
  let webhookListCalls = 0;
  let botGuildsCalls = 0;
  let channelListCalls = 0;
  let bindCalls = 0;
  const manageCalls: string[] = [];

  const fetchRuntime: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/.well-known/jwks.json")) return runtime.fetch(input, init);
    const runMatch = /^\/v2\/agents\/([^/]+)\/runs\/([^/]+)$/.exec(url.pathname);
    if (runMatch) {
      const [, agentId, runId] = runMatch;
      return Response.json({ id: runId, idempotencyKey: runId, agentId, status: "running" });
    }
    const agentMatch = /^\/v2\/agents\/([^/]+)$/.exec(url.pathname);
    if (agentMatch && (init?.method ?? "GET") === "GET") {
      return Response.json({ id: agentMatch[1], status: "idle", activeRunId: null });
    }
    throw new Error(`Unexpected fetch ${init?.method ?? "GET"} ${url.pathname}`);
  };

  const builder = new Builder({
    db,
    bots: {
      release: async () => ({ version: ++releaseCount }),
      listVersions: async () => Array.from({ length: releaseCount }, (_, i) => ({ version: i + 1, released: i + 1 === releaseCount })),
      webhooks: {
        list: async () => {
          webhookListCalls++;
          return secretWebhooks;
        },
      },
      get: async (who: string) => ({
        id: bot, name: "tally", status: "live", avatarEmoji: "🎲", description: "Tallies", voice: "rachel",
        releasedVersion: 1, bindings: [],
        app: { id: appId, name: "TallyApp", status: "ready" },
        ...(who === other.owner ? { sharing: { role: "collaborator", owner: config.owner, ownerName: "Owner" } } : {}),
      }),
      permissions: async () => 0n,
      channels: async () => {
        channelListCalls++;
        return [{ id: channelId, name: "general", category: null }];
      },
      bind: async (_botId: string, guild: string, channels: string[] | "all") => {
        bindCalls++;
        return {
          bindings: channels === "all"
            ? [{ guildId: guild, guildName: "Managed", channelId: null, channelName: null, allChannels: true }]
            : channels.map(id => ({ guildId: guild, guildName: "Managed", channelId: id, channelName: "general" })),
        };
      },
      managesInstallServer: async (_person: string, _app: string | null, guild: string) => {
        manageCalls.push(guild);
        if (guild === managedGuild) return true;
        if (guild === unmanagedGuild) return false;
        if (guild === unknownMemberGuild) throw new DiscordApiError("GET", `/guilds/${guild}/members/${config.owner}`, 404, { code: 10007, message: "Unknown Member" });
        if (guild === uninstalledGuild) throw new DiscordApiError("GET", `/guilds/${guild}`, 403, { code: 50001, message: "Missing Access" });
        return false;
      },
    } as never,
    apps: {
      botGuilds: async () => {
        botGuildsCalls++;
        return [{ id: managedGuild, name: "Managed" }];
      },
    } as never,
    auth: {} as never,
    credits: {} as never,
    publicUrl,
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: fetchRuntime },
    v2Tenant: config,
  });

  await db.query("insert into users (id, name) values ($1, 'Owner'), ($2, 'Collaborator')", [config.owner, other.owner]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'tally')", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, config.owner]);
  await db.query("insert into bot_shares (bot) values ($1)", [bot]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, other.owner]);
  await db.query(
    "insert into builder_agents (owner, agent, setup, runtime, v2_agent, open_bot) values ($1, $2, '', 'v2', $2, $4), ($3, $5, '', 'v2', $5, $4)",
    [config.owner, config.agentId, other.owner, bot, collabAgent],
  );

  const callTool = async (
    who: { owner: string; agent: string },
    name: string,
    args: Record<string, unknown>,
    opts: { key?: string; req?: string; approved?: boolean } = {},
  ) => {
    const claims: Record<string, unknown> = { req: opts.req ?? "run_user" };
    if (opts.approved) claims.approval = { input: await relayedApproval(db, who.owner), by: { id: who.owner }, at: Date.now() };
    const token = await runtime.token({
      agent: who.agent, subject: who.owner, actor: who.owner,
      tenant: config.tenantId, context: { builder: "user" },
    }, toolsUrl, { claims });
    const response = await builder.toolServerV2(new Request(toolsUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name, arguments: args, ...(opts.key ? { _meta: { "agent-runtime/idempotencyKey": opts.key } } : {}) },
      }),
    }));
    const payload = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    const text = payload.result.content[0]!.text;
    return { isError: payload.result.isError === true, value: payload.result.isError ? text : JSON.parse(text) };
  };

  const ownerActor = { owner: config.owner, agent: config.agentId };
  const collabActor = { owner: other.owner, agent: collabAgent };

  // 1. publish_bot: collaborator does NOT receive owner's secret inbound webhook URLs/tokens; owner DOES.
  const collabPub = await callTool(collabActor, "publish_bot", { bot, summary: "Collab release", label: null }, { key: "pub-collab", approved: true });
  assert.equal(collabPub.isError, false, String(collabPub.value));
  assert.equal(collabPub.value.webhooks, undefined);
  assert.equal(webhookListCalls, 0);
  assert.ok(!JSON.stringify(collabPub.value).includes("super-secret-token"));

  const ownerPub = await callTool(ownerActor, "publish_bot", { bot, summary: "Owner release", label: null }, { key: "pub-owner", approved: true });
  assert.equal(ownerPub.isError, false, String(ownerPub.value));
  assert.deepEqual(ownerPub.value.webhooks, secretWebhooks);
  assert.equal(webhookListCalls, 1);

  // 2. publish_bot omits nothing on notHeld: refused while manager agent is actively working on a brief.
  await db.query("insert into bot_managers (bot, agent, v2_agent) values ($1, 'agt_mgr', 'agt_mgr')", [bot]);
  await db.query(
    `insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state)
     values ('brief_busy', $1, 'agt_mgr', $2, $3, 'run_user', 'notice_busy', 'Edit bot', 'Edit bot', 'sent')`,
    [bot, config.owner, config.agentId],
  );
  const releasesBeforeBusy = releaseCount;
  const busyPub = await callTool(ownerActor, "publish_bot", { bot, summary: "During brief", label: null }, { key: "pub-busy", approved: true });
  assert.equal(busyPub.isError, true);
  assert.match(String(busyPub.value), /manager agent is working on a brief/);
  assert.equal(releaseCount, releasesBeforeBusy);

  // Once the brief is delivered, publish_bot proceeds cleanly.
  await db.query("update manager_briefs set state = 'delivered' where id = 'brief_busy'");
  const afterBusyPub = await callTool(ownerActor, "publish_bot", { bot, summary: "After brief", label: null }, { key: "pub-after-busy", approved: true });
  assert.equal(afterBusyPub.isError, false, String(afterBusyPub.value));
  assert.equal(releaseCount, releasesBeforeBusy + 1);

  // 3. Collaborator cannot call list_channels (with or without guild), add_channel, or add_all_channels.
  for (const [name, args, approved] of [
    ["list_channels", { bot, guild: null }, false],
    ["list_channels", { bot, guild: managedGuild }, false],
    ["add_channel", { bot, guild: managedGuild, channel: channelId }, false],
    ["add_all_channels", { bot, guild: managedGuild }, true],
  ] as const) {
    const res = await callTool(collabActor, name, args, { key: `collab-${name}-${String(args.guild)}`, approved });
    assert.equal(res.isError, true, name);
    assert.match(String(res.value), /Only tally's owner/, name);
  }
  assert.deepEqual([botGuildsCalls, manageCalls.length, channelListCalls, bindCalls], [0, 0, 0, 0]);

  // 4. Owner cannot list or bind channels in a server they don't manage (false or 404/10007 Unknown Member).
  for (const badGuild of [unmanagedGuild, unknownMemberGuild]) {
    for (const [name, args, approved] of [
      ["list_channels", { bot, guild: badGuild }, false],
      ["add_channel", { bot, guild: badGuild, channel: channelId }, false],
      ["add_all_channels", { bot, guild: badGuild }, true],
    ] as const) {
      const res = await callTool(ownerActor, name, args, { key: `unmanaged-${badGuild}-${name}`, approved });
      assert.equal(res.isError, true, `${name} ${badGuild}`);
      assert.match(String(res.value), /Manage Server or Administrator/, `${name} ${badGuild}`);
    }
  }
  assert.deepEqual([channelListCalls, bindCalls], [0, 0]);

  // 5. Missing Access (403/50001) on managesInstallServer surfaces the app invite link cleanly.
  const notInstalled = await callTool(ownerActor, "add_channel", { bot, guild: uninstalledGuild, channel: channelId });
  assert.equal(notInstalled.isError, true);
  assert.match(String(notInstalled.value), new RegExp(`isn't in that server: share https://discord\\.com/oauth2/authorize\\?client_id=${appId}`));

  // 6. add_channel and add_all_channels are blocked in a turn answering a manager agent's notice.
  const noticeAdd = await callTool(ownerActor, "add_channel", { bot, guild: managedGuild, channel: channelId }, { req: "notice_busy" });
  assert.equal(noticeAdd.isError, true);
  assert.match(String(noticeAdd.value), /answers a manager agent's answer/);
  const noticeAll = await callTool(ownerActor, "add_all_channels", { bot, guild: managedGuild }, { key: "all-notice", req: "notice_busy", approved: true });
  assert.equal(noticeAll.isError, true);
  assert.match(String(noticeAll.value), /answers a manager agent's answer/);

  // 7. Owner on a managed server in a normal user turn succeeds for list_channels, add_channel, and add_all_channels.
  const okList = await callTool(ownerActor, "list_channels", { bot, guild: managedGuild });
  assert.equal(okList.isError, false, String(okList.value));
  assert.equal(okList.value.channels.length, 1);
  const okAdd = await callTool(ownerActor, "add_channel", { bot, guild: managedGuild, channel: channelId });
  assert.equal(okAdd.isError, false, String(okAdd.value));
  const okAll = await callTool(ownerActor, "add_all_channels", { bot, guild: managedGuild }, { key: "all-ok", approved: true });
  assert.equal(okAll.isError, false, String(okAll.value));
  assert.deepEqual([channelListCalls, bindCalls], [1, 2]);
});

test("syncV2AgentDefinition skips superseded userAgentKey, commitV1HistoryRestore disables old compactOnIdle, and ops retire guards active/busy agents", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const owner = config.owner;
  const restoredId = "agt_restored_v2";
  const orphanId = "agt_orphan_v176";
  const orphanKey = userAgentKey(publicUrl, owner);
  const activeMgrId = "agt_active_mgr";
  const busyOrphanId = "agt_busy_orphan";

  await db.query("insert into users (id, name) values ($1, 'Restored User')", [owner]);
  await db.query(
    "insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, 'legacy-1', 'stale-setup', 'v2', $2)",
    [owner, restoredId],
  );
  await db.query("insert into discord_bots (bot, name) values ('bot_mgr_1', 'mgrbot')");
  await db.query("insert into app_bots (bot, owner) values ('bot_mgr_1', $1)", [owner]);
  await db.query("insert into bot_managers (bot, agent, v2_agent) values ('bot_mgr_1', $1, $1)", [activeMgrId]);

  const upserts: Array<{ target: string; body: Record<string, unknown> }> = [];
  const fetchRuntime: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "PUT" && url.pathname.startsWith("/v2/definitions/")) {
      return Response.json({ slug: url.pathname.split("/").at(-1) });
    }
    if (method === "PUT" && url.pathname.startsWith("/v2/agents/")) {
      const target = decodeURIComponent(url.pathname.slice("/v2/agents/".length));
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      upserts.push({ target, body });
      return Response.json({ id: target === orphanKey ? orphanId : target, key: target });
    }
    if (method === "GET" && url.pathname === `/v2/agents/${orphanId}`) {
      return Response.json({ id: orphanId, key: orphanKey, status: "idle", activeRunId: null, messageCount: 42 });
    }
    if (method === "GET" && url.pathname === `/v2/agents/${busyOrphanId}`) {
      return Response.json({ id: busyOrphanId, key: "busy-orphan-key", status: "running", activeRunId: "run_live_1", messageCount: 7 });
    }
    if (method === "POST" && url.pathname === `/v2/agents/${restoredId}/import-history`) {
      return Response.json({ imported: 0, appendedFromSource: 2, alreadyImported: false, messageCount: 10 });
    }
    throw new Error(`Unexpected fetch ${method} ${url.pathname}`);
  };

  const builder = new Builder({
    db,
    bots: {} as never,
    auth: {} as never,
    credits: {} as never,
    publicUrl,
    camelRun: { url: "https://v1.example", apiKey: "v1-key", fetch: fetchRuntime },
    v2Tenant: config,
  });

  // 1. ensureAgent() -> syncV2AgentDefinition() syncs restoredId and immediately disarms compactOnIdle on superseded userAgentKey(owner)
  await builder.ensureAgent(owner);
  assert.deepEqual(
    upserts.map((u) => u.target),
    [orphanKey, restoredId, orphanKey],
    "syncV2AgentDefinition must sync restoredId and disarm superseded userAgentKey(owner)",
  );
  assert.deepEqual(
    upserts[2],
    { target: orphanKey, body: { compactOnIdle: null } },
    "superseded pre-restore agent must have compactOnIdle cleared after canonical sync",
  );

  // 2. commitV1HistoryRestore() disables compactOnIdle on appendFromAgentId after switching
  upserts.length = 0;
  await builder.commitV1HistoryRestore(owner, restoredId, "new-setup", { appendFromAgentId: orphanId });
  assert.deepEqual(upserts, [{ target: orphanId, body: { compactOnIdle: null } }]);

  // 3. POST /ops/builder-v1/restore { mode: "retire" } guards & succeeds
  const opsToken = "ops-secret-test-token";
  const handleOps = opsHandler({ db, token: opsToken, operator: tokenOperator(opsToken), builder });
  const callRetire = (agentId: string) =>
    handleOps(
      new Request(`${publicUrl}/ops/builder-v1/restore`, {
        method: "POST",
        headers: { authorization: `Bearer ${opsToken}`, "content-type": "application/json" },
        body: JSON.stringify({ mode: "retire", agentId }),
      }),
    );

  // Refuses active builder_agents row (409)
  const resActiveBuilder = await callRetire(restoredId);
  assert.equal(resActiveBuilder?.status, 409);

  // Refuses active bot_managers row (409)
  const resActiveManager = await callRetire(activeMgrId);
  assert.equal(resActiveManager?.status, 409);

  // Refuses agent with active run (409)
  const resBusy = await callRetire(busyOrphanId);
  assert.equal(resBusy?.status, 409);

  // Retires orphaned idle agent by clearing compactOnIdle
  upserts.length = 0;
  const resRetire = await callRetire(orphanId);
  assert.equal(resRetire?.status, 200);
  const retiredJson = (await resRetire!.json()) as { retired: boolean; agentId: string; key: string; previousMessageCount: number };
  assert.equal(retiredJson.retired, true);
  assert.equal(retiredJson.key, orphanKey);
  assert.equal(retiredJson.previousMessageCount, 42);
  assert.deepEqual(upserts, [{ target: orphanKey, body: { compactOnIdle: null } }]);
});
