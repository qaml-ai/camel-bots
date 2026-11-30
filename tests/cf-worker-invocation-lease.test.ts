// On the Workers deploy every invocation is its own node (cloudflare-worker/src/worker-node.ts, INVOCATION_LEASE_MS):
// the inbox rows, DM picks and purchases' lease it writes name its own heartbeat row in `nodes`, taken when its first
// row goes in (Ownership.join) and dropped when it closes. One `nodes` row for the whole deploy, as before, meant every
// invocation's registration replaced the others' sessions, so every held row read as a dead node's at once and was
// re-dispatched by the next sweep while the first still ran it. Real Postgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { Ownership } from "../src/storage/ownership.ts";
import { INBOX_LIMITS } from "../src/app/inbox.ts";
import { Dispatcher, type DispatcherOptions } from "../src/app/dispatcher.ts";
import { runEvent } from "../src/runtime/run.ts";
import { EventClock } from "../src/runtime/event-clock.ts";
import { WorkerdExec } from "../src/runtime/workerd-exec.ts";
import type { WireMessage } from "../src/runtime/rpc.ts";
import type { BotDatabaseLike, BotStoreLike } from "../src/storage/workerd-store.ts";
import type { BotEvent, BotHost, BotVersion, PageEvent } from "../src/types.ts";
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
  assert.equal(INVOCATION_LEASE_MS, 90_000);
  assert.equal(INVOCATION_HEARTBEAT_MS, 10_000);
  const fenceDeadlineMs = INVOCATION_LEASE_MS - INVOCATION_LEASE_MS / 10;
  assert.ok(Math.floor(fenceDeadlineMs / INVOCATION_HEARTBEAT_MS) >= 8, "live invocation must get at least 8 renewal attempts before fencing");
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

test("Ownership fence aborts in-flight WorkerInbox dispatch signal and stops dequeuing queued events", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const lease = new Ownership(db, { node: "cf-worker-fence-cancel-inbox", ttlMs: INVOCATION_LEASE_MS, heartbeatMs: INVOCATION_HEARTBEAT_MS, autoRenew: true });
  const started: string[] = [];
  let firstStarted!: () => void;
  const firstEntered = new Promise<void>(resolve => { firstStarted = resolve; });
  let firstSignalAborted = false;

  const inbox = new WorkerInbox({
    db,
    node: lease.node,
    session: () => lease.sessionId,
    join: () => lease.join(),
    onFence: listener => lease.onFence(listener),
    limits: { concurrency: 1 },
    dispatch: async (_event, deliveryKey, signal) => {
      started.push(deliveryKey);
      if (deliveryKey === "k-fence-queue:0") {
        firstStarted();
        await new Promise<void>(resolve => {
          if (signal?.aborted) {
            firstSignalAborted = true;
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => {
            firstSignalAborted = true;
            resolve();
          }, { once: true });
        });
        return { ran: false, reason: "invocation lease fenced", retry: true };
      }
      return { ran: true, node: "cf-worker", outcome: { ok: true, wallMs: 1, logs: [] } };
    },
  });

  const events = [
    { kind: "message", bot: "b1" } as unknown as BotEvent,
    { kind: "message", bot: "b2" } as unknown as BotEvent,
    { kind: "message", bot: "b3" } as unknown as BotEvent,
  ];
  const run = inbox.submit("k-fence-queue", events);
  await firstEntered;

  const errors = console.error;
  console.error = () => {};
  try { lease.fence("heartbeat_expired"); } finally { console.error = errors; }

  assert.equal(await run, true);
  assert.equal(firstSignalAborted, true, "in-flight dispatch receives immediate abort signal when Ownership fences");
  assert.deepEqual(started, ["k-fence-queue:0"], "queued events in the fenced row must never start");
  const { rows: [row] } = await db.query("select done_at from event_inbox where key = 'k-fence-queue'");
  assert.equal(row.done_at, null, "fenced inbox row must not be marked done");
  await lease.close();
});

