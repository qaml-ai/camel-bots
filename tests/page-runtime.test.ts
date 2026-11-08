// A bot's page data and methods in the runtime (docs/design/pages.md §3, §7), on the real v8-exec over a real bot
// database (Postgres log, SQLite worker, the guard extension): a data handler only reads, whatever it tries, through
// ctx or the sandbox's `tools` directly; the call it gets is the server's and frozen; access, args and results are
// checked before and after the bot's code. Needs v8-exec (npm run build:v8-exec) and Postgres (TEST_DATABASE_URL).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { bundleBot, runEvent, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { READ_TOOLS, TOOL_NAMES } from "../src/runtime/run.ts";
import { pageEvent, type PageViewer } from "../src/app/page-calls.ts";
import type { BotDatabase } from "../src/storage/index.ts";
import type { BotHost, BotVersion, PageEvent } from "../src/types.ts";
import { testCluster } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 2 });
after(() => pool.close());

const GUILD = "100000000000000001", USER = "300000000000000001", CHANNEL = "200000000000000001";
const owner: PageViewer = { user: { id: USER, name: "ana" }, rights: "owner", guild: { id: GUILD, name: "Cafe" }, surface: "web", preview: false };
const REFUSED = "data handlers only read; do this in a method";
const DISCORD_READS = ["getChannel", "fetchMessages", "listRoles", "botRole", "getRole", "fetchMember", "memberPermissions", "listChannels", "getServer", "listMembers", "getPresence", "listInvites", "fetchAuditLog", "listPins", "listEmojis", "listStickers", "listScheduledEvents"];

