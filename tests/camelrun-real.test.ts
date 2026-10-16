// camel-bots against camelRun's real server, not a fake: camelRun's own src/server.ts from a checkout of qaml-ai/run
// (CAMELRUN_CHECKOUT, with its node_modules), on its own Postgres schema, with an OpenAI-compatible fake model behind
// it. A node with END_USER_CREDITS=on releases the support-agent example and runs agent turns and ctx.ai through it,
// as production does. The fakes (tests/camelrun.ts, tests/fake-agent-runtime.ts) follow camelRun's rules where we know
// them; this catches the ones we don't: on 2026-10-15 camelRun accepted every bot agent prompt (202) and then failed
// the run at its start (qaml-ai/run#167), which no fake modelled.
//
// Skipped without CAMELRUN_CHECKOUT (CI's camelrun job sets it, .github/workflows/ci.yml):
//   CAMELRUN_CHECKOUT=~/agent-runtime TEST_DATABASE_URL=postgres://… AGENT_V8_EXEC=… node --test tests/camelrun-real.test.ts
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { CamelRunAi } from "../src/app/ai.ts";
import { Agents } from "@camelai/run";
import { CamelRun } from "../src/app/camelrun.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { BotAgents } from "../src/app/agents.ts";
import { OwnerAllowlist } from "../src/app/staged.ts";
import { turnEnd } from "../src/app/turns.ts";
import type { Versions } from "../src/app/versions.ts";
import { runSmoke } from "../src/ops/smoke.ts";
import type { BotEvent, BotManifest, MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const checkout = process.env.CAMELRUN_CHECKOUT?.replace(/^~/, process.env.HOME ?? "~");
const skip = !checkout ? "CAMELRUN_CHECKOUT is not set (a qaml-ai/run checkout with node_modules)"
  : !existsSync(join(checkout, "src/server.ts")) ? `${checkout} is not a qaml-ai/run checkout`
  : !existsSync(v8ExecBinary()) ? "v8-exec is not built (npm run build:v8-exec)" : false;
// CI's camelrun job sets REQUIRE_CAMELRUN: there, a skip is a failure.
if (skip && process.env.REQUIRE_CAMELRUN) throw new Error(`camelrun-real can't run: ${skip}`);

const TOKEN = "camel-bots-contract-operator-token-0123456789";
const TENANT = "camel-bots-contract";
const DATABASE = process.env.TEST_DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55432/postgres";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const freePort = () => new Promise<number>(resolve => {
  const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address() as AddressInfo; server.close(() => resolve(port)); });
});

/**
 * An OpenAI-compatible model (chat completions, streamed): asked with a lookup_order tool and no tool result yet, it
 * calls it for A-1001; otherwise it answers "Your order A-1001 has shipped." Each answer reports a cost, so camelRun's
 * end-user credits hold and charge for it.
 */
async function fakeModel() {
  const bodies: any[] = [];
  const server = createHttpServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    bodies.push(body);
    const lookup = (body.tools ?? []).map((entry: any) => entry.function?.name as string).find((name: string) => name?.endsWith("lookup_order"));
    const answered = (body.messages ?? []).some((message: any) => message.role === "tool");
    const delta = lookup && !answered
      ? { role: "assistant", tool_calls: [{ index: 0, id: "call_lookup", type: "function", function: { name: lookup, arguments: JSON.stringify({ order: "A-1001" }) } }] }
      : { role: "assistant", content: "Your order A-1001 has shipped." };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [content, finish] of [[delta, null], [{}, "tool_calls" in delta ? "tool_calls" : "stop"]] as const) {
      res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta: content, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.001 } } : {}) })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, bodies, close: () => new Promise(resolve => server.close(resolve)) };
}

