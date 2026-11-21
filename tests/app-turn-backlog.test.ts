// A bot's events wait their turn on its owner (BotDatabase.beginEvent). When they wait long (a burst of clicks), the
// sender's forward times out and the inbox retries the event while it still waits there (2026-10-19's backlog): the
// retry joins the waiting run rather than queueing again (Dispatcher.runOnce), and an interaction that waited past the
// inbox's deadline, given up on already, is not run late. A bot's events queue in the order they came (bot-order.ts);
// messages addressed to it pass background work, and are shed only past their own cap; a background event's Discord
// call doesn't wait long on a rate limit while its bot is backlogged. Page calls waiting are counted apart: they never
// shed the bot's own events nor make it backlogged (ownBacklog). On a real node over Postgres, v8-exec and SQLite.
import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { ADDRESSED_CAP, BACKLOG_CAP, BACKLOGGED, moderationWaitAllowed, ownBacklog, shedAtBacklog, type Dispatched } from "../src/app/dispatcher.ts";
import { Inbox, INBOX_LIMITS } from "../src/app/inbox.ts";
import { pageEvent, type PageViewer } from "../src/app/page-calls.ts";
import { StorageTurns } from "../src/app/storage-turns.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore, type BotStore } from "../src/storage/index.ts";
import type { EventOutcome, InteractionEvent, MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const BOT_ID = "backlog";

const BOT = `
  export const ui = {
    data: { look: { access: "member", async run() { return "looked"; } } },
    methods: { press: { access: "member", async run() { return { done: "Pressed" }; } } },
  };
  export default {
    async message(event, ctx) {
      await ctx.sql.exec("create table if not exists runs (id integer primary key, what text not null)");
      await ctx.sql.exec("insert into runs (what) values (?)", event.message.content);
      if (event.message.content === "post") await ctx.discord.send(event.channel, "hi");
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
  /** A message in the bot's channel: addressed to it (its name, a mention), or not (`mentionsBot` false: background work). */
  const message = (content: string, delivery = `inbox:${snowflake()}`, mentionsBot = true): MessageEvent => ({
    kind: "message", bot: BOT_ID, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
    message: { id: snowflake(), content, mentionsBot }, delivery,
  });
  const click = (customId: string, id: string): InteractionEvent => ({
    kind: "interaction", bot: BOT_ID, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
    customId, interaction: { id, token: "token" }, delivery: `interaction:${id}`,
  });
  const runs = async () => (await node.dispatcher.previewQuery({ store: BOT_ID, sql: "select what from runs order by id" })).rows.map(([what]) => what);
  const store = (node.dispatcher as unknown as { options: { store: BotStore } }).options.store;
  return { node, rest, store, v8, message, click, runs };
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
  // A later retry finds the committed delivery and skips it without recording a drop.
  assert.deepEqual(await node.dispatcher.dispatch({ ...original }), { ran: false, reason: "the event was delivered already", skipped: true });
  assert.deepEqual(await runs(), ["first", "clicked"]);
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
    assert.deepEqual(await node.dispatcher.dispatch({ ...message("private", undefined, false), kind } as any),
      { ran: false, reason: "bot_overloaded", recorded: true });
  }
  const inbox = new Inbox({ db: node.db, node: "node-a", session: () => "test", dispatch: event => node.dispatcher.dispatch(event) });
  await inbox.submit("overloaded-row", [message("private inbox content", undefined, false)]);
  const { rows: [delivery] } = await node.db.query("select done_at, dropped, events from event_inbox where key = 'overloaded-row'");
  assert.ok(delivery.done_at);
  assert.equal(delivery.dropped, null);
  assert.deepEqual(delivery.events, [{ bot: BOT_ID, kind: "message" }]);
  assert.equal(await inbox.submit("overloaded-row", [message("retry", undefined, false)]), false);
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

function backloggedLines(t: TestContext): string[] {
  const lines: string[] = [], log = console.log;
  t.mock.method(console, "log", (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith('{"type":"event_turn_backlogged"')) lines.push(args[0]);
    else log(...args);
  });
  return lines;
}

test("cap boundary and protected event kinds", () => {
  for (const kind of ["message", "reaction", "member", "audit", "messageEdited", "messageDeleted"]) {
    assert.equal(shedAtBacklog({ kind } as any, BACKLOG_CAP), false);
    assert.equal(shedAtBacklog({ kind } as any, BACKLOG_CAP + 1), true);
  }
  for (const kind of ["command", "interaction", "authorized", "schedule", "agent", "tool", "speech", "voice", "boost"]) {
    assert.equal(shedAtBacklog({ kind } as any, 10_000, 10_000), false);
  }
  assert.equal(shedAtBacklog({ kind: "message", interaction: { id: "1" } } as any, 10_000, 10_000), false);
  // A message addressed to the bot: never for background work ahead of it; past ADDRESSED_CAP of its own lane.
  const addressed = { kind: "message", message: { mentionsBot: true } } as any;
  assert.equal(shedAtBacklog(addressed, 10_000, ADDRESSED_CAP), false);
  assert.equal(shedAtBacklog(addressed, 10_000, ADDRESSED_CAP + 1), true);
  assert.equal(shedAtBacklog({ kind: "message", message: { mentionsBot: false } } as any, BACKLOG_CAP + 1, 0), true);
});

test("messages addressed to the bot pass its background work and aren't shed for it; past their own cap they are", { skip, timeout: 60_000 }, async () => {
  const { node, store, message, click, runs } = await setup();
  await node.dispatcher.dispatch(message("first"));
  const db = await store.open(BOT_ID);
  await db.beginEvent();
  const background = Array.from({ length: BACKLOG_CAP + 1 }, () => db.beginEvent("background").then(() => db.commitEvent()));
  // A mention when the bot is past its background cap: queued, ahead of the background work.
  const mention = node.dispatcher.dispatch(message("mention"));
  await waitFor(() => db.waitingIn("interactive") === 1);
  // A flood of them: past ADDRESSED_CAP waiting in its lane, the next is shed; a click never is.
  const flood = Array.from({ length: ADDRESSED_CAP }, () => db.beginEvent("interactive").then(() => db.commitEvent()));
  assert.deepEqual(await node.dispatcher.dispatch(message("one too many")), { ran: false, reason: "bot_overloaded", recorded: true });
  const clicked = node.dispatcher.dispatch(click("priority", snowflake()));
  await waitFor(() => db.waitingIn("interactive") === ADDRESSED_CAP + 2);
  await db.commitEvent();
  assert.equal((await mention).ran, true);
  assert.equal((await clicked).ran, true);
  await Promise.all([...flood, ...background]);
  assert.deepEqual(await runs(), ["first", "mention", "priority"]);
});

test("a bot's messages queue in the order they came, though the first one's lookups took longest", { skip, timeout: 60_000 }, async () => {
  const { node, message, runs } = await setup();
  await node.dispatcher.dispatch(message("first"));
  const released = node.versions.releasedMetadata.bind(node.versions);
  let asked = 0;
  // The first one's release lookup is slow (a Postgres hiccup): before, the others queued, and ran, ahead of it.
  node.versions.releasedMetadata = async bot => {
    if (++asked === 1) await new Promise(resolve => setTimeout(resolve, 200));
    return released(bot);
  };
  let results: Dispatched[];
  try {
    results = await Promise.all(["one", "two", "three"].map(content => node.dispatcher.dispatch(message(content, undefined, false))));
  } finally {
    node.versions.releasedMetadata = released;
  }
  assert.ok(results.every(result => result.ran), JSON.stringify(results));
  assert.deepEqual(await runs(), ["first", "one", "two", "three"]);
  assert.equal(node.dispatcher.order.lines, 0, "every place let go");
});

test("a backlogged turn logs where its time went once a minute; a turn without backlog logs nothing", { skip, timeout: 60_000 }, async t => {
  const { node, rest, store, message } = await setup();
  const lines = backloggedLines(t);
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const first = await node.dispatcher.dispatch(message("post"));
  assert.ok(first.ran && first.outcome.ok);
  assert.equal(lines.length, 0, "no backlog");
  const db = await store.open(BOT_ID);
  const posts = () => rest.requests.filter(req => req.method === "POST" && req.path === `/channels/${CHANNEL}/messages`).length;
  const postBacklogged = async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    rest.handler = async req => {
      if (req.method === "POST" && req.path === `/channels/${CHANNEL}/messages`) await held;
      return req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
    };
    const before = posts();
    const posting = node.dispatcher.dispatch(message("post", undefined, false));
    let waiting: Promise<unknown>[] = [];
    try {
      await waitFor(() => posts() === before + 1);
      // One waiter takes the turn as it commits; BACKLOGGED are still behind that one when the line is written.
      waiting = Array.from({ length: BACKLOGGED + 1 }, () => db.beginEvent("background").then(() => db.commitEvent()));
      release();
      const result = await posting;
      assert.ok(result.ran && result.outcome.ok);
    } finally {
      release();
      await Promise.allSettled([posting, ...waiting]);
    }
  };
  await postBacklogged();
  assert.equal(lines.length, 1);
  const line = JSON.parse(lines[0]!);
  assert.equal(line.type, "event_turn_backlogged");
  assert.equal(line.bot, BOT_ID);
  assert.equal(line.kind, "message");
  assert.equal(line.ok, true);
  assert.equal(line.reason, undefined);
  assert.ok(line.backlog >= BACKLOGGED);
  assert.ok(line.discordCalls >= 1);
  assert.equal(line.slowestRoute, `POST /channels/${CHANNEL}/messages`);
  for (const field of ["turnMs", "handlerMs", "discordMs", "discordSentMs", "slowestMs", "limiterMs", "aiFetchMs", ...(line.cpuMs !== undefined ? ["cpuMs"] : [])]) {
    assert.ok(Number.isInteger(line[field]) && line[field] >= 0, `${field}: ${line[field]}`);
  }
  assert.deepEqual(Object.keys(line).sort(), [
    "type", "bot", "kind", "ok", "backlog", "turnMs", "handlerMs", "discordCalls", "discordMs", "discordSentMs", "slowestRoute", "slowestMs", "limiterMs", "aiFetchMs",
    ...(line.cpuMs !== undefined ? ["cpuMs"] : []),
  ].sort());
  assert.doesNotMatch(lines[0]!, /"post"|"hi"|"ana"|300000000000000001|inbox:|content|customId|error/);
  await postBacklogged();
  assert.equal(lines.length, 1, "the second backlogged turn within the minute isn't logged");
});

test("while its bot is backlogged, a background event's Discord call that would wait on a rate limit fails at once", { skip, timeout: 60_000 }, async t => {
  const { node, rest, store, message } = await setup();
  await node.dispatcher.dispatch(message("first"));
  const lines = backloggedLines(t);
  const db = await store.open(BOT_ID);
  const posts = () => rest.requests.filter(req => req.method === "POST" && req.path === `/channels/${CHANNEL}/messages`).length;
  // Discord makes the post wait 5 s.
  rest.handler = req => req.method === "POST" && req.path === `/channels/${CHANNEL}/messages`
    ? { status: 429, body: { message: "You are being rate limited.", retry_after: 5, global: false } }
    : req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : { body: {} };
  const posting = node.dispatcher.dispatch(message("post", undefined, false));
  await waitFor(() => posts() === 1);
  // Then the bot falls behind, with BACKLOGGED still waiting once this turn ends.
  const started = Date.now();
  const waiting = Array.from({ length: BACKLOGGED + 1 }, () => db.beginEvent("background").then(() => db.commitEvent()));
  const result = await posting;
  assert.ok(Date.now() - started < 2_000, `held ${Date.now() - started} ms, not Discord's 5 s`);
  assert.equal(result.ran, true);
  const { outcome } = result as { outcome: EventOutcome };
  assert.equal(outcome.ok, false);
  assert.match(outcome.error ?? "", /rate limited for \d+ ms: not waited for, as the bot's other events are waiting their turn/);
  assert.equal(posts(), 1, "not sent again");
  assert.equal(lines.length, 1);
  const line = JSON.parse(lines[0]!);
  assert.equal(line.ok, false);
  assert.equal(line.reason, outcome.reason);
  assert.equal(line.discordCalls, 1);
  assert.equal(line.slowestRoute, `POST /channels/${CHANNEL}/messages`);
  assert.doesNotMatch(lines[0]!, /rate limited|"post"|"hi"|content|customId|error/);
  await Promise.all(waiting);
});

