import { managerFixture } from "./manager-fixture.ts";
import { Agents } from "@camelai/run";
import { BotWorkers } from "../src/api/bot-workers.ts";
// BUILDER_PROMPT lean on a real node (Postgres; Discord and camelRun faked, as tests/builder-agent.test.ts has them):
// camel-builder's and its workers' definitions carry the lean prompts, read_guide answers both (a worker with its own
// index), and check and save add their warnings about the draft's code. tests/builder-guides.test.ts covers the prompts,
// the guides and each warning; here, that the tools serve them.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { definitionKey } from "../src/api/builder.ts";
import { workerDefinitionKey, workerKey } from "../src/api/bot-workers.ts";
import { LEAN_BUILDER_INSTRUCTIONS, LEAN_WORKER_INSTRUCTIONS, guideIndex, readGuide } from "../src/api/guides.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skipV8 = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const APP = "500000000000000001";
const ANA = { id: "300000000000000011", username: "ana", global_name: "Ana", avatar: null };
const publicUrl = "https://bots.example";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: "token-ana", refresh_token: "refresh-ana", expires_in: 3600 } };
  if (req.path === "/users/@me") return { body: ANA };
  if (req.path === "/users/@me/guilds") return { body: [] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "lean-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch, builderPrompt: "lean" },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const cookie = await signIn(node.url, "ana");
const session = await (await fetch(`${node.url}/api/builder/session`, { method: "POST", headers: { cookie, "x-requested-with": "fetch", origin: publicUrl } })).json() as { agentId: string };

type Identity = { subject: string; context: Record<string, unknown>; agent: string; parentAgentId?: string; rootAgentId?: string };
const asAna: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
const tools = `${publicUrl}/builder/mcp`;
const mcp = (request: Request) => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
const rpc = async (method: string, params: unknown, as: Identity) => (await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method, params }, as))).json()).result;
const tool = async (name: string, args: Record<string, unknown>, as: Identity = asAna) => {
  let result;
  if (name === "save") {
    const fixture = await managerFixture(db, camelRun, asAna, bot);
    const request = new Request(tools, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await camelRun.runtime.token(fixture.identity, tools, { claims: { req: fixture.request } })}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    result = (await (await mcp(request)).json()).result;
    await db.query("update manager_briefs set state = 'delivered' where id = $1", [fixture.request]);
  } else result = await rpc("tools/call", { name, arguments: args }, as);
  const text = (result.content[0] as { text: string }).text;
  return { error: result.isError === true, text, result };
};
const listed = async (as: Identity) => (await rpc("tools/list", {}, as)).tools.map((entry: { name: string }) => entry.name);
const writeDraft = async (bot: string, content: string) => {
  const volume = (await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume as string;
  const files = camelRun.volumes.get(volume)!;
  files.files.set("/bot.ts", { content: Buffer.from(content), version: ++files.seq });
};

let bot = "";

test("lean: camel-builder's definition has the lean prompt, and its tools read_guide", async () => {
  assert.equal(camelRun.definitions.get(definitionKey(publicUrl))!.fields.systemPrompt, LEAN_BUILDER_INSTRUCTIONS);
  assert.ok((await listed(asAna)).includes("read_guide"));
  const messages = await tool("read_guide", { topic: "messages" });
  assert.deepEqual([messages.error, messages.text], [false, readGuide("messages")]);
  assert.equal((await tool("read_guide", { topic: " Storage " })).text, readGuide("storage"));
  assert.equal((await tool("read_guide", { topic: "everything" })).text, `No guide "everything". Topics:\n${guideIndex("builder")}\n`);
});

test("lean: check and save warn about the draft's code, with the rule's text, and still pass", { skip: skipV8 }, async () => {
  const made = await tool("create_bot", { description: "Answers questions", name: "asker" });
  assert.equal(made.error, false, made.text);
  bot = JSON.parse(made.text).bot.id;
  await writeDraft(bot, `import type { Bot } from "camel-bots";
export const manifest = { storage: "server" };
export default {
  async message(event, ctx) {
    await ctx.sql.exec("create table if not exists asked (user text, question text)");
    await ctx.reply((await ctx.ai(event.message.content)).text);
  },
} satisfies Bot;
`);
  const checked = JSON.parse((await tool("check", { bot: "asker" })).text);
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.warnings.length, 2, checked.warnings.join("\n"));
  assert.match(checked.warnings[0], /^bot\.ts:4: The `message` handler answers without checking `event\.message\.mentionsBot`/);
  assert.match(checked.warnings[1], /^bot\.ts:5: Table asked needs a PRIMARY KEY/);
  const saved = await tool("save", {});
  assert.equal(saved.error, false, saved.text);
  assert.match(saved.text, /mentionsBot/);

  // Fixed: quiet.
  await writeDraft(bot, `import type { Bot, Manifest } from "camel-bots";
export const manifest = { storage: "server", messageEvents: "addressed" } satisfies Manifest;
export default {
  async message(event, ctx) {
    if (!event.message.mentionsBot) return;
    await ctx.sql.exec("create table if not exists asked (id integer primary key, user text, question text)");
    await ctx.reply((await ctx.ai(event.message.content)).text);
  },
} satisfies Bot;
`);
  assert.equal(JSON.parse((await tool("check", { bot: "asker" })).text).warnings, undefined);
});

