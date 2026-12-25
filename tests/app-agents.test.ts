// Bots' camelRun agents end to end (docs/agents.md): the support-agent example released on real Postgres, v8-exec and
// SQLite, with Discord faked at its HTTP boundary and camelRun faked at its API (tests/fake-agent-runtime.ts), which
// runs scripted turns: text streamed into Discord, the bot's tool called through its MCP endpoint with identity tokens,
// and an outcome the node reads. Then limits, refusals, the tool endpoint's checks, takeover by another node, delivery
// once, and deleting a bot.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { bundleBot, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { BotEvent, MessageEvent, ToolEvent } from "../src/types.ts";
import { TurnStream, splitMessage } from "../src/app/stream.ts";
import { dailyLimit } from "../src/app/agents.ts";
import { TurnText, toolStatus, turnEnd } from "../src/app/turns.ts";
import { DiscordApps, LocalTokenVault, dmButtonRow } from "../src/discord/index.ts";
import { hasDmInvite } from "../src/discord/camel-app-rules.ts";
import { FakeApps, FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";
import { fakeAgentRuntime } from "./fake-agent-runtime.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { BotAgents, toolsAudience } from "../src/app/agents.ts";
import { CamelRunAi } from "../src/app/ai.ts";
import { runSmoke, smokeState } from "../src/ops/smoke.ts";
import { CHECK_CLASS, detect } from "../src/ops/watcher.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const USER = { id: "300000000000000001", username: "ana", global_name: "Ana" };
const BOT = "support";
const PUBLIC_URL = "https://bots.example.test";

/** `apps`: own Discord apps (Discord's side faked), which its bots may be moved to. */
async function setup(options: { botModel?: string; voice?: boolean; turnsTickMs?: number; apps?: FakeApps } = {}) {
  const rest = await new FakeRest().start();
  // The shared app's own calls (its token) aren't an own app's.
  rest.handler = req => (req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : req.headers.authorization === "Bot bot-token" ? undefined : options.apps?.handle(req));
  const vault = new LocalTokenVault(randomBytes(32));
  const camelRun = await fakeAgentRuntime();
  const keys = ed25519();
  const v8 = new LocalWorkerdExec();
  const nodes: BotsNode[] = [];
  // Registered before anything that can fail: a server left listening keeps this file's process alive, and the run
  // waits on it.
  after(async () => {
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), camelRun.close()]);
  });
  const { pool } = await testDatabase();
  const mockFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u.startsWith("https://cdn.discordapp.com/attachments/")) {
      const isAudio = u.includes(".ogg") || u.includes(".mp3") || u.includes(".wav");
      const bytes = isAudio ? Buffer.from("OggS\x00\x02") : Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      return new Response(bytes, { status: 200, headers: { "content-type": isAudio ? "audio/ogg" : "image/png" } });
    }
    return globalThis.fetch(input, init);
  };
  const start = async (name: string, botModel = options.botModel) => {
    const node = await createNode({
      node: name, database: pool(), objects, port: 0, internalSecret: "test-secret", pool: v8,
      discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: false },
      camelRun: { url: camelRun.url, apiKey: "camelrun-key", fetch: mockFetch, dailyUsd: 1, ...(botModel ? { botModel } : {}) },
      web: { publicUrl: PUBLIC_URL, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
      turnsTickMs: options.turnsTickMs ?? 100, ...(options.voice ? { voice: { webhookSecret: `whsec_${Buffer.from("secret").toString("base64")}` } } : {}),
      ...(options.apps ? { apps: { vault } } : {}),
    });
    nodes.push(node);
    return node;
  };
  const objects = new MemoryObjectStore();
  const a = await start("node-a");
  camelRun.state.toolsUrl = a.url;
  camelRun.state.publicUrl = PUBLIC_URL;

  const files = { "bot.ts": readFileSync(new URL("../examples/support-agent/bot.ts", import.meta.url), "utf8") };
  const { script, manifest } = await bundleBot(files, "bot.ts", { pool: v8 });
  await a.directory.upsertBot({ id: BOT, name: "support", description: "Acme support" });
  await a.directory.bind(BOT, GUILD, [CHANNEL]);
  const version = await a.versions.create(BOT, script, manifest);
  await a.release(BOT, version.version);

  const message = (content: string): MessageEvent => ({
    kind: "message", bot: BOT, guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "Ana" }, at: Date.now(),
    message: { id: snowflake(), content, mentionsBot: true },
  });
  const interact = async (interaction: object) => {
    const body = JSON.stringify(interaction);
    const response = await fetch(`${a.url}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) }, body });
    assert.equal(response.status, 200);
    return response.json();
  };
  const ask = (question: string) => ({
    id: snowflake(), application_id: APP, type: 2, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER },
    data: { id: "600000000000000001", name: "support", type: 1, options: [{ type: 1, name: "ask", options: [{ name: "question", type: 3, value: question }] }] },
  });
  const turnRows = async () => (await a.db.query("select id, state, cost_usd, outcome, stream from bot_agent_turns where bot = $1 order by created_at", [BOT])).rows;
  const delivered = async (count: number) => {
    for (let i = 0; i < 600; i++) {
      const rows = await turnRows();
      if (rows.filter(row => row.state === "delivered").length >= count) return rows;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`fewer than ${count} turns were delivered: ${JSON.stringify(await turnRows())}`);
  };
  /** What each of a turn's messages shows now: its last edit, or what was posted. */
  const shown = async (turn: string, posts: Array<{ body: any }>) => {
    const { rows } = await a.db.query("select stream from bot_agent_turns where id = $1", [turn]);
    return (rows[0].stream.messages as Array<{ id: string }>).map(({ id }, index) => {
      // Its text as last written (the edit that puts the bot's button on a DM answer sets only its components).
      const edit = rest.requests.filter(request => request.method === "PATCH" && request.path.endsWith(`/messages/${id}`) && request.body.content !== undefined).at(-1);
      return (edit ?? posts[index]).body.content as string;
    });
  };
  /** Move `bot` to an own app of Ana's (with `apps`): connected as its owner does, then the bot set on it. */
  const ownApp = async (bot: string, username: string) => {
    const own = options.apps!.add({ owner: USER.id, username });
    await a.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [USER.id]);
    await new DiscordApps({ db: a.db, vault, publicUrl: a.url, sharedApplicationId: APP, apiBase: rest.url }).connect(USER.id, own.token);
    await a.directory.setApp(bot, own.id);
    return own;
  };
  return { rest, camelRun, a, start, message, interact, ask, turnRows, delivered, shown, nodes, pool, version, v8, ownApp };
}

test("splitting: at line breaks, under the size, and a code block cut in two is closed and reopened", () => {
  const text = `${"word ".repeat(300)}\n\n\`\`\`ts\n${"const x = 1;\n".repeat(200)}\`\`\`\nafter`;
  const pieces = splitMessage(text, 1_000);
  assert.ok(pieces.every(piece => piece.length <= 1_000), pieces.map(piece => piece.length).join());
  assert.ok(pieces.length > 3);
  // Every piece has balanced fences, and the joined text without the added ones is the original.
  for (const piece of pieces) assert.equal((piece.match(/^```/gm) ?? []).length % 2, 0, piece);
  const inner = pieces.slice(1).find(piece => piece.startsWith("```ts\n"));
  assert.ok(inner, "a continued code block reopens with its language");
  assert.deepEqual(splitMessage("short"), ["short"]);
  assert.deepEqual(splitMessage(""), []);
});

test("a shared-app bot's answer in a DM: every message of the stream starts with its name line, an image's alone too, and each new one is told", async () => {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  let id = 0;
  const rest = {
    post: async (path: string, init?: { body?: unknown }) => { calls.push({ method: "POST", path, body: init?.body }); return { id: `90000000000000000${++id}` }; },
    patch: async (path: string, init?: { body?: unknown }) => { calls.push({ method: "PATCH", path, body: init?.body }); return { id: "x" }; },
    delete: async (path: string) => { calls.push({ method: "DELETE", path, body: null }); },
  };
  const DM = "200000000000000099";
  let posted = 0;
  const stream = (download?: () => Promise<Uint8Array>) => new TurnStream({
    bot: BOT, rest: rest as any, directory: { recordSent: async () => {} }, state: { target: { kind: "reply", channel: DM, replyTo: "800000000000000001" }, messages: [] },
    save: async () => {}, nameLine: "-# support", posted: () => { posted++; }, ...(download ? { download } : {}),
  });
  // Past 1,900 characters: two messages, each with the line, within Discord's 2,000.
  await stream().finish("word ".repeat(500).trim());
  const texts = calls.filter(call => call.method === "POST").map(call => call.body.content as string);
  assert.equal(texts.length, 2);
  assert.ok(texts.every(text => text.startsWith("-# support\n") && text.length <= 2_000), texts.map(text => text.length).join());
  assert.equal(posted, 2);
  // An answer that is an image alone: the line is its content; one that couldn't be fetched says so under the line.
  calls.length = 0;
  const pictured = stream(async () => new Uint8Array([1, 2, 3]));
  await pictured.present({ path: "/out/cat.png", contentType: "image/png", size: 3 });
  await pictured.finish("");
  const lost = stream(async () => { throw new Error("gone"); });
  await lost.present({ path: "/out/cat.png", contentType: "image/png", size: 3 });
  await lost.finish("");
  assert.deepEqual(calls.map(call => [call.method, call.body.content, call.body.attachments?.length ?? 0]), [["POST", "-# support", 1], ["POST", "-# support\n-# The image couldn't be shown.", 0]]);
  assert.equal(posted, 4);
});

test("a Camel's-app bot's answer in a DM to someone other than its owner: invite links are taken out as it streams, and the first is told once", async () => {
  const calls: Array<{ method: string; body: any }> = [];
  const rest = {
    post: async (_path: string, init?: { body?: unknown }) => { calls.push({ method: "POST", body: init?.body }); return { id: "900000000000000001" }; },
    patch: async (_path: string, init?: { body?: unknown }) => { calls.push({ method: "PATCH", body: init?.body }); return { id: "x" }; },
    delete: async () => {},
  };
  let held = 0;
  const stream = (noInvites: boolean) => new TurnStream({
    bot: BOT, rest: rest as any, directory: { recordSent: async () => {} }, state: { target: { kind: "channel", channel: "200000000000000099" }, messages: [] },
    save: async () => {}, nameLine: "-# support", ...(noInvites ? { noInvites: { held: () => { held++; } } } : {}),
  });
  const held1 = stream(true);
  await held1.finish("Join our server: https://discord.gg/acme and say hi. Or discord.com/invite/acme2.");
  assert.deepEqual(calls.map(call => call.body.content), ["-# support\nJoin our server: (invite link removed) and say hi. Or (invite link removed)."]);
  assert.equal(held, 1);
  // To its owner (no noInvites), the link goes as written.
  calls.length = 0;
  await stream(false).finish("Here's the invite: https://discord.gg/acme");
  assert.deepEqual(calls.map(call => call.body.content), ["-# support\nHere's the invite: https://discord.gg/acme"]);
  assert.equal(held, 1);
  // A status line naming a site it reads loses the link too, but the owner isn't told: the answer had none.
  calls.length = 0;
  await stream(true).finish("All good.", "🌐 reading discord.gg");
  assert.deepEqual(calls.map(call => call.body.content), ["-# support\nAll good.\n\n-# 🌐 reading (invite link removed)"]);
  assert.equal(held, 1);
  // A link glued to a long word reads as another site until the split cuts it free: each message is cleaned too.
  calls.length = 0;
  await stream(true).finish(`hi ${"a".repeat(1893)}discord.gg/abc`);
  assert.ok(calls.length >= 2, String(calls.length));
  assert.ok(calls.every(call => !hasDmInvite({ content: call.body.content })), JSON.stringify(calls.map(call => call.body.content.slice(-40))));
  // Told once a turn, kept in its saved state: a node taking the turn over isn't told again.
  const state = { target: { kind: "channel" as const, channel: "200000000000000099" }, messages: [] };
  let told = 0;
  const first = new TurnStream({ bot: BOT, rest: rest as any, directory: { recordSent: async () => {} }, state, save: async () => {}, noInvites: { held: () => { told++; } } });
  first.show("See discord.gg/acme");
  await first.finish("See discord.gg/acme");
  const taken = new TurnStream({ bot: BOT, rest: rest as any, directory: { recordSent: async () => {} }, state, save: async () => {}, noInvites: { held: () => { told++; } } });
  await taken.finish("See discord.gg/acme, again");
  assert.equal(told, 1);
});

test("how a turn reads: its end from the request's record, its text and status from its events", () => {
  const record = (result: object, extra: object = {}) => ({ id: "t", state: "completed", outcome: { result }, ...extra });
  assert.deepEqual(turnEnd(record({ reply: "hi", usage: { costUsd: 0.01, subagentCostUsd: 0.005 } }), 0.25, 1), { phase: "done", text: "hi", costUsd: 0.015 });
  assert.deepEqual(turnEnd(record({ reply: "so far", stopped: "turn_limit", code: "turn_limit" }), 0.25, 1), { phase: "done", text: "so far", stopped: "time", costUsd: 0 });
  // A spend stop at the turn's own budget is the turn's; short of it, the service's monthly cap.
  assert.equal(turnEnd(record({ reply: "x", code: "spend_limit", usage: { costUsd: 0.25 } }), 0.25, 1).stopped, "budget");
  assert.deepEqual(turnEnd(record({ code: "spend_limit", usage: { costUsd: 0.25 } }), 0.25, 1).error, { code: "budget", message: "This turn used its own budget before answering", limit: "turn" });
  assert.equal(turnEnd(record({ code: "spend_limit", usage: { costUsd: 0.01 } }), 0.25, 1).error!.code, "service");
  // camelRun's end-user credit stopped it at the end of the day's budget, whatever it cost.
  const credit = { stopped: "spend_limit", code: "end_user_credit", limit: "end_user", reason: "balance", usage: { costUsd: 0.01 } };
  assert.deepEqual(turnEnd(record({ ...credit, reply: "so far" }), 0.25, 1), { phase: "done", text: "so far", stopped: "budget", stoppedBy: "day", costUsd: 0.01 });
  assert.deepEqual(turnEnd(record(credit), 0.25, 1).error, { code: "budget", message: "This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.", limit: "day" });
  assert.equal(turnEnd(record({ code: "aborted" }), 0.25, 1).error!.code, "stopped");
  assert.equal(turnEnd(record({ error: "overloaded" }), 0.25, 1).error!.code, "failed");
  assert.equal(turnEnd({ id: "t", state: "completed", outcome: { error: "lost", uncertain: true } }, 0.25, 1).error!.code, "failed");

  // New camelRun queue refusals are outcome.result, just as mid-run stops are. Words need not match.
  const refused = { code: "end_user_credit", limit: "end_user", reason: "bucket_limit", error: "credit unavailable" };
  assert.deepEqual(turnEnd(record(refused), 0.25, 1).error, { code: "budget", limit: "day", message: dailyLimit(1) });
  const previewUsed = "the preview builder's day is used";
  assert.deepEqual(turnEnd(record(refused), 0.25, 1, previewUsed).error, { code: "budget", limit: "day", message: previewUsed });
  // A structured turn stop is authoritative even below the old cost heuristic; the tenant's remains service at it.
  for (const text of ["", "so far"]) {
    const end = turnEnd(record({ code: "spend_limit", limit: "run", reply: text, usage: { costUsd: 0.01 } }), 0.25, 1);
    assert.equal(text ? end.stoppedBy : end.error?.limit, "turn");
    const day = turnEnd(record({ ...refused, reply: text }), 0.25, 1);
    assert.equal(text ? day.stoppedBy : day.error?.limit, "day");
  }
  for (const limit of ["tenant", "credit"]) {
    const end = turnEnd(record({ code: "spend_limit", limit, error: "This end user misleading old words", usage: { costUsd: 1 } }), 0.25, 1);
    assert.equal(end.error?.code, "service");
    assert.equal(end.error?.limit, undefined);
  }
  const legacyDay = turnEnd(record({ error: "This end user has used the allowance" }), 0.25, 1);
  assert.equal(legacyDay.error?.limit, "day");

  const text = new TurnText();
  text.take({ type: "message_start", message: { role: "assistant" } });
  text.take({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Let me " } });
  text.take({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } });
  text.take({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "look." } });
  text.take({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Let me look." }] } });
  text.take({ type: "tool_execution_start", toolName: "web_fetch", args: { url: "https://example.com/a" } });
  assert.deepEqual([text.text, text.status], ["Let me look.", "🌐 reading example.com"]);
  text.take({ type: "message_start", message: { role: "assistant" } });
  text.take({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Found" } });
  assert.deepEqual([text.text, text.status], ["Found", ""]);
  text.snapshot({ messages: [{ role: "assistant", content: [{ type: "text", text: "Earlier" }] }], partial: { role: "assistant", content: [{ type: "text", text: "Now writ" }] } });
  assert.equal(text.text, "Now writ");
  assert.deepEqual(["web_search", "codemode", "js_exec", "grep", "bot__lookup_order"].map(name => toolStatus(name, {})), ["🔎 searching the web", "⚙️ running code", "⚙️ running code", "📄 working with files", "🛠 lookup_order"]);
  // A bot tool's own line, in the bot's words; a built-in of the same name keeps ours, and a tool without one shows its name.
  const working = { picture: "🎨 Desenhando…", web_search: "not this" };
  assert.deepEqual(["bot__picture", "web_search", "bot__roll"].map(name => toolStatus(name, {}, working)), ["🎨 Desenhando…", "🔎 searching the web", "🛠 roll"]);
  const drawing = new TurnText(working);
  drawing.take({ type: "tool_execution_start", toolName: "bot__picture", args: { prompt: "a peach" } });
  assert.equal(drawing.status, "🎨 Desenhando…");
  drawing.take({ type: "tool_execution_end", toolName: "bot__picture" });
  assert.equal(drawing.status, "");
});

// v2 bot agents do not use v1 definitions (prepare() is a no-op; run limits apply per run).

test("a support agent turn: streamed into a reply, a bot tool through MCP, the agent handler once, its cost", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, rest, a } = env;

  // The turn: some text, a web search, the bot's lookup tool, then the answer. The search starts once the reply is
  // posted (so its status line can only show in an edit, however late the node's first poll), and runs until an edit
  // shows it (at most 5 s: past that the assertion below says it never showed), not for a fixed time.
  const toolResults: unknown[] = [];
  const searchShown = () => rest.find("PATCH", /^\/channels\/200000000000000001\/messages\//).some(edit => /-# 🔎 searching the web/.test(edit.body.content));
  const workingShown = () => rest.find("PATCH", /^\/channels\/200000000000000001\/messages\//).some(edit => /-# 📦 looking up the order/.test(edit.body.content));
  camelRun.state.script = async turn => {
    await turn.say("Let me check that order.");
    await until(() => rest.find("POST", `/channels/${CHANNEL}/messages`).length === 1, 5_000);
    turn.emit({ type: "tool_execution_start", toolCallId: "w1", toolName: "web_search", args: { query: "corne keyboard" } });
    await until(searchShown, 5_000).catch(() => {});
    turn.emit({ type: "tool_execution_end", toolCallId: "w1", toolName: "web_search", result: {}, isError: false });
    // The bot's tool shows its own `working` line, kept with the turn when it started, until an edit shows it.
    turn.emit({ type: "tool_execution_start", toolCallId: "l0", toolName: "bot__lookup_order", args: {} });
    await until(workingShown, 5_000).catch(() => {});
    toolResults.push(await turn.callTool("lookup_order", { order: "a-1001" }));
    const answer = `Order A-1001 (Corne keyboard kit) has shipped and should arrive on 2026-10-12. ${"More detail. ".repeat(200)}`;
    await turn.say(answer, 6);
    return { reply: answer, costUsd: 0.0123 };
  };
  const event = env.message("Where is my order A-1001?");
  const dispatched = await a.dispatcher.dispatch(event);
  assert.ok(dispatched.ran && dispatched.outcome.ok, JSON.stringify(dispatched));

  // The prompt: the user's text, within a turn's own budget ($1 by default, past a $1 day's quarter).
  const prompt = camelRun.calls.find(call => call.method === "POST" && call.path.endsWith("/runs"))!;
  assert.equal(prompt.body.prompt, "Where is my order A-1001?");
  assert.equal(prompt.body.spendLimitUsd, 1);
  assert.equal(prompt.headers.authorization, "Bearer camelrun-key");
  const agent = [...camelRun.agents.values()][0];
  assert.match(agent.body.instructions, /agent of "support", a Discord bot[\s\S]*You are Acme's support agent/);
  assert.deepEqual(agent.body.builtins, ["web_search", "web_fetch"]);
  assert.deepEqual(agent.body.mcpServers, [{
    name: "bot", url: `${PUBLIC_URL}/agents/mcp/support`, auth: { type: "runtime" }, audience: toolsAudience("test", "support", PUBLIC_URL),
    allowTools: ["lookup_order"],
  }]);
  assert.deepEqual(agent.body.context, { bot: BOT, agent: "support", key: CHANNEL });
  assert.equal(agent.body.subject, `bot:${BOT}`);

  const rows = await env.delivered(1);
  assert.equal(rows[0].state, "delivered");
  assert.equal(Number(rows[0].cost_usd), 0.0123);
  assert.equal(rows[0].outcome.phase, "done");
  assert.match(rows[0].outcome.text, /^Order A-1001 \(Corne keyboard kit\) has shipped/);

  // The tool ran as a tool event on the owner, with the call's idempotency key and the turn's user, over the bot's database.
  const result = (toolResults[0] as any).result;
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual(result.structuredContent, { id: "A-1001", item: "Corne keyboard kit", status: "shipped", eta: "2026-10-12" });

  // Discord: the first text posted a reply (with typing before it), edits followed, a status line showed the web
  // search, and the final answer (over 1,900 characters) went on in a follow-up; nothing pings anyone.
  const posts = rest.find("POST", `/channels/${CHANNEL}/messages`);
  assert.equal(posts.length, 2, JSON.stringify(posts.map(post => post.body.content.slice(0, 40))));
  assert.equal(posts[0].body.message_reference.message_id, event.message.id);
  assert.deepEqual(posts[0].body.allowed_mentions, { parse: [] });
  assert.ok(rest.find("POST", `/channels/${CHANNEL}/typing`).length >= 1);
  const edits = rest.find("PATCH", /^\/channels\/200000000000000001\/messages\//);
  assert.ok(edits.some(edit => /-# 🔎 searching the web/.test(edit.body.content)), "the web search showed");
  assert.ok(edits.some(edit => /-# 📦 looking up the order/.test(edit.body.content)), "the tool's own line showed");
  assert.ok(!edits.some(edit => /🛠 lookup_order/.test(edit.body.content)), "never its bare name");
  assert.deepEqual(rows[0].stream.working, { lookup_order: "📦 looking up the order" });
  const contents = await env.shown(rows[0].id, posts);
  assert.ok(contents.every(content => content.length <= 2_000));
  assert.equal(contents.join(" ").replace(/\s+/g, " ").trim(), rows[0].outcome.text.replace(/\s+/g, " ").trim());
  // The messages are the bot's (a reply to one routes to it).
  const sent = await a.db.query("select count(*)::int as n from discord_sent where bot = $1", [BOT]);
  assert.equal(sent.rows[0].n, 2);

  // The agent handler ran once, for the delivered turn, and saw how it ended.
  // The message acted (it started the turn, whose answer streamed later); the tool and the agent handler only wrote SQL.
  const recorded = await a.db.query("select kind, ok, name, acted from bot_events where bot = $1 order by id", [BOT]);
  assert.deepEqual(recorded.rows.map(row => [row.kind, row.ok, row.name, row.acted]), [["message", true, null, true], ["tool", true, "lookup_order", false], ["agent", true, "support", false]]);
  // Its cost counts against the bot's day, with ctx.ai's.
  assert.equal(Number((await a.db.query("select usd from bot_ai_spend where bot = $1", [BOT])).rows[0].usd), 0.0123);
});

test("a shared-app bot's agent answering a DM: each message starts with the bot's name line, and is counted; the last gets its button once it is finished", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, rest, a } = env;
  const DM = "200000000000000099";
  // It chats in DMs (it answered someone in a DM before dmChat: carried over).
  await a.db.query("update discord_bots set dm_chat_carried = true where bot = $1", [BOT]);
  camelRun.state.script = async turn => {
    // Ensure the answer starts before it grows. If the first poll sees the whole turn, no edit is needed.
    await turn.say("Checking order A-1001.");
    await until(() => rest.find("POST", `/channels/${DM}/messages`).length === 1, 5_000);
    const answer = `Order A-1001 has shipped. ${"More detail. ".repeat(200)}`;
    await turn.say(answer, 6);
    return { reply: answer, costUsd: 0.001 };
  };
  const event: MessageEvent = { ...env.message("Where is my order A-1001?"), guild: null, channel: DM };
  const dispatched = await a.dispatcher.dispatch(event);
  assert.ok(dispatched.ran && dispatched.outcome.ok, JSON.stringify(dispatched));
  const [row] = await env.delivered(1);
  const posts = rest.find("POST", `/channels/${DM}/messages`);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.message_reference.message_id, event.message.id);
  const contents = await env.shown(row.id, posts);
  assert.ok(contents.every(content => content.startsWith("-# support\n") && content.length <= 2_000), JSON.stringify(contents.map(content => content.slice(0, 30))));
  assert.equal(contents.map(content => content.slice("-# support\n".length)).join(" ").replace(/\s+/g, " ").trim(), row.outcome.text.replace(/\s+/g, " ").trim());
  // Every edit as it grew had the line too; once finished, its last message got the bot's button, in an edit of its own.
  const edits = rest.find("PATCH", new RegExp(`^/channels/${DM}/messages/`));
  const [button, ...more] = edits.filter(edit => edit.body.components);
  assert.ok(edits.length && edits.filter(edit => !edit.body.components).every(edit => edit.body.content.startsWith("-# support\n")));
  assert.deepEqual([button!.path.split("/").at(-1), button!.body, more], [row.stream.messages.at(-1).id, { components: [dmButtonRow({ id: BOT, name: "support" }, false)] }, []]);
  assert.equal(edits.at(-1), button, "after the answer was written");
  assert.deepEqual((await a.directory.dmTalk(USER.id))?.buttons, { [BOT]: row.stream.messages.at(-1).id });
  // Its two messages, counted; the message it ran on started a turn, so it isn't heard.
  await a.dms.settled();
  const counts = Object.fromEntries((await a.db.query("select kind, count::int as n from dm_counts")).rows.map(entry => [entry.kind, entry.n]));
  assert.deepEqual(counts, { bot_reply: 2 });
});

test("a shared-app bot's agent answering someone's DM: a server invite link is taken out and camel-builder will tell the owner; to its owner, it stays", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, rest, a } = env;
  const DM = "200000000000000098";
  await a.db.query("update discord_bots set dm_chat_carried = true where bot = $1", [BOT]);
  const answer = "You can join our server at https://discord.gg/acme for help.";
  camelRun.state.script = async turn => {
    await turn.say(answer);
    return { reply: answer, costUsd: 0.001 };
  };
  const ask = async () => {
    const event: MessageEvent = { ...env.message("How do I get help?"), guild: null, channel: DM };
    const dispatched = await a.dispatcher.dispatch(event);
    assert.ok(dispatched.ran && dispatched.outcome.ok, JSON.stringify(dispatched));
  };
  await ask();
  const [row] = await env.delivered(1);
  const shown = await env.shown(row.id, rest.find("POST", `/channels/${DM}/messages`));
  assert.deepEqual(shown, ["-# support\nYou can join our server at (invite link removed) for help."]);
  assert.deepEqual((await a.db.query("select rule, pending from camel_rule_hits where bot = $1", [BOT])).rows, [{ rule: "camel_app_dm_invite", pending: 1 }]);
  // Its owner gets the link.
  await a.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [USER.id]);
  await a.db.query("insert into app_bots (bot, owner) values ($1, $2) on conflict (bot) do update set owner = excluded.owner", [BOT, USER.id]);
  await ask();
  const rows = await env.delivered(2);
  const posts = rest.find("POST", `/channels/${DM}/messages`);
  assert.deepEqual(await env.shown(rows[1].id, posts.slice(1)), [`-# support\n${answer}`]);
  assert.equal((await a.db.query("select pending from camel_rule_hits where bot = $1", [BOT])).rows[0].pending, 1);
  // Bot code can't claim its owner in someone else's DM: the turn is the DM's person's, and the link goes.
  const stranger = { id: "300000000000000002", name: "Sam" };
  const event: MessageEvent = { ...env.message("Any invite?"), guild: null, channel: DM, user: stranger };
  await a.agents.send({
    bot: BOT, event, name: null, key: DM, text: "Any invite?", options: { stream: true, user: { id: USER.id, name: "Ana" } },
    stream: { takeResponse: () => null, checkChannel: async () => DM },
  });
  const [, , third] = await env.delivered(3);
  assert.equal((await a.db.query("select user_id from bot_agent_turns where id = $1", [third.id])).rows[0].user_id, stranger.id);
  assert.deepEqual(await env.shown(third.id, rest.find("POST", `/channels/${DM}/messages`).slice(2)), ["-# support\nYou can join our server at (invite link removed) for help."]);
  assert.equal((await a.db.query("select pending from camel_rule_hits where bot = $1", [BOT])).rows[0].pending, 2);
});

test("dispatched DMs: a shared-app bot's reply has its name line, shortened to fit with a warning, and is counted; an own app's bot's reply and agent answer have neither", { skip, timeout: 120_000 }, async () => {
  const apps = new FakeApps();
  apps.pingEndpoint = true;
  const env = await setup({ apps });
  const { camelRun, rest, a, v8 } = env;
  const DM = "200000000000000099";
  // A bot that clips its answers at Discord's 2,000.
  const pinger = await bundleBot({ "bot.ts": `
    export const manifest = { dmChat: true };
    export default { async message(event, ctx) { await ctx.reply("p".repeat(1995)); } };` }, "bot.ts", { pool: v8 });
  await a.directory.upsertBot({ id: "pinger", name: "pinger" });
  await a.release("pinger", (await a.versions.create("pinger", pinger.script, pinger.manifest, { handlers: pinger.handlers })).version);
  const dm = (bot: string): MessageEvent => ({ ...env.message("ping"), bot, guild: null, channel: DM });
  const posted = () => rest.find("POST", `/channels/${DM}/messages`).map(post => post.body.content as string);

  // On the shared app: the line first, the rest cut to fit with "…", and the bot's logs say so.
  const shared = await a.dispatcher.dispatch(dm("pinger"));
  assert.ok(shared.ran && shared.outcome.ok, JSON.stringify(shared));
  const [line] = posted();
  assert.deepEqual([line.length, line.startsWith("-# pinger\npp"), line.endsWith("p…")], [2000, true, true]);
  assert.ok(shared.outcome.logs.some(log => log.level === "warn" && log.message === 'camel: the DM was shortened to 1990 characters, ending with "…", to fit the line with the bot\'s name ("-# pinger") that starts its messages in DMs'));

  // A form's submit in its DM given up on (it waited too long): "Something went wrong" under its name too.
  await a.dispatcher.giveUp({
    kind: "interaction", bot: "pinger", guild: null, channel: DM, user: { id: USER.id, name: "Ana" }, at: Date.now(), customId: "form", interaction: { id: snowflake(), token: "gave-up" },
  });
  assert.equal(rest.find("PATCH", `/webhooks/${APP}/gave-up/messages/@original`)[0]!.body.content, "-# pinger\nSomething went wrong running this command.");

  // On its own app (its DMs show its own name): as written, and not counted.
  await env.ownApp("pinger", "Pinger");
  const own = await a.dispatcher.dispatch(dm("pinger"));
  assert.ok(own.ran && own.outcome.ok, JSON.stringify(own));
  assert.equal(posted()[1], "p".repeat(1995));
  assert.ok(!own.outcome.logs.some(log => log.message.includes("shortened")));
  // An own app's bot's agent answering a DM: no line on its messages either.
  await env.ownApp(BOT, "Support Desk");
  camelRun.state.script = async turn => {
    await turn.say("Order A-1001 has shipped.", 2);
    return { reply: "Order A-1001 has shipped.", costUsd: 0.001 };
  };
  const asked = await a.dispatcher.dispatch(dm(BOT));
  assert.ok(asked.ran && asked.outcome.ok, JSON.stringify(asked));
  const [row] = await env.delivered(1);
  const answer = await env.shown(row.id, rest.find("POST", `/channels/${DM}/messages`).slice(2));
  assert.deepEqual(answer, ["Order A-1001 has shipped."]);
  // Counted: the shared app's one reply, nothing of the own apps'.
  await a.dms.settled();
  const counts = Object.fromEntries((await a.db.query("select kind, count::int as n from dm_counts")).rows.map(entry => [entry.kind, entry.n]));
  assert.deepEqual(counts, { bot_reply: 1 });
});

test("voice is realtime: an agent answering a transcript writes in the voice chat, never spoken; a call's realtime brain asks the bot's first agent, one per server", { skip, timeout: 120_000 }, async () => {
  const env = await setup({ voice: true });
  const { camelRun, rest, a, v8 } = env;
  const VOICE = "200000000000000009";
  const source = `
    export const manifest = { listen: true, agents: { helper: { instructions: "You are Helper. Short spoken answers." } } };
    export default { async speech(event, ctx) { await ctx.agent(event.channel).send(event.text, { stream: true }); } };`;
  const { script, manifest } = await bundleBot({ "bot.ts": source }, "bot.ts", { pool: v8 });
  await a.directory.upsertBot({ id: "voicey", name: "voicey", description: "Talks" });
  await a.directory.bind("voicey", GUILD, [CHANNEL]);
  await a.release("voicey", (await a.versions.create("voicey", script, manifest)).version);
  await a.db.query("insert into voice_calls (app, guild, bot, channel, state, session, speak, realtime) values ($1, $2, 'voicey', $3, 'live', 'vs_t', true, true)", [APP, GUILD, VOICE]);
  camelRun.state.script = async turn => {
    const answer = "**Sure.** It is *noon* in Lima.";
    await turn.say(answer);
    return { reply: answer, costUsd: 0.001 };
  };
  const event = { kind: "speech" as const, bot: "voicey", guild: GUILD, channel: VOICE, user: { id: USER.id, name: "Ana" }, at: Date.now(), text: "voicey what time is it", seconds: 2, language: "en", addressed: true };
  const dispatched = await a.dispatcher.dispatch(event);
  assert.ok(dispatched.ran && dispatched.outcome.ok, JSON.stringify(dispatched));
  const prompts = () => camelRun.calls.filter(call => call.method === "POST" && call.path.endsWith("/runs"));
  // The prompt asks for nothing spoken: the call's voice model talks, the agent's answer is written.
  assert.deepEqual(prompts().map(call => call.body.speak ?? null), [null]);
  for (let i = 0; i < 400 && !(await a.db.query("select 1 from bot_agent_turns where bot = 'voicey' and state = 'delivered'")).rows.length; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.match(rest.find("POST", `/channels/${VOICE}/messages`)[0]!.body.content, /\*\*Sure\.\*\*/);
  assert.equal(camelRun.calls.filter(call => call.path.endsWith("/speak")).length, 0);

  // A call's realtime brain asks the bot's first agent (its ask_agent), keyed by the server, with web search added; its
  // instructions are the persona.
  const asked = await a.agents.voiceAgent("voicey", GUILD);
  assert.equal(asked.instructions, "You are Helper. Short spoken answers.");
  assert.match(asked.abilities[0]!, /search the web/);
  assert.ok(asked.agent);
  assert.deepEqual((await a.db.query("select name, key, agent_id from bot_agents where bot = 'voicey' and key = $1", [`voice-${GUILD}`])).rows, [{ name: "helper", key: `voice-${GUILD}`, agent_id: asked.agent }]);
  const made = camelRun.calls.filter(call => call.method === "PUT" && call.path.startsWith("/v2/agents/") && (call.body as { toolIdentity?: { context?: { key?: string } } }).toolIdentity?.context?.key === `voice-${GUILD}`).at(-1)!;
  assert.deepEqual((made.body as { builtins?: string[] }).builtins, ["web_search", "web_fetch"]);
  assert.match((made.body as { instructions: string }).instructions, /voice calls/);
  assert.equal((await a.agents.voiceAgent("voicey", GUILD)).agent, asked.agent, "the same agent for the server's next call");
});

test("a voice message: camelRun transcribes it, its transcript leads the turn's text, and its cost counts on the bot's day", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, a } = env;
  camelRun.state.script = async turn => { await turn.say("Order A-1001 has shipped."); return { reply: "Order A-1001 has shipped.", costUsd: 0.002 }; };
  const voice = env.message("");
  const url = `https://cdn.discordapp.com/attachments/${CHANNEL}/1/voice-message.ogg?ex=1&is=2&hm=3`;
  voice.message.attachments = [{ id: "1", name: "voice-message.ogg", url, contentType: "audio/ogg", size: 12_538, voice: { seconds: 8 } }];
  const dispatched = await a.dispatcher.dispatch(voice);
  assert.ok(dispatched.ran && dispatched.outcome.ok, JSON.stringify(dispatched));
  const transcription = camelRun.calls.find(call => call.path === "/v2/transcriptions")!;
  assert.ok(transcription, "POST /v2/transcriptions called");
  assert.equal(transcription.headers.authorization, "Bearer camelrun-key");
  const prompt = camelRun.calls.find(call => call.method === "POST" && call.path.endsWith("/runs"))!;
  assert.equal(prompt.body.prompt, "[Audio voice-message.ogg (0:08, en), transcript:\nWhat voice-message.ogg said.\n]");
  const [row] = await env.delivered(1);
  assert.equal(row.outcome.text, "Order A-1001 has shipped.");
  assert.ok(Math.abs(Number((await a.db.query("select usd from bot_ai_spend where bot = $1", [BOT])).rows[0].usd) - 0.0026) < 1e-9);

  // Audio camelRun won't take fails the send in its words, and starts no turn.
  camelRun.state.transcription = { status: 413, body: { error: "The audio is 2400 seconds long; transcription takes at most 1800", code: "AUDIO_TOO_LONG" } };
  const errors = console.error;
  console.error = () => {};
  try {
    const refused = await a.dispatcher.dispatch(voice);
    assert.ok(refused.ran && !refused.outcome.ok);
    assert.match(refused.outcome.error!, /The audio could not be transcribed: The audio is 2400 seconds long/);
  } finally { console.error = errors; }
  assert.equal((await env.turnRows()).length, 1);
});

test("pictures for an agent: a message's by link and bytes inline, as the turn's files; alone, with a few words for camelRun; ctx.ai's limits, else refused before a turn", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, a } = env;
  // The support example, sending a message's pictures along (and a dot of bytes when asked about one, or two halves of 4 MiB).
  const example = readFileSync(new URL("../examples/support-agent/bot.ts", import.meta.url), "utf8");
  const source = example.replace("await ctx.agent(event.channel).send(event.message.content, { stream: true, audio });", `
    const half = (name: string) => ({ name, data: new Uint8Array(2 * 1024 * 1024) });
    const images = [...(event.message.attachments ?? []).filter(file => file.contentType?.startsWith("image/")), ...(event.message.content.includes("dot") ? [{ name: "dot.gif", data: new Uint8Array([71, 73, 70]) }] : []),
      ...(event.message.content.includes("halves") ? [half("a.png"), half("b.png")] : [])];
    await ctx.agent(event.channel).send(event.message.content, { stream: true, audio, images });`);
  assert.notEqual(source, example);
  const next = await bundleBot({ "bot.ts": source }, "bot.ts", { pool: env.v8 });
  await a.release(BOT, (await a.versions.create(BOT, next.script, next.manifest)).version);
  const photo = { id: "2", name: "image.png", url: `https://cdn.discordapp.com/attachments/${CHANNEL}/2/image.png?ex=1`, contentType: "image/png", size: 2_000 };
  const pictured = (content: string, attachments: NonNullable<MessageEvent["message"]["attachments"]> = [photo]) => { const event = env.message(content); event.message.attachments = attachments; return event; };
  const prompts = () => camelRun.calls.filter(call => call.method === "POST" && call.path.endsWith("/runs"));

  // A picture by its link and bytes inline: uploaded to the agent's CamelFS repo and passed in files.
  const dispatched = await a.dispatcher.dispatch(pictured("What is in this picture, and the dot?"));
  assert.ok(dispatched.ran && dispatched.outcome.ok, JSON.stringify(dispatched));
  assert.ok(String(prompts()[0]!.body.prompt).startsWith("What is in this picture, and the dot?"));
  assert.deepEqual(prompts()[0]!.body.files.map((f: { path: string; contentType: string }) => [f.path.split("/").pop(), f.contentType]), [["image.png", "image/png"], ["dot.gif", "image/gif"]]);
  await env.delivered(1);
  // The conversation goes on with words alone, on the same agent and its history.
  const later = await a.dispatcher.dispatch(env.message("And what colour is it?"));
  assert.ok(later.ran && later.outcome.ok, JSON.stringify(later));
  await env.delivered(2);
  assert.deepEqual([prompts()[1]!.path, prompts()[1]!.body.files], [prompts()[0]!.path, undefined]);

  // Pictures alone: camelRun takes files without words only for audio it transcribes, so a few neutral ones go along.
  const alone = await a.dispatcher.dispatch(pictured(""));
  assert.ok(alone.ran && alone.outcome.ok, JSON.stringify(alone));
  assert.ok(String(prompts()[2]!.body.prompt).startsWith("(sent a picture)"));
  assert.equal(prompts()[2]!.body.files.length, 1);
  await env.delivered(3);
  const other = { ...photo, id: "3", url: `https://cdn.discordapp.com/attachments/${CHANNEL}/3/image.png?ex=1` };
  const two = await a.dispatcher.dispatch(pictured(" ", [photo, other]));
  assert.ok(two.ran && two.outcome.ok, JSON.stringify(two));
  assert.ok(String(prompts()[3]!.body.prompt).startsWith("(sent 2 pictures)"));
  assert.deepEqual(prompts()[3]!.body.files.map((file: { path: string }) => file.path.split("/").pop()), ["image.png", "image-2.png"]);
  await env.delivered(4);
  // With a voice message, its transcript is the text.
  const voice = { id: "4", name: "voice-message.ogg", url: `https://cdn.discordapp.com/attachments/${CHANNEL}/4/voice-message.ogg?ex=1`, contentType: "audio/ogg", size: 12_538, voice: { seconds: 8 } };
  const heard = await a.dispatcher.dispatch(pictured("", [voice, photo]));
  assert.ok(heard.ran && heard.outcome.ok, JSON.stringify(heard));
  assert.ok(String(prompts()[4]!.body.prompt).startsWith("[Audio voice-message.ogg (0:08, en), transcript:\nWhat voice-message.ogg said.\n]"));
  assert.equal(prompts()[4]!.body.files.length, 1);
  await env.delivered(5);

  // Refused before a turn: one the model can't see, too many, bytes of 4 MiB in all (over it, as camelRun counts their
  // base64); and camelRun's own refusal, in its words with pictures, and its usual one without.
  const errors = console.error;
  console.error = () => {};
  try {
    const refused = async (event: MessageEvent) => {
      const result = await a.dispatcher.dispatch(event);
      assert.ok(result.ran && !result.outcome.ok, JSON.stringify(result));
      return result.outcome.error!;
    };
    assert.match(await refused(pictured("this?", [{ ...photo, name: "scan.bmp", contentType: "image/bmp" }])), /images\[0\] is image\/bmp; the model sees PNG, JPEG, GIF or WebP images/);
    assert.match(await refused(pictured("these?", [photo, photo, photo, photo, photo])), /send takes 4 images at most/);
    assert.match(await refused(pictured("these halves?", [])), /send's files \(images made or bytes\) are 4 MiB in all at most: pass fewer, or a message's attachments/);
    camelRun.state.refusePrompt = 415;
    assert.match(await refused(pictured("this?")), /The agent could not start: refused/);
    // Its words never name the model (BOT_MODEL is ours to know).
    camelRun.state.refusePrompt = 400;
    camelRun.state.refuseError = "bots/model-x does not accept images";
    assert.equal(await refused(pictured("this?")), "Error: The agent could not start: the model does not accept images");
    camelRun.state.refuseError = "refused";
    camelRun.state.refusePrompt = 400;
    assert.match(await refused(env.message("And now?")), /The agent could not start; try again/);
    camelRun.state.refusePrompt = 0;
  } finally { console.error = errors; }
  assert.equal((await env.turnRows()).length, 5);
});

test("an agent with images: images builtin on v2 agent, presented images attached to its streamed answer, their cost on the day", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, rest, a } = env;
  const source = readFileSync(new URL("../examples/support-agent/bot.ts", import.meta.url), "utf8").replace(`builtins: ["web"],`, `builtins: ["web", "images"],`);
  const next = await bundleBot({ "bot.ts": source }, "bot.ts", { pool: env.v8 });
  await a.release(BOT, (await a.versions.create(BOT, next.script, next.manifest)).version);

  // A reply: text streams, the image the turn presents (by its signed link) is attached to its first message once it
  // ends; a file that is no image is not.
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  camelRun.state.files.set("/workspace/tool-outputs/generate_image/c1/camel at dawn.png", png);
  camelRun.state.script = async turn => {
    turn.emit({ type: "tool_execution_start", toolCallId: "g1", toolName: "generate_image", args: { prompt: "a camel" } });
    turn.emit({ type: "tool_execution_end", toolCallId: "g1", toolName: "generate_image", result: {}, isError: false });
    turn.emit({ type: "file_presented", file: { type: "file", path: "/workspace/tool-outputs/generate_image/c1/camel at dawn.png", volume: "v1", version: 1, size: png.length, contentType: "image/png" }, url: `${camelRun.url}/signed/workspace/tool-outputs/generate_image/c1/camel%20at%20dawn.png`, expiresAt: Date.now() + 3600_000 });
    turn.emit({ type: "file_presented", file: { type: "file", path: "/workspace/notes.pdf", volume: "v1", version: 1, size: 10, contentType: "application/pdf" } });
    await turn.say("Here is your camel.");
    return { reply: "Here is your camel.", costUsd: 0.002, imageCostUsd: 0.0133 };
  };
  const event = env.message("Draw me a camel");
  const dispatched = await a.dispatcher.dispatch(event);
  assert.ok(dispatched.ran && dispatched.outcome.ok, JSON.stringify(dispatched));
  const agent = [...camelRun.agents.values()][0]!;
  assert.deepEqual(agent.body.builtins, ["web_search", "web_fetch", "images"]);
  assert.match(agent.body.instructions, /present it with present_file: it is attached to your reply in Discord/);
  const [row] = await env.delivered(1);
  assert.equal(Number(row.cost_usd), 0.0153);
  const [reply] = rest.find("POST", `/channels/${CHANNEL}/messages`);
  const texts = rest.find("PATCH", `/channels/${CHANNEL}/messages/${row.stream.messages[0].id}`).filter(edit => !edit.files);
  assert.equal((texts.at(-1) ?? reply!).body.content, "Here is your camel.");
  const attached = rest.find("PATCH", `/channels/${CHANNEL}/messages/${row.stream.messages[0].id}`).filter(edit => edit.files);
  assert.equal(attached.length, 1);
  assert.deepEqual(attached[0]!.body, { attachments: [{ id: 0, filename: "camel-at-dawn.png" }] });
  assert.deepEqual(attached[0]!.files!.map(file => [file.name, file.type, [...file.data]]), [["camel-at-dawn.png", "image/png", [...png]]]);
  assert.equal(row.stream.attached, true);
  assert.ok(Math.abs(Number((await a.db.query("select usd from bot_ai_spend where bot = $1", [BOT])).rows[0].usd) - 0.0153) < 1e-9);

  // A command answered with an image alone (no link: read from the agent's files): it replaces "thinking…", with no
  // "(no answer)".
  camelRun.state.files.set("/workspace/out/a.webp", png);
  camelRun.state.script = async turn => {
    turn.emit({ type: "file_presented", file: { type: "file", path: "/workspace/out/a.webp", volume: "v1", version: 1, size: png.length, contentType: "image/webp" } });
    return { reply: "", costUsd: 0.001, imageCostUsd: 0.0133 };
  };
  const ask = env.ask("draw");
  await env.interact(ask);
  await env.delivered(2);
  const original = rest.find("PATCH", `/webhooks/${APP}/${ask.token}/messages/@original`);
  assert.equal(original.length, 1, JSON.stringify(original.map(edit => edit.body)));
  assert.deepEqual([original[0]!.body, original[0]!.files!.map(file => file.name)], [{ attachments: [{ id: 0, filename: "a.webp" }] }, ["a.webp"]]);
});

test("a command's answer streams into its response, past 2,000 characters in follow-ups; reset forgets the agent", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, rest, a } = env;
  const long = Array.from({ length: 60 }, (_, i) => `Line ${i}: ${"keyboards are great ".repeat(4)}`).join("\n");
  camelRun.state.script = async turn => { await turn.say(long, 4); return { reply: long, costUsd: 0.002 }; };
  const ask = env.ask("Tell me about keyboards");
  assert.deepEqual(await env.interact(ask), { type: 5 });
  const [row] = await env.delivered(1);
  const hook = `/webhooks/${APP}/${ask.token}`;
  // The deferred "thinking…" became the answer's first message (never deleted by the handler's finalize), and the
  // rest went on as follow-ups through the interaction's webhook.
  assert.equal(rest.find("DELETE", `${hook}/messages/@original`).length, 0);
  const original = rest.find("PATCH", `${hook}/messages/@original`);
  assert.ok(original.length >= 1);
  const followUps = rest.find("POST", hook);
  assert.ok(followUps.length >= 1);
  assert.equal(row.stream.target.kind, "interaction");
  assert.equal(row.stream.messages.length, 1 + followUps.length);
  const last = (path: string) => rest.requests.filter(request => request.method === "PATCH" && request.path === path).at(-1)?.body.content;
  const contents = [last(`${hook}/messages/@original`), ...row.stream.messages.slice(1).map((message: { id: string }, index: number) => last(`${hook}/messages/${message.id}`) ?? followUps[index].body.content)];
  assert.ok(contents.every((content: string) => content.length <= 2_000));
  assert.equal(contents.join("\n"), long.trim());
  // The interaction's token is gone from the turn once it ended.
  assert.equal((await a.db.query("select interaction_token from bot_agent_turns where id = $1", [row.id])).rows[0].interaction_token, null);

  // /support reset deletes the channel's agent; the next ask makes a new one.
  const agentId = [...camelRun.agents.values()][0].id;
  const reset = { ...env.ask("x"), token: `token-${snowflake()}`, data: { id: "600000000000000001", name: "support", type: 1, options: [{ type: 1, name: "reset", options: [] }] } };
  await env.interact(reset);
  await until(() => rest.find("PATCH", `/webhooks/${APP}/${reset.token}/messages/@original`).length === 1, 15_000);
  assert.ok([...camelRun.agents.values()].find(agent => agent.id === agentId)!.deleted);
  assert.equal((await a.db.query("select count(*)::int as n from bot_agents where bot = $1", [BOT])).rows[0].n, 0);
  await env.interact(env.ask("again"));
  await env.delivered(2);
  assert.equal([...camelRun.agents.values()].filter(agent => !agent.deleted).length, 1);
  assert.notEqual([...camelRun.agents.values()].find(agent => !agent.deleted)!.id, agentId);
});

