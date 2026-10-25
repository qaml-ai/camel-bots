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