// `probe` tries one thing a data handler must not do and says what happened; `reads` does what it may.
const BOT = `
  export const manifest = { config: { greeting: { type: "text", label: "Greeting", default: "hi" } } };
  const attempt = async fn => { try { await fn(); return "allowed"; } catch (error) { return error.message; } };
  const G = "${GUILD}", U = "${USER}", C = "${CHANNEL}";
  const DISCORD_READS = ${JSON.stringify(DISCORD_READS)};
  const tries = {
    sqlExecInsert: ctx => ctx.sql.exec("insert into notes (v) values ('x')"),
    sqlQueryInsert: ctx => ctx.sql.query("insert into notes (v) values ('x') returning id"),
    sqlQueryUpdate: ctx => ctx.sql.query("update notes set v = 'y'"),
    sqlDelete: ctx => ctx.sql.exec("delete from notes"),
    sqlCreate: ctx => ctx.sql.exec("create table other (id integer primary key)"),
    sqlDrop: ctx => ctx.sql.exec("drop table notes"),
    sqlPragmaOff: ctx => ctx.sql.query("pragma query_only = off"),
    sqlInTransaction: ctx => ctx.sql.transaction(async sql => { await sql.exec("insert into notes (v) values ('t')"); }),
    sqlHostTable: ctx => ctx.sql.exec("insert into _camel_page_calls (id, args, state, result, at) values ('x', 'x', 'ok', 'null', 0)"),
    kvSet: ctx => ctx.kv.set("k", 2),
    kvDelete: ctx => ctx.kv.delete("k"),
    ai: ctx => ctx.ai("hello"),
    decide: ctx => ctx.decide({ items: [] }),
    transcribe: ctx => ctx.transcribe({ url: "https://cdn.discordapp.com/a.ogg", name: "a.ogg" }),
    images: ctx => ctx.images.generate({ prompt: "a cat" }),
    fetch: ctx => ctx.fetch("https://example.com"),
    fetchWithSecret: ctx => ctx.fetch("https://example.com", { headers: { authorization: String(ctx.secrets.API_KEY) } }),
    filesFromUrl: ctx => ctx.files.read({ url: "https://cdn.discordapp.com/x.png", name: "x.png" }),
    feedsWatch: ctx => ctx.feeds.watch("https://example.com/feed"),
    feedsUnwatch: ctx => ctx.feeds.unwatch("https://example.com/feed"),
    feedsList: ctx => ctx.feeds.list(),
    feedsRead: ctx => ctx.feeds.read("https://example.com/feed"),
    webhooksCreate: ctx => ctx.webhooks.create("gh"),
    webhooksList: ctx => ctx.webhooks.list(),
    webhooksRotate: ctx => ctx.webhooks.rotate("gh"),
    webhooksRemove: ctx => ctx.webhooks.remove("gh"),
    scheduleEvery: ctx => ctx.schedule.every("tick", 60000),
    scheduleAt: ctx => ctx.schedule.at("once", new Date(Date.now() + 60000)),
    scheduleCancel: ctx => ctx.schedule.cancel("tick"),
    agentSend: ctx => ctx.agent("k", "helper").send("hi"),
    agentStop: ctx => ctx.agent("k", "helper").stop(),
    agentReset: ctx => ctx.agent("k", "helper").reset(),
    reply: ctx => ctx.reply("hi"),
    games: ctx => ctx.games.status({ game: "minecraft", host: "mc.example.com" }),
    voiceJoin: ctx => ctx.voice.join(C),
    twitchFollow: ctx => ctx.twitch.follow("shroud"),
    robloxSetRank: ctx => ctx.roblox.setRank(1, 2, 3),
    // Around ctx: the sandbox's tools, called directly.
    directAi: () => tools.ai({ prompt: "hello" }),
    directSqlExec: () => tools.sql_exec({ sql: "insert into notes (v) values ('d')", params: [] }),
    directSchedule: () => tools.schedule_every({ name: "x", spec: 60000 }),
    directDiscordSend: () => tools.discord_send({ channel: C, message: "hi" }),
  };
  export const ui = {
    data: {
      probe: { input: { type: "object", properties: { what: { type: "string" } }, required: ["what"] },
        async run({ what }, ctx) {
          if (what === "discordWrites") {
            const out = {};
            for (const name of Object.keys(ctx.discord).filter(name => !DISCORD_READS.includes(name))) out[name] = await attempt(() => ctx.discord[name](C, U, "r1"));
            return out;
          }
          return attempt(() => tries[what](ctx));
        } },
      reads: { access: "member", async run(_args, ctx, call) {
          const [row] = await ctx.sql.query("select count(*) as n from notes");
          await ctx.sql.exec("create table if not exists notes (id integer primary key, v text)");
          return {
            notes: row.n, kv: await ctx.kv.get("k"), missing: (await ctx.kv.get("nope")) === undefined, listed: (await ctx.kv.list()).length,
            inTransaction: await ctx.sql.transaction(async sql => (await sql.query("select count(*) as n from notes"))[0].n),
            member: (await ctx.discord.fetchMember(G, U)).name, roles: (await ctx.discord.listRoles(G)).length,
            greeting: ctx.config.greeting, secrets: Object.keys(ctx.secrets), hmac: (await ctx.crypto.hmac("sha256", "k", "v")).length > 0,
            call,
          };
        } },
      forge: { async run(args, ctx, call) {
          const tried = [];
          for (const change of [() => { call.rights = "owner"; }, () => { call.user.id = "1"; }, () => { call.guild.id = "2"; }, () => { delete call.preview; }]) {
            try { change(); tried.push("changed"); } catch (error) { tried.push(error.constructor.name); }
          }
          return { tried, frozen: Object.isFrozen(call) && Object.isFrozen(call.user) && Object.isFrozen(call.guild), call };
        } },
      typed: { output: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] }, async run(args) { return args.bad ? { n: "x" } : { n: 1 }; },
        input: { type: "object", properties: { bad: { type: "boolean" } } } },
      big: { async run() { return "x".repeat(70000); } },
      dated: { async run() { return { at: new Date(0) }; } },
    },
    methods: {
      add: { access: "member", async run(_args, ctx, call) { await ctx.sql.exec("insert into notes (v) values (?)", call.user.id); await ctx.kv.set("k", 3); return { ai: await ctx.ai("hello") }; } },
      reset: { async run(_args, ctx) { await ctx.sql.exec("delete from notes"); return { ok: true }; } },
      close: { access: "guildAdmin", async run() { return { ok: true }; } },
    },
  };
  export default { async message() {} };
`;