test("a release that takes only messages addressed to it skips one routed to it before, as a retry would bring it", { skip, timeout: 60_000 }, async () => {
  const { node, v8, message, runs } = await setup();
  const { script, manifest } = await bundleBot({ "bot.ts": `export const manifest = { messageEvents: "addressed" };\n${BOT}` }, "bot.ts", { pool: v8 });
  await node.release(BOT_ID, (await node.versions.create(BOT_ID, script, manifest)).version);
  assert.deepEqual(await node.dispatcher.dispatch(message("chatter", undefined, false)), { ran: false, reason: "the bot takes only messages addressed to it", skipped: true });
  assert.equal((await node.dispatcher.dispatch(message("hello"))).ran, true);
  assert.deepEqual(await runs(), ["hello"]);
});

/** A member of the bot's server, with a page open. */
const viewer: PageViewer = { user: { id: "300000000000000002", name: "bo" }, rights: "member", guild: { id: GUILD, name: "Cafe" }, surface: "web", preview: false };

test("page calls waiting for the bot's turn are counted apart: however many wait, its own addressed and background messages aren't shed, and no overload is recorded", { skip, timeout: 60_000 }, async () => {
  const { node, store, message, runs } = await setup();
  await node.dispatcher.dispatch(message("first"));
  const db = await store.open(BOT_ID);
  await db.beginEvent();
  // Real page calls, a member's three reads and a press, each waiting for the turn as a page call.
  const pages = [
    ...[1, 2, 3].map(i => node.dispatcher.dispatch(pageEvent({ bot: BOT_ID, op: "data", name: "look", args: {}, callId: `backlog-read-${i}` }, viewer))),
    node.dispatcher.dispatch(pageEvent({ bot: BOT_ID, op: "method", name: "press", args: {}, callId: "backlog-press-1" }, viewer)),
  ];
  await waitFor(() => db.pages === 4);
  // As many more as pass every cap, standing in for page reads without running 200 handlers.
  const more = Array.from({ length: BACKLOG_CAP + 1 }, () => db.beginEvent("interactive", { page: true }).then(() => db.commitEvent()));
  assert.deepEqual([db.backlog, db.waitingIn("interactive")], [BACKLOG_CAP + 5, BACKLOG_CAP + 4]);
  assert.ok(db.backlog > BACKLOG_CAP && db.waitingIn("interactive") > ADDRESSED_CAP && db.backlog >= BACKLOGGED, "past every cap, counted together");
  // The bot's own: none waiting. So its moderation actions may wait for room, as when nothing waits.
  assert.deepEqual([ownBacklog(db), db.waitingIn("interactive", { pages: false })], [0, 0]);
  assert.equal(moderationWaitAllowed(ownBacklog(db), db.waitingIn("background")), Infinity);
  // A message addressed to the bot and a plain one join the line instead of being shed.
  const mention = node.dispatcher.dispatch(message("mention"));
  const plain = node.dispatcher.dispatch(message("plain", undefined, false));
  await waitFor(() => ownBacklog(db) === 2);
  await db.commitEvent();
  assert.equal((await mention).ran, true);
  assert.equal((await plain).ran, true);
  for (const page of await Promise.all(pages)) assert.ok(page.ran && page.outcome.ok, JSON.stringify(page));
  await Promise.all(more);
  assert.deepEqual(await runs(), ["first", "mention", "plain"]);
  const { rowCount } = await node.db.query("select 1 from bot_overloads where bot = $1", [BOT_ID]);
  assert.equal(rowCount, 0, "nothing dropped, so no overload notice for its owner");
});