test("lean: a worker's definition has the lean worker prompt, and read_guide answers it with the code topics' index", { skip: skipV8 }, async () => {
  const agents = new Agents({ apiKey: camelRun.apiKey, url: camelRun.url, fetch: camelRun.fetch });
  const workers = new BotWorkers({ db, agents, publicUrl, toolsUrl: tools, tenantId: async () => "test", call: async () => undefined, prompt: "lean" });
  const volume = (await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume;
  const workerId = await workers.ensure(ANA.id, bot, agents.runtime.volume(volume));
  await db.query("insert into bot_workers (bot, owner, agent) values ($1,$2,$3)", [bot, ANA.id, workerId]);
  const worker = camelRun.agent(workerKey(publicUrl, bot))!;
  assert.equal(camelRun.definitions.get(workerDefinitionKey(publicUrl))!.fields.systemPrompt, LEAN_WORKER_INSTRUCTIONS);
  const asWorker: Identity = { subject: ANA.id, context: { builder: "worker", bot }, agent: worker.id, parentAgentId: asAna.agent, rootAgentId: asAna.agent };
  assert.ok((await listed(asWorker)).includes("read_guide"));
  assert.equal((await tool("read_guide", { topic: "settings" }, asWorker)).text, readGuide("settings"));
  assert.equal((await tool("read_guide", { topic: "?" }, asWorker)).text, `No guide "?". Topics:\n${guideIndex("worker")}\n`);
});

test("preview_ui compiles the open draft, prunes each persona and only reads preview data", { skip: skipV8 }, async () => {
  const made = await tool("create_bot", { description: "A web dashboard", name: "pageprobe" });
  assert.equal(made.error, false, made.text);
  const id = JSON.parse(made.text).bot.id;
  await writeDraft(id, `export const manifest = { storage: "server" };
  export default { async message(event, ctx) {
    await ctx.sql.exec("create table if not exists notes (id integer primary key, guild text, value text)");
    await ctx.sql.exec("insert into notes(guild, value) values (?, ?)", event.guild, "preview row");
  } };
  export const ui = { data: {
    who: { access: "member", async run(args, ctx, call) { return { rights: call.rights, user: call.user.id, guild: call.guild.id, preview: call.preview, rows: await ctx.sql.query("select value from notes where guild = ?", call.guild.id) }; } },
    secret: { async run() { return "owner-only-value"; } },
    admin: { access: "guildAdmin", async run() { return "manager-value"; } },
    bad: { access: "member", async run(args, ctx) { await ctx.sql.exec("delete from notes"); return null; } }
  } };`);
  const volume = (await db.query("select draft_volume from app_bots where bot = $1", [id])).rows[0].draft_volume as string;
  const files = camelRun.volumes.get(volume)!;
  const source = `import { Page, Text, bot } from "@camel/ui";
    export default (<Page title="Dashboard" access="member"><Text>{bot.data("who")}</Text><Text>{bot.data("secret")}</Text><Text>{bot.data("admin")}</Text><Text>{bot.data("bad")}</Text></Page>);`;
  files.files.set("/ui/index.tsx", { content: Buffer.from(source), version: ++files.seq });
  assert.equal((await tool("preview", { bot: "pageprobe", kind: "message", content: "seed" })).error, false);
  const definition = (await rpc("tools/list", {}, asAna)).tools.find((entry: { name: string }) => entry.name === "preview_ui");
  assert.ok(definition);
  assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(), ["as", "bot", "page"]);
  assert.equal(definition.description, "Preview the open bot's draft page as owner, manager or member, returning its visible tree, read-only data, errors and a text outline.");
  for (const as of ["owner", "manager", "member"]) {
    const reply = await tool("preview_ui", { bot: "pageprobe", as });
    assert.equal(reply.error, false, reply.text);
    const result = JSON.parse(reply.text);
    assert.deepEqual(result.compileErrors, []);
    assert.equal(result.mode, "browserless");
    assert.equal(result.as, as);
    assert.match(result.outline, /Dashboard/);
    assert.deepEqual(result.assertions, []);
    assert.deepEqual(result.callErrors, []);
    const who = result.data.find((entry: any) => entry.name === "who").value;
    assert.equal(who.rights, as);
    assert.equal(who.preview, true);
    assert.equal(who.rows.length, 1);
    assert.equal(who.rows[0].value, "preview row");
    // The test server is the owner's own: its manager is the owner with a manager's rights, and its member is someone
    // else (the test server's Sam: tests/page-api.test.ts checks the name).
    assert.equal(who.user === ANA.id, as !== "member");
    assert.match(result.dataErrors[0].message, /data handlers only read/);
    if (as !== "owner") assert.doesNotMatch(reply.text, /owner-only-value|"secret"/);
    if (as === "member") assert.doesNotMatch(reply.text, /manager-value|"admin"/);
  }
  const data = JSON.parse((await tool("preview_data", { bot: "pageprobe", sql: "select * from notes" })).text);
  assert.match(JSON.stringify(data), /preview row/);
  files.files.set("/ui/index.tsx", { content: Buffer.from(source.replace('bot.data("who")', 'bot.data("missing")')), version: ++files.seq });
  const failed = JSON.parse((await tool("preview_ui", { bot: "pageprobe", as: "member" })).text);
  assert.equal(failed.tree, null);
  assert.equal(failed.data.length, 0);
  assert.equal(failed.compileErrors[0].file, "ui/index.tsx");
  assert.match(failed.compileErrors[0].message, /missing/);
});