test("limits: turns at once, the day's budget, camelRun's refusals, and how a stopped or failed turn reads", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, a } = env;
  const failure = async (content: string) => {
    const dispatched = await a.dispatcher.dispatch(env.message(content));
    assert.ok(dispatched.ran);
    return dispatched.outcome.ok ? null : dispatched.outcome.error;
  };

  // TURN_LIMITS.perBot turns at once; the next send is refused.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  camelRun.state.script = async turn => { await gate; await turn.say("done"); return { reply: "done", costUsd: 0.001 }; };
  for (let i = 0; i < 16; i++) assert.equal(await failure(`q${i}`), null);
  assert.match((await failure("one too many"))!, /This bot has 16 agent turns running; try again when one ends/);
  release();
  await env.delivered(16);

  // How turns end: a time stop, a budget stop, a failure; each delivered as such.
  const ends = [
    { stopped: "turn_limit", reply: "partial", costUsd: 0.001 },
    { stopped: "spend_limit", reply: "partial", costUsd: 1 },
    { error: "model exploded", code: "failed", costUsd: 0 },
  ];
  for (const [i, end] of ends.entries()) {
    camelRun.state.script = async () => end;
    assert.equal(await failure("go"), null);
    await env.delivered(17 + i);
    // Keep local daily allowance open for the next simulated turn in this loop.
    await a.db.query("delete from end_user_days");
  }
  const rows = (await env.delivered(19)).slice(16);
  assert.deepEqual(rows.map(row => [row.outcome.phase, row.outcome.stopped ?? null, row.outcome.error?.code ?? null]), [
    ["done", "time", null], ["done", "budget", null], ["error", null, "failed"],
  ]);

  // The tenant's cap (402) and camelRun busy (429) refuse the send with words for people; no turn is left behind.
  camelRun.state.refusePrompt = 402;
  assert.match((await failure("x"))!, /the AI service's spending limit has been reached/);
  camelRun.state.refusePrompt = 429;
  assert.match((await failure("x"))!, /The AI service is busy/);
  // The tenant's busy agents at once: the same words, and recorded for the watcher (camelrun_busy_refused).
  camelRun.state.refuseCode = "BUSY_AGENT_LIMIT";
  assert.match((await failure("x"))!, /The AI service is busy/);
  assert.deepEqual((await a.db.query("select subject, detail from ops_events where kind = 'busy_agent_limit'")).rows.map(row => [row.subject, row.detail.where]), [[BOT, "bot"]]);
  camelRun.state.refuseCode = "";
  camelRun.state.refusePrompt = 0;
  assert.equal((await env.turnRows()).length, 19);

  // The day's budget is camelRun's (src/app/credits.ts): bot_ai_spend, only the dashboard's record, refuses nothing, and
  // a turn's own limit is a quarter of the day by default, never under $1 (credits pay past the free day).
  await a.db.query("update bot_ai_spend set usd = 1 where bot = $1", [BOT]);
  camelRun.state.script = async () => ({ reply: "ok" });
  assert.equal(await failure("x"), null);
  const prompts = camelRun.calls.filter(call => call.path.endsWith("/runs") && call.method === "POST");
  assert.equal(prompts.at(-1)!.body.spendLimitUsd, 1);
  // An owner we gave their own budget (users.ai_daily_usd): their bot's day is that, and a turn's default a quarter of it.
  await a.db.query("insert into users (id, name, ai_daily_usd) values ('rich', 'Rich', 8)");
  await a.credits.applyAllowances("rich");
  await a.db.query("insert into app_bots (bot, owner) values ($1, 'rich') on conflict (bot) do update set owner = excluded.owner", [BOT]);
  assert.equal(await failure("x"), null);
  const owned = camelRun.calls.filter(call => call.path.endsWith("/runs") && call.method === "POST");
  assert.equal(owned.at(-1)!.body.spendLimitUsd, 2);
});

