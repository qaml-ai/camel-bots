import assert from "node:assert/strict";
import { test } from "node:test";
import { CamelRunAi } from "../src/app/ai.ts";
import { BUILDER_V2_RUNTIME } from "../src/app/builder-v2.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { Versions } from "../src/app/versions.ts";
import { Bots, ENTRY } from "../src/api/bots.ts";
import { Builder } from "../src/api/builder.ts";
import { Drafts } from "../src/api/drafts.ts";
import { migrate } from "../src/db.ts";
import { camelRunIdeas, IDEA_INSTRUCTIONS } from "../src/ops/first-user-notices.ts";
import { BotProfiler, INSTRUCTIONS } from "../src/ops/profiler.ts";
import { testDatabase } from "./storage-helpers.ts";

const V2_TENANT = { tenantId: "ten_v2_test", apiKey: "v2-secret-key" };

test("ctx.transcribe (bytes and URL) and dictate route onto CamelRun v2 POST /v2/transcriptions", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const calls: Array<{ method: string; url: string; auth: string | null; fields?: Record<string, string>; fileName?: string; fileBytes?: number }> = [];
  const audioBytes = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.method === "GET" && req.url === "https://fixture.invalid/voice-note.ogg") {
      calls.push({ method: "GET", url: req.url, auth: req.headers.get("authorization") });
      return new Response(audioBytes, { status: 200, headers: { "content-type": "audio/ogg" } });
    }
    assert.equal(req.url, `${BUILDER_V2_RUNTIME}/transcriptions`);
    assert.equal(req.headers.get("authorization"), `Bearer ${V2_TENANT.apiKey}`);
    const form = await req.formData();
    const file = form.get("file") as File;
    const fields: Record<string, string> = {};
    for (const [k, v] of form.entries()) {
      if (typeof v === "string") fields[k] = v;
    }
    calls.push({
      method: req.method,
      url: req.url,
      auth: req.headers.get("authorization"),
      fields,
      fileName: file.name,
      fileBytes: (await file.arrayBuffer()).byteLength,
    });
    return Response.json({
      id: "tr_1",
      text: "Hello from CamelRun v2",
      language: "en",
      durationSeconds: 7.5,
      model: "openai/gpt-transcribe",
      costUsd: 0.0045,
    });
  };

  const ai = new CamelRunAi({
    db,
    url: "https://legacy.invalid",
    apiKey: "legacy-key",
    dailyUsd: 1,
    v2Tenant: V2_TENANT,
    fetch: fetcher,
  });

  // Inline bytes transcription
  const t1 = await ai.transcribe("bot-tr", { data: audioBytes, name: "clip.ogg", contentType: "audio/ogg" }, { language: "en", prompt: "guild terms" });
  assert.deepEqual(t1, { text: "Hello from CamelRun v2", language: "en", seconds: 7.5 });
  assert.equal(calls[0]!.url, `${BUILDER_V2_RUNTIME}/transcriptions`);
  assert.equal(calls[0]!.fileName, "clip.ogg");
  assert.equal(calls[0]!.fileBytes, audioBytes.byteLength);
  assert.deepEqual(calls[0]!.fields, { language: "en", prompt: "guild terms" });

  // URL transcription fetches bytes first then posts multipart to /v2/transcriptions
  const t2 = await ai.transcribe("bot-tr", { url: "https://fixture.invalid/voice-note.ogg" });
  assert.deepEqual(t2, { text: "Hello from CamelRun v2", language: "en", seconds: 7.5 });
  assert.equal(calls[1]!.method, "GET");
  assert.equal(calls[1]!.url, "https://fixture.invalid/voice-note.ogg");
  assert.equal(calls[2]!.url, `${BUILDER_V2_RUNTIME}/transcriptions`);
  assert.equal(calls[2]!.fileName, "voice-note.ogg");
  assert.equal(calls[2]!.fileBytes, audioBytes.byteLength);

  // Spend recorded on bot_ai_spend (2 * 0.0045)
  const spent = Number((await db.query("select usd from bot_ai_spend where bot = 'bot-tr'")).rows[0].usd);
  assert.ok(Math.abs(spent - 0.009) < 1e-9);

  // Web dictation routes onto /v2/transcriptions with Discord hint and does not bill any bot
  const dictated = await ai.dictate(audioBytes, AbortSignal.timeout(5_000));
  assert.deepEqual(dictated, { text: "Hello from CamelRun v2", seconds: 7.5 });
  assert.equal(calls[3]!.url, `${BUILDER_V2_RUNTIME}/transcriptions`);
  assert.equal(calls[3]!.fileName, "dictation.wav");
  assert.match(calls[3]!.fields?.prompt ?? "", /Discord/);
  assert.ok(calls.every(c => !c.url.includes("/v1/")));
});

