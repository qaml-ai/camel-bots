// The Workers control plane's ops plane (cloudflare-worker/src/worker-node.ts, src/ops/tick.ts): the cron enqueues the
// `ops_tick` and `ops_servers_refresh` jobs on their minutes, the queue consumer runs them through the node's lease and
// heartbeat, and the triage agent's tool server is mounted under /ops/ without the operator token. Postgres is mocked:
// what reaches it is asserted by its SQL.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import type { Db } from "../src/db.ts";
import { GITHUB_TOKEN_PATH, TRIAGE_PATH } from "../src/ops/triage-agent.ts";
import { WATCHER_ACTOR } from "../src/ops/watcher.ts";
import { runOpsTick } from "../src/ops/tick.ts";
import { RequestScope } from "../cloudflare-worker/src/request-scope.ts";
import { handleWorkerQueue, handleWorkerRequest, runWorkerScheduled, type WorkerEnv } from "../cloudflare-worker/src/index.ts";

function makeMockDb(handler: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number }): Db {
  const exec = async (sql: string, params?: unknown[]) => {
    const res = handler(sql, params);
    return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
  };
  return { query: exec, async connect() { return { query: exec, release() {} }; }, async end() {} } as unknown as Db;
}

function queues() {
  const slow: any[] = [];
  const fast: any[] = [];
  const env: WorkerEnv = {
    INTERNAL_SECRET: "tick-sec",
    JOBS_QUEUE: { async send(body) { fast.push(body); }, async sendBatch(items) { for (const item of items) fast.push(item.body); } },
    SLOW_QUEUE: { async send(body) { slow.push(body); }, async sendBatch(items) { for (const item of items) slow.push(item.body); } },
  };
  return { env, slow, fast };
}

const at = (minute: number) => Date.parse(`2026-11-28T20:${String(minute).padStart(2, "0")}:00.000Z`);

