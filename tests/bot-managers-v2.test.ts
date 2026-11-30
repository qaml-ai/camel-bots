import assert from "node:assert/strict";
import { test } from "node:test";
import { testRuntime } from "@camelai/run/testing";
import { Builder, compactCheckResult, definitionKey, userAgentKey } from "../src/api/builder.ts";
import { BotManagers, MANAGER_V2_MAX_STEPS, managerDefinitionKey, managerKey } from "../src/api/bot-managers.ts";
import { BUILDER_V2_MANAGER_TOOLS_PATH, BUILDER_V2_RUNTIME, BUILDER_V2_TOOLS_PATH, MANAGER_V2_COMPACT_ON_IDLE, MANAGER_V2_COMPACT_THRESHOLD_TOKENS } from "../src/app/builder-v2.ts";
import { BUILDER_BUCKET, EndUserCredits } from "../src/app/credits.ts";
import { readManagerAnswer } from "../src/shared/manager-answer.ts";
import { testDatabase } from "./storage-helpers.ts";

const OWNER = "300000000000000010";
const PUBLIC_URL = "https://bots.example";
const V2_TENANT = { tenantId: "tnt_v2test", apiKey: "cr_live_v2_test_key" };

test("toolServerV2 exposes all non-file orchestration tools (including work_on_bot) and removes *_draft_file tools", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  const toolsUrl = PUBLIC_URL + BUILDER_V2_TOOLS_PATH;

  await db.query("insert into users (id, name) values ($1, 'Builder Owner')", [OWNER]);
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, 'agt_b1', '', 'v2', 'agt_b1')", [OWNER]);

  const builder = new Builder({
    db,
    bots: {} as never,
    auth: {} as never,
    credits: {} as never,
    publicUrl: PUBLIC_URL,
    camelRun: { url: "https://run.example", apiKey: "unused", fetch: runtime.fetch },
    v2Tenant: V2_TENANT,
    madeWithOff: true,
  });

  const req = await runtime.request(toolsUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
    subject: OWNER, agent: "agt_b1", tenant: V2_TENANT.tenantId, context: { builder: "user" },
  });
  const res = await builder.toolServerV2(req);
  assert.equal(res.status, 200);
  const json = await res.json();
  const names = new Set<string>(json.result.tools.map((t: { name: string }) => t.name));

  // Direct *_draft_file tools must be removed.
  for (const removed of ["read_draft_file", "edit_draft_file", "write_draft_file", "delete_draft_file", "grep_draft_files"]) {
    assert.equal(names.has(removed), false, `${removed} should be removed from toolServerV2`);
  }

  // All key orchestration, elicitation, app, profile, and approval tools must be present.
  for (const expected of [
    "work_on_bot", "list_bots", "open_bot", "create_bot", "update_bot", "publish_bot", "rollback_bot", "delete_bot",
    "reset_draft", "diff_draft",
    "request_bot_token", "request_client_secret", "request_bot_secret", "request_install",
    "add_channel", "add_all_channels", "uninstall", "list_apps", "switch_app", "remove_app",
    "update_app_profile", "set_app_pictures", "enable_message_content", "enable_server_members",
    "set_bot_profile", "draw_picture", "save_file", "set_made_with",
    "bot_page", "invite_editor", "remove_bot_secret", "turn_off_public_link",
    "template_updates", "update_templates", "undo_template_update",
    "pick_test_server", "post_hello", "search_voices", "report_issue",
    "check", "save", "preview", "preview_ui", "preview_data", "preview_transcript", "read_test_server", "logs", "failures",
  ]) {
    assert.equal(names.has(expected), true, `${expected} should be present in toolServerV2`);
  }
});

