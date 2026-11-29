// The ops plane's tick (src/ops/tick.ts), as the Workers deploy runs it from a queue job: the deploy's heartbeat and
// node_started, the watcher's round under a lease of the tick's own, the budget, the triage spend reset, and the servers'
// refresh job. Postgres; the watcher's checks run against an empty world.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ownership } from "../src/storage/ownership.ts";
import { OPS_FORGOT_AT_KEY, OPS_PRUNED_AT_KEY, OpsWatcher, WATCHER_ACTOR } from "../src/ops/watcher.ts";
import { MADE_WITH_LINE } from "../src/shared/made-with.ts";
import {
  OPS_SERVERS_REFRESH_MINUTE, OPS_TICK_EVERY_MIN, SERVERS_ACTOR, heartbeatNode, opsServersRefreshDue, opsTickDue, runOpsServersRefresh, runOpsTick, within,
} from "../src/ops/tick.ts";
import type { ServersRefreshed } from "../src/ops/servers.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const NODE = "cf-worker";
const URL = "https://bots.example";
let sessions = 0;
const session = () => `${NODE}-${(++sessions).toString(36)}-test`;
const heartbeat = (sha: string, who = session()) => ({ node: NODE, url: URL, session: who, release: { sha }, gateway: "durable-objects" });
const sent: unknown[] = [];
const mail = { mailer: { async send(message: unknown) { sent.push(message); } }, from: "ops@example.com", to: ["team@example.com"] };

/** One tick as cloudflare-worker/src/worker-node.ts makes it: a fresh Ownership named after the invocation, the watcher on it. */
function tick(sha: string, options: { triage?: { resetSpend(): Promise<boolean> }; budgetMs?: number } = {}) {
  const who = session();
  const lease = new Ownership(db, { node: who, ttlMs: 60_000 });
  const watcher = new OpsWatcher({ db, ownership: lease, node: NODE, mail, team: [] });
  return runOpsTick({ db, ownership: lease, watcher, ...(options.triage ? { triage: options.triage } : {}), heartbeat: heartbeat(sha, who), pruneNodesLike: `${NODE}-%`, budgetMs: options.budgetMs ?? 60_000 });
}

test("the cron's minutes: a tick every five, the servers' refresh once an hour", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 28, 20, minute));
  assert.equal(OPS_TICK_EVERY_MIN, 5);
  assert.deepEqual([0, 5, 14, 15, 55].map(minute => opsTickDue(at(minute))), [true, true, false, true, true]);
  assert.deepEqual([OPS_SERVERS_REFRESH_MINUTE, 0, 8].map(minute => opsServersRefreshDue(at(minute))), [true, false, false]);
});

test("within: the value in time, or done false once the time passed", async () => {
  assert.deepEqual(await within(Promise.resolve(1), 1_000), { done: true, value: 1 });
  assert.deepEqual(await within(new Promise(() => {}), 20), { done: false });
  assert.deepEqual(await within(Promise.resolve(1), 0), { done: false });
});

test("a tick heartbeats the deploy once per release, runs the watcher's round under its lease, resets the triage spend and leaves the cluster", async () => {
  let resets = 0;
  const first = await tick("aaa1111", { triage: { async resetSpend() { resets++; return true; } } });
  assert.deepEqual(first.errors, []);
  assert.equal(first.watcher, "ran");
  assert.equal(first.settled, true);
  assert.equal(first.heartbeat?.started, true);
  assert.equal(first.triageSpendReset, true);
  assert.equal(resets, 1);
  // The round ran: the watcher's actor is this tick's (its session), and the checks' state was written.
  const { rows: [actor] } = await db.query("select node from bot_owners where bot = $1", [WATCHER_ACTOR]);
  assert.equal(actor.node, `${NODE}-1-test`);
  // The deploy's rows: app_nodes seen now, nodes live; the tick's own registration gone (it left the cluster).
  const { rows: nodes } = await db.query("select node, expires_at > now() as live from nodes order by node");
  assert.deepEqual(nodes, [{ node: NODE, live: true }]);
  const { rows: [app] } = await db.query("select url, updated_at > now() - interval '1 minute' as fresh from app_nodes where node = $1", [NODE]);
  assert.deepEqual(app, { url: URL, fresh: true });
  const started = async () => (await db.query("select detail from ops_events where kind = 'node_started' and node = $1 order by id", [NODE])).rows.map(row => row.detail);
  assert.deepEqual((await started()).map(detail => [detail.sha, detail.gateway, detail.madeWith]), [["aaa1111", "durable-objects", MADE_WITH_LINE]]);

  // The same release again: no second node_started, and the lease was free for this tick.
  const second = await tick("aaa1111");
  assert.equal(second.watcher, "ran");
  assert.equal(second.heartbeat?.started, false);
  assert.equal((await started()).length, 1);
  // A new release: recorded once (the health tool's last_deploy).
  const third = await tick("bbb2222");
  assert.equal(third.heartbeat?.started, true);
  assert.deepEqual((await started()).map(detail => detail.sha), ["aaa1111", "bbb2222"]);
  assert.equal((await db.query("select count(*)::int as n from nodes")).rows[0].n, 1);
});