/** camelRun's own server from the checkout, on a fresh schema of TEST_DATABASE_URL: its URL, and its logs. */
async function camelRunServer(modelUrl: string, nodeOrigin: string) {
  const schema = `camelrun_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: DATABASE });
  await admin.connect();
  await admin.query(`create schema ${schema}`);
  await admin.end();
  const url = new URL(DATABASE);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const root = tempDir();
  writeFileSync(join(root, "tenants.json"), JSON.stringify({ tenants: { [TENANT]: { tokenSha256: sha(TOKEN), apiKeys: { openrouter: "fixture-model-key" } } } }));
  const child: ChildProcess = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", join(checkout!, "src/server.ts")], {
    cwd: checkout!,
    env: {
      PATH: process.env.PATH, HOME: root, AGENT_DATA_DIR: root, AGENT_DATABASE_URL: url.toString(), PORT: "0", HOST: "127.0.0.1",
      AGENT_TENANTS_FILE: join(root, "tenants.json"), AGENT_SESSION_SECRET: "camel-bots-contract-session-secret-32-chars",
      AGENT_SECRETS_KEY: randomBytes(32).toString("hex"), AGENT_PROVIDER: "openrouter", AGENT_MODEL: "openai/gpt-4.1", AGENT_BASE_URL: modelUrl,
      AGENT_V8_EXEC: v8ExecBinary(), AGENT_SCHEDULER_INTERVAL_MS: "200",
      // The node is on this machine, over http: its origin allowed as a local dev setup allows it.
      AGENT_OUTBOUND_ALLOW_ORIGINS: nodeOrigin, AGENT_OUTBOUND_ALLOW_HTTP: "true", AGENT_OUTBOUND_ALLOW_CIDRS: "127.0.0.0/8",
    } as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs: string[] = [];
  const port = await new Promise<number>((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => reject(new Error(`camelRun did not start: ${logs.slice(-20).join("\n")}`)), 60_000);
    child.stdout!.on("data", chunk => {
      buffered += chunk;
      const lines = buffered.split("\n");
      buffered = lines.pop()!;
      for (const line of lines) {
        logs.push(line);
        try { const port = JSON.parse(line)?.address?.port; if (port) { clearTimeout(timer); resolve(port); } } catch {}
      }
    });
    child.stderr!.on("data", chunk => logs.push(String(chunk)));
    child.on("exit", code => { clearTimeout(timer); reject(new Error(`camelRun exited (${code}): ${logs.slice(-20).join("\n")}`)); });
  });
  const close = async () => {
    if (child.exitCode === null) { const exited = new Promise(resolve => child.once("exit", resolve)); child.kill("SIGTERM"); await exited; }
    const cleanup = new pg.Client({ connectionString: DATABASE });
    await cleanup.connect();
    await cleanup.query(`drop schema ${schema} cascade`).catch(() => {});
    await cleanup.end();
  };
  return { url: `http://127.0.0.1:${port}`, logs, close };
}

