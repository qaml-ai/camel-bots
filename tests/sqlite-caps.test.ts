import assert from "node:assert/strict";
import { test } from "node:test";
import { ShardQuotaTracker, SQLITE_CAP_ENFORCEMENT } from "../workerd/src/shard-quota.ts";
import { reportCapsObserved, setCapObservedSink, type CapObservation } from "../src/storage/cap-observed.ts";
import { CfWorkerdExec } from "../src/runtime/cf-workerd-client.ts";
import { createWorkerNode } from "../cloudflare-worker/src/worker-node.ts";
import { RequestScope } from "../cloudflare-worker/src/request-scope.ts";

const storage = {
  sql: { exec: () => ({ toArray: () => [] }) },
  transactionSync: (fn: () => unknown) => fn(),
} as never;

test("SQLite caps are observe-only: a bot over each cap keeps running", () => {
  assert.equal(SQLITE_CAP_ENFORCEMENT, false);
  const t = new ShardQuotaTracker(storage, { maxDailyRowsWritten: 10, maxDailyRowsRead: 100, maxEventRowsRead: 50 });
  t.recordEvent(10, 100); // today's usage is now at both daily caps
  assert.doesNotThrow(() => t.checkBeforeWrite(5));
  assert.doesNotThrow(() => t.checkAfterRead(60)); // over the per-event cap and the daily read cap
  assert.doesNotThrow(() => t.checkAfterRead(60));
  const seen = t.drainObservations();
  assert.deepEqual(seen.map(o => o.cap).sort(), ["daily_read", "daily_write", "event_read"]);
  assert.equal(seen.find(o => o.cap === "daily_write")!.limit, 10);
  assert.ok(seen.find(o => o.cap === "event_read")!.value >= 60);
  // The same crossing is not reported twice in a day, and the counting goes on.
  t.checkBeforeWrite(5);
  t.checkAfterRead(60);
  assert.deepEqual(t.drainObservations(), []);
  assert.doesNotThrow(() => t.recordEvent(5, 5));
});

test("under its caps a bot reports nothing", () => {
  const t = new ShardQuotaTracker(storage, { maxDailyRowsWritten: 10, maxDailyRowsRead: 100, maxEventRowsRead: 50 });
  t.checkBeforeWrite(1);
  t.checkAfterRead(10);
  assert.deepEqual(t.drainObservations(), []);
});

test("the node records an ops_event sink call once per bot, cap and day", () => {
  const got: Array<[string, string, number]> = [];
  setCapObservedSink((bot, o) => got.push([bot, o.cap, o.value]));
  const day = new Date().toISOString().slice(0, 10);
  const obs = [{ cap: "daily_read", limit: 100, value: 150, day }];
  reportCapsObserved("bot-a", obs);
  reportCapsObserved("bot-a", obs);
  reportCapsObserved("bot-b", obs);
  reportCapsObserved("bot-a", "junk");
  reportCapsObserved(undefined, obs);
  setCapObservedSink(null);
  assert.deepEqual(got, [["bot-a", "daily_read", 150], ["bot-b", "daily_read", 150]]);
});

test("an explicit rollout enforces a daily limit without changing the default", () => {
  const t = new ShardQuotaTracker(storage, { maxDailyRowsWritten: 10, maxDailyRowsRead: 0, maxEventRowsRead: 0 });
  t.recordEvent(10, 0, { enforceCaps: true });
  assert.deepEqual(t.drainObservations().map(o => [o.cap, o.enforced]), [["daily_write", true]]);
  assert.throws(() => t.checkBeforeWrite(1, { enforceCaps: true }), /daily database activity capacity/);
  assert.doesNotThrow(() => t.checkBeforeWrite(1));
});