async function setup() {
  const cluster = await testCluster();
  const node = await cluster.node("http://a");
  const db: BotDatabase = await node.store.open("pages");
  // The notes table and a kv row, made by an ordinary event.
  await db.beginEvent();
  await db.exec("create table notes (id integer primary key, v text)");
  await db.exec("insert into notes (v) values ('first')");
  await db.exec("create table kv (key text primary key not null, value text not null)");
  await db.exec("insert into kv values ('k', '1')");
  await db.commitEvent();
  const { script, manifest } = await bundleBot({ "bot.ts": BOT }, "bot.ts", { pool });
  const version: BotVersion = { bot: "pages", version: 1, script, manifest, createdAt: 0 };
  const calls: string[] = [];
  const recorder = (area: string, answers: Record<string, unknown> = {}) => new Proxy({}, {
    get: (_, name) => typeof name === "string" ? async () => { calls.push(`${area}.${name}`); return answers[name] ?? null; } : undefined,
  });
  const host = {
    discord: recorder("discord", { fetchMember: { id: USER, name: "ana", avatar: "", bot: false, roles: [], joinedAt: 0 }, listRoles: [] }),
    sql: db.sql,
    games: recorder("games"), feeds: recorder("feeds"), webhooks: recorder("webhooks"), schedule: recorder("schedule"), agent: recorder("agent"),
    images: recorder("images"), voice: recorder("voice"), twitch: recorder("twitch"), roblox: recorder("roblox"),
    fetch: async () => { calls.push("fetch"); return { status: 200, headers: {}, body: "" }; },
    ai: async () => { calls.push("ai"); return { text: "answer" }; },
    decide: async () => { calls.push("decide"); return { results: [] }; },
    transcribe: async () => { calls.push("transcribe"); return { text: "", language: "en", seconds: 1 }; },
    config: async () => ({ greeting: "hello" }),
    secrets: { names: async () => { calls.push("secrets.names"); return ["API_KEY"]; }, values: async () => { calls.push("secrets.values"); return { API_KEY: "sk-live" }; } },
    log: () => {},
  } as unknown as BotHost;
  /** Run one page call as the dispatcher does: a data call read-only and rolled back; a method committed when ok. */
  const call = async (op: "data" | "method", name: string, args: unknown = {}, viewer: PageViewer = owner, edit?: (event: PageEvent) => PageEvent) => {
    let event = pageEvent({ bot: "pages", op, name, args, callId: `call-${Math.random().toString(36).slice(2)}` }, viewer);
    if (edit) event = edit(event);
    await db.beginEvent("barrier", { readOnly: op === "data" });
    const outcome = await runEvent({ version, event, host, pool });
    if (op === "data" || !outcome.ok) db.abortEvent();
    else await db.commitEvent();
    return outcome;
  };
  const notes = async () => {
    await db.beginEvent("barrier", { readOnly: true });
    try { return (await db.query("select v from notes order by id")).map(row => row.v); } finally { db.abortEvent(); }
  };
  return { db, version, calls, call, notes, manifest };
}

test("the ui export is described on the manifest without its functions", { skip, timeout: 60_000 }, async () => {
  const { manifest } = await setup();
  assert.deepEqual(Object.keys(manifest.ui!.data), ["probe", "reads", "forge", "typed", "big", "dated"]);
  assert.deepEqual(manifest.ui!.methods.add, { access: "member", input: { type: "object", properties: {}, additionalProperties: false } });
  assert.equal(manifest.ui!.methods.reset!.access, "owner");
  assert.equal(JSON.stringify(manifest.ui).includes("run"), false);
  // A bad export fails the bundle, saying where.
  await assert.rejects(bundleBot({ "bot.ts": `export const ui = { methods: { x: { access: "admin", run() {} } } }; export default { async message() {} };` }, "bot.ts", { pool }), (error: Error & { problems?: Array<{ message: string }> }) =>
    /Invalid ui/.test(error.message) && /ui.methods.x.access/.test(JSON.stringify(error.problems ?? error.message)));
  await assert.rejects(bundleBot({ "bot.ts": `export const ui = { data: { x: { access: "member" } } }; export default { async message() {} };` }, "bot.ts", { pool }), /run function|Invalid ui/);
  await assert.rejects(bundleBot({ "bot.ts": `export const ui = { data: { x: { input: { type: "object", additionalProperties: true }, run() {} } } }; export default { async message() {} };` }, "bot.ts", { pool }), /Invalid ui/);
  await assert.rejects(bundleBot({ "bot.ts": `export const manifest = { ui: {} }; export default { async message() {} };` }, "bot.ts", { pool }), /Invalid manifest/);
});

