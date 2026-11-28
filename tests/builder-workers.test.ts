// Self-healing shadow workers, their tools, and bot deletion preserving owner's builder.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { BotWorkers, HEAL_TOOLS, WORKER_INSTRUCTIONS, WORKER_TOOLS, healKey, workerV2Instructions } from "../src/api/bot-workers.ts";
import { Drafts } from "../src/api/drafts.ts";
import { draftKey } from "../src/api/builder.ts";
import { HEAL_SUBJECT } from "../src/ops/heal-verdict.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000011", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000012", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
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
  node: "workers-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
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
const tools = `${publicUrl}/builder/mcp/v2`;
const managerTools = `${publicUrl}/builder/mcp/v2/manager`;
const mcp = camelRun.recorded(request => {
  const u = new URL(request.url);
  return fetch(`${node.url}${u.pathname}`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
});
const builderOf = async (cookie: string, user: keyof typeof USERS): Promise<Identity> =>
  ({ subject: USERS[user].id, context: { builder: "user" }, agent: (await api(cookie, "POST", "/api/builder/session")).body.agentId });
const asAna = await builderOf(ana, "ana");
const asBo = await builderOf(bo, "bo");
/** A tools/call as camelRun makes it: the raw MCP result. */
const targetTools = (as: Identity) => as.context.builder === "user" ? tools : managerTools;
const call = async (name: string, args: Record<string, unknown>, as: Identity, key?: string) => {
  const params = { name, arguments: args, ...(key ? { _meta: { "agent-runtime/idempotencyKey": key } } : {}) };
  const audience = targetTools(as);
  return (await (await mcp(await camelRun.runtime.request(audience, { jsonrpc: "2.0", id: 1, method: "tools/call", params }, { ...as, tenant: camelRun.v2Tenant.tenantId }))).json()).result;
};
const tool = async (name: string, args: Record<string, unknown>, as: Identity = asAna, key?: string) => {
  const result = await call(name, args, as, key);
  const text = (result.content[0] as { text: string }).text;
  // A spawn directive's text is a line for the model, not JSON.
  return { error: result.isError === true, value: result.isError || result._meta?.["camelrun/spawn"] ? text : JSON.parse(text), result };
};
const listed = async (as: Identity) => {
  const audience = targetTools(as);
  return (await (await mcp(await camelRun.runtime.request(audience, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { ...as, tenant: camelRun.v2Tenant.tenantId }))).json()).result.tools.map((entry: { name: string }) => entry.name).sort();
};
const create = async (name: string) => {
  const made = await tool("create_bot", { description: `The ${name} bot`, name });
  assert.equal(made.error, false, made.value);
  return made.value.bot.id as string;
};

let dice = "";
let mochi = "";

test("the worker's instructions: its own role, camel-builder's draft sections, and none of its settings or releases", () => {
  assert.match(WORKER_INSTRUCTIONS, /^# You are a camel-builder worker/);
  assert.match(WORKER_INSTRUCTIONS, /## How you work/);
  assert.match(WORKER_INSTRUCTIONS, /## The bot module/);
  assert.doesNotMatch(WORKER_INSTRUCTIONS, /## Releases wait for the person's click|## Settings|## Which bot/);
  assert.ok(WORKER_INSTRUCTIONS.length <= 28_000, `${WORKER_INSTRUCTIONS.length} characters`);
  assert.ok(WORKER_TOOLS.length > 0);
  assert.ok(workerV2Instructions(true, true).length > 0);
});

test("work_on_bot rejects placeholders and shadow heal workers provision on CamelFS scratch repos", async () => {
  dice = await create("dice");
  mochi = await create("mochi");
  for (const task of ["placeholder", " <task> ", "TODO", "..."]) {
    const refused = await tool("work_on_bot", { bot: "dice", task });
    assert.equal(refused.error, true);
    assert.match(refused.value, /not a placeholder/);
  }
  const drafts = new Drafts(db, bot => draftKey(publicUrl, bot), camelRun.v2DraftsConfig);
  const scratch = await drafts.scratch(dice, "1", { "bot.ts": "export default {};" });
  const workers = new BotWorkers({
    db, publicUrl, v2Tenant: camelRun.v2Tenant, v2Fetch: camelRun.fetch,
  });
  const healAgent = await workers.ensureHeal(dice, { id: scratch.id });
  assert.ok(healAgent);
  assert.ok(healKey(publicUrl, dice).includes("heal"));
  await workers.remove(dice);
  await scratch.remove();
});

test("a self-healing attempt's worker: the team's, on a scratch copy, with the tools that read and check only, answered only while its attempt runs", async () => {
  const drafts = new Drafts(db, bot => draftKey(publicUrl, bot), camelRun.v2DraftsConfig);
  const broken = "export default { message( {} };\n";
  const scratch = await drafts.scratch(dice, "2", { "bot.ts": broken });
  const heal = { subject: HEAL_SUBJECT, context: { builder: "worker", bot: dice, heal: true }, agent: "heal-agent-dice" } satisfies Identity;
  assert.deepEqual(await listed(heal), [...HEAL_TOOLS].filter(t => t !== "read_guide" && t !== "read_sdk_reference").sort());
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

test("deleting a bot preserves its owner's builder", async () => {
  const builderAgent = (await db.query("select coalesce(v2_agent, agent) as agent from builder_agents where owner = $1", [USERS.ana.id])).rows[0].agent;
  await db.query(`insert into heal_attempts (bot, version, class, kind, signature, mode, agent, state)
    values ($1, 1, 'validation', 'validation:invalid_message', 'live-heal', 'on', $2, 'declined')`, [dice, builderAgent]);
  assert.equal((await api(ana, "DELETE", `/api/bots/${dice}`)).status, 204);
  assert.ok(camelRun.agent(builderAgent), "the owner's chat is shared by all their bots");
});