test("BotManagers provisions 1 v2 agent per bot bound to CamelFS repoId, enforces LocalEndUserCredits, and settles costUsd", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  const botId = "b_mgr_v2_1";
  const repoId = "repo_bot_1";
  const managerAgentId = "agt_mgr_1";
  const builderAgentId = "agt_builder_1";
  const managerToolsUrl = PUBLIC_URL + BUILDER_V2_MANAGER_TOOLS_PATH;

  await db.query("insert into users (id, name) values ($1, 'Alice')", [OWNER]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'helper')", [botId]);
  await db.query("insert into app_bots (bot, owner, repo_id) values ($1, $2, $3)", [botId, OWNER, repoId]);
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, $2, '', 'v2', $2)", [OWNER, builderAgentId]);

  const credits = new EndUserCredits({
    db,
    camelRun: { url: "https://unused.invalid", apiKey: "unused" },
    builderDailyUsd: 1.5,
    botDailyUsd: 0.45,
    decideDailyUsd: 0.25,
    triageDailyUsd: 10,
  });
  await credits.configure();

  const definitionsUpserted: Array<{ slug: string; body: any }> = [];
  const agentsUpserted: Array<{ key: string; body: any }> = [];
  const runsStarted: Array<{ agent: string; body: any }> = [];
  const noticesReceived: Array<{ prompt: string; idempotencyKey: string }> = [];
  let runStatus: "running" | "completed" = "running";
  let lastIdempotencyKey = "";
  const nativeRunId = "run_mgr_101";

  const fetchV2: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.pathname.endsWith("/.well-known/jwks.json")) return runtime.fetch(input, init);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (method === "PUT" && url.pathname.startsWith("/v2/definitions/")) {
      const slug = decodeURIComponent(url.pathname.slice("/v2/definitions/".length));
      definitionsUpserted.push({ slug, body });
      return Response.json({ slug });
    }
    if (method === "PUT" && url.pathname.startsWith("/v2/agents/")) {
      const key = decodeURIComponent(url.pathname.slice("/v2/agents/".length));
      agentsUpserted.push({ key, body });
      return Response.json({ id: managerAgentId, key, repoId: body.repoId });
    }
    if (method === "POST" && url.pathname === `/v2/agents/${managerAgentId}/runs`) {
      runsStarted.push({ agent: managerAgentId, body });
      lastIdempotencyKey = body.idempotencyKey;
      return Response.json({
        id: nativeRunId,
        agentId: managerAgentId,
        actor: body.actor,
        idempotencyKey: body.idempotencyKey,
        startedAt: Date.now(),
        status: "queued",
        text: "",
        output: null,
        batchedInto: null,
        inputs: [],
        usage: { costUsd: 0 },
        error: null,
      });
    }
    if (method === "GET" && url.pathname === `/v2/agents/${managerAgentId}/runs/${encodeURIComponent(lastIdempotencyKey)}`) {
      return Response.json({
        id: nativeRunId,
        agentId: managerAgentId,
        actor: OWNER,
        idempotencyKey: lastIdempotencyKey,
        startedAt: Date.now() - 1000,
        status: runStatus,
        text: runStatus === "completed" ? "All done" : "",
        output: runStatus === "completed"
          ? { summary: "Added /ping command", saved: true, checks: "passed", questions: [], objective: "Keep /ping working" }
          : null,
        batchedInto: null,
        inputs: [],
        usage: { costUsd: runStatus === "completed" ? 0.12 : 0 },
        error: null,
      });
    }
    if (method === "POST" && url.pathname === `/v2/agents/${builderAgentId}/runs`) {
      noticesReceived.push({ prompt: body.prompt, idempotencyKey: body.idempotencyKey });
      return Response.json({
        id: "run_notice_1",
        agentId: builderAgentId,
        actor: body.actor,
        idempotencyKey: body.idempotencyKey,
        startedAt: Date.now(),
        status: "queued",
        text: "",
        output: null,
        batchedInto: null,
        inputs: [],
        usage: { costUsd: 0 },
        error: null,
      });
    }
    if (method === "GET" && url.pathname === `/v2/repos/${repoId}`) {
      const head = runStatus === "completed" ? "sha_after_brief_1" : "sha_before_brief_1";
      return Response.json({
        repoId, name: "helper", lineage: "lin_1", defaultRef: "refs/heads/main", commit: head,
        refs: [{ name: "refs/heads/main", commit: head, tree: `tree_${head}`, updatedAt: Date.now() }],
      });
    }
    if (method === "GET" && url.pathname === `/v2/repos/${repoId}/read-all`) {
      return Response.json({
        commit: "sha_head_1",
        files: [{ path: "bot.ts", size: 42, mode: 0o644, hash: "h1", binary: false, content: "export const manifest = { name: 'helper' };", base64: null }],
      });
    }
    assert.fail(`Unexpected fetch: ${method} ${url.pathname}${url.search}`);
  };

  const builder = new Builder({
    db,
    bots: {
      list: async () => [],
      check: async () => ({ ok: true, problems: [], handlers: [], manifest: { name: "helper" } }),
    } as never,
    auth: {} as never,
    credits,
    publicUrl: PUBLIC_URL,
    v2Model: "azure/gpt-6.1-terra",
    camelRun: { url: "https://run.example", apiKey: "unused", fetch: fetchV2 },
    v2Tenant: V2_TENANT,
  });

  // Send a brief via BotManagers.
  const sent = await builder.managers.send({
    bot: { id: botId, name: "helper" },
    owner: OWNER,
    person: { id: OWNER, name: "Alice" },
    builderAgent: builderAgentId,
    builderRequest: "req_builder_1",
    task: "Add a /ping command",
    words: "add a /ping command please",
    callKey: "call_1",
  });

  assert.equal(sent.brief.agent, managerAgentId);
  // Verified v2 definition was upserted with native files builtins + manager MCP server.
  assert.equal(definitionsUpserted.length, 1);
  assert.equal(definitionsUpserted[0]!.slug, managerDefinitionKey(PUBLIC_URL));
  assert.deepEqual(definitionsUpserted[0]!.body.builtins, ["files", "human", "web_search", "web_fetch"]);
  assert.equal(definitionsUpserted[0]!.body.mcpServers[0].url, managerToolsUrl);
  assert.equal(definitionsUpserted[0]!.body.model, "azure/gpt-6.1-terra");
  assert.equal(definitionsUpserted[0]!.body.compactThresholdTokens, MANAGER_V2_COMPACT_THRESHOLD_TOKENS);
  assert.deepEqual(definitionsUpserted[0]!.body.compactOnIdle, MANAGER_V2_COMPACT_ON_IDLE);
  assert.equal(definitionsUpserted[0]!.body.thinking, undefined);
  assert.equal(definitionsUpserted[0]!.body.thinkingLevel, undefined);
  assert.equal(definitionsUpserted[0]!.body.reasoning, undefined);

  // Verified v2 manager agent bound directly to bot's CamelFS repoId and stored in bot_managers.v2_agent.
  assert.equal(agentsUpserted.length, 1);
  assert.equal(agentsUpserted[0]!.key, managerKey(PUBLIC_URL, botId));
  assert.equal(agentsUpserted[0]!.body.repoId, repoId);
  assert.equal(agentsUpserted[0]!.body.definition, managerDefinitionKey(PUBLIC_URL));
  const { rows: [mgrRow] } = await db.query("select agent, v2_agent from bot_managers where bot = $1", [botId]);
  assert.deepEqual(mgrRow, { agent: managerAgentId, v2_agent: managerAgentId });

  // Verified run started with whileRunning: "queue", explicit maxSteps, and spendLimitUsd capped to local credit allowance ($1.50).
  assert.equal(runsStarted.length, 1);
  assert.equal(runsStarted[0]!.body.whileRunning, "queue");
  assert.equal(runsStarted[0]!.body.maxSteps, MANAGER_V2_MAX_STEPS);
  assert.equal(runsStarted[0]!.body.spendLimitUsd, 1.5);
  assert.equal(runsStarted[0]!.body.actor, OWNER);

  // Verified managerToolServerV2 accepts signed v2 manager tool JWT using native run ID (`req: run_mgr_101`).
  const mgrToken = await runtime.token(
    { subject: OWNER, agent: managerAgentId, tenant: V2_TENANT.tenantId, context: { builder: "manager", bot: botId } },
    managerToolsUrl,
    { claims: { req: nativeRunId } },
  );
  const mgrListReq = new Request(managerToolsUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${mgrToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const mgrListRes = await builder.managerToolServerV2(mgrListReq);
  assert.equal(mgrListRes.status, 200);
  const mgrToolNames = new Set<string>((await mgrListRes.json()).result.tools.map((t: { name: string }) => t.name));
  assert.equal(mgrToolNames.has("check"), true);
  assert.equal(mgrToolNames.has("save"), true);
  assert.equal(mgrToolNames.has("preview"), true);
  assert.equal(mgrToolNames.has("publish_bot"), false);
  for (const tool of ["bot_page", "invite_editor", "remove_bot_secret", "turn_off_public_link"]) assert.equal(mgrToolNames.has(tool), false, tool);
  assert.equal(mgrToolNames.has("read_draft_file"), false);

  // Verify manager can call `check` using its native run ID (`req: run_mgr_101`).
  const checkReq = new Request(managerToolsUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${mgrToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "check", arguments: { bot: botId } } }),
  });
  const checkRes = await builder.managerToolServerV2(checkReq);
  assert.equal(checkRes.status, 200);
  const checkJson = await checkRes.json();
  assert.equal(checkJson.result.isError, undefined);

  // Complete the run and step() -> settles $0.12 into LocalEndUserCredits & delivers <bot-manager> notice.
  runStatus = "completed";
  const done = await builder.managers.step(sent.brief.id, 0);
  assert.equal(done, true);
  assert.equal(noticesReceived.length, 1);
  const parsedNotice = readManagerAnswer(noticesReceived[0]!.prompt);
  assert.equal(parsedNotice?.summary, "Added /ping command");
  assert.equal(parsedNotice?.botId, botId);

  // Local credits debited $0.12 -> remaining is $1.38.
  const remAfter = await credits.remaining(OWNER, BUILDER_BUCKET);
  assert.ok(Math.abs(remAfter.rawUsd - 1.38) < 1e-6, `Expected 1.38 remaining, got ${remAfter.rawUsd}`);

  // Objective recorded on bot_managers, and base_commit/end_commit recorded on manager_briefs.
  const { rows: [objRow] } = await db.query("select objective from bot_managers where bot = $1", [botId]);
  assert.equal(objRow.objective, "Keep /ping working");
  const { rows: [commitRow] } = await db.query("select base_commit, end_commit from manager_briefs where id = $1", [sent.brief.id]);
  assert.equal(commitRow.base_commit, "sha_before_brief_1");
  assert.equal(commitRow.end_commit, "sha_after_brief_1");

  // Exhaust credits -> next brief reuses cached ensured manager (no extra PUT /v2/agents) and is refused immediately!
  await credits.debit(OWNER, BUILDER_BUCKET, 1.38, "exhaust-test");
  const refusedBrief = await builder.managers.send({
    bot: { id: botId, name: "helper" },
    owner: OWNER,
    person: { id: OWNER, name: "Alice" },
    builderAgent: builderAgentId,
    builderRequest: "req_builder_2",
    task: "Add /pong command",
    words: null,
    callKey: "call_2",
  });
  assert.equal(agentsUpserted.length, 1); // repeat send reused ensured manager cache!
  assert.equal(runsStarted.length, 1); // no second run started!
  const state = await builder.managers.state(OWNER, refusedBrief.brief.id);
  assert.equal(state?.status, "failed");
});

