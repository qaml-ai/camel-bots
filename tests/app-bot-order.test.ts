// Each bot's events take their turns in the order they came (src/app/bot-order.ts): a place is ready once every place
// before it in its bot's line has been let go, other bots' lines aside, and a place never let go holds its line only so
// long.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BotOrder } from "../src/app/bot-order.ts";

const settled = () => new Promise(resolve => setImmediate(resolve));

test("a bot's places are ready in turn, each once those before it are let go; other bots' lines don't wait", async () => {
  const order = new BotOrder();
  const [a1, a2, a3] = [order.take("a"), order.take("a"), order.take("a")];
  const b1 = order.take("b");
  const ready: string[] = [];
  for (const [name, place] of [["a1", a1], ["a2", a2], ["a3", a3], ["b1", b1]] as const) void place.ready.then(() => ready.push(name));
  await settled();
  assert.deepEqual(ready.sort(), ["a1", "b1"]);
  // One let go out of turn waits for those before it: a3 waits for a1 too.
  a2.go();
  await settled();
  assert.deepEqual(ready.sort(), ["a1", "b1"]);
  a1.go();
  await settled();
  assert.deepEqual(ready.sort(), ["a1", "a2", "a3", "b1"]);
  assert.equal(order.lines, 2, "a3 and b1 still hold their lines");
  a3.go();
  b1.go();
  a1.go();
  await settled();
  assert.equal(order.lines, 0, "lines are forgotten once every place is let go");
  // A new place in a line no one holds is ready at once.
  const fresh = order.take("a");
  await settled();
  let now = false;
  void fresh.ready.then(() => { now = true; });
  await settled();
  assert.equal(now, true);
});

test("a place never let go holds its line only waitMs, said once in the logs", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  // The order's own timers don't keep a process alive: this one keeps the test's.
  const alive = setTimeout(() => {}, 5_000);
  t.after(() => clearTimeout(alive));
  const order = new BotOrder({ waitMs: 50 });
  order.take("stuck");
  const started = Date.now();
  await order.take("stuck").ready;
  assert.ok(Date.now() - started >= 45, "waited for the place before it");
  await order.take("stuck").ready;
  const lines = logged.mock.calls.map(call => JSON.parse(String(call.arguments[0])));
  assert.deepEqual(lines, [{ type: "event_order_late", bot: "stuck", waitMs: 50 }], "once a minute per bot");
});
