// A bot's events wait their turn on its owner (BotDatabase.beginEvent). When they wait long (a burst of clicks), the
// sender's forward times out and the inbox retries the event while it still waits there (2026-10-19's backlog): the
// retry joins the waiting run rather than queueing again (Dispatcher.runOnce), and an interaction that waited past the
// inbox's deadline, given up on already, is not run late. On a real node over Postgres, v8-exec and SQLite.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { BACKLOG_CAP, shedAtBacklog } from "../src/app/dispatcher.ts";
import { Inbox, INBOX_LIMITS } from "../src/app/inbox.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore, type BotStore } from "../src/storage/index.ts";
import type { InteractionEvent, MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const BOT_ID = "backlog";

const BOT = `
  export default {
    async message(event, ctx) {
      await ctx.sql.exec("create table if not exists runs (id integer primary key, what text not null)");
      await ctx.sql.exec("insert into runs (what) values (?)", event.message.content);
    },
    async interaction(event, ctx) {
      await ctx.sql.exec("create table if not exists runs (id integer primary key, what text not null)");
      await ctx.sql.exec("insert into runs (what) values (?)", event.customId);
    },
  };
`;

/** A snowflake made `ago` ms in the past, as Discord's interaction ids carry when they were made. */
const madeAgo = (ago: number) => String((BigInt(Date.now() - ago) - 1420070400000n) << 22n);

async function setup() {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : { body: {} };
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 2 });
  const node: BotsNode = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false },
  });
  after(async () => {
    await node.crash().catch(() => {});
    v8.close();
    await rest.stop();
  });
  const { script, manifest } = await bundleBot({ "bot.ts": BOT }, "bot.ts", { pool: v8 });
  await node.directory.upsertBot({ id: BOT_ID, name: BOT_ID, description: "Records its runs" });
  await node.directory.bind(BOT_ID, GUILD, [CHANNEL]);
  await node.release(BOT_ID, (await node.versions.create(BOT_ID, script, manifest)).version);
  const message = (content: string, delivery = `inbox:${snowflake()}`): MessageEvent => ({
    kind: "message", bot: BOT_ID, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
    message: { id: snowflake(), content, mentionsBot: true }, delivery,
  });
  const click = (customId: string, id: string): InteractionEvent => ({
    kind: "interaction", bot: BOT_ID, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
    customId, interaction: { id, token: "token" }, delivery: `interaction:${id}`,
  });
  const runs = async () => (await node.dispatcher.previewQuery({ store: BOT_ID, sql: "select what from runs order by id" })).rows.map(([what]) => what);
  return { node, message, click, runs };
}

test("a retry of a delivery still running or waiting its turn joins that run: the handler runs once, and both are told it ran", { skip, timeout: 60_000 }, async () => {
  const { node, message, runs } = await setup();
  await node.dispatcher.dispatch(message("first"));
  // The original is held before it runs (as behind the bot's other events) until its retry has reached the owner too.
  // Concurrent events of a bot have no order among them: a test that relied on one was flaky (2026-10-19, CI).
  const dispatcher = node.dispatcher as unknown as { runHere(event: MessageEvent): Promise<unknown>; runOnce(event: MessageEvent): Promise<unknown> };
  const runHere = dispatcher.runHere.bind(dispatcher), runOnce = dispatcher.runOnce.bind(dispatcher);
  let release!: () => void, arrived!: () => void, ranHere = 0, asked = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const bothArrived = new Promise<void>(resolve => { arrived = resolve; });
  dispatcher.runHere = async event => { ranHere++; await held; return runHere(event); };
  dispatcher.runOnce = event => { if (++asked === 2) arrived(); return runOnce(event); };
  const original = message("clicked");
  const run = node.dispatcher.dispatch(original);
  const retry = node.dispatcher.dispatch({ ...original });
  await bothArrived;
  release();
  const [ran, retried] = await Promise.all([run, retry]);
  assert.equal(ranHere, 1);
  assert.equal(ran.ran, true);
  assert.deepEqual(retried, ran);
  assert.deepEqual(await runs(), ["first", "clicked"]);
  // Once it has run, a later retry finds it delivered, as before.
  assert.deepEqual(await node.dispatcher.dispatch({ ...original }), { ran: false, reason: "the event was delivered already" });
});

