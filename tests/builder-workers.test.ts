// camel-builder's per-bot workers (src/api/bot-workers.ts, work_on_bot in src/api/builder.ts): the spawn directive
// work_on_bot answers with, the worker it prepares (its subject, context, draft at /bot), one worker per bot
// and three per person at once, camel-builder kept off a bot its worker holds, the worker's tools (its draft's only,
// for its own bot only, in its camel-builder's tasks only), the chat's per-bot Stop, and a deleted bot's worker going
// too. A real node on Postgres, with Discord faked at its HTTP boundary and camelRun at its API and identity tokens.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { HEAL_TOOLS, MAX_WORKERS, WORKER_INSTRUCTIONS, WORKER_TOOLS, workerDefinitionKey, workerKey } from "../src/api/bot-workers.ts";
import { Agents } from "@camelai/run";
import { Drafts } from "../src/api/drafts.ts";
import { draftKey } from "../src/api/builder.ts";
import { HEAL_SUBJECT } from "../src/ops/heal-verdict.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000011", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000012", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
  }
  const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
  if (req.path === "/users/@me" && user) return { body: USERS[user] };
  if (req.path === "/users/@me/guilds" && user) return { body: [] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "workers-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = (user: keyof typeof USERS) => signInAt(node.url, user);
const [ana, bo] = [await signIn("ana"), await signIn("bo")];
const api = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};