test("page calls waiting don't make the bot backlogged: its background event's Discord call still waits out Discord's rate limit", { skip, timeout: 60_000 }, async () => {
  const { node, rest, store, message } = await setup();
  await node.dispatcher.dispatch(message("first"));
  const db = await store.open(BOT_ID);
  const posts = () => rest.requests.filter(req => req.method === "POST" && req.path === `/channels/${CHANNEL}/messages`).length;
  // Discord makes the first post wait 3 s: longer than a backlogged bot's background call may (BACKLOGGED_RATE_WAIT_MS).
  rest.handler = req => req.method === "POST" && req.path === `/channels/${CHANNEL}/messages` && posts() === 1
    ? { status: 429, body: { message: "You are being rate limited.", retry_after: 3, global: false } }
    : req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const posting = node.dispatcher.dispatch(message("post", undefined, false));
  await waitFor(() => posts() === 1);
  // Then more than BACKLOGGED page calls wait behind it: not the bot's own, so it is not backlogged.
  const waiting = Array.from({ length: BACKLOGGED + 1 }, () => db.beginEvent("interactive", { page: true }).then(() => db.commitEvent()));
  const result = await posting;
  assert.ok(result.ran && result.outcome.ok, JSON.stringify(result));
  assert.equal(posts(), 2, "sent again once Discord's wait was over");
  await Promise.all(waiting);
});