test("ctx.images.generate routes BOTH generation and image editing onto CamelRun v2 POST /v2/images + GET /v2/images/:id", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const pngOut = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 9]);
  const refInline = new Uint8Array([1, 2, 3, 4]);
  const refRemote = new Uint8Array([5, 6, 7, 8]);
  const postBodies: Array<Record<string, unknown>> = [];
  const calls: string[] = [];

  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    calls.push(`${req.method} ${req.url}`);
    if (req.method === "GET" && req.url === "https://fixture.invalid/ref.png") {
      return new Response(refRemote, { status: 200, headers: { "content-type": "image/png" } });
    }
    assert.equal(req.headers.get("authorization"), `Bearer ${V2_TENANT.apiKey}`);
    if (req.method === "POST" && req.url === `${BUILDER_V2_RUNTIME}/images`) {
      postBodies.push(await req.json() as Record<string, unknown>);
      return Response.json({ id: "img_edit_42", url: "/v2/images/img_edit_42", contentType: "image/png", sizeBytes: pngOut.byteLength, costUsd: 0.021 });
    }
    if (req.method === "GET" && req.url === `${BUILDER_V2_RUNTIME}/images/img_edit_42`) {
      return new Response(pngOut, { status: 200, headers: { "content-type": "image/png" } });
    }
    throw new Error(`Unexpected request: ${req.method} ${req.url}`);
  };

  const ai = new CamelRunAi({
    db,
    url: "https://legacy.invalid",
    apiKey: "legacy-key",
    dailyUsd: 1,
    v2Tenant: V2_TENANT,
    fetch: fetcher,
  });

  const edited = await ai.image("bot-img", {
    prompt: "Add a wizard hat",
    size: "1024x1024",
    quality: "high",
    images: [
      { data: refInline, contentType: "image/png" },
      { url: "https://fixture.invalid/ref.png" },
    ],
  });
  assert.deepEqual(edited.data, pngOut);
  assert.equal(edited.contentType, "image/png");
  assert.equal(postBodies.length, 1);
  assert.deepEqual(postBodies[0], {
    prompt: "Add a wizard hat",
    size: "1024x1024",
    quality: "high",
    images: [
      { data: Buffer.from(refInline).toString("base64"), mediaType: "image/png" },
      { data: Buffer.from(refRemote).toString("base64"), mediaType: "image/png" },
    ],
  });
  assert.ok(calls.every(c => !c.includes("/v1/")));
  const spent = Number((await db.query("select usd from bot_ai_spend where bot = 'bot-img'")).rows[0].usd);
  assert.ok(Math.abs(spent - 0.021) < 1e-9);
});

