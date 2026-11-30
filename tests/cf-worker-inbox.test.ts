import assert from "node:assert/strict";
import { test } from "node:test";
import type { Dispatched } from "../src/app/dispatcher.ts";
import type { BotEvent } from "../src/types.ts";
import { INBOX_SWEEP_PER_BOT, WorkerInbox, abandonInboxRows, claimInboxSweep, createWorkerNode, handleWorkerQueue, scheduleDispatchItem } from "../cloudflare-worker/src/worker-node.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();

const RAN: Dispatched = { ran: true, node: "cf-worker", outcome: { ok: true, wallMs: 1, logs: [] } };
const OWNER_LOST: Dispatched = { ran: false, reason: "Workerd sandbox connection closed", retry: true };
const DB_HICCUP: Dispatched = { ran: false, reason: "Connection terminated due to connection timeout", retry: true };

function command(bot: string, id: string): BotEvent {
  return { kind: "command", bot, guild: "g1", channel: "c1", user: { id: "u1", name: "someone" }, at: Date.now(), name: "ping", options: {}, interaction: { id, token: "token" } } as unknown as BotEvent;
}
function message(bot: string, delivery?: string): BotEvent {
  return { kind: "message", bot, guild: "g1", channel: "c1", user: { id: "u1", name: "someone" }, at: Date.now(), message: { id: "m1", content: "private words" }, ...(delivery ? { delivery } : {}) } as unknown as BotEvent;
}

async function row(key: string) {
  const { rows: [found] } = await db.query<{ session: string | null; attempts: number; done_at: Date | null; dropped: string | null; events: unknown; due_in_ms: number }>(
    "select session, attempts, done_at, dropped, events, extract(epoch from due_at - now()) * 1000 as due_in_ms from event_inbox where key = $1",
    [key],
  );
  return found!;
}

test("a run its owner could not take is let go with a backoff, woken, and run again under the same delivery key until it runs", async () => {
  const seen: string[] = [];
  const wakes: Array<{ key: string; attempts: number; delayMs: number }> = [];
  const results: Dispatched[] = [OWNER_LOST, DB_HICCUP];
  const dispatch = async (_event: BotEvent, delivery: string) => {
    seen.push(delivery);
    return results.shift() ?? RAN;
  };
  const wake = async ({ key, attempts }: { key: string; attempts: number }, delayMs: number) => { wakes.push({ key, attempts, delayMs }); };
  const inbox = new WorkerInbox({ db, node: "cf-worker-first-inbox", session: "first", dispatch, wake });

  assert.equal(await inbox.submit("int:1", [command("b1", "1")]), true);
  let held = await row("int:1");
  // Let go to be tried again: not done (before, a `retry` came back and the row was marked done).
  assert.equal(held.done_at, null);
  assert.equal(held.session, null);
  assert.ok(held.due_in_ms > 0 && held.due_in_ms <= 1_000, String(held.due_in_ms));
  assert.deepEqual(wakes, [{ key: "int:1", attempts: 1, delayMs: 1_000 }]);

  // Its wake-up comes to another invocation, which joins the cluster before it takes the row: this time the run hits a
  // database hiccup, so again, 2 s later.
  let joins = 0;
  const woken = new WorkerInbox({ db, node: "cf-worker-second-inbox", session: "second", dispatch, wake, join: async () => { joins++; } });
  assert.equal(await woken.retry("int:1", 1), "retry");
  assert.equal(joins, 1);
  held = await row("int:1");
  assert.equal(held.attempts, 2);
  assert.equal(held.done_at, null);
  assert.deepEqual(wakes.at(-1), { key: "int:1", attempts: 2, delayMs: 2_000 });
  // A late or second wake-up for the first try finds it tried since: it would skip the backoff, so it does nothing.
  assert.equal(await woken.retry("int:1", 1), "none");
  assert.equal((await row("int:1")).attempts, 2);

  assert.equal(await woken.retry("int:1", 2), "ran");
  held = await row("int:1");
  assert.equal(held.attempts, 3);
  assert.ok(held.done_at);
  assert.equal(held.dropped, null);
  assert.equal(held.session, null);
  // Each try carried the same delivery key, which the bot's database records: once into the bot.
  assert.deepEqual(seen, ["int:1", "int:1", "int:1"]);
  // Done: a late or second wake-up runs nothing, nor does the same key written again.
  assert.equal(await woken.retry("int:1", 3), "none");
  assert.equal(await inbox.submit("int:1", [command("b1", "1")]), false);
  assert.equal(seen.length, 3);
});

