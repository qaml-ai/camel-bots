// A live check of camel-builder's per-bot workers (work_on_bot, src/api/bot-workers.ts) against a real camelRun
// tenant, with Discord faked: one node on a local Postgres schema, reachable by camelRun through a tunnel (for the
// builder's and the workers' tools). The person (signed in through the fake Discord) makes two bots and asks their
// camel-builder, through the chat route, to hand both to workers; the check waits for both notifications and reads what
// they did. Then it hands one bot over again and stops that worker from the chat's Stop, and has camel-builder preview
// a bot with a file of its /workspace attached. Then it deletes what it made:
// the bots (their workers and drafts), the builder agent, the definitions, the schema.
//
//   CAMELRUN_API_KEY=… TEST_DATABASE_URL=postgres://… PUBLIC_URL=https://<tunnel> PORT=<the tunnel's local port> \
//     node --experimental-strip-types scripts/workers-live.ts
//
// Start the tunnel first (cloudflared tunnel --url http://localhost:<port>). It refuses camel-bots' production tenant.
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { agentNotice } from "@camelai/run";
import { createNode } from "../src/app/index.ts";
import { migrate } from "../src/db.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeRest, ed25519 } from "../tests/discord/fakes.ts";

const env = process.env;
const required = (name: string) => env[name] || (() => { throw new Error(`Set ${name}`); })();
const camelRunUrl = env.CAMELRUN_URL ?? "https://run.camelai.com";
const apiKey = required("CAMELRUN_API_KEY");
const publicUrl = required("PUBLIC_URL");
const operator = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(new URL(path, camelRunUrl), { method, headers: { authorization: `Bearer ${apiKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(`${method} ${path}: ${response.status} ${JSON.stringify(value)}`), { status: response.status });
  return value as any;
};
const me = await operator("GET", "/v1/me") as { tenant: string };
if (me.tenant === "camel-bots") throw new Error("This is camel-bots' production tenant: use a development one");
console.log(`camelRun tenant ${me.tenant}, tools at ${publicUrl}`);

const admin = new pg.Client({ connectionString: required("TEST_DATABASE_URL") });
await admin.connect();
const schema = `workers_live_${randomBytes(4).toString("hex")}`;
await admin.query(`create schema ${schema}`);
const url = new URL(required("TEST_DATABASE_URL"));
url.searchParams.set("options", `-c search_path=${schema}`);
const db = new pg.Pool({ connectionString: url.toString(), max: 8 });
await migrate(db);

// Discord: sign-in as "liv", and the camel app's commands (taken, and listed empty).
const USER = { id: `3${randomBytes(8).readBigUInt64BE().toString().slice(0, 17).padStart(17, "0")}`, username: "liv", global_name: "Liv", avatar: null };
const rest = await new FakeRest().start();
rest.handler = request => {
  if (request.method === "POST" && request.path === "/oauth2/token") return { body: { access_token: "token-liv", refresh_token: "refresh-liv", expires_in: 3600 } };
  if (request.path === "/users/@me") return { body: USER };
  if (request.path === "/users/@me/guilds") return { body: [] };
  if (/\/commands/.test(request.path)) return { body: [] };
  return undefined;
};
const v8 = new V8Exec({ prespawn: 1 });
const node = await createNode({
  node: "workers-live", database: db, dir: mkdtempSync(join(tmpdir(), "workers-live-")), objects: new MemoryObjectStore(), port: Number(env.PORT ?? 8787),
  internalSecret: "live", pool: v8,
  discord: { token: "fake", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
  camelRun: { url: camelRunUrl, apiKey, builderModel: env.BUILDER_MODEL ?? "anthropic/claude-sonnet-5", builderLimits: { dailyUsd: 2 } },
  web: { publicUrl, clientSecret: "x", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
});

const state = new URL((await fetch(`${node.url}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
const cookie = (await fetch(`${node.url}/auth/discord/callback?code=liv:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
const api = async (method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: new URL(publicUrl).origin } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  const value = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(value)}`);
  return value as any;
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** The builder's requests: `child_*` ones are its workers' notifications. */
const requests = async (agent: string) => (await operator("GET", `/v1/agents/${agent}`)).requests as Array<{ id: string; state: string }> ?? [];
const until = async (what: string, check: () => Promise<boolean>, seconds = 600) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(3_000)) if (await check()) return;
  throw new Error(`timed out waiting for ${what}`);
};

const suffix = randomBytes(3).toString("hex");
const names = [`dicey${suffix}`, `pebbly${suffix}`];
const made: string[] = [];
let builder = "";
let failed = false;
const fail = (why: string) => { failed = true; console.error(`FAIL: ${why}`); };
try {
  for (const name of names) made.push((await api("POST", "/api/bots", { name, description: `${name}, for the workers live check`, avatarEmoji: "🎲" })).id);
  builder = (await api("POST", "/api/builder/session")).agentId;

  // 1. Two bots: two workers at once, each notifying.
  await api("POST", "/api/builder/chat", {
    action: "send", clientId: `c${randomBytes(6).toString("hex")}`,
    text: `Hand @${names[0]} and @${names[1]} to their workers with work_on_bot, both in one response. Each worker: add the line "Checked by a worker." to its bot's NOTES.md, run check, and save. Don't work on them yourself. When both notifications are in, say so in one line.`,
  });
  const started = Date.now();
  await until("two notifications", async () => (await requests(builder)).filter(request => request.id.startsWith("child_") && request.state === "completed").length >= 2);
  console.log(`both notifications in after ${Math.round((Date.now() - started) / 1000)} s`);
  const workers = (await db.query("select bot, agent from bot_workers order by bot")).rows as Array<{ bot: string; agent: string }>;
  if (workers.length !== 2) fail(`expected 2 workers, got ${workers.length}`);
  const history = (await operator("GET", `/v1/agents/${builder}/history?limit=50`)).entries.map((entry: { message: unknown }) => entry.message);
  const notices = history.flatMap((message: any) => { const notice = agentNotice(message); return notice ? [{ ...notice, output: message.metadata?.output }] : []; });
  console.log(JSON.stringify({ notices: notices.map((notice: any) => ({ name: notice.name, status: notice.status, output: notice.output })) }, null, 2));
  if (notices.filter((notice: any) => notice.status === "completed" && notice.output?.saved).length < 2) fail("both workers should have completed and saved");
  // What they saved: each bot's draft volume.
  for (const { bot } of workers) {
    const volume = (await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume;
    const response = await fetch(new URL(`/v1/volumes/${volume}/files/NOTES.md`, camelRunUrl), { headers: { authorization: `Bearer ${apiKey}` } });
    const notes = await response.text();
    if (!notes.includes("Checked by a worker.")) fail(`${bot}'s NOTES.md lacks the line (${response.status}: ${notes.slice(0, 200)})`);
  }
  // The chat's own token (children scope) reads a worker's history.
  const token = await api("POST", "/api/builder/chat", { action: "token" });
  const childRead = await fetch(new URL(`/v1/agents/${workers[0].agent}/history?limit=1`, token.url ?? camelRunUrl), { headers: { authorization: `Bearer ${token.token}` } });
  if (!childRead.ok) fail(`the chat's token can't read a worker (${childRead.status})`);
  // Their spend counts toward the builder's budget.
  const limit = (await operator("GET", `/v1/agents/${builder}`)).spendLimit;
  console.log(`builder spend limit ${JSON.stringify(limit)}`);
  if (!(Number(limit?.spent) > 0)) fail("no spend counted on the builder");

  // 2. One worker again, stopped from the chat while it works: the notification says aborted.
  const before = (await requests(builder)).filter(request => request.id.startsWith("child_")).length;
  await api("POST", "/api/builder/chat", {
    action: "send", clientId: `c${randomBytes(6).toString("hex")}`,
    text: `Hand @${names[0]} to its worker with work_on_bot: it should add a /roll command that rolls a 20-sided die, preview it, and save. Then just say it's started.`,
  });
  const dice = workers.find(entry => entry.bot === made[0])!.agent;
  const handed = (await db.query("select started_at from bot_workers where agent = $1", [dice])).rows[0].started_at;
  await until("the worker handed its task", async () => (await db.query("select started_at from bot_workers where agent = $1", [dice])).rows[0].started_at > handed, 300)
    .catch(async error => { console.error((await operator("GET", `/v1/agents/${builder}/history?limit=3`)).entries.map((entry: any) => JSON.stringify(entry.message).slice(0, 600)).join("\n")); throw error; });
  await until("the worker busy", async () => (await operator("GET", `/v1/agents/${dice}`)).busy === true, 60);
  await api("POST", `/api/builder/workers/${dice}/stop`);
  await until("the stopped worker's notification", async () => (await requests(builder)).filter(request => request.id.startsWith("child_") && request.state === "completed").length > before, 300);
  const last = (await operator("GET", `/v1/agents/${builder}/history?limit=30`)).entries.map((entry: { message: unknown }) => entry.message).map(agentNotice).filter((notice: any) => notice?.agentId === dice).at(-1);
  console.log(`after Stop: ${JSON.stringify(last)}`);
  if (last?.status !== "aborted") fail(`expected the stopped worker's notification to say aborted, got ${last?.status}`);

  // 3. camel-builder's own preview with an attachment from its /workspace (read through the volume mounted there).
  const runs = async () => (await db.query("select request, outcome from preview_runs where bot = $1 and actor = 'builder' and kind = 'run' order by seq", [made[1]])).rows;
  const ran = (await runs()).length;
  await api("POST", "/api/builder/chat", {
    action: "send", clientId: `c${randomBytes(6).toString("hex")}`,
    text: `Write /workspace/hello.txt containing "hi". Then preview @${names[1]} yourself (don't hand it to a worker): a message "${names[1]}, look" with attachments [{ path: "/workspace/hello.txt" }]. Then tell me in one line what the preview's outcome was.`,
  });
  await until("the builder's preview", async () => (await runs()).length > ran, 300);
  const preview = (await runs()).at(-1)!;
  console.log(`preview attachments: ${JSON.stringify(preview.request?.attachments?.map((file: { name: string; contentType: string }) => [file.name, file.contentType]))}`);
  if (!preview.request?.attachments?.some((file: { name: string }) => file.name === "hello.txt")) fail("the builder's preview had no hello.txt attached");
} catch (error) {
  fail((error as Error).message);
} finally {
  for (const bot of made) await api("DELETE", `/api/bots/${bot}`).catch(error => fail(`cleanup: ${(error as Error).message}`));
  const left = (await db.query("select agent from bot_workers")).rows;
  if (left.length) fail(`workers left after deleting their bots: ${left.length}`);
  if (builder) await operator("DELETE", `/v1/agents/${builder}`).catch(error => fail(`cleanup: ${(error as Error).message}`));
  // This public URL's builder and worker definitions (definitionKey, workerDefinitionKey), which the node made.
  const definitions = await operator("GET", "/v1/definitions") as Array<{ id: string; name: string; mcpServers?: Array<{ url: string }> }>;
  for (const definition of definitions.filter(entry => ["camel-builder", "camel-bot-worker"].includes(entry.name) && (entry.mcpServers ?? []).some(server => String(server.url).startsWith(publicUrl)))) {
    await operator("DELETE", `/v1/definitions/${definition.id}`).catch(error => fail(`cleanup: ${(error as Error).message}`));
  }
  await node.drain().catch(() => {});
  await db.end();
  v8.close();
  await rest.stop();
  await admin.query(`drop schema ${schema} cascade`);
  await admin.end();
}
console.log(failed ? "FAILED" : "OK");
process.exit(failed ? 1 : 0);