test("a bot whose turns go through StorageTurns (one with migrations): page reads waiting there are counted apart too, so its own addressed message isn't shed", { skip, timeout: 60_000 }, async () => {
  const { node, v8, message, runs } = await setup();
  // Migrations (none yet) put the bot's events through the dispatcher's StorageTurns, not its database's own queue.
  const { script, manifest } = await bundleBot({ "bot.ts": `export const manifest = { migrations: [] };\n${BOT}` }, "bot.ts", { pool: v8 });
  await node.release(BOT_ID, (await node.versions.create(BOT_ID, script, manifest)).version);
  await node.dispatcher.dispatch(message("first"));
  /** The dispatcher's StorageTurns for the bot (made when none is open: it goes once nothing uses it). */
  const storageQueue = () => (node.dispatcher as unknown as { storageQueue(key: string): StorageTurns }).storageQueue(BOT_ID);
  const turns = storageQueue();
  const held = await turns.enter("barrier");
  // Real page reads, each waiting in StorageTurns as a page call (the dispatcher's `page` flag).
  const pages = [1, 2, 3].map(i => node.dispatcher.dispatch(pageEvent({ bot: BOT_ID, op: "data", name: "look", args: {}, callId: `turns-read-${i}` }, viewer)));
  await waitFor(() => turns.pages === 3);
  // As many more as pass ADDRESSED_CAP, standing in for page reads.
  const more = Array.from({ length: ADDRESSED_CAP + 1 }, () => turns.enter("interactive", undefined, true).then(release => release()));
  assert.ok(turns.waitingIn("interactive") > ADDRESSED_CAP, "past the cap, counted together");
  assert.deepEqual([ownBacklog(turns), turns.waitingIn("interactive", { pages: false })], [0, 0]);
  // The bot's own addressed message joins the line instead of being shed.
  const mention = node.dispatcher.dispatch(message("mention"));
  await waitFor(() => ownBacklog(turns) === 1);
  held();
  assert.equal((await mention).ran, true);
  for (const page of await Promise.all(pages)) assert.ok(page.ran && page.outcome.ok, JSON.stringify(page));
  await Promise.all(more);
  assert.deepEqual(await runs(), ["first", "mention"]);
  const overloads = async () => (await node.db.query("select 1 from bot_overloads where bot = $1", [BOT_ID])).rowCount;
  assert.equal(await overloads(), 0, "nothing dropped, so no overload notice for its owner");
  // And it is this queue the shedding reads: as many of the bot's own addressed messages waiting there do shed the next.
  const later = storageQueue(), again = await later.enter("barrier");
  const own = Array.from({ length: ADDRESSED_CAP + 1 }, () => later.enter("interactive").then(release => release()));
  assert.deepEqual(await node.dispatcher.dispatch(message("one too many")), { ran: false, reason: "bot_overloaded", recorded: true });
  again();
  await Promise.all(own);
  assert.equal(await overloads(), 1);
});

test("StorageTurns counts page calls apart, as BotDatabase does", async () => {
  const turns = new StorageTurns();
  const held = await turns.enter("barrier");
  const waiting = [turns.enter("interactive", undefined, true), turns.enter("barrier", undefined, true), turns.enter("interactive"), turns.enter("background")];
  assert.deepEqual([turns.backlog, turns.pages, ownBacklog(turns)], [4, 2, 2]);
  assert.deepEqual([turns.waitingIn("interactive"), turns.waitingIn("interactive", { pages: false }), turns.waitingIn("background")], [2, 1, 1]);
  held();
  for (const turn of waiting) (await turn)();
  assert.deepEqual([turns.backlog, turns.pages], [0, 0]);
});
