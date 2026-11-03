// camel-bots against camelRun's real server, not a fake: camelRun's own src/server.ts from a checkout of qaml-ai/run
// (CAMELRUN_CHECKOUT, with its node_modules), on its own Postgres schema, with an OpenAI-compatible fake model behind
// it. A node (end-user credits on, as always) releases the support-agent example and runs agent turns and ctx.ai through it,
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
import { EndUserCredits, botCreditNow } from "../src/app/credits.ts";
import { planLots } from "../src/app/purchases.ts";
import { microOfCredits } from "../src/app/credit-skus.ts";
import { lotsOf } from "../src/app/camelrun.ts";
import { migrate } from "../src/db.ts";
import { CreditLedger } from "../src/app/credit-ledger.ts";
import { Agents } from "@camelai/run";
import { CamelRun } from "../src/app/camelrun.ts";
import { runSmoke } from "../src/ops/smoke.ts";
import type { MessageEvent } from "../src/types.ts";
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

test("a node runs a bot's agent turn, its tool and ctx.ai through camelRun's real server, each spending from the owner's bot bucket", { skip, timeout: 240_000 }, async () => {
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
      camelRun: { url: camelRun.url, apiKey: TOKEN, dailyUsd: 1 },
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
    const ai = new CamelRunAi({ db: node.db, url: camelRun.url, apiKey: TOKEN, dailyUsd: 1 });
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

    // The Credits page reads these entries as camelRun writes them (src/app/credit-ledger.ts): the bot's agent turns by
    // their agent (bot_agents' id), ctx.ai's stateless runs apart, each summed per hour, never one row per call.
    const page = await new CreditLedger({ db: node.db, credits: new EndUserCredits({ db: node.db, camelRun: { url: camelRun.url, apiKey: TOKEN }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 10 }) }).view("ana");
    const resources = new Set(page.spend!.rows.filter(row => row.pool === `bot:${BOT}`).map(row => row.resource));
    assert.deepEqual([resources.has("agent"), resources.has("ai")], [true, true], JSON.stringify({ rows: page.spend!.rows, metadata: ledger.entries.map(entry => entry.metadata) }));
    assert.ok(page.today!.pools.some(row => row.pool === `bot:${BOT}` && row.usedCredits > 0), JSON.stringify(page.today));

    // The post-deploy smoke, as a deploy waits for it: a real agent turn of the bot and its ctx.ai, at /healthz/smoke.
    const smoked = await runSmoke({ db: node.db, agents: node.agents, ai, bot: BOT, release: "contract-camel-bots-r1", node: "contract" });
    assert.equal(smoked?.state, "ok", JSON.stringify(smoked));
    assert.deepEqual((await (await fetch(`${node.url}/healthz/smoke?release=contract-camel-bots-r1`)).json()).state, "ok");

    // A preview's agent, on its first send (#414): the code's tools are the model's on its very first request.
    const before = model.bodies.length;
    await node.agents.sendPreview({
      bot: BOT, manifest, preview: { owner: "ana", generation: 0, code: "saved", actor: "person" }, event, name: null, key: "preview-first-send",
      text: "where is my order A-1001?", options: {},
    });
    for (let i = 0; i < 600 && model.bodies.length === before; i++) await new Promise(resolve => setTimeout(resolve, 50));
    const offered = (model.bodies[before]?.tools ?? []).map((entry: any) => entry.function?.name as string);
    assert.ok(offered.some((name: string) => name.endsWith("lookup_order")), `a preview's first request offers its tool: ${JSON.stringify(offered)}\ncamelRun's log: ${camelRun.logs.slice(-30).join("\n")}`);

    // Paid settings reach camelRun: no daily limit, and only camel-builder and bots may spend the balance.
    const credits = new EndUserCredits({ db: node.db, camelRun: { url: camelRun.url, apiKey: TOKEN }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 10 });
    await endUsers.configure(credits.paidSettings());
    await endUsers.grant("paid-settings", { amount: 25_000_000, key: "paid-settings-grant" });
    const paid = await endUsers.get("paid-settings", { buckets: ["builder", "bot:x", "other"] });
    assert.equal(paid.dailyLimit, null);
    assert.equal(paid.balance, 25_000_000);
    assert.equal(paid.available, paid.balance);
    const paidLimit = (bucket: string) => paid.today.buckets.find(entry => entry.bucket === bucket)?.paidLimit;
    assert.deepEqual(["builder", "bot:x", "other"].map(paidLimit), [1_000_000_000_000, 1_000_000_000_000, 0]);
  } catch (error) {
    console.error(camelRun.logs.slice(-40).join("\n"));
    throw error;
  }
});

