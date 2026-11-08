// A page method runs once per call id (docs/design/pages.md §3; #677's bot_ui_calls, moved into the bot's SQLite):
// a retry gets the known result or outcome_unknown, never a second run, across crashes and takeovers; a failed
// method's SQL is rolled back; camel's own tables can't be written by bot SQL. First over the storage cluster
// (Postgres log, SQLite workers, two nodes), then end to end on a node's dispatcher with v8-exec.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { pageClaim, pageFinish } from "../src/app/dispatcher.ts";
import { pageEvent, type PageViewer } from "../src/app/page-calls.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore, type BotDatabase } from "../src/storage/index.ts";
import type { EventOutcome, PageEvent } from "../src/types.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { event, tempDir, testCluster, testDatabase } from "./storage-helpers.ts";

const GUILD = "100000000000000001", USER = "300000000000000001";
const viewer: PageViewer = { user: { id: USER, name: "ana" }, rights: "owner", guild: { id: GUILD, name: "Cafe" }, surface: "web", preview: false };
const method = (callId: string, args: unknown = {}, name = "add"): PageEvent => pageEvent({ bot: "pages", op: "method", name, args, callId }, viewer);
const ok = (result: unknown): EventOutcome => ({ ok: true, result, wallMs: 1, logs: [] });

async function cluster() {
  const made = await testCluster();
  const a = await made.node("http://a");
  const b = await made.node("http://b");
  const db = await a.store.open("pages");
  await event(db, () => db.exec("create table notes (id integer primary key, v text)"));
  const notes = async (on: BotDatabase) => {
    await on.beginEvent();
    try { return (await on.query("select v from notes order by id")).map(row => row.v); } finally { on.abortEvent(); }
  };
  /** One method call as runHere runs it: claim, the handler's `work`, then its outcome. */
  const run = async (on: BotDatabase, call: PageEvent, work: (db: BotDatabase) => Promise<EventOutcome>) => {
    await on.beginEvent("barrier");
    const claim = await pageClaim(on, call);
    if ("outcome" in claim) return claim.outcome;
    let outcome: EventOutcome;
    try { outcome = await work(on); } catch (error) { on.abortEvent(); throw error; }
    return (await pageFinish(on, claim.claimed, outcome, false)).outcome;
  };
  return { ...made, a, b, db, notes, run };
}

test("a reused call id returns the known result and never runs again; other args are call_reused", async () => {
  const { db, notes, run } = await cluster();
  let runs = 0;
  const add = async (on: BotDatabase) => { runs++; await on.exec("insert into notes (v) values ('one')"); return ok({ n: runs }); };
  assert.deepEqual(await run(db, method("call-aaaa-1"), add), ok({ n: 1 }));
  const again = await run(db, method("call-aaaa-1"), add);
  assert.deepEqual({ ...again, wallMs: 1 }, { ok: true, result: { n: 1 }, replayed: true, wallMs: 1, logs: [] });
  assert.equal(runs, 1);
  assert.deepEqual(await notes(db), ["one"]);
  const reused = await run(db, method("call-aaaa-1", {}, "other"), add);
  assert.equal(reused.reason, "call_reused");
  assert.equal(runs, 1);
  // A new id is a new call.
  assert.deepEqual(await run(db, method("call-aaaa-2"), add), ok({ n: 2 }));
});

test("a method that fails: its SQL is rolled back, and a retry gets the same failure without running", async () => {
  const { db, notes, run } = await cluster();
  let runs = 0;
  const fails = async (on: BotDatabase) => { runs++; await on.exec("insert into notes (v) values ('half')"); return { ok: false, reason: "code", error: "Error: boom", wallMs: 1, logs: [] } as EventOutcome; };
  const first = await run(db, method("call-fail-1"), fails);
  assert.equal(first.ok, false);
  assert.deepEqual(await notes(db), []);
  const retry = await run(db, method("call-fail-1"), fails);
  assert.deepEqual([retry.ok, retry.error, retry.replayed], [false, "Error: boom", true]);
  assert.equal(runs, 1);
});

test("a crash while the method runs: the takeover's retry is outcome_unknown, and the method's writes are gone", async () => {
  const { a, b, kill, db, notes, run } = await cluster();
  await db.beginEvent("barrier");
  const claim = await pageClaim(db, method("call-crash-1"));
  assert.ok("claimed" in claim);
  // The handler is mid-way when its node dies.
  await db.exec("insert into notes (v) values ('lost')");
  await kill(a);
  const taken = await b.store.open("pages");
  let runs = 0;
  const retry = await run(taken, method("call-crash-1"), async on => { runs++; await on.exec("insert into notes (v) values ('again')"); return ok(null); });
  assert.equal(retry.reason, "outcome_unknown");
  assert.equal(runs, 0);
  assert.deepEqual(await notes(taken), []);
});

test("a crash after the method committed: the takeover's retry gets its result", async () => {
  const { a, b, kill, db, notes, run } = await cluster();
  assert.deepEqual(await run(db, method("call-done-1"), async on => { await on.exec("insert into notes (v) values ('kept')"); return ok({ saved: true }); }), ok({ saved: true }));
  await kill(a);
  const taken = await b.store.open("pages");
  let runs = 0;
  const retry = await run(taken, method("call-done-1"), async () => { runs++; return ok(null); });
  assert.deepEqual([retry.ok, retry.result, retry.replayed, runs], [true, { saved: true }, true, 0]);
  assert.deepEqual(await notes(taken), ["kept"]);
});

