import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkerInbox, claimInboxSweep, createWorkerNode, scheduleDispatchItem } from "../cloudflare-worker/src/worker-node.ts";
import type { Dispatched } from "../src/app/dispatcher.ts";
import type { Db } from "../src/db.ts";
import type { ScheduleEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const RAN: Dispatched = { ran: true, node: "worker", outcome: { ok: true, wallMs: 0, logs: [] } };
const tick = (bot: string): ScheduleEvent => ({
  kind: "schedule", bot, name: "tick", guild: null, channel: null, user: null, at: 1, firedAt: 1, scheduledAt: 1,
});

async function inboxRow(db: Db, key: string) {
  const { rows } = await db.query("select done_at, node, session, attempts, due_at <= now() as due, events from event_inbox where key = $1", [key]);
  return rows[0];
}

test("a retry releases the row and the sweep runs it again with the same delivery keys", async (t) => {
  const db = (await testDatabase()).pool();
  const node = createWorkerNode({ WORKERD: { fetch: async () => { throw new Error("unexpected workerd request"); } } }, { db, mode: "dispatch" });
  t.after(() => node.close());
  assert.ok(node.dispatcher && node.inbox);
  const events = [{ ...tick("a"), delivery: "delivery-a" }, tick("b")];
  const keys: Array<string | undefined> = [];
  const reason = "store unavailable ".repeat(20);
  let retry = true;
  node.dispatcher.dispatch = async (event) => {
    keys.push("delivery" in event ? event.delivery : undefined);
    return retry && event.bot === "b" ? { ran: false, retry: true, reason } : RAN;
  };
  const warnings: unknown[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(JSON.parse(line)); });

  assert.equal(await node.inbox.accept("batch", events), true);
  assert.deepEqual(await inboxRow(db, "batch"), { done_at: null, node: null, session: null, attempts: 1, due: true, events });
  assert.deepEqual(warnings, [{ type: "event_retry", key: "batch", reason: reason.slice(0, 300) }]);

  const claimed = await claimInboxSweep(db, "cron");
  assert.deepEqual(claimed, [{ key: "batch", events }]);
  retry = false;
  await node.inbox.runClaimed(claimed[0]!.key, claimed[0]!.events);
  const done = await inboxRow(db, "batch");
  assert.ok(done.done_at instanceof Date);
  assert.equal(done.attempts, 2);
  assert.deepEqual(done.events, events.map(({ bot, kind }) => ({ bot, kind })));
  assert.deepEqual(keys, ["delivery-a", "batch:1", "delivery-a", "batch:1"]);
});

test("a thrown dispatch is thrown on after the row's other events ran, and the row stays held, as before", async () => {
  const db = (await testDatabase()).pool();
  const events = Array.from({ length: 8 }, (_, i) => tick(String(i)));
  const ran: string[] = [];
  const inbox = new WorkerInbox({
    db, node: "worker", session: "one",
    dispatch: async (event) => {
      ran.push(event.bot);
      if (event.bot === "0") throw new Error("connection lost");
      return RAN;
    },
  });
  // The caller's retry (the queue's, a re-sent batch item's) or the sweep once this invocation leaves runs it again.
  await assert.rejects(inbox.submit("batch", events), /connection lost/);
  assert.deepEqual(ran, events.map(event => event.bot));
  assert.deepEqual(await inboxRow(db, "batch"), { done_at: null, node: "worker", session: "one", attempts: 1, due: true, events });
});

test("events in one row can wait for each other and at most six dispatches run at once", { timeout: 60_000 }, async () => {
  const db = (await testDatabase()).pool();
  const events = Array.from({ length: 8 }, (_, i) => tick(String(i)));
  let meet!: () => void;
  const bothStarted = new Promise<void>(resolve => { meet = resolve; });
  const started: string[] = [];
  let active = 0, peak = 0;
  const inbox = new WorkerInbox({
    db, node: "worker", session: "one",
    dispatch: async (event) => {
      started.push(event.bot);
      active++;
      peak = Math.max(peak, active);
      if (started.length === 2) meet();
      await bothStarted;
      active--;
      return RAN;
    },
  });
  await inbox.accept("batch", events);
  assert.deepEqual(started, events.map(event => event.bot));
  assert.equal(peak, 6);
  assert.ok((await inboxRow(db, "batch")).done_at instanceof Date);
});

test("runClaimed settles an existing row without joining and a duplicate submit runs nothing", async () => {
  const db = (await testDatabase()).pool();
  const events = [tick("a")];
  await db.query("insert into event_inbox (key, events, node, session) values ('claimed', $1, 'cf-worker', 'cron')", [JSON.stringify(events)]);
  let joins = 0;
  const keys: string[] = [];
  const inbox = new WorkerInbox({
    db, node: "worker", session: "one",
    join: async () => { joins++; },
    dispatch: async (_event, key) => { keys.push(key); return RAN; },
  });
  await inbox.runClaimed("claimed", events);
  assert.equal(joins, 0);
  const done = await inboxRow(db, "claimed");
  assert.ok(done.done_at instanceof Date);
  assert.deepEqual(done.events, [{ bot: "a", kind: "schedule" }]);
  assert.equal(await inbox.submit("claimed", events), false);
  assert.deepEqual(keys, ["claimed"]);
});

test("an alarm retry releases its schedule claim and marks the inbox row done", async (t) => {
  const db = (await testDatabase()).pool();
  const node = createWorkerNode({}, {
    db, mode: "dispatch",
    onDispatchEvent: async () => ({ ran: false, retry: true, reason: "workerd unavailable" }),
  });
  t.after(() => node.close());
  assert.ok(node.schedules && node.inbox);
  await node.schedules.at("a", "chain", 1_000);
  await db.query("update bot_schedules set next_at = now() where bot = 'a' and name = 'chain'");
  const [alarm] = await node.schedules.claimDue(1);
  assert.ok(alarm?.once && alarm.claim);
  assert.equal(await node.schedules.take(alarm), true);

  const item = scheduleDispatchItem(alarm);
  await node.inbox.accept(item.key, item.events);
  const { rows } = await db.query("select claim, taken_at from bot_schedules where bot = 'a' and name = 'chain'");
  assert.deepEqual(rows, [{ claim: null, taken_at: null }]);
  const done = await inboxRow(db, item.key);
  assert.ok(done.done_at instanceof Date);
  assert.deepEqual(done.events, [{ bot: "a", kind: "schedule" }]);
});