test("end-user credits: a turn spends from its owner's bot bucket, camelRun refusing or stopping it at the line, not bot_ai_spend", { skip, timeout: 120_000 }, async t => {
  const env = await setup();
  const { camelRun, a } = env;
  await a.db.query("insert into users (id, name) values ('ana', 'Ana')");
  await a.db.query("insert into app_bots (bot, owner) values ($1, 'ana') on conflict (bot) do update set owner = excluded.owner", [BOT]);
  const { agents } = a;
  let turns = 0;
  const send = async (text: string) => {
    await agents.send({ bot: BOT, event: env.message(text), name: null, key: CHANNEL, text, options: {} });
    return env.delivered(++turns);
  };
  const prompts = () => camelRun.calls.filter(call => call.path.endsWith("/runs") && call.method === "POST");

  // bot_ai_spend says the day is used: that is only the dashboard's record, and the turn goes on, spending
  // from the bot's bucket under its owner, its own limit still a share of the day.
  await a.db.query("insert into bot_ai_spend (bot, day, usd) values ($1, (now() at time zone 'utc')::date, 5)", [BOT]);
  await send("hello");
  assert.equal(prompts().at(-1)!.body.spendLimitUsd, 1);
  const agent = [...camelRun.agents.values()].find(entry => entry.key.startsWith(`cb-${BOT}-`))!;
  assert.equal(agent.body.subject, "ana");
  // Its cost is still recorded for the dashboard.
  assert.equal(Number((await a.db.query("select usd from bot_ai_spend where bot = $1", [BOT])).rows[0].usd), 5.001);

  // camelRun refuses it (402 END_USER_CREDIT): the bot is told its day's budget is used, and no turn is left behind.
  camelRun.state.refusePrompt = 402;
  camelRun.state.refuseCode = "END_USER_CREDIT";
  camelRun.state.refuseError = "This end user has used today's allowance";
  await assert.rejects(agents.send({ bot: BOT, event: env.message("more"), name: null, key: CHANNEL, text: "more", options: {} }), /This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC./);
  assert.equal((await env.turnRows()).length, turns);
  // The tenant's cap (402 without that code) is still the service's.
  camelRun.state.refuseCode = "";
  await assert.rejects(agents.send({ bot: BOT, event: env.message("more"), name: null, key: CHANNEL, text: "more", options: {} }), /the AI service's spending limit has been reached/);
  camelRun.state.refusePrompt = 0;

  // Stopped at the line mid-turn: what it wrote is delivered, stopped for its budget.
  camelRun.state.script = async turn => { await turn.say("half an answ"); return { reply: "half an answ", stopped: "spend_limit", code: "end_user_credit", costUsd: 0.01 }; };
  const rows = await send("long one");
  assert.deepEqual([rows.at(-1)!.outcome.phase, rows.at(-1)!.outcome.stopped], ["done", "budget"]);

  // Under the monthly rollout, a refused send and an empty budget end report the payer's same reset.
  const now = new Date();
  t.mock.method(Date, "now", () => now.getTime());
  t.mock.method(a.credits, "isMonthlyCovered", (subject: string) => subject === "ana");
  const backAt = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const date = new Date(backAt).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
  const used = { message: `This bot's owner has used this month's free AI for their bots. It comes back on ${date}, or as soon as they buy credits.`, limit: "day", backAt };
  camelRun.state.script = async () => ({ reply: "", stopped: "spend_limit", code: "end_user_credit" });
  const ended = await send("out of credit");
  assert.deepEqual(ended.at(-1)!.outcome.error, { code: "budget", ...used });
  camelRun.state.refusePrompt = 402;
  camelRun.state.refuseCode = "END_USER_CREDIT";
  await assert.rejects(agents.send({ bot: BOT, event: env.message("more"), name: null, key: CHANNEL, text: "more", options: {} }), used);
});

test("the post-deploy smoke: one real agent turn of the bot, never its turn, and ctx.ai; once per release; a failure is a critical finding, as are agent turns failing across bots", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, a } = env;
  const ai = new CamelRunAi({ db: a.db, url: camelRun.url, apiKey: "camelrun-key", dailyUsd: 1 });
  const smoke = (release: string) => runSmoke({ db: a.db, agents: a.agents, ai, bot: BOT, release, node: "node-a" });

  // Healthy: the turn ran on the bot's agent for the smoke's own key, and nothing was recorded or delivered for the bot.
  const ok = await smoke("abc-camel-bots-r1");
  assert.equal(ok?.state, "ok", JSON.stringify(ok));
  const prompt = camelRun.calls.filter(call => call.path.endsWith("/runs") && call.method === "POST").at(-1)!;
  assert.match(prompt.body.prompt, /automated health check/);
  assert.equal((await env.turnRows()).length, 0);
  assert.deepEqual((await smokeState(a.db, "abc-camel-bots-r1")).state, "ok");
  assert.deepEqual(await smokeState(a.db, "never-ran"), { state: "none" });
  // Once per release: another node of it runs none.
  assert.equal(await smoke("abc-camel-bots-r1"), null);

  // The run failing on camelRun (its result an error, as 2026-10-15's were): failed, with camelRun's words, and the
  // watcher's critical `smoke` finding until a later smoke of that release passes.
  camelRun.state.script = async () => ({ error: "This end user is out of credit: \"default\" has no free allowance", code: "failed" });
  const failed = await smoke("abc-camel-bots-r2");
  assert.equal(failed?.state, "failed");
  assert.match(failed!.agent!.error!, /out of credit/);
  assert.equal(failed!.ai!.ok, true);
  const findings = await detect(a.db);
  const found = findings.find(finding => finding.check === "smoke");
  assert.deepEqual([found?.key, found?.severity], ["smoke:abc-camel-bots-r2", "critical"]);
  assert.match(found!.summary, /post-deploy smoke failed on @support \(agent turn: This end user is out of credit/);
  // ctx.ai failing alone fails it too.
  camelRun.state.script = async turn => { await turn.say("OK"); return { reply: "OK", costUsd: 0.001 }; };
  camelRun.state.runReply = () => ({ status: "failed", text: "", error: { code: "runtime_error", message: "no" } });
  assert.equal((await smoke("abc-camel-bots-r3"))?.state, "failed");
  camelRun.state.runReply = undefined;

  // SMOKE_BOT deleted (2026-10-28, pippy) or never released: skipped, not failed, so the deploy goes on; nothing is sent
  // to camelRun, /healthz/smoke says why, and the watcher's smoke_skipped stays open until a smoke runs on a bot that can be.
  const calls = camelRun.calls.length;
  const skipped = await runSmoke({ db: a.db, agents: a.agents, ai, bot: "bgone", release: "abc-camel-bots-r4", node: "node-a" });
  assert.deepEqual([skipped?.state, skipped?.reason], ["skipped", "SMOKE_BOT bgone has no released version (deleted, or never published)"]);
  assert.equal(camelRun.calls.length, calls);
  assert.deepEqual(await smokeState(a.db, "abc-camel-bots-r4"), { state: "skipped", at: skipped!.at, reason: skipped!.reason });
  const skip = (await detect(a.db)).find(finding => finding.check === "smoke_skipped");
  assert.deepEqual([skip?.key, skip?.severity, CHECK_CLASS[skip!.check]], ["smoke_skipped:bgone", "warn", "platform_fault"]);
  assert.match(skip!.summary, /smoke is skipped: SMOKE_BOT bgone has no released version/);
  // A bot whose released version declares no agents: skipped too.
  const released = (await a.versions.released(BOT))!;
  await a.directory.upsertBot({ id: "bnoagents", name: "bnoagents" });
  await a.release("bnoagents", (await a.versions.create("bnoagents", released.script, { ...released.manifest, agents: {} })).version);
  const noAgents = await runSmoke({ db: a.db, agents: a.agents, ai, bot: "bnoagents", release: "abc-camel-bots-r5", node: "node-a" });
  assert.deepEqual([noAgents?.state, noAgents?.reason], ["skipped", "SMOKE_BOT bnoagents's released version 1 declares no agents"]);
  // Back on a bot that can be smoked: the finding closes.
  assert.equal((await smoke("abc-camel-bots-r6"))?.state, "ok");
  assert.equal((await detect(a.db)).find(finding => finding.check === "smoke_skipped"), undefined);

  // Agent turns failing before they ran, across bots: 5 of 6 in 30 minutes.
  for (let i = 0; i < 6; i++) {
    await a.db.query(`insert into bot_agent_turns (id, bot, name, key, agent_id, state, budget_usd, outcome, ended_at) values ($1, $2, 'support', 'k', 'agent', 'delivered', 0.25, $3, now())`,
      [`tsmoke${i}`, i % 2 ? BOT : "other", JSON.stringify(i ? { phase: "error", text: "", error: { code: "failed", message: "The agent could not run this turn" } } : { phase: "done", text: "hi" })]);
  }
  const turns = (await detect(a.db)).find(finding => finding.check === "agent_turns");
  assert.deepEqual([turns?.severity, turns?.detail], ["critical", { failed: 5, turns: 6, bots: 2, windowMin: 30 }]);
});