type Identity = { subject: string; context: Record<string, unknown>; agent: string; parentAgentId?: string; rootAgentId?: string };
const tools = `${publicUrl}/builder/mcp`;
const mcp = camelRun.recorded(request => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
const builderOf = async (cookie: string, user: keyof typeof USERS): Promise<Identity> =>
  ({ subject: USERS[user].id, context: { builder: "user" }, agent: (await api(cookie, "POST", "/api/builder/session")).body.agentId });
const asAna = await builderOf(ana, "ana");
const asBo = await builderOf(bo, "bo");
/** A tools/call as camelRun makes it: the raw MCP result. */
const call = async (name: string, args: Record<string, unknown>, as: Identity, key?: string) => {
  const params = { name, arguments: args, ...(key ? { _meta: { "agent-runtime/idempotencyKey": key } } : {}) };
  return (await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params }, as))).json()).result;
};
const tool = async (name: string, args: Record<string, unknown>, as: Identity = asAna, key?: string) => {
  const result = await call(name, args, as, key);
  const text = (result.content[0] as { text: string }).text;
  // A spawn directive's text is a line for the model, not JSON.
  return { error: result.isError === true, value: result.isError || result._meta?.["camelrun/spawn"] ? text : JSON.parse(text), result };
};
const listed = async (as: Identity) => (await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, as))).json()).result.tools.map((entry: { name: string }) => entry.name).sort();
const mountedAt = (agent: string) => camelRun.agent(agent)!.mounts.find(mount => mount.path === "/bot")?.volumeId;
const draftVolume = async (bot: string) => (await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume;
const create = async (name: string) => {
  const made = await tool("create_bot", { description: `The ${name} bot`, name });
  assert.equal(made.error, false, made.value);
  return made.value.bot.id as string;
};
/** The worker's identity in a task its camel-builder (`root`) started. */
const asWorker = (bot: string, agent: string, root = asAna.agent, subject = USERS.ana.id): Identity =>
  ({ subject, context: { builder: "worker", bot }, agent, parentAgentId: root, rootAgentId: root });
/** The bot's worker is busy (a task running) or not, as camelRun says; and no longer "just started". */
const setBusy = async (agent: string, busy: boolean) => {
  camelRun.agent(agent)!.running = busy;
  await db.query("update bot_workers set started_at = now() - interval '1 minute' where agent = $1", [agent]);
};

let dice = "";
let mochi = "";
let diceWorker = "";

test("the worker's instructions: its own role, camel-builder's draft sections, and none of its settings or releases", () => {
  assert.match(WORKER_INSTRUCTIONS, /^# You are a camel-builder worker/);
  assert.match(WORKER_INSTRUCTIONS, /## How you work/);
  assert.match(WORKER_INSTRUCTIONS, /## The bot module/);
  assert.doesNotMatch(WORKER_INSTRUCTIONS, /## Releases wait for the person's click|## Settings|## Which bot/);
  assert.ok(WORKER_INSTRUCTIONS.length <= 28_000, `${WORKER_INSTRUCTIONS.length} characters`);
});

test("work_on_bot prepares the bot's worker and answers with a spawn directive; the bot leaves camel-builder's /bot", async () => {
  dice = await create("dice");
  mochi = await create("mochi");
  // mochi is open now (create_bot opens it); dice's draft is not at /bot.
  await tool("open_bot", { bot: "dice" });
  assert.equal(mountedAt(asAna.agent), await draftVolume(dice));

  // A stand-in for a task is refused, and no worker gets the bot.
  for (const task of ["placeholder", " <task> ", "TODO", "..."]) {
    const refused = await tool("work_on_bot", { bot: "dice", task }, asAna, `call-p-${task.trim()}`);
    assert.equal(refused.error, true, task);
    assert.match(refused.value, /not a placeholder/, task);
  }
  assert.equal(camelRun.agent(workerKey(publicUrl, dice)), undefined);
  const handed = await tool("work_on_bot", { bot: "dice", task: "Add a /roll d20 command" }, asAna, "call-1");
  assert.equal(handed.error, false, handed.value);
  const directive = handed.result._meta["camelrun/spawn"];
  const worker = camelRun.agent(workerKey(publicUrl, dice))!;
  diceWorker = worker.id;
  assert.deepEqual({ agent: directive.agent, task: directive.task, name: directive.name }, { agent: worker.id, task: 'Your bot: dice (pass bot: "dice").\n\nAdd a /roll d20 command', name: "bot-dice" });
  assert.deepEqual(directive.output.required, ["summary", "checks", "saved", "questions"]);
  // Made for Ana, about dice, from the worker definition, with dice's draft at its /bot.
  assert.equal(worker.body.subject, USERS.ana.id);
  assert.deepEqual(worker.body.context, { builder: "worker", bot: dice });
  assert.equal(mountedAt(worker.id), await draftVolume(dice));
  const definition = await (await fetch(`${camelRun.url}/v1/definitions`, { headers: { authorization: `Bearer ${camelRun.apiKey}` } })).json();
  const workerDefinition = definition.find((entry: { id: string }) => entry.id === worker.body.definition);
  assert.equal(workerDefinition.name, "camel-bot-worker");
  assert.equal(workerDefinition.systemPrompt, WORKER_INSTRUCTIONS);
  assert.equal(workerDefinition.delegate, undefined, "workers start none");
  // camel-builder's limits for them, with no delegate tool of its own.
  const builderDefinition = definition.find((entry: { name: string }) => entry.name === "camel-builder");
  assert.deepEqual([builderDefinition.delegate, builderDefinition.builtins], [{ maxParallel: MAX_WORKERS, maxDepth: 1 }, ["ask_user", "web_search", "web_fetch"]]);
  assert.deepEqual(workerDefinition.mcpServers.map((server: { url: string; audience: string }) => [server.url, server.audience]), [[tools, `urn:camelrun:test:${workerDefinitionKey(publicUrl)}`]]);
  // No spend limit of its own: camelRun gives it a share of what camel-builder may still spend.
  assert.equal(worker.spendLimit, undefined);
  // dice left camel-builder's /bot, so only the worker edits it.
  assert.equal(mountedAt(asAna.agent), undefined);
  assert.equal((await api(ana, "GET", "/api/builder")).body.openBot, null);

  // The call made again (camelRun's retry, the same key) is the same task, not a second one.
  const again = await tool("work_on_bot", { bot: "dice", task: "Add a /roll d20 command" }, asAna, "call-1");
  assert.equal(again.result._meta["camelrun/spawn"].agent, worker.id);
});

test("while a worker holds its bot, camel-builder can't open, check, save or preview it, nor hand it a second task", async () => {
  // Just handed over: held before camelRun shows the worker busy, until camelRun shows its task's run, here already ended.
  assert.match((await tool("open_bot", { bot: "dice" })).value, /A worker is working on dice/);
  camelRun.agent(diceWorker)!.requests.set("spawn_1", { id: "spawn_1", state: "completed", startedAt: Date.now() });
  assert.equal((await tool("open_bot", { bot: "dice" })).error, false);
  await setBusy(diceWorker, true);
  assert.match((await tool("open_bot", { bot: "dice" })).value, /A worker is working on dice/);
  assert.match((await tool("work_on_bot", { bot: "dice", task: "Something else" }, asAna, "call-2")).value, /A worker is working on dice already/);
  // mochi is free: camel-builder opens and checks it.
  assert.equal((await tool("open_bot", { bot: "mochi" })).error, false);
  // Its worker done, dice is camel-builder's again.
  await setBusy(diceWorker, false);
  assert.equal((await tool("open_bot", { bot: "dice" })).error, false);
  // Even with dice's draft at camel-builder's /bot (work_on_bot takes it out; say it came back), its check, save and
  // preview wait while the worker runs.
  await tool("work_on_bot", { bot: "dice", task: "Another task" }, asAna, "call-3");
  await setBusy(diceWorker, true);
  const builder = camelRun.agent(asAna.agent)!;
  builder.mounts = [{ volumeId: await draftVolume(dice), path: "/bot", mode: "rw" }, ...builder.mounts.filter(mount => mount.path !== "/bot")];
  for (const [name, args] of [["check", { bot: "dice" }], ["save", {}], ["preview", { bot: "dice", kind: "message", content: "hi" }]] as const) {
    assert.match((await tool(name, args)).value, /A worker is working on dice/, name);
  }
  await setBusy(diceWorker, false);
});

test(`at most ${MAX_WORKERS} workers at once per person`, async () => {
  const more: string[] = [];
  for (let index = 0; index < MAX_WORKERS; index++) more.push(await create(`cap${index}`));
  const agents: string[] = [];
  for (const [index, bot] of more.slice(0, MAX_WORKERS).entries()) {
    const handed = await tool("work_on_bot", { bot, task: "Tidy up" }, asAna, `cap-${index}`);
    assert.equal(handed.error, false, handed.value);
    agents.push(handed.result._meta["camelrun/spawn"].agent);
  }
  assert.match((await tool("work_on_bot", { bot: "dice", task: "Tidy up" }, asAna, "cap-x")).value, new RegExp(`${MAX_WORKERS} workers are busy`));
  // One ends: another may start.
  for (const agent of agents) await setBusy(agent, true);
  await setBusy(agents[0], false);
  assert.equal((await tool("work_on_bot", { bot: "dice", task: "Tidy up" }, asAna, "cap-y")).error, false);
  for (const agent of agents) await setBusy(agent, false);
  await setBusy(diceWorker, false);
});

test("a worker's tools: its draft's only, about its own bot only, in its camel-builder's tasks only", async () => {
  const worker = asWorker(dice, diceWorker);
  // read_guide in the full prompt too: it leaves docs/guides.md out (voice, limits), and names the guide where it matters.
  assert.deepEqual(await listed(worker), [...WORKER_TOOLS].sort());
  assert.ok((await listed(asAna)).includes("work_on_bot"));
  assert.ok((await listed(asAna)).includes("read_guide"));
  // Its own bot, at its /bot.
  const logs = await tool("logs", { bot: "dice" }, worker);
  assert.equal(logs.error, false, logs.value);
  const transcript = await tool("preview_transcript", { bot: dice }, worker);
  assert.equal(transcript.error, false, transcript.value);
  // Another bot of its person's: refused.
  assert.match((await tool("logs", { bot: "mochi" }, worker)).value, /your own bot only, not mochi/);
  assert.match((await tool("check", { bot: "mochi" }, worker)).value, /your own bot only, not mochi/);
  // Tools it doesn't have: unknown to it.
  for (const name of ["publish_bot", "open_bot", "work_on_bot", "request_bot_token"]) {
    const params = { name, arguments: { bot: dice, task: "x" } };
    const answer = await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params }, worker))).json();
    assert.ok(answer.error || answer.result?.isError, `${name}: ${JSON.stringify(answer)}`);
    assert.match(JSON.stringify(answer), /Tool is missing/);
  }
  // Not in a task of its camel-builder's (no chain, or another's), as another agent, or for someone else's bot: refused.
  const { parentAgentId: _parent, rootAgentId: _root, ...unchained } = worker;
  assert.match((await tool("logs", { bot: "dice" }, unchained)).value, /only in a task its person's camel-builder gave it/);
  assert.match((await tool("logs", { bot: "dice" }, asWorker(dice, diceWorker, asBo.agent))).value, /only in a task its person's camel-builder gave it/);
  assert.match((await tool("logs", { bot: "dice" }, asWorker(dice, asBo.agent))).value, /not the worker of one of its person's bots/);
  assert.match((await tool("logs", { bot: "dice" }, asWorker(dice, diceWorker, asBo.agent, USERS.bo.id))).value, /not the worker of one of its person's bots/);
});

test("a self-healing attempt's worker: the team's, on a scratch copy, with the tools that read and check only, answered only while its attempt runs", async () => {
  const drafts = new Drafts(db, new Agents({ apiKey: camelRun.apiKey, url: camelRun.url, fetch: camelRun.fetch }).runtime, bot => draftKey(publicUrl, bot));
  const broken = "export default { message( {} };\n";
  const scratch = await drafts.scratch(dice, "1", { "bot.ts": broken });
  const heal = { subject: HEAL_SUBJECT, context: { builder: "worker", bot: dice, heal: true }, agent: "heal-agent-dice" } satisfies Identity;
  assert.deepEqual(await listed(heal), [...HEAL_TOOLS].sort());
  // No attempt runs: refused.
  assert.match((await tool("failures", { bot: "dice" }, heal)).value, /not a running self-healing attempt's worker/);
  const { rows: [attempt] } = await db.query(`insert into heal_attempts (bot, version, class, kind, signature, mode, agent, volume)
    values ($1, 1, 'validation', 'validation:invalid_message', 's1', 'shadow', $2, $3) returning id`, [dice, heal.agent, scratch.id]);
  // Its check reads the scratch copy, not the draft.
  const checked = await tool("check", { bot: "dice" }, heal);
  assert.equal(checked.error, false, checked.value);
  assert.equal(checked.value.ok, false);
  assert.deepEqual(await scratch.files(), { "bot.ts": broken });
  assert.equal((await tool("failures", { bot: "dice" }, heal)).value.groups.length, 0);
  assert.match((await tool("failures", { bot: "mochi" }, heal)).value, /your own bot only, not mochi/);
  // Not another subject, another agent, or once its attempt ended.
  assert.match((await tool("failures", { bot: "dice" }, { ...heal, subject: USERS.ana.id })).value, /not a running self-healing attempt's worker/);
  assert.match((await tool("failures", { bot: "dice" }, { ...heal, agent: "someone-else" })).value, /not a running self-healing attempt's worker/);
  await db.query("update heal_attempts set state = 'fix_failed', finished_at = now() where id = $1", [attempt.id]);
  assert.match((await tool("check", { bot: "dice" }, heal)).value, /not a running self-healing attempt's worker/);
  await scratch.remove();
  // The person's camel-builder has the failures tool too.
  assert.deepEqual((await tool("failures", { bot: "dice" })).value.groups, []);
});

test("the chat's per-bot Stop stops that worker only, for its own person", async () => {
  assert.equal((await api(bo, "POST", `/api/builder/workers/${diceWorker}/stop`)).status, 404);
  assert.equal(camelRun.agent(diceWorker)!.aborts ?? 0, 0);
  assert.equal((await api(ana, "POST", `/api/builder/workers/${diceWorker}/stop`)).status, 204);
  assert.equal(camelRun.agent(diceWorker)!.aborts, 1);
  assert.equal((await api(ana, "POST", "/api/builder/workers/client_nope/stop")).status, 404);
});

test("deleting a bot deletes its worker but preserves its owner's builder", async () => {
  const builderAgent = (await db.query("select agent from builder_agents where owner = $1", [USERS.ana.id])).rows[0].agent;
  await db.query(`insert into heal_attempts (bot, version, class, kind, signature, mode, agent, state)
    values ($1, 1, 'validation', 'validation:invalid_message', 'live-heal', 'on', $2, 'declined')`, [dice, builderAgent]);
  assert.equal((await api(ana, "DELETE", `/api/bots/${dice}`)).status, 204);
  assert.equal(camelRun.agent(diceWorker), undefined);
  assert.ok(camelRun.agent(builderAgent), "the owner's chat is shared by all their bots");
  assert.equal((await db.query("select 1 from bot_workers where bot = $1", [dice])).rowCount, 0);
});