test("v2 builder definition uses PUT /v2/definitions/:slug and syncs existing agents when creditsNote or model changes", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ($1, 'Def Owner')", [OWNER]);

  const defCalls: Array<{ slug: string; body: any }> = [];
  const agentCalls: Array<{ key: string; body: any }> = [];
  const fetchV2: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method === "PUT" && url.pathname.startsWith("/v2/definitions/")) {
      defCalls.push({ slug: decodeURIComponent(url.pathname.slice("/v2/definitions/".length)), body });
      return Response.json({ slug: decodeURIComponent(url.pathname.slice("/v2/definitions/".length)) });
    }
    if (method === "PUT" && url.pathname === `/v2/agents/${userAgentKey(PUBLIC_URL, OWNER)}`) {
      agentCalls.push({ key: userAgentKey(PUBLIC_URL, OWNER), body });
      return Response.json({ id: "agt_def_1" });
    }
    if (method === "PUT" && url.pathname === "/v2/agents/agt_def_1/repo") {
      return Response.json({ repoId: "repo_def_1" });
    }
    assert.fail(`Unexpected ${method} ${url.pathname}`);
  };

  // Deploy 1: model A, with paidCredits (includes creditsNote).
  const deploy1 = new Builder({
    db, bots: {} as never, auth: {} as never, credits: { options: { allowances: { builder: 2, "bot:*": 1 } } } as never,
    publicUrl: PUBLIC_URL, v2Model: "azure/gpt-6.1-terra",
    paidCredits: { applicationId: "123456789012345678" } as never,
    camelRun: { url: "https://run.example", apiKey: "unused", fetch: fetchV2 },
    v2Tenant: V2_TENANT,
  });
  await deploy1.ensureAgent(OWNER);
  assert.equal(defCalls.length, 1);
  assert.equal(defCalls[0]!.slug, definitionKey(PUBLIC_URL));
  assert.equal(defCalls[0]!.body.model, "azure/gpt-6.1-terra");
  assert.match(defCalls[0]!.body.instructions, /work_on_bot/);
  assert.match(defCalls[0]!.body.instructions, /Credits are bought in Discord/);
  assert.equal(defCalls[0]!.body.thinking, undefined);
  assert.equal(defCalls[0]!.body.thinkingLevel, undefined);
  assert.equal(defCalls[0]!.body.reasoning, undefined);
  assert.equal(agentCalls.length, 1);
  assert.equal(agentCalls[0]!.body.definition, definitionKey(PUBLIC_URL));
  assert.equal(agentCalls[0]!.body.model, undefined);

  // Migrated v2 builder with empty setup ('') also syncs automatically on next ensureAgent!
  await db.query("update builder_agents set setup = '' where owner = $1", [OWNER]);
  await deploy1.ensureAgent(OWNER);
  assert.equal(agentCalls.length, 2);
  assert.equal(agentCalls[1]!.body.definition, definitionKey(PUBLIC_URL));
  assert.equal(agentCalls[1]!.body.model, undefined);

  // Deploy 2: model changed -> existing v2 agent is synced automatically on next ensureAgent!
  const deploy2 = new Builder({
    db, bots: {} as never, auth: {} as never, credits: { options: { allowances: { builder: 2, "bot:*": 1 } } } as never,
    publicUrl: PUBLIC_URL, v2Model: "openai/gpt-5",
    paidCredits: { applicationId: "123456789012345678" } as never,
    camelRun: { url: "https://run.example", apiKey: "unused", fetch: fetchV2 },
    v2Tenant: V2_TENANT,
  });
  await deploy2.ensureAgent(OWNER);
  assert.equal(defCalls.length, 2);
  assert.equal(defCalls[1]!.body.model, "openai/gpt-5");
  assert.equal(agentCalls.length, 3);
  assert.equal(agentCalls[2]!.body.definition, definitionKey(PUBLIC_URL));
  assert.equal(agentCalls[2]!.body.model, undefined);
});

