// The front door's counts (src/api/front-door.ts): one upsert each, a client's and the node's limits a minute, and a
// failed write that never throws. The endpoint and the ops readout are in tests/ops-mcp.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../src/db.ts";
import { FRONT_DOOR_PER_CLIENT, FRONT_DOOR_PER_MINUTE, FrontDoorCounts } from "../src/api/front-door.ts";

const recording = () => {
  const writes: unknown[][] = [];
  const query = async (_sql: string, params?: unknown[]) => { writes.push(params ?? []); return { rows: [], rowCount: 1 }; };
  return { writes, db: { query } as unknown as Pick<Db, "query"> };
};
const minute = 60_000 * 1_000;

test("each count is one write of its event and source, never the client; past the node's limit a minute they're dropped until the next", async () => {
  const { writes, db } = recording();
  const counts = new FrontDoorCounts(db, { perMinute: 3 });
  assert.equal(await counts.add("view", "direct", "203.0.113.1", minute), true);
  assert.equal(await counts.add("sign_in", "ref", "203.0.113.2", minute + 10), true);
  assert.equal(await counts.add("view", "retry", "203.0.113.3", minute + 59_000), true);
  assert.equal(await counts.add("view", "direct", "203.0.113.4", minute + 59_999), false);
  assert.deepEqual(writes, [["view", "direct"], ["sign_in", "ref"], ["view", "retry"]]);
  assert.equal(await counts.add("view", "referrer", "203.0.113.4", minute + 60_000), true);
  assert.deepEqual(writes.at(-1), ["view", "referrer"]);
  assert.ok(FRONT_DOOR_PER_MINUTE >= 100, "well past a busy day's views");
});

test("one client counts at most its limit a minute; others still count, and it counts again the next minute", async () => {
  const { writes, db } = recording();
  const counts = new FrontDoorCounts(db);
  for (let sent = 0; sent < FRONT_DOOR_PER_CLIENT; sent++) assert.equal(await counts.add("view", "direct", "198.51.100.9", minute + sent), true);
  assert.equal(await counts.add("sign_in", "direct", "198.51.100.9", minute + 30_000), false);
  assert.equal(await counts.add("view", "direct", "198.51.100.10", minute + 30_000), true);
  assert.equal(await counts.add("view", "direct", "198.51.100.9", minute + 60_000), true);
  assert.equal(writes.length, FRONT_DOOR_PER_CLIENT + 2);
  assert.ok(writes.every(params => !params.some(value => String(value).includes("198.51.100"))), "the address is never written");
  // A visit sends two (its view and its sign-in): room for a reload's and a retry's too.
  assert.ok(FRONT_DOOR_PER_CLIENT >= 4 && FRONT_DOOR_PER_CLIENT <= 20);
});

test("a write that fails is logged and lost, never thrown, and its log has no address", async () => {
  const counts = new FrontDoorCounts({ query: async () => { throw new Error("connection lost"); } } as unknown as Pick<Db, "query">);
  const logged: string[] = [];
  const error = console.error;
  console.error = (line: string) => logged.push(line);
  try {
    assert.equal(await counts.add("view", "direct", "203.0.113.50"), true);
  } finally {
    console.error = error;
  }
  assert.deepEqual(logged.map(line => JSON.parse(line)), [{ type: "front_door_count_failed", event: "view", source: "direct", error: "connection lost" }]);
});