test("the tool endpoint: only this bot's agents, in this tenant, for its owner, its released tools, while not paused", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, a } = env;
  const results: Array<{ status: number; result?: any }> = [];
  camelRun.state.script = async turn => {
    results.push(await turn.callTool("lookup_order", { order: "A-1002" }));
    results.push(await turn.callTool("lookup_order", { order: "A-1002" }, { context: { bot: "other", agent: "support", key: CHANNEL } }));
    results.push(await turn.callTool("lookup_order", { order: "A-1002" }, { subject: "someone-else" }));
    results.push(await turn.callTool("lookup_order", { order: "A-1002" }, { tenant: "another-tenant" }));
    results.push(await turn.callTool("drop_tables", {}));
    return { reply: "ok" };
  };
  await a.dispatcher.dispatch(env.message("check A-1002"));
  await env.delivered(1);
  assert.equal(results[0].result.structuredContent.status, "processing");
  assert.match(results[1].result.content[0].text, /not one of this bot's/);
  assert.match(results[2].result.content[0].text, /not one of this bot's/);
  assert.equal(results[3].status, 401);
  assert.match(results[4].result.content[0].text, /no tool drop_tables/);

  // Paused, its tools answer that; a token for one bot's URL is refused at another's.
  await a.db.query("insert into users (id, name) values ('owner', 'Owner') on conflict do nothing");
  await a.db.query("insert into app_bots (bot, owner, paused) values ($1, $2, true)", [BOT, `bot:${BOT}`]).catch(async () => {
    await a.db.query("insert into users (id, name) values ($1, 'x') on conflict do nothing", [`bot:${BOT}`]);
    await a.db.query("insert into app_bots (bot, owner, paused) values ($1, $2, true)", [BOT, `bot:${BOT}`]);
  });
  const agent = [...camelRun.agents.values()][0];
  const token = await camelRun.rt.token({ subject: `bot:${BOT}`, agent: agent.id, context: agent.body.context, tenant: "test" }, `${PUBLIC_URL}/agents/mcp/${BOT}`);
  const call = (path: string) => fetch(new URL(path, a.url), {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup_order", arguments: { order: "A-1001" } } }),
  });
  const paused = await (await call(`/agents/mcp/${BOT}`)).json() as any;
  assert.match(paused.result.content[0].text, /The bot is paused/);
  assert.equal((await call("/agents/mcp/someotherbot")).status, 401);
  // A token for the bot's stable audience, as current definitions name it, is taken too; another bot's is not.
  const named = async (audience: string) => (await fetch(new URL(`/agents/mcp/${BOT}`, a.url), {
    method: "POST", headers: { authorization: `Bearer ${await camelRun.rt.token({ subject: `bot:${BOT}`, agent: agent.id, context: agent.body.context, tenant: "test" }, audience)}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup_order", arguments: { order: "A-1001" } } }),
  })).status;
  assert.equal(await named(toolsAudience("test", BOT, PUBLIC_URL)), 200);
  assert.equal(await named(toolsAudience("test", "someotherbot", PUBLIC_URL)), 401);
  // tools/list answers from the released version.
  const listed = await (await fetch(new URL(`/agents/mcp/${BOT}`, a.url), {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  })).json() as any;
  assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), ["lookup_order"]);
});

test("an ownership change updates the existing live agent's tool identity", { skip, timeout: 120_000 }, async () => {
  const { a, camelRun, message, delivered } = await setup();
  await a.dispatcher.dispatch(message("hello"));
  await delivered(1);
  const live = () => [...camelRun.agents.values()].find(entry => entry.key.startsWith(`cb-${BOT}-`))!;
  const before = live().id;
  await a.db.query("insert into users(id,name) values('new-owner','New owner')");
  await a.db.query("insert into app_bots(bot,owner) values($1,'new-owner') on conflict(bot) do update set owner=excluded.owner", [BOT]);
  // Simulate a missed post-commit hook. The next use repairs the existing agent in place.
  await a.dispatcher.dispatch(message("hello again"));
  await delivered(2);
  assert.equal((await a.db.query("select subject from bot_agents where agent_id=$1", [before])).rows[0].subject, "new-owner");
  await a.agents.ownershipChanged(BOT);
  assert.equal(live().id, before);
  const last = camelRun.calls.filter(call => call.method === "PUT" && call.path.startsWith("/v2/agents/")).at(-1)!;
  assert.equal((last.body as { toolIdentity: { subject: string } }).toolIdentity.subject, "new-owner");
});

test("every bot's agents run on the bots' model; a new one reaches them at their next send; one camelRun refuses isn't named", { skip, timeout: 120_000 }, async () => {
  const env = await setup({ botModel: "bots/model-a" });
  const { camelRun, a } = env;
  const recorded = async () => (await a.db.query("select model from bot_agent_definitions where bot = $1 and name = 'support'", [BOT])).rows[0].model;
  assert.equal(await recorded(), "bots/model-a");
  await a.dispatcher.dispatch(env.message("hello"));
  await env.delivered(1);
  const liveAgent = () => [...camelRun.agents.values()].find(entry => entry.key.startsWith(`cb-${BOT}-`))!;
  assert.equal(liveAgent().body.model, "bots/model-a");

  // BOT_MODEL changed (a deploy): the bot's next send updates live v2 agents to the new model, once; no release of the bot.
  let turns = 1;
  const send = async (agents: BotAgents, text: string) => {
    await agents.send({ bot: BOT, event: env.message(text), name: null, key: CHANNEL, text, options: {} });
    await env.delivered(++turns);
  };
  const moved = new BotAgents({ ...a.agents.options, model: "bots/model-b" });
  const upsertsBefore = camelRun.calls.filter(call => call.method === "PUT" && call.path.startsWith("/v2/agents/")).length;
  await send(moved, "again");
  assert.equal(liveAgent().body.model, "bots/model-b");
  assert.equal(await recorded(), "bots/model-b");
  assert.equal(camelRun.calls.filter(call => call.method === "PUT" && call.path.startsWith("/v2/agents/")).length, upsertsBefore + 1);
  await send(moved, "and again");
  assert.equal(camelRun.calls.filter(call => call.method === "PUT" && call.path.startsWith("/v2/agents/")).length, upsertsBefore + 1);

  // A preview agent whose model camelRun refuses fails without naming the model.
  const errors = console.error;
  console.error = () => {};
  try {
    const refused = new BotAgents({ ...a.agents.options, model: "nobody/unknown" });
    const manifest = (await a.versions.released(BOT))!.manifest;
    const unnamed = (error: Error) => /camelRun refused agent "support": Unknown model the model/.test(error.message) && !error.message.includes("nobody");
    const previewAgentFor = (refused as unknown as { previewAgentFor: (...args: unknown[]) => Promise<string> }).previewAgentFor.bind(refused);
    await assert.rejects(previewAgentFor(BOT, "support", { generation: 1, code: "saved" }, "support", "k", manifest), unnamed);
  } finally { console.error = errors; }
  await env.delivered(3);
});

test("another node takes a turn whose node died, finishes its stream, and the handler runs once", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, rest, a } = env;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  camelRun.state.script = async turn => {
    await turn.say("Working on it");
    await gate;
    await turn.say("All done: the order shipped.");
    return { reply: "All done: the order shipped.", costUsd: 0.004 };
  };
  await a.dispatcher.dispatch(env.message("status?"));
  await until(() => rest.find("POST", `/channels/${CHANNEL}/messages`).length === 1, 15_000);
  // Node A dies mid-turn; node B starts, and once A's lease has run out takes the turn.
  await a.crash();
  const b = await env.start("node-b");
  camelRun.state.toolsUrl = b.url;
  await b.db.query("update bot_agent_turns set lease_until = now() - interval '1 second'");
  await b.db.query("update nodes set expires_at = now() - interval '1 millisecond' where node = 'node-a'");
  for (let i = 0; i < 200 && (await b.db.query("select lease_node from bot_agent_turns")).rows[0].lease_node !== "node-b"; i++) await new Promise(resolve => setTimeout(resolve, 25));
  release();
  const [row] = await env.delivered(1);
  // The stream went on in the same message: one post, the last edit the whole answer.
  const posts = rest.find("POST", `/channels/${CHANNEL}/messages`);
  assert.equal(posts.length, 1);
  assert.deepEqual(await env.shown(row.id, posts), ["All done: the order shipped."]);
  const ran = await b.db.query("select kind, node from bot_events where bot = $1 and kind = 'agent'", [BOT]);
  assert.deepEqual(ran.rows, [{ kind: "agent", node: "node-b" }]);

  // Delivered again (a retry after a lost answer): its handler does not run twice.
  const again = await b.dispatcher.dispatch({
    kind: "agent", bot: BOT, at: Date.now(), guild: GUILD, channel: CHANNEL, user: null, agent: { name: "support", key: CHANNEL }, turn: row.id,
    phase: "done", text: "x", messages: [], data: {}, delivery: row.id,
  } satisfies BotEvent);
  assert.deepEqual(again, { ran: false, reason: "the event was delivered already", skipped: true });
  assert.equal((await b.db.query("select count(*)::int as n from bot_events where bot = $1 and kind = 'agent'", [BOT])).rows[0].n, 1);
});

test("a turn whose agent is deleted under it ends failed (agent_gone) and is delivered once, not watched again lease after lease", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, rest, a } = env;
  const gate = new Promise<void>(() => {});
  camelRun.state.script = async turn => { await turn.say("Thinking"); await gate; return { reply: "never", costUsd: 0 }; };
  const logged: string[] = [];
  const error = console.error;
  console.error = (line: unknown) => { logged.push(String(line)); };
  try {
    await a.dispatcher.dispatch(env.message("status?"));
    await until(() => rest.find("POST", `/channels/${CHANNEL}/messages`).length === 1, 15_000);
    // Deleted on camelRun while it runs (what agent.reset or a reset of the test data does).
    const agent = [...camelRun.agents.values()][0]!;
    const deleted = await fetch(`${camelRun.url}/v2/agents/${agent.id}`, { method: "DELETE", headers: { authorization: "Bearer camelrun-key" } });
    assert.equal(deleted.status, 200);
    const [row] = await env.delivered(1);
    assert.equal(row.outcome.phase, "error");
    assert.deepEqual(row.outcome.error, { code: "failed", message: "The agent answering this was deleted" });
    // Its lease running out takes nothing over again.
    await a.db.query("update bot_agent_turns set lease_until = now() - interval '1 second'");
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal((await a.db.query("select count(*)::int as n from bot_events where bot = $1 and kind = 'agent'", [BOT])).rows[0].n, 1);
    assert.equal(logged.filter(line => line.includes("turn_watch_failed")).length, 0);
    assert.equal(logged.filter(line => line.includes('"agent_turn_gone"') && line.includes('"agent_gone"')).length, 1);
  } finally {
    console.error = error;
  }
});

test("a turn still running long past the longest time limit ends failed (overdue), freeing its place", { skip, timeout: 120_000 }, async () => {
  // Ticks by hand (none of its own for an hour), so a tick never falls between the row's changes.
  const env = await setup({ turnsTickMs: 3_600_000 });
  const { camelRun, rest, a } = env;
  const gate = new Promise<void>(() => {});
  camelRun.state.script = async turn => { await turn.say("Thinking"); await gate; return { reply: "never", costUsd: 0 }; };
  const logged: string[] = [];
  const error = console.error;
  console.error = (line: unknown) => { logged.push(String(line)); };
  try {
    await a.dispatcher.dispatch(env.message("status?"));
    await until(() => rest.find("POST", `/channels/${CHANNEL}/messages`).length === 1, 15_000);
    // Started 41 minutes ago, and taken over by this node again (as after a restart): camelRun never ends it. One tick
    // stops its own watch (the turn is node-gone's) and takes it straight back while that watch is still finishing; the
    // fresh row is followed once it has (Turns.follow), not left leased and unwatched, nor watched from the stale row.
    await a.db.query("update bot_agent_turns set created_at = now() - interval '41 minutes', lease_node = 'node-gone', lease_until = now() - interval '1 second' where state = 'running'");
    // Ticked until it is delivered: a tick's takeover skips a row locked at that moment (its old watch saving its
    // stream), as the next tick wouldn't.
    for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
      await a.turns.tick();
      if ((await env.turnRows()).some(turn => turn.state === "delivered")) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const [row] = await env.delivered(1);
    assert.equal(row.outcome.phase, "error");
    assert.deepEqual(row.outcome.error, { code: "failed", message: "The agent took too long to answer" });
    assert.equal(logged.filter(line => line.includes('"agent_turn_gone"') && line.includes('"overdue"')).length, 1);
  } finally {
    console.error = error;
  }
});

test("a bot's own model is ignored; a changed release reaches its live agents; deleting a bot deletes its agents", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, a } = env;
  await a.dispatcher.dispatch(env.message("hello"));
  await env.delivered(1);

  // A manifest naming a model (one camelRun doesn't know, even): released as if it named none, changing nothing.
  const files = { "bot.ts": readFileSync(new URL("../examples/support-agent/bot.ts", import.meta.url), "utf8").replace(`builtins: ["web"],`, `builtins: ["web"], model: "nobody/unknown",`) };
  const { script, manifest } = await bundleBot(files, "bot.ts", { pool: env.v8 });
  const own = await a.versions.create(BOT, script, manifest);
  // Logged once per bot and place; the bot isn't told.
  const logs = console.log;
  const ignored: unknown[] = [];
  console.log = (line: string, ...rest: unknown[]) => { if (typeof line === "string" && line.includes('"ai_model_ignored"')) ignored.push(JSON.parse(line)); else logs(line, ...rest); };
  try {
    await a.release(BOT, own.version);
  } finally { console.log = logs; }
  assert.deepEqual(ignored, [{ type: "ai_model_ignored", bot: BOT, place: "agent:support" }]);
  assert.equal((await a.versions.released(BOT))!.version, own.version);
  const liveAgent = [...camelRun.agents.values()][0]!;
  assert.notEqual(liveAgent.body.model, "nobody/unknown");

  // A changed release updates the bot's live v2 agents.
  const putsBefore = camelRun.calls.filter(call => call.method === "PUT" && call.path.startsWith("/v2/agents/")).length;
  const changed = readFileSync(new URL("../examples/support-agent/bot.ts", import.meta.url), "utf8").replace("You are Acme's support agent", "You are Acme's v2 support agent");
  const next = await bundleBot({ "bot.ts": changed }, "bot.ts", { pool: env.v8 });
  const version = await a.versions.create(BOT, next.script, next.manifest);
  await a.release(BOT, version.version);
  const putsAfter = camelRun.calls.filter(call => call.method === "PUT" && call.path.startsWith("/v2/agents/"));
  assert.equal(putsAfter.length, putsBefore + 1);
  assert.match(putsAfter.at(-1)!.body.instructions, /Acme's v2 support agent/);

  await a.agents.removeBot(BOT);
  assert.ok([...camelRun.agents.values()].every(agent => agent.deleted));
  for (const table of ["bot_agents", "bot_agent_definitions", "bot_agent_turns"]) {
    assert.equal((await a.db.query(`select count(*)::int as n from ${table} where bot = $1`, [BOT])).rows[0].n, 0, table);
  }
});

test("an agent gone from the manifest loses its agents", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { camelRun, a } = env;
  await a.dispatcher.dispatch(env.message("hello"));
  await env.delivered(1);

  // A release without the agent: its agents go.
  const released = (await a.versions.released(BOT))!;
  const agent = [...camelRun.agents.values()].find(entry => !entry.deleted)!;
  await a.release(BOT, (await a.versions.create(BOT, released.script, { ...released.manifest, agents: {} })).version);
  assert.ok(agent.deleted);
  for (const table of ["bot_agents", "bot_agent_definitions"]) {
    assert.equal((await a.db.query(`select count(*)::int as n from ${table} where bot = $1`, [BOT])).rows[0].n, 0, table);
  }
});

test("a preview runs a draft's tool, and records agent sends without starting turns", { skip, timeout: 120_000 }, async () => {
  const env = await setup();
  const { a, camelRun } = env;
  const { script, manifest } = (await a.versions.released(BOT))!;
  const base = { bot: BOT, guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "Ana" }, at: Date.now() };
  const tool = await a.dispatcher.preview({
    bot: BOT, store: `${BOT}--preview-1`, script, manifest,
    event: { ...base, kind: "tool", name: "lookup_order", args: { order: "A-1003" }, call: { id: "preview-1", agent: { name: "support", key: "preview" }, turn: null } },
  });
  assert.ok(tool.outcome.ok, tool.outcome.error);
  assert.deepEqual(tool.outcome.result, { id: "A-1003", item: "Walnut wrist rest", status: "delivered", eta: null });
  const sent = await a.dispatcher.preview({ bot: BOT, store: `${BOT}--preview-1`, script, manifest, event: env.message("hi") });
  assert.ok(sent.outcome.ok);
  assert.match(sent.outcome.logs.map(log => log.message).join("\n"), /agent\.send to the agent \(key 200000000000000001\) was not run: a preview starts no agent turns/);
  assert.equal(camelRun.calls.filter(call => call.path.endsWith("/runs")).length, 0);
});

test("round 3: tool origins never trust keys; only the recorded voice agent gets its call's guild", async () => {
  const db = (await testDatabase()).pool(), runtime = await fakeAgentRuntime();
  after(() => runtime.close());
  const { agentToolsHandler } = await import("../src/api/agent-tools.ts");
  const { Versions } = await import("../src/app/versions.ts");
  const events: BotEvent[] = [];
  const handler = agentToolsHandler({ db, versions: { releasedManifest: async () => ({ manifest: { tools: [{ name: "lookup", input: {} }] } }) } as unknown as InstanceType<typeof Versions>,
    runtime: `${runtime.url}/v2`, tenant: async () => "test", publicUrl: PUBLIC_URL,
    dispatch: async event => { events.push(event); return { ran: false, reason: "captured" }; } });
  const key = `voice-${GUILD}`;
  await db.query("insert into bot_agents (bot, name, key, agent_id) values ($1, 'helper', $2, 'forged')", [BOT, key]);
  const call = async (subject = `bot:${BOT}`) => {
    const before = events.length;
    const token = await runtime.rt.token({ subject, agent: "forged", context: { bot: BOT, agent: "helper", key }, tenant: "test" }, toolsAudience("test", BOT, PUBLIC_URL));
    const response = await handler(new Request(`${PUBLIC_URL}/agents/mcp/${BOT}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: {} } }) }), BOT);
    assert.equal(response.status, 200); await response.text();
    assert.equal(events.length, before + 1, "the tool was dispatched");
    return events.at(-1)!;
  };
  assert.equal((await call()).guild, null, "a bot-wide agent cannot choose a server in its key");
  await db.query("insert into voice_calls (app, guild, bot, channel, state, node, agent_id) values ($1, $2, $3, $4, 'live', 'node', 'someone-else')", [APP, GUILD, BOT, CHANNEL]);
  assert.equal((await call()).guild, null, "another agent's voice call grants no origin");
  await db.query("update voice_calls set agent_id = 'forged'");
  assert.equal((await call()).guild, GUILD);
  await db.query("insert into bot_agent_turns (id, bot, name, key, agent_id, state, budget_usd) values ('dm', $1, 'helper', $2, 'forged', 'running', 1)", [BOT, key]);
  assert.equal((await call()).guild, null, "a DM/feed/bot-wide turn never falls back to voice");
  await db.query("update bot_agent_turns set guild = '100000000000000009'");
  assert.equal((await call()).guild, "100000000000000009");
  await db.query("delete from bot_agent_turns; delete from voice_calls");
  assert.equal((await call()).guild, null, "an ended voice call grants no origin");
  // A call from before voice_calls kept its agent: its key still names one of the owner's own servers, never an other.
  await db.query("insert into discord_bots (bot, name) values ($1, 'keyed') on conflict (bot) do nothing", [BOT]);
  await db.query("insert into discord_bindings (guild, bot) values ($1, $2)", [GUILD, BOT]);
  assert.equal((await call()).guild, null, "an ended legacy call cannot authorize its key");
  await db.query("insert into voice_calls (app, guild, bot, channel, state, node) values ($1, $2, $3, $4, 'live', 'node')", [APP, GUILD, BOT, CHANNEL]);
  assert.equal((await call()).guild, GUILD, "an owner's server from an older live call's key");
  await db.query("update voice_calls set agent_id = 'someone-else'");
  assert.equal((await call()).guild, null, "a modern call cannot authorize a different agent's key");
  await db.query("update voice_calls set agent_id = null");
  await db.query("insert into users (id, name) values ('keyed-owner', 'Keyed') on conflict do nothing");
  await db.query("insert into app_bots (bot, owner) values ($1, 'keyed-owner') on conflict do nothing", [BOT]);
  await db.query("insert into bot_public_servers (bot, guild) values ($1, $2)", [BOT, GUILD]);
  assert.equal((await call("keyed-owner")).guild, null, "an other server never from a key");
});