test("bot__check strips compiled JSX page ASTs (root/tree) while preserving page metadata, and v2ManagerModel splits builder vs manager models", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  const botId = "b_check_compact_1";
  const repoId = "repo_check_1";
  const managerAgentId = "agt_mgr_split_1";
  const builderAgentId = "agt_builder_split_1";
  const managerToolsUrl = PUBLIC_URL + BUILDER_V2_MANAGER_TOOLS_PATH;

  await db.query("insert into users (id, name) values ($1, 'Split Owner')", [OWNER]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'dashbot')", [botId]);
  await db.query("insert into app_bots (bot, owner, repo_id) values ($1, $2, $3)", [botId, OWNER, repoId]);
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, $2, '', 'v2', $2)", [OWNER, builderAgentId]);

  const bigTree = { t: "Page", p: { title: { lit: "Dashboard" } }, c: Array.from({ length: 100 }, (_, i) => ({ t: "Text", c: [{ lit: `row-${i}-${"x".repeat(200)}` }] })) };
  const samplePage = {
    v: 1,
    id: "dashboard",
    title: { lit: "Dashboard" },
    access: "guildAdmin",
    refresh: "live",
    activity: true,
    data: [{ name: "stats", args: {} }],
    methods: ["resetStats"],
    configKeys: ["prefix"],
    sourceHash: "abc123",
    root: bigTree,
  };

  // Direct helper test (covers both top-level `pages[*].root` and `manifest.pages[*].tree`).
  const compacted = compactCheckResult({
    ok: true,
    pages: [samplePage],
    manifest: {
      pages: [{ id: "overview", title: "Overview", icon: "activity", activity: true, data: ["summary"], methods: ["save"], tree: bigTree }],
    },
  });
  assert.equal("root" in (compacted.pages as Array<Record<string, unknown>>)[0]!, false);
  assert.equal((compacted.pages as Array<Record<string, unknown>>)[0]!.id, "dashboard");
  assert.deepEqual((compacted.pages as Array<Record<string, unknown>>)[0]!.title, { lit: "Dashboard" });
  assert.deepEqual((compacted.pages as Array<Record<string, unknown>>)[0]!.data, [{ name: "stats", args: {} }]);
  assert.deepEqual((compacted.pages as Array<Record<string, unknown>>)[0]!.methods, ["resetStats"]);
  assert.equal((compacted.pages as Array<Record<string, unknown>>)[0]!.activity, true);
  const manifestPages = (compacted.manifest as { pages: Array<Record<string, unknown>> }).pages;
  assert.equal("tree" in manifestPages[0]!, false);
  assert.equal(manifestPages[0]!.id, "overview");
  assert.equal(manifestPages[0]!.title, "Overview");
  assert.deepEqual(manifestPages[0]!.data, ["summary"]);
  assert.deepEqual(manifestPages[0]!.methods, ["save"]);

  const defModels = new Map<string, string>();
  const fetchV2: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.pathname.endsWith("/.well-known/jwks.json")) return runtime.fetch(input, init);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method === "PUT" && url.pathname.startsWith("/v2/definitions/")) {
      const slug = decodeURIComponent(url.pathname.slice("/v2/definitions/".length));
      defModels.set(slug, body.model);
      return Response.json({ slug });
    }
    if (method === "PUT" && url.pathname.startsWith("/v2/agents/")) {
      return Response.json({ id: url.pathname.includes("bot-manager") ? managerAgentId : builderAgentId });
    }
    if (method === "POST" && url.pathname === `/v2/agents/${managerAgentId}/runs`) {
      return Response.json({
        id: "run_split_1", agentId: managerAgentId, actor: OWNER, idempotencyKey: body.idempotencyKey,
        startedAt: Date.now(), status: "queued", text: "", output: null, batchedInto: null, inputs: [], usage: { costUsd: 0 }, error: null,
      });
    }
    if (method === "GET" && url.pathname.startsWith(`/v2/agents/${managerAgentId}/runs/`)) {
      return Response.json({
        id: "run_split_1", agentId: managerAgentId, actor: OWNER, idempotencyKey: "call_split_1",
        startedAt: Date.now(), status: "running", text: "", output: null, batchedInto: null, inputs: [], usage: { costUsd: 0 }, error: null,
      });
    }
    if (method === "GET" && url.pathname === `/v2/repos/${repoId}`) {
      return Response.json({
        repoId, name: "dashbot", lineage: "lin_split", defaultRef: "refs/heads/main", commit: "sha_check_1",
        refs: [{ name: "refs/heads/main", commit: "sha_check_1", tree: "tree_check_1", updatedAt: Date.now() }],
      });
    }
    if (method === "GET" && url.pathname === `/v2/repos/${repoId}/read-all`) {
      return Response.json({
        commit: "sha_check_1",
        files: [{ path: "bot.ts", size: 42, mode: 0o644, hash: "h1", binary: false, content: "export const manifest = {};", base64: null }],
      });
    }
    assert.fail(`Unexpected fetch: ${method} ${url.pathname}`);
  };

  const builder = new Builder({
    db,
    bots: {
      check: async () => ({
        ok: true,
        problems: [],
        handlers: ["command"],
        manifest: {
          commands: [{ name: "ping", description: "Ping" }],
          pages: [{ id: "overview", title: "Overview", data: ["summary"], methods: ["save"], tree: bigTree }],
        },
        pages: [samplePage],
      }),
    } as never,
    auth: {} as never,
    credits: {} as never,
    publicUrl: PUBLIC_URL,
    v2Model: "azure/gpt-6-luna",
    v2ManagerModel: "azure/gpt-6.1-terra",
    camelRun: { url: "https://run.example", apiKey: "unused", fetch: fetchV2 },
    v2Tenant: V2_TENANT,
  });

  // Verify builder uses v2Model (luna) while manager & worker use v2ManagerModel (terra).
  await builder.ensureAgent(OWNER);
  await builder.managers.send({
    bot: { id: botId, name: "dashbot" }, owner: OWNER, person: { id: OWNER, name: "Split Owner" },
    builderAgent: builderAgentId, builderRequest: "req_split_1", task: "Check page", words: null, callKey: "call_split_1",
  });
  assert.equal(defModels.get(definitionKey(PUBLIC_URL)), "azure/gpt-6-luna");
  assert.equal(defModels.get(managerDefinitionKey(PUBLIC_URL)), "azure/gpt-6.1-terra");

  // Verify live `bot__check` MCP tool response strips both `pages[*].root` and `manifest.pages[*].tree`.
  const mgrToken = await runtime.token(
    { subject: OWNER, agent: managerAgentId, tenant: V2_TENANT.tenantId, context: { builder: "manager", bot: botId } },
    managerToolsUrl,
    { claims: { req: "run_split_1" } },
  );
  const checkRes = await builder.managerToolServerV2(new Request(managerToolsUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${mgrToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check", arguments: { bot: botId } } }),
  }));
  assert.equal(checkRes.status, 200);
  const checkJson = await checkRes.json();
  const payloadText = String(checkJson.result.content[0].text);
  assert.ok(payloadText.length < 2_000, `Expected compact check response, got ${payloadText.length} chars`);
  const payload = JSON.parse(payloadText);
  assert.equal(payload.pages[0].id, "dashboard");
  assert.deepEqual(payload.pages[0].title, { lit: "Dashboard" });
  assert.deepEqual(payload.pages[0].data, [{ name: "stats", args: {} }]);
  assert.deepEqual(payload.pages[0].methods, ["resetStats"]);
  assert.equal("root" in payload.pages[0], false);
  assert.equal(payload.manifest.pages[0].id, "overview");
  assert.equal("tree" in payload.manifest.pages[0], false);
});