test("a node with END_USER_CREDITS=on runs a bot's agent turn, its tool and ctx.ai through camelRun's real server, each spending from the owner's bot bucket", { skip, timeout: 240_000 }, async () => {
  const model = await fakeModel();
  // camelRun calls the bots' tools at the node's public URL: this machine, on a port picked now.
  const port = await freePort();
  const camelRun = await camelRunServer(model.url, `http://127.0.0.1:${port}`);
  const rest = await new FakeRest().start();
  rest.handler = req => (req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined);
  const v8 = new V8Exec({ prespawn: 1 });
  const { pool } = await testDatabase();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), camelRun.close(), model.close()]);
  });
  try {
    node = await createNode({
      node: "contract", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port, internalSecret: "s", pool: v8,
      discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
      camelRun: { url: camelRun.url, apiKey: TOKEN, dailyUsd: 1, endUserCredits: "on" },
      web: { publicUrl: `http://127.0.0.1:${port}`, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
      turnsTickMs: 100,
      // Run by hand below, once the bot is released.
      smoke: { bot: "support", release: "contract-camel-bots-r1", delayMs: 3_600_000 },
    });
    const endUsers = new Agents({ url: camelRun.url, apiKey: TOKEN }).endUsers;
    await node.creditsConfigured;
    const settings = await endUsers.settings();
    assert.deepEqual([settings.enabled, settings.allowances["bot:*"], settings.allowances["*"]], [true, 1_000_000, 0]);

    // The support agent, released, owned by ana.
    const BOT = "support", GUILD = "100000000000000001", CHANNEL = "200000000000000001";
    const files = { "bot.ts": readFileSync(new URL("../examples/support-agent/bot.ts", import.meta.url), "utf8") };
    const { script, manifest } = await bundleBot(files, "bot.ts", { pool: v8 });
    await node.directory.upsertBot({ id: BOT, name: "support", description: "Acme support" });
    await node.directory.bind(BOT, GUILD, [CHANNEL]);
    await node.db.query("insert into users (id, name) values ('ana', 'Ana')");
    await node.db.query("insert into app_bots (bot, owner) values ($1, 'ana') on conflict (bot) do update set owner = excluded.owner", [BOT]);
    await node.release(BOT, (await node.versions.create(BOT, script, manifest)).version);

    // A message to it: its agent's turn, its lookup_order tool through the node's MCP endpoint, its answer delivered.
    const event: MessageEvent = {
      kind: "message", bot: BOT, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "Ana" }, at: Date.now(),
      message: { id: snowflake(), content: "where is my order A-1001?", mentionsBot: true },
    };
    const dispatched = await node.dispatcher.dispatch(event);
    assert.ok(dispatched.ran && dispatched.outcome.ok, JSON.stringify(dispatched));
    let row: any;
    for (let i = 0; i < 600; i++) {
      row = (await node.db.query("select state, outcome, cost_usd from bot_agent_turns where bot = $1", [BOT])).rows[0];
      if (row?.state === "delivered" || row?.state === "ended") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual([row?.outcome?.phase, row?.outcome?.error ?? null], ["done", null], `the turn: ${JSON.stringify(row)}\ncamelRun's log: ${camelRun.logs.slice(-30).join("\n")}`);
    assert.match(row.outcome.text, /A-1001 has shipped/);
    assert.ok(model.bodies.some(body => (body.messages ?? []).some((message: any) => message.role === "tool" && /Corne keyboard kit/.test(JSON.stringify(message.content)))), "the tool's answer reached the model");

    // ctx.ai, as the dispatcher calls it for the bot.
    const credits = new EndUserCredits({ db: node.db, camelRun: { url: camelRun.url, apiKey: TOKEN }, builderDailyUsd: 50, botDailyUsd: 1, triageDailyUsd: 10 });
    const ai = new CamelRunAi({ db: node.db, url: camelRun.url, apiKey: TOKEN, dailyUsd: 1, credits });
    assert.match((await ai.run(BOT, { prompt: "say hi" })).text, /shipped/);

    // A run camelRun starts itself (an answered card, a sub-agent's result, a queued run) names no bucket: its agent's,
    // set as camel-bots made it, is what it spends from, never `default`.
    const { rows: [made] } = await node.db.query("select agent_id from bot_agents where bot = $1 limit 1", [BOT]);
    const client = new CamelRun({ url: camelRun.url, apiKey: TOKEN });
    await client.prompt(made.agent_id, { text: "and order A-1002?", requestId: "camelrun-started" });
    let started;
    for (let i = 0; i < 24; i++) {
      started = await client.request(made.agent_id, "camelrun-started", 5, AbortSignal.timeout(20_000));
      if (started.state !== "running") break;
    }
    assert.equal(started?.outcome?.error ?? null, null, JSON.stringify(started));

    // All were charged to ana's bucket for the bot, nothing to the "default" bucket.
    const ledger = await endUsers.ledger("ana", { limit: 50 });
    const buckets = new Set(ledger.entries.filter(entry => entry.kind === "usage").map(entry => entry.bucket));
    assert.deepEqual([...buckets], [`bot:${BOT}`], JSON.stringify(ledger.entries));
    const usage = ledger.entries.filter(entry => entry.kind === "usage").map(entry => entry.metadata?.kind);
    assert.ok(usage.length >= 4, `the turn's two responses, the started run's and ctx.ai's: ${JSON.stringify(usage)}`);

    // The post-deploy smoke, as a deploy waits for it: a real agent turn of the bot and its ctx.ai, at /healthz/smoke.
    const smoked = await runSmoke({ db: node.db, agents: node.agents, ai, bot: BOT, release: "contract-camel-bots-r1", node: "contract" });
    assert.equal(smoked?.state, "ok", JSON.stringify(smoked));
    assert.deepEqual((await (await fetch(`${node.url}/healthz/smoke?release=contract-camel-bots-r1`)).json()).state, "ok");
  } catch (error) {
    console.error(camelRun.logs.slice(-40).join("\n"));
    throw error;
  }
});

