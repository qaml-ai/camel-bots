import assert from "node:assert/strict";
import { test } from "node:test";
import { BotOrder } from "../src/app/bot-order.ts";
import type { Dispatched } from "../src/app/dispatcher.ts";
import { Inbox } from "../src/app/inbox.ts";
import type { MessageEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();

test("the sweep leaves a live-held old row alone and expires old unheld and dead-session rows", async () => {
  await db.query("insert into nodes (node, session, expires_at) values ('owner', 'live', now() + interval '1 hour'), ('dead', 'gone', now() - interval '1 second')");
  const events = JSON.stringify([{ kind: "schedule", bot: "test", name: "tick" }]);
  await db.query(`insert into event_inbox (key, events, node, session, created_at, due_at, attempts) values
    ('live', $1, 'owner', 'live', now() - interval '20 minutes', now() - interval '1 minute', 21),
    ('dead', $1, 'dead', 'gone', now() - interval '20 minutes', now() + interval '1 hour', 1),
    ('replaced', $1, 'owner', 'previous', now() - interval '20 minutes', now() + interval '1 hour', 1),
    ('unheld', $1, null, null, now() - interval '20 minutes', now() + interval '1 hour', 1)`, [events]);
  let dispatched = 0, givenUp = 0;
  const inbox = new Inbox({ db, node: "sweeper", session: () => "sweep", dispatch: async () => { dispatched++; throw new Error("expired events must not run"); }, onGiveUp: async () => { givenUp++; } });
  await inbox.sweep();
  await Promise.all([...inbox.running]);
  const { rows } = await db.query("select key, node, session, attempts, done_at, dropped from event_inbox order by key");
  assert.equal(dispatched, 0);
  assert.equal(givenUp, 3);
  const live = rows.find(row => row.key === "live");
  assert.deepEqual(live, { key: "live", node: "owner", session: "live", attempts: 21, done_at: null, dropped: null });
  for (const row of rows.filter(row => row.key !== "live")) {
    assert.equal(row.dropped, "expired", row.key);
    assert.ok(row.done_at, row.key);
    assert.equal(row.attempts, 2, row.key);
  }
});

test("shed events finish their inbox row, strip content and are neither retried nor inbox drops", async () => {
  let dispatched = 0, givenUp = 0;
  const inbox = new Inbox({ db, node: "shedder", session: () => "shed-session", dispatch: async () => {
    dispatched++;
    return { ran: false, reason: "bot_overloaded", recorded: true };
  }, onGiveUp: async () => { givenUp++; } });
  const events = [{ kind: "message", bot: "flooded", message: { content: "private message" } }] as any;
  assert.equal(await inbox.submit("shed", events), true);
  const { rows: [row] } = await db.query("select done_at, dropped, node, session, events, attempts from event_inbox where key = 'shed'");
  assert.ok(row.done_at);
  assert.equal(row.dropped, null);
  assert.equal(row.node, null);
  assert.equal(row.session, null);
  assert.deepEqual(row.events, [{ kind: "message", bot: "flooded" }]);
  assert.equal(row.attempts, 1);
  assert.equal(await inbox.submit("shed", events), false);
  await inbox.sweep();
  await Promise.all([...inbox.running]);
  assert.equal(dispatched, 1);
  assert.equal(givenUp, 0);
});

test("takeover paces a 500-row bot backlog, leaves room for other bots, and counts running rows", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into nodes (node, session, expires_at) values ('new-owner', 'live', now() + interval '1 hour')");
  await db.query(`insert into event_inbox (key, events, node, session)
    select 'raid-' || n, '[{"bot":"raid","kind":"message"}]'::jsonb, 'dead', 'gone' from generate_series(1, 500) n`);
  await db.query(`insert into event_inbox (key, events, node, session, due_at) values
    ('other', '[{"bot":"other","kind":"message"}]', 'dead', 'gone', now() + interval '1 second'),
    ('multi', '[{"bot":"raid","kind":"message"},{"bot":"other","kind":"message"}]', 'dead', 'gone', now() + interval '2 seconds')`);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const claimed: string[] = [];
  const inbox = new Inbox({ db, node: "new-owner", session: () => "live", dispatch: async event => {
    claimed.push(event.bot);
    await held;
    return { ran: false, reason: "done", skipped: true };
  } });
  try {
    await Promise.all([inbox.sweep(), inbox.sweep()]);
    assert.equal(claimed.filter(bot => bot === "raid").length, 20);
    assert.equal(claimed.filter(bot => bot === "other").length, 1);
    await inbox.sweep();
    assert.equal(claimed.length, 21, "running rows consume the next sweep's allowance");
    assert.equal((await db.query("select count(*)::int as n from event_inbox where node = 'dead' and done_at is null")).rows[0].n, 481);
    release();
    await Promise.all([...inbox.running]);
    await inbox.sweep();
    await Promise.all([...inbox.running]);
    assert.equal(claimed.filter(bot => bot === "raid").length, 40, "completed rows release capacity");
  } finally {
    release();
    await Promise.all([...inbox.running]);
  }
});

