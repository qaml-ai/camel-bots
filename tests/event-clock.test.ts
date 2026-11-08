import assert from "node:assert/strict";
import { test } from "node:test";
import { EventClock } from "../src/runtime/event-clock.ts";

test("an absolute deadline includes queue time even when runEvent restarts the clock", async t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const clock = new EventClock({ wallMs: 30000, maxMs: 60000, deadline: 31000 });
  now = 30000; // The bot's preceding turn consumed 29 seconds.
  clock.start();
  assert.equal(clock.end(), 31000);
  assert.equal(clock.allowedMs(), 1000);
  assert.equal(clock.callEnd(), 31000);
  await clock.slow(async () => { now += 2000; });
  assert.equal(clock.end(), 31000);
  assert.equal(clock.callEnd(), 31000);
  clock.start();
  assert.ok(clock.end() < now);
  clock.finish();
  assert.equal(clock.callEnd(), Infinity);
});

test("ordinary event clocks still start their budget when the handler starts", () => {
  const clock = new EventClock({ wallMs: 100, maxMs: 200 });
  clock.start(1000);
  assert.equal(clock.end(1000), 1100);
  assert.equal(clock.callEnd(1000), 1200);
  clock.start(5000);
  assert.equal(clock.end(5000), 5100);
});
