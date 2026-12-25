// Agent turns, schedules and alarms in previews (docs/agents.md, "In the test channel"; docs/discord-ui.md), on a real node: Postgres and v8-exec, with Discord
// faked at its HTTP boundary and camelRun at its API and identity tokens (tests/camelrun.ts). A draft's agent.send
// starts a real turn on an agent of the preview's own (never the live bot's), its answer streams into the test channel's
// run, its tool calls run on the test data (and show in the channel), and the draft's agent handler finishes the run;
// the turn's cost comes out of the owner's camel-builder budget. Nothing reaches Discord. A reset deletes the agents.
import { BuilderV2 } from "../src/app/builder-v2.ts";
import { Feeds } from "../src/app/feeds.ts";
import { Outbound } from "../src/app/outbound.ts";
import { FREE_TIER } from "../src/shared/free-tier.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { avatarUrl } from "../src/discord/api.ts";
import { PREVIEW_EVERYONE } from "../src/app/preview.ts";
import { COMMAND_PERMISSIONS } from "../src/types.ts";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const ANA = { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null };
const publicUrl = "https://bots.example";
const PREVIEW_CHANNEL = "100000000000000001";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: "token-ana", refresh_token: "refresh-ana", expires_in: 3600 } };
  if (req.path === "/users/@me" && req.headers.authorization === "Bearer token-ana") return { body: ANA };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