test("a wake-up takes only a row that was let go, and holds it past the cron's due rows while it runs", async () => {
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const running = new WorkerInbox({ db, node: "cf-worker-slow-inbox", session: "slow", dispatch: async () => { runs++; await gate; return RAN; } });
  const other = new WorkerInbox({ db, node: "cf-worker-other-inbox", session: "other", dispatch: async () => { runs++; return RAN; } });
  const first = running.submit("gw:held", [message("b1")]);
  while ((await row("gw:held").catch(() => undefined))?.session !== "slow") await new Promise((resolve) => setTimeout(resolve, 5));
  // Held by a live run: not taken.
  assert.equal(await other.retry("gw:held"), "none");
  release();
  assert.equal(await first, true);
  assert.equal(runs, 1);

  // Let go after a retry, its wake-up takes it: while that run goes on, the row is not due, so the cron's sweep and its
  // give-up (step 4b, which takes rows past 3 tries) leave it alone.
  await db.query(`insert into event_inbox (key, events, node, session, attempts, due_at) values
    ('gw:let-go', $1, null, null, 3, now() - interval '1 second')`, [JSON.stringify([message("b1", "gw:let-go:0")])]);
  let letGo!: () => void;
  const slow = new Promise<void>((resolve) => { letGo = resolve; });
  const retrying = new WorkerInbox({ db, node: "cf-worker-retry-inbox", session: "retrying", dispatch: async () => { await slow; return RAN; } });
  const retried = retrying.retry("gw:let-go");
  while ((await row("gw:let-go")).session !== "retrying") await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok((await row("gw:let-go")).due_in_ms > 60_000);
  letGo();
  assert.equal(await retried, "ran");
  assert.ok((await row("gw:let-go")).done_at);
});

test("only the first tries are woken through the queue; later ones are the cron's", async () => {
  const wakes: Array<{ key: string; attempts: number }> = [];
  const inbox = new WorkerInbox({
    db, node: "cf-worker-capped-inbox", session: "capped",
    dispatch: async () => OWNER_LOST,
    wake: async (wake) => { wakes.push(wake); },
  });
  assert.equal(await inbox.submit("int:2", [command("b2", "2")]), true);
  for (let attempts = 1; attempts <= 4; attempts++) assert.equal(await inbox.retry("int:2", attempts), "retry");
  // Tries 1-4 woken after 1, 2, 4 and 8 s; the fifth is left to the cron (before, a job per try, ~15k a minute in a
  // hiccup everywhere, on the queue schedules and feeds share).
  assert.deepEqual(wakes.map((wake) => wake.attempts), [1, 2, 3, 4]);
  const left = await row("int:2");
  assert.equal(left.done_at, null);
  assert.equal(left.session, null);
  assert.equal(left.attempts, 5);
});

test("a run that outlived its hold does not finish a row the cron took again", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const inbox = new WorkerInbox({ db, node: "cf-worker-late-inbox", session: "late", dispatch: async () => { await gate; return RAN; } });
  const run = inbox.submit("gw:late", [message("b1")]);
  while ((await row("gw:late").catch(() => undefined))?.session !== "late") await new Promise((resolve) => setTimeout(resolve, 5));
  // The cron's sweep took it as a dead invocation's (claimInboxSweep).
  await db.query("update event_inbox set node = 'cf-worker', session = 'cron', attempts = attempts + 1 where key = 'gw:late'");
  release();
  assert.equal(await run, true);
  const taken = await row("gw:late");
  assert.equal(taken.done_at, null);
  assert.equal(taken.session, "cron");
});

test("a throw comes back once the row's events settle, the row let go for the caller's retry or the cron's sweep", async () => {
  const ran: string[] = [];
  const wakes: string[] = [];
  const inbox = new WorkerInbox({
    db, node: "cf-worker-throwing-inbox", session: "throwing",
    dispatch: async (event) => {
      if (event.bot === "broken") throw new Error("released version lookup failed");
      ran.push(event.bot);
      return RAN;
    },
    wake: async ({ key }) => { wakes.push(key); },
  });
  await assert.rejects(inbox.submit("gw:throws", [message("broken"), message("fine")]), /released version lookup failed/);
  // The other event still ran (its delivery key keeps the sweep's re-run from running it twice).
  assert.deepEqual(ran, ["fine"]);
  // Let go, not held by this live invocation: a re-sent item (runClaimed) or the next sweep takes it at once.
  const left = await row("gw:throws");
  assert.equal(left.done_at, null);
  assert.equal(left.session, null);
  assert.deepEqual(wakes, []);
});

