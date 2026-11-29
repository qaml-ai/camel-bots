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
import {
  INVOCATION_HEARTBEAT_MS,
  INVOCATION_LEASE_MS,
  WORKER_INBOX_LIMITS,
  WorkerInbox,
  claimInboxSweep,
  createWorkerNode,
} from "../cloudflare-worker/src/worker-node.ts";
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
  const inboxLease = new Ownership(db, { node: `${session}-inbox`, ttlMs: INVOCATION_LEASE_MS, heartbeatMs: INVOCATION_HEARTBEAT_MS, autoRenew: true });
  const moneyLease = new Ownership(db, { node: `${session}-money`, ttlMs: INVOCATION_LEASE_MS, heartbeatMs: INVOCATION_HEARTBEAT_MS, autoRenew: true });
  const opsLease = new Ownership(db, { node: `${session}-ops`, ttlMs: INVOCATION_LEASE_MS, heartbeatMs: INVOCATION_HEARTBEAT_MS, autoRenew: true });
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
  const lease = new Ownership(db, { node: "cf-worker-live-inbox", ttlMs: INVOCATION_LEASE_MS, heartbeatMs: INVOCATION_HEARTBEAT_MS, autoRenew: true });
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

test("a live long-running invocation auto-renews its short heartbeat past ttlMs, and a crashed one recovers as soon as its heartbeat expires", async () => {
  assert.equal(INVOCATION_LEASE_MS, 60_000);
  assert.equal(INVOCATION_HEARTBEAT_MS, 20_000);
  assert.ok(INVOCATION_LEASE_MS < WORKER_INBOX_LIMITS.maxAgeMs, "crashed invocation lease must expire well within the 14m retry budget");

  const { pool } = await testDatabase();
  const db = pool();
  const liveLease = new Ownership(db, { node: "cf-worker-renewing-inbox", ttlMs: 180, heartbeatMs: 45, autoRenew: true });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const inbox = new WorkerInbox({
    db,
    node: liveLease.node,
    session: () => liveLease.sessionId,
    join: () => liveLease.join(),
    dispatch: async () => { await hold; },
  });
  const event = { kind: "command", bot: "b1" } as unknown as BotEvent;
  const run = inbox.accept("k-long-live", [event]);
  while ((await db.query("select 1 from event_inbox where key = 'k-long-live'")).rowCount === 0) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const { rows: [initial] } = await db.query("select expires_at from nodes where node = $1", [liveLease.node]);
  // Stay alive well past ttlMs (180 ms): active heartbeat renews the row so claimInboxSweep never steals it.
  await new Promise(resolve => setTimeout(resolve, 300));
  const { rows: [renewed] } = await db.query("select expires_at, expires_at > now() as live from nodes where node = $1", [liveLease.node]);
  assert.equal(renewed.live, true, "heartbeat stayed live past ttlMs");
  assert.ok(renewed.expires_at > initial.expires_at, "expires_at was actively extended");
  assert.deepEqual((await claimInboxSweep(db, "cron-live-check")).map(r => r.key), []);
  release();
  assert.equal(await run, true);
  await liveLease.close();

  // Simulated crash (deploy cutover / OOM / eviction): stop() halts renewals without calling close().
  const crashedLease = new Ownership(db, { node: "cf-worker-crashed-inbox", ttlMs: 120, heartbeatMs: 40, autoRenew: true });
  await crashedLease.join();
  await db.query(
    "insert into event_inbox (key, events, node, session, created_at) values ('k-crashed-fresh', $1, $2, $3, now())",
    [JSON.stringify([event]), crashedLease.node, crashedLease.sessionId],
  );
  // While still within ttlMs, the sweep leaves the freshly-written row alone.
  assert.deepEqual((await claimInboxSweep(db, "cron-before-expiry")).map(r => r.key), []);
  // Process dies without close(): once ttlMs elapses, claimInboxSweep recovers it immediately (no 3m or 16m wait).
  crashedLease.stop();
  await new Promise(resolve => setTimeout(resolve, 180));
  const recovered = await claimInboxSweep(db, "cron-after-expiry");
  assert.deepEqual(recovered.map(r => r.key), ["k-crashed-fresh"]);
});