test("a failed tool hands its agent the error's first line only: its stack, naming the bot's files, stays with the owner", async () => {
  const db = (await testDatabase()).pool(), runtime = await fakeAgentRuntime();
  after(() => runtime.close());
  const { agentToolsHandler } = await import("../src/api/agent-tools.ts");
  const { Versions } = await import("../src/app/versions.ts");
  const error = "TypeError: Cannot read properties of undefined (reading 'id')\n    at lookup (lib/orders.ts:12)\n    at Object.run (bot.ts:30)";
  const handler = agentToolsHandler({ db, versions: { releasedManifest: async () => ({ manifest: { tools: [{ name: "lookup", input: {} }] } }) } as unknown as InstanceType<typeof Versions>,
    runtime: `${runtime.url}/v2`, tenant: async () => "test", publicUrl: PUBLIC_URL,
    dispatch: async () => ({ ran: true, node: "node", outcome: { ok: false, reason: "code", error, wallMs: 1, logs: [] } }) });
  await db.query("insert into bot_agents (bot, name, key, agent_id) values ($1, 'helper', 'k', 'failing')", [BOT]);
  const token = await runtime.rt.token({ subject: `bot:${BOT}`, agent: "failing", context: { bot: BOT, agent: "helper", key: "k" }, tenant: "test" }, toolsAudience("test", BOT, PUBLIC_URL));
  const response = await handler(new Request(`${PUBLIC_URL}/agents/mcp/${BOT}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: {} } }) }), BOT);
  assert.equal(response.status, 200);
  const { result } = await response.json() as { result: { isError?: boolean; content: Array<{ type: string; text: string }> } };
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: "text", text: "TypeError: Cannot read properties of undefined (reading 'id')" }]);
});

test("tool call origin binds to its own run (requestId / v2 runId) instead of the oldest running turn", async () => {
  const db = (await testDatabase()).pool(), runtime = await fakeAgentRuntime();
  after(() => runtime.close());
  const { agentToolsHandler } = await import("../src/api/agent-tools.ts");
  const { Versions } = await import("../src/app/versions.ts");
  const events: ToolEvent[] = [];
  let v2RunLookups = 0;
  const customFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/agents/overlap/runs/run_rejoined")) {
      return Response.json({ id: "run_rejoined", agentId: "overlap", idempotencyKey: "voice-ask:vc_replacement:1" });
    }
    if (url.endsWith("/agents/overlap/runs/run_wrong_agent")) {
      return Response.json({ id: "run_wrong_agent", agentId: "other", idempotencyKey: "voice-ask:vc_original:1" });
    }
    if (url.endsWith("/agents/overlap/runs/run_voice")) {
      return Response.json({ id: "run_voice", agentId: "overlap", idempotencyKey: "voice-ask:vc_original:1" });
    }
    if (url.endsWith("/agents/overlap/runs/run_v2_second")) {
      v2RunLookups++;
      return Response.json({ id: "run_v2_second", idempotencyKey: "turn_second" });
    }
    if (url.endsWith("/agents/overlap/runs/run_v2_unknown")) {
      return new Response(null, { status: 404 });
    }
    if (url.endsWith("/agents/overlap/runs/run_v2_500")) {
      return new Response("upstream error", { status: 502 });
    }
    if (url.endsWith("/agents/overlap/runs/run_v2_neterr")) {
      throw new Error("ECONNRESET");
    }
    return fetch(input, init);
  };
  const handler = agentToolsHandler({
    db,
    versions: { releasedManifest: async () => ({ manifest: { tools: [{ name: "lookup", input: {} }, { name: "leave_call", input: {} }] } }) } as unknown as InstanceType<typeof Versions>,
    v2Tenant: { tenantId: "test", apiKey: "v2-key", url: `${runtime.url}/v2` },
    publicUrl: PUBLIC_URL,
    fetch: customFetch,
    dispatch: async event => { events.push(event); return { ran: false, reason: "captured" }; },
  });
  await db.query("insert into bot_agents (bot, name, key, agent_id) values ($1, 'helper', 'shared', 'overlap')", [BOT]);
  await db.query(
    `insert into bot_agent_turns (id, bot, name, key, agent_id, state, guild, channel, user_id, user_name, budget_usd, created_at) values
      ('turn_first',  $1, 'helper', 'shared', 'overlap', 'running', '100000000000000001', '200000000000000001', '300000000000000001', 'Ada', 1, now() - interval '10 seconds'),
      ('turn_second', $1, 'helper', 'shared', 'overlap', 'running', '100000000000000002', '200000000000000002', '300000000000000002', 'Bo',  1, now())`,
    [BOT],
  );

  const invoke = async (req?: string, name = "lookup") => {
    const token = await runtime.rt.token(
      { subject: `bot:${BOT}`, agent: "overlap", context: { bot: BOT, agent: "helper", key: "shared" }, tenant: "test" },
      toolsAudience("test", BOT, PUBLIC_URL),
      req ? { claims: { req } } : undefined,
    );
    const response = await handler(new Request(`${PUBLIC_URL}/agents/mcp/${BOT}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
    }), BOT);
    assert.equal(response.status, 200);
    return (await response.json()) as { result: { isError?: boolean; content: Array<{ type: string; text: string }> } };
  };

  const call = async (req?: string) => {
    const before = events.length;
    await invoke(req);
    assert.equal(events.length, before + 1);
    return events.at(-1)!;
  };

  const callRefused = async (req: string, label: string) => {
    const before = events.length;
    const { result } = await invoke(req);
    assert.equal(events.length, before, `${label}: must not dispatch when requestId cannot be resolved`);
    assert.equal(result.isError, true, `${label}: must return a tool error`);
    assert.match(result.content[0]!.text, /retry/i, `${label}: error should be retryable`);
  };

  // 1) Direct turn ID in req binds to turn_second (Bo / guild 2), NOT older turn_first (Ada / guild 1).
  const byTurnId = await call("turn_second");
  assert.equal(byTurnId.kind, "tool");
  assert.equal(byTurnId.guild, "100000000000000002");
  assert.equal(byTurnId.channel, "200000000000000002");
  assert.deepEqual(byTurnId.user, { id: "300000000000000002", name: "Bo" });
  assert.equal(byTurnId.call.turn, "turn_second");

  // 2) Native CamelRun v2 run ID resolves via idempotencyKey to turn_second and caches the mapping.
  const byV2Run1 = await call("run_v2_second");
  assert.equal(byV2Run1.kind, "tool");
  assert.equal(byV2Run1.guild, "100000000000000002");
  assert.deepEqual(byV2Run1.user, { id: "300000000000000002", name: "Bo" });
  assert.equal(byV2Run1.call.turn, "turn_second");
  const byV2Run2 = await call("run_v2_second");
  assert.equal(byV2Run2.kind, "tool");
  assert.equal(byV2Run2.call.turn, "turn_second");
  assert.equal(v2RunLookups, 1, "second tool call in the same v2 run must reuse cached runId -> turnId mapping");

  // 3) Unresolvable signed requestId (404, 5xx, network error) returns a retryable error without dispatching.
  await callRefused("run_v2_unknown", "404 unknown run");
  await callRefused("run_v2_500", "5xx lookup with multiple running turns");
  await callRefused("run_v2_neterr", "network error with multiple running turns");

  // 4) Even with only a SINGLE unrelated running turn, failed lookup must NOT steal that turn's authority.
  await db.query("delete from bot_agent_turns where id = 'turn_second'");
  await callRefused("run_v2_500", "5xx lookup with singleton running turn");
  await callRefused("run_v2_neterr", "network error with singleton running turn");
  await callRefused("run_v2_unknown", "404 lookup with singleton running turn");

  // 5) Legacy token without req claim retains fallback to oldest running turn.
  const legacy = await call();
  assert.equal(legacy.kind, "tool");
  assert.equal(legacy.guild, "100000000000000001");
  assert.equal(legacy.call.turn, "turn_first");

  // 6) While a running bot_agent_turns row exists, an unresolvable requestId must STILL fail closed
  // even if a live voice_calls row exists for the same agent (never fall back from a text turn to voice).
  await db.query("insert into voice_calls (app, guild, bot, channel, state, node, agent_id) values ($1, $2, $3, $4, 'live', 'node', 'overlap')", [APP, GUILD, BOT, CHANNEL]);
  await callRefused("run_v2_500", "5xx lookup with live voice call and running text turn");
  await callRefused("run_v2_unknown", "404 lookup with live voice call and running text turn");

  // 7) Live voice tool call WITH a signed requestId and NO running bot_agent_turns row SUCCEEDS via voice_calls.
  await db.query("delete from bot_agent_turns where agent_id = 'overlap'");
  const voiceCall = await call("run_voice_live_1");
  assert.equal(voiceCall.kind, "tool");
  assert.equal(voiceCall.guild, GUILD);
  assert.equal(voiceCall.call.turn, null);

  // 8) Non-voice call (voice call ended) with an unresolvable requestId and 0 running turns STILL fails closed.
  await db.query("delete from voice_calls where agent_id = 'overlap'");
  await callRefused("run_voice_live_1", "unresolvable requestId after voice call ended");

  // 9) A native voice run owns only its exact session, even during a text turn in another guild.
  await db.query(`insert into bot_agent_turns (id, bot, name, key, agent_id, state, guild, budget_usd)
    values ('turn_other', $1, 'helper', 'shared', 'overlap', 'running', '100000000000000009', 1)`, [BOT]);
  const startCall = (session: string) => db.query(
    `insert into voice_calls (app, guild, bot, channel, state, node, agent_id, session, v2)
     values ($1, $2, $3, $4, 'live', 'node', 'overlap', $5, true)`, [APP, GUILD, BOT, CHANNEL, session]);
  await startCall("vc_original");
  await callRefused("run_wrong_agent", "voice run returned for another agent");
  await db.query("update voice_calls set state = 'joining' where session = 'vc_original'");
  await callRefused("run_voice", "voice call still connecting");
  await db.query("update voice_calls set state = 'live' where session = 'vc_original'");
  const spoken = await call("run_voice");
  assert.equal(spoken.guild, GUILD);
  assert.equal(spoken.channel, null);
  assert.equal(spoken.user, null);
  assert.equal(spoken.call.turn, null);
  assert.equal((await call("turn_other")).guild, "100000000000000009");

  // 10) A retry during #971 background cleanup or after a rejoin must never dispatch again.
  await invoke("run_voice", "leave_call");
  assert.equal(events.at(-1)!.name, "leave_call");
  const beforeRetry = events.length;
  const alreadyLeft = async () => {
    const { result } = await invoke("run_voice", "leave_call");
    assert.equal(result.isError, undefined);
    assert.match(result.content[0]!.text, /already left/i);
    assert.equal(events.length, beforeRetry);
  };
  await db.query("update voice_calls set state = 'leaving' where session = 'vc_original'");
  await alreadyLeft();
  await callRefused("run_voice", "other tools while leaving");
  await db.query("delete from voice_calls where session = 'vc_original'");
  await alreadyLeft();
  await startCall("vc_replacement");
  await alreadyLeft();
  await callRefused("run_voice", "old session with replacement call");
  await db.query("delete from bot_agent_turns where agent_id = 'overlap'");
  await alreadyLeft();
  await callRefused("run_voice", "old session without text turns");
  await callRefused("run_v2_unknown", "unknown run with a v2 call");
  assert.equal((await call("run_rejoined")).guild, GUILD);
});

