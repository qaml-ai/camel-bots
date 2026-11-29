import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Db } from "../src/db.ts";
import type { BotEvent, CommandEvent, ScheduleEvent } from "../src/types.ts";
import { INBOX_ABANDON_BATCH, INBOX_SWEEP_BATCH, INBOX_SWEEP_MAX_BATCHES, WORKER_INBOX_LIMITS, handleWorkerQueue, runWorkerScheduled, scheduleDispatchItem, type WorkerEnv } from "../cloudflare-worker/src/index.ts";
import type { WorkerQueueJob } from "../cloudflare-worker/src/request-scope.ts";

const NOW = Date.UTC(2026, 10, 29, 3, 0, 0);

function makeMockDb(handler: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number }): Db {
  const exec = async (sql: string, params?: unknown[]) => {
    const res = handler(sql, params);
    return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
  };
  return { query: exec, async connect() { return { query: exec, release() {} }; }, async end() {} } as unknown as Db;
}

function makeQueue() {
  const sent: WorkerQueueJob[] = [];
  const queue: NonNullable<WorkerEnv["JOBS_QUEUE"]> = {
    async send(body) { sent.push(body); },
    async sendBatch(items) { for (const item of items) sent.push(item.body); },
  };
  return { queue, sent };
}

const scheduleEvent = (n: number): ScheduleEvent => ({ kind: "schedule", bot: `bot-${n}`, name: "tick", guild: null, channel: null, user: null, at: NOW, firedAt: NOW, scheduledAt: NOW - 1_000 });

