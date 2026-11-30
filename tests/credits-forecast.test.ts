import { test } from "node:test";
import assert from "node:assert/strict";
import { creditsForecast, botsForecast, lowSoon, paceWindow } from "../src/shared/credits-forecast.ts";

const now = Date.parse("2026-11-04T18:00:00Z");
const reset = Date.parse("2026-11-05T00:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test("daily pace rounds back to the hour, stopping at midnight with a ten-minute floor", () => {
  const midnight = Date.parse("2026-11-04");
  assert.deepEqual(paceWindow(now + HOUR / 2, false, midnight), { from: now - 2 * HOUR, hours: 2.5, step: "hour" });
  assert.deepEqual(paceWindow(midnight + 60_000, false, midnight), { from: midnight, hours: 1 / 6, step: "hour" });
});

test("monthly pace uses seven days within the UTC month and at least 24 hours of denominator", () => {
  const start = Date.parse("2026-11-01");
  const later = start + 10 * DAY + 37 * 60_000;
  assert.deepEqual(paceWindow(later, true, start), { from: later - 7 * DAY, hours: 168, step: "day" });
  assert.deepEqual(paceWindow(start + 30 * HOUR, true, start), { from: start, hours: 30, step: "day" });
  assert.deepEqual(paceWindow(start + 3 * HOUR, true, start), { from: start, hours: 24, step: "day" });
});

test("low means running out before reset, and in monthly mode within three days", () => {
  const forecast = (hours: number) => creditsForecast(hours, 1, now + 10 * DAY, now);
  assert.equal(lowSoon(1, forecast(96), now, false), true);
  assert.equal(lowSoon(1, forecast(48), now, true), true);
  assert.equal(lowSoon(1, forecast(72), now, true), true);
  assert.equal(lowSoon(1, forecast(72), now - 1, true), false);
  for (const monthly of [false, true]) {
    assert.equal(lowSoon(1, creditsForecast(24, 1, now + DAY, now), now, monthly), false);
    assert.equal(lowSoon(0, forecast(0), now, monthly), false);
    assert.equal(lowSoon(null, forecast(1), now, monthly), false);
    assert.equal(lowSoon(1, null, now, monthly), false);
  }
});

test("a forecast needs a balance and a paid pace", () => {
  assert.equal(creditsForecast(null, 52, reset, now), null);
  assert.equal(creditsForecast(120, null, reset, now), null);
});

test("positive credits last with no paid spend or no time left", () => {
  for (const [pace, resetsAt] of [[0, reset], [-1, reset], [52, now], [52, now - 1]]) {
    assert.deepEqual(creditsForecast(120, pace, resetsAt, now), { fraction: 1, lastsUntilReset: true, runsOutAt: null });
  }
});

test("zero and debt are out now, even with no paid pace", () => {
  for (const balance of [0, -100]) for (const pace of [null, 0, 52]) {
    assert.deepEqual(creditsForecast(balance, pace, reset, now), { fraction: 0, lastsUntilReset: false, runsOutAt: new Date(now).toISOString() });
  }
});

test("the shared balance lasts through the reset at exactly the need, and the fraction stops at one", () => {
  for (const balance of [312, 1_590]) {
    assert.deepEqual(creditsForecast(balance, 52, reset, now), { fraction: 1, lastsUntilReset: true, runsOutAt: null });
  }
});

test("a balance short of the need has its share and estimated run-out time", () => {
  assert.deepEqual(creditsForecast(120, 52, reset, now), {
    fraction: 120 / 312, lastsUntilReset: false, runsOutAt: new Date(now + 120 / 52 * HOUR).toISOString(),
  });
});


test("bots use the free pool before credits, while other paid work also drains the wallet", () => {
  assert.deepEqual(botsForecast(10, 60, 10, 0, reset, now), {
    poolRunsOutAt: new Date(now + HOUR).toISOString(), repliesStopAt: null, lastsUntilReset: true,
  });
  assert.deepEqual(botsForecast(10, 60, 10, 10, reset, now), {
    poolRunsOutAt: new Date(now + HOUR).toISOString(), repliesStopAt: new Date(now + 3.5 * HOUR).toISOString(), lastsUntilReset: false,
  });
  assert.deepEqual(botsForecast(10, 0, 10, 0, reset, now), {
    poolRunsOutAt: new Date(now + HOUR).toISOString(), repliesStopAt: new Date(now + HOUR).toISOString(), lastsUntilReset: false,
  });
});

test("bots that use no AI keep their free pool; used-up pool and wallet are out now", () => {
  assert.deepEqual(botsForecast(45, 0, 0, 100, reset, now), { poolRunsOutAt: null, repliesStopAt: null, lastsUntilReset: true });
  assert.deepEqual(botsForecast(0, 0, 0, 0, reset, now), { poolRunsOutAt: new Date(now).toISOString(), repliesStopAt: new Date(now).toISOString(), lastsUntilReset: false });
});