test("mid-queue bot rename resolves manager tools by immutable bot ID, tags <bot-manager> with renamedFrom, and surfaces web renames/releases in Builder.lead()", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  const botId = "b_rename_mgr_1";
  const repoId = "repo_rename_1";
  const managerAgentId = "agt_mgr_rename_1";
  const builderAgentId = "agt_builder_rename_1";
  const managerToolsUrl = PUBLIC_URL + BUILDER_V2_MANAGER_TOOLS_PATH;

  await db.query("insert into users (id, name) values ($1, 'Rename Owner')", [OWNER]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'testzzz')", [botId]);
  await db.query("insert into app_bots (bot, owner, repo_id) values ($1, $2, $3)", [botId, OWNER, repoId]);
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, $2, '', 'v2', $2)", [OWNER, builderAgentId]);

  let runStatus: "running" | "completed" = "running";
  let lastKey = "";
  const notices: string[] = [];
  const fetchV2: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/.well-known/jwks.json")) return runtime.fetch(input, init);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method === "PUT" && url.pathname.startsWith("/v2/definitions/")) return Response.json({ slug: "camel-bot-manager" });
    if (method === "PUT" && url.pathname.startsWith("/v2/agents/")) return Response.json({ id: managerAgentId, repoId });
    if (method === "POST" && url.pathname === `/v2/agents/${managerAgentId}/runs`) {
      lastKey = body.idempotencyKey;
      return Response.json({
        id: "run_rename_1", agentId: managerAgentId, actor: OWNER, idempotencyKey: lastKey,
        startedAt: Date.now(), status: "queued", text: "", output: null, batchedInto: null, inputs: [], usage: { costUsd: 0 }, error: null,
      });
    }
    if (method === "GET" && url.pathname === `/v2/agents/${managerAgentId}/runs/${encodeURIComponent(lastKey)}`) {
      return Response.json({
        id: "run_rename_1", agentId: managerAgentId, actor: OWNER, idempotencyKey: lastKey,
        startedAt: Date.now() - 1000, status: runStatus, text: "",
        output: runStatus === "completed" ? { summary: "Fixed handler", saved: true, checks: "passed", questions: [], objective: "Done" } : null,
        batchedInto: null, inputs: [], usage: { costUsd: 0.05, outputTokens: 250 }, error: null,
      });
    }
    if (method === "POST" && url.pathname === `/v2/agents/${builderAgentId}/runs`) {
      notices.push(body.prompt);
      return Response.json({
        id: "run_notice_rename", agentId: builderAgentId, actor: body.actor, idempotencyKey: body.idempotencyKey,
        startedAt: Date.now(), status: "queued", text: "", output: null, batchedInto: null, inputs: [], usage: { costUsd: 0 }, error: null,
      });
    }
    if (method === "GET" && url.pathname === `/v2/repos/${repoId}`) {
      return Response.json({ repoId, name: "testzzz", lineage: "lin_r", defaultRef: "refs/heads/main", commit: "sha_r1", refs: [{ name: "refs/heads/main", commit: "sha_r1", tree: "tree_r1", updatedAt: Date.now() }] });
    }
    if (method === "GET" && url.pathname === `/v2/repos/${repoId}/read-all`) {
      return Response.json({ commit: "sha_r1", files: [{ path: "bot.ts", size: 20, mode: 0o644, hash: "h1", binary: false, content: "export const manifest = {};", base64: null }] });
    }
    assert.fail(`Unexpected fetch: ${method} ${url.pathname}`);
  };

  const builder = new Builder({
    db,
    bots: {
      list: async () => [],
      untoldDeleted: async () => [],
      runs: { news: async () => null },
      check: async () => ({ ok: true, problems: [], handlers: [], manifest: { name: "xgen-production" } }),
    } as never,
    auth: { signupContextRead: async () => {} } as never,
    credits: {} as never,
    publicUrl: PUBLIC_URL,
    camelRun: { url: "https://run.example", apiKey: "unused", fetch: fetchV2 },
    v2Tenant: V2_TENANT,
  });

  const sent = await builder.managers.send({
    bot: { id: botId, name: "testzzz" }, owner: OWNER, person: { id: OWNER, name: "Rename Owner" },
    builderAgent: builderAgentId, builderRequest: "req_r1", task: "Fix handler", words: null, callKey: "call_rename_1",
  });

  // Rename the bot mid-queue on the website (`testzzz` -> `xgen-production`) and record a web release.
  await db.query("update discord_bots set name = 'xgen-production' where bot = $1", [botId]);
  await db.query(
    "insert into bot_changes (bot, person, via, kind, detail) values ($1, $2, 'web', 'renamed', $3)",
    [botId, OWNER, JSON.stringify({ name: { from: "testzzz", to: "xgen-production" } })],
  );
  await db.query(
    "insert into bot_changes (bot, person, via, kind, detail) values ($1, $2, 'web', 'released', $3)",
    [botId, OWNER, JSON.stringify({ version: 2 })],
  );

  // Manager passes pre-rename name `"testzzz"` -> still resolves to immutable `actor.bot`!
  const mgrToken = await runtime.token(
    { subject: OWNER, agent: managerAgentId, tenant: V2_TENANT.tenantId, context: { builder: "manager", bot: botId } },
    managerToolsUrl,
    { claims: { req: "run_rename_1" } },
  );
  const checkRes = await builder.managerToolServerV2(new Request(managerToolsUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${mgrToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check", arguments: { bot: "testzzz" } } }),
  }));
  assert.equal(checkRes.status, 200);
  const checkJson = await checkRes.json();
  assert.equal(checkJson.result.isError, undefined, JSON.stringify(checkJson));

  // Complete brief -> <bot-manager> notice carries immutable botId + renamedFrom: "testzzz".
  runStatus = "completed";
  assert.equal(await builder.managers.step(sent.brief.id, 0), true);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /renamed from @testzzz/);
  const parsed = readManagerAnswer(notices[0]!);
  assert.equal(parsed?.bot, "xgen-production");
  assert.equal(parsed?.botId, botId);
  assert.equal(parsed?.renamedFrom, "testzzz");

  // Builder.lead() surfaces <renamed-bots> and <web-releases> once, then never repeats them.
  const firstLead = await builder.lead(OWNER, "status?");
  assert.match(firstLead.text ?? "", /<renamed-bots>[\s\S]*@testzzz -> @xgen-production[\s\S]*<\/renamed-bots>/);
  assert.match(firstLead.text ?? "", /<web-releases>[\s\S]*version 2 published via web by Rename Owner[\s\S]*<\/web-releases>/);
  const secondLead = await builder.lead(OWNER, "status again?");
  assert.doesNotMatch(secondLead.text ?? "", /<renamed-bots>|<web-releases>/);
});