test("takeover skips locked rows and admits at most K rows for every bot in a multi-bot row", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into nodes (node, session, expires_at) values ('takeover', 'live', now() + interval '1 hour')");
  await db.query(`insert into event_inbox (key, events) values
    ('a', '[{"bot":"a","kind":"message"},{"bot":"b","kind":"message"}]'),
    ('b', '[{"bot":"b","kind":"message"}]'),
    ('c', '[{"bot":"c","kind":"message"}]')`);
  const lock = await db.connect();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const claimed: string[] = [];
  const inbox = new Inbox({ db, node: "takeover", session: () => "live", limits: { perBot: 1 }, dispatch: async event => {
    claimed.push(event.bot);
    await held;
    return { ran: false, reason: "done", skipped: true };
  } });
  try {
    await lock.query("begin");
    await lock.query("select key from event_inbox where key = 'c' for update");
    await inbox.sweep();
    // Row a's two bots, side by side; row b waits for bot b's room.
    assert.deepEqual(claimed, ["a", "b"]);
    await lock.query("rollback");
    await inbox.sweep();
    assert.deepEqual(claimed, ["a", "b", "c"]);
    release();
    await Promise.all([...inbox.running]);
    assert.deepEqual(claimed, ["a", "b", "c"]);
  } finally {
    await lock.query("rollback");
    lock.release();
    release();
    await Promise.all([...inbox.running]);
  }
});

const say = (bot: string, content: string, mentionsBot = false) => ({
  kind: "message", bot, guild: "100000000000000001", channel: "200000000000000001", user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
  message: { id: "400000000000000001", content, mentionsBot },
}) as MessageEvent;
const ran = { ran: true, node: "test", outcome: { ok: true, logs: [], wallMs: 0 } } as unknown as Dispatched;

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test("a row's bots run side by side: a chat bot's mention isn't held behind a slow bot in its channel", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const finished: string[] = [];
  const inbox = new Inbox({ db, node: "parallel", session: () => "parallel-session", dispatch: async event => {
    if (event.bot === "moderator") await held;
    finished.push(event.bot);
    return ran;
  } });
  // The moderation bot comes first in the row, as it would when it sorts first in the channel.
  const submitted = inbox.submit("side-by-side", [say("moderator", "chatty, hi"), say("chatty", "chatty, hi", true)]);
  await until(() => finished.length > 0);
  assert.deepEqual(finished, ["chatty"], "the chat bot ran while the moderation bot was busy");
  release();
  assert.equal(await submitted, true);
  assert.deepEqual(finished, ["chatty", "moderator"]);
  const { rows: [row] } = await db.query("select done_at from event_inbox where key = 'side-by-side'");
  assert.ok(row.done_at, "done once both have run");
});

test("a bot's events queue in the order they were submitted, though the first one's lookups took longest", async () => {
  const order = new BotOrder();
  const queued: string[] = [];
  // As the dispatcher does: its lookups first (the first message's slowest), then its place in its bot's line.
  const inbox = new Inbox({ db, node: "ordered", session: () => "ordered-session", order: bot => order.take(bot), dispatch: async (event, place) => {
    const { content } = (event as MessageEvent).message;
    await new Promise(resolve => setTimeout(resolve, content === "first" ? 100 : content === "second" ? 30 : 0));
    await place!.ready;
    queued.push(`${event.bot}:${content}`);
    place!.go();
    return ran;
  } });
  const submitted = ["first", "second", "third"].map((content, i) => inbox.submit(`ordered-${i}`, [say("ordered-bot", content), say("other-bot", content)]));
  assert.deepEqual(await Promise.all(submitted), [true, true, true]);
  const of = (bot: string) => queued.filter(entry => entry.startsWith(`${bot}:`)).map(entry => entry.slice(bot.length + 1));
  assert.deepEqual(of("ordered-bot"), ["first", "second", "third"]);
  assert.deepEqual(of("other-bot"), ["first", "second", "third"]);
  // A key seen before runs nothing, and its places are let go: no line is left waiting.
  assert.equal(await inbox.submit("ordered-0", [say("ordered-bot", "again")]), false);
  assert.equal(order.lines, 0);
});
