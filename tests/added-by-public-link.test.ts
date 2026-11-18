// ctx.addedByPublicLink: true when the event's server is one someone else added the bot to with its public link (a
// bot_public_servers row), false in its owner's servers, with no server, and for a bot with no other servers. On a
// node's dispatcher with v8-exec, Postgres and Discord faked at REST, for events and page calls; then the template rig's
// knob for it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { pageEvent, type PageViewer } from "../src/app/page-calls.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { BotEvent, EventOutcome, MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { TemplateRig } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const OWNER = "300000000000000001", STRANGER = "300000000000000002";
// The owner's server, and a server someone else added the bot to with its link.
const OWN = "100000000000000001", LINKED = "100000000000000002";
const OWN_CHANNEL = "200000000000000001", LINKED_CHANNEL = "200000000000000002", DM_CHANNEL = "200000000000000009";

// Reads the fact in a message, a page read and a page method, and checks it is a read-only boolean.
const READS = `
  export const manifest = { storage: "server" };
  export const ui = {
    data: { fact: { async run(_args, ctx) { return ctx.addedByPublicLink; } } },
    methods: { fact: { input: { type: "object", properties: {} }, async run(_args, ctx) { return ctx.addedByPublicLink; } } },
  };
  export default {
    async message(event, ctx) {
      if (typeof ctx.addedByPublicLink !== "boolean" || Reflect.set(ctx, "addedByPublicLink", !ctx.addedByPublicLink)) throw new Error("ctx.addedByPublicLink must be a read-only boolean");
      ctx.log("fact " + ctx.addedByPublicLink);
    },
  };
`;
// Never names it: what it does is the same wherever it is.
const IGNORES = `
  export const manifest = { storage: "server" };
  export const ui = { data: { count: { async run(_args, ctx) { return (await ctx.kv.get("count")) ?? 0; } } } };
  export default {
    async message(event, ctx) {
      await ctx.kv.set("count", ((await ctx.kv.get("count")) ?? 0) + 1);
      ctx.log("heard " + event.message.content);
    },
  };
`;

async function setup() {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 2 });
  const node: BotsNode = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false },
  });
  after(async () => { await node.crash().catch(() => {}); v8.close(); await rest.stop(); });
  await node.db.query("insert into users (id, name) values ($1, 'Ana')", [OWNER]);
  // linked and ignores: in the owner's server and one added with their link; plain: in both, neither added with a link.
  for (const [bot, code, others] of [["linked", READS, true], ["plain", READS, false], ["ignores", IGNORES, true]] as const) {
    const { script, manifest } = await bundleBot({ "bot.ts": code }, "bot.ts", { pool: v8 });
    await node.directory.upsertBot({ id: bot, name: bot, description: "Reads where it is" });
    await node.db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, OWNER]);
    await node.directory.bind(bot, OWN, [OWN_CHANNEL]);
    await node.directory.bind(bot, LINKED, [LINKED_CHANNEL]);
    await node.release(bot, (await node.versions.create(bot, script, manifest)).version);
    if (others) await node.db.query("insert into bot_public_servers (bot, guild, added_by, added_by_name) values ($1, $2, $3, 'Bo')", [bot, LINKED, STRANGER]);
  }
  const message = (bot: string, guild: string | null, content = "hi"): MessageEvent => ({
    kind: "message", bot, guild, channel: guild === OWN ? OWN_CHANNEL : guild === LINKED ? LINKED_CHANNEL : DM_CHANNEL,
    user: { id: STRANGER, name: "bo" }, at: Date.now(), message: { id: snowflake(), content, mentionsBot: true }, delivery: `inbox:${snowflake()}`,
  });
  const viewer = (guild: string): PageViewer => ({ user: { id: OWNER, name: "ana" }, rights: "owner", guild: { id: guild, name: guild === OWN ? "Cafe" : "Elsewhere" }, surface: "web", preview: false });
  const page = (bot: string, op: "data" | "method", name: string, guild: string) => pageEvent({ bot, op, name, args: {}, callId: `fact-${snowflake()}` }, viewer(guild));
  const outcome = async (event: BotEvent, run: (event: BotEvent) => Promise<unknown> = event => node.dispatcher.dispatch(event)) => {
    const done = await run(event) as { ran: boolean; outcome?: EventOutcome };
    assert.equal(done.ran, true, JSON.stringify(done));
    assert.equal(done.outcome!.ok, true, JSON.stringify(done.outcome));
    return done.outcome!;
  };
  /** What the bot logged that was its own: "fact true", "fact false", "heard hi". */
  const said = (ran: EventOutcome) => ran.logs.filter(line => !line.message.startsWith("camel:")).map(line => line.message);
  return { node, message, page, outcome, said };
}

