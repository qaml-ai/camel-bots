// On the Workers deploy every invocation is its own node (cloudflare-worker/src/worker-node.ts, INVOCATION_LEASE_MS):
// the inbox rows, DM picks and purchases' lease it writes name its own heartbeat row in `nodes`, taken when its first
// row goes in (Ownership.join) and dropped when it closes. One `nodes` row for the whole deploy, as before, meant every
// invocation's registration replaced the others' sessions, so every held row read as a dead node's at once and was
// re-dispatched by the next sweep while the first still ran it. Real Postgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ownership } from "../src/storage/ownership.ts";
import { INBOX_LIMITS } from "../src/app/inbox.ts";
import type { BotEvent } from "../src/types.ts";
import { WorkerInbox, claimInboxSweep } from "../cloudflare-worker/src/worker-node.ts";
import { testDatabase } from "./storage-helpers.ts";

/** Whether the inbox sweep (src/app/inbox.ts) would take `key` now: unheld and due, or held by a session with no live heartbeat. */
async function abandoned(db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ n: number }> }> }, key: string): Promise<boolean> {
  const { rows } = await db.query(`
    select count(*)::int as n from event_inbox e where e.key = $1 and done_at is null and (
      (session is null and (created_at < now() - $2 * interval '1 millisecond' or due_at <= now()))
      or created_at < now() - 4 * $2 * interval '1 millisecond'
      or (session is not null and not exists (select 1 from nodes n where n.node = e.node and n.session = e.session and n.expires_at > now())))`,
    [key, INBOX_LIMITS.maxAgeMs]);
  return rows[0]!.n > 0;
}

test("an inbox row names its invocation's live heartbeat, so the sweep leaves it alone until the invocation leaves", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const lease = new Ownership(db, { node: "cf-worker-abc", ttlMs: 3 * 60_000 });
  let dispatched = 0;
  let release!: () => void;
  const running = new Promise<void>(resolve => { release = resolve; });
  const inbox = new WorkerInbox({
    db, node: lease.node, session: lease.sessionId, join: () => lease.join(),
    dispatch: async () => { dispatched++; await running; },
  });
  const event = { kind: "message", bot: "b1" } as unknown as BotEvent;
  const accepted = inbox.accept("k1", [event]);
  // The heartbeat row went in with (or before) the inbox row, naming the same node and session.
  await new Promise(resolve => setTimeout(resolve, 200));
  const { rows: held } = await db.query("select node, session from event_inbox where key = 'k1'");
  const { rows: nodes } = await db.query("select node, session, expires_at > now() as live from nodes");
  assert.deepEqual(held, [{ node: "cf-worker-abc", session: lease.sessionId }]);
  assert.deepEqual(nodes, [{ node: "cf-worker-abc", session: lease.sessionId, live: true }]);
  assert.equal(await abandoned(db, "k1"), false, "a row a live invocation runs is not the sweep's");
  release();
  assert.equal(await accepted, true);
  assert.equal(dispatched, 1);
  // A second invocation has its own row: it replaces nothing of the first's.
  const other = new Ownership(db, { node: "cf-worker-def", ttlMs: 3 * 60_000 });
  await other.join();
  assert.equal((await db.query("select count(*)::int as n from nodes where expires_at > now()")).rows[0]!.n, 2);
  // Leaving drops the heartbeat at once: a row still held (a run that died before done_at) is a dead node's now.
  await db.query("insert into event_inbox (key, events, node, session) values ('k2', '[]', $1, $2)", [lease.node, lease.sessionId]);
  assert.equal(await abandoned(db, "k2"), false);
  await lease.close();
  assert.equal(await abandoned(db, "k2"), true);
  assert.equal((await db.query("select count(*)::int as n from nodes")).rows[0]!.n, 1);
  // One that never joined leaves nothing behind and deletes nothing.
  const idle = new Ownership(db, { node: "cf-worker-ghi" });
  await idle.close();
  assert.equal((await db.query("select count(*)::int as n from nodes")).rows[0]!.n, 1);
  await other.close();
});