test("BotManagers.step() settlement race settles credits, logs, and dispatches only on the winning ECS node", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const botId = "b_race_1";
  const managerAgentId = "agt_race_1";
  const builderAgentId = "agt_builder_race_1";

  await db.query("insert into users (id, name) values ($1, 'Race Owner')", [OWNER]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'racebot')", [botId]);
  await db.query("insert into app_bots (bot, owner, repo_id) values ($1, $2, 'repo_race')", [botId, OWNER]);
  await db.query("insert into bot_managers (bot, agent, v2_agent) values ($1, $2, $2)", [botId, managerAgentId]);
  await db.query(
    `insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state, status)
     values ('mb_race_1', $1, $2, $3, $4, 'mb_race_1', 'mb_race_1_answer', 'task', 'prompt', 'sent', 'running')`,
    [botId, managerAgentId, OWNER, builderAgentId],
  );

  let settleCalls = 0;
  let dispatchCalls = 0;
  let deliverCalls = 0;
  let reads = 0;
  let releaseBarrier!: () => void;
  const bothReadSent = new Promise<void>(resolve => { releaseBarrier = resolve; });
  const fetchV2: typeof fetch = async () => {
    // Hold until both ECS nodes have read state = 'sent' and entered readV2Run concurrently.
    if (++reads >= 2) releaseBarrier();
    await bothReadSent;
    return Response.json({
      id: "run_race_1", agentId: managerAgentId, actor: OWNER, idempotencyKey: "mb_race_1",
      startedAt: Date.now() - 500, status: "completed", text: "",
      output: { summary: "Done", saved: true, checks: "passed", questions: [], objective: "Obj" },
      batchedInto: null, inputs: [], usage: { costUsd: 0.1, outputTokens: 500 }, error: null,
    });
  };

  const makeManager = () => {
    const m = new BotManagers({
      db,
      publicUrl: PUBLIC_URL,
      v2ApiKey: "k",
      v2Fetch: fetchV2,
      ensureRepo: async () => "repo_race",
      sendNotice: async () => { deliverCalls++; },
      credits: {
        isLocal: true,
        settleV2Run: async () => { settleCalls++; },
      } as never,
    });
    m.dispatch = async () => { dispatchCalls++; };
    return m;
  };

  const nodeA = makeManager();
  const nodeB = makeManager();
  const [resA, resB] = await Promise.all([nodeA.step("mb_race_1", 0), nodeB.step("mb_race_1", 0)]);
  assert.equal(resA, true);
  assert.equal(resB, true);
  assert.equal(settleCalls, 1, "credits must be settled exactly once across racing nodes");
  assert.equal(dispatchCalls, 1, "dispatch must run only on the winning node");
  assert.equal(deliverCalls, 1, "deliver must run only on the winning node");
});