let nodeUrl = "";
const previewFetch: typeof fetch = (input, init) => {
  const raw = String(input instanceof Request ? input.url : input);
  if (raw.startsWith(`${publicUrl}/preview-files/`)) {
    return fetch(`${nodeUrl}${raw.slice(publicUrl.length)}`, init);
  }
  return camelRun.fetch(input, init);
};
const node: BotsNode = await createNode({
  // A network request to our own hostname fails on the Worker.
  outbound: {
    resolve: async () => [{ address: "1.1.1.1", family: 4 }],
    fetch: async () => new Response("origin timeout", { status: 522 }),
  },
  node: "preview-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: previewFetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  turnsTickMs: 100, previewAlarmsTickMs: 100, gptCostMultiplier: 0.5,
});
nodeUrl = node.url;
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const ana = await signIn(node.url, "ana");
const call = async (method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method, headers: { cookie: ana, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.json() : await response.text() };
};
/** Wait for an async condition (polling), failing after `ms`. */
const until = async (check: () => Promise<boolean>, ms: number) => {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 25))) if (await check()) return;
  throw new Error(`not within ${ms} ms: ${check}`);
};
const writeDraft = async (botId: string, files: Record<string, string | Buffer>) => {
  const repoId = (await db.query("select repo_id from app_bots where bot = $1", [botId])).rows[0].repo_id as string;
  for (const [path, content] of Object.entries(files)) camelRun.writeRepoFile(repoId, path, content);
  return repoId;
};
type Identity = { subject: string; context: Record<string, unknown>; agent: string };
const via = (path: string) => (request: Request) => fetch(`${node.url}${path}`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
const callTool = async (url: string, name: string, args: Record<string, unknown>, as: Identity) => {
  const result = await camelRun.runtime.callTool(via(new URL(url).pathname), url, name, args, as);
  return { error: result.isError === true, text: (result.content[0] as { text: string }).text, structured: (result as { structuredContent?: unknown }).structuredContent };
};

const DRAFT = `
  import type { Bot, Manifest, Tools } from "camel-bots";
  export const manifest = { storage: "server",
    commands: [{ name: "ask", description: "Ask", options: [{ name: "q", description: "What", type: "string", required: true }] }],
    agents: { helper: { instructions: "Help with orders. Look them up with lookup.", tools: ["lookup"] } },
  } satisfies Manifest;
  export const tools = {
    lookup: {
      description: "Look an order up", input: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      async run(args: { q: string }, ctx) {
        await ctx.sql.exec("create table if not exists asked (id integer primary key, q text not null)");
        await ctx.sql.exec("insert into asked (q) values (?)", args.q);
        return { found: args.q.toUpperCase() };
      },
    },
  } satisfies Tools;
  export default {
    async message(event, ctx) {
      if (event.message.mentionsBot) await ctx.agent(event.channel).send(event.message.content, { stream: true });
    },
    async agent(event, ctx) {
      await ctx.discord.send(event.channel!, "turn " + event.phase + ": " + event.text.length + " characters");
    },
  } satisfies Bot;`;

test("a preview's agent turn: its own agent, streamed into the test channel, its tools on the test data, the draft's agent handler, paid by the builder budget", async () => {
  const bot = (await call("POST", "/api/bots", { name: "helper", description: "Helps" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "helper" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(DRAFT) });

  // The builder says something that addresses the bot: its handler sends it to the agent, which starts a turn. The
  // preview waits for the turn's answer (below).
  const asking = tool("preview", { bot: "helper", kind: "message", content: "helper, where is order a-1?" });
  await until(async () => [...camelRun.agents.values()].some(entry => entry.body?.context?.bot === bot.id && entry.prompts.length > 0), 10_000);
  const agent = [...camelRun.agents.values()].find(entry => entry.body?.context?.bot === bot.id)!;
  assert.deepEqual(agent.body.context, { bot: bot.id, agent: "helper", key: PREVIEW_CHANNEL, preview: 1, code: "draft" });
  assert.equal(agent.body.subject, ANA.id);
  // Its configuration is its own, the draft's: no definition (a tenant's are few, #311).
  assert.equal(agent.body.definition, undefined);
  assert.equal([...camelRun.definitions.keys()].filter(key => key.includes("-preview-")).length, 0);
  assert.deepEqual(agent.body.mcpServers[0].allowTools, ["lookup"]);
  assert.match(agent.body.instructions, /Help with orders/);
  const prompt = agent.prompts[0];
  assert.equal(prompt.text, "helper, where is order a-1?");
  // A quarter of the day's camel-builder budget (a new account's first-days amount), all of it left.
  assert.deepEqual((prompt as { spendLimit?: unknown }).spendLimit, { usd: Math.round(FREE_TIER.firstDaysDailyUsd / 4 * 1_000_000) / 1_000_000 });

  // The answer's run shows at once, as the agent working; then what it writes, as it streams.
  const runs = async () => (await call("GET", `/api/bots/${bot.id}/preview`)).body.runs as Array<{ seq: number; actor: string; code: string; request: any; outcome: any; actions: any[]; costUsd: number }>;
  const answer = async () => (await runs()).find(run => run.request?.kind === "agent")!;
  // The run is made before the turn starts, and names its turn once camelRun took the prompt: the prompt can arrive first.
  await until(async () => (await answer())?.request?.turn === prompt.requestId, 5_000);
  assert.deepEqual([(await answer()).request.agent, (await answer()).request.key, (await answer()).request.turn, (await answer()).outcome, (await answer()).actor], ["helper", PREVIEW_CHANNEL, prompt.requestId, null, "builder"]);
  await camelRun.say(agent.id, prompt.requestId, "Looking order A-1 up…");
  await until(async () => /^Looking order A-1 up/.test((await answer()).actions?.[0]?.message?.content ?? ""), 5_000);
  assert.equal((await answer()).actions[0].type, "reply");

  // Its tool: listed and called with the preview agent's own identity, run on the test data, and shown in the channel.
  const agentTools = `${publicUrl}/agents/mcp/${bot.id}`;
  const as: Identity = { subject: ANA.id, context: agent.body.context, agent: agent.id };
  const listed = await camelRun.runtime.request(agentTools, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, as);
  assert.deepEqual((await (await via(new URL(agentTools).pathname)(listed)).json()).result.tools.map((entry: { name: string }) => entry.name), ["lookup"]);
  const looked = await callTool(agentTools, "lookup", { q: "a-1" }, as);
  assert.deepEqual([looked.error, looked.structured], [false, { found: "A-1" }], looked.text);
  const toolRun = (await runs()).find(run => run.request?.kind === "tool")!;
  assert.deepEqual([toolRun.request.tool, toolRun.request.agent, toolRun.code, toolRun.outcome.ok], ["lookup", "helper", "draft", true]);
  // Someone else's identity, or a tool it wasn't given, is refused.
  assert.match((await callTool(agentTools, "lookup", { q: "x" }, { ...as, subject: "300000000000000009" })).text, /not one of this bot's/);
  assert.match((await callTool(agentTools, "nope", {}, as)).text, /has no tool nope/);

  // The end: the run finishes with what streamed and what the draft's agent handler did, at the turn's cost, from the
  // owner's camel-builder budget, not the bot's.
  await camelRun.say(agent.id, prompt.requestId, "Order A-1 is on its way.");
  camelRun.end(agent.id, prompt.requestId, { reply: "Order A-1 is on its way.", usage: { costUsd: 0.08 } });
  await until(async () => (await answer()).outcome !== null, 10_000);
  const done = await answer();
  assert.equal(done.outcome.ok, true, done.outcome.error);
  // The preview that started it returns with its answer, so camel-builder reads what the bot said.
  const asked = await asking;
  assert.equal(asked.outcome.ok, true, asked.outcome.error);
  assert.deepEqual(asked.agentAnswers, [{ agent: "helper", turn: prompt.requestId, answer: "Order A-1 is on its way.\nturn done: 24 characters" }]);
  assert.deepEqual(done.actions.map(action => [action.type, action.message.content]), [["reply", "Order A-1 is on its way."], ["send", "turn done: 24 characters"]]);
  assert.equal(done.costUsd, 0.04);
  assert.equal(Number((await db.query("select usd from builder_preview_spend where owner = $1", [ANA.id])).rows[0].usd), 0.08);
  assert.equal((await db.query("select count(*)::int as n from bot_ai_spend where bot = $1", [bot.id])).rows[0].n, 0);
  // Delivered just after: the run's outcome is written by the delivery, which then marks the turn (src/app/turns.ts).
  await until(async () => (await db.query("select state from bot_agent_turns where id = $1", [prompt.requestId])).rows[0].state === "delivered", 5_000);
  // Nothing went to Discord.
  assert.equal(discord.requests.filter(request => /^\/(channels|webhooks)\//.test(request.path)).length, 0);
  // The builder reads it all in the transcript.
  const transcript = (await tool("preview_transcript", { bot: "helper" })).runs as string;
  assert.match(transcript, /the bot's agent helper \(key 100000000000000001\) answered \[draft\] → replied \(message \d+\): “Order A-1 is on its way\.”; sent to channel 100000000000000001 \(message \d+\): “turn done: 24 characters” \(AI cost \$0\.04\)/);
  assert.match(transcript, /^#\d+ you said “helper, where is order a-1\?” \[draft\] → asked agent helper \(key 100000000000000001; its answer is a run of its own\)$/m);
  assert.match(transcript, /the bot's agent helper called tool lookup\(\{"q":"a-1"\}\) \[draft\] → result \{"found":"A-1"\}/);

  // A reset deletes the test data's agents; the next turn gets a new one.
  assert.equal((await call("DELETE", `/api/bots/${bot.id}/preview`)).status, 204);
  assert.equal(camelRun.agent(agent.id), undefined);
  assert.equal((await db.query("select count(*)::int as n from preview_agents where bot = $1", [bot.id])).rows[0].n, 0);
  // Not waiting: it returns at once, the answer to come in the transcript.
  const again = await tool("preview", { bot: "helper", kind: "message", content: "helper, again?", waitForAgent: false });
  assert.equal(again.agentAnswers, undefined);
  assert.equal(again.actions.filter((action: { type: string }) => action.type === "agent").length, 1);
  const next = [...camelRun.agents.values()].find(entry => entry.body?.context?.bot === bot.id && entry.body.context.preview === 2)!;
  assert.ok(next && next.id !== agent.id);
});

const TIMERS = `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { storage: "server",
    commands: [{ name: "remind", description: "Remind" }],
    schedules: [{ name: "daily", every: "0 9 * * *" }],
  } satisfies Manifest;
  export default {
    async command(event, ctx) {
      await ctx.schedule.at("remind", 1500, { who: event.user.name });
      await ctx.schedule.every("tick", 60000);
      await ctx.reply("set");
    },
    async schedule(event, ctx) {
      await ctx.discord.send("${PREVIEW_CHANNEL}", "fired " + event.name + " " + JSON.stringify(event.data ?? null) + " once=" + (event.once === true));
    },
  } satisfies Bot;`;

test("a preview's schedules and alarms: its test data's own, listed, fired by hand, and an alarm due soon goes off by itself", async () => {
  const bot = (await call("POST", "/api/bots", { name: "timer", description: "Times" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "timer" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(TIMERS) });

  const set = await tool("preview", { bot: "timer", kind: "command", command: "remind" });
  assert.equal(set.outcome.ok, true, set.outcome.error);
  const listed = (await call("GET", `/api/bots/${bot.id}/preview/schedules`)).body as Array<{ name: string; kind: string; every?: number; auto?: boolean; code: string; actor: string }>;
  assert.deepEqual(listed.map(entry => [entry.name, entry.kind, entry.every ?? null, entry.auto ?? false, entry.code, entry.actor]), [["remind", "at", null, true, "draft", "builder"], ["tick", "every", 60000, false, "draft", "builder"]]);
  // Never the live bot's.
  assert.equal((await db.query("select count(*)::int as n from bot_schedules where bot = $1", [bot.id])).rows[0].n, 0);

  // The alarm goes off by itself when due, once, as a run of the channel.
  const runs = async () => (await call("GET", `/api/bots/${bot.id}/preview`)).body.runs as Array<{ request: any; outcome: any; actions: any[]; actor: string }>;
  await until(async () => (await runs()).some(run => run.request?.kind === "schedule" && run.outcome), 10_000);
  const alarm = (await runs()).find(run => run.request?.kind === "schedule")!;
  assert.deepEqual(alarm.request, { kind: "schedule", schedule: "remind", once: true, auto: true });
  assert.deepEqual([alarm.actor, alarm.outcome.ok, alarm.actions[0].message.content], ["builder", true, `fired remind {"who":"Ana"} once=true`]);
  assert.deepEqual((await call("GET", `/api/bots/${bot.id}/preview/schedules`)).body.map((entry: { name: string }) => entry.name), ["tick"]);

  // Fired by hand: the bot's own schedule (it moves on), and its manifest's; a name it has neither of is refused.
  const before = (await call("GET", `/api/bots/${bot.id}/preview/schedules`)).body[0].nextAt;
  const tick = await tool("preview", { bot: "timer", kind: "schedule", schedule: "tick" });
  assert.equal(tick.actions[0].message.content, "fired tick null once=false");
  // Said to be by hand (#216): it shows the handler, not that it goes off by itself.
  assert.match(tick.firedByHand, /not that it goes off by itself/);
  // No kind: its field names it, and it's said to be by hand all the same.
  const named = await tool("preview", { bot: "timer", schedule: "tick" });
  assert.equal(named.request.kind, "schedule");
  assert.equal(named.ranAs, undefined);
  assert.match(named.firedByHand, /not that it goes off by itself/);
  assert.ok((await call("GET", `/api/bots/${bot.id}/preview/schedules`)).body[0].nextAt >= before);
  assert.equal((await tool("preview", { bot: "timer", kind: "schedule", schedule: "daily" })).actions[0].message.content, "fired daily null once=false");
  assert.match(await tool("preview", { bot: "timer", kind: "schedule", schedule: "nope" }),
    /No schedule or alarm named "nope" is set in the preview\. Set now: "tick"; in the manifest: "daily"\. An alarm the code sets/);
  // An alarm that went off already: the builder is told so, not that the bot never set it.
  assert.match(await tool("preview", { bot: "timer", kind: "schedule", schedule: "remind" }),
    /One of that name went off already \(run \d+, by itself when due\): an alarm fires once.*Set now: "tick"; in the manifest: "daily"\.$/);
  // The builder sees them with the transcript.
  assert.deepEqual((await tool("preview_transcript", { bot: "timer" })).schedules.map((entry: { name: string }) => entry.name), ["tick"]);
  assert.match((await tool("preview_transcript", { bot: "timer" })).runs, /the bot's alarm remind went off \[draft\] → sent to channel/);

  // A reset drops them.
  assert.equal((await call("DELETE", `/api/bots/${bot.id}/preview`)).status, 204);
  assert.deepEqual((await call("GET", `/api/bots/${bot.id}/preview/schedules`)).body, []);
});

test("feed preview uses the dispatcher's Worker fetch transport without advancing live polls", async t => {
  const bot = (await call("POST", "/api/bots", { name: "news", description: "News" })).body;
  const session = (await call("POST", "/api/builder/session")).body;
  const builder = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tools = `${publicUrl}/builder/mcp/v2`;
  await callTool(tools, "open_bot", { bot: "news" }, builder);
  const feed = "https://news.invalid/rss";
  await writeDraft(bot.id, { "bot.ts": `
    export const manifest = { storage: "server", feeds: [{ url: "${feed}" }] };
    export default { async feed(event, ctx) { ctx.log(event.item.title); } };` });
  const requests: string[] = [];
  const reader = new Feeds(db, new Outbound({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: async input => {
      requests.push(String(input instanceof Request ? input.url : input));
      return new Response("<rss><channel><item><guid>1</guid><title>Headline</title></item></channel></rss>");
    },
  }));
  t.mock.method(node.dispatcher.feeds, "read", reader.read.bind(reader));
  const result = await callTool(tools, "preview", { bot: "news", kind: "feed", feed }, builder);
  assert.equal(result.error, false, result.text);
  assert.deepEqual(requests, [feed]);
  assert.match(result.text, /Headline/);
  assert.equal((await db.query("select fetched_at from feeds where url = $1", [feed])).rows[0].fetched_at, null);
});

const FILES = `
  import type { Attachment, Bot, Manifest } from "camel-bots";
  export const manifest = { storage: "server",
    commands: [
      { name: "upload", description: "Upload", options: [{ name: "file", description: "A file", type: "attachment", required: true }] },
      { name: "doc", description: "A document", options: [{ name: "file", description: "A PDF or text", type: "attachment", fileTypes: [".PDF", ".txt", "audio"] }] },
    ],
  } satisfies Manifest;
  export default {
    async command(event, ctx) {
      const file = event.options.file as Attachment;
      if (file.name === "notes.txt") {
        const bytes = await ctx.files.read(file);
        if (bytes.length !== file.size || bytes[0] !== (file.size === 8 ? 112 : 104)) throw new Error("wrong attachment");
        const unsigned = await ctx.fetch(file.url.split("?")[0]);
        if (unsigned.status !== 404) throw new Error("unsigned preview file accessible or fetched externally");
      }
      await ctx.reply("upload " + file.name + ":" + file.contentType + ":" + file.size + ":" + file.url.startsWith("http"));
    },
    async message(event, ctx) {
      const got = (event.message.attachments ?? []).map(file => file.name + ":" + file.contentType + ":" + (file.voice ? file.voice.seconds : "-")).join(",");
      await ctx.reply({ content: "got " + got, files: [{ name: "echo.txt", data: new Uint8Array([104, 105]), contentType: "text/plain" }] });
    },
  } satisfies Bot;`;

test("files in previews: uploads attached to a message (a voice message too), the bot's files kept and served, a reset drops them", async () => {
  const bot = (await call("POST", "/api/bots", { name: "filer", description: "Files" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "filer" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(FILES), "/cat.png": Buffer.from([137, 80, 78, 71]), "/notes.txt": Buffer.from("hi") });

  // The person's uploads: raw bytes, named, typed; a voice message has its length.
  const upload = async (bytes: Uint8Array<ArrayBuffer>, name: string, type: string, extra: Record<string, string> = {}) => {
    const response = await fetch(`${node.url}/api/bots/${bot.id}/preview/files`, {
      method: "POST", body: bytes as Uint8Array<ArrayBuffer>, headers: { cookie: ana, "x-requested-with": "fetch", origin: publicUrl, "content-type": type, "x-file-name": encodeURIComponent(name), ...extra },
    });
    return { status: response.status, body: await response.json() };
  };
  const image = await upload(new Uint8Array([137, 80, 78, 71]), "my cat.png", "image/png");
  assert.equal(image.status, 201, JSON.stringify(image.body));
  assert.match(image.body.url, new RegExp(`^${publicUrl}/preview-files/pf_[0-9a-f]{32}\\?ex=\\d+&hm=[\\w-]{43}$`));
  const voice = await upload(new Uint8Array(64), "voice-message.ogg", "audio/ogg", { "x-voice-seconds": "4.5" });
  assert.deepEqual(voice.body.voice, { seconds: 4.5 });
  // Served to anyone by its signed link (an hour), as a download; the owner's browser shows it when it may.
  const here = (url: string) => { const parsed = new URL(url); return `${node.url}${parsed.pathname}${parsed.search}`; };
  const served = await fetch(here(image.body.url));
  assert.deepEqual([served.status, served.headers.get("content-type"), served.headers.get("content-disposition"), [...new Uint8Array(await served.arrayBuffer())]],
    [200, "image/png", "attachment; filename*=UTF-8''my%20cat.png", [137, 80, 78, 71]]);
  // Without it (the test channel's kept links, an old tab's): only to the bot's owner and editors, signed in.
  const unsigned = `${node.url}${new URL(image.body.url).pathname}`;
  assert.equal((await fetch(unsigned)).status, 404);
  const shown = await fetch(unsigned, { headers: { cookie: ana } });
  assert.deepEqual([shown.status, shown.headers.get("content-disposition")], [200, "inline; filename*=UTF-8''my%20cat.png"]);
  const page = await upload(new TextEncoder().encode("<script>alert(1)</script>"), "x.html", "text/html");
  const html = await fetch(here(page.body.url));
  assert.deepEqual([html.headers.get("content-type"), html.headers.get("content-disposition")?.split(";")[0], html.headers.get("x-content-type-options")], ["application/octet-stream", "attachment", "nosniff"]);
  assert.equal((await fetch(`${node.url}/preview-files/pf_${"0".repeat(32)}`)).status, 404);
  // Too large for Discord: refused.
  assert.equal((await upload(new Uint8Array(20 * 1024 * 1024 + 1), "big.bin", "application/octet-stream")).status, 413);

  // Sent with a message: the bot gets them as attachments; what it attaches is kept and served too.
  const sent = (await call("POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "filer, look", attachments: [image.body.id, voice.body.id] })).body;
  // (The person's runs the saved code: here, the template, which answers anyway.)
  assert.equal(sent.outcome.ok, true, sent.outcome.error);
  assert.deepEqual(sent.request.attachments.map((file: { name: string; voice?: unknown }) => [file.name, file.voice ?? null]), [["my cat.png", null], ["voice-message.ogg", { seconds: 4.5 }]]);
  assert.equal((await call("POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "x", attachments: ["pf_gone"] })).status, 400);
  const read = camelRun.calls.length;
  const tried = await tool("preview", { bot: "filer", kind: "message", content: "filer, look", attachments: [{ path: "/bot/cat.png" }] });
  assert.equal(tried.outcome.ok, true, tried.outcome.error);
  // Read from the volume mounted at /bot, with the API key (an agent's own files route is its token's only).
  const repoId = (await db.query("select repo_id from app_bots where bot = $1", [bot.id])).rows[0].repo_id;
  assert.ok(camelRun.calls.slice(read).some(entry => entry.method === "GET" && entry.path.startsWith(`/v2/repos/${repoId}/files?`) && entry.path.includes("path=cat.png")));
  assert.equal(tried.request.attachments[0].name, "cat.png");
  assert.equal(tried.actions[0].message.content, "got cat.png:image/png:-");
  const echo = tried.actions[0].message.files[0];
  assert.deepEqual([echo.name, echo.contentType, echo.size], ["echo.txt", "text/plain", 2]);
  assert.equal(await (await fetch(here(echo.url))).text(), "hi");
  assert.match(await tool("preview", { bot: "filer", kind: "message", content: "x", attachments: [{ path: "/etc/passwd" }] }), /attach a file under \/workspace or \/bot/);
  // A builder's workspace stays separate from the open bot, even at the same relative path.
  const workspace = (await BuilderV2.getState(camelRun.v2Tenant, builder.agent, camelRun.fetch)).repoId!;
  camelRun.writeRepoFile(workspace, "notes.txt", "personal");
  const personal = await tool("preview", { bot: "filer", kind: "command", command: "doc", attachments: [{ path: "/workspace/notes.txt" }] });
  assert.equal(personal.outcome.ok, true, personal.outcome.error);
  assert.equal(personal.actions[0].message.content, "upload notes.txt:text/plain:8:true");
  camelRun.writeRepoFile(workspace, "uploads/web/relative.txt", "personal");
  for (const path of ["../bot/cat.png", "/workspace/../bot/cat.png", "uploads/../../bot/cat.png", "/tmp/file.txt", "uploads\\file.txt"]) {
    assert.match(await tool("preview", { bot: "filer", kind: "message", attachments: [{ path }] }), /under \/workspace or \/bot.*relative.*\/workspace/);
  }
  const relative = await tool("preview", { bot: "filer", kind: "command", command: "doc", attachments: [{ path: "./uploads/sub/../web/relative.txt" }] });
  assert.equal(relative.actions[0].message.content, "upload relative.txt:text/plain:8:true");
  assert.match(await tool("preview", { bot: "filer", kind: "message", attachments: [{ path: "/workspace/cat.png" }] }), /no such file/);
  const voiced = await tool("preview", { bot: "filer", kind: "message", content: "", attachments: [{ path: "/bot/cat.png", voice: 3 }] });
  assert.equal(voiced.actions[0].message.content, "got cat.png:image/png:3");
  assert.match((await tool("preview_transcript", { bot: "filer", limit: 1 })).runs, /you sent a voice message \(3 s\)/);
  // A command's files fill its attachment options, in order; a typed value or a file too many is refused.
  const uploaded = await tool("preview", { bot: "filer", kind: "command", command: "upload", attachments: [{ path: "/bot/cat.png" }] });
  assert.equal(uploaded.outcome.ok, true, uploaded.outcome.error);
  assert.equal(uploaded.actions[0].message.content, "upload cat.png:image/png:4:true");
  assert.equal(uploaded.request.attachments[0].name, "cat.png");
  assert.match((await tool("preview_transcript", { bot: "filer", limit: 1 })).runs, /used \/upload with cat\.png \(image\/png, https:\/\/[^ ]+\/preview-files\/pf_[0-9a-f]{32}\?ex=\d+&hm=[\w-]+\)/);
  assert.match(await tool("preview", { bot: "filer", kind: "command", command: "upload", options: { file: "cat.png" } }), /file is a file: attach one/);
  // #513: a required file left out is refused, as Discord never sends the command without it (the handler never gets it undefined).
  assert.match(await tool("preview", { bot: "filer", kind: "command", command: "upload" }), /\/upload needs file \(a file: attachments, in the order of its attachment options\): Discord doesn't send it without them/);
  assert.match(await tool("preview", { bot: "filer", kind: "command", command: "upload", attachments: [{ path: "/bot/cat.png" }, { path: "/bot/cat.png" }] }), /takes 1 file \(its attachment options\), not 2/);
  // An option's fileTypes: only those files, as Discord's picker offers them.
  assert.match(await tool("preview", { bot: "filer", kind: "command", command: "doc", attachments: [{ path: "/bot/cat.png" }] }), /file takes \.PDF, \.txt, audio files, not cat\.png/);
  assert.equal((await tool("preview", { bot: "filer", kind: "command", command: "doc", attachments: [{ path: "/bot/notes.txt" }] })).actions[0].message.content, "upload notes.txt:text/plain:2:true");

  // A reset drops the test data's files.
  assert.equal((await call("DELETE", `/api/bots/${bot.id}/preview`)).status, 204);
  assert.equal((await fetch(here(image.body.url))).status, 404);
  assert.equal((await fetch(unsigned, { headers: { cookie: ana } })).status, 404);
});

const LOOKER = `
  import type { Bot } from "camel-bots";
  export const manifest = { storage: "server" };
  export default {
    async message(event, ctx) {
      const images = (event.message.attachments ?? []).filter(file => file.contentType?.startsWith("image/"));
      await ctx.reply((await ctx.ai({ prompt: "Describe this picture", images })).text);
    },
  } satisfies Bot;`;

test("pictures in previews: ctx.ai shows the model the test channel's images, by their links there, on the camel-builder budget", async () => {
  const bot = (await call("POST", "/api/bots", { name: "looker", description: "Looks" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "looker" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(LOOKER), "/cat.png": Buffer.from([137, 80, 78, 71]) });

  const asked = camelRun.runs.length;
  const looked = await tool("preview", { bot: "looker", kind: "message", content: "looker, what is this?", attachments: [{ path: "/bot/cat.png" }] });
  assert.equal(looked.outcome.ok, true, looked.outcome.error);
  const [file] = looked.request.attachments;
  assert.match(file.url, new RegExp(`^${publicUrl}/preview-files/pf_[0-9a-f]{32}\\?ex=\\d+&hm=[\\w-]{43}$`));
  // Native v2 text run fetches the preview image and sends base64 bytes to /v2/runs/text.
  const latestRuns = camelRun.runs.slice(asked);
  assert.equal(latestRuns.length, 1);
  assert.equal(latestRuns[0]!.input, "Describe this picture");
  assert.equal(latestRuns[0]!.images?.[0]?.mediaType, "image/png");
  assert.equal(looked.costUsd, 0.01);
  assert.equal(Number((await db.query("select count(*)::int as n from bot_ai_spend where bot = $1", [bot.id])).rows[0].n), 0);
});

const PICTURES = `
  import type { Attachment, Bot, Manifest } from "camel-bots";
  export const manifest = { storage: "server",
    history: true,
    commands: [{ name: "show", description: "Show", modal: { title: "Show", fields: [{ id: "photo", label: "Photo", type: "file", fileTypes: ["image"] }] } }],
    agents: { eye: { instructions: "Say what you see." } },
  } satisfies Manifest;
  const pictures = (files: Attachment[] = []) => files.filter(file => file.contentType?.startsWith("image/"));
  export default {
    async message(event, ctx) {
      if (event.message.content.includes("earlier")) {
        // The test channel's earlier picture, as fetchMessages reads it back.
        const page = await ctx.discord.fetchMessages(event.channel, { limit: 10 });
        const images = page.flatMap(message => pictures(message.attachments)).slice(-1);
        await ctx.reply((await ctx.ai({ prompt: "Describe the earlier picture", images })).text);
      } else {
        const dot = { name: "dot.gif", data: new Uint8Array([71, 73, 70]) };
        await ctx.agent(event.channel).send(event.message.content, { images: [...pictures(event.message.attachments), dot] });
      }
    },
    async interaction(event, ctx) {
      await ctx.reply((await ctx.ai({ prompt: "Describe the photo", images: event.files?.photo ?? [] })).text);
    },
  } satisfies Bot;`;

test("pictures in previews: an agent sees the test channel's images and bytes (alone too; refused in camelRun's words), and fetchMessages' pictures and a form's upload are the event's own", async () => {
  const bot = (await call("POST", "/api/bots", { name: "eyes", description: "Sees" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "eyes" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(PICTURES), "/cat.png": Buffer.from([137, 80, 78, 71]) });
  const linked = new RegExp(`^${publicUrl}/preview-files/pf_[0-9a-f]{32}\\?ex=\\d+&hm=[\\w-]{43}$`);

  // The preview's own agent gets the picture by its link in the test channel, and the bytes inline. The preview waits
  // for the turn's answer, so the turn ends while it waits.
  const sending = tool("preview", { bot: "eyes", kind: "message", content: "eyes, what is this?", attachments: [{ path: "/bot/cat.png" }] });
  await until(async () => [...camelRun.agents.values()].some(entry => entry.body?.context?.bot === bot.id && entry.prompts.length > 0), 10_000);
  const agent = [...camelRun.agents.values()].find(entry => entry.body?.context?.bot === bot.id)!;
  const [prompt] = agent.prompts;
  camelRun.end(agent.id, prompt!.requestId, { reply: "A cat.", usage: { costUsd: 0.01 } });
  const sent = await sending;
  assert.equal(sent.outcome.ok, true, sent.outcome.error);
  const [cat] = sent.request.attachments;
  assert.match(cat.url, linked);
  assert.equal(prompt!.text, "eyes, what is this?");

  // Read back with fetchMessages, that picture is this event's to show ctx.ai.
  const asked = camelRun.runs.length;
  const recalled = await tool("preview", { bot: "eyes", kind: "message", content: "eyes, and the one from earlier?" });
  assert.equal(recalled.outcome.ok, true, recalled.outcome.error);
  // A form's upload is the submit's own too.
  const shown = await tool("preview", { bot: "eyes", kind: "interaction", customId: "show", fields: {}, attachments: [{ path: "/bot/cat.png" }] });
  assert.equal(shown.outcome.ok, true, shown.outcome.error);
  const [upload] = shown.request.attachments;
  assert.match(upload.url, linked);
  // fetchMessages gives the earlier picture to ctx.ai as a base64 image part on v2.
  const latestRuns = camelRun.runs.slice(asked);
  assert.deepEqual(latestRuns.map(run => ({ input: run.input, mediaType: run.images?.[0]?.mediaType })), [
    { input: "Describe the earlier picture", mediaType: "image/png" },
    { input: "Describe the photo", mediaType: "image/png" },
  ]);

  // Pictures alone: a few neutral words go with them, as camelRun takes files without words only for audio.
  const prompted = agent.prompts.length;
  const showing = tool("preview", { bot: "eyes", kind: "message", content: "", attachments: [{ path: "/bot/cat.png" }] });
  await until(async () => agent.prompts.length > prompted, 10_000);
  const pictures = agent.prompts.at(-1)!;
  camelRun.end(agent.id, pictures.requestId, { reply: "A cat, and a dot.", usage: { costUsd: 0.01 } });
  const alone = await showing;
  assert.equal(alone.outcome.ok, true, alone.outcome.error);
  assert.equal(pictures.text, "(sent 2 pictures)");
  const turns = async (running = false) => (await db.query(`select count(*)::int as n from bot_agent_turns where bot = $1${running ? " and state = 'running'" : ""}`, [bot.id])).rows[0].n as number;
  await until(async () => await turns(true) === 0, 10_000);

  // camelRun refusing a send with pictures: the agent's run ends in its words, and no turn is left.
  const before = await turns();
  camelRun.fail("POST", /\/runs$/, 400);
  const errors = console.error;
  console.error = () => {};
  try {
    const refused = await tool("preview", { bot: "eyes", kind: "message", content: "eyes, and this?", attachments: [{ path: "/bot/cat.png" }] });
    assert.equal(refused.outcome.ok, false);
    assert.match(refused.outcome.error, /The agent could not start: fake camelRun refuses POST \/v2\/agents\/[^/]+\/runs/);
  } finally { console.error = errors; }
  const runs = (await call("GET", `/api/bots/${bot.id}/preview`)).body.runs as Array<{ request: any; outcome: any }>;
  const unstarted = runs.find(run => run.request?.kind === "agent" && !run.request.turn)!;
  assert.equal(unstarted.outcome.ok, false);
  assert.match(unstarted.outcome.error, /^The agent could not start: fake camelRun refuses POST \/v2\/agents\/[^/]+\/runs$/);
  assert.equal(await turns(), before);
});

const PEOPLE = `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { storage: "server",
    commands: [
      { name: "apply", description: "Apply", ephemeral: true, modal: { title: "Apply", fields: [{ id: "why", label: "Why", style: "paragraph" }] } },
      { name: "give", description: "Give", requires: ["manageRoles"], options: [{ name: "role", description: "Role", type: "role" }, { name: "who", description: "Who", type: "mentionable" }, { name: "where", description: "Where", type: "channel" }] },
      { name: "settings", description: "Settings", requires: ["manageServer"], modal: { title: "Settings", fields: [{ id: "prefix", label: "Prefix" }, { id: "mode", label: "Mode", type: "select", options: [{ label: "On", value: "on" }, { label: "Off", value: "off" }] }] } },
    ],
  } satisfies Manifest;
  export default {
    async command(event, ctx) {
      await ctx.reply(JSON.stringify({ options: event.options, resolved: event.resolved ?? null }));
    },
    async message(event, ctx) {
      await ctx.reply(event.user.name + " in " + event.channel + " mentions=" + event.message.mentionsBot + " reply=" + (event.message.replyTo ?? "-") + " text=" + JSON.stringify(event.message.content));
    },
    async interaction(event, ctx) {
      await ctx.reply("form " + JSON.stringify(event.fields));
    },
  } satisfies Bot;`;

test("who and where: others in the server, the other channel, replies to the bot, a command's form, and an own app without Message Content", async () => {
  const bot = (await call("POST", "/api/bots", { name: "people", description: "People" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "people" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(PEOPLE) });
  const said = async (args: Record<string, unknown>) => {
    const run = await tool("preview", { bot: "people", kind: "message", ...args });
    return typeof run === "string" ? run : run.actions[0]?.message.content as string;
  };

  // Someone else, in the other channel.
  const first = await tool("preview", { bot: "people", kind: "message", content: "people, hi", as: "alex", channel: "general" });
  assert.equal(first.actions[0].message.content, `Alex in 100000000000000002 mentions=true reply=- text="people, hi"`);
  // A reply to the bot's message addresses it; to anything else, not.
  const mine = first.actions[0].id;
  assert.equal(await said({ content: "thanks", replyTo: mine }), `Ana in ${PREVIEW_CHANNEL} mentions=true reply=${mine} text="thanks"`);
  assert.equal(await said({ content: "thanks", replyTo: "123456789012345678" }), `Ana in ${PREVIEW_CHANNEL} mentions=false reply=123456789012345678 text="thanks"`);
  assert.match((await tool("preview_transcript", { bot: "people", limit: 3 })).runs, /said “people, hi” as Alex in #general/);

  // A command with a form: opened, not run; its submit is an interaction with the fields, private as the command is.
  assert.match(await tool("preview", { bot: "people", kind: "command", command: "apply" }), /\/apply opens a form/);
  const form = await tool("preview", { bot: "people", kind: "interaction", customId: "apply", fields: { why: "because" } });
  assert.deepEqual(form.actions[0].message, { content: `form {"why":"because"}`, ephemeral: true });
  assert.match(await tool("preview", { bot: "people", kind: "interaction", customId: "apply", fields: {} }), /The form needs Why \(fields\.why\)/);
  // #276: a select's one choice given in fields, or a text input's in selected, is taken where it goes; a choice that
  // isn't the select's is still refused, naming where it goes.
  const placed = await tool("preview", { bot: "people", kind: "interaction", customId: "settings", fields: { mode: "on" }, selected: { prefix: ["!"] } });
  assert.equal(placed.outcome.ok, true, placed.outcome.error);
  assert.deepEqual(placed.actions[0].message, { content: `form {"prefix":"!"}` });
  assert.match(await tool("preview", { bot: "people", kind: "interaction", customId: "settings", fields: { prefix: "!" }, selected: { prefix: ["!", "?"] } }), /prefix was given in selected, but Prefix is a text input: give it as Prefix \(fields\.prefix\)/);
  // #213: a button's customId without its modal says where it goes.
  assert.match(await tool("preview", { bot: "people", kind: "interaction", customId: "give", fields: {} }), /\/give has no form: run it with kind command\. Commands with a form \(customId their name\): apply, settings/);
  // #276: a kind its fields contradict runs as they mean (and says so); a form asked for with nothing, that it was empty.
  const meant = await tool("preview", { bot: "people", kind: "interaction", command: "apply", customId: "", fields: { why: "since" } });
  assert.deepEqual(meant.actions[0].message, { content: `form {"why":"since"}`, ephemeral: true });
  assert.equal(meant.ranAs, undefined);
  assert.match(await tool("preview", { bot: "people", kind: "interaction", command: "apply" }), /\/apply opens a form/);
  const ran = await tool("preview", { bot: "people", kind: "interaction", command: "give", options: { role: "moderator", who: "<@&100000000000000012>", where: "#general" } });
  assert.equal(ran.ranAs, "kind command, as its fields say (not interaction)");
  assert.match(await tool("preview", { bot: "people", kind: "command", customId: "apply" }), /The form needs Why \(fields\.why\): it was submitted empty/);
  // Left out with several to choose from: never guessed; the error names them.
  assert.match(await tool("preview", { bot: "people", kind: "interaction" }), /customId: no preview has shown a button or select yet/);
  assert.match(await tool("preview", { bot: "people", kind: "command" }), /command: which of the bot's commands to run \(its name, no \/\): "apply", "give", "settings"\./);

  // #276: a wrong kind with only text or an event name still runs what the fields actually identify.
  const textOnly = await tool("preview", { bot: "people", kind: "interaction", content: "hello" });
  assert.equal(textOnly.request.kind, "message");
  assert.equal(textOnly.request.content, "hello");
  assert.equal(textOnly.ranAs, "kind message, as its fields say (not interaction)");
  // #276: no kind at all runs what the fields identify, with no ranAs: nothing was contradicted.
  const noKind = await tool("preview", { bot: "people", content: "hello" });
  assert.equal(noKind.request.kind, "message");
  assert.equal(noKind.ranAs, undefined);
  const formNoKind = await tool("preview", { bot: "people", command: "apply", fields: { why: "since" } });
  assert.equal(formNoKind.request.kind, "interaction");
  assert.equal(formNoKind.ranAs, undefined);
  assert.match(await tool("preview", { bot: "people", as: "alex" }), /kind: which event to run\. No field names one/);
  assert.match(await tool("preview", { bot: "people", command: "give", content: "hello" }), /kind: command and content name different events: send kind to say which/);
  const formAsMessage = await tool("preview", { bot: "people", kind: "message", command: "apply", fields: { why: "test" } });
  assert.equal(formAsMessage.request.kind, "interaction");
  assert.deepEqual(formAsMessage.actions[0].message, { content: `form {"why":"test"}`, ephemeral: true });
  // A message with no text says "hi", and says so (the person's own preview still needs some).
  const blank = await tool("preview", { bot: "people", kind: "message", content: "" });
  assert.deepEqual([blank.request.content, blank.defaulted], ["hi", `no content given: sent "hi". Say so if you tell the person what ran`]);

  // Role, mentionable and channel options by name, mention or id: the bot gets ids, and resolved names them.
  const gave = await tool("preview", { bot: "people", kind: "command", command: "give", options: { role: "moderator", who: "<@&100000000000000012>", where: "#general" } });
  assert.deepEqual(JSON.parse(gave.actions[0].message.content), {
    options: { role: "100000000000000011", who: "100000000000000012", where: "100000000000000002" },
    resolved: { roles: { "100000000000000011": { id: "100000000000000011", name: "Moderator" }, "100000000000000012": { id: "100000000000000012", name: "Member" } }, channels: { "100000000000000002": { id: "100000000000000002", name: "general" } } },
  });
  const pinged = await tool("preview", { bot: "people", kind: "command", command: "give", options: { who: "@sam", role: "123456789012345678" } });
  assert.deepEqual(JSON.parse(pinged.actions[0].message.content), { options: { who: "200000000000000102", role: "123456789012345678" }, resolved: { users: { "200000000000000102": { id: "200000000000000102", name: "Sam", avatar: avatarUrl({ id: "200000000000000102" }) } } } });
  const admins = await tool("preview", { bot: "people", kind: "command", command: "give", options: { role: "admins" } });
  const named = JSON.parse(admins.actions[0].message.content);
  assert.equal(named.resolved.roles[named.options.role].name, "admins");
  assert.match(await tool("preview", { bot: "people", kind: "command", command: "give", options: { role: "@everyone" } }), /role: "@everyone" isn't one of the test server's \(Moderator or Member\): give one of those, or a Discord id/);
  // Alex has no permissions in the test server: a command that requires some is refused, as Discord would. The run
  // says so as its outcome (#223: reason refused, not an error of the bot's or of the tool's), and that the preview
  // checked it (#227: builders told people previews can't check permissions).
  const refused = await tool("preview", { bot: "people", kind: "command", command: "give", as: "alex" });
  assert.equal(refused.outcome.reason, "refused");
  assert.match(refused.outcome.error, /Discord refuses \/give for Alex: it needs Manage Roles, and Alex has no permissions in the test server\. Refused before the bot's code ran, as Discord refuses it live: the preview checked the command's permission, and it works; the bot didn't run\. To run the handler, preview it without as/);
  assert.deepEqual(refused.actions, []);
  assert.match((await tool("preview_transcript", { bot: "people", limit: 1 })).runs, /used \/give as Alex.*refused by Discord, as live \(not an error/);
  // #221: a command with a form is refused before its form opens, and again on submit, as live; the owner's runs.
  assert.match((await tool("preview", { bot: "people", kind: "command", command: "settings", as: "sam" })).outcome.error, /Discord refuses \/settings for Sam: it needs Manage Server/);
  const submitted = await tool("preview", { bot: "people", kind: "interaction", customId: "settings", fields: { prefix: "!" }, selected: { mode: ["on"] }, as: "alex" });
  assert.equal(submitted.outcome.reason, "refused");
  assert.deepEqual(submitted.actions, []);
  assert.match(await tool("preview", { bot: "people", kind: "command", command: "settings" }), /\/settings opens a form/);
  const owned = await tool("preview", { bot: "people", kind: "interaction", customId: "settings", fields: { prefix: "!" }, selected: { mode: ["on"] } });
  assert.deepEqual(owned.actions[0].message, { content: `form {"prefix":"!"}` });
  // Run as the owner, it says how to check the restriction; what has none says nothing of it.
  assert.match(gave.permissions, /^\/give needs Manage Roles \(its requires\)\. You ran it as the server's owner.*preview it as alex/);
  assert.equal(first.permissions, undefined);

  // Under its own app without Message Content, Discord blanks a message that doesn't mention the bot; a mention gets through.
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status, flags) values ('900000000000000001', $1, '900000000000000002', 'Pebble', 'k', 't', 'ready', 0)`, [ANA.id]);
  await db.query("update discord_bots set app = '900000000000000001' where bot = $1", [bot.id]);
  assert.equal(await said({ content: "people, hi" }), `Ana in ${PREVIEW_CHANNEL} mentions=false reply=- text=""`);
  assert.equal(await said({ content: "@Pebble hi" }), `Ana in ${PREVIEW_CHANNEL} mentions=true reply=- text="@Pebble hi"`);
  assert.match((await tool("preview_transcript", { bot: "people", limit: 2 })).runs, /the bot got it with no text or files/);
  // With it on, its name is enough.
  await db.query("update discord_apps set flags = $1 where application_id = '900000000000000001'", [1 << 18]);
  assert.equal(await said({ content: "Pebble, hi" }), `Ana in ${PREVIEW_CHANNEL} mentions=true reply=- text="Pebble, hi"`);
});

const FORMS = `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { storage: "server",
    commands: [{ name: "panel", description: "Panel" }, { name: "join", description: "Join", modal: "apply", ephemeral: true }, { name: "broken", description: "Broken" }],
    modals: {
      apply: { title: "Apply", fields: [
        { id: "why", label: "Why?", style: "paragraph", min: 3 },
        { id: "team", label: "Team", type: "radio", options: [{ label: "Mods", value: "mods" }, { label: "Events", value: "events" }] },
        { id: "vouch", label: "Who vouches", type: "mentionableSelect", required: false, min: 0, max: 2 },
        { id: "rules", label: "I read the rules", type: "checkbox" },
        { id: "proof", label: "Proof", type: "file", required: false, min: 0, fileTypes: ["image"] },
      ] },
    },
  } satisfies Manifest;
  export default {
    async command(event, ctx) {
      if (event.name === "broken") return ctx.reply({ components: [{ type: "row", components: [{ type: "button", customId: "x", label: "X", modal: "missing" }] }] });
      await ctx.reply({ components: [
        { type: "row", components: [{ type: "button", customId: "apply:1", label: "Apply", modal: "apply" }] },
        { type: "row", components: [{ type: "roleSelect", customId: "roles", max: 2 }] },
      ] });
    },
    async interaction(event, ctx) {
      const { customId, modal, values, fields, selected, checked, resolved, permissions } = event;
      const files = event.files && Object.fromEntries(Object.entries(event.files).map(([id, list]) => [id, list.map(file => file.name)]));
      await ctx.reply(JSON.stringify({ customId, modal, values, fields, selected, checked, files, resolved, permissions }));
    },
  } satisfies Bot;`;

test("forms and pickers in previews: a button opens its form by name, the submit's values; member, role and channel selects by name", async () => {
  const bot = (await call("POST", "/api/bots", { name: "former", description: "Forms" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "former" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(FORMS), "/cat.png": Buffer.from([137, 80, 78, 71]) });
  const got = (run: { actions: Array<{ message: { content: string } }> } | string) => (typeof run === "string" ? run : JSON.parse(run.actions[0]!.message.content));

  const panel = await tool("preview", { bot: "former", kind: "command", command: "panel" });
  assert.equal(panel.outcome.ok, true, panel.outcome.error);
  const [buttonRow, selectRow] = panel.actions[0].message.components;
  assert.deepEqual(buttonRow.components[0], { type: "button", label: "Apply", style: "primary", customId: "apply:1", modal: "apply" }, "the panel draws it as the bot wrote it");
  assert.deepEqual(selectRow.components[0], { type: "roleSelect", customId: "roles", min: 1, max: 2 });
  const messageId = panel.actions[0].id;

  // The form, submitted: as the live edge reads it.
  const submitted = await tool("preview", {
    bot: "former", kind: "interaction", modal: "apply", customId: "apply:1", messageId,
    fields: { why: "I like it", team: "mods" }, selected: { vouch: ["sam", "moderator"] }, checked: { rules: true }, attachments: [{ path: "/bot/cat.png" }],
  });
  assert.equal(submitted.outcome.ok, true, submitted.outcome.error);
  assert.deepEqual(got(submitted), {
    customId: "apply:1", modal: "apply", fields: { why: "I like it", team: "mods" }, selected: { vouch: ["200000000000000102", "100000000000000011"] }, checked: { rules: true },
    files: { proof: ["cat.png"] },
    permissions: [...COMMAND_PERMISSIONS],
    resolved: { users: { "200000000000000102": { id: "200000000000000102", name: "Sam", avatar: avatarUrl({ id: "200000000000000102" }) } }, roles: { "100000000000000011": { id: "100000000000000011", name: "Moderator" } } },
  });
  assert.match((await tool("preview_transcript", { bot: "former", limit: 1 })).runs, /submitted form apply \(from apply:1\) \(why="I like it", team="mods", vouch=\[sam, moderator\], rules=true, file cat\.png \(image\/png, https:\/\/[^ ]+\/preview-files\/pf_[0-9a-f]{32}\?ex=\d+&hm=[\w-]+\)\)/);
  // Checked as Discord's modal would be.
  assert.match(await tool("preview", { bot: "former", kind: "interaction", modal: "apply", customId: "apply:1", fields: { why: "hi", team: "mods" } }), /Why\? takes 3 to 4000 characters/);
  assert.match(await tool("preview", { bot: "former", kind: "interaction", modal: "apply", customId: "apply:1", fields: { why: "Because" } }), /The form needs Team/);
  assert.match(await tool("preview", { bot: "former", kind: "interaction", modal: "apply", customId: "apply:1", fields: { why: "Because", team: "admins" } }), /Team: choose one of mods, events/);
  assert.match(await tool("preview", { bot: "former", kind: "interaction", modal: "apply", customId: "apply:1", fields: { why: "Because", team: "mods", age: "3" } }), /The form has no field age/);
  assert.match(await tool("preview", { bot: "former", kind: "interaction", modal: "nope", customId: "x", fields: {} }), /The manifest has no modal "nope"/);

  // #477: a click on the button opens its form, as live: no code runs, and the builder is told to submit it.
  const before = (await db.query("select count(*)::int as n from preview_runs where bot = $1", [bot.id])).rows[0].n;
  assert.match(await tool("preview", { bot: "former", kind: "interaction", customId: "apply:1", messageId }),
    new RegExp(`apply:1 opens form "apply": a click runs no code, as live\\. Submit the form: kind interaction, modal "apply", customId "apply:1", messageId "${messageId}"`));
  assert.equal((await db.query("select count(*)::int as n from preview_runs where bot = $1", [bot.id])).rows[0].n, before, "nothing ran");

  // A command that opens the form by name; its submit is private, as the command is.
  assert.match(await tool("preview", { bot: "former", kind: "command", command: "join" }), /\/join opens a form/);
  const joined = await tool("preview", { bot: "former", kind: "interaction", customId: "join", fields: { why: "Because", team: "events" } });
  assert.equal(joined.actions[0].message.ephemeral, true);
  assert.deepEqual(got(joined).fields, { why: "Because", team: "events" });

  // A role select's choices, by name: ids, and resolved names them (the select found on the message it is on).
  const picked = await tool("preview", { bot: "former", kind: "interaction", customId: "roles", messageId, values: ["moderator", "member"] });
  assert.deepEqual(got(picked), {
    customId: "roles", values: ["100000000000000011", "100000000000000012"],
    permissions: [...COMMAND_PERMISSIONS],
    resolved: { roles: { "100000000000000011": { id: "100000000000000011", name: "Moderator" }, "100000000000000012": { id: "100000000000000012", name: "Member" } } },
  });
  // The owner, Alex and Sam get the same permissions on clicks, selects and form submits as the test server gives them.
  for (const as of [undefined, "alex", "sam"]) {
    for (const input of [
      { customId: "plain", messageId },
      { customId: "roles", messageId, values: ["member"] },
      { customId: "apply:1", messageId, modal: "apply", fields: { why: "Because", team: "mods" } },
    ]) {
      const run = await tool("preview", { bot: "former", kind: "interaction", ...input, ...(as ? { as } : {}) });
      assert.equal(run.outcome.ok, true, run.outcome.error);
      assert.deepEqual(got(run).permissions, [...(as ? PREVIEW_EVERYONE : COMMAND_PERMISSIONS)]);
    }
  }
  // A button naming a form the manifest doesn't have is refused as the live host refuses it.
  const broken = await tool("preview", { bot: "former", kind: "command", command: "broken" });
  assert.match(broken.outcome.error, /the manifest has no modal "missing" \(its modals: apply\)/);
});

const CHATTY = `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { storage: "server", dmChat: true, commands: [{ name: "scene", description: "Start a scene" }] } satisfies Manifest;
  export default {
    async message(event, ctx) { await ctx.reply("I hear you"); },
    async command(event, ctx) {
      await ctx.reply({ content: "The tavern is quiet.", components: [{ type: "row", components: [{ type: "button", dm: true }, { type: "button", customId: "look", label: "Look around" }] }] });
    },
    async interaction(event, ctx) {
      if (event.customId === "look") return void await ctx.reply("You look around.");
      await ctx.discord.dm(event.user!.id, event.dmOpened ? "Back at the fire. Where were we?" : "not opened");
    },
  } satisfies Bot;`;

test("Chat in DMs in previews: a click on a dm: true button the preview showed is marked dmOpened, and greeting that person by DM needs no messages: true", async () => {
  const bot = (await call("POST", "/api/bots", { name: "chatty", description: "Role-plays" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "chatty" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(CHATTY) });

  const scene = await tool("preview", { bot: "chatty", kind: "command", command: "scene" });
  assert.equal(scene.outcome.ok, true, scene.outcome.error);
  assert.deepEqual(scene.actions[0].message.components[0].components[0], { type: "button", dm: true, label: "Chat in DMs", style: "primary", customId: "dm" }, "drawn as the bot wrote it");
  const messageId = scene.actions[0].id;
  // Its click on that message: dmOpened, so the greeting by DM goes, without messages: true.
  const opened = await tool("preview", { bot: "chatty", kind: "interaction", customId: "dm", messageId });
  assert.equal(opened.outcome.ok, true, opened.outcome.error);
  assert.deepEqual(opened.actions.map((action: { type: string }) => action.type), ["discord"]);
  assert.match(opened.actions[0].note, /^Sent Ana a DM: “Back at the fire\. Where were we\?”/);
  // Its other button on the same message: a plain click.
  const looked = await tool("preview", { bot: "chatty", kind: "interaction", customId: "look", messageId });
  assert.equal(looked.actions[0].message.content, "You look around.");
  // Alex is not the server owner. The same id on no shown message is no Chat in DMs click: a DM needs messages: true.
  const unmarked = await tool("preview", { bot: "chatty", kind: "interaction", customId: "dm", as: "alex" });
  assert.equal(unmarked.outcome.ok, false);
  assert.match(unmarked.outcome.error, /dm needs `messages: true`/);
});

test("builder preview runs one wrapped event and explains ambiguous calls", async () => {
  const bot = "greeter";
  const { id } = (await call("POST", "/api/bots", { name: bot, description: "Greetings" })).body as { id: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tools = `${publicUrl}/builder/mcp/v2`;
  await callTool(tools, "open_bot", { bot }, builder);
  const listed = await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, builder);
  const listing = await (await via(new URL(tools).pathname)(listed)).json();
  const { inputSchema } = listing.result.tools.find((entry: { name: string }) => entry.name === "preview");
  assert.deepEqual(inputSchema.required, ["bot"]);
  for (const key of ["event", "events", "scenario"]) assert.equal(Object.hasOwn(inputSchema.properties, key), false);

  await writeDraft(id, { "/bot.ts": Buffer.from(`
    import type { Bot, Manifest } from "camel-bots";
    export const manifest = { storage: "server", commands: [{ name: "hello", description: "Hello" }, { name: "bye", description: "Bye" }] } satisfies Manifest;
    export default { async command(event, ctx) { await ctx.reply(event.name + " by " + event.user.name); } } satisfies Bot;
  `) });
  const preview = (args: Record<string, unknown>) => callTool(tools, "preview", { bot, ...args }, builder);
  const command = { kind: "command", command: "hello" };
  const alias = { type: "command", name: "hello" };
  for (const args of [
    command, { command: "hello" }, { event: command }, { events: [alias] }, { events: [{ command: "hello" }] },
    { scenario: alias }, { event: { name: "hello" } },
  ]) {
    const result = await preview(args);
    assert.equal(result.error, false, result.text);
    assert.equal(JSON.parse(result.text).actions[0].message.content, "hello by Ana");
  }
  for (const args of [{ event: command, as: "alex" }, { event: { ...command, as: "alex" } }, { event: { ...command, as: "alex" }, as: "alex" }]) {
    const result = await preview(args);
    assert.equal(result.error, false, result.text);
    assert.equal(JSON.parse(result.text).actions[0].message.content, "hello by Alex");
  }
  await assert.rejects(preview({ bot: undefined, ...command }), /arguments failed validation/);
  await assert.rejects(callTool(tools, "preview", { event: { bot, ...command } }, builder), /Tool is missing or arguments failed validation/);
  await assert.rejects(preview({ command: 42 }), /arguments failed validation/);
  assert.match((await preview({})).text, /kind: which event to run\. No field names one/);
  for (const args of [
    { events: [command, command] }, { events: [] }, { events: command }, { events: [null] },
    { scenario: "hello" }, { event: [] }, { event: { ...command, bot: "other" } },
    { event: { type: "invalid", command: "hello" } }, { content: "hi", event: command }, { tool: "lookup", event: command },
    { event: command, scenario: alias }, { event: { ...command, type: "message" } },
    { event: { ...command, name: "bye" } }, { event: { name: "hello", customId: "button" } },
    { event: { ...command, as: "alex" }, as: "sam" }, { event: { ...command, as: "invalid" } },
  ]) {
    const result = await preview(args);
    assert.equal(result.error, true, result.text);
    assert.match(result.text, /\{ command: "hello" \}/);
    assert.ok(result.text.includes("events" in args ? '"events"' : "event" in args ? '"event"' : '"scenario"'), result.text);
    if (Array.isArray(args.events) && args.events.length > 1) assert.match(result.text, /one event per call/);
  }
});

const DATA = `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { commands: [{ name: "add", description: "Add" }] } satisfies Manifest;
  export default {
    async command(event, ctx) {
      await ctx.sql.exec("create table if not exists notes (id integer primary key, text text not null)");
      await ctx.sql.exec("insert into notes (text) values (?)", "note " + Date.now());
      await ctx.kv.set("count", ((await ctx.kv.get<number>("count")) ?? 0) + 1);
      await ctx.reply("added");
    },
  } satisfies Bot;`;

const TICKETS = `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { storage: "server",
    commands: [{ name: "ticket", description: "Open a ticket" }, { name: "art", description: "Draw" }],
    channels: true, reactions: true,
  } satisfies Manifest;
  export default {
    async command(event, ctx) {
      if (event.name === "art") {
        await ctx.discord.send(event.channel!, { content: "drawing", files: [{ name: "art.png", data: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" }] });
        throw new Error("the model timed out");
      }
      const thread = await ctx.discord.createThread(event.channel!, { name: "Ticket 1" });
      await ctx.discord.send(thread.id, { content: "Staff will be with you", components: [{ type: "row", components: [{ type: "button", customId: "close", label: "Close" }] }] });
      await ctx.reply({ content: "Opened your ticket", ephemeral: true });
    },
    async interaction(event, ctx) {
      await ctx.discord.editThread(event.channel!, { archived: true, locked: true });
      await ctx.reply("Closed in " + event.channel);
    },
    async reaction(event, ctx) {
      await ctx.discord.send(event.channel!, "seen " + event.emoji + " in " + event.channel);
    },
  } satisfies Bot;`;

test("a click or reaction on a message the bot sent to a thread happens in that thread, as on Discord (a ticket closed by its button); a failed run's files are kept", async () => {
  const bot = (await call("POST", "/api/bots", { name: "tickets", description: "Tickets" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "tickets" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(TICKETS) });

  const opened = await tool("preview", { bot: "tickets", kind: "command", command: "ticket" });
  if (typeof opened === "string") assert.fail(opened);
  assert.equal(opened.outcome.ok, true, opened.outcome.error);
  const [made, panel] = opened.actions;
  assert.deepEqual([made.type, made.name, made.channel], ["discord", "thread “Ticket 1”", PREVIEW_CHANNEL], "the thread says what it is called, for what is sent there");
  assert.deepEqual([panel.type, panel.channel], ["send", made.id]);

  // The button on the thread's message runs in the thread: editThread(event.channel) archives and locks it, as live.
  const closed = await tool("preview", { bot: "tickets", kind: "interaction", customId: "close", messageId: panel.id });
  assert.equal(closed.outcome.ok, true, closed.outcome.error);
  assert.match(closed.actions[0].note, /archived it, locked it/);
  assert.deepEqual([closed.actions[1].type, closed.actions[1].channel, closed.actions[1].message.content], ["reply", made.id, `Closed in ${made.id}`], "its reply goes to the thread");
  // A reaction on it too; a click on the test channel's own message stays there.
  const reacted = await tool("preview", { bot: "tickets", kind: "reaction", emoji: "👍", messageId: panel.id });
  assert.equal(reacted.actions[0].message.content, `seen 👍 in ${made.id}`);
  const ephemeral = opened.actions[2];
  const here = await tool("preview", { bot: "tickets", kind: "interaction", customId: "close", messageId: ephemeral.id });
  assert.match(here.outcome.error, /editThread takes a thread/, "the test channel isn't a thread, there as live");
  assert.match((await tool("preview_transcript", { bot: "tickets", limit: 4 })).runs, /replied in channel \d+ \(message \d+\): “Closed in/);

  // A run that fails after sending: what it sent went out, its picture kept to show, and the transcript says so.
  const art = await tool("preview", { bot: "tickets", kind: "command", command: "art" });
  assert.equal(art.outcome.ok, false);
  assert.match(art.actions[0].message.files[0].url, new RegExp(`^${publicUrl}/preview-files/`));
  assert.match((await tool("preview_transcript", { bot: "tickets", limit: 1 })).runs, /the model timed out[^]*; before it failed: sent to channel \d+ \(message \d+\): “drawing”; files: art\.png/);
});

test("the test data, read: its tables and rows, a SELECT, and nothing changed by reading", async () => {
  const bot = (await call("POST", "/api/bots", { name: "noter", description: "Notes" })).body as { id: string; name: string };
  // A bot made before the new default retains its original one-database preview behavior.
  await db.query("update app_bots set server_storage_required = false where bot = $1", [bot.id]);
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "noter" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(DATA) });

  // Nothing saved yet.
  assert.deepEqual((await call("GET", `/api/bots/${bot.id}/preview/data`)).body, { tables: [] });
  await tool("preview", { bot: "noter", kind: "command", command: "add" });
  await tool("preview", { bot: "noter", kind: "command", command: "add" });
  const tables = (await call("GET", `/api/bots/${bot.id}/preview/data`)).body.tables as Array<{ name: string; rows: number; columns: Array<{ name: string }> }>;
  assert.deepEqual(tables.map(table => [table.name, table.rows]), [["kv", 1], ["notes", 2]]);
  assert.deepEqual(tables.find(table => table.name === "notes")!.columns.map(column => column.name), ["id", "text"]);
  const read = (await call("POST", `/api/bots/${bot.id}/preview/data`, { sql: "select id, text from notes order by id" })).body;
  assert.deepEqual([read.columns, read.rows.length, read.rows[0][0]], [["id", "text"], 2, 1]);
  // Only reads; and what a read does is not kept.
  const refused = await call("POST", `/api/bots/${bot.id}/preview/data`, { sql: "delete from notes" });
  assert.deepEqual([refused.status, refused.body.error.message], [400, "Only one SELECT (or WITH … SELECT) statement: the test data is read here, not changed"]);
  assert.equal((await call("POST", `/api/bots/${bot.id}/preview/data`, { sql: "select 1; delete from notes" })).status, 400);
  const bad = await call("POST", `/api/bots/${bot.id}/preview/data`, { sql: "select nope from notes" });
  assert.deepEqual([bad.status, bad.body.error.code], [400, "query_failed"]);
  assert.deepEqual((await tool("preview_data", { bot: "noter", sql: "select count(*) as n from notes" })).rows, [[2]]);
  assert.deepEqual((await tool("preview_data", { bot: "noter" })).tables.map((table: { name: string }) => table.name), ["kv", "notes"]);
  // Someone else's bot is not theirs to read.
  assert.equal((await fetch(`${node.url}/api/bots/${bot.id}/preview/data`)).status, 401);
  // A legacy bot still rejects selecting a separate database.
  const one = /This bot has one database \(its manifest has no storage: "server"\): leave out server and shared/;
  assert.match(await tool("preview_data", { bot: "noter", server: "100000000000000000" }), one);
  assert.match(await tool("preview_data", { bot: "noter", shared: true }), one);
  assert.match(await tool("reset_test_data", { bot: "noter", server: "100000000000000000" }), one);
  assert.deepEqual((await tool("preview_data", { bot: "noter", sql: "select count(*) as n from notes" })).rows, [[2]]);
});

const PER_SERVER = `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { storage: "server",
    storage: "server",
    migrations: ["create table notes (id integer primary key, text text not null)"],
    sharedMigrations: ["create table totals (id integer primary key, guild text not null)"],
    commands: [{ name: "add", description: "Add" }],
  } satisfies Manifest;
  export default {
    async command(event, ctx) {
      await ctx.sql.exec("insert into notes (text) values (?)", "note " + Date.now());
      await ctx.shared.sql.exec("insert into totals (guild) values (?)", event.guild);
      await ctx.reply("added");
    },
  } satisfies Bot;`;

test("the test data of a bot with per-server storage: one server's database or the shared one, read and reset by server", async () => {
  const bot = (await call("POST", "/api/bots", { name: "perserver", description: "Notes per server" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "perserver" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(PER_SERVER) });
  const server = "100000000000000000", other = "100000000000000009";
  type Table = { name: string; rows: number };
  const rows = (tables: Table[]) => tables.filter(table => table.name !== "kv").map(table => [table.name, table.rows]);

  // Before any preview: no server has a database, and asking for one makes none.
  assert.deepEqual(await tool("preview_data", { bot: "perserver", server }), { bot: { id: bot.id, name: "perserver" }, tables: [], servers: [] });
  for (let i = 0; i < 2; i++) {
    const ran = await tool("preview", { bot: "perserver", kind: "command", command: "add" });
    assert.equal(ran.outcome.ok, true, JSON.stringify(ran.outcome));
  }
  // The explicit shared database names the servers that have one.
  const shared = await tool("preview_data", { bot: "perserver", shared: true });
  assert.deepEqual([rows(shared.tables), shared.servers], [[["totals", 2]], [server]]);
  assert.deepEqual(await tool("preview_data", { bot: "perserver", shared: true }), shared);
  assert.deepEqual((await tool("preview_data", { bot: "perserver", shared: true, sql: "select distinct guild from totals" })).rows, [[server]]);
  // The server's own.
  assert.deepEqual(rows((await tool("preview_data", { bot: "perserver", server })).tables), [["notes", 2]]);
  assert.deepEqual((await tool("preview_data", { bot: "perserver", server, sql: "select count(*) as n from notes" })).rows, [[2]]);
  assert.deepEqual((await tool("preview_data", { bot: "perserver", sql: "select count(*) from notes" })).rows, [[2]]);
  // A server without test data: nothing to list, a query says why, and no database is made for it.
  assert.deepEqual(await tool("preview_data", { bot: "perserver", server: other }), { bot: { id: bot.id, name: "perserver" }, tables: [], servers: [server] });
  assert.match(await tool("preview_data", { bot: "perserver", server: other, sql: "select 1" }), /Server 100000000000000009 has no test data yet: preview an event there first/);
  assert.match(await tool("preview_data", { bot: "perserver", server, shared: true }), /server or shared, not both/);
  assert.match(await tool("preview_data", { bot: "perserver", server: "general" }), /server: a server's id/);
  assert.deepEqual(await tool("reset_test_data", { bot: "perserver", server: other }), { bot: { id: bot.id, name: "perserver" }, server: other, reset: false });
  // The web defaults to the current test server and keeps its table response shape.
  const webData = (await call("GET", `/api/bots/${bot.id}/preview/data`)).body;
  assert.deepEqual(Object.keys(webData), ["tables"]);
  assert.deepEqual(rows(webData.tables), [["notes", 2]]);

  // One server's data reset: its database starts again from the migrations; the shared one stays.
  assert.deepEqual(await tool("reset_test_data", { bot: "perserver", server }), { bot: { id: bot.id, name: "perserver" }, server, reset: true });
  assert.deepEqual((await tool("preview_data", { bot: "perserver" })).servers, undefined);
  assert.deepEqual(rows((await tool("preview_data", { bot: "perserver", shared: true })).tables), [["totals", 2]]);
  assert.equal((await tool("preview", { bot: "perserver", kind: "command", command: "add" })).outcome.ok, true);
  assert.deepEqual((await tool("preview_data", { bot: "perserver", server, sql: "select count(*) as n from notes" })).rows, [[1]]);
  assert.deepEqual((await tool("preview_data", { bot: "perserver", shared: true, sql: "select count(*) as n from totals" })).rows, [[3]]);
  // A full reset empties them all.
  await tool("reset_test_data", { bot: "perserver" });
  assert.deepEqual(await tool("preview_data", { bot: "perserver" }), { bot: { id: bot.id, name: "perserver" }, tables: [] });
});

const SERVER = `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { storage: "server",
    commands: [
      { name: "tickets", description: "Tickets", options: [
        { name: "category", description: "Category", type: "channel", channelTypes: ["category"] },
        { name: "destination", description: "Destination", type: "channel" },
        { name: "staff", description: "Staff", type: "role" },
        { name: "who", description: "Member", type: "user" },
      ] },
      { name: "setup", description: "Set up" }, { name: "check", description: "Check" }, { name: "pick", description: "Pick", options: [{ name: "role", description: "Role", type: "role" }, { name: "where", description: "Where", type: "channel" }] }, { name: "undo", description: "Undo" }],
    roles: true, channels: true,
  } satisfies Manifest;
  const ALEX = "200000000000000101";
  export default {
    async command(event, ctx) {
      if (event.name === "tickets") {
        const { category, destination, staff, who } = event.options as Record<string, string>;
        const guild = event.guild!;
        const parent = await ctx.discord.getChannel(category!);
        const child = await ctx.discord.createChannel({ name: "ticket", category: category! });
        const channels = await ctx.discord.listChannels();
        const role = await ctx.discord.getRole(guild, staff!);
        const listed = (await ctx.discord.listRoles(guild)).find(r => r.id === staff)!;
        const top = await ctx.discord.botRole(guild);
        await ctx.discord.addRole(guild, who!, staff!);
        const member = await ctx.discord.fetchMember(guild, who!);
        return void await ctx.reply(JSON.stringify({
          category, staff, who, destination, type: parent.type, guild: parent.guild === guild,
          child: channels.find(c => c.id === child.id)?.category === category,
          listed: channels.find(c => c.id === category)?.type, name: parent.name,
          below: listed.position < top!.position, permissions: listed.permissions, role: role?.name,
          member: member?.name, granted: member?.roles.includes(staff!),
          resolved: [event.resolved?.channels?.[category!]?.name, event.resolved?.roles?.[staff!]?.name, event.resolved?.users?.[who!]?.name],
        }));
      }
      if (event.name === "setup") {
        const role = await ctx.discord.createRole({ name: "Verified" });
        const room = await ctx.discord.createChannel({ name: "tickets" });
        await ctx.discord.addRole(event.guild!, ALEX, role.id);
        await ctx.kv.set("ids", { role: role.id, room: room.id });
        return void await ctx.reply("made");
      }
      const ids = await ctx.kv.get<{ role: string; room: string }>("ids");
      if (event.name === "pick") return void await ctx.reply(JSON.stringify(event.options));
      if (event.name === "undo") {
        await ctx.discord.removeRole(event.guild!, ALEX, ids!.role);
        return void await ctx.reply("undone");
      }
      const roles = (await ctx.discord.listRoles(event.guild!)).map(role => role.name);
      const alex = await ctx.discord.fetchMember(event.guild!, ALEX);
      if (ids) await ctx.discord.send(ids.room, "still here");
      await ctx.reply(JSON.stringify({ roles, alex: alex.roles.map(id => id === ids?.role ? "Verified" : id) }));
    },
  } satisfies Bot;`;

test("what a bot made of the test server is there in its later previews: roles, channels, people's roles (#225); a reset forgets it", async () => {
  const bot = (await call("POST", "/api/bots", { name: "server", description: "Server" })).body as { id: string; name: string };
  const session = (await call("POST", "/api/builder/session")).body as { agentId: string };
  const builder: Identity = { subject: ANA.id, context: { builder: "user" }, agent: session.agentId };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(`${publicUrl}/builder/mcp/v2`, name, args, builder);
    return result.error ? result.text : JSON.parse(result.text);
  };
  await tool("open_bot", { bot: "server" });
  await writeDraft(bot.id, { "/bot.ts": Buffer.from(SERVER) });
  const run = async (command: string, options: Record<string, unknown> = {}) => {
    const done = await tool("preview", { bot: "server", kind: "command", command, options });
    if (typeof done === "string") assert.fail(done);
    assert.equal(done.outcome.ok, true, done.outcome.error);
    return done;
  };

  assert.deepEqual(JSON.parse((await run("check")).actions[0].message.content), { roles: ["Moderator", "Member", "@everyone"], alex: [] });
  const tickets = async (category: string, staff: string) => {
    const result = await run("tickets", { category, destination: "try", staff, who: "Taylor" });
    const data = JSON.parse(result.actions.at(-1).message.content);
    const { category: id, staff: role, who, ...details } = data;
    const numeric = /^\d+$/.test(category);
    assert.deepEqual(details, {
      destination: "100000000000000001", type: "category", guild: true, child: true, listed: "category",
      name: numeric ? "category" : category, below: true, permissions: [], role: staff,
      member: "Taylor", granted: true, resolved: [numeric ? null : category, staff, "Taylor"],
    });
    const log = result.outcome.logs[0].message;
    assert.match(log, /stand-ins/);
    for (const value of [id, role, who, staff, "Taylor"]) assert.ok(log.includes(value), log);
    return { id, role, who };
  };
  const first = await tickets("Tickets", "Test Member");
  assert.deepEqual(await tickets("tickets", "Test Member"), first);
  assert.equal((await tickets("12345678901234567", "Verified")).id, "12345678901234567");
  assert.match(await tool("preview", { bot: "server", command: "tickets", options: { staff: "try", category: "try", destination: "try" } }), /category: .*new name/);
  assert.deepEqual(JSON.parse((await run("check")).actions[0].message.content), { roles: ["Moderator", "Member", "@everyone"], alex: [] });
  await run("setup");
  // The next run finds the role it made, Alex with it, and its channel known: no "isn't added" warning.
  const checked = await run("check");
  assert.deepEqual(checked.actions.map((action: { type: string; warning?: string }) => [action.type, action.warning ?? null]), [["send", null], ["reply", null]]);
  assert.deepEqual(JSON.parse(checked.actions[1].message.content), { roles: ["Verified", "Moderator", "Member", "@everyone"], alex: ["Verified"] });
  // A command's role and channel options take them by name.
  const picked = JSON.parse((await run("pick", { role: "verified", where: "#tickets" })).actions[0].message.content);
  assert.equal(picked.where, checked.actions[0].channel, "the channel it made");
  assert.ok(/^\d{17,20}$/.test(picked.role) && picked.role !== "100000000000000011", "the role it made");
  const admins = await run("pick", { role: "admins" });
  assert.match(JSON.parse(admins.actions[0].message.content).role, /^8\d{18}$/);
  assert.match(await tool("preview", { bot: "server", kind: "command", command: "pick", options: { role: "@everyone" } }), /isn't one of the test server's \(Moderator, Member or Verified\)/);
  await run("undo");
  assert.deepEqual(JSON.parse((await run("check")).actions[1].message.content).alex, []);

  // A reset starts the test server afresh.
  await tool("reset_test_data", { bot: "server" });
  assert.deepEqual(JSON.parse((await run("check")).actions[0].message.content), { roles: ["Moderator", "Member", "@everyone"], alex: [] });
  assert.equal((await db.query("select count(*)::int as n from preview_server where bot = $1", [bot.id])).rows[0].n, 0);
});