describe("Workers ops plane: the watcher, healing and triage from the cron and queues", () => {
  it("the cron enqueues ops_tick every 5 minutes and ops_servers_refresh at minute 7, unless OPS_WATCH=off", async () => {
    const db = makeMockDb(() => ({ rows: [] }));
    const { env, slow } = queues();
    const kinds = async (minute: number, extra: Partial<WorkerEnv> = {}) => {
      slow.length = 0;
      await runWorkerScheduled({ cron: "* * * * *", scheduledTime: at(minute) }, { ...env, ...extra }, undefined, { db, now: () => at(minute) });
      return slow.map((m) => m.kind).filter((kind: string) => kind.startsWith("ops_"));
    };
    assert.deepEqual(await kinds(14), []);
    assert.deepEqual((await kinds(15)).sort(), ["ops_spend_refresh", "ops_tick"]);
    assert.deepEqual(await kinds(7), ["ops_servers_refresh"]);
    assert.deepEqual(await kinds(0), ["ops_spend_refresh", "ops_tick"]);
    assert.deepEqual(await kinds(15, { OPS_WATCH: "off" }), ["ops_spend_refresh"]);
    assert.deepEqual(await kinds(7, { OPS_WATCH: "off" }), []);
  });

  it("an ops_tick job heartbeats the deploy, takes the watcher's actor under the invocation's own registration, and leaves the cluster", async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const db = makeMockDb((sql, params) => {
      queries.push({ sql, params });
      // The lease: this invocation's row is live, so the actor is taken (an epoch comes back).
      if (sql.includes("insert into bot_owners")) return { rows: [{ epoch: 1 }] };
      return { rows: [] };
    });
    const { env } = queues();
    const acked: string[] = [];
    const summary = await handleWorkerQueue(
      {
        queue: "camel-bots-slow",
        messages: [{ id: "tick-1", timestamp: new Date(at(15)), body: { kind: "ops_tick" }, attempts: 1, ack: () => acked.push("tick-1"), retry: () => {} }],
        ackAll() {},
        retryAll() {},
      },
      { ...env, RELEASE_SHA: "abc1234" },
      undefined,
      { db },
    );
    assert.equal(summary.acked, 1);
    assert.equal(summary.retried, 0);
    assert.deepEqual(summary.errors, []);
    assert.deepEqual(acked, ["tick-1"]);
    // The deploy's heartbeat: app_nodes and nodes for `cf-worker`, and node_started with the release (none recorded before).
    const appNodes = queries.find((q) => q.sql.includes("insert into app_nodes"));
    assert.deepEqual(appNodes?.params?.slice(0, 2), ["cf-worker", "https://bots.camelai.com"]);
    const started = queries.find((q) => q.sql.includes("insert into ops_events") && q.params?.[0] === "node_started");
    assert.ok(started, "node_started recorded");
    assert.match(String(started!.params?.[2] ?? started!.params?.[1]), /abc1234/);
    // The lease's registration is named after the invocation, never `cf-worker` itself, and takes the watcher's actor.
    const registrations = queries.filter((q) => q.sql.includes("insert into nodes")).map((q) => String(q.params?.[0]));
    assert.ok(registrations.includes("cf-worker"), "the deploy's heartbeat row");
    const own = registrations.filter((node) => node !== "cf-worker");
    assert.equal(own.length, 1);
    assert.match(own[0]!, /^cf-worker-/);
    const actor = queries.find((q) => q.sql.includes("insert into bot_owners"));
    assert.equal(actor?.params?.[0], WATCHER_ACTOR);
    assert.equal(actor?.params?.[1], own[0]);
    // The checks ran (findings reconciled), and the registration was dropped at the end.
    assert.ok(queries.some((q) => q.sql.includes("ops_findings")), "the watcher's round ran");
    const left = queries.filter((q) => q.sql.includes("delete from nodes where node = $1 and session = $2"));
    assert.deepEqual(left.map((q) => q.params?.[0]), [own[0]]);
    // A dead tick's rows past a day are pruned by name.
    assert.ok(queries.some((q) => q.sql.includes("delete from nodes where node like $1") && q.params?.[0] === "cf-worker-%"));
  });

  it("an ops_servers_refresh job takes the servers' actor and reads Discord only when due", async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const db = makeMockDb((sql, params) => {
      queries.push({ sql, params });
      if (sql.includes("insert into bot_owners")) return { rows: [{ epoch: 1 }] };
      // The last refresh was a moment ago: not due.
      if (sql.includes("select updated_at from ops_state where key = 'servers_refresh'")) return { rows: [{ updated_at: new Date() }] };
      return { rows: [] };
    });
    const { env } = queues();
    const summary = await handleWorkerQueue(
      {
        queue: "camel-bots-slow",
        messages: [{ id: "srv-1", timestamp: new Date(at(7)), body: { kind: "ops_servers_refresh" }, attempts: 1, ack: () => {}, retry: () => {} }],
        ackAll() {},
        retryAll() {},
      },
      env,
      undefined,
      { db },
    );
    assert.equal(summary.acked, 1);
    assert.deepEqual(summary.errors, []);
    const actor = queries.find((q) => q.sql.includes("insert into bot_owners"));
    assert.equal(actor?.params?.[0], "ops:servers");
    assert.ok(!queries.some((q) => q.sql.includes("discord_guilds")), "nothing read while the last refresh is fresh");
    assert.ok(queries.some((q) => q.sql.includes("delete from nodes where node = $1 and session = $2")));
  });

  it("mounts the triage tool server and GitHub token exchange under /ops/ without the operator token, a 404 while triage is off", async () => {
    const db = makeMockDb(() => ({ rows: [] }));
    const base: WorkerEnv = { INTERNAL_SECRET: "tick-sec", PUBLIC_URL: "https://bots.example" };
    const request = (path: string, method = "GET") => new Request(`https://bots.example${path}`, { method });
    // Off: no GitHub App, or TRIAGE not on.
    for (const env of [base, { ...base, TRIAGE: "on" }]) {
      const res = await handleWorkerRequest(request(TRIAGE_PATH), env, undefined, { db });
      assert.equal(res.status, 404);
      assert.equal(await res.text(), "not found");
    }
    // On: the App's credentials as secrets. A request without camelRun's identity token is turned away by the server
    // itself, not by the operator token's 404.
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const env: WorkerEnv = {
      ...base,
      TRIAGE: "on",
      TRIAGE_WRITES: "dry-run",
      GITHUB_APP_ID: "123",
      GITHUB_APP_INSTALLATION_ID: "456",
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      BUILDER_V2_TENANT: JSON.stringify({ tenantId: "tenant-test", apiKey: "key-test" }),
    };
    const tools = await handleWorkerRequest(request(TRIAGE_PATH, "POST"), env, undefined, { db });
    assert.notEqual(tools.status, 404);
    assert.ok([401, 503].includes(tools.status), `status ${tools.status}`);
    const exchange = await handleWorkerRequest(request(GITHUB_TOKEN_PATH, "POST"), env, undefined, { db });
    assert.equal(exchange.status, 401);
    assert.deepEqual(await exchange.json(), { error: "no token" });
    // A malformed key leaves triage off, and says so, instead of failing requests.
    const broken = await handleWorkerRequest(request(TRIAGE_PATH), { ...env, GITHUB_APP_PRIVATE_KEY: "not a key" }, undefined, { db });
    assert.equal(broken.status, 404);
  });

  it("drains timed-out OpsWatcher settled() work and its lease in the background scope before db.end", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const events: string[] = [];
    let ended = false;
    const db = {
      async query(sql: string) {
        assert.equal(ended, false, "no query may run after the request's pool ends");
        events.push(sql);
        return { rows: [], rowCount: 0 };
      },
      async end() { ended = true; events.push("end"); },
    } as unknown as Db;
    const scope = new RequestScope("ops-tick-test");
    scope.defer(() => db.end());
    scope.defer(() => { events.push("finalizer"); });
    const ownership = { async close() { await db.query("lease_close"); } };
    let stopped = 0;
    const bgWork = (async () => {
      await gate;
      await db.query("late_ops_watcher_query");
    })();
    const watcher = {
      async run() { return { found: 0 }; },
      stop() { stopped++; },
      settled() { return bgWork; },
    };
    const result = await runOpsTick({
      db, ownership, watcher, budgetMs: 20, settleGraceMs: 20,
      background: (work, label) => scope.fork(work, label),
    });
    assert.equal(result.watcher, "ran");
    assert.equal(result.settled, false);
    assert.equal(stopped, 1);
    assert.equal(scope.size, 1);
    const draining = scope.close();
    await Promise.resolve();
    assert.equal(ended, false);
    assert.deepEqual(events, [], "lease stays held while late OpsWatcher work is in flight");
    release();
    await draining;
    assert.deepEqual(events, ["late_ops_watcher_query", "lease_close", "finalizer", "end"]);
  });

  it("drains a timed-out OpsWatcher run() and its lease in the background scope before db.end", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const events: string[] = [];
    let ended = false;
    const db = {
      async query(sql: string) {
        assert.equal(ended, false, "no query may run after the request's pool ends");
        events.push(sql);
        return { rows: [], rowCount: 0 };
      },
      async end() { ended = true; events.push("end"); },
    } as unknown as Db;
    const scope = new RequestScope("ops-tick-run-timeout-test");
    scope.defer(() => db.end());
    const ownership = { async close() { await db.query("lease_close"); } };
    const watcher = {
      async run() {
        await gate;
        await db.query("late_round_query");
        return { found: 0 };
      },
      stop() {},
      async settled() {},
    };
    const result = await runOpsTick({
      db, ownership, watcher, budgetMs: 20, settleGraceMs: 20,
      background: (work, label) => scope.fork(work, label),
    });
    assert.equal(result.watcher, "timed_out");
    assert.equal(scope.size, 1);
    const draining = scope.close();
    await Promise.resolve();
    assert.equal(ended, false);
    assert.deepEqual(events, []);
    release();
    await draining;
    assert.deepEqual(events, ["late_round_query", "lease_close", "end"]);
  });
});
