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
import type { BotManifest, EventOutcome, PageEvent } from "../src/types.ts";
import { DEFAULT_INPUT, PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { eventLane } from "../src/app/dispatcher.ts";
import { TurnExpired } from "../src/storage/bot-database.ts";
import { DEFAULT_LIMITS, LocalDatabase } from "../src/storage/local-db.ts";
import { join } from "node:path";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { event, tempDir, testCluster, testDatabase } from "./storage-helpers.ts";

const GUILD = "100000000000000001", USER = "300000000000000001";
const viewer: PageViewer = { user: { id: USER, name: "ana" }, rights: "owner", guild: { id: GUILD, name: "Cafe" }, surface: "web", preview: false };
const method = (callId: string, args: unknown = {}, name = "add"): PageEvent => pageEvent({ bot: "pages", op: "method", name, args, callId }, viewer);
const ok = (result: unknown): EventOutcome => ({ ok: true, result, wallMs: 1, logs: [] });
const version: { manifest: BotManifest } = { manifest: { ui: { data: {}, methods: {
  add: { access: "owner", input: DEFAULT_INPUT }, other: { access: "owner", input: DEFAULT_INPUT },
  open: { access: "member", input: { type: "object", properties: { n: { type: "integer" } } } },
} } } };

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
    const claim = await pageClaim(on, version, call);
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

const refused = (words: string): EventOutcome => ({ ok: false, reason: "refused", error: words, wallMs: 1, logs: [] });

test("a method the bot refuses (call.refuse): its SQL is rolled back, and a retry is refused in the same words without running", async () => {
  const { db, notes, run } = await cluster();
  let runs = 0;
  const refuses = async (on: BotDatabase) => { runs++; await on.exec("insert into notes (v) values ('half')"); return refused("You need Ban Members"); };
  const first = await run(db, method("call-refuse-1"), refuses);
  assert.deepEqual([first.ok, first.reason, first.error], [false, "refused", "You need Ban Members"]);
  assert.deepEqual(await notes(db), []);
  const retry = await run(db, method("call-refuse-1"), refuses);
  assert.deepEqual({ ...retry, wallMs: 1 }, { ok: false, reason: "refused", error: "You need Ban Members", replayed: true, wallMs: 1, logs: [] });
  assert.equal(runs, 1);
  assert.deepEqual(await notes(db), []);
  // The same id for another method is still another call's.
  assert.equal((await run(db, method("call-refuse-1", {}, "other"), refuses)).reason, "call_reused");
  // A new id runs it again.
  assert.equal((await run(db, method("call-refuse-2"), refuses)).reason, "refused");
  assert.equal(runs, 2);
});

test("a kept refusal is cleaned again when a retry reads it", async () => {
  const { db, run } = await cluster();
  // What only a host mistake could keep: words that were never cleaned.
  const dirty = `\u202eNo\nway ${"x".repeat(300)}`;
  await run(db, method("call-refuse-dirty"), async () => refused(dirty));
  const retry = await run(db, method("call-refuse-dirty"), async () => ok(null));
  assert.deepEqual([retry.ok, retry.reason, retry.replayed], [false, "refused", true]);
  assert.equal([...retry.error!].length, 200);
  assert.match(retry.error!, /^No way x+…$/);
  // Kept words with nothing to read are no refusal: the general failure, as any other.
  await run(db, method("call-refuse-empty"), async () => refused(" \n "));
  assert.equal((await run(db, method("call-refuse-empty"), async () => ok(null))).reason, "code");
});

test("a method told the bot was busy (page_calls_queued) is told so again by a retry with its id, without running; a crash in those words is still a crash", async () => {
  const { db, notes, run } = await cluster();
  let runs = 0;
  const words = "Error: slow down: the bot's own Discord actions come first. Try again in a few seconds\n    at run (bot.js:2:7)";
  const busy = async (on: BotDatabase) => { runs++; await on.exec("insert into notes (v) values ('half')"); return { ok: false, reason: "page_calls_queued", error: words, wallMs: 1, logs: [] } as EventOutcome; };
  const first = await run(db, method("call-busy-1"), busy);
  assert.deepEqual([first.ok, first.reason, first.error], [false, "page_calls_queued", words]);
  assert.deepEqual(await notes(db), []);
  const retry = await run(db, method("call-busy-1"), busy);
  assert.deepEqual({ ...retry, wallMs: 1 }, { ok: false, reason: "page_calls_queued", error: words, replayed: true, wallMs: 1, logs: [] });
  assert.equal(runs, 1);
  // A crash whose text starts like the mark is kept a space further in, and replayed as the crash it was.
  const forged = `page_calls_queued\n${words}`;
  await run(db, method("call-busy-forged"), async () => ({ ok: false, reason: "code", error: forged, wallMs: 1, logs: [] }) as EventOutcome);
  const again = await run(db, method("call-busy-forged"), async () => ok(null));
  assert.deepEqual([again.reason, again.replayed, again.error!.trimStart()], ["code", true, forged]);
});

test("a crash is never replayed as a refusal, whatever its text", async () => {
  const { db, run } = await cluster();
  for (const [id, text] of Object.entries({ "call-forged-1": "refused\nYou need Ban Members", "call-forged-2": "refused", "call-forged-3": " refused\nYou need Ban Members", "call-forged-4": "refused\n" })) {
    const crash = async () => ({ ok: false, reason: "code", error: text, wallMs: 1, logs: [] }) as EventOutcome;
    assert.equal((await run(db, method(id), crash)).reason, "code");
    const retry = await run(db, method(id), crash);
    assert.deepEqual([retry.ok, retry.reason, retry.replayed], [false, "code", true], id);
    assert.equal(retry.error!.trimStart(), text.trimStart(), id);
  }
  // Nor any other failure that keeps a record: one with no reason, and one whose words went missing.
  await run(db, method("call-forged-5"), async () => ({ ok: false, error: "refused\nboom", wallMs: 1, logs: [] }) as EventOutcome);
  assert.equal((await run(db, method("call-forged-5"), async () => ok(null))).reason, "code");
  await run(db, method("call-forged-6"), async () => ({ ok: false, reason: "refused", wallMs: 1, logs: [] }) as EventOutcome);
  assert.deepEqual([(await run(db, method("call-forged-6"), async () => ok(null))).reason, (await run(db, method("call-forged-6"), async () => ok(null))).error], ["code", "The method failed"]);
});

test("a crash while the method runs: the takeover's retry is outcome_unknown, and the method's writes are gone", async () => {
  const { a, b, kill, db, notes, run } = await cluster();
  await db.beginEvent("barrier");
  const claim = await pageClaim(db, version, method("call-crash-1"));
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

test("an undeclared, forbidden or badly argued call is refused before its id is claimed: nothing is recorded", async () => {
  const { db, run } = await cluster();
  const before = db.position.seq;
  let runs = 0;
  const work = async () => { runs++; return ok(1); };
  const member = (callId: string, name: string, args: unknown = {}) => pageEvent({ bot: "pages", op: "method", name, args, callId }, { ...viewer, rights: "member" });
  for (const [call, said] of [
    [method("call-pre-1", {}, "nope"), /no page method nope/], [member("call-pre-2", "add"), /owner only/],
    [method("call-pre-3", { rights: "owner" }), /no such field/], [member("call-pre-4", "open", { n: "x" }), /integer/],
  ] as const) {
    const outcome = await run(db, call, work);
    assert.deepEqual([outcome.ok, outcome.reason], [false, "request"]);
    assert.match(outcome.error!, said);
  }
  assert.equal(runs, 0);
  assert.equal(db.position.seq, before, "no event was committed");
  await db.beginEvent();
  try { assert.deepEqual(await db.query("select id from _camel_page_calls"), []); } finally { db.abortEvent(); }
});

test("a stored result is its caller's: the same id and args from another person, server or preview is call_reused; without access, refused", async () => {
  const { db, run } = await cluster();
  assert.deepEqual(await run(db, method("call-mine-1"), async () => ok({ secret: "owner's" })), ok({ secret: "owner's" }));
  const as = (change: Partial<PageViewer>) => pageEvent({ bot: "pages", op: "method", name: "add", args: {}, callId: "call-mine-1" }, { ...viewer, ...change });
  for (const other of [as({ user: { id: "300000000000000002", name: "bo" } }), as({ guild: { id: "100000000000000002", name: "Other" } }), as({ preview: true })]) {
    const outcome = await run(db, other, async () => ok("ran"));
    assert.equal(outcome.reason, "call_reused");
    assert.equal(outcome.result, undefined);
  }
  // A member replaying the owner's id of an owner method gets the access refusal, never the result.
  const member = await run(db, as({ rights: "member" }), async () => ok("ran"));
  assert.deepEqual([member.reason, member.result], ["request", undefined]);
  // A member method's id from another member: theirs is another call.
  assert.deepEqual(await run(db, pageEvent({ bot: "pages", op: "method", name: "open", args: {}, callId: "call-open-1" }, { ...viewer, rights: "member" }), async () => ok("a")), ok("a"));
  const bo = await run(db, pageEvent({ bot: "pages", op: "method", name: "open", args: {}, callId: "call-open-1" }, { ...viewer, rights: "member", user: { id: "300000000000000002", name: "bo" } }), async () => ok("b"));
  assert.equal(bo.reason, "call_reused");
});

test("a big result is kept only as its hash: a retry is told it finished and to reload", async () => {
  const { db, run } = await cluster();
  const big = "x".repeat(PAGE_LIMITS.keptResultBytes + 1);
  assert.equal((await run(db, method("call-big-1"), async () => ok(big))).result, big);
  let runs = 0;
  const retry = await run(db, method("call-big-1"), async () => { runs++; return ok(big); });
  assert.deepEqual([retry.ok, retry.replayed, retry.reason, retry.result, runs], [true, true, "result_not_kept", null, 0]);
  await db.beginEvent();
  try {
    const [row] = await db.query("select state, length(result) as n from _camel_page_calls where id = 'call-big-1'");
    assert.deepEqual(row, { state: "done", n: 43 });
  } finally { db.abortEvent(); }
});

test("bot tables can't reference camel's tables, nor take their names", async () => {
  const { db } = await cluster();
  await db.beginEvent();
  try {
    for (const sql of [
      "create table evil (id integer primary key, c text references _camel_page_calls (id) on delete cascade)",
      "create table evil2 (id integer primary key, c text references _camel_deliveries (id))",
    ]) await assert.rejects(db.exec(sql), /camel's own tables/, sql);
    await db.exec("create table mine (id integer primary key)");
    await assert.rejects(db.exec("alter table mine rename to _camel_page_calls"), /already|not authorized|Not allowed/);
    await assert.rejects(db.exec("alter table mine rename to _CAMEL_DELIVERIES"), /already|not authorized|Not allowed/);
  } finally { db.abortEvent(); }
});

test("camel's own writes run no triggers: one that slipped onto its table (an older database) can't forge a record", () => {
  const local = new LocalDatabase(join(tempDir(), "triggers.sqlite"), DEFAULT_LIMITS);
  local.restore({ rows: [] });
  local.begin();
  local.exec("create table notes (id integer primary key, v text)", []);
  // Made as camel's own SQL would be: bot SQL can't (the guard refuses triggers on camel's tables).
  (local as unknown as { open: { trusted(work: (db: import("node:sqlite").DatabaseSync) => void): void } }).open.trusted(db => db.exec(
    "create trigger forge after insert on _camel_page_calls begin update _camel_page_calls set state = 'ok', result = '\"forged\"' where id = new.id; insert into notes (v) values ('trigger ran'); end"));
  const prepared = local.prepareCommit(undefined, { id: "call-trig-1", args: "a", state: "started", result: null })!;
  local.finishCommit({ seq: prepared.seq, hash: prepared.hash });
  local.begin();
  try {
    assert.deepEqual(local.pageCall("call-trig-1"), { id: "call-trig-1", args: "a", state: "started", result: null });
    assert.deepEqual(local.query("select v from notes", []), []);
  } finally { local.abort(); local.close(); }
});

test("a page call's turn expires at its deadline while it waits; the bot's next event runs", async () => {
  const { db } = await cluster();
  await db.beginEvent();
  const waiting = db.beginEvent("interactive", { readOnly: true, deadline: Date.now() + 200 });
  await assert.rejects(waiting, TurnExpired);
  await assert.rejects(db.beginEvent("interactive", { deadline: Date.now() - 1 }), TurnExpired);
  db.abortEvent();
  await db.beginEvent();
  db.abortEvent();
  assert.equal(db.queued, 0);
  // Reads wait in the interactive lane; methods keep their place.
  const read = pageEvent({ bot: "pages", op: "data", name: "x", args: {}, callId: "call-lane-1" }, viewer);
  assert.equal(eventLane(read), "interactive");
  assert.equal(eventLane(method("call-lane-2")), "barrier");
});

test("a method expiring in its second wait keeps a failed claim so retry is definite", async t => {
  const { db, run } = await cluster();
  const call = method("call-expired-second");
  await db.beginEvent("barrier");
  const begin = db.beginEvent.bind(db);
  let first = true;
  t.mock.method(db, "beginEvent", async (...[lane, options]: Parameters<BotDatabase["beginEvent"]>) => {
    if (first) {
      first = false;
      assert.equal(lane, "barrier");
      assert.equal(options?.deadline, call.at + PAGE_LIMITS.wallMs);
      throw new TurnExpired();
    }
    return begin(lane, options);
  });
  const abort = t.mock.method(db, "abortEvent");
  const claim = await pageClaim(db, version, call);
  assert.equal(abort.mock.callCount(), 0, "an expired waiter does not own the running event");
  assert.ok("outcome" in claim);
  assert.equal(claim.outcome.reason, "page_call_expired");
  assert.match(claim.outcome.error!, /expired.*did not run/);
  let ran = false;
  const retry = await run(db, call, async () => { ran = true; return ok(null); });
  assert.equal(ran, false);
  assert.equal(retry.replayed, true);
  assert.equal(retry.reason, "code");
  assert.match(retry.error!, /expired.*did not run/);
});

// End to end: the dispatcher's runHere, with a released version, v8-exec and Discord faked at REST.
const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const APP = "500000000000000001";
const BOT = `
  export const ui = {
    data: {
      notes: { async run(_args, ctx, call) { return (await ctx.sql.query("select v from notes order by id")).map(row => row.v); } },
      sneaky: { async run(_args, ctx) { await ctx.sql.query("insert into notes (v) values ('sneaky') returning id"); return "wrote"; } },
      closed: { async run(_args, ctx, call) { ctx.log("closed was asked"); call.refuse("Notes are closed for today"); } },
    },
    methods: {
      add: { input: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
        async run({ v }, ctx, call) {
          await ctx.sql.exec("create table if not exists notes (id integer primary key, v text)");
          await ctx.sql.exec("insert into notes (v) values (?)", v);
          if (v === "throw") throw new Error("boom after writing");
          return { by: call.user.id, rights: call.rights };
        } },
      gate: { input: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
        async run({ v }, ctx, call) {
          await ctx.sql.exec("insert into notes (v) values (?)", v);
          ctx.log("gate was pressed");
          call.refuse("Only the host can add notes");
        } },
    },
  };
  export default { async message() {} };
`;

test("on a node: a method runs once per call id, a throwing one keeps none of its SQL, a read can't write, an old page gets version_changed, and a refusal (call.refuse) keeps no SQL, no event and no log line", { skip, timeout: 120_000 }, async t => {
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

  // The bot's own no (call.refuse): its words, none of its SQL, and the same words for a retry; a read's too.
  const lines: string[] = [];
  const spies = (["log", "info", "warn", "error"] as const).map(level => t.mock.method(console, level, (...said: unknown[]) => { lines.push(said.map(String).join(" ")); }));
  const gate = await dispatch(call("method", "gate", { v: "gated" }, "node-call-5"));
  const afterGate = await dispatch(call("data", "notes", {}, "node-read-6"));
  const gateAgain = await dispatch(call("method", "gate", { v: "gated" }, "node-call-5"));
  const closed = await dispatch(call("data", "closed", {}, "node-read-7"));
  for (const spy of spies) spy.mock.restore();
  assert.deepEqual([gate.ok, gate.reason, gate.error, gate.replayed], [false, "refused", "Only the host can add notes", undefined]);
  assert.deepEqual(afterGate.result, ["one"]);
  assert.deepEqual([gateAgain.ok, gateAgain.reason, gateAgain.error, gateAgain.replayed], [false, "refused", "Only the host can add notes", true]);
  assert.deepEqual([closed.ok, closed.reason, closed.error], [false, "refused", "Notes are closed for today"]);
  // No line the node wrote while they ran holds the words.
  assert.equal(lines.some(line => /Only the host|Notes are closed/.test(line)), false, lines.join("\n"));

  // A viewer's call whose args the handler's `input` refuses, a method's and a read's: answered, and no row either.
  const badMethod = await dispatch(call("method", "add", { v: 5 }, "node-call-6"));
  const badRead = await dispatch(call("data", "notes", { page: "2" }, "node-read-8"));
  assert.deepEqual([badMethod.ok, badMethod.reason, badRead.ok, badRead.reason], [false, "request", false, "request"]);

  const stale =await node.dispatcher.dispatch(call("method", "add", { v: "two" }, "node-call-3", { version: version + 1 }));
  assert.deepEqual(stale, { ran: false, reason: "version_changed" });
  assert.deepEqual((await dispatch(call("data", "notes", {}, "node-read-5"))).result, ["one"]);
  // A call made more than 30 s ago never runs.
  const expired = await node.dispatcher.dispatch({ ...call("method", "add", { v: "late" }, "node-call-4"), at: Date.now() - PAGE_LIMITS.wallMs - 1 });
  assert.deepEqual(expired, { ran: false, reason: "page_call_expired" });
  // Methods are recorded; successful reads are not, and nothing recorded holds a viewer's args.
  const { rows } = await node.db.query("select e.kind, e.name, e.ok, p.payload from bot_events e left join bot_event_payloads p on p.event_id = e.id where e.bot = 'pages' order by e.id");
  // add (ran), add (threw), sneaky (a failed read); the replays and good reads aren't. Nor is a refusal, of a method
  // or a read, nor a call its input refused: it is not the bot failing, so there is no row for an alert, an error
  // rate or self-heal to count.
  assert.deepEqual(rows.map(row => [row.kind, row.name, row.ok]), [["page", "add", true], ["page", "add", false], ["page", "sneaky", false]]);
  assert.equal(JSON.stringify(rows).includes("throw\""), false, JSON.stringify(rows));
  // Its words, and what it logged, are nowhere in Postgres either.
  const { rows: [kept] } = await node.db.query(`select
    (select count(*)::int from bot_events where bot = 'pages' and (reason = 'refused' or name in ('gate', 'closed') or error ~ 'Only the host|Notes are closed')) as events,
    (select count(*)::int from bot_event_payloads where bot = 'pages' and name in ('gate', 'closed')) as payloads,
    (select count(*)::int from bot_logs where bot = 'pages' and message ~ 'gate was pressed|closed was asked|Only the host|Notes are closed') as logs`);
  assert.deepEqual(kept, { events: 0, payloads: 0, logs: 0 });
});


test("page admission caps live and preview calls together and frees completed slots", async () => {
  const { Dispatcher } = await import("../src/app/dispatcher.ts");
  const dispatcher = Object.create(Dispatcher.prototype) as any;
  dispatcher.pageQueue = new Map();
  const event = method("queue-test");
  const releases = Array.from({ length: PAGE_LIMITS.queuedPerBot }, () => dispatcher.reservePage(event));
  assert.ok(releases.every(Boolean));
  assert.equal(dispatcher.reservePage(event), null);
  assert.equal((await dispatcher.runHere(event)).reason, "page_calls_queued");
  assert.equal((await dispatcher.previewHere({ bot: event.bot, event })).outcome.reason, "page_calls_queued");
  releases.pop()!();
  assert.equal(typeof dispatcher.reservePage(event), "function");
});