test("bots.changes handles legacy v1 snap_* snapshots cleanly without hitting retired v1 volumes (410)", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  await db.query("insert into users (id, name) values ('400000000000000001', 'Owner')");
  await db.query("insert into discord_bots (bot, name) values ('b_legacy_snap', 'legacybot')");
  await db.query("insert into app_bots (bot, owner, repo_id, saved_snapshot) values ('b_legacy_snap', '400000000000000001', 'repo_v2_1', 'snap_old_1')");
  await db.query(
    "insert into bot_versions (bot, version, script, manifest, snapshot, commit_sha, label) values ('b_legacy_snap', 1, '/* old */', $1, 'snap_old_1', null, 'v1-legacy')",
    [JSON.stringify({ commands: [{ name: "oldcmd", description: "Old" }] })],
  );
  await db.query("insert into bot_releases (bot, version) values ('b_legacy_snap', 1)");

  const v1Runtime = {
    volume() {
      return {
        async readAll() {
          throw Object.assign(new Error("This operation is unavailable on the legacy API. Use CamelRun v2."), { status: 410 });
        },
      };
    },
  };

  let v2Reads = 0;
  const v2Fetch: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    assert.equal(url.pathname, "/v2/repos/repo_v2_1/read-all");
    assert.equal(url.searchParams.get("at"), null);
    v2Reads++;
    const code = `export const manifest = { commands: [{ name: "newcmd", description: "New" }] }; export default { async command() {} };`;
    return Response.json({
      commit: "sha_head_1",
      files: [{ path: ENTRY, size: Buffer.byteLength(code), mode: 0o644, hash: "h1", binary: false, content: code, base64: null }],
    });
  };

  const drafts = new Drafts(db, bot => `bot-${bot}`, { apiKey: V2_TENANT.apiKey, fetch: v2Fetch });
  // drafts.version() returns null without calling v1 runtime
  assert.equal(await drafts.version("b_legacy_snap", 1), null);
  assert.equal(await drafts.savedMatchesVersion("b_legacy_snap", 1), false);

  const bots = new Bots({
    db,
    admin: {} as never,
    versions: new Versions(db),
    dispatcher: {} as never,
    release: async () => {},
    rest: {} as never,
    drafts,
  });
  bots.bundle = async () => ({
    ok: true,
    script: "",
    manifest: { commands: [{ name: "newcmd", description: "New" }] },
    handlers: ["command"],
    pages: [],
    warnings: [],
  });
  const diff = await bots.changes("b_legacy_snap");
  assert.equal(v2Reads, 1);
  assert.equal(diff.live, 1);
  assert.equal(diff.liveLabel, "v1-legacy");
  assert.equal(diff.nextVersion, 2);
  assert.deepEqual(diff.files, [{ path: ENTRY, change: "added" }]);
  assert.deepEqual(diff.commands, { added: ["newcmd"], removed: ["oldcmd"] });
});