test("BotManagers.give() awaits trackV2Run and advances queued pending briefs on sync failures", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const botId = "b_queue_adv";
  const managerAgentId = "agt_queue_adv";
  const builderAgentId = "agt_builder_queue_adv";
  const userOut = "u_queue_out";
  const user4xx = "u_queue_4xx";
  const userOk = "u_queue_ok";

  for (const [id, name] of [[userOut, "Out"], [user4xx, "BadReq"], [userOk, "Ok"]] as const) {
    await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
  }
  await db.query("insert into discord_bots (bot, name) values ($1, 'queuebot')", [botId]);
  await db.query("insert into app_bots (bot, owner, repo_id) values ($1, $2, 'repo_queue')", [botId, userOk]);
  await db.query("insert into bot_shares (bot) values ($1)", [botId]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2), ($1, $3)", [botId, userOut, user4xx]);
  await db.query("insert into bot_managers (bot, agent, v2_agent) values ($1, $2, $2)", [botId, managerAgentId]);

  // Queue 3 pending briefs on the same bot:
  // 1) fails synchronously due to !rem.allowed
  // 2) fails synchronously due to 400 from CamelRun v2
  // 3) succeeds and must await trackV2Run before dispatch() resolves
  await db.query(
    `insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state, created_at) values
      ('mb_q1', $1, $2, $3, $6, 'mb_q1', 'mb_q1_answer', 't1', 'p1', 'pending', now() - interval '3 seconds'),
      ('mb_q2', $1, $2, $4, $6, 'mb_q2', 'mb_q2_answer', 't2', 'p2', 'pending', now() - interval '2 seconds'),
      ('mb_q3', $1, $2, $5, $6, 'mb_q3', 'mb_q3_answer', 't3', 'p3', 'pending', now() - interval '1 seconds')`,
    [botId, managerAgentId, userOut, user4xx, userOk, builderAgentId],
  );

  let trackFinished = false;
  const followed: string[] = [];
  const managers = new BotManagers({
    db,
    publicUrl: PUBLIC_URL,
    v2ApiKey: "k",
    followMs: 0,
    onFollow: id => followed.push(id),
    ensureRepo: async () => "repo_queue",
    sendNotice: async () => {},
    v2Fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.actor === user4xx) {
        return Response.json({ error: { message: "bad brief payload" } }, { status: 400 });
      }
      return Response.json({ id: "run_q3", agentId: managerAgentId, actor: body.actor, status: "running" });
    },
    credits: {
      isLocal: true,
      remaining: async (person: string) => person === userOut
        ? { allowed: false, enabled: true, rawUsd: 0, refusal: "out of credits" }
        : { allowed: true, enabled: true, rawUsd: 10 },
      gptSpendLimitUsd: (usd: number) => usd,
      trackV2Run: async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
        trackFinished = true;
      },
    } as never,
  });

  await managers.dispatch(botId);

  assert.equal(trackFinished, true, "dispatch/give must await trackV2Run before returning");
  const { rows } = await db.query<{ id: string; state: string; status: string; v2_run_id: string | null }>(
    "select id, state, status, v2_run_id from manager_briefs where bot = $1 order by id",
    [botId],
  );
  assert.deepEqual(rows, [
    { id: "mb_q1", state: "ended", status: "failed", v2_run_id: null },
    { id: "mb_q2", state: "ended", status: "failed", v2_run_id: null },
    { id: "mb_q3", state: "sent", status: "queued", v2_run_id: "run_q3" },
  ]);
  assert.deepEqual(followed, ["mb_q1", "mb_q2"]);
});

