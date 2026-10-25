import assert from "node:assert/strict";
import { test } from "node:test";
import { Inbox } from "../src/app/inbox.ts";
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