test("credits against camelRun's real server: a refused bot is marked out by camelRun's own words; Plus months are lots spent first, refunded by name, and marked by the plan-lots migration with no balance moved", { skip, timeout: 240_000 }, async () => {
  const model = await fakeModel();
  const camelRun = await camelRunServer(model.url, "http://127.0.0.1:9");
  const { pool } = await testDatabase();
  const db = pool();
  after(async () => { await Promise.all([camelRun.close(), model.close()]); });
  await migrate(db);
  const config = { url: camelRun.url, apiKey: TOKEN };
  // Bots' free amount nothing, so the first ctx.ai call is refused for credit: in camelRun's words, which mark the bot.
  const credits = new EndUserCredits({ db, camelRun: config, builderDailyUsd: 1, botDailyUsd: 0, triageDailyUsd: 1, paid: true });
  await credits.configure();
  await db.query("update credit_resumed set at = at - interval '1 minute'");
  await db.query("insert into users (id, name) values ('ana', 'Ana'), ('bo', 'Bo')");
  await db.query("insert into app_bots (bot, owner) values ('broke-bot', 'ana')");
  const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: TOKEN, dailyUsd: 0 });
  await assert.rejects(ai.run("broke-bot", { prompt: "hi" }), /used today's AI budget/);
  assert.equal((await botCreditNow(db, "broke-bot")).out, true, "camelRun's refusal says the bot is out of credit");
  const asked = model.bodies.length;
  await assert.rejects(ai.run("broke-bot", { prompt: "again" }), /used today's AI budget/);
  assert.equal(model.bodies.length, asked, "refused here, not asked of camelRun");
  // Credits bought: the mark comes off, and camelRun takes the call (from the balance).
  await credits.grant("ana", { amount: microOfCredits(500), key: "contract-pack-1" });
  assert.equal((await botCreditNow(db, "broke-bot")).out, false);

  // A Plus month is a lot that expires at its period's end: listed first, spent first, by a spend as by AI.
  const end = Date.now() + 30 * 86_400_000;
  await credits.grant("ana", { amount: microOfCredits(1250), key: "discord-plan:sub-1:2026-11-01T00:00:00.000Z", expiresAt: end, description: "camelBot Plus: 1250 credits for the month" });
  const lots = () => credits.get("ana").then(user => lotsOf(user).map(lot => [lot.key, Math.round(lot.remaining / 10_000), lot.expiresAt]));
  assert.deepEqual(await lots(), [["discord-plan:sub-1:2026-11-01T00:00:00.000Z", 1250, end], [null, 500, null]]);
  const spent = await credits.spend("ana", { amount: microOfCredits(100), key: "made-with:b1:2026-11", description: "A month without the footer" });
  assert.ok("entry" in spent && (spent.entry.kind as string) === "spend");
  assert.deepEqual((await lots()).map(lot => lot[1]), [1150, 500]);
  // A refunded month takes its own lot first; a refunded pack, what never expires.
  await credits.refund("ana", { amount: microOfCredits(150), key: "discord-refund:plan", lot: "discord-plan:sub-1:2026-11-01T00:00:00.000Z" });
  await credits.refund("ana", { amount: microOfCredits(200), key: "discord-refund:pack" });
  assert.deepEqual((await lots()).map(lot => lot[1]), [1000, 300]);

  // A month granted before lots (a plain grant): the plan-lots dry run says its leftover becomes a lot and no balance
  // moves; applied, camelRun lists it, and the balance is what it was.
  await credits.grant("bo", { amount: microOfCredits(1250), key: "discord-plan:sub-2:2026-11-01T00:00:00.000Z" });
  await credits.grant("bo", { amount: microOfCredits(500), key: "contract-pack-2" });
  await db.query(`insert into credit_plan_months (subscription, period_start, owner, entitlement, test, period_end, credits, granted_at, paid_before)
    values ('sub-2', '2026-11-01T00:00:00Z', 'bo', 'ent-2', false, $1, 1250, now(), 0)`, [new Date(end)]);
  const dry = await planLots(db, credits);
  assert.deepEqual(dry.rows.map(row => [row.owner, row.action, row.balance, row.lot, row.neverAfter, row.balanceAfter]), [["bo", "mark", 1750, 1250, 500, 1750]]);
  assert.equal(dry.ok, true);
  assert.deepEqual(lotsOf(await credits.get("bo")).map(lot => lot.key), [null], "a dry run writes nothing");
  const applied = await planLots(db, credits, { apply: true });
  assert.deepEqual(applied.rows.map(row => [row.done, row.balanceRead]), [["marked", 1750]]);
  assert.deepEqual(lotsOf(await credits.get("bo")).map(lot => [lot.key, Math.round(lot.remaining / 10_000)]), [["discord-plan:sub-2:2026-11-01T00:00:00.000Z", 1250], [null, 500]]);
  assert.deepEqual((await planLots(db, credits)).rows, [], "marked once: nothing left to mark");
});

test("a spend against camelRun's real server: credits taken as a spend (not a refund), refused whole when short", { skip, timeout: 120_000 }, async () => {
  const model = await fakeModel();
  const camelRun = await camelRunServer(model.url, "http://127.0.0.1:9");
  const { pool } = await testDatabase();
  const db = pool();
  after(async () => { await Promise.all([camelRun.close(), model.close()]); });
  await migrate(db);
  const credits = new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: TOKEN }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1, paid: true });
  await credits.configure();
  await credits.grant("ana", { amount: 5_000_000, key: "contract-pack" });
  const spent = await credits.spend("ana", { amount: 1_000_000, key: "made-with:b1:2026-11", reference: "No Made with camelAI on b1 for 30 days" });
  assert.ok("entry" in spent && (spent.entry.kind as string) === "spend" && spent.entry.amount === -1_000_000, JSON.stringify(spent));
  assert.equal(((await credits.spend("ana", { amount: 1_000_000, key: "made-with:b1:2026-11", reference: "No Made with camelAI on b1 for 30 days" })) as { replayed: boolean }).replayed, true);
  assert.deepEqual(await credits.spend("ana", { amount: 9_000_000, key: "made-with:b2:2026-11", reference: "x" }), { refundable: 4_000_000 });
  assert.equal((await credits.get("ana")).balance, 4_000_000);
});