test("runClaimed settles a row the sweep claimed by the dispatcher's answer, and never takes a live run's or a done row", async () => {
  const answers: Dispatched[] = [OWNER_LOST];
  const seen: string[] = [];
  const wakes: Array<{ key: string; attempts: number }> = [];
  const consumer = new WorkerInbox({
    db, node: "cf-worker-consumer-inbox", session: "consumer",
    dispatch: async (_event, delivery) => { seen.push(delivery); return answers.shift() ?? RAN; },
    wake: async (wake) => { wakes.push(wake); },
  });
  const events = [message("b1", "gw:claimed:0"), message("b2")];
  await db.query("insert into event_inbox (key, events, node, session, created_at) values ('gw:claimed', $1, null, null, now() - interval '1 minute')", [JSON.stringify(events)]);
  const [claimed] = (await claimInboxSweep(db, "cron")).filter((r) => r.key === "gw:claimed");
  assert.ok(claimed);
  // The claim is due again 3 minutes on: the next tick's sweep and step 4b leave it to its run.
  assert.ok((await row("gw:claimed")).due_in_ms > 120_000);
  assert.deepEqual((await claimInboxSweep(db, "cron-2")).filter((r) => r.key === "gw:claimed"), []);

  // A `retry` lets it go (before, this path marked it done whatever the dispatcher said), woken after its backoff.
  assert.equal(await consumer.runClaimed(claimed.key, claimed.events), "retry");
  let settled = await row("gw:claimed");
  assert.equal(settled.done_at, null);
  assert.equal(settled.session, null);
  assert.equal(settled.attempts, 2);
  assert.deepEqual(wakes, [{ key: "gw:claimed", attempts: 2 }]);
  assert.equal(await consumer.retry("gw:claimed", 2), "ran");
  settled = await row("gw:claimed");
  assert.ok(settled.done_at);
  assert.deepEqual(seen, ["gw:claimed:0", "gw:claimed:1", "gw:claimed:0", "gw:claimed:1"]);
  // Done: a late copy of the claim runs nothing.
  assert.equal(await consumer.runClaimed(claimed.key, claimed.events), "none");
  assert.equal(seen.length, 4);

  // Given up by step 4b: not run, and not marked done over it.
  await db.query("insert into event_inbox (key, events, attempts, done_at, dropped) values ('gw:given-up', $1, 3, now(), 'attempts')", [JSON.stringify([message("b1")])]);
  assert.equal(await consumer.runClaimed("gw:given-up", [message("b1")]), "none");
  assert.equal((await row("gw:given-up")).dropped, "attempts");
  assert.equal(seen.length, 4);

  // Held by a live run (its invocation's heartbeat): left to it, so no two runs have it at once.
  await db.query("insert into nodes (node, session, expires_at) values ('cf-worker-live-inbox', 'live', now() + interval '5 minutes') on conflict (node) do update set session = excluded.session, expires_at = excluded.expires_at");
  await db.query("insert into event_inbox (key, events, node, session) values ('gw:live', $1, 'cf-worker-live-inbox', 'live')", [JSON.stringify([message("b1")])]);
  assert.equal(await consumer.runClaimed("gw:live", [message("b1")]), "none");
  assert.equal((await row("gw:live")).session, "live");
  assert.equal(seen.length, 4);

  // Never written (its write failed, and the batch sent it back as already in the inbox): run from the item, as before.
  assert.equal(await consumer.runClaimed("gw:never-written", [message("b3")]), "ran");
  assert.deepEqual(seen.slice(4), ["gw:never-written"]);
});

test("a one-off alarm whose answer is lost keeps its claim and retries under the same delivery key without firing twice", async (t) => {
  const delivered = new Set<string>();
  const deliveriesSeen: string[] = [];
  let handlerRuns = 0;
  let attempt = 0;
  let nodeRef!: ReturnType<typeof createWorkerNode>;
  const node = createWorkerNode({}, {
    db, mode: "dispatch",
    onDispatchEvent: async (event, deliveryKey) => {
      const delivery = ("delivery" in event && event.delivery) || deliveryKey;
      deliveriesSeen.push(delivery);
      assert.equal(event.kind, "schedule");
      assert.equal(await nodeRef.schedules!.take(event), true, "claim still matches across inbox retries");
      if (delivered.has(delivery)) {
        await nodeRef.schedules!.done(event);
        return { ran: false, reason: "the event was delivered already", skipped: true };
      }
      attempt++;
      // Attempt 1: handler executes and commits its delivery in BotShardDO, then the response is lost.
      handlerRuns++;
      delivered.add(delivery);
      if (attempt === 1) return { ran: false, retry: true, reason: "Workerd sandbox connection closed (1006)" };
      await nodeRef.schedules!.done(event);
      return RAN;
    },
  });
  nodeRef = node;
  t.after(() => node.close());
  assert.ok(node.schedules && node.inbox);
  await node.schedules.at("alarm-bot", "giveaway:end", 1_000);
  await db.query("update bot_schedules set next_at = now() where bot = 'alarm-bot' and name = 'giveaway:end'");
  const [alarm] = await node.schedules.claimDue(1);
  assert.ok(alarm?.once && alarm.claim);

  const item = scheduleDispatchItem(alarm);
  await node.inbox.accept(item.key, item.events);
  // After the lost answer: claim stays held (NOT released to a new claim) and inbox stays pending for retry.
  const { rows: afterLoss } = await db.query("select claim, taken_at is not null as taken, attempts from bot_schedules where bot = 'alarm-bot' and name = 'giveaway:end'");
  assert.deepEqual(afterLoss, [{ claim: alarm.claim, taken: true, attempts: 1 }]);
  const pending = await row(item.key);
  assert.equal(pending.done_at, null);
  assert.equal(pending.session, null);

  // Retry through WorkerInbox carries the exact same claim and delivery key: sees delivered=true, deletes alarm, never runs twice.
  assert.equal(await node.inbox.retry(item.key, 1), "ran");
  assert.equal(handlerRuns, 1, "one-off alarm handler must run once, never twice after a lost answer");
  assert.deepEqual(deliveriesSeen, [item.key, item.key]);
  assert.equal((await db.query("select count(*)::int as n from bot_schedules where bot = 'alarm-bot' and name = 'giveaway:end'")).rows[0].n, 0);
  assert.ok((await row(item.key)).done_at);
});

