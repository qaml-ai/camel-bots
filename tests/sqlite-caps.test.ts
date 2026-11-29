import assert from "node:assert/strict";
import { test } from "node:test";
import { ShardQuotaTracker, SQLITE_CAP_ENFORCEMENT } from "../workerd/src/shard-quota.ts";
import { reportCapsObserved, setCapObservedSink } from "../src/storage/cap-observed.ts";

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
