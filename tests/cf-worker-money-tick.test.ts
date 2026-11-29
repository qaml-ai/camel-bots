// The Workers control plane's money jobs (cloudflare-worker/src/worker-node.ts, src/app/money-tick.ts): the cron
// enqueues `money_tick` on its minutes unless MONEY_JOBS=off, and the queue consumer runs a dry tick that reads through
// the lease and writes nothing but the lease's rows and its summary. Postgres is mocked: what reaches it is asserted by
// its SQL.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Db } from "../src/db.ts";
import { MONEY_STATE_KEY_DRY, isReadOnlySql } from "../src/app/money-tick.ts";
import { handleWorkerQueue, runWorkerScheduled, type WorkerEnv } from "../cloudflare-worker/src/index.ts";

/** A row every aggregate read answers with zeros, so each preview runs to its end against an empty world. */
const ZERO = { n: 0, people: 0, lots: 0, lost: "0", tracked: 0, credits: "0", immediate: 0, digest_people: 0, stale: 0, sides: 0 };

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

describe("Workers money jobs: the tick from the cron and the queue", () => {
  it("the cron enqueues money_tick every 5 minutes two past, unless MONEY_JOBS=off", async () => {
    const db = makeMockDb(() => ({ rows: [] }));
    const { env, slow } = queues();
    const money = async (minute: number, extra: Partial<WorkerEnv> = {}) => {
      slow.length = 0;
      await runWorkerScheduled({ cron: "* * * * *", scheduledTime: at(minute) }, { ...env, ...extra }, undefined, { db, now: () => at(minute) });
      return slow.filter((m) => m.kind === "money_tick").length;
    };
    assert.equal(await money(0), 0);
    assert.equal(await money(2), 1);
    assert.equal(await money(7), 1);
    assert.equal(await money(9), 0);
    assert.equal(await money(2, { MONEY_JOBS: "on" }), 1);
    assert.equal(await money(2, { MONEY_JOBS: "off" }), 0);
    assert.equal(await money(2, { MONEY_JOBS: "typo" }), 0);
  });

  it("a dry money_tick job takes each job's actor under the invocation's own registration, reads, and writes only the lease's rows and its summary", async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const db = makeMockDb((sql, params) => {
      queries.push({ sql, params });
      if (sql.includes("insert into bot_owners")) return { rows: [{ epoch: 1 }] };
      if (/count\(|coalesce\(sum/.test(sql)) return { rows: [ZERO] };
      return { rows: [] };
    });
    const { env } = queues();
    const acked: string[] = [];
    const summary = await handleWorkerQueue(
      {
        queue: "camel-bots-slow",
        messages: [{ id: "money-1", timestamp: new Date(at(2)), body: { kind: "money_tick", at: at(2) }, attempts: 1, ack: () => acked.push("money-1"), retry: () => {} }],
        ackAll() {},
        retryAll() {},
      },
      env,
      undefined,
      { db },
    );
    assert.equal(summary.acked, 1);
    assert.equal(summary.retried, 0);
    assert.deepEqual(summary.errors, []);
    assert.deepEqual(acked, ["money-1"]);
    // The registration is named after the invocation, never `cf-worker` itself, and takes every job's actor through it.
    const registrations = queries.filter((q) => q.sql.includes("insert into nodes")).map((q) => String(q.params?.[0]));
    assert.equal(registrations.length, 1);
    assert.match(registrations[0]!, /^cf-worker-/);
    const actors = queries.filter((q) => q.sql.includes("insert into bot_owners")).map((q) => q.params?.[0]);
    assert.deepEqual(actors, ["credits:lots", "credits:v2-runs", "credits:free-tier", "credits:creators", "credits:rewards", "credits:referrals"]);
    assert.ok(queries.filter((q) => q.sql.includes("insert into bot_owners")).every((q) => q.params?.[1] === registrations[0]));
    // Dry: every other statement is a plain read, but the summary into ops_state and leaving the cluster.
    const writes = queries.filter((q) => !isReadOnlySql(q.sql)).map((q) => q.sql.replace(/\s+/g, " ").trim());
    const allowed = (sql: string) => sql.startsWith("insert into nodes") || sql.startsWith("insert into bot_owners") || sql.startsWith("delete from nodes where node = $1 and session = $2") || sql.startsWith("insert into ops_state");
    assert.deepEqual(writes.filter((sql) => !allowed(sql)), []);
    const state = queries.find((q) => q.sql.includes("insert into ops_state"));
    assert.equal(state?.params?.[0], MONEY_STATE_KEY_DRY);
    const stored = JSON.parse(String(state?.params?.[1]));
    assert.equal(stored.mode, "dry");
    assert.deepEqual(Object.keys(stored.jobs), ["credits_expire", "v2_runs", "free_tier", "creators", "rewards", "referrals"]);
    assert.deepEqual(Object.values(stored.jobs).map((job: any) => job.status), ["ran", "ran", "ran", "ran", "ran", "ran"]);
    // The previews read the money tables.
    for (const table of ["end_user_lots", "end_user_v2_runs", "credit_allowances", "creators", "credit_rewards", "referrals"]) {
      assert.ok(queries.some((q) => q.sql.includes(table)), `${table} read`);
    }
    assert.ok(queries.some((q) => q.sql.includes("delete from nodes where node = $1 and session = $2")), "left the cluster");
  });
});