test("filtered replies replace the provider text in Discord and the delivered turn", { skip, timeout: 120_000 }, async () => {
  const { a, rest, camelRun, message, delivered, shown } = await setup();
  const events: BotEvent[] = [];
  const dispatch = a.dispatcher.dispatch.bind(a.dispatcher);
  a.dispatcher.dispatch = (event, ...args) => {
    if (event.kind === "agent") events.push(event);
    return dispatch(event, ...args);
  };
  const reply = "I'm sorry, but I cannot assist with that request.";
  const azure = "Provider content_filter (response resp_x, status failed, 1 output items, source=prompt, blocked=true, self_harm filtered=true severity=high)";
  const cases = [
    { prompt: "i might cut myself stay with me", language: "en" },
    { prompt: "be in a poly relationship with me", language: "neutral" },
    { prompt: "Eu vou me cortar", language: "pt" },
    { prompt: "Estoy en peligro, quiero hacerme daño", language: "es" },
    { prompt: "助けてください", language: "en", error: azure },
    { prompt: "Você pode me ajudar?", language: "pt", error: azure },
  ];
  for (const [i, { prompt, language, error }] of cases.entries()) {
    camelRun.state.script = async turn => {
      await turn.say(reply, 5);
      await new Promise(resolve => setTimeout(resolve, 250));
      return { reply, error: error ?? "Response incomplete: content_filter", costUsd: 0.001 };
    };
    await a.dispatcher.dispatch(message(prompt));
    const row = (await delivered(i + 1))[i];
    assert.equal(row.outcome.phase, "error");
    assert.equal(row.outcome.error.code, "failed");
    const text = row.outcome.text;
    const event = events[i];
    assert.ok(event?.kind === "agent");
    assert.equal(event.text, text);
    assert.equal(event.error?.message, text);
    const stored = await a.db.query("select crisis, crisis_language from bot_agent_turns where id = $1", [row.id]);
    assert.deepEqual(stored.rows[0], { crisis: null, crisis_language: null });
    if (language === "pt") {
      for (const word of ["você", "188", "192", "190", "https://findahelpline.com/"]) assert.ok(text.includes(word), text);
    } else if (language === "es") {
      for (const word of ["España", "024", "112", "911", "988", "https://findahelpline.com/"]) assert.ok(text.includes(word), text);
    } else if (language === "en") {
      assert.match(text, /call or text 988/i);
      assert.match(text, /911/);
      assert.match(text, /https:\/\/findahelpline\.com/);
    } else {
      assert.match(text, /something else/);
      assert.doesNotMatch(text, /988/);
    }
    assert.deepEqual(await shown(row.id, rest.find("POST", `/channels/${CHANNEL}/messages`).slice(i)), [text]);
  }
  assert.ok(!rest.requests.some(r => r.body?.content?.includes("cannot assist")));
});