test("bot SQL reads camel's own tables but can't write, drop, alter, index or trigger on them", async () => {
  const { db, run } = await cluster();
  await run(db, method("call-host-1"), async () => ok(1));
  await db.beginEvent();
  await db.commitEvent({ delivery: "inbox:1" });
  await db.beginEvent();
  try {
    assert.equal((await db.query("select state from _camel_page_calls")).length, 1);
    for (const sql of [
      "delete from _camel_page_calls", "update _camel_page_calls set state = 'ok', result = '2'",
      "insert into _camel_page_calls (id, args, state, result, at) values ('call-host-2', 'x', 'ok', '1', 0)",
      "insert into _camel_deliveries (id, at) values ('x', 0)", "drop table _camel_page_calls", "alter table _camel_page_calls add column x text",
      "create index evil on _camel_page_calls (state)", "create trigger evil after insert on _camel_page_calls begin delete from notes; end",
      "create table _camel_deliveries (id text primary key not null, at integer)",
    ]) await assert.rejects(db.exec(sql), /not authorized|Not allowed/, sql);
  } finally { db.abortEvent(); }
  // Still there, as it was: a retry still gets its result.
  const retry = await run(db, method("call-host-1"), async () => ok(2));
  assert.deepEqual([retry.result, retry.replayed], [1, true]);
});

// End to end: the dispatcher's runHere, with a released version, v8-exec and Discord faked at REST.
const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const APP = "500000000000000001";
const BOT = `
  export const ui = {
    data: {
      notes: { async run(_args, ctx, call) { return (await ctx.sql.query("select v from notes order by id")).map(row => row.v); } },
      sneaky: { async run(_args, ctx) { await ctx.sql.query("insert into notes (v) values ('sneaky') returning id"); return "wrote"; } },
    },
    methods: {
      add: { input: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
        async run({ v }, ctx, call) {
          await ctx.sql.exec("create table if not exists notes (id integer primary key, v text)");
          await ctx.sql.exec("insert into notes (v) values (?)", v);
          if (v === "throw") throw new Error("boom after writing");
          return { by: call.user.id, rights: call.rights };
        } },
    },
  };
  export default { async message() {} };
`;

test("on a node: a method runs once per call id, a throwing one keeps none of its SQL, a read can't write, an old page gets version_changed", { skip, timeout: 120_000 }, async () => {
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
  const { script, manifest } = await bundleBot({ "bot.ts": BOT }, "bot.ts", { pool: v8 });
  await node.directory.upsertBot({ id: "pages", name: "pages", description: "Pages" });
  await node.directory.bind("pages", GUILD, ["200000000000000001"]);
  const { version } = await node.versions.create("pages", script, manifest);
  await node.release("pages", version);
  const dispatch = async (event: PageEvent) => {
    const done = await node.dispatcher.dispatch(event);
    assert.equal(done.ran, true, JSON.stringify(done));
    return (done as { outcome: EventOutcome }).outcome;
  };
  const call = (op: "data" | "method", name: string, args: unknown, callId: string, extra: { version?: number } = {}) =>
    pageEvent({ bot: "pages", op, name, args, callId, ...extra }, viewer);

  const first = await dispatch(call("method", "add", { v: "one" }, "node-call-1"));
  assert.deepEqual(first.result, { by: USER, rights: "owner" });
  const retry = await dispatch(call("method", "add", { v: "one" }, "node-call-1"));
  assert.deepEqual([retry.ok, retry.result, retry.replayed], [true, { by: USER, rights: "owner" }, true]);
  assert.deepEqual((await dispatch(call("data", "notes", {}, "node-read-1"))).result, ["one"]);

  const threw = await dispatch(call("method", "add", { v: "throw" }, "node-call-2"));
  assert.equal(threw.ok, false);
  assert.match(threw.error!, /boom after writing/);
  assert.deepEqual((await dispatch(call("data", "notes", {}, "node-read-2"))).result, ["one"]);
  const threwAgain = await dispatch(call("method", "add", { v: "throw" }, "node-call-2"));
  assert.deepEqual([threwAgain.ok, threwAgain.replayed], [false, true]);

  const sneaky = await dispatch(call("data", "sneaky", {}, "node-read-3"));
  assert.equal(sneaky.ok, false);
  assert.match(sneaky.error!, /data handlers only read; do this in a method/);
  assert.deepEqual((await dispatch(call("data", "notes", {}, "node-read-4"))).result, ["one"]);

  const stale = await node.dispatcher.dispatch(call("method", "add", { v: "two" }, "node-call-3", { version: version + 1 }));
  assert.deepEqual(stale, { ran: false, reason: "version_changed" });
  assert.deepEqual((await dispatch(call("data", "notes", {}, "node-read-5"))).result, ["one"]);
  // Methods are recorded; successful reads are not, and nothing recorded holds a viewer's args.
  const { rows } = await node.db.query("select e.kind, e.name, e.ok, p.payload from bot_events e left join bot_event_payloads p on p.event_id = e.id where e.bot = 'pages' order by e.id");
  // add (ran), add (threw), sneaky (a failed read); the replays and good reads aren't.
  assert.deepEqual(rows.map(row => [row.kind, row.name, row.ok]), [["page", "add", true], ["page", "add", false], ["page", "sneaky", false]]);
  assert.equal(JSON.stringify(rows).includes("throw\""), false, JSON.stringify(rows));
});
