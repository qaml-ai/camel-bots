// A bot's page data and methods in the runtime (docs/design/pages.md §3, §7), on the real v8-exec over a real bot
// database (Postgres log, SQLite worker, the guard extension): a data handler only reads, whatever it tries, through
// ctx or the sandbox's `tools` directly; the call it gets is the server's and frozen; access, args and results are
// checked before and after the bot's code. Needs v8-exec (npm run build:v8-exec) and Postgres (TEST_DATABASE_URL).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { bundleBot, runEvent, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { PAGE_LIMITS as TREE_LIMITS } from "../src/shared/pages/tree.ts";
import { READ_TOOLS, TOOL_NAMES, refusalWords } from "../src/runtime/run.ts";
import type { CodeExecutor, Guest } from "../src/runtime/codemode.ts";
import { Rpc, type WireMessage } from "../src/runtime/rpc.ts";
import { pageEvent, type PageViewer } from "../src/app/page-calls.ts";
import type { BotDatabase } from "../src/storage/index.ts";
import type { BotEvent, BotHost, BotVersion, PageEvent } from "../src/types.ts";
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

async function setup(source = BOT) {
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
  const { script, manifest } = await bundleBot({ "bot.ts": source }, "bot.ts", { pool });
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
  for (const [name, said] of Object.entries(discord)) {
    if (name === "setServerCommands" || name === "setServerForms") {
      assert.equal(said, `${name} works only in a dashboard action a server manager runs (ui.methods).`);
    } else assert.match(said, new RegExp(`${REFUSED}$`), `ctx.discord.${name}`);
  }
  // The host saw none of it, not even a secret's name; the database holds what it did before.
  assert.deepEqual(calls, []);
  assert.deepEqual(await notes(), ["first"]);
  // The allow-list is reads only: every tool outside it is refused. voice_list is the one voice read: it lists the
  // calls the bot is in, for this page's server only (the dispatcher's requirePublicGuild).
  assert.ok(READ_TOOLS.has("voice_list"));
  assert.deepEqual(TOOL_NAMES.filter(name => READ_TOOLS.has(name) && /^(discord_(send|edit|delete|dm|react|create|add|remove|kick|ban|unban|timeout|set|move|pin|unpin|leave|authorize|channel_everyone|clone)|schedule|agent|fetch|ai|decide|images|transcribe|feeds|webhook|voice_(?!list$)|twitch|roblox|games|reply)/.test(name)), []);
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

// ---- call.refuse: the bot's own "no" to a page call (docs/design/pages.md) ----

/** A sandbox that runs nothing and answers with `result`: what a bot that got around the prelude could send back. */
const answering = (result: unknown): CodeExecutor => ({
  open(): Guest {
    let listener: (message: unknown) => void = () => {};
    const rpc = new Rpc(message => listener(message));
    rpc.handler = async method => {
      if (method !== "execute") throw new Error(`unexpected ${method}`);
      return { output: [JSON.stringify(result)], truncated: false, returned: { index: 0, json: true, truncated: false } };
    };
    return { dispatched: true, send: (message: WireMessage) => void rpc.receive(message), listen: onMessage => { listener = onMessage; }, end: () => rpc.close() };
  },
});

test("refusal words: only text is words", () => {
  for (const value of [undefined, null, 42, true, ["No"], { message: "No" }, { toString: () => "No" }, new String("No"), Symbol("No"), () => "No"]) assert.equal(refusalWords(value), null);
  assert.equal(refusalWords("You need Ban Members"), "You need Ban Members");
});

test("refusal words: control characters are removed", () => {
  assert.equal(refusalWords("No\u0000 wa\u0007y\u001b[31m\u007f\u009b!"), "No way[31m!");
  // Every one of them (C0, delete, C1) but the line breaks, which become spaces. A tab is one.
  const all = Array.from({ length: 160 }, (_, code) => code).filter(code => (code < 32 || code > 126) && ![10, 11, 12, 13, 0x85].includes(code)).map(code => String.fromCharCode(code));
  assert.equal(all.length, 60);
  assert.equal(refusalWords(`a${all.join("")}b`), "ab");
  assert.equal(refusalWords("a\tb"), "ab");
  // Half of a broken pair is no character either; a whole emoji stays.
  assert.equal(refusalWords("a\ud83db\udc00c 👍"), "abc 👍");
});

test("refusal words: direction overrides and isolates are removed", () => {
  assert.equal(refusalWords("\u202egnp.exe\u202c"), "gnp.exe");
  for (const code of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) assert.equal(refusalWords(`a${String.fromCharCode(code)}b`), "ab", code.toString(16));
  // Right-to-left writing is words like any other.
  assert.equal(refusalWords("ممنوع"), "ممنوع");
});

test("refusal words: line breaks become spaces", () => {
  assert.equal(refusalWords("one\ntwo\r\nthree\rfour\u2028five\u2029six\u0085seven\u000beight\u000cnine"), "one two three four five six seven eight nine");
});

test("refusal words: trimmed", () => {
  assert.equal(refusalWords(" \n  hello there \r\n\u00a0 "), "hello there");
  // What is removed does not keep the spaces around it.
  assert.equal(refusalWords("\u0000 \u202e hello \u0000"), "hello");
});

test("refusal words: cut at 200 characters, the … among them", () => {
  assert.equal(TREE_LIMITS.refusalCharacters, 200);
  assert.equal(refusalWords("x".repeat(200)), "x".repeat(200));
  assert.equal(refusalWords("x".repeat(201)), `${"x".repeat(199)}…`);
  const cut = refusalWords("é".repeat(500))!;
  assert.equal([...cut].length, 200);
  assert.ok(cut.endsWith("…"));
  // Whole characters: 500 emoji are cut to 199 of them, none halved.
  assert.equal(refusalWords("👍".repeat(500)), `${"👍".repeat(199)}…`);
  // Counted after cleaning: what is removed takes no room, and however long the text, 200 is the most.
  assert.equal(refusalWords(`${"\u0000".repeat(5000)}${"x".repeat(200)}`), "x".repeat(200));
  assert.equal([...refusalWords("x ".repeat(60_000))!].length <= 200, true);
});

test("refusal words: nothing left to read is no words", () => {
  for (const value of ["", " ", "\n\r\n", "\u0000\u0007", "\u202e\u2066", " \n\u0000\u202e\u200b ", "\u200b\u200d\ufeff", "\ud83d"]) assert.equal(refusalWords(value), null, JSON.stringify(value));
});

/** JSON as a literal in the bot's source, every odd character escaped, so the bundler passes it on as it is. */
const ascii = (value: unknown) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
const SECRET = "SECRET-ROW-17";
/** What the bot below gives call.refuse, by name. */
const SAID: Record<string, unknown> = {
  plain: "You need Ban Members",
  long: "é".repeat(500),
  control: "No\u0000 wa\u0007y\u001b[31m\u007f\u009b!\t",
  direction: "\u202egnp.exe\u202c \u2066a\u2069\u202a\u202b\u202db",
  breaks: "one\ntwo\r\nthree\rfour\u2028five\u2029six\u0085seven\u000beight\u000cnine",
  padded: " \n  hello there \r\n ",
  blank: " \n\u0000\u202e\u200b ",
  number: 42, object: { message: "words" }, nothing: null,
};
const member: PageViewer = { ...owner, rights: "member" };

// `say` and `peek` refuse with what they are asked to; `crash` throws something that is not call.refuse.
const REFUSER = `
  const SAID = ${ascii(SAID)}, SECRET = "${SECRET}";
  const special = { boxed: () => new String("words"), worded: () => ({ toString: () => "words" }), absent: () => undefined, huge: () => "y".repeat(300000) };
  const said = name => Object.hasOwn(special, name) ? special[name]() : SAID[name];
  const crashes = {
    plain() { throw new Error(SECRET); },
    named() { const error = new Error(SECRET); error.name = "Refusal"; error.refused = SECRET; throw error; },
    shaped() { throw { ok: false, refused: SECRET, error: { message: SECRET, stack: "" } }; },
    text() { throw SECRET; },
    wrapped(call) { try { call.refuse("You need Ban Members"); } catch (error) { throw new Error(SECRET, { cause: error }); } },
    copied(call) { try { call.refuse("You need Ban Members"); } catch (error) { const copy = new Error(error.message); copy.stack = error.stack; throw copy; } },
  };
  const say = { type: "object", properties: { say: { type: "string" }, how: { type: "string" } }, required: ["say"] };
  export const ui = {
    data: {
      peek: { access: "member", input: say, async run(args, ctx, call) { call.refuse(said(args.say)); } },
      shape: { access: "member", async run(_args, ctx, call) {
        let replaced = "no";
        try { call.refuse = () => {}; if (call.refuse.length === 0) replaced = "yes"; } catch { replaced = "threw"; }
        return { keys: Object.keys(call), refuse: typeof call.refuse, copied: Object.keys({ ...call }).includes("refuse"), json: JSON.stringify(call).includes("refuse"), frozen: Object.isFrozen(call), replaced, call };
      } },
    },
    methods: {
      say: { access: "member", input: say, async run(args, ctx, call) {
        await ctx.sql.exec("insert into notes (v) values ('before')");
        if (args.how === "transaction") await ctx.sql.transaction(async sql => { await sql.exec("insert into notes (v) values ('inside')"); call.refuse(said(args.say)); });
        if (args.how === "swallowed") { try { call.refuse(said(args.say)); } catch {} return "went on"; }
        if (args.how === "rethrown") { let kept; try { call.refuse(said(args.say)); } catch (error) { kept = error; } kept.message = SECRET; throw kept; }
        call.refuse(said(args.say));
        await ctx.sql.exec("insert into notes (v) values ('after')");
        return "not reached";
      } },
      crash: { access: "member", input: say, async run(args, ctx, call) { await ctx.sql.exec("insert into notes (v) values ('before')"); crashes[args.say](call); return "not reached"; } },
    },
  };
  export default { async message() {} };
`;

test("call.refuse: the call ends refused with the bot's words and nothing else of the bot's", { skip, timeout: 60_000 }, async () => {
  const { call } = await setup(REFUSER);
  const refused = await call("method", "say", { say: "plain" }, member);
  assert.deepEqual({ ok: refused.ok, reason: refused.reason, error: refused.error, result: refused.result }, { ok: false, reason: "refused", error: "You need Ban Members", result: undefined });
  // No stack, file or error name goes with the words.
  assert.doesNotMatch(JSON.stringify(refused), /bot\.js|Error/);
  // Rollback is covered through pageClaim/pageFinish in page-calls and through HTTP in page-api.
  // Thrown inside a transaction it is the same refusal.
  const inside = await call("method", "say", { say: "plain", how: "transaction" }, member);
  assert.deepEqual([inside.ok, inside.reason, inside.error], [false, "refused", "You need Ban Members"]);
  // A data handler refuses the same way.
  const read = await call("data", "peek", { say: "plain" }, member);
  assert.deepEqual([read.ok, read.reason, read.error], [false, "refused", "You need Ban Members"]);
  // The words are the ones call.refuse was given, whatever the bot does to the thrown error afterwards.
  const rethrown = await call("method", "say", { say: "plain", how: "rethrown" }, member);
  assert.deepEqual([rethrown.reason, rethrown.error], ["refused", "You need Ban Members"]);
  // A refusal the bot catches and drops refuses nothing: the method went on.
  const swallowed = await call("method", "say", { say: "plain", how: "swallowed" }, member);
  assert.deepEqual([swallowed.ok, swallowed.result], [true, "went on"]);
});

test("call.refuse: the host cleans the words (500 characters cut, control and direction characters removed, line breaks to spaces, trimmed); not text or nothing to read is a crash", { skip, timeout: 120_000 }, async () => {
  const { call } = await setup(REFUSER);
  const said = async (say: string, op: "data" | "method" = "method") => {
    const outcome = await call(op, op === "data" ? "peek" : "say", { say }, member);
    return [outcome.reason, outcome.error];
  };
  assert.deepEqual(await said("long"), ["refused", `${"é".repeat(199)}…`]);
  assert.deepEqual(await said("control"), ["refused", "No way[31m!"]);
  assert.deepEqual(await said("direction"), ["refused", "gnp.exe ab"]);
  assert.deepEqual(await said("breaks"), ["refused", "one two three four five six seven eight nine"]);
  assert.deepEqual(await said("padded"), ["refused", "hello there"]);
  assert.deepEqual(await said("long", "data"), ["refused", `${"é".repeat(199)}…`]);
  // Far more than the sandbox may send back is still a refusal, cut.
  assert.deepEqual(await said("huge"), ["refused", `${"y".repeat(199)}…`]);
  // Not text: a crash, with a line for the bot's author.
  for (const say of ["number", "object", "nothing", "absent", "boxed", "worded"]) {
    const outcome = await call("method", "say", { say }, member);
    assert.deepEqual([outcome.ok, outcome.reason], [false, "code"], say);
    assert.match(outcome.error!, /call\.refuse takes the words to show, as text/, say);
  }
  // Nothing to read once cleaned: a crash too.
  const blank = await call("method", "say", { say: "blank" }, member);
  assert.deepEqual([blank.ok, blank.reason], [false, "code"]);
  assert.match(blank.error!, /call\.refuse was given no words to show/);
});

test("anything else thrown is still a crash: reason code, however much it looks like a refusal or wraps one", { skip, timeout: 60_000 }, async () => {
  const { call } = await setup(REFUSER);
  for (const say of ["plain", "named", "shaped", "text", "wrapped", "copied"]) {
    const outcome = await call("method", "crash", { say }, member);
    assert.deepEqual([outcome.ok, outcome.reason], [false, "code"], say);
  }
  // A plain throw says what it always said, for the bot's author: its message (and where, in the lines after).
  const plain = await call("method", "crash", { say: "plain" }, member);
  assert.match(plain.error!, new RegExp(`^Error: ${SECRET}`));
});

test("call.refuse is not one of the call's fields: a handler that returns or copies its call gets what it did before, and can't replace it", { skip, timeout: 60_000 }, async () => {
  const { call } = await setup(REFUSER);
  const outcome = await call("data", "shape", {}, member);
  assert.equal(outcome.ok, true, outcome.error);
  const result = outcome.result as { keys: string[]; refuse: string; copied: boolean; json: boolean; frozen: boolean; replaced: string; call: Record<string, unknown> };
  assert.equal(result.refuse, "function");
  assert.equal(result.keys.includes("refuse"), false);
  assert.deepEqual(result.keys.sort(), Object.keys(result.call).sort());
  assert.deepEqual([result.copied, result.json, result.frozen], [false, false, true]);
  assert.notEqual(result.replaced, "yes");
});

test("whatever the sandbox answers, a refusal is cleaned words on a page call and nothing more", async () => {
  const manifest = { ui: { data: {}, methods: { say: { access: "member", input: { type: "object", properties: {}, additionalProperties: false } } } } } as unknown as BotVersion["manifest"];
  const version: BotVersion = { bot: "pages", version: 1, script: "", manifest, createdAt: 0 };
  const host = { log() {}, config: async () => ({}), sql: {} } as unknown as BotHost;
  const page = () => pageEvent({ bot: "pages", op: "method", name: "say", args: {}, callId: `forged-${Math.random().toString(36).slice(2)}` }, member);
  const answer = (result: unknown, event: BotEvent = page()) => runEvent({ version, event, host, pool: answering(result) });
  const failure = { message: SECRET, stack: `at steal (bot.js:1:1) ${SECRET}` };
  // A refusal with a crash's message beside it: the words, and none of the rest.
  const dressed = await answer({ ok: false, refused: "You need Ban Members", reason: "refused", error: failure, result: SECRET, logs: [SECRET] });
  assert.deepEqual({ ...dressed, wallMs: 0 }, { ok: false, reason: "refused", error: "You need Ban Members", wallMs: 0, logs: [] });
  // A long text is 200 cleaned characters. More than a sandbox may answer with at all is the host's failure, as before.
  const over = await answer({ ok: false, refused: "x".repeat(120_000), error: failure });
  assert.deepEqual([over.ok, over.reason], [false, "host"]);
  assert.doesNotMatch(over.error!, /xxx/);
  const flood = await answer({ ok: false, refused: `\u202e${"x\n".repeat(30_000)}`, error: failure });
  assert.equal(flood.reason, "refused");
  assert.equal([...flood.error!].length, 200);
  assert.doesNotMatch(flood.error!, /[\n\u202e]/);
  // Anything that is not text is a crash; so is text with nothing to read. None of it is shown as a refusal.
  for (const refused of [null, 7, true, ["You need Ban Members"], { words: "You need Ban Members" }, { length: 3, 0: "a" }, "", " \n\u0000\u202e "]) {
    const outcome = await answer({ ok: false, refused, error: failure });
    assert.deepEqual([outcome.ok, outcome.reason], [false, "code"], JSON.stringify(refused));
    assert.match(outcome.error!, /call\.refuse was given no words to show/);
  }
  // A crash is a crash whatever else rides with it, and a call that worked is not refused by a stray field.
  const crash = await answer({ ok: false, reason: "refused", error: failure });
  assert.deepEqual([crash.reason, crash.error], ["code", `${failure.message}\n${failure.stack}`]);
  assert.equal((await answer({ ok: true, handled: true, result: 1, refused: "You need Ban Members" })).ok, true);
  // Only a page call can be refused: any other event with the mark is a failure of the bot's code, as it was.
  const alarm = { bot: "pages", at: 0, kind: "schedule", name: "daily", guild: null, channel: null, user: null, scheduledAt: 0, firedAt: 0 } as unknown as BotEvent;
  const other = await answer({ ok: false, refused: "You need Ban Members", error: { message: "boom", stack: "" } }, alarm);
  assert.deepEqual([other.ok, other.reason, other.error], [false, "code", "boom"]);
});