test("replay whose pre-lock delivery check saw no receipt rechecks inside the DO execution lock and skips duplicate execution", async () => {
  // Simulates BotShardDO's exact locking semantics:
  // - Read-only delivery pre-check (`database.delivered`) bypasses the DO write turn lock.
  // - `/v1/exec` acquires the per-shard DO turn lock, rechecks `deliveries` inside the lock, and
  //   returns `{ alreadyDelivered: true }` without running user code when the original run committed.
  const deliveries = new Set<string>();
  let turnTail: Promise<void> = Promise.resolve();
  const acquireTurn = (): Promise<() => void> => {
    let release!: () => void;
    const next = new Promise<void>(r => { release = r; });
    const prev = turnTail;
    turnTail = prev.then(() => next, () => next);
    return prev.then(() => release, () => release);
  };

  let userExecutions = 0;
  let firstInFlight!: () => void;
  const firstRunning = new Promise<void>(resolve => { firstInFlight = resolve; });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
  });
  wss.on("connection", (ws, req) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const delivery = url.searchParams.get("delivery") ?? undefined;
    ws.on("message", raw => {
      const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
      if (msg.type !== "request" || msg.method !== "execute") return;
      void (async () => {
        const release = await acquireTurn();
        try {
          if (delivery && deliveries.has(delivery)) {
            ws.send(JSON.stringify({
              type: "response",
              id: msg.id,
              result: {
                output: [JSON.stringify({ ok: true, handled: false })],
                truncated: false,
                returned: { index: 0, json: true, truncated: false },
                cpuMs: 0,
                deliveryRecorded: true,
                alreadyDelivered: true,
              },
            }));
            return;
          }
          userExecutions++;
          if (userExecutions === 1) {
            firstInFlight();
            await firstGate;
          }
          if (delivery) deliveries.add(delivery);
          const prelude = JSON.stringify({ ok: true, handled: true });
          ws.send(JSON.stringify({
            type: "response",
            id: msg.id,
            result: {
              output: [prelude],
              truncated: false,
              returned: { index: 0, json: true, truncated: false },
              cpuMs: 2,
              deliveryRecorded: Boolean(delivery),
            },
          }));
        } finally {
          release();
        }
      })();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const pool = new WorkerdExec({ url: `http://127.0.0.1:${port}` });

  const makeStore = (preLockDeliveredChecks: Array<{ key: string; seen: boolean }>, commits: string[]): BotStoreLike => ({
    async open(bot: string): Promise<BotDatabaseLike> {
      return {
        bot,
        queued: 0,
        waitingIn: () => 0,
        sql: {
          query: async () => [],
          exec: async () => ({ changes: 0, lastInsertRowid: null }),
          begin: async () => {},
          commit: async () => {},
          rollback: async () => {},
        },
        async beginEvent() {},
        async commitEvent(opts?: { delivery?: string }) {
          if (opts?.delivery) {
            commits.push(opts.delivery);
            deliveries.add(opts.delivery);
          }
          return { seq: null, wrote: false };
        },
        abortEvent() {},
        async delivered(key: string) {
          // Lock-free read-only check matching `BotShardDO` `/sql?readOnly=1`: does NOT wait on `turnTail`.
          const seen = deliveries.has(key);
          preLockDeliveredChecks.push({ key, seen });
          return seen;
        },
        async pageCall() { return null; },
        async migrate() {},
      } as unknown as BotDatabaseLike;
    },
    async release() {},
    async destroy() {},
    async close() {},
  });

  const makeDispatcher = (store: BotStoreLike, recordedEvents: string[]) => new Dispatcher({
    node: "cf-worker-test",
    db: {
      async query(sql: string) {
        if (sql.includes("insert into bot_events")) {
          recordedEvents.push(sql);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [{ paused: false, shared_app: false, app_status: "ready", public_blocked: false }], rowCount: 1 };
      },
    },
    store,
    versions: {
      releasedMetadata: async () => ({
        version: 1,
        handlers: ["message"],
        storage: "bot",
        hasMigrations: false,
        hasOtherServers: false,
        publicBlocked: false,
        publicLinkOn: false,
      }),
      shared: async () => ({
        bot: "bot-no-migrations",
        version: 1,
        script: "export default { message() {} };",
        manifest: { commands: [] },
        createdAt: Date.now(),
      }),
    },
    schedules: { take: async () => true, done: async () => {}, retry: async () => {} },
    feeds: { host: () => ({}) },
    outbound: { fetch: async () => ({ status: 200, headers: {}, body: "" }) },
    ai: { run: async () => ({}), transcribe: async () => ({}), image: async () => ({}), decide: async () => ({}) },
    discord: {
      rest: { within: () => ({}) },
      applicationId: "app-1",
      directory: { bot: async () => null, recordChoice: async () => {} },
      limiter: { limit: 200, tryTake: () => true, windows: () => ({}), merge: () => {} },
    },
    pool,
  } as unknown as DispatcherOptions);

  try {
    const preChecks1: Array<{ key: string; seen: boolean }> = [];
    const preChecks2: Array<{ key: string; seen: boolean }> = [];
    const commits: string[] = [];
    const recordedEvents: string[] = [];
    const dispatcher1 = makeDispatcher(makeStore(preChecks1, commits), recordedEvents);
    const dispatcher2 = makeDispatcher(makeStore(preChecks2, commits), recordedEvents);
    const event = {
      kind: "message",
      bot: "bot-no-migrations",
      guild: "g1",
      channel: "c1",
      user: { id: "u1", name: "alice" },
      at: Date.now(),
      message: { id: "m1", content: "hi", mentionsBot: true },
      delivery: "del-race-1",
    } as unknown as BotEvent;

    const first = dispatcher1.dispatch(event);
    await firstRunning;

    // Replay arrives on a second Worker isolate while the first still holds the DO turn lock.
    const replay = dispatcher2.dispatch(event);
    while (preChecks2.length === 0) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(preChecks2, [{ key: "del-race-1", seen: false }], "lock-free pre-check saw no committed receipt while original ran");
    // Give replay a moment to open `/v1/exec` and queue behind the DO turn lock.
    await new Promise(resolve => setTimeout(resolve, 40));

    releaseFirst();
    const [res1, res2] = await Promise.all([first, replay]);
    assert.equal(res1.ran, true);
    assert.equal(res1.outcome.ok, true);
    assert.deepEqual(res2, { ran: false, reason: "the event was delivered already", skipped: true });
    assert.equal(userExecutions, 1, "in-lock delivery recheck must prevent duplicate user handler execution");
    assert.equal(recordedEvents.length, 1, "skipped replay must not record a second bot_events row");
    assert.deepEqual(commits, [], "nativeSql recorded delivery atomically inside the DO turn lock");
  } finally {
    pool.close();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("aborting Dispatcher.dispatch signal on Ownership fence cancels in-flight execution without recording a delivery receipt", async () => {
  let wsStarted!: () => void;
  const started = new Promise<void>(resolve => { wsStarted = resolve; });
  let wsClosed!: () => void;
  const closed = new Promise<void>(resolve => { wsClosed = resolve; });

  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
  });
  wss.on("connection", ws => {
    ws.on("close", () => wsClosed());
    ws.on("message", raw => {
      const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
      if (msg.type === "request" && msg.method === "execute") wsStarted();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const pool = new WorkerdExec({ url: `http://127.0.0.1:${port}` });

  const commits: string[] = [];
  const recordedEvents: string[] = [];
  const store: BotStoreLike = {
    async open(bot: string): Promise<BotDatabaseLike> {
      return {
        bot,
        queued: 0,
        waitingIn: () => 0,
        sql: {
          query: async () => [],
          exec: async () => ({ changes: 0, lastInsertRowid: null }),
          begin: async () => {},
          commit: async () => {},
          rollback: async () => {},
        },
        async beginEvent() {},
        async commitEvent(opts?: { delivery?: string }) {
          if (opts?.delivery) commits.push(opts.delivery);
          return { seq: null, wrote: false };
        },
        abortEvent() {},
        async delivered() { return false; },
        async pageCall() { return null; },
        async migrate() {},
      } as unknown as BotDatabaseLike;
    },
    async release() {},
    async destroy() {},
    async close() {},
  };

  const dispatcher = new Dispatcher({
    node: "cf-worker-test",
    db: {
      async query(sql: string) {
        if (sql.includes("insert into bot_events")) {
          recordedEvents.push(sql);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [{ paused: false, shared_app: false, app_status: "ready", public_blocked: false }], rowCount: 1 };
      },
    },
    store,
    versions: {
      releasedMetadata: async () => ({
        version: 1,
        handlers: ["message"],
        storage: "bot",
        hasMigrations: false,
        hasOtherServers: false,
        publicBlocked: false,
        publicLinkOn: false,
      }),
      shared: async () => ({
        bot: "bot-fenced",
        version: 1,
        script: "export default { message() {} };",
        manifest: { commands: [] },
        createdAt: Date.now(),
      }),
    },
    schedules: { take: async () => true, done: async () => {}, retry: async () => {} },
    feeds: { host: () => ({}) },
    outbound: { fetch: async () => ({ status: 200, headers: {}, body: "" }) },
    ai: { run: async () => ({}), transcribe: async () => ({}), image: async () => ({}), decide: async () => ({}) },
    discord: {
      rest: { within: () => ({}) },
      applicationId: "app-1",
      directory: { bot: async () => null, recordChoice: async () => {} },
      limiter: { limit: 200, tryTake: () => true, windows: () => ({}), merge: () => {} },
    },
    pool,
  } as unknown as DispatcherOptions);

  try {
    const controller = new AbortController();
    const event = {
      kind: "message",
      bot: "bot-fenced",
      guild: "g1",
      channel: "c1",
      user: { id: "u1", name: "alice" },
      at: Date.now(),
      message: { id: "m1", content: "hi", mentionsBot: true },
      delivery: "del-fenced-1",
    } as unknown as BotEvent;

    const pending = dispatcher.dispatch(event, undefined, controller.signal);
    await started;
    controller.abort(new Error("Invocation lease fenced: heartbeat_expired"));

    const [result] = await Promise.all([pending, closed]);
    assert.deepEqual(result, { ran: false, reason: "invocation lease fenced", retry: true });
    assert.deepEqual(commits, [], "fenced abort must not commit a delivery receipt");
    assert.deepEqual(recordedEvents, [], "fenced abort must not record a bot_events failure");
  } finally {
    pool.close();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("non-page events do not burn their wallMs budget waiting in BotShardDO's lock queue, while page events and genuinely slow handlers still time out", async () => {
  // Simulates BotShardDO's turn queue + `queued`/`started` control events (only emitted when `notifyStarted: true`).
  let turnTail: Promise<void> = Promise.resolve();
  let turnDepth = 0;
  const acquireTurn = (): Promise<() => void> => {
    turnDepth++;
    let done = false;
    let resolveNext!: () => void;
    const next = new Promise<void>(r => { resolveNext = r; });
    const release = () => {
      if (done) return;
      done = true;
      turnDepth = Math.max(0, turnDepth - 1);
      resolveNext();
    };
    const prev = turnTail;
    turnTail = prev.then(() => next, () => next);
    return prev.then(() => release, () => release);
  };

  let holdLockGate: Promise<void> | null = null;
  let holdAfterStartGate: Promise<void> | null = null;
  let legacyMode = false;
  const seenNotifyStarted: boolean[] = [];

  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
  });
  wss.on("connection", ws => {
    let closed = false;
    ws.on("close", () => { closed = true; });
    ws.on("message", raw => {
      const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
      if (msg.type !== "request" || msg.method !== "execute") return;
      const notifyStarted = !legacyMode && (msg.params as { notifyStarted?: unknown } | undefined)?.notifyStarted === true;
      seenNotifyStarted.push(Boolean((msg.params as { notifyStarted?: unknown } | undefined)?.notifyStarted));
      void (async () => {
        if (notifyStarted && turnDepth > 0) {
          ws.send(JSON.stringify({ type: "event", event: { type: "queued" } }));
        }
        const release = await acquireTurn();
        try {
          if (closed) return;
          if (notifyStarted) {
            ws.send(JSON.stringify({ type: "event", event: { type: "started" } }));
          }
          if (holdLockGate) {
            const gate = holdLockGate;
            holdLockGate = null;
            await gate;
          }
          if (holdAfterStartGate) {
            const gate = holdAfterStartGate;
            holdAfterStartGate = null;
            await gate;
          }
          if (closed) return;
          const prelude = JSON.stringify({ ok: true, handled: true, result: { ok: true } });
          ws.send(JSON.stringify({
            type: "response",
            id: msg.id,
            result: {
              output: [prelude],
              truncated: false,
              returned: { index: 0, json: true, truncated: false },
              cpuMs: 2,
            },
          }));
        } finally {
          release();
        }
      })();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const pool = new WorkerdExec({ url: `http://127.0.0.1:${port}` });

  const version: BotVersion = {
    bot: "bot-lock-wait",
    version: 1,
    script: "export default { schedule() {}, page: {} };",
    manifest: {
      commands: [],
      ui: {
        methods: {
          ping: { access: "member", input: { type: "object", properties: {} } },
        },
      },
    } as unknown as BotVersion["manifest"],
    createdAt: Date.now(),
  };
  const host: BotHost = {
    sql: {
      query: async () => [],
      exec: async () => ({ changes: 0, lastInsertRowid: null }),
      begin: async () => {},
      commit: async () => {},
      rollback: async () => {},
    },
    discord: {} as BotHost["discord"],
    fetch: async () => ({ status: 200, headers: {}, body: "" }),
    ai: async () => ({ text: "" }),
    log: () => {},
  } as unknown as BotHost;

  const scheduleEvent = (name: string): BotEvent => ({
    kind: "schedule",
    bot: "bot-lock-wait",
    name,
    guild: null,
    channel: null,
    user: null,
    at: Date.now(),
    scheduledAt: Date.now(),
    firedAt: Date.now(),
  });

  try {
    // 1. Event A holds BotShardDO's lock for 240 ms (> Event B's 120 ms wallMs budget).
    //    Queued non-page Event B must wait cleanly without tripping `reason: "wall"` and execute once Event A finishes.
    let releaseA!: () => void;
    holdLockGate = new Promise<void>(resolve => { releaseA = resolve; });
    const runA = runEvent({ version, event: scheduleEvent("event-a"), host, pool, limits: { wallMs: 600, waitingWallMs: 1_500 } });
    while (turnDepth === 0) await new Promise(resolve => setTimeout(resolve, 5));

    const runB = runEvent({ version, event: scheduleEvent("event-b"), host, pool, limits: { wallMs: 120, waitingWallMs: 1_500 } });
    // Hold Event A well past Event B's 120 ms wallMs limit.
    await new Promise(resolve => setTimeout(resolve, 240));
    releaseA();

    const [outA, outB] = await Promise.all([runA, runB]);
    assert.equal(outA.ok, true);
    assert.equal(outB.ok, true, `queued non-page event must not falsely fail with wall timeout: ${JSON.stringify(outB)}`);
    assert.ok(outB.wallMs < 120, `execution wallMs (${outB.wallMs}) should reflect post-lock run time, not lock wait`);

    // 2. A `page` event MUST still include queue wait in its deadline and expire if queue wait exceeds it.
    let releaseHolder!: () => void;
    holdLockGate = new Promise<void>(resolve => { releaseHolder = resolve; });
    const holder = runEvent({ version, event: scheduleEvent("holder-for-page"), host, pool, limits: { wallMs: 600, waitingWallMs: 1_500 } });
    while (turnDepth === 0) await new Promise(resolve => setTimeout(resolve, 5));

    const pageAt = Date.now();
    const pageEvent: PageEvent = {
      kind: "page",
      bot: "bot-lock-wait",
      guild: "12345678901234568",
      channel: null,
      user: { id: "12345678901234567", name: "alice" },
      at: pageAt,
      op: "method",
      name: "ping",
      args: {},
      call: {
        id: "page_call_12345",
        user: { id: "12345678901234567", name: "alice" },
        rights: "member",
        guild: { id: "12345678901234568", name: "test" },
        channel: null,
        surface: "web",
        instance: null,
        preview: false,
      },
    } as unknown as PageEvent;
    const pageClock = new EventClock({ wallMs: 100, maxMs: 100, deadline: pageAt + 100, mayWait: () => false });
    const pageOut = await runEvent({ version, event: pageEvent, host, pool, clock: pageClock, limits: { wallMs: 100, waitingWallMs: 100 } });
    releaseHolder();
    await holder;
    assert.equal(pageOut.ok, false);
    assert.equal(pageOut.reason, "wall", "page event must still time out if lock queue wait exceeds its deadline");
    assert.equal(seenNotifyStarted.at(-1), false, "page event must not request lock-wait deferral");

    // 3. A genuinely slow non-page handler that runs past `wallMs` AFTER acquiring the lock STILL fails with `reason: "wall"`.
    let releaseSlow!: () => void;
    holdAfterStartGate = new Promise<void>(resolve => { releaseSlow = resolve; });
    const slowOut = await runEvent({ version, event: scheduleEvent("genuinely-slow"), host, pool, limits: { wallMs: 100, waitingWallMs: 1_500 } });
    releaseSlow();
    assert.equal(slowOut.ok, false);
    assert.equal(slowOut.reason, "wall", "genuinely slow handler must still time out at wallMs after lock acquisition");

    // 4. Rolling-deploy backwards compatibility: older BotShardDO that never emits `queued`/`started` still works seamlessly.
    legacyMode = true;
    const legacyOk = await runEvent({ version, event: scheduleEvent("legacy-ok"), host, pool, limits: { wallMs: 200, waitingWallMs: 1_500 } });
    assert.equal(legacyOk.ok, true);
    let releaseLegacySlow!: () => void;
    holdAfterStartGate = new Promise<void>(resolve => { releaseLegacySlow = resolve; });
    const legacySlow = await runEvent({ version, event: scheduleEvent("legacy-slow"), host, pool, limits: { wallMs: 100, waitingWallMs: 1_500 } });
    releaseLegacySlow();
    assert.equal(legacySlow.ok, false);
    assert.equal(legacySlow.reason, "wall", "older BotShardDO without queued/started frames must still time out cleanly");
  } finally {
    pool.close();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("BotShardDO duplicate-delivery short-circuit payload is legacy-compatible with older control-plane callers that ignore alreadyDelivered", async () => {
  // Exact payload returned by BotShardDO when `delivery && this.hasDelivery(delivery)` inside the write turn lock.
  const botShardDuplicateResult = {
    output: [JSON.stringify({ ok: true, handled: false })],
    truncated: false,
    returned: { index: 0, json: true, truncated: false },
    cpuMs: 0,
    deliveryRecorded: true,
    alreadyDelivered: true,
  };

  // Simulate an older control-plane caller whose `guestResult()` drops unfamiliar `alreadyDelivered`!
  const legacyPool = {
    open() {
      let onMessage: ((message: unknown) => void) | undefined;
      return {
        dispatched: true,
        listen(cb: (message: unknown) => void) { onMessage = cb; },
        send(message: WireMessage) {
          if (message.type === "request" && message.method === "execute") {
            const { alreadyDelivered: _droppedByLegacyCaller, ...legacyVisible } = botShardDuplicateResult;
            queueMicrotask(() => onMessage?.({ type: "response", id: message.id, result: legacyVisible }));
          }
        },
        end() {},
      };
    },
  };

  const commits: Array<{ delivery?: string }> = [];
  const recordedEvents: Array<{ ok: boolean; reason?: string }> = [];
  const store: BotStoreLike = {
    async open(bot: string): Promise<BotDatabaseLike> {
      return {
        bot,
        queued: 0,
        waitingIn: () => 0,
        sql: {
          query: async () => [],
          exec: async () => ({ changes: 0, lastInsertRowid: null }),
          begin: async () => {},
          commit: async () => {},
          rollback: async () => {},
        },
        async beginEvent() {},
        async commitEvent(opts?: { delivery?: string }) {
          commits.push(opts ?? {});
          return { seq: null, wrote: false };
        },
        abortEvent() {},
        async delivered() { return false; },
        async pageCall() { return null; },
        async migrate() {},
      } as unknown as BotDatabaseLike;
    },
    async release() {},
    async destroy() {},
    async close() {},
  };

  const dispatcher = new Dispatcher({
    node: "cf-worker-legacy-caller",
    db: {
      async query(sql: string, params?: unknown[]) {
        if (sql.includes("insert into bot_events")) {
          recordedEvents.push({ ok: Boolean(params?.[3]), reason: (params?.[4] as string | null | undefined) ?? undefined });
          return { rows: [], rowCount: 1 };
        }
        return { rows: [{ paused: false, shared_app: false, app_status: "ready", public_blocked: false }], rowCount: 1 };
      },
    },
    store,
    versions: {
      releasedMetadata: async () => ({
        version: 1,
        handlers: ["message"],
        storage: "bot",
        hasMigrations: false,
        hasOtherServers: false,
        publicBlocked: false,
        publicLinkOn: false,
      }),
      shared: async () => ({
        bot: "bot-legacy-dup",
        version: 1,
        script: "export default { message() {} };",
        manifest: { commands: [] },
        createdAt: Date.now(),
      }),
    },
    schedules: { take: async () => true, done: async () => {}, retry: async () => {} },
    feeds: { host: () => ({}) },
    outbound: { fetch: async () => ({ status: 200, headers: {}, body: "" }) },
    ai: { run: async () => ({}), transcribe: async () => ({}), image: async () => ({}), decide: async () => ({}) },
    discord: {
      rest: { within: () => ({}) },
      applicationId: "app-1",
      directory: { bot: async () => null, recordChoice: async () => {} },
      limiter: { limit: 200, tryTake: () => true, windows: () => ({}), merge: () => {} },
    },
    pool: legacyPool,
  } as unknown as DispatcherOptions);

  const result = await dispatcher.dispatch({
    kind: "message",
    bot: "bot-legacy-dup",
    guild: "g1",
    channel: "c1",
    user: { id: "u1", name: "alice" },
    at: Date.now(),
    message: { id: "m1", content: "hi", mentionsBot: true },
    delivery: "del-legacy-dup-1",
  } as unknown as BotEvent);

  assert.equal(result.ran, true);
  assert.equal(result.outcome.ok, true, `older control-plane caller must not fail with "The sandbox returned no result": ${JSON.stringify(result.outcome)}`);
  assert.equal(result.outcome.reason, undefined);
  assert.equal(result.outcome.deliveryRecorded, true);
  assert.deepEqual(result.outcome.logs, []);
  assert.deepEqual(commits, [{}], "older caller sees deliveryRecorded=true and skips fallback delivery commit");
  assert.equal(recordedEvents.every((e) => e.ok && !e.reason), true, "older caller records no host failure");
});