test("while another registration holds the watcher's actor, a tick skips the round and still heartbeats; it runs once the holder is gone", async () => {
  const holder = new Ownership(db, { node: `${NODE}-holder`, ttlMs: 60_000 });
  const taken = await holder.acquire(WATCHER_ACTOR);
  assert.ok("claim" in taken);
  const skipped = await tick("bbb2222");
  assert.equal(skipped.watcher, "skipped");
  assert.equal(skipped.settled, true);
  assert.deepEqual(skipped.errors, []);
  assert.equal(skipped.heartbeat?.started, false);
  const { rows: [actor] } = await db.query("select node from bot_owners where bot = $1", [WATCHER_ACTOR]);
  assert.equal(actor.node, `${NODE}-holder`);
  // Left as a dead tick would (its heartbeat only expires): the actor is free once that happens; here, at once.
  await holder.close();
  const ran = await tick("bbb2222");
  assert.equal(ran.watcher, "ran");
  assert.equal((await db.query("select count(*)::int as n from nodes")).rows[0].n, 1);
});

test("a round past the budget is reported, the background work told to stop, and the lease freed anyway", async () => {
  let stopped = 0;
  let closed = 0;
  const watcher = { run: () => new Promise<never>(() => {}), stop() { stopped++; }, async settled() {} };
  const started = Date.now();
  const result = await runOpsTick({ db, ownership: { async close() { closed++; } }, watcher, budgetMs: 200 });
  assert.equal(result.watcher, "timed_out");
  assert.equal(result.settled, true);
  assert.equal(stopped, 1);
  assert.equal(closed, 1);
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual(result.errors, []);
});

test("a tick never throws: a failing heartbeat, triage reset or lease close is in its errors", async () => {
  const watcher = { async run() { return { found: 0 }; }, stop() {}, async settled() {} };
  const result = await runOpsTick({
    db, watcher, budgetMs: 10_000,
    ownership: { async close() { throw new Error("lease gone"); } },
    triage: { async resetSpend(): Promise<boolean> { throw new Error("camelRun down"); } },
    // No node name: the heartbeat's insert is refused.
    heartbeat: { ...heartbeat("ccc3333"), node: null as unknown as string },
  });
  assert.equal(result.watcher, "ran");
  assert.equal(result.heartbeat, undefined);
  assert.ok(result.errors.some(error => error.startsWith("heartbeat: ")));
  assert.ok(result.errors.some(error => error.startsWith("triage_spend_reset: camelRun down")));
  assert.ok(result.errors.some(error => error.startsWith("lease_close: lease gone")));
  assert.equal(result.errors.length, 3);
});

test("heartbeatNode alone: the rows, and node_started only when the release changes", async () => {
  await db.query("delete from ops_events where kind = 'node_started'");
  assert.deepEqual(await heartbeatNode(db, heartbeat(null as unknown as string)), { started: true });
  assert.deepEqual(await heartbeatNode(db, heartbeat(null as unknown as string)), { started: false });
  assert.deepEqual(await heartbeatNode(db, heartbeat("ddd4444")), { started: true });
  assert.deepEqual(await heartbeatNode(db, heartbeat("ddd4444")), { started: false });
  const { rows } = await db.query("select detail->>'sha' as sha from ops_events where kind = 'node_started' order by id");
  assert.deepEqual(rows.map(row => row.sha), [null, "ddd4444"]);
});