test("a data handler only reads: every write, AI, fetch, feed, webhook, schedule, agent and Discord action is refused, and nothing reaches the host", { skip, timeout: 120_000 }, async () => {
  const { call, calls, notes } = await setup();
  const probe = async (what: string) => {
    const outcome = await call("data", "probe", { what });
    assert.equal(outcome.ok, true, `${what}: ${outcome.error}`);
    return outcome.result as string;
  };
  for (const what of ["sqlExecInsert", "sqlQueryInsert", "sqlQueryUpdate", "sqlDelete", "sqlCreate", "sqlDrop", "sqlInTransaction", "kvSet", "kvDelete"]) {
    assert.match(await probe(what), new RegExp(REFUSED), what);
  }
  // Bot SQL can't turn read-only off (the guard's PRAGMA allowlist), nor write camel's own tables.
  assert.match(await probe("sqlPragmaOff"), /not authorized|Not allowed/);
  assert.match(await probe("sqlHostTable"), /not authorized|Not allowed|no such table|data handlers only read/);
  for (const what of ["ai", "decide", "transcribe", "images", "fetch", "fetchWithSecret", "filesFromUrl", "feedsWatch", "feedsUnwatch", "feedsList", "feedsRead",
    "webhooksCreate", "webhooksList", "webhooksRotate", "webhooksRemove", "scheduleEvery", "scheduleAt", "scheduleCancel", "agentSend", "agentStop", "agentReset",
    "reply", "games", "voiceJoin", "twitchFollow", "robloxSetRank", "directAi", "directSqlExec", "directSchedule", "directDiscordSend"]) {
    assert.match(await probe(what), new RegExp(`${REFUSED}$`), what);
  }
  const discord = (await call("data", "probe", { what: "discordWrites" })).result as Record<string, string>;
  // Every one of ctx.discord's writes, by name.
  assert.ok(Object.keys(discord).length >= 40, `${Object.keys(discord).length} writes tried`);
  for (const [name, said] of Object.entries(discord)) assert.match(said, new RegExp(`${REFUSED}$`), `ctx.discord.${name}`);
  // The host saw none of it, not even a secret's name; the database holds what it did before.
  assert.deepEqual(calls, []);
  assert.deepEqual(await notes(), ["first"]);
  // The allow-list is reads only: every tool outside it is refused.
  assert.deepEqual(TOOL_NAMES.filter(name => READ_TOOLS.has(name) && /^(discord_(send|edit|delete|dm|react|create|add|remove|kick|ban|unban|timeout|set|move|pin|unpin|leave|authorize|channel_everyone|clone)|schedule|agent|fetch|ai|decide|images|transcribe|feeds|webhook|voice|twitch|roblox|games|reply)/.test(name)), []);
});

test("a data handler's reads work: SQL, kv, its transactions, Discord reads, config; secrets are empty", { skip, timeout: 60_000 }, async () => {
  const { call, calls } = await setup();
  const outcome = await call("data", "reads", {}, { ...owner, rights: "member" });
  assert.equal(outcome.ok, true, outcome.error);
  const result = outcome.result as Record<string, unknown>;
  assert.deepEqual({ ...result, call: undefined }, { notes: 1, kv: 1, missing: true, listed: 1, inTransaction: 1, member: "ana", roles: 0, greeting: "hello", secrets: [], hmac: true, call: undefined });
  assert.equal((result.call as { rights: string }).rights, "member");
  assert.deepEqual(calls, ["discord.fetchMember", "discord.listRoles"]);
});

