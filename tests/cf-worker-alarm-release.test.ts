import assert from "node:assert/strict";
import { test } from "node:test";
import type { Schedules } from "../src/app/schedules.ts";
import type { ScheduleEvent } from "../src/types.ts";
import { settleThrownAlarm } from "../cloudflare-worker/src/index.ts";

const alarm: ScheduleEvent = { kind: "schedule", bot: "b", name: "chain", once: true, claim: "c1", at: 1, firedAt: 1, scheduledAt: 0, guild: null, channel: null, user: null };

/**
 * On Workers a dispatch that throws is the platform's doing (a bot's own failure is an outcome). For an alarm the node
 * releases it (Schedules.release), so it fires again with its claim cleared instead of staying taken until it is dropped
 * an hour on; the throw is then handled. Anything else is left to the caller.
 */
test("a thrown dispatch releases the alarm and is handled; other events, stale claims and a failed release are not", async () => {
  const released: string[] = [];
  const schedules = { async release(event: ScheduleEvent) { released.push(event.name); return event.claim === "c1"; } } as unknown as Schedules;
  const warned: string[] = [];
  const warn = console.warn, error = console.error;
  console.warn = (line: unknown) => { warned.push(String(line)); };
  console.error = () => {};
  try {
    assert.equal(await settleThrownAlarm(schedules, alarm, new Error("Workerd request failed with HTTP 500")), true);
    assert.deepEqual(released, ["chain"]);
    const line = JSON.parse(warned[0]!) as Record<string, unknown>;
    assert.deepEqual({ type: line.type, bot: line.bot, name: line.name, released: line.released, error: line.error }, { type: "cf_worker_alarm_released", bot: "b", name: "chain", released: true, error: "Workerd request failed with HTTP 500" });
    // Replaced or claimed again meanwhile: nothing to release, the throw is the caller's.
    assert.equal(await settleThrownAlarm(schedules, { ...alarm, claim: "stale" }, new Error("x")), false);
    // A repeating schedule's tick, or an event with no claim: not an alarm's business.
    assert.equal(await settleThrownAlarm(schedules, { ...alarm, once: undefined, claim: undefined }, new Error("x")), false);
    assert.equal(await settleThrownAlarm(schedules, { kind: "message" } as never, new Error("x")), false);
    assert.deepEqual(released, ["chain", "chain"]);
    // No schedules on this node, or a release that throws itself (the database is the trouble): not handled, and the
    // alarm's lease lapses or its hour passes on its own.
    assert.equal(await settleThrownAlarm(undefined, alarm, new Error("x")), false);
    const broken = { async release() { throw new Error("connection lost"); } } as unknown as Schedules;
    assert.equal(await settleThrownAlarm(broken, alarm, new Error("x")), false);
  } finally {
    console.warn = warn;
    console.error = error;
  }
});