test("a thrown one-off alarm dispatch keeps its claim for inbox retry under the same delivery key", async (t) => {
  let calls = 0;
  let nodeRef!: ReturnType<typeof createWorkerNode>;
  const seenClaims: Array<string | undefined> = [];
  const seenDeliveries: string[] = [];
  const node = createWorkerNode({}, {
    db, mode: "dispatch",
    onDispatchEvent: async (event, deliveryKey) => {
      calls++;
      assert.equal(event.kind, "schedule");
      seenClaims.push(event.claim);
      seenDeliveries.push(("delivery" in event && event.delivery) || deliveryKey);
      assert.equal(await nodeRef.schedules!.take(event), true);
      if (calls === 1) throw new Error("network reset after commit");
      await nodeRef.schedules!.done(event);
      return { ran: false, reason: "the event was delivered already", skipped: true };
    },
  });
  nodeRef = node;
  t.after(() => node.close());
  assert.ok(node.schedules && node.inbox);
  await node.schedules.at("alarm-bot", "reminder:42", 1_000);
  await db.query("update bot_schedules set next_at = now() where bot = 'alarm-bot' and name = 'reminder:42'");
  const [alarm] = await node.schedules.claimDue(1);
  assert.ok(alarm?.once && alarm.claim);

  const item = scheduleDispatchItem(alarm);
  await assert.rejects(() => node.inbox!.accept(item.key, item.events), /network reset after commit/);
  const { rows: afterThrow } = await db.query("select claim, taken_at is not null as taken from bot_schedules where bot = 'alarm-bot' and name = 'reminder:42'");
  assert.deepEqual(afterThrow, [{ claim: alarm.claim, taken: true }]);
  assert.equal((await row(item.key)).done_at, null);

  assert.equal(await node.inbox.runClaimed(item.key, item.events), "ran");
  assert.deepEqual(seenClaims, [alarm.claim, alarm.claim]);
  assert.deepEqual(seenDeliveries, [item.key, item.key]);
  assert.equal((await db.query("select count(*)::int as n from bot_schedules where bot = 'alarm-bot' and name = 'reminder:42'")).rows[0].n, 0);
  assert.ok((await row(item.key)).done_at);
});