test("ctx.addedByPublicLink: true in a server added with the bot's link, false in its owner's, in a DM and for a bot with no other servers, in events and page calls", { skip, timeout: 120_000 }, async () => {
  const { node, message, page, outcome, said } = await setup();
  const fact = async (bot: string, guild: string | null) => ({
    message: said(await outcome(message(bot, guild))),
    ...(guild ? {
      data: (await outcome(page(bot, "data", "fact", guild))).result,
      method: (await outcome(page(bot, "method", "fact", guild))).result,
    } : {}),
  });
  assert.deepEqual(await fact("linked", LINKED), { message: ["fact true"], data: true, method: true });
  assert.deepEqual(await fact("linked", OWN), { message: ["fact false"], data: false, method: false });
  assert.deepEqual(await fact("linked", null), { message: ["fact false"] });
  // The same server, for a bot nobody added there with a link; and its own server.
  assert.deepEqual(await fact("plain", LINKED), { message: ["fact false"], data: false, method: false });
  assert.deepEqual(await fact("plain", OWN), { message: ["fact false"], data: false, method: false });

  // Read for each event: once the server is removed from the bot's other servers, it is false there.
  await node.db.query("delete from bot_public_servers where bot = 'linked'");
  assert.deepEqual(await fact("linked", LINKED), { message: ["fact false"], data: false, method: false });
  await node.db.query("insert into bot_public_servers (bot, guild) values ('linked', $1)", [LINKED]);
  assert.deepEqual(await fact("linked", LINKED), { message: ["fact true"], data: true, method: true });

  // The team's block, checked again in the event's turn by the same read, still wins there and only there.
  await node.db.query(`insert into bot_public_links (bot, code, "on", blocked_at, blocked_by, made_by) values ('linked', 'linkedcode', false, now(), 'team', $1)`, [OWNER]);
  const inTurn = (event: BotEvent) => (node.dispatcher as unknown as { runHere(event: BotEvent): Promise<unknown> }).runHere(event);
  assert.deepEqual(await inTurn(message("linked", LINKED)), { ran: false, reason: "the team blocked this bot in other servers", skipped: true });
  assert.deepEqual(await inTurn(page("linked", "data", "fact", LINKED)), { ran: false, reason: "the team blocked this bot in other servers", skipped: true });
  assert.deepEqual(said(await outcome(message("linked", OWN), inTurn)), ["fact false"]);
  assert.equal((await outcome(page("linked", "method", "fact", OWN), inTurn)).result, false);
});

test("a bot that never reads ctx.addedByPublicLink does the same in a server added with its link as in its owner's", { skip, timeout: 120_000 }, async () => {
  const { message, page, outcome, said } = await setup();
  for (const guild of [LINKED, OWN]) {
    assert.deepEqual(said(await outcome(message("ignores", guild, "one"))), ["heard one"]);
    assert.deepEqual(said(await outcome(message("ignores", guild, "two"))), ["heard two"]);
    assert.equal((await outcome(page("ignores", "data", "count", guild))).result, 2);
  }
  assert.deepEqual(said(await outcome(message("ignores", null, "dm"))), ["heard dm"]);
});

// The rig's bot: the fact in a message, a page read and method, a server's timer and a webhook (no server).
const RIG_BOT = `
  export const ui = {
    data: { fact: { async run(_args, ctx) { return ctx.addedByPublicLink; } } },
    methods: { fact: { input: { type: "object", properties: {} }, async run(_args, ctx) { return ctx.addedByPublicLink; } } },
  };
  export default {
    async message(event, ctx) { ctx.log("message " + ctx.addedByPublicLink); },
    async schedule(event, ctx) { ctx.log("timer " + ctx.addedByPublicLink); },
    async webhook(event, ctx) { ctx.log("webhook " + ctx.addedByPublicLink); },
  };
`;

test("the template rig's addedByPublicLink sets the fact for its next events and page calls, and never without a server", { skip, timeout: 60_000 }, async () => {
  const pool = new V8Exec({ prespawn: 1 });
  const rig = await TemplateRig.start({ "bot.ts": RIG_BOT }, pool);
  after(() => { rig.close(); pool.close(); });
  const facts = async () => ({
    message: (await rig.message("hi")).logs, timer: (await rig.schedule("tick")).logs, webhook: (await rig.webhook("hook", "{}")).logs,
    data: (await rig.page("data", "fact")).outcome.result, method: (await rig.page("method", "fact")).outcome.result,
  });
  const no = { message: ["info: message false"], timer: ["info: timer false"], webhook: ["info: webhook false"], data: false, method: false };
  assert.deepEqual(await facts(), no);
  rig.addedByPublicLink = true;
  assert.deepEqual(await facts(), { message: ["info: message true"], timer: ["info: timer true"], webhook: ["info: webhook false"], data: true, method: true });
  rig.addedByPublicLink = false;
  assert.deepEqual(await facts(), no);
});