test("a fast Worker invocation issues zero extra heartbeat renewals and clears its timer on close", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const queries: string[] = [];
  const query = async (sql: string) => {
    queries.push(sql.trim().replace(/\s+/g, " "));
    return { rows: [], rowCount: 1 };
  };
  const db = {
    query,
    async connect() { return { query, release() {} }; },
    async end() {},
  } as unknown as Parameters<typeof createWorkerNode>[1] extends { db?: infer D } ? NonNullable<D> : never;

  const node = createWorkerNode({}, {
    db,
    mode: "dispatch",
    onDispatchEvent: async () => ({ ran: true, node: "cf-worker", outcome: { ok: true, wallMs: 1, logs: [] } }),
  });
  assert.ok(node.inbox);
  assert.equal(await node.inbox.submit("k-fast", [{ kind: "message", bot: "b1" } as unknown as BotEvent]), true);
  await node.close();

  // Advance well past multiple heartbeat intervals after close(): zero renewals must ever fire.
  t.mock.timers.tick(INVOCATION_LEASE_MS * 2);
  await new Promise(resolve => setImmediate(resolve));

  const nodeInserts = queries.filter(sql => sql.startsWith("insert into nodes"));
  const nodeRenewals = queries.filter(sql => sql.startsWith("update nodes set expires_at"));
  const nodeDeletes = queries.filter(sql => sql.startsWith("delete from nodes"));
  assert.equal(nodeInserts.length, 1, "joined once");
  assert.equal(nodeRenewals.length, 0, "fast request (<20s) must issue zero heartbeat renewals");
  assert.equal(nodeDeletes.length, 1, "left cleanly on close()");
});

test("Ownership.close waits for an in-flight renewal so no query runs after close resolves", async () => {
  let resolveRenew!: () => void;
  let renewStarted!: () => void;
  const renewGate = new Promise<void>(resolve => { resolveRenew = resolve; });
  const started = new Promise<void>(resolve => { renewStarted = resolve; });
  let closed = false;
  const events: string[] = [];
  const db = {
    async query(sql: string) {
      assert.equal(closed, false, "no query may run after close() resolved");
      if (sql.includes("insert into nodes")) { events.push("insert"); return { rows: [], rowCount: 1 }; }
      if (sql.includes("update nodes")) {
        events.push("renew_start");
        renewStarted();
        await renewGate;
        events.push("renew_end");
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("delete from nodes")) { events.push("delete"); return { rows: [], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as ConstructorParameters<typeof Ownership>[0];

  const lease = new Ownership(db, { node: "cf-worker-race-inbox", ttlMs: INVOCATION_LEASE_MS, heartbeatMs: INVOCATION_HEARTBEAT_MS, autoRenew: true });
  await lease.join();
  const renewing = lease.renew();
  await started;
  const closing = lease.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false, "close waits for in-flight renew before deleting");
  resolveRenew();
  await Promise.all([renewing, closing]);
  assert.deepEqual(events, ["insert", "renew_start", "renew_end", "delete"]);
});

test("after Ownership fences, WorkerInbox re-joins under the new session while an older fenced run cannot overwrite a swept row", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const lease = new Ownership(db, { node: "cf-worker-fence-inbox", ttlMs: INVOCATION_LEASE_MS, heartbeatMs: INVOCATION_HEARTBEAT_MS, autoRenew: true });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const inbox = new WorkerInbox({
    db,
    node: lease.node,
    session: () => lease.sessionId,
    join: () => lease.join(),
    dispatch: async (_event, deliveryKey) => {
      if (deliveryKey === "k-fenced-1") await firstGate;
    },
  });
  const ev = { kind: "message", bot: "b1" } as unknown as BotEvent;
  const firstRun = inbox.submit("k-fenced-1", [ev]);
  while ((await db.query("select 1 from event_inbox where key = 'k-fenced-1'")).rowCount === 0) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const firstSession = lease.sessionId;
  // Simulate a fence (e.g., transient DB outage > 54 s) and the cron taking k-fenced-1.
  const errors = console.error;
  console.error = () => {};
  try { lease.fence("heartbeat_expired"); } finally { console.error = errors; }
  assert.notEqual(lease.sessionId, firstSession);
  await db.query("update event_inbox set node = 'cf-worker', session = 'cron-took-it', attempts = attempts + 1 where key = 'k-fenced-1'");

  // A subsequent submit on the same invocation re-joins under the new session and writes a live row.
  assert.equal(await inbox.submit("k-fenced-2", [ev]), true);
  const { rows: [nodeRow] } = await db.query("select session, expires_at > now() as live from nodes where node = $1", [lease.node]);
  assert.deepEqual(nodeRow, { session: lease.sessionId, live: true });
  const { rows: [row2] } = await db.query("select done_at is not null as done from event_inbox where key = 'k-fenced-2'");
  assert.equal(row2.done, true);

  // When the older fenced run finishes, it uses its captured firstSession and must NOT mark the cron-claimed row done.
  releaseFirst();
  assert.equal(await firstRun, true);
  const { rows: [row1] } = await db.query("select done_at, session from event_inbox where key = 'k-fenced-1'");
  assert.deepEqual(row1, { done_at: null, session: "cron-took-it" });
  await lease.close();
});
