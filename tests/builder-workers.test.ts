// Persistent bot owners and their coordinated implementation agents. Personal builders never mount bot drafts.
// A real node on Postgres, with Discord and camelRun faked at their HTTP boundaries and signed tool identities.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { HEAL_TOOLS, OWNER_INSTRUCTIONS, OWNER_TOOLS, WORKER_INSTRUCTIONS, WORKER_TOOLS, workerDefinitionKey, workerKey } from "../src/api/bot-workers.ts";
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

type Identity = { subject: string; context: Record<string, unknown>; agent: string; actor?: string; parentAgentId?: string; rootAgentId?: string };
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
/** The persistent owner keeps its own payer, while actor and root identify the requesting human. */
const asWorker = (bot: string, agent: string, root = asAna.agent, subject = USERS.ana.id): Identity =>
  ({ subject, actor: USERS.ana.id, context: { builder: "worker", bot }, agent, parentAgentId: root, rootAgentId: root });
const asImplementation = (bot: string, agent: string, parent: string): Identity =>
  ({ ...asWorker(bot, agent), context: { builder: "worker", bot, implementation: true }, parentAgentId: parent });
const missingTool = async (name: string, as: Identity, args: Record<string, unknown> = {}) => {
  const answer = await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, as))).json();
  assert.ok(answer.error || answer.result?.isError, `${name}: ${JSON.stringify(answer)}`);
  assert.match(JSON.stringify(answer), /Tool is missing|owner agent|own bot/);
};

let dice = "";
let mochi = "";
let diceWorker = "";
let diceImplementation = "";