test("join past the local deadline renews a live heartbeat, and fences on an expired one before rejoining", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const ownership = new Ownership(db, { node: "cf-worker-long", ttlMs: 60_000 });
  const reasons: string[] = [];
  ownership.onFence(reason => reasons.push(reason));
  await ownership.join();
  const first = ownership.sessionId;
  // Past the deadline with the row still live (no timers ran: a Worker between requests): join renews, same session.
  (ownership as unknown as { deadline: number }).deadline = 0;
  const { rows: [before] } = await db.query("select expires_at from nodes where node = 'cf-worker-long'");
  await new Promise(resolve => setTimeout(resolve, 20));
  await ownership.join();
  const { rows: [after] } = await db.query("select expires_at from nodes where node = 'cf-worker-long'");
  assert.ok(after.expires_at > before.expires_at, "renewed");
  assert.equal(ownership.sessionId, first);
  assert.deepEqual(reasons, []);
  // Past the deadline with the row expired: it fences and rejoins under a new session, and can take an actor again.
  (ownership as unknown as { deadline: number }).deadline = 0;
  await db.query("update nodes set expires_at = now() - interval '1 millisecond' where node = 'cf-worker-long'");
  const errors = console.error;
  console.error = () => {};
  let taken: Awaited<ReturnType<Ownership["acquire"]>>;
  try { taken = await ownership.acquire("actor:x"); } finally { console.error = errors; }
  assert.deepEqual(reasons, ["heartbeat_replaced"]);
  assert.ok("claim" in taken && taken.claim.session !== first);
  assert.equal(ownership.sessionId, taken.claim.session);
  await ownership.close();
});

test("the inbox, money and ops leases of one invocation each hold their own `nodes` row, so the sweep keeps its inbox rows", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const session = "cf-worker-same-invocation";
  // The names worker-node.ts gives them: one `nodes` row per name, so sharing one would replace the inbox's session.
  const inboxLease = new Ownership(db, { node: `${session}-inbox`, ttlMs: 16 * 60_000 });
  const moneyLease = new Ownership(db, { node: `${session}-money`, ttlMs: 60_000 });
  const opsLease = new Ownership(db, { node: `${session}-ops`, ttlMs: 60_000 });
  await inboxLease.join();
  await db.query("insert into event_inbox (key, events, node, session) values ('k-same', '[]', $1, $2)", [inboxLease.node, inboxLease.sessionId]);
  await moneyLease.start();
  await opsLease.start();
  assert.equal((await db.query("select count(*)::int as n from nodes where node like $1", [`${session}-%`])).rows[0]!.n, 3);
  assert.equal(await abandoned(db, "k-same"), false, "ops and money leases in the same invocation do not make the inbox row a dead node's");
  await moneyLease.close();
  await opsLease.close();
  assert.equal(await abandoned(db, "k-same"), false, "closing them leaves the inbox lease alone");
  await inboxLease.close();
  assert.equal(await abandoned(db, "k-same"), true);
});

test("the cron's inbox sweep leaves a row a live invocation holds, however old, and takes an unheld one", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const lease = new Ownership(db, { node: "cf-worker-live-inbox", ttlMs: 16 * 60_000 });
  await lease.join();
  await db.query(`insert into event_inbox (key, events, node, session, created_at) values
    ('held', '[{"bot":"b"}]', $1, $2, now() - interval '10 minutes'),
    ('orphan', '[{"bot":"b"}]', 'cf-worker-dead-inbox', 'gone', now() - interval '10 minutes')`, [lease.node, lease.sessionId]);
  const taken = await claimInboxSweep(db, "cron-session");
  assert.deepEqual(taken.map(r => r.key), ["orphan"]);
  await lease.close();
  // `orphan` was claimed a moment ago: its run is on its way, so it is due again only 3 minutes on.
  assert.deepEqual((await claimInboxSweep(db, "cron-session-2")).map(r => r.key).sort(), ["held"]);
  const { rows: [orphan] } = await db.query("select attempts, due_at > now() + interval '2 minutes' as later from event_inbox where key = 'orphan'");
  assert.deepEqual(orphan, { attempts: 2, later: true });
});
