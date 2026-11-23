// A live check of bots' agents (docs/agents.md) against a real camelRun tenant, with Discord faked: one node on a local
// Postgres schema, reachable by camelRun through a tunnel (for the bot's tools), releases examples/support-agent with
// a small model, sends it a message that needs the bot's lookup tool and a web search, and prints what streamed into
// the fake Discord message. Then it deletes what it made: the agent, the definitions, the schema.
//
//   CAMELRUN_API_KEY=… TEST_DATABASE_URL=postgres://… PUBLIC_URL=https://<tunnel> PORT=<the tunnel's local port> \
//     node --experimental-strip-types scripts/agents-live.ts
//
// Start the tunnel first (cloudflared tunnel --url http://localhost:<port>). It refuses camel-bots' production tenant.
import { FREE_TIER } from "../src/shared/free-tier.ts";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { createNode } from "../src/app/index.ts";
import { migrate } from "../src/db.ts";
import { bundleBot, LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeRest, ed25519, snowflake } from "../tests/discord/fakes.ts";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const env = process.env;
const required = (name: string) => env[name] || (() => { throw new Error(`Set ${name}`); })();
const camelRunUrl = env.CAMELRUN_URL ?? "https://run.camelai.com";
const apiKey = required("CAMELRUN_API_KEY");
const publicUrl = required("PUBLIC_URL");
const me = await (await fetch(new URL("/v1/me", camelRunUrl), { headers: { authorization: `Bearer ${apiKey}` } })).json() as { tenant: string };
if (me.tenant === "camel-bots") throw new Error("This is camel-bots' production tenant: use a development one");
console.log(`camelRun tenant ${me.tenant}, tools at ${publicUrl}`);

const admin = new pg.Client({ connectionString: required("TEST_DATABASE_URL") });
await admin.connect();
const schema = `agents_live_${randomBytes(4).toString("hex")}`;
await admin.query(`create schema ${schema}`);
const url = new URL(required("TEST_DATABASE_URL"));
url.searchParams.set("options", `-c search_path=${schema}`);
const db = new pg.Pool({ connectionString: url.toString(), max: 8 });
await migrate(db);

const rest = await new FakeRest().start();
rest.handler = request => (request.method === "GET" && /\/commands$/.test(request.path) ? { body: [] } : undefined);
const pool = new LocalWorkerdExec();
const node = await createNode({
  node: "live", database: db, dir: mkdtempSync(join(tmpdir(), "agents-live-")), objects: new MemoryObjectStore(), port: Number(env.PORT ?? 8787),
  internalSecret: "live", pool,
  discord: { token: "fake", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
  camelRun: { url: camelRunUrl, apiKey, dailyUsd: FREE_TIER.botDailyUsd },
  web: { publicUrl, clientSecret: "x", sessionSecret: "a-session-secret-of-at-least-32-characters" },
  turnsTickMs: 1_000,
});

const BOT = `blive${randomBytes(6).toString("hex")}`;
const CHANNEL = "200000000000000001";
let failed = false;
try {
  const source = readFileSync(new URL("../examples/support-agent/bot.ts", import.meta.url), "utf8")
    .replace(`builtins: ["web"],`, `builtins: ["web"], model: "${env.AGENT_MODEL ?? "anthropic/claude-haiku-4-5"}", limits: { maxSeconds: 120, maxUsd: 0.05 },`)
    .replace(`      limits: { maxSeconds: 300 },\n`, "");
  const { script, sourceMap, manifest, handlers } = await bundleBot({ "bot.ts": source }, "bot.ts", { pool });
  await node.directory.upsertBot({ id: BOT, name: BOT, description: "agents live check" });
  await node.directory.bind(BOT, "100000000000000001", [CHANNEL]);
  const version = await node.versions.create(BOT, script, manifest, { handlers, sourceMap });
  await node.release(BOT, version.version);

  const started = Date.now();
  const dispatched = await node.dispatcher.dispatch({
    kind: "message", bot: BOT, guild: "100000000000000001", channel: CHANNEL, user: { id: "300000000000000001", name: "Ana" }, at: Date.now(),
    message: { id: snowflake(), content: "Where is my order A-1001? Also search the web: what is a Corne keyboard? Answer in two short sentences.", mentionsBot: true },
  });
  if (!dispatched.ran || !dispatched.outcome.ok) throw new Error(`the message handler failed: ${JSON.stringify(dispatched)}`);
  console.log(`send returned after ${Date.now() - started} ms`);

  let turn: any;
  for (let i = 0; i < 180; i++) {
    turn = (await db.query("select * from bot_agent_turns where bot = $1", [BOT])).rows[0];
    if (turn?.state === "delivered") break;
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  if (turn?.state !== "delivered") throw new Error(`the turn did not end: ${JSON.stringify(turn)}`);
  const events = (await db.query("select kind, ok, name, error from bot_events where bot = $1 order by id", [BOT])).rows;
  const record = await (await fetch(new URL(`/v1/agents/${turn.agent_id}/requests/${turn.id}`, camelRunUrl), { headers: { authorization: `Bearer ${apiKey}` } })).json() as any;
  const posts = rest.requests.filter(request => request.method === "POST" && request.path === `/channels/${CHANNEL}/messages`);
  const edits = rest.requests.filter(request => request.method === "PATCH" && request.path.startsWith(`/channels/${CHANNEL}/messages/`));
  console.log(JSON.stringify({
    outcome: turn.outcome, cost: Number(turn.cost_usd), seconds: (new Date(turn.ended_at).getTime() - new Date(turn.created_at).getTime()) / 1000,
    toolCalls: record.outcome?.result?.toolCalls?.map((call: { tool: string; ok: boolean }) => `${call.tool}:${call.ok ? "ok" : "failed"}`),
    events, discord: { posts: posts.length, edits: edits.length, statusLines: [...new Set(edits.map(edit => /-# (.*)$/.exec(edit.body.content)?.[1]).filter(Boolean))] },
    final: (edits.at(-1) ?? posts.at(-1))?.body.content,
  }, null, 2));
  const tools: string[] = record.outcome?.result?.toolCalls?.map((call: { tool: string }) => call.tool) ?? [];
  if (!tools.some(tool => tool.endsWith("lookup_order"))) { failed = true; console.error("the bot's tool was not called"); }
  if (!tools.includes("web_search")) { failed = true; console.error("the web was not searched"); }
  if (!events.some(event => event.kind === "tool" && event.ok) || !events.some(event => event.kind === "agent" && event.ok)) { failed = true; console.error("the tool or agent event did not run"); }
} finally {
  await node.agents.removeBot(BOT).catch(error => { failed = true; console.error("cleanup failed:", error.message); });
  // The builder's definition for this public URL, which the node made at start.
  const definitions = await node.agents.runtime.definitions();
  for (const definition of definitions.filter(entry => entry.name === "camel-bots builder" && (entry.mcpServers ?? []).some(server => String(server.url).startsWith(publicUrl)))) {
    await node.agents.runtime.deleteDefinition(definition.id).catch(() => {});
  }
  await node.drain().catch(() => {});
  await db.end();
  pool.close();
  await rest.stop();
  await admin.query(`drop schema ${schema} cascade`);
  await admin.end();
}
console.log(failed ? "FAILED" : "OK");
process.exit(failed ? 1 : 0);
