// The front door's counts (src/api/front-door.ts): one upsert each, a node's limit a minute, and a failed write that
// never throws. The endpoint and the ops readout are in tests/ops-mcp.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../src/db.ts";
import { FRONT_DOOR_PER_MINUTE, FrontDoorCounts } from "../src/api/front-door.ts";

const recording = () => {
  const writes: unknown[][] = [];
  const query = async (_sql: string, params?: unknown[]) => { writes.push(params ?? []); return { rows: [], rowCount: 1 }; };
  return { writes, db: { query } as unknown as Pick<Db, "query"> };
};

test("each count is one write of its event and source; past the minute's limit they're dropped until the next minute", async () => {
  const { writes, db } = recording();
  const counts = new FrontDoorCounts(db, 3);
  const minute = 60_000 * 1_000;
  assert.equal(await counts.add("view", "direct", minute), true);
  assert.equal(await counts.add("sign_in", "ref", minute + 10), true);
  assert.equal(await counts.add("view", "retry", minute + 59_000), true);
  assert.equal(await counts.add("view", "direct", minute + 59_999), false);
  assert.deepEqual(writes, [["view", "direct"], ["sign_in", "ref"], ["view", "retry"]]);
  assert.equal(await counts.add("view", "referrer", minute + 60_000), true);
  assert.deepEqual(writes.at(-1), ["view", "referrer"]);
  assert.ok(FRONT_DOOR_PER_MINUTE >= 100, "well past a busy day's views");
});

test("a write that fails is logged and lost, never thrown", async () => {
  const counts = new FrontDoorCounts({ query: async () => { throw new Error("connection lost"); } } as unknown as Pick<Db, "query">);
  const logged: string[] = [];
  const error = console.error;
  console.error = (line: string) => logged.push(line);
  try {
    assert.equal(await counts.add("view", "direct"), true);
  } finally {
    console.error = error;
  }
  assert.deepEqual(logged.map(line => JSON.parse(line)), [{ type: "front_door_count_failed", event: "view", source: "direct", error: "connection lost" }]);
});