/** Fake CF WebSocket Response returned by a Service Binding / fetch upgrade that answers execute with `capsObserved`. */
function makeCapsWorkerdFetcher(capsObserved: CapObservation[]) {
  return {
    async fetch() {
      const listeners = new Map<string, Array<(event: unknown) => void>>();
      const emit = (type: string, event: unknown) => {
        for (const fn of listeners.get(type) ?? []) fn(event);
      };
      const ws = {
        accept() {},
        addEventListener(type: string, fn: (event: unknown) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        send(raw: string) {
          const msg = JSON.parse(raw) as { type?: string; id?: string; method?: string };
          if (msg.type === "request" && msg.method === "execute") {
            queueMicrotask(() => {
              emit("message", {
                data: JSON.stringify({
                  type: "response",
                  id: msg.id,
                  result: { output: [], truncated: false, capsObserved },
                }),
              });
            });
          }
        },
        close() {},
      };
      return { status: 101, webSocket: ws } as unknown as Response;
    },
  };
}

test("CfWorkerdExec reports capsObserved to its per-request onCapObserved sink", async () => {
  setCapObservedSink(null); // reset isolate dedup set
  const day = "2026-11-29";
  const got: Array<[string, CapObservation]> = [];
  const exec = new CfWorkerdExec({
    fetcher: makeCapsWorkerdFetcher([{ cap: "daily_read", limit: 250_000, value: 300_000, day }]),
    onCapObserved: (bot, o) => got.push([bot, o]),
  });
  const guest = exec.exec({ shard: "bot-cf-1", nativeSql: true });
  const reply = new Promise<unknown>((resolve, reject) => guest.listen(resolve, (reason) => reject(new Error(reason))));
  guest.send({ type: "request", id: "exec-1", method: "execute", params: {} });
  await reply;
  guest.end();
  exec.close();
  assert.deepEqual(got, [["bot-cf-1", { cap: "daily_read", limit: 250_000, value: 300_000, day, level: "limit" }]]);
});

test("WorkerNode records sqlite_cap_observed into ops_events via RequestScope when workerd reports capsObserved", async () => {
  setCapObservedSink(null); // reset isolate dedup set
  const day = "2026-11-29";
  const inserts: Array<{ sql: string; params: unknown[] }> = [];
  const claims: unknown[][] = [];
  let releaseInsert!: () => void;
  const insertGate = new Promise<void>((resolve) => { releaseInsert = resolve; });
  let ended = false;
  const db = {
    async query(sql: string, params: unknown[] = []) {
      // recordCapObserved first claims (bot, cap, level, day) in cap_observed_days, and only the claim's winner writes
      // the event (tiered-sqlite-caps.test.ts has the claim against Postgres). This is the day's first: it wins.
      if (sql.includes("insert into cap_observed_days")) {
        assert.equal(ended, false, "the claim finishes before RequestScope closes the pool");
        claims.push(params);
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      if (sql.includes("insert into ops_events")) {
        await insertGate;
        assert.equal(ended, false, "ops_events insert finishes before RequestScope closes the pool");
        inserts.push({ sql, params });
        return { rows: [{ id: 1, at: new Date() }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    async end() { ended = true; },
  } as never;

  const scope = new RequestScope("sqlite-caps-test");
  scope.defer(() => (db as { end(): Promise<void> }).end());
  const node = createWorkerNode(
    { TIER_GATES: "on", WORKERD: makeCapsWorkerdFetcher([{ cap: "daily_write", limit: 25_000, value: 31_000, day }]) },
    { db, background: (work, label) => scope.fork(work, label) },
  );
  assert.ok(node.workerdExec);
  const guest = node.workerdExec.exec({ shard: "bot-cf-worker", nativeSql: true });
  const reply = new Promise<unknown>((resolve, reject) => guest.listen(resolve, (reason) => reject(new Error(reason))));
  guest.send({ type: "request", id: "exec-2", method: "execute", params: {} });
  await reply;
  guest.end();

  const draining = scope.close();
  await Promise.resolve();
  assert.equal(ended, false, "RequestScope keeps db alive until sqlite_cap_observed finishes");
  releaseInsert();
  await draining;
  assert.equal(ended, true);
  assert.deepEqual(claims, [["bot-cf-worker", "daily_write", "limit", day]]);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0]!.params[0], "sqlite_cap_observed");
  assert.equal(inserts[0]!.params[1], "bot-cf-worker");
  assert.deepEqual(JSON.parse(String(inserts[0]!.params[2])), { cap: "daily_write", limit: 25_000, value: 31_000, day, level: "limit" });
  await node.close();
});