test("a row's events run side by side, each under its own delivery key", async () => {
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const inbox = new WorkerInbox({
    db, node: "cf-worker-parallel-inbox", session: "parallel",
    dispatch: async (event, delivery) => {
      started.push(`${event.bot}@${delivery}`);
      await gate;
      return RAN;
    },
  });
  const run = inbox.submit("app:1:MESSAGE_CREATE:9", [message("slow-mod", "app:1:MESSAGE_CREATE:9:0"), message("chat", "app:1:MESSAGE_CREATE:9:1"), message("third")]);
  while (started.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  // All three started before the first finished (before, the chat bot waited for the moderation bot's whole run).
  assert.deepEqual(started, ["slow-mod@app:1:MESSAGE_CREATE:9:0", "chat@app:1:MESSAGE_CREATE:9:1", "third@app:1:MESSAGE_CREATE:9:2"]);
  release();
  assert.equal(await run, true);
  const done = await row("app:1:MESSAGE_CREATE:9");
  assert.ok(done.done_at);
  // What they said is not kept once they ran.
  assert.deepEqual(done.events, [{ bot: "slow-mod", kind: "message" }, { bot: "chat", kind: "message" }, { bot: "third", kind: "message" }]);
});

test("step 4b never gives up a row a live invocation holds (its run queued in the bot's line), and tells no one", async () => {
  await db.query("insert into nodes (node, session, expires_at) values ('cf-worker-busy-inbox', 'busy', now() + interval '10 minutes') on conflict (node) do update set session = excluded.session, expires_at = excluded.expires_at");
  const events = JSON.stringify([command("b5", "5")]);
  await db.query(`insert into event_inbox (key, events, node, session, attempts, created_at, due_at) values
    ('int:held-past-due', $1, 'cf-worker-busy-inbox', 'busy', 20, now() - interval '4 minutes', now() - interval '1 minute'),
    ('int:dead-past-due', $1, 'cf-worker-dead-inbox', 'gone', 20, now() - interval '4 minutes', now() - interval '1 minute')`, [events]);
  const given = (await abandonInboxRows(db)).filter((r) => r.key.endsWith("-past-due"));
  // Only the dead holder's row: the live one's run settles it itself (before, it was given up mid-run, its person told
  // it failed, and the run then went ahead).
  assert.deepEqual(given.map((r) => r.key), ["int:dead-past-due"]);
  assert.equal(given[0]!.waiting?.length, 1);
  const held = await row("int:held-past-due");
  assert.equal(held.done_at, null);
  assert.equal(held.dropped, null);
  assert.equal((await row("int:dead-past-due")).dropped, "attempts");
});

test("a redelivery takes the row from a holder that looks live (its consumer was killed) and runs it at once", async () => {
  await db.query("insert into nodes (node, session, expires_at) values ('cf-worker-killed-inbox', 'killed', now() + interval '15 minutes') on conflict (node) do update set session = excluded.session, expires_at = excluded.expires_at");
  const item = scheduleDispatchItem({ kind: "schedule", bot: "b6", name: "tick", guild: null, channel: null, user: null, at: 1, firedAt: 1, scheduledAt: 1 });
  await db.query("insert into event_inbox (key, events, node, session) values ($1, $2, 'cf-worker-killed-inbox', 'killed')", [item.key, JSON.stringify(item.events)]);
  const ran: string[] = [];
  const deliver = (attempts: number) => handleWorkerQueue(
    {
      queue: "camel-bots-jobs",
      messages: [{ id: `r${attempts}`, timestamp: new Date(), body: { kind: "schedule", key: item.key, events: item.events }, attempts, ack: () => {}, retry: () => {} }],
      ackAll() {},
      retryAll() {},
    },
    { INTERNAL_SECRET: "s" },
    undefined,
    { db, onDispatchEvent: async (event) => { ran.push(event.bot); return RAN; } },
  );
  // A first delivery of a re-sent item leaves a live-looking holder alone (no two runs at once)...
  const consumer = new WorkerInbox({ db, node: "cf-worker-other-consumer-inbox", session: "other", dispatch: async (event) => { ran.push(event.bot); return RAN; } });
  assert.equal(await consumer.runClaimed(item.key, item.events), "none");
  assert.deepEqual(ran, []);
  // ...but Cloudflare's redelivery (attempts 2) runs it now, as on main, not 16 minutes on when the heartbeat lapses.
  const redelivered = await deliver(2);
  assert.equal(redelivered.acked, 1);
  assert.deepEqual(ran, ["b6"]);
  assert.ok((await row(item.key)).done_at);
  // Done: another redelivery runs nothing.
  await deliver(3);
  assert.deepEqual(ran, ["b6"]);
});

test("Workers retry budget matches Node's 14-minute / 20-attempt window and gives up slash commands before Discord's 15m token expires", async () => {
  const cmdEvents = JSON.stringify([command("b7", "7")]);
  const hookEvents = JSON.stringify([{ kind: "webhook", bot: "b7", webhook: "hook-1", path: "/h", method: "POST", headers: {}, body: { secret: "payload" }, at: 1 }]);
  await db.query(`insert into event_inbox (key, events, node, session, attempts, created_at, due_at) values
    ('int:mid-window', $1, null, null, 5, now() - interval '10 minutes', now() - interval '1 second'),
    ('int:expired-14m', $1, null, null, 6, now() - interval '14 minutes 10 seconds', now() - interval '1 second'),
    ('webhook:expired-14m', $2, null, null, 20, now() - interval '5 minutes', now() - interval '1 second')`, [cmdEvents, hookEvents]);

  // At attempt 5 / 10 minutes old (well past the 4 fast queue wakes / 15s), the cron sweep still claims it!
  const swept = await claimInboxSweep(db, "cron-14m");
  assert.deepEqual(swept.map((r) => r.key).filter((k) => k.endsWith("-window") || k.endsWith("-14m")), ["int:mid-window"]);

  // At 14m10s old, step 4b gives up the slash command while Discord's 15m token is still valid, and strips webhook payloads immediately.
  const given = (await abandonInboxRows(db)).filter((r) => r.key.endsWith("-14m"));
  const expiredCmd = given.find((r) => r.key === "int:expired-14m");
  assert.ok(expiredCmd);
  assert.equal(expiredCmd.waiting?.length, 1);
  assert.equal((await row("int:expired-14m")).dropped, "expired");

  const strippedHook = await row("webhook:expired-14m");
  assert.equal(strippedHook.dropped, "attempts");
  assert.deepEqual(strippedHook.events, [{ bot: "b7", kind: "webhook" }]);
});

test("claimInboxSweep recovers crashed fresh rows and crashed retry rows immediately after heartbeat expiry, while protecting in-transit sweep claims", async () => {
  const ev = JSON.stringify([command("b8", "8")]);
  await db.query(`insert into event_inbox (key, events, node, session, attempts, created_at, due_at) values
    ('int:crash-fresh', $1, 'cf-worker-dead-1-inbox', 'dead-1', 1, now() - interval '70 seconds', now() - interval '70 seconds'),
    ('int:crash-retry', $1, 'cf-worker-dead-2-inbox', 'dead-2', 3, now() - interval '80 seconds', now() + interval '2 minutes'),
    ('int:sweep-transit', $1, 'cf-worker', 'cron-prev', 19, now() - interval '5 minutes', now() + interval '2 minutes'),
    ('int:sweep-20th', $1, 'cf-worker', 'cron-prev', 20, now() - interval '5 minutes', now() + interval '2 minutes'),
    ('int:dead-14m-future-due', $1, 'cf-worker-dead-3-inbox', 'dead-3', 5, now() - interval '14 minutes 10 seconds', now() + interval '2 minutes')`, [ev]);

  const swept = (await claimInboxSweep(db, "cron-recover")).map((r) => r.key).sort();
  // Both crashed invocation rows (<3m old and even with +2m retry due_at) are recovered right away; sweep-in-transit is not double-claimed.
  assert.deepEqual(swept.filter((k) => k.startsWith("int:crash-") || k.startsWith("int:sweep-")), ["int:crash-fresh", "int:crash-retry"]);

  // Step 4b must NOT abandon the 20th attempt currently in transit on JOBS_QUEUE, but MUST abandon the dead 14m10s row before Discord's 15m token expires.
  const given = (await abandonInboxRows(db)).map((r) => r.key);
  assert.ok(!given.includes("int:sweep-20th"), "20th attempt in queue transit must not be abandoned");
  assert.ok(given.includes("int:dead-14m-future-due"), "dead invocation row past 14m must be abandoned before Discord's 15m token expires");
  assert.equal((await row("int:sweep-20th")).done_at, null);
  assert.equal((await row("int:dead-14m-future-due")).dropped, "expired");
});

test("runClaimed durably inserts missing rows on schedule redelivery so retries are not silently dropped and attempt 3 never duplicates", async () => {
  const seen: string[] = [];
  const wakes: Array<{ key: string; attempts: number }> = [];
  const answers: Dispatched[] = [OWNER_LOST, RAN];
  const consumer = new WorkerInbox({
    db,
    node: "cf-worker-redeliv-inbox",
    session: "redeliv",
    dispatch: async (_event, delivery) => { seen.push(delivery); return answers.shift() ?? RAN; },
    wake: async (wake) => { wakes.push(wake); },
  });

  // Attempt 1 crashed before inserting into `event_inbox`: attempt 2 calls `runClaimed` with the event payload.
  // When dispatch returns `{ ran: false, retry: true }`, the row MUST be inserted and scheduled for retry (never dropped as `"ran"`).
  const key = "sched:missing-before-insert";
  assert.equal(await consumer.runClaimed(key, [message("b9")], { takeOver: true }), "retry");
  const afterRetry = await row(key);
  assert.equal(afterRetry.done_at, null);
  assert.equal(afterRetry.session, null);
  assert.equal(afterRetry.attempts, 1);
  assert.deepEqual(wakes, [{ key, attempts: 1 }]);

  // Retry succeeds and marks `done_at`; a subsequent attempt 3 redelivery returns `"none"` and does NOT duplicate.
  assert.equal(await consumer.retry(key, 1), "ran");
  assert.ok((await row(key)).done_at);
  assert.equal(await consumer.runClaimed(key, [message("b9")], { takeOver: true }), "none");
  assert.deepEqual(seen, [key, key]);

  // Also verify direct success on a missing row writes `done_at` so a later redelivery never duplicates.
  const key2 = "sched:missing-then-ran";
  assert.equal(await consumer.runClaimed(key2, [message("b9")], { takeOver: true }), "ran");
  assert.ok((await row(key2)).done_at);
  assert.equal(await consumer.runClaimed(key2, [message("b9")], { takeOver: true }), "none");
  assert.deepEqual(seen, [key, key, key2]);
});

test("inbox_retry redelivery enforces expectedAttempts, maxAttempts, and maxAgeMs so stale redeliveries never steal newer attempts or expired rows", async () => {
  const ran: string[] = [];
  const deliverRetry = (key: string, jobAttempts: number, messageAttempts: number) =>
    handleWorkerQueue(
      {
        queue: "camel-bots-jobs",
        messages: [{ id: `ir-${key}-${messageAttempts}`, timestamp: new Date(), body: { kind: "inbox_retry", key, attempts: jobAttempts }, attempts: messageAttempts, ack() {}, retry() {} }],
        ackAll() {},
        retryAll() {},
      },
      { INTERNAL_SECRET: "s" },
      undefined,
      { db, onDispatchEvent: async (event, deliveryKey) => { ran.push(`${event.bot}:${deliveryKey}`); return RAN; } },
    );

  // Case 1: first inbox_retry delivery crashed BEFORE incrementing attempts (DB still at attempts = 1).
  // Redelivery (message.attempts = 2) increments attempts to 2 and completes the row.
  await db.query("insert into event_inbox (key, events, node, session, attempts, created_at) values ('ir:pre-inc', $1, null, null, 1, now() - interval '1 minute')", [JSON.stringify([message("b10", "ir:pre-inc")])]);
  await deliverRetry("ir:pre-inc", 1, 2);
  const preInc = await row("ir:pre-inc");
  assert.equal(preInc.attempts, 2);
  assert.ok(preInc.done_at);

  // Case 2: first inbox_retry delivery incremented attempts to 2 and crashed while holding live-looking heartbeat.
  // Redelivery takes over at attempts = 2 (without double-incrementing) and completes the row.
  await db.query("insert into nodes (node, session, expires_at) values ('cf-worker-ir-dead-inbox', 'ir-dead', now() + interval '5 minutes') on conflict (node) do update set session = excluded.session, expires_at = excluded.expires_at");
  await db.query("insert into event_inbox (key, events, node, session, attempts, created_at) values ('ir:post-inc', $1, 'cf-worker-ir-dead-inbox', 'ir-dead', 2, now() - interval '1 minute')", [JSON.stringify([message("b10", "ir:post-inc")])]);
  await deliverRetry("ir:post-inc", 1, 2);
  const postInc = await row("ir:post-inc");
  assert.equal(postInc.attempts, 2);
  assert.ok(postInc.done_at);

  // Case 3: row already moved on to attempts = 3 held by another live consumer -> stale redelivery (job.attempts = 1) MUST NOT steal it.
  await db.query("insert into nodes (node, session, expires_at) values ('cf-worker-ir-live3-inbox', 'ir-live3', now() + interval '5 minutes') on conflict (node) do update set session = excluded.session, expires_at = excluded.expires_at");
  await db.query("insert into event_inbox (key, events, node, session, attempts, created_at) values ('ir:moved-on', $1, 'cf-worker-ir-live3-inbox', 'ir-live3', 3, now() - interval '2 minutes')", [JSON.stringify([message("b10", "ir:moved-on")])]);
  await deliverRetry("ir:moved-on", 1, 2);
  const movedOn = await row("ir:moved-on");
  assert.equal(movedOn.session, "ir-live3");
  assert.equal(movedOn.attempts, 3);
  assert.equal(movedOn.done_at, null);

  // Case 4: expired row (>14m old) or already at maxAttempts (20) -> redelivery MUST NOT revive it.
  await db.query(`insert into event_inbox (key, events, node, session, attempts, created_at) values
    ('ir:expired', $1, null, null, 2, now() - interval '15 minutes'),
    ('ir:maxed', $2, null, null, 20, now() - interval '2 minutes')`,
  [JSON.stringify([message("b10", "ir:expired")]), JSON.stringify([message("b10", "ir:maxed")])]);
  await deliverRetry("ir:expired", 1, 2);
  await deliverRetry("ir:maxed", 20, 2);
  assert.equal((await row("ir:expired")).done_at, null);
  assert.equal((await row("ir:maxed")).done_at, null);
  assert.deepEqual(ran, ["b10:ir:pre-inc", "b10:ir:post-inc"]);
});

test("claimInboxSweep enforces per-bot fairness (<= 20 per bot per batch) so a noisy bot cannot starve healthy bots", async () => {
  await db.query("delete from event_inbox where key like 'fair:%'");
  for (let i = 0; i < 30; i++) {
    await db.query(
      "insert into event_inbox (key, events, node, session, attempts, created_at, due_at) values ($1, $2, null, null, 1, now() - interval '3 minutes', now() - ($3 * interval '1 second'))",
      [`fair:noisy:${String(i).padStart(2, "0")}`, JSON.stringify([message("bot-noisy")]), 100 - i],
    );
  }
  for (let i = 0; i < 5; i++) {
    await db.query(
      "insert into event_inbox (key, events, node, session, attempts, created_at, due_at) values ($1, $2, null, null, 1, now() - interval '2 minutes', now() - ($3 * interval '1 second'))",
      [`fair:healthy:${i}`, JSON.stringify([message("bot-healthy")]), 10 - i],
    );
  }

  const swept = (await claimInboxSweep(db, "cron-fair")).filter((r) => r.key.startsWith("fair:"));
  const noisy = swept.filter((r) => r.key.startsWith("fair:noisy:"));
  const healthy = swept.filter((r) => r.key.startsWith("fair:healthy:"));
  assert.equal(noisy.length, INBOX_SWEEP_PER_BOT, "noisy bot capped at 20 rows per batch");
  assert.equal(healthy.length, 5, "all healthy bot rows claimed in the first batch despite newer due_at");
});

test("a 13m interaction whose retry throws pulls due_at back to now() and gets giveUp at 14m10s even if due_at is in the future", async () => {
  const key = "int:thrown-13m";
  await db.query(
    "insert into event_inbox (key, events, node, session, attempts, created_at, due_at) values ($1, $2, null, null, 4, now() - interval '13 minutes', now() - interval '5 seconds')",
    [key, JSON.stringify([command("b11", "11")])],
  );
  // Claiming parks due_at +3m in the future; throwing in #run MUST pull due_at back to <= now() when clearing session.
  const throwing = new WorkerInbox({
    db,
    node: "cf-worker-throw13-inbox",
    session: "throw13",
    dispatch: async () => { throw new Error("transient shard error"); },
  });
  await assert.rejects(throwing.runClaimed(key, []), /transient shard error/);
  const afterThrow = await row(key);
  assert.equal(afterThrow.session, null);
  assert.equal(afterThrow.done_at, null);
  assert.ok(afterThrow.due_in_ms <= 1_000, `expected due_at <= now(), got due_in_ms=${afterThrow.due_in_ms}`);

  // Age it past 14m10s (even with a future due_at, e.g. backoff) and verify abandonInboxRows gives it up
  // while Discord's 15-minute interaction token is still valid so Dispatcher.giveUp answers the user.
  await db.query(
    "update event_inbox set created_at = now() - interval '14 minutes 10 seconds', due_at = now() + interval '2 minutes' where key = $1",
    [key],
  );
  const given = (await abandonInboxRows(db)).filter((r) => r.key === key);
  assert.equal(given.length, 1);
  assert.equal(given[0]!.waiting?.length, 1);
  assert.equal((await row(key)).dropped, "expired");
});

test("claimInboxSweep orders round-robin by bot_rank and honors cross-wave botCounts so noisy bots cannot starve healthy bots", async () => {
  await db.query("delete from event_inbox where done_at is null");
  for (let b = 0; b < 5; b++) {
    for (let i = 0; i < 8; i++) {
      await db.query(
        "insert into event_inbox (key, events, node, session, attempts, created_at, due_at) values ($1, $2, null, null, 1, now() - interval '4 minutes', now() - ($3 * interval '1 second'))",
        [`rr:noisy-${b}:${String(i).padStart(2, "0")}`, JSON.stringify([message(`rr-noisy-${b}`)]), 200 - i * 5 - b],
      );
    }
  }
  for (let b = 0; b < 3; b++) {
    for (let i = 0; i < 2; i++) {
      await db.query(
        "insert into event_inbox (key, events, node, session, attempts, created_at, due_at) values ($1, $2, null, null, 1, now() - interval '2 minutes', now() - ($3 * interval '1 second'))",
        [`rr:healthy-${b}:${i}`, JSON.stringify([message(`rr-healthy-${b}`)]), 10 - i - b],
      );
    }
  }

  const botCounts = new Map<string, number>();
  const recordWave = (rows: Array<{ key: string; events: BotEvent[] }>) => {
    for (const r of rows) {
      const bot = typeof r.events[0]?.bot === "string" ? r.events[0].bot : r.key;
      botCounts.set(bot, (botCounts.get(bot) ?? 0) + 1);
    }
  };

  // Wave 1 (limit 10, perBot 3): all 8 bots (including all 3 healthy bots with newer due_at) get rank 1 first.
  const wave1 = await claimInboxSweep(db, "cron-rr-1", { limit: 10, perBot: 3, botCounts });
  assert.equal(wave1.length, 10);
  recordWave(wave1);
  for (let b = 0; b < 3; b++) {
    assert.equal(botCounts.get(`rr-healthy-${b}`), 1, `healthy bot ${b} must get rank 1 in wave 1`);
  }

  // Wave 2: remaining rank-2 rows (including every healthy bot's 2nd row) come before any noisy bot's rank-3 row.
  const wave2 = await claimInboxSweep(db, "cron-rr-2", { limit: 10, perBot: 3, botCounts });
  assert.equal(wave2.length, 10);
  recordWave(wave2);
  for (let b = 0; b < 3; b++) {
    assert.equal(botCounts.get(`rr-healthy-${b}`), 2, `healthy bot ${b} finishes all rows in wave 2`);
  }

  // Wave 3: only the single noisy bot still at count 2 can take 1 more row; all 5 noisy bots are capped at 3 across the tick.
  const wave3 = await claimInboxSweep(db, "cron-rr-3", { limit: 10, perBot: 3, botCounts });
  assert.equal(wave3.length, 1);
  recordWave(wave3);
  for (let b = 0; b < 5; b++) {
    assert.equal(botCounts.get(`rr-noisy-${b}`), 3, `noisy bot ${b} capped at perBot=3 across waves`);
  }
  const wave4 = await claimInboxSweep(db, "cron-rr-4", { limit: 10, perBot: 3, botCounts });
  assert.equal(wave4.length, 0);
});

test("runClaimed enforces maxAttempts and maxAgeMs even without expectedAttempts, and increments attempts on unheld rows", async () => {
  const ran: string[] = [];
  const consumer = new WorkerInbox({
    db,
    node: "cf-worker-rc-budget-inbox",
    session: "rc-budget",
    dispatch: async (_event, delivery) => {
      ran.push(delivery);
      return RAN;
    },
  });

  await db.query(
    `insert into event_inbox (key, events, node, session, attempts, created_at, due_at) values
      ('rc:unheld', $1, null, null, 1, now() - interval '1 minute', now() - interval '1 second'),
      ('rc:maxed-unheld', $1, null, null, 20, now() - interval '1 minute', now() - interval '1 second'),
      ('rc:expired-unheld', $1, null, null, 2, now() - interval '15 minutes', now() - interval '1 second'),
      ('rc:sweep-20th', $1, 'cf-worker', 'cron-20', 20, now() - interval '1 minute', now() + interval '2 minutes'),
      ('rc:sweep-20th-expired', $1, 'cf-worker', 'cron-20', 20, now() - interval '15 minutes', now() + interval '2 minutes')`,
    [JSON.stringify([message("b12")])],
  );

  // Unheld row increments attempts from 1 -> 2 when taken over without expectedAttempts.
  assert.equal(await consumer.runClaimed("rc:unheld", [message("b12")]), "ran");
  assert.equal((await row("rc:unheld")).attempts, 2);
  assert.ok((await row("rc:unheld")).done_at);

  // Unheld rows already at 20 attempts or past 14m maxAgeMs are rejected even with takeOver: true.
  assert.equal(await consumer.runClaimed("rc:maxed-unheld", [message("b12")], { takeOver: true }), "none");
  assert.equal(await consumer.runClaimed("rc:expired-unheld", [message("b12")], { takeOver: true }), "none");
  assert.equal((await row("rc:maxed-unheld")).done_at, null);
  assert.equal((await row("rc:expired-unheld")).done_at, null);

  // Fresh 20th attempt pre-claimed by cron sweep (session is non-null) still runs without incrementing to 21.
  assert.equal(await consumer.runClaimed("rc:sweep-20th", [message("b12")]), "ran");
  assert.equal((await row("rc:sweep-20th")).attempts, 20);
  assert.ok((await row("rc:sweep-20th")).done_at);

  // Expired 20th attempt in queue transit is rejected.
  assert.equal(await consumer.runClaimed("rc:sweep-20th-expired", [message("b12")]), "none");
  assert.equal((await row("rc:sweep-20th-expired")).done_at, null);

  assert.deepEqual(ran, ["rc:unheld", "rc:sweep-20th"]);
});