test("a method does what a data handler can't, with the bot's normal capabilities; its writes commit", { skip, timeout: 60_000 }, async () => {
  const { call, calls, notes } = await setup();
  const outcome = await call("method", "add", {}, { ...owner, rights: "member" });
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(outcome.result, { ai: { text: "answer" } });
  assert.deepEqual(calls.filter(name => name !== "secrets.names"), ["ai"]);
  assert.deepEqual(await notes(), ["first", USER]);
});

test("access: a member never reaches an owner or guildAdmin method or data; a manager reaches guildAdmin, not owner", { skip, timeout: 60_000 }, async () => {
  const { call, notes } = await setup();
  const member = { ...owner, rights: "member" as const }, manager = { ...owner, rights: "manager" as const };
  for (const [op, name] of [["method", "reset"], ["method", "close"], ["data", "probe"]] as const) {
    const outcome = await call(op, name, name === "probe" ? { what: "ai" } : {}, member);
    assert.equal(outcome.ok, false, name);
    assert.equal(outcome.reason, "request");
    assert.match(outcome.error!, /only/);
  }
  assert.equal((await call("method", "reset", {}, manager)).ok, false);
  assert.equal((await call("method", "close", {}, manager)).ok, true);
  assert.deepEqual(await notes(), ["first"]);
  // A call the server could not have built is refused before any code runs, even one handed to the runtime directly.
  const forged = await call("method", "reset", {}, member, event => ({ ...event, call: { ...event.call, rights: "admin" as "owner" } }));
  assert.match(forged.error!, /rights/);
  const otherGuild = await call("method", "reset", {}, owner, event => ({ ...event, call: { ...event.call, guild: { id: "100000000000000002", name: "x" } } }));
  assert.match(otherGuild.error!, /another server/);
  const extra = await call("method", "reset", {}, owner, event => ({ ...event, call: { ...event.call, isOwner: true } as never }));
  assert.match(extra.error!, /wrong fields/);
  assert.match((await call("method", "nope")).error!, /no page method nope/);
  assert.match((await call("method", "constructor")).error!, /no page method/);
  // Args the input doesn't take: a forged `call` or `rights` among them is just an unknown field.
  assert.match((await call("method", "reset", { rights: "owner" })).error!, /rights: no such field/);
  assert.deepEqual(await notes(), ["first"]);
});

test("the call is the server's and frozen: the bot can't change it, and args can't forge it", { skip, timeout: 60_000 }, async () => {
  const { call } = await setup();
  const outcome = await call("data", "forge", {}, { ...owner, rights: "member" });
  assert.equal(outcome.ok, false, "forge is owner-only");
  const ran = await call("data", "forge");
  assert.equal(ran.ok, true, ran.error);
  const result = ran.result as { tried: string[]; frozen: boolean; call: Record<string, unknown> };
  assert.equal(result.frozen, true);
  assert.deepEqual(result.call.user, owner.user);
  assert.equal(result.call.rights, "owner");
  assert.deepEqual(result.call.guild, owner.guild);
  assert.equal(result.call.preview, false);
  assert.ok(!result.tried.includes("changed") || result.call.rights === "owner");
});

test("results: plain JSON within the limit, matching a declared output", { skip, timeout: 60_000 }, async () => {
  const { call } = await setup();
  assert.deepEqual((await call("data", "typed")).result, { n: 1 });
  assert.match((await call("data", "typed", { bad: true })).error!, /declared output/);
  assert.match((await call("data", "big")).error!, /at most 64000/);
  assert.match((await call("data", "dated")).error!, /plain JSON/);
});


test("a page call that used its deadline before runEvent never starts the handler", { skip }, async () => {
  const { call, notes } = await setup();
  const expired = await call("method", "reset", {}, owner, event => ({ ...event, at: Date.now() - PAGE_LIMITS.wallMs - 1 }));
  assert.equal(expired.reason, "page_call_expired");
  assert.match(expired.error!, /expired before its handler/);
  assert.deepEqual(await notes(), ["first"]);
});