describe("event_inbox rows on Workers", () => {
  it("a packed item whose dispatch threw is retried as one already in the inbox, so the retry runs it and closes its row", async () => {
    const { queue, sent } = makeQueue();
    const db = makeMockDb((sql) => (sql.includes("insert into event_inbox") || sql.includes("update event_inbox") ? { rows: [], rowCount: 1 } : { rows: [] }));
    const env: WorkerEnv = { INTERNAL_SECRET: "s", JOBS_QUEUE: queue };
    const items = [scheduleDispatchItem(scheduleEvent(1)), scheduleDispatchItem(scheduleEvent(2))];
    const result = await handleWorkerQueue(
      { queue: "camel-bots-jobs", messages: [{ id: "b1", timestamp: new Date(NOW), body: { kind: "schedule_batch", items }, attempts: 1, ack() {}, retry() {} }], ackAll() {}, retryAll() {} },
      env, undefined,
      { db, onDispatchEvent: async (event) => { if (event.bot === "bot-2") throw new Error("shard 500"); } },
    );
    assert.equal(result.acked, 1);
    assert.equal(result.errors.length, 1);
    // Before this the retry was a fresh `accept`, which found the key written already and did nothing: the row stayed
    // pending until the cron's sweep, or for good.
    assert.deepEqual(sent, [{ kind: "schedule", key: items[1]!.key, events: items[1]!.events, alreadyInInbox: true }]);
  });

  it("the cron gives up loudly on rows pending past 14 minutes or 20 attempts: closed as dropped, counted, an ops event", async () => {
    const { queue } = makeQueue();
    const opsEvents: unknown[][] = [];
    let abandonParams: unknown[] | undefined;
    const db = makeMockDb((sql, params) => {
      if (sql.includes("insert into ops_events")) { opsEvents.push(params ?? []); return { rows: [{ id: 1, at: new Date(NOW) }], rowCount: 1 }; }
      if (sql.includes("dropped = case when attempts >= $2")) {
        abandonParams = params;
        assert.match(sql, /done_at is null/);
        assert.match(sql, /i\.attempts >= \$2 or i\.created_at <= now\(\) - \$3 \* interval '1 millisecond'/);
        assert.match(sql, /set done_at = now\(\)/, "closed, as Node's Inbox closed a row it gave up on");
        // The events stay for the day, so a row can still be redriven by hand; a webhook's body goes at once
        // (docs/operations/data-handling.md), as Node's Inbox did.
        assert.match(sql, /events = case when key like 'webhook:%' then \(select coalesce\(jsonb_agg\(jsonb_build_object\('bot', e->'bot', 'kind', e->'kind'\)\)/);
        assert.match(sql, /else events end/);
        return {
          rows: [
            { key: "schedule:bot-a:tick::1", attempts: 20, created_at: new Date(NOW - 10 * 60_000), bots: ["bot-a"], kinds: ["schedule"] },
            { key: "shared:MESSAGE_CREATE:9", attempts: 1, created_at: new Date(NOW - 3 * 3600_000), bots: ["bot-b", "bot-c"], kinds: ["message"] },
          ],
        };
      }
      return { rows: [] };
    });
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (line: unknown) => { warned.push(String(line)); };
    let summary;
    try {
      summary = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: NOW }, { INTERNAL_SECRET: "s", JOBS_QUEUE: queue }, undefined, { db, now: () => NOW });
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(summary.errors, []);
    assert.equal(summary.inboxAbandoned, 2);
    assert.deepEqual(abandonParams, [INBOX_ABANDON_BATCH, WORKER_INBOX_LIMITS.attempts, WORKER_INBOX_LIMITS.maxAgeMs, "cf-worker"]);
    const event = opsEvents.find((params) => params[0] === "inbox_abandoned");
    assert.ok(event, "an inbox_abandoned ops event");
    const detail = typeof event![2] === "string" ? JSON.parse(event![2]) : event![2] as { count: number; byKind: Record<string, number>; sample: Array<{ key: string; attempts: number; ageMin: number; bots: string[] }> };
    assert.equal(detail.count, 2);
    assert.deepEqual(detail.byKind, { schedule: 1, message: 1 });
    assert.deepEqual(detail.sample.map((row: { key: string; attempts: number; ageMin: number }) => [row.key, row.attempts, row.ageMin]), [["schedule:bot-a:tick::1", 20, 10], ["shared:MESSAGE_CREATE:9", 1, 180]]);
    assert.equal(event![3], "cf-worker");
    const line = warned.map((text) => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return null; } }).find((parsed) => parsed?.type === "cf_worker_inbox_abandoned");
    assert.ok(line, "a warning line");
    assert.equal(line!.count, 2);
    assert.equal(line!.told, 0);

    // Nothing to give up on: no event, no count.
    opsEvents.length = 0;
    const quietDb = makeMockDb((sql, params) => (sql.includes("insert into ops_events") ? (opsEvents.push(params ?? []), { rows: [{ id: 1, at: new Date(NOW) }] }) : { rows: [] }));
    const quiet = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: NOW }, { INTERNAL_SECRET: "s", JOBS_QUEUE: queue }, undefined, { db: quietDb, now: () => NOW });
    assert.equal(quiet.inboxAbandoned, undefined);
    assert.equal(opsEvents.some((params) => params[0] === "inbox_abandoned"), false);
  });

  it("a command still waiting on its row's give-up is told it failed (Dispatcher.giveUp), once", async (t) => {
    const command: CommandEvent = {
      kind: "command", bot: "bot-a", name: "ping", options: {}, guild: null, channel: "1", user: { id: "2", name: "user" },
      at: NOW - 60_000, interaction: { id: "3", token: "test" },
    };
    const calls: Array<string | BotEvent> = [];
    const db = makeMockDb((sql, params) => {
      if (sql.includes("dropped = case when attempts >= $2")) {
        assert.match(sql, /case when created_at > now\(\) - interval '15 minutes'/);
        assert.match(sql, /where e->>'kind' in \('command', 'interaction'\)/);
        return { rows: [{ key: "int:3", attempts: 20, created_at: new Date(command.at), bots: [command.bot], kinds: [command.kind], waiting: [command] }] };
      }
      if (sql.includes("insert into ops_events") && params?.[0] === "inbox_abandoned") calls.push("inbox_abandoned");
      return { rows: [] };
    });
    const warn = t.mock.method(console, "warn", () => {});
    const summary = await runWorkerScheduled(
      { cron: "* * * * *", scheduledTime: NOW }, { INTERNAL_SECRET: "s", JOBS_QUEUE: makeQueue().queue }, undefined,
      { db, now: () => NOW, onGiveUp: async (event) => { calls.push(event); } },
    );
    assert.deepEqual(summary.errors, []);
    assert.deepEqual(calls, ["inbox_abandoned", command]);
    const warning = warn.mock.calls.map(call => JSON.parse(String(call.arguments[0]))).find(line => line.type === "cf_worker_inbox_abandoned");
    assert.equal(warning?.told, 1);
  });

  it("runWorkerScheduled loops claimInboxSweep in a bounded wave (stopping on < 100 or INBOX_SWEEP_MAX_BATCHES)", async () => {
    const { queue } = makeQueue();
    let sweepCalls = 0;
    const makeBatch = (count: number, offset: number) =>
      Array.from({ length: count }, (_, i) => ({
        key: `feed:bot-${offset + i}:${offset + i}`,
        events: [scheduleEvent(offset + i)],
      }));
    const db = makeMockDb((sql) => {
      if (sql.includes("row_number() over (partition by coalesce(e.events->0->>'bot', e.key)")) {
        sweepCalls++;
        if (sweepCalls <= 2) return { rows: makeBatch(INBOX_SWEEP_BATCH, sweepCalls * 1000) };
        return { rows: makeBatch(30, sweepCalls * 1000) };
      }
      return { rows: [] };
    });
    const summary = await runWorkerScheduled(
      { cron: "* * * * *", scheduledTime: NOW },
      { INTERNAL_SECRET: "s", JOBS_QUEUE: queue },
      undefined,
      { db, now: () => NOW },
    );
    assert.deepEqual(summary.errors, []);
    assert.equal(sweepCalls, 3, "stops as soon as a batch returns < INBOX_SWEEP_BATCH rows");
    assert.equal(summary.inboxSwept, INBOX_SWEEP_BATCH * 2 + 30);

    // Bounded cap: even if every batch is full (100 rows), stops after INBOX_SWEEP_MAX_BATCHES (500 rows).
    let cappedCalls = 0;
    const cappedDb = makeMockDb((sql) => {
      if (sql.includes("row_number() over (partition by coalesce(e.events->0->>'bot', e.key)")) {
        cappedCalls++;
        return { rows: makeBatch(INBOX_SWEEP_BATCH, cappedCalls * 1000) };
      }
      return { rows: [] };
    });
    const capped = await runWorkerScheduled(
      { cron: "* * * * *", scheduledTime: NOW },
      { INTERNAL_SECRET: "s", JOBS_QUEUE: makeQueue().queue },
      undefined,
      { db: cappedDb, now: () => NOW },
    );
    assert.deepEqual(capped.errors, []);
    assert.equal(cappedCalls, INBOX_SWEEP_MAX_BATCHES);
    assert.equal(capped.inboxSwept, INBOX_SWEEP_BATCH * INBOX_SWEEP_MAX_BATCHES);
  });

  it("inbox_retry queue redelivery passes expectedAttempts to runClaimed so stale retries are guarded in SQL", async () => {
    let capturedSql = "";
    let capturedParams: unknown[] | undefined;
    const db = makeMockDb((sql, params) => {
      if (sql.includes("update event_inbox e")) {
        capturedSql = sql;
        capturedParams = params;
        return { rows: [] };
      }
      return { rows: [] };
    });
    const res = await handleWorkerQueue(
      {
        queue: "camel-bots-jobs",
        messages: [{ id: "m-ir", timestamp: new Date(NOW), body: { kind: "inbox_retry", key: "int:guarded", attempts: 2 }, attempts: 2, ack() {}, retry() {} }],
        ackAll() {},
        retryAll() {},
      },
      { INTERNAL_SECRET: "s" },
      undefined,
      { db },
    );
    assert.equal(res.acked, 1);
    assert.match(capturedSql, /e\.attempts in \(\$6::int, \$6::int \+ 1\)/);
    assert.match(capturedSql, /e\.created_at > now\(\) - \$8 \* interval '1 millisecond'/);
    assert.equal(capturedParams?.[5], 2);
  });
});