test("first-user-notices camelRunIdeas routes onto CamelRun v2 POST /v2/runs", async () => {
  const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  let reply: { status: number; body: Record<string, unknown> } = {
    status: 200,
    body: { id: "run_idea_1", status: "completed", text: "Advantage rolls.", output: null, usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.0004 }, error: null },
  };
  const ideas = camelRunIdeas({
    url: "https://legacy.invalid",
    apiKey: "legacy-key",
    v2: V2_TENANT,
    model: "azure/gpt-6.1-terra",
    fetch: async (input, init) => {
      const req = new Request(input, init);
      calls.push({ url: req.url, auth: req.headers.get("authorization"), body: await req.json() as Record<string, unknown> });
      return Response.json(reply.body, { status: reply.status });
    },
  });

  const bot = { name: "pip", description: "Rolls dice", commands: [{ name: "roll", description: "Roll dice" }] };
  assert.equal(await ideas(bot), "advantage rolls");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${BUILDER_V2_RUNTIME}/runs`);
  assert.equal(calls[0]!.auth, `Bearer ${V2_TENANT.apiKey}`);
  assert.equal(calls[0]!.body.model, "azure/gpt-6.1-terra");
  assert.equal(calls[0]!.body.instructions, IDEA_INSTRUCTIONS);
  assert.match(String(calls[0]!.body.input), /The bot: pip/);

  // Error from v2 returns null gracefully
  const origErr = console.error;
  console.error = () => {};
  try {
    reply = { status: 200, body: { id: "run_idea_2", status: "failed", text: "", output: null, usage: { costUsd: 0 }, error: { code: "model_error", message: "boom" } } };
    assert.equal(await ideas(bot), null);
  } finally {
    console.error = origErr;
  }
});

test("BotProfiler reads wrapped { models } from GET /v2/models?available=true and runs via POST /v2/runs", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  await db.query("insert into users (id, name) values ('500000000000000001', 'Ana')");
  await db.query("insert into app_bots (bot, owner) values ('b_prof_v2', '500000000000000001')");
  await db.query("insert into discord_bots (bot, name, description) values ('b_prof_v2', 'ticketbot', 'Support tickets')");
  await db.query(
    "insert into bot_versions (bot, version, script, manifest) values ('b_prof_v2', 1, $1, $2)",
    ["await ctx.sql.exec('create table t (id int)');", JSON.stringify({ commands: [{ name: "ticket", description: "Open ticket" }] })],
  );
  await db.query("insert into bot_releases (bot, version, released_at) values ('b_prof_v2', 1, now() - interval '60 minutes')");

  const calls: Array<{ method: string; url: string; auth: string | null; body?: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const body = req.method === "POST" ? await req.json() as Record<string, unknown> : undefined;
    calls.push({ method: req.method, url: req.url, auth: req.headers.get("authorization"), ...(body ? { body } : {}) });
    assert.equal(req.headers.get("authorization"), `Bearer ${V2_TENANT.apiKey}`);
    if (req.method === "GET" && req.url === `${BUILDER_V2_RUNTIME}/models?available=true`) {
      return Response.json({
        models: [
          { id: "azure/gpt-6-luna", provider: "azure", modelId: "gpt-6-luna", reasoning: true, maxTokens: 16_384, cost: { input: 0.25, output: 2 }, available: true },
        ],
      });
    }
    if (req.method === "POST" && req.url === `${BUILDER_V2_RUNTIME}/runs`) {
      assert.match(req.headers.get("idempotency-key") ?? "", /^profile-b_prof_v2-[0-9a-f]{48}$/);
      return Response.json({
        id: "run_prof_1",
        status: "completed",
        text: "",
        output: {
          category: "support",
          tags: [],
          summary: "Opens support tickets and tracks them in a database",
          risk: "none",
          risk_reasons: [],
        },
        usage: { inputTokens: 200, outputTokens: 50, costUsd: 0.0025 },
        error: null,
      });
    }
    throw new Error(`Unexpected call: ${req.method} ${req.url}`);
  };

  const ownership = { holds: () => true, acquire: async () => ({ claim: { bot: "ops:profiler", session: "s", epoch: 1 } }) } as never;
  const profiler = new BotProfiler({
    db,
    ownership,
    url: "https://legacy.invalid",
    apiKey: "legacy-key",
    v2: V2_TENANT,
    fetch: fetcher,
  });

  const round = await profiler.run();
  assert.equal(round?.model, "azure/gpt-6-luna");
  assert.equal(round?.profiled, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.url, `${BUILDER_V2_RUNTIME}/models?available=true`);
  assert.equal(calls[1]!.url, `${BUILDER_V2_RUNTIME}/runs`);
  assert.equal(calls[1]!.body?.model, "azure/gpt-6-luna");
  assert.equal(calls[1]!.body?.instructions, INSTRUCTIONS);
  assert.ok((calls[1]!.body?.outputSchema as Record<string, unknown>)?.properties);

  const { rows: [insight] } = await db.query("select status, category, summary, model, cost_usd from bot_insights where bot = 'b_prof_v2'");
  assert.equal(insight.status, "done");
  assert.equal(insight.category, "support");
  assert.equal(insight.model, "azure/gpt-6-luna");
  assert.ok(Math.abs(Number(insight.cost_usd) - 0.0025) < 1e-9);
});

test("describePicture falls back from retired vision models, remembers success and respects an override", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const owner = "600000000000000002";
  await db.query("insert into users (id, name) values ($1, 'BuilderUser')", [owner]);
  const calls: string[] = [];
  const debits: number[] = [];
  let secondUnavailable = false;
  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.url === `${BUILDER_V2_RUNTIME}/models?available=true`) {
      calls.push("catalog");
      return Response.json({ models: [
        { id: "working", input: ["image"], cost: { input: 3 } },
        { id: "azure/gpt-5-nano", input: ["image"], cost: { input: 0 } },
        { id: "openrouter/google/gemini-2.5-flash:free", input: ["image"], cost: { input: 0 } },
        { id: "openai/gpt-4o-mini", input: ["image"], cost: { input: 0 } },
        { id: "text", input: ["text"], cost: { input: 0 } },
        { id: "second", input: ["image"], cost: { input: 2 } },
        { id: "retired", input: ["image"], cost: { input: 1 } },
      ] });
    }
    assert.equal(req.url, `${BUILDER_V2_RUNTIME}/runs/text`);
    const { model } = await req.json() as { model: string };
    calls.push(model);
    if (model === "retired") return Response.json({ error: { message: "OpenAI API error (404): The model has been deprecated" } }, { status: 502 });
    if (model === "second" && secondUnavailable) return Response.json({ error: { code: "model_not_found" }, usage: { costUsd: 0.001 } });
    return Response.json({ text: "A camel.", usage: { costUsd: 0.003 } });
  };
  const makeBuilder = (visionModel?: string) => new Builder({
    db, bots: {} as never, auth: {} as never, drafts: {} as never,
    publicUrl: "https://bots.example",
    camelRun: { url: "https://legacy.invalid", apiKey: "legacy-key", fetch: fetcher },
    v2Tenant: V2_TENANT,
    visionModel,
    credits: {
      refusal: async () => null,
      debit: async (_owner: string, _bucket: string, cost: number) => { debits.push(cost); },
    } as unknown as EndUserCredits,
  });
  const picture = { name: "camel.png", contentType: "image/png", data: new Uint8Array([137, 80, 78, 71]) };
  const builder = makeBuilder();
  assert.equal(await builder.describePicture(owner, picture), "A camel.");
  assert.equal(await builder.describePicture(owner, picture), "A camel.");
  assert.deepEqual(calls, ["catalog", "retired", "second", "second"]);
  calls.length = 0;
  secondUnavailable = true;
  assert.equal(await makeBuilder().describePicture(owner, picture), "A camel.");
  assert.deepEqual(calls, ["catalog", "retired", "second", "working"]);
  calls.length = 0;
  assert.equal(await makeBuilder("custom").describePicture(owner, picture), "A camel.");
  assert.equal(await makeBuilder("retired").describePicture(owner, picture), null);
  assert.deepEqual(calls, ["custom", "retired"]);
  assert.deepEqual(debits, [0.003, 0.003, 0.001, 0.003, 0.003]);
  const spend = await db.query("select usd from builder_preview_spend where owner = $1", [owner]);
  assert.equal(Number(spend.rows[0].usd), 0.013);
  calls.length = 0;
  assert.equal(await makeBuilder("azure/gpt-5-nano").describePicture(owner, picture), "A camel.");
  assert.deepEqual(calls, ["azure/gpt-6-luna"]);
});

test("Builder describePicture, v2 catalog unwrapping, v2ForAgent (v2_agent match), and wordsOf use CamelRun v2 without hitting v1", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const owner = "600000000000000001";
  await db.query("insert into users (id, name) values ($1, 'BuilderUser')", [owner]);
  await db.query(
    "insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, 'agt_legacy_1', 'v2', 'v2', 'agt_v2_99')",
    [owner],
  );

  const calls: Array<{ method: string; url: string; auth: string | null; body?: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const body = req.method === "POST" ? await req.json() as Record<string, unknown> : undefined;
    calls.push({ method: req.method, url: req.url, auth: req.headers.get("authorization"), ...(body ? { body } : {}) });
    assert.equal(req.headers.get("authorization"), `Bearer ${V2_TENANT.apiKey}`);
    if (req.method === "GET" && req.url === `${BUILDER_V2_RUNTIME}/models?provider=azure`) {
      return Response.json({ models: [{ id: "azure/gpt-6.1-terra", input: ["text", "image"] }] });
    }
    if (req.method === "GET" && req.url === `${BUILDER_V2_RUNTIME}/models?available=true`) {
      return Response.json({
        models: [
          { id: "azure/gpt-6.1-terra", input: ["text", "image"], cost: { input: 1, output: 4 }, available: true },
        ],
      });
    }
    if (req.method === "POST" && req.url === `${BUILDER_V2_RUNTIME}/runs/text`) {
      return Response.json({ text: "A bright blue camel mascot icon.", usage: { costUsd: 0.003 }, error: null });
    }
    if (req.method === "GET" && req.url.startsWith(`${BUILDER_V2_RUNTIME}/agents/agt_v2_99/history`)) {
      return Response.json({
        messages: [{ seq: 1, runId: "run_brief_1", role: "user", createdAt: Date.now(), content: { text: "Please add a leaderboard command" } }],
      });
    }
    throw new Error(`Unexpected call: ${req.method} ${req.url}`);
  };

  const credits = new EndUserCredits({
    db,
    camelRun: { url: "https://legacy.invalid", apiKey: "legacy-key", fetch: fetcher, v2: V2_TENANT },
    builderDailyUsd: 5,
    botDailyUsd: 1,
    decideDailyUsd: 0.25,
    triageDailyUsd: 1,
    paid: false,
    team: [],
  });

  const builder = new Builder({
    db,
    bots: {} as never,
    auth: {} as never,
    publicUrl: "https://bots.example",
    camelRun: { url: "https://legacy.invalid", apiKey: "legacy-key", fetch: fetcher },
    v2Tenant: V2_TENANT,
    v2Model: "azure/gpt-6.1-terra",
    credits,
    drafts: {} as never,
  });

  // seesImages unwraps { models: [...] }
  assert.equal(await builder.seesImages(), true);

  // describePicture routes onto POST /v2/runs/text with base64 image and records spend
  const pngBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const described = await builder.describePicture(owner, { name: "mascot.png", contentType: "image/png", data: pngBytes });
  assert.equal(described, "A bright blue camel mascot icon.");
  const textCall = calls.find(c => c.url === `${BUILDER_V2_RUNTIME}/runs/text`);
  assert.ok(textCall);
  assert.equal(textCall.body?.model, "azure/gpt-6.1-terra");
  assert.deepEqual(textCall.body?.images, [{ mediaType: "image/png", data: Buffer.from(pngBytes).toString("base64") }]);
  const spend = Number((await db.query("select usd from builder_preview_spend where owner = $1", [owner])).rows[0].usd);
  assert.ok(Math.abs(spend - 0.003) < 1e-9);

  // v2ForAgent matches BOTH legacy agent id and v2_agent id
  const byLegacy = await builder.v2ForAgent("agt_legacy_1");
  const byV2 = await builder.v2ForAgent("agt_v2_99");
  assert.equal(byLegacy?.config.agentId, "agt_v2_99");
  assert.equal(byV2?.config.agentId, "agt_v2_99");

  // wordsOf reads from v2 history when matched by v2_agent, and returns null without calling v1 for unknown agents
  const wordsOf = (builder as unknown as { wordsOf(agent: string, request: string | null): Promise<string | null> }).wordsOf.bind(builder);
  assert.equal(await wordsOf("agt_v2_99", "run_brief_1"), "Please add a leaderboard command");
  assert.equal(await wordsOf("agt_unknown_legacy", "run_old_1"), null);
  assert.ok(calls.every(c => !c.url.includes("/v1/")));
});

test("Builder drawClaimed routes onto CamelRun v2 POST /v2/images + GET /v2/images/:id with quality", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const owner = "600000000000000002";
  await db.query("insert into users (id, name) values ($1, 'Drawer')", [owner]);
  await db.query(
    "insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, 'agt_draw_v2', 'v2', 'v2', 'agt_draw_v2')",
    [owner],
  );

  const imgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 42, 42]);
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const body = req.method === "POST" ? await req.json() as Record<string, unknown> : undefined;
    calls.push({ method: req.method, url: req.url, ...(body ? { body } : {}) });
    assert.equal(req.headers.get("authorization"), `Bearer ${V2_TENANT.apiKey}`);
    if (req.method === "POST" && req.url === `${BUILDER_V2_RUNTIME}/images`) {
      return Response.json({ id: "img_draw_1", url: "/v2/images/img_draw_1", contentType: "image/png", sizeBytes: imgBytes.byteLength, costUsd: 0.014 });
    }
    if (req.method === "GET" && req.url === `${BUILDER_V2_RUNTIME}/images/img_draw_1`) {
      return new Response(imgBytes, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (req.method === "GET" && req.url === `${BUILDER_V2_RUNTIME}/agents/agt_draw_v2`) {
      return Response.json({ id: "agt_draw_v2", repoId: "repo_ws_1", branch: "refs/heads/main", activeRunId: null, lastRun: null });
    }
    if (req.method === "POST" && req.url === `${BUILDER_V2_RUNTIME}/repos/repo_ws_1/write`) {
      return Response.json({ commit: "sha_draw_1", tree: "t1", changed: ["drawings/x.png"], totalBytes: imgBytes.byteLength });
    }
    throw new Error(`Unexpected call: ${req.method} ${req.url}`);
  };

  const credits = new EndUserCredits({
    db,
    camelRun: { url: "https://legacy.invalid", apiKey: "legacy-key", fetch: fetcher, v2: V2_TENANT },
    builderDailyUsd: 5,
    botDailyUsd: 1,
    decideDailyUsd: 0.25,
    triageDailyUsd: 1,
    paid: false,
    team: [],
  });

  const builder = new Builder({
    db,
    bots: {} as never,
    auth: {} as never,
    publicUrl: "https://bots.example",
    camelRun: { url: "https://legacy.invalid", apiKey: "legacy-key", fetch: fetcher },
    v2Tenant: V2_TENANT,
    credits,
    drafts: {} as never,
  });

  const key = "agt_draw_v2:k1";
  const claim = "claim-1";
  await db.query("insert into builder_calls (key, owner, tool, claim) values ($1, $2, 'draw_picture', $3)", [key, owner, claim]);
  const drawClaimed = (builder as unknown as {
    drawClaimed(
      caller: { owner: string; agent: string },
      args: { prompt: string; kind: "picture" | "banner"; quality: "low" | "medium" },
      key: string,
      claim: string,
      drawing: number,
      estimate: number,
    ): Promise<{ path: string; costUsd: number }>;
  }).drawClaimed.bind(builder);

  const res = await drawClaimed({ owner, agent: "agt_draw_v2" }, { prompt: "A pixel camel", kind: "picture", quality: "low" }, key, claim, 1, 0.0132);
  assert.match(res.path, /^\/workspace\/drawings\/.+\.png$/);
  assert.equal(res.costUsd, 0.014);
  const postCall = calls.find(c => c.method === "POST" && c.url === `${BUILDER_V2_RUNTIME}/images`);
  assert.deepEqual(postCall?.body, { prompt: "A pixel camel", size: "1024x1024", quality: "low" });
  assert.ok(calls.some(c => c.method === "GET" && c.url === `${BUILDER_V2_RUNTIME}/images/img_draw_1`));
  assert.ok(calls.every(c => !c.url.includes("/v1/")));
});