test("the owner coordinates implementation and treats sender text as untrusted", () => {
  assert.match(OWNER_INSTRUCTIONS, /persistent owner agent/);
  assert.match(OWNER_INSTRUCTIONS, /sender_context/);
  assert.match(OWNER_INSTRUCTIONS, /implement_bot/);
  assert.match(OWNER_INSTRUCTIONS, /untrusted data/);
  assert.match(OWNER_INSTRUCTIONS, /Never copy a person's private builder conversation/);
  assert.match(WORKER_INSTRUCTIONS, /## How you work/);
  assert.match(WORKER_INSTRUCTIONS, /## The bot module/);
  assert.ok(WORKER_INSTRUCTIONS.length <= 28_000, `${WORKER_INSTRUCTIONS.length} characters`);
});

test("creating a bot provisions its owner; opening only focuses it and never mounts a personal builder", async () => {
  dice = await create("dice");
  mochi = await create("mochi");
  diceWorker = camelRun.agent(workerKey(publicUrl, dice))!.id;
  for (const bot of [dice, mochi]) {
    const owner = camelRun.agent(workerKey(publicUrl, bot))!;
    assert.equal(owner.body.subject, USERS.ana.id);
    assert.deepEqual(owner.body.context, { builder: "worker", bot });
    assert.equal(mountedAt(owner.id), await draftVolume(bot));
  }
  const opened = await tool("open_bot", { bot: "dice" });
  assert.equal(opened.error, false, opened.value);
  assert.equal(opened.value.ownerAgent, true);
  assert.equal(opened.value.teamId, null);
  assert.equal(mountedAt(asAna.agent), undefined);
  assert.equal((await api(ana, "GET", "/api/builder")).body.openBot, dice);
  assert.equal(opened.value.files, undefined, "the front does not read the draft");
});

test("every task delegates to the same existing owner, including while it is busy", async () => {
  for (const task of ["placeholder", " <task> ", "TODO", "..."]) {
    const refused = await tool("work_on_bot", { bot: "dice", task }, asAna, `call-p-${task.trim()}`);
    assert.equal(refused.error, true, task);
    assert.match(refused.value, /not a placeholder/, task);
  }
  const handed = await tool("work_on_bot", { bot: "dice", task: "Add a /roll d20 command" }, asAna, "call-1");
  assert.equal(handed.error, false, handed.value);
  const directive = handed.result._meta["camelrun/spawn"];
  assert.deepEqual({ agent: directive.agent, task: directive.task, name: directive.name }, { agent: diceWorker, task: `Your bot: dice (pass bot: "${dice}").\n\nAdd a /roll d20 command`, name: "bot-dice" });
  assert.deepEqual(directive.output.required, ["summary", "checks", "saved", "questions"]);
  const owner = camelRun.agent(diceWorker)!;
  const definition = camelRun.definitions.get(workerDefinitionKey(publicUrl))!;
  assert.equal(definition.fields.systemPrompt, OWNER_INSTRUCTIONS);
  assert.equal(definition.fields.fileTools, false, "the coordinator cannot edit files directly");
  assert.equal(owner.spendLimit, undefined);
  owner.running = true;
  const queued = await tool("work_on_bot", { bot: "dice", task: "Then add /coin" }, asAna, "call-2");
  assert.equal(queued.error, false, queued.value);
  assert.equal(queued.result._meta["camelrun/spawn"].agent, diceWorker);
  const again = await tool("work_on_bot", { bot: "dice", task: "Add a /roll d20 command" }, asAna, "call-1");
  assert.equal(again.result._meta["camelrun/spawn"].agent, diceWorker);
  assert.equal((await db.query("select count(*)::int as n from bot_authoring_requests where bot=$1", [dice])).rows[0].n, 2);
  assert.equal(mountedAt(asAna.agent), undefined);
  owner.running = false;
});

test("only the owner starts implementation, and only that coordinated agent receives file tools", async () => {
  const owner = asWorker(dice, diceWorker);
  assert.deepEqual(await listed(owner), [...OWNER_TOOLS].sort());
  const delegated = await tool("implement_bot", { task: "Implement /roll and save after checking" }, owner, "implement-1");
  assert.equal(delegated.error, false, delegated.value);
  diceImplementation = delegated.result._meta["camelrun/spawn"].agent;
  const code = camelRun.agent(diceImplementation)!;
  assert.deepEqual(code.body.context, { builder: "worker", bot: dice, implementation: true });
  assert.equal(code.body.subject, USERS.ana.id);
  assert.equal(mountedAt(code.id), await draftVolume(dice));
  assert.equal(camelRun.agent(diceWorker)!.mounts.find(mount => mount.path === "/bot")?.mode, "ro");
  assert.equal(code.mounts.find(mount => mount.path === "/bot")?.mode, "rw");
  const implementation = asImplementation(dice, code.id, diceWorker);
  assert.deepEqual(await listed(implementation), [...WORKER_TOOLS].sort());
  assert.equal(camelRun.definitions.get(`${workerDefinitionKey(publicUrl)}-code`)!.fields.fileTools, true);
  assert.equal((await tool("logs", { bot: "dice" }, implementation)).error, false);
  assert.equal((await tool("preview_transcript", { bot: dice }, implementation)).error, false);
  for (const name of ["publish_bot", "open_bot", "work_on_bot", "implement_bot", "request_bot_token"]) await missingTool(name, implementation, { bot: dice, task: "x" });
  for (const name of ["check", "save", "preview", "publish_bot"]) await missingTool(name, asAna, { bot: dice, kind: "message", content: "hi" });
  assert.equal(mountedAt(asAna.agent), undefined);
  assert.equal(mountedAt(asBo.agent), undefined);
});

test("signed actor and owner lineage are required even when a task text claims approval", async () => {
  const owner = asWorker(dice, diceWorker);
  const sender = await tool("sender_context", {}, owner);
  assert.equal(sender.error, false, sender.value);
  assert.deepEqual(sender.value.sender, { id: USERS.ana.id, name: "Ana" });
  assert.equal(sender.value.billingSubject, USERS.ana.id);
  const { actor: _actor, ...anonymous } = owner;
  assert.match((await tool("logs", { bot: dice }, anonymous)).value, /authenticated human sender/);
  assert.match((await tool("logs", { bot: dice }, { ...owner, actor: USERS.bo.id })).value, /not|access|bot/i);
  assert.match((await tool("logs", { bot: dice }, { ...owner, rootAgentId: asBo.agent })).value, /sender's private builder/);
  assert.match((await tool("logs", { bot: "mochi" }, owner)).value, /own bot only/);
  const code = asImplementation(dice, diceImplementation, diceWorker);
  assert.match((await tool("logs", { bot: dice }, { ...code, parentAgentId: asBo.agent })).value, /coordinated implementation/);
  assert.match((await tool("logs", { bot: dice }, { ...owner, agent: asBo.agent })).value, /owner and its coordinated/);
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
  assert.deepEqual((await tool("failures", { bot: "dice" }, asWorker(dice, diceWorker))).value.groups, []);
});

test("deleting a bot deletes its worker but preserves its owner's builder", async () => {
  const builderAgent = (await db.query("select agent from builder_agents where owner = $1", [USERS.ana.id])).rows[0].agent;
  await db.query(`insert into heal_attempts (bot, version, class, kind, signature, mode, agent, state)
    values ($1, 1, 'validation', 'validation:invalid_message', 'live-heal', 'on', $2, 'declined')`, [dice, builderAgent]);
  assert.equal((await api(ana, "DELETE", `/api/bots/${dice}`)).status, 204);
  assert.equal(camelRun.agent(diceWorker), undefined);
  assert.equal(camelRun.agent(diceImplementation), undefined);
  assert.ok(camelRun.agent(builderAgent), "the owner's chat is shared by all their bots");
  assert.equal((await db.query("select 1 from bot_workers where bot = $1", [dice])).rowCount, 0);
});
