// ctx.othersServer: true when the event's server is someone else's: one someone added the bot to with its public link
// (a bot_public_servers row), or, for a bot on its own app, one whose Discord owner is neither the bot's owner nor an
// editor (guild-access.ts's strangerSql). False in its owner's and editors' servers, with no server, and for a
// shared-app bot with no other servers. On a node's dispatcher with v8-exec, Postgres and Discord faked at REST, for
// events and page calls; then the template rig's knob for it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { pageEvent, type PageViewer } from "../src/app/page-calls.ts";
import { DiscordApps, LocalTokenVault } from "../src/discord/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { BotEvent, EventOutcome, MessageEvent } from "../src/types.ts";
import { FakeApps, FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { TemplateRig } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const OWNER = "300000000000000001", STRANGER = "300000000000000002", EDITOR = "300000000000000003";
// The owner's server, and a server someone else added the bot to with its link.
const OWN = "100000000000000001", LINKED = "100000000000000002";
// An own app's servers, by who owns them on Discord: an editor, a stranger, and one the app's gateway hasn't told of.
const EDITORS = "100000000000000003", STRANGERS = "100000000000000004", UNKNOWN = "100000000000000005";
const CHANNELS: Record<string, string> = { [OWN]: "200000000000000001", [LINKED]: "200000000000000002", [EDITORS]: "200000000000000003", [STRANGERS]: "200000000000000004", [UNKNOWN]: "200000000000000005" };
const DM_CHANNEL = "200000000000000009";

// Reads the fact in a message, a page read and a page method, and checks it is a read-only boolean.
const READS = `
  export const manifest = { storage: "server" };
  export const ui = {
    data: { fact: { async run(_args, ctx) { return ctx.othersServer; } } },
    methods: { fact: { input: { type: "object", properties: {} }, async run(_args, ctx) { return ctx.othersServer; } } },
  };
  export default {
    async message(event, ctx) {
      if (typeof ctx.othersServer !== "boolean" || Reflect.set(ctx, "othersServer", !ctx.othersServer)) throw new Error("ctx.othersServer must be a read-only boolean");
      ctx.log("fact " + ctx.othersServer);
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
  const v8 = new V8Exec({ prespawn: 2 });
  // Registered before anything that can fail: a server left listening keeps this file's process alive.
  let started: BotsNode | undefined;
  after(async () => { await started?.crash().catch(() => {}); v8.close(); await rest.stop(); });
  const apps = new FakeApps();
  // The shared app's own calls (its token) aren't an own app's.
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : req.headers.authorization === "Bot bot-token" ? undefined : apps.handle(req);
  const { pool } = await testDatabase();
  const vault = new LocalTokenVault(randomBytes(32));
  // Own apps need the web API.
  const node: BotsNode = started = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false },
    web: { publicUrl: "https://bots.example.com", clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters" },
    apps: { vault },
  });
  await node.db.query("insert into users (id, name) values ($1, 'Ana'), ($2, 'Eve')", [OWNER, EDITOR]);
  const add = async (bot: string, code: string, guilds: string[]) => {
    const { script, manifest } = await bundleBot({ "bot.ts": code }, "bot.ts", { pool: v8 });
    await node.directory.upsertBot({ id: bot, name: bot, description: "Reads where it is" });
    await node.db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, OWNER]);
    for (const guild of guilds) await node.directory.bind(bot, guild, [CHANNELS[guild]!]);
    await node.release(bot, (await node.versions.create(bot, script, manifest)).version);
  };
  // linked and ignores: in the owner's server and one added with their link; plain: in both, neither added with a link.
  for (const [bot, code, others] of [["linked", READS, true], ["plain", READS, false], ["ignores", IGNORES, true]] as const) {
    await add(bot, code, [OWN, LINKED]);
    if (others) await node.db.query("insert into bot_public_servers (bot, guild, added_by, added_by_name) values ($1, $2, $3, 'Bo')", [bot, LINKED, STRANGER]);
  }
  /** `bot` on an own app of the owner's, with Eve as its editor, in servers the owner, Eve and a stranger own on Discord. */
  const ownApp = async (bot: string, code = READS) => {
    await add(bot, code, [OWN, EDITORS, STRANGERS, UNKNOWN]);
    const own = apps.add({ owner: OWNER, username: "Own" });
    await new DiscordApps({ db: node.db, vault, publicUrl: node.url, sharedApplicationId: APP, apiBase: rest.url }).connect(OWNER, own.token);
    await node.directory.setApp(bot, own.id);
    await node.db.query("insert into bot_shares (bot) values ($1)", [bot]);
    await node.db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, EDITOR]);
    // What its gateway records of each server it is in (app_guilds), the Discord owner among it; none yet for UNKNOWN.
    await node.db.query(`insert into app_guilds (app, guild, name, installed, owner_id) values ($1, $2, 'Cafe', true, $3), ($1, $4, 'Eve''s', true, $5), ($1, $6, 'Elsewhere', true, $7)`,
      [own.id, OWN, OWNER, EDITORS, EDITOR, STRANGERS, STRANGER]);
  };
  const message = (bot: string, guild: string | null, content = "hi"): MessageEvent => ({
    kind: "message", bot, guild, channel: guild ? CHANNELS[guild]! : DM_CHANNEL,
    user: { id: STRANGER, name: "bo" }, at: Date.now(), message: { id: snowflake(), content, mentionsBot: true }, delivery: `inbox:${snowflake()}`,
  });
  const viewer = (guild: string): PageViewer => ({ user: { id: OWNER, name: "ana" }, rights: "owner", guild: { id: guild, name: "A server" }, surface: "web", preview: false });
  const page = (bot: string, op: "data" | "method", name: string, guild: string) => pageEvent({ bot, op, name, args: {}, callId: `fact-${snowflake()}` }, viewer(guild));
  const outcome = async (event: BotEvent, run: (event: BotEvent) => Promise<unknown> = event => node.dispatcher.dispatch(event)) => {
    const done = await run(event) as { ran: boolean; outcome?: EventOutcome };
    assert.equal(done.ran, true, JSON.stringify(done));
    assert.equal(done.outcome!.ok, true, JSON.stringify(done.outcome));
    return done.outcome!;
  };
  /** What the bot logged that was its own: "fact true", "fact false", "heard hi". */
  const said = (ran: EventOutcome) => ran.logs.filter(line => !line.message.startsWith("camel:")).map(line => line.message);
  /** The fact in a message, and in a page read and method when there is a server. */
  const fact = async (bot: string, guild: string | null, run?: (event: BotEvent) => Promise<unknown>) => ({
    message: said(await outcome(message(bot, guild), run)),
    ...(guild ? {
      data: (await outcome(page(bot, "data", "fact", guild), run)).result,
      method: (await outcome(page(bot, "method", "fact", guild), run)).result,
    } : {}),
  });
  return { node, message, page, outcome, said, fact, ownApp };
}

const yes = { message: ["fact true"], data: true, method: true }, no = { message: ["fact false"], data: false, method: false };

test("ctx.othersServer: true in a server added with the bot's link, false in its owner's, in a DM and for a bot with no other servers, in events and page calls", { skip, timeout: 120_000 }, async () => {
  const { node, message, page, outcome, said, fact } = await setup();
  assert.deepEqual(await fact("linked", LINKED), yes);
  assert.deepEqual(await fact("linked", OWN), no);
  assert.deepEqual(await fact("linked", null), { message: ["fact false"] });
  // The same server, for a bot nobody added there with a link; and its own server.
  assert.deepEqual(await fact("plain", LINKED), no);
  assert.deepEqual(await fact("plain", OWN), no);

  // Read for each event: once the server is removed from the bot's other servers, it is false there.
  await node.db.query("delete from bot_public_servers where bot = 'linked'");
  assert.deepEqual(await fact("linked", LINKED), no);
  await node.db.query("insert into bot_public_servers (bot, guild) values ('linked', $1)", [LINKED]);
  assert.deepEqual(await fact("linked", LINKED), yes);

  // The team's block, checked again in the event's turn by the same read, still wins there and only there.
  await node.db.query(`insert into bot_public_links (bot, code, "on", blocked_at, blocked_by, made_by) values ('linked', 'linkedcode', false, now(), 'team', $1)`, [OWNER]);
  const inTurn = (event: BotEvent) => (node.dispatcher as unknown as { runHere(event: BotEvent): Promise<unknown> }).runHere(event);
  assert.deepEqual(await inTurn(message("linked", LINKED)), { ran: false, reason: "the team blocked this bot in other servers", skipped: true });
  assert.deepEqual(await inTurn(page("linked", "data", "fact", LINKED)), { ran: false, reason: "the team blocked this bot in other servers", skipped: true });
  assert.deepEqual(said(await outcome(message("linked", OWN), inTurn)), ["fact false"]);
  assert.equal((await outcome(page("linked", "method", "fact", OWN), inTurn)).result, false);
});

test("ctx.othersServer on an own app: true in a stranger's server and one its gateway hasn't described, false in its owner's and an editor's and in a DM", { skip, timeout: 120_000 }, async () => {
  const { node, fact, ownApp } = await setup();
  await ownApp("own");
  assert.deepEqual(await fact("own", STRANGERS), yes);
  assert.deepEqual(await fact("own", OWN), no);
  assert.deepEqual(await fact("own", EDITORS), no);
  assert.deepEqual(await fact("own", null), { message: ["fact false"] });
  // strangerSql's rule as it is: no app_guilds row (or no owner in it) is a stranger's.
  assert.deepEqual(await fact("own", UNKNOWN), yes);
  // Read for each event: the editor leaving makes their server a stranger's; the server changing hands to the owner, theirs.
  await node.db.query("delete from bot_collaborators where bot = 'own'");
  assert.deepEqual(await fact("own", EDITORS), yes);
  await node.db.query("update app_guilds set owner_id = $1 where guild = $2", [OWNER, STRANGERS]);
  assert.deepEqual(await fact("own", STRANGERS), no);
});

test("ctx.othersServer costs nothing for code that doesn't name it, and only a reader's event fails when its read does", { skip, timeout: 120_000 }, async () => {
  const { node, message, page, outcome, said, fact, ownApp } = await setup();
  await ownApp("own");
  await ownApp("quiet", IGNORES);
  // One database (no storage: "server"): its event's turn is begun before the read.
  await ownApp("single", READS.replace(`export const manifest = { storage: "server" };`, ""));
  // The fact's statement, the in-turn team-block read (route's own block read names b.bot, not $1).
  const FACT = "from bot_public_links l where l.bot = $1 and l.blocked_at is not null";
  let reads = 0, fail = false;
  const query = node.db.query;
  node.db.query = function (this: unknown, ...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
    if (text.includes(FACT)) {
      reads++;
      if (fail) return Promise.reject(new Error("the database is unavailable"));
    }
    return (query as (...args: unknown[]) => unknown).apply(this, args);
  } as unknown as typeof node.db.query;
  const counted = async (run: () => Promise<void>) => { reads = 0; await run(); return reads; };
  // Never named: nothing more read for its events, page reads included, in a stranger's server or its owner's.
  assert.equal(await counted(async () => {
    assert.deepEqual(said(await outcome(message("quiet", STRANGERS))), ["heard hi"]);
    assert.deepEqual(said(await outcome(message("quiet", OWN))), ["heard hi"]);
    assert.equal((await outcome(page("quiet", "data", "count", STRANGERS))).result, 1);
  }), 0);
  // Named: one read per event in a server (a message, a page read and a method), the right value; none in a DM.
  assert.equal(await counted(async () => { assert.deepEqual(await fact("own", STRANGERS), yes); }), 3);
  assert.equal(await counted(async () => { assert.deepEqual(await fact("own", null), { message: ["fact false"] }); }), 0);
  assert.equal(await counted(async () => { assert.deepEqual(await fact("single", STRANGERS), yes); }), 3);
  // A failed read fails the reader's event, sent back to be tried again; the bot that never names it runs as ever.
  fail = true;
  for (const bot of ["own", "single"]) {
    const failed = await node.dispatcher.dispatch(message(bot, STRANGERS)) as { ran: boolean; retry?: boolean };
    assert.deepEqual([failed.ran, failed.retry], [false, true], bot);
  }
  assert.deepEqual(said(await outcome(message("quiet", STRANGERS))), ["heard hi"]);
  fail = false;
  // And the reader's next event runs: the one-database bot's turn was ended, not left open.
  const next = Promise.race([fact("single", OWN), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the next event waited on the failed one")), 15_000).unref())]);
  assert.deepEqual(await next, no);
  node.db.query = query;
});

test("a bot that never reads ctx.othersServer does the same in a server added with its link as in its owner's", { skip, timeout: 120_000 }, async () => {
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
    data: { fact: { async run(_args, ctx) { return ctx.othersServer; } } },
    methods: { fact: { input: { type: "object", properties: {} }, async run(_args, ctx) { return ctx.othersServer; } } },
  };
  export default {
    async message(event, ctx) { ctx.log("message " + ctx.othersServer); },
    async schedule(event, ctx) { ctx.log("timer " + ctx.othersServer); },
    async webhook(event, ctx) { ctx.log("webhook " + ctx.othersServer); },
  };
`;

test("the template rig's othersServer sets the fact for its next events and page calls, and never without a server", { skip, timeout: 60_000 }, async () => {
  const pool = new V8Exec({ prespawn: 1 });
  let started: TemplateRig | undefined;
  after(() => { started?.close(); pool.close(); });
  const rig = started = await TemplateRig.start({ "bot.ts": RIG_BOT }, pool);
  const facts = async () => ({
    message: (await rig.message("hi")).logs, timer: (await rig.schedule("tick")).logs, webhook: (await rig.webhook("hook", "{}")).logs,
    data: (await rig.page("data", "fact")).outcome.result, method: (await rig.page("method", "fact")).outcome.result,
  });
  const none = { message: ["info: message false"], timer: ["info: timer false"], webhook: ["info: webhook false"], data: false, method: false };
  assert.deepEqual(await facts(), none);
  rig.othersServer = true;
  assert.deepEqual(await facts(), { message: ["info: message true"], timer: ["info: timer true"], webhook: ["info: webhook false"], data: true, method: true });
  rig.othersServer = false;
  assert.deepEqual(await facts(), none);
});