test("BotManagers.openBriefIds() bounds per-bot backlog so one noisy bot cannot starve other bots", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const botNoisy = "b_noisy";
  const botOther = "b_other";
  const botEnded = "b_ended";

  await db.query("insert into users (id, name) values ($1, 'Fair Owner')", [OWNER]);
  for (const bot of [botNoisy, botOther, botEnded]) {
    await db.query("insert into discord_bots (bot, name) values ($1, $1)", [bot]);
    await db.query("insert into app_bots (bot, owner, repo_id) values ($1, $2, $1)", [bot, OWNER]);
    await db.query("insert into bot_managers (bot, agent, v2_agent) values ($1, $2, $2)", [bot, `agt_${bot}`]);
  }

  // Noisy bot has 1 sent + 65 older pending briefs.
  await db.query(
    `insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state, created_at)
     values ('mb_noisy_sent', $1, $2, $3, 'agt_b', 'mb_noisy_sent', 'mb_noisy_sent_a', 't', 'p', 'sent', now() - interval '2 hours')`,
    [botNoisy, `agt_${botNoisy}`, OWNER],
  );
  for (let i = 0; i < 65; i++) {
    const id = `mb_noisy_p_${String(i).padStart(2, "0")}`;
    await db.query(
      `insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state, created_at)
       values ($1, $2, $3, $4, 'agt_b', $1, $1 || '_a', 't', 'p', 'pending', now() - interval '1 hour' + ($5 * interval '1 second'))`,
      [id, botNoisy, `agt_${botNoisy}`, OWNER, i],
    );
  }
  // Other bots have newer pending and ended briefs.
  await db.query(
    `insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state, created_at) values
      ('mb_other_p', $1, $2, $5, 'agt_b', 'mb_other_p', 'mb_other_p_a', 't', 'p', 'pending', now()),
      ('mb_ended_e', $3, $4, $5, 'agt_b', 'mb_ended_e', 'mb_ended_e_a', 't', 'p', 'ended', now())`,
    [botOther, `agt_${botOther}`, botEnded, `agt_${botEnded}`, OWNER],
  );

  const managers = new BotManagers({
    db,
    publicUrl: PUBLIC_URL,
    v2ApiKey: "k",
    ensureRepo: async () => "repo",
    sendNotice: async () => {},
  });

  const ids = await managers.openBriefIds(60);
  assert.ok(ids.includes("mb_noisy_sent"), "noisy bot sent brief included");
  assert.ok(ids.includes("mb_noisy_p_00"), "noisy bot oldest pending brief included");
  assert.equal(ids.filter(id => id.startsWith("mb_noisy_p_")).length, 1, "noisy bot capped to 1 pending brief");
  assert.ok(ids.includes("mb_other_p"), "other bot pending brief must not be starved");
  assert.ok(ids.includes("mb_ended_e"), "other bot ended notice must not be starved");
});

test("BotManagers.openBriefIds() rotates failing ended notices behind newer recoverable notices", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const bot = "b_rotate";

  await db.query("insert into users (id, name) values ($1, 'Rotate Owner')", [OWNER]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'RotateBot')", [bot]);
  await db.query("insert into app_bots (bot, owner, repo_id) values ($1, $2, $1)", [bot, OWNER]);
  await db.query("insert into bot_managers (bot, agent, v2_agent) values ($1, 'agt_rotate', 'agt_rotate')", [bot]);

  for (let i = 1; i <= 6; i++) {
    const id = `mb_rot_${i}`;
    await db.query(
      `insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state, status, output, created_at, ended_at)
       values ($1, $2, 'agt_rotate', $3, 'agt_b', $1, $1 || '_a', 't', 'p', 'ended', 'done', '{"status":"done"}'::jsonb, now() - interval '10 minutes' + ($4 * interval '1 second'), now())`,
      [id, bot, OWNER, i],
    );
  }

  const delivered: string[] = [];
  const managers = new BotManagers({
    db,
    publicUrl: PUBLIC_URL,
    v2ApiKey: "k",
    ensureRepo: async () => "repo",
    sendNotice: async notice => {
      if (notice.requestId !== "mb_rot_6_a") {
        throw Object.assign(new Error("transient 503"), { status: 503 });
      }
      delivered.push(notice.requestId);
    },
  });

  // First pass picks the oldest 5 ended notices; all 5 fail delivery transiently.
  const first = await managers.openBriefIds(60);
  assert.deepEqual(first, ["mb_rot_1", "mb_rot_2", "mb_rot_3", "mb_rot_4", "mb_rot_5"]);
  for (const id of first) {
    assert.equal(await managers.step(id), false);
  }

  // Second pass rotates the 5 failing notices behind mb_rot_6 so the 6th recoverable notice gets delivered.
  const second = await managers.openBriefIds(60);
  assert.equal(second[0], "mb_rot_6", "recoverable 6th ended notice must rotate to the front");
  assert.equal(await managers.step("mb_rot_6"), true);
  assert.deepEqual(delivered, ["mb_rot_6_a"]);

  const { rows: [row6] } = await db.query<{ state: string }>("select state from manager_briefs where id = 'mb_rot_6'");
  assert.equal(row6?.state, "delivered");
});