test("the servers' refresh runs when due under its own actor, keeps nothing when its budget cuts it, and skips while another holds it", async () => {
  await db.query("delete from ops_state where key = 'servers_refresh'");
  const done: ServersRefreshed = { apps: 1, failed: 0, skipped: 0, guilds: 3, removed: 0, detailed: 0, stopped: false };
  let calls = 0;
  const servers = async (signal: AbortSignal) => { calls++; return { ...done, stopped: signal.aborted }; };
  const lease = () => new Ownership(db, { node: session(), ttlMs: 60_000 });
  const ran = await runOpsServersRefresh({ db, ownership: lease(), servers, budgetMs: 30_000 });
  assert.deepEqual({ refresh: ran.refresh, stopped: ran.stopped, error: ran.error }, { refresh: "ran", stopped: false, error: undefined });
  assert.equal(calls, 1);
  const { rows: [kept] } = await db.query("select value from ops_state where key = 'servers_refresh'");
  assert.equal(JSON.parse(kept.value).guilds, 3);
  // Within the cadence: not due, no read.
  assert.equal((await runOpsServersRefresh({ db, ownership: lease(), servers, budgetMs: 30_000 })).refresh, "not_due");
  assert.equal(calls, 1);

  // Due again, but reading past the budget: stopped between requests, not kept, so the next due job starts over.
  await db.query("delete from ops_state where key = 'servers_refresh'");
  const slow = (signal: AbortSignal) => new Promise<ServersRefreshed>(resolve => signal.addEventListener("abort", () => resolve({ ...done, stopped: true }), { once: true }));
  const cut = await runOpsServersRefresh({ db, ownership: lease(), servers: slow, budgetMs: 100 });
  assert.deepEqual({ refresh: cut.refresh, stopped: cut.stopped }, { refresh: "ran", stopped: true });
  assert.equal((await db.query("select count(*)::int as n from ops_state where key = 'servers_refresh'")).rows[0].n, 0);

  // Another job's actor: skipped, nothing read.
  const holder = new Ownership(db, { node: `${NODE}-servers-holder`, ttlMs: 60_000 });
  assert.ok("claim" in await holder.acquire(SERVERS_ACTOR));
  assert.equal((await runOpsServersRefresh({ db, ownership: lease(), servers, budgetMs: 30_000 })).refresh, "skipped");
  assert.equal(calls, 1);
  await holder.close();
  // Every job left the cluster: only the deploy's row remains.
  const { rows: nodes } = await db.query("select node from nodes order by node");
  assert.deepEqual(nodes, [{ node: NODE }]);
});

test("hourly prunes and daily forgets persist their cadence in ops_state across fresh OpsWatcher instances", async () => {
  await db.query("delete from ops_state where key = any($1)", [[OPS_PRUNED_AT_KEY, OPS_FORGOT_AT_KEY]]);
  const sqls: string[] = [];
  const spyDb = {
    query: (sql: string, params?: unknown[]) => {
      sqls.push(sql);
      return db.query(sql, params);
    },
    connect: () => db.connect(),
  } as unknown as typeof db;
  const runFresh = async () => {
    sqls.length = 0;
    const lease = new Ownership(spyDb, { node: session(), ttlMs: 60_000 });
    const watcher = new OpsWatcher({ db: spyDb, ownership: lease, node: NODE, mail, team: [] });
    const res = await runOpsTick({ db: spyDb, ownership: lease, watcher, budgetMs: 60_000 });
    assert.equal(res.watcher, "ran");
    assert.deepEqual(res.errors, []);
    return {
      pruned: sqls.some(sql => sql.includes("delete from discord_actions")),
      forgot: sqls.some(sql => sql.includes("update camel_create_runs set guild = null")),
    };
  };

  // First fresh invocation claims both hourly prune and daily forget.
  assert.deepEqual(await runFresh(), { pruned: true, forgot: true });
  // Next 5-minute Worker invocation with a brand-new OpsWatcher skips both.
  assert.deepEqual(await runFresh(), { pruned: false, forgot: false });
  // After an hour, hourly prunes run again while daily forgets stay skipped.
  await db.query("update ops_state set updated_at = now() - interval '61 minutes' where key = $1", [OPS_PRUNED_AT_KEY]);
  assert.deepEqual(await runFresh(), { pruned: true, forgot: false });
  // After 24 hours, daily forgets run again while hourly prunes stay skipped.
  await db.query("update ops_state set updated_at = now() - interval '25 hours' where key = $1", [OPS_FORGOT_AT_KEY]);
  assert.deepEqual(await runFresh(), { pruned: false, forgot: true });
});