test("concurrent owner events share one script load and one immutable version", { skip, timeout: 60_000 }, async () => {
  const { node, message } = await setup();
  const get = node.versions.get.bind(node.versions), shared = node.versions.shared.bind(node.versions);
  let release!: () => void, arrived!: () => void, loads = 0, requests = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const allArrived = new Promise<void>(resolve => { arrived = resolve; });
  const versions: unknown[] = [];
  node.versions.get = async (...args) => { loads++; await held; return get(...args); };
  node.versions.shared = async (...args) => {
    const value = shared(...args);
    if (++requests === 10) arrived();
    const version = await value;
    versions.push(version);
    return version;
  };
  const runs = Array.from({ length: 10 }, (_, i) => node.dispatcher.dispatch(message(`event-${i}`)));
  try {
    await allArrived;
    assert.equal(loads, 1);
    release();
    assert.ok((await Promise.all(runs)).every(result => result.ran));
    assert.ok(versions.every(version => version === versions[0]));
  } finally {
    release();
    await Promise.allSettled(runs);
    node.versions.get = get;
    node.versions.shared = shared;
  }
});

test("an interaction that waited for its turn past the inbox's deadline is not run late; a recent one is", { skip, timeout: 60_000 }, async () => {
  const { node, click, runs } = await setup();
  const late = await node.dispatcher.dispatch(click("late", madeAgo(INBOX_LIMITS.maxAgeMs + 30_000)));
  assert.equal(late.ran, false);
  assert.match((late as { reason: string }).reason, /waited too long/);
  assert.equal((late as { retry?: boolean }).retry, undefined);
  assert.equal((await node.dispatcher.dispatch(click("recent", madeAgo(60_000)))).ran, true);
  assert.deepEqual(await runs(), ["recent"]);
});

test("the cap sheds background events, while interactions jump the backlog and schedules still run", { skip, timeout: 60_000 }, async () => {
  const { node, message, click, runs } = await setup();
  await node.dispatcher.dispatch(message("first"));
  const store = (node.dispatcher as unknown as { options: { store: BotStore } }).options.store;
  const db = await store.open(BOT_ID);
  await db.beginEvent();
  // Fill the real serial queue without asking the sandbox to run 201 handlers.
  const waiting = Array.from({ length: BACKLOG_CAP + 1 }, () => db.beginEvent("background").then(() => db.commitEvent()));
  assert.equal(db.backlog, BACKLOG_CAP + 1);
  const shared = node.versions.shared.bind(node.versions);
  node.versions.shared = async () => { throw new Error("shed events must not load scripts"); };
  for (const kind of ["message", "reaction", "member", "audit", "messageEdited", "messageDeleted"] as const) {
    assert.deepEqual(await node.dispatcher.dispatch({ ...message("private"), kind } as any),
      { ran: false, reason: "bot_overloaded", recorded: true });
  }
  const inbox = new Inbox({ db: node.db, node: "node-a", session: () => "test", dispatch: event => node.dispatcher.dispatch(event) });
  await inbox.submit("overloaded-row", [message("private inbox content")]);
  const { rows: [delivery] } = await node.db.query("select done_at, dropped, events from event_inbox where key = 'overloaded-row'");
  assert.ok(delivery.done_at);
  assert.equal(delivery.dropped, null);
  assert.deepEqual(delivery.events, [{ bot: BOT_ID, kind: "message" }]);
  assert.equal(await inbox.submit("overloaded-row", [message("retry")]), false);
  node.versions.shared = shared;
  const clicked = node.dispatcher.dispatch(click("priority", snowflake()));
  const scheduled = node.dispatcher.dispatch({ kind: "schedule", bot: BOT_ID, name: "tick", guild: null, channel: null, user: null,
    at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() });
  // Wait for both dispatches to reach beginEvent, without using timing to establish ordering.
  await waitFor(() => db.backlog === BACKLOG_CAP + 3);
  await db.commitEvent();
  assert.equal((await clicked).ran, true);
  await Promise.all(waiting);
  assert.equal((await scheduled).ran, true);
  assert.deepEqual(await runs(), ["first", "priority"]);
  const { rows: [row] } = await node.db.query("select dropped from bot_overloads where bot = $1", [BOT_ID]);
  assert.equal(Number(row.dropped), 7);
});

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("dispatches did not reach the event queue");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test("cap boundary and protected event kinds", () => {
  for (const kind of ["message", "reaction", "member", "audit", "messageEdited", "messageDeleted"]) {
    assert.equal(shedAtBacklog({ kind } as any, BACKLOG_CAP), false);
    assert.equal(shedAtBacklog({ kind } as any, BACKLOG_CAP + 1), true);
  }
  for (const kind of ["command", "interaction", "authorized", "schedule", "agent", "tool", "speech", "voice", "boost"]) {
    assert.equal(shedAtBacklog({ kind } as any, 10_000), false);
  }
  assert.equal(shedAtBacklog({ kind: "message", interaction: { id: "1" } } as any, 10_000), false);
});