test("staged END_USER_CREDITS_OWNERS on camelRun's real server: a covered owner's turn and ctx.ai spend from their bot's bucket; everyone else's agents from `default`, unrefused, and their ctx.ai unmetered", { skip, timeout: 240_000 }, async () => {
  const model = await fakeModel();
  const camelRun = await camelRunServer(model.url, "http://127.0.0.1:9");
  const { pool } = await testDatabase();
  const db = pool();
  after(async () => { await Promise.all([camelRun.close(), model.close()]); });
  try {
    await db.query("insert into users (id, name) values ('teamy', 'Teamy'), ('someone', 'Someone')");
    await db.query("insert into app_bots (bot, owner) values ('team-bot', 'teamy'), ('user-bot', 'someone')");
    const credits = new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: TOKEN }, builderDailyUsd: 50, botDailyUsd: 1, triageDailyUsd: 10, owners: new OwnerAllowlist(["teamy"]) });
    await credits.configure();
    const client = new CamelRun({ url: camelRun.url, apiKey: TOKEN });
    const endUsers = new Agents({ url: camelRun.url, apiKey: TOKEN }).endUsers;
    const manifest = { agents: { helper: { instructions: "Answer in one short sentence." } } } as unknown as BotManifest;
    const agents = new BotAgents({
      db, camelRun: { url: camelRun.url, apiKey: TOKEN }, versions: { released: async () => ({ manifest }) } as unknown as Versions, node: "staged", dailyUsd: 1, credits,
    } as ConstructorParameters<typeof BotAgents>[0]);
    const turnOf = async (bot: string) => {
      const event = { kind: "schedule", bot, at: Date.now(), guild: null, channel: null, user: null } as unknown as BotEvent;
      const { turn } = await agents.send({ bot, event, name: null, key: "staged", text: "hello", options: {} });
      const { rows: [row] } = await db.query("select agent_id, budget_usd from bot_agent_turns where id = $1", [turn]);
      for (let i = 0; i < 24; i++) {
        const record = await client.request(row.agent_id, turn, 5, AbortSignal.timeout(20_000));
        if (record.state !== "running") return { record, end: turnEnd(record, Number(row.budget_usd), 1) };
      }
      throw new Error(`turn ${turn} still running`);
    };
    for (const bot of ["team-bot", "user-bot"]) {
      const { record, end } = await turnOf(bot);
      assert.deepEqual([end.phase, record.outcome?.error ?? null], ["done", null], `${bot}: ${JSON.stringify(record)}`);
    }
    const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: TOKEN, dailyUsd: 1, credits });
    await ai.run("team-bot", { prompt: "hi" });
    await ai.run("user-bot", { prompt: "hi" });
    const bucketsOf = async (owner: string) => [...new Set((await endUsers.ledger(owner, { limit: 50 })).entries.filter(entry => entry.kind === "usage").map(entry => entry.bucket))].sort();
    assert.deepEqual(await bucketsOf("teamy"), ["bot:team-bot"], "the covered owner: their bot's bucket, as everyone's will be");
    assert.deepEqual(await bucketsOf("someone"), ["default"], "everyone else: their agent from `default`; ctx.ai not metered");
  } catch (error) {
    console.error(camelRun.logs.slice(-40).join("\n"));
    throw error;
  }
});
