import { test } from "node:test";
import assert from "node:assert/strict";
import { SCHEDULE_LIMITS, Schedules } from "../src/app/schedules.ts";
import type { ScheduleEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const GUILD = "100000000000000001";

async function setup() {
  const { pool } = await testDatabase();
  const db = pool();
  const schedules = new Schedules(db);
  const row = async (name: string) => (await db.query("select attempts, claim, taken_at, next_at, data, guild from bot_schedules where bot = 'b' and name = $1", [name])).rows[0];
  const due = (name: string) => db.query("update bot_schedules set next_at = now() where bot = 'b' and name = $1", [name]);
  const dropped = async () => (await db.query<{ detail: Record<string, unknown> }>("select detail from ops_events where kind = 'alarm_dropped' and subject = 'b' order by id")).rows.map(r => r.detail);
  return { db, schedules, row, due, dropped };
}

/** Claim the one due alarm of bot b. */
async function claimOne(schedules: Schedules): Promise<ScheduleEvent> {
  const events = await schedules.claimDue(10);
  assert.equal(events.length, 1, `one alarm due, got ${events.map(e => e.name).join(",")}`);
  return events[0]!;
}

test("only starts count: lapsed claims are free, each take is one, and the alarm is dropped at alarmAttempts starts with what it was set with", async () => {
  const { schedules, row, due, dropped } = await setup();
  await schedules.at("b", "chain", 1_000, { round: 7 }, GUILD);
  await due("chain");
  // Twenty claims whose leases lapse (the queue or the claimer slow): no attempt used, the alarm is still there.
  for (let lapse = 0; lapse < 2 * SCHEDULE_LIMITS.alarmAttempts; lapse++) {
    await claimOne(schedules);
    await due("chain");
  }
  assert.equal((await row("chain")).attempts, 0);
  // Starts that never finish: each take counts one, until the alarm is dropped on the next claim.
  for (let start = 1; start <= SCHEDULE_LIMITS.alarmAttempts; start++) {
    const event = await claimOne(schedules);
    assert.equal(await schedules.take(event), true);
    assert.equal((await row("chain")).attempts, start);
    // Taken and never done: released (not dropped) an hour on, while starts remain.
    await due("chain");
    if (start < SCHEDULE_LIMITS.alarmAttempts) {
      assert.deepEqual(await schedules.claimDue(10), [], "the release itself claims nothing");
      assert.deepEqual([(await row("chain")).claim, (await row("chain")).taken_at], [null, null]);
    }
  }
  assert.deepEqual(await schedules.claimDue(10), []);
  assert.equal(await row("chain"), undefined);
  const [drop] = await dropped();
  assert.deepEqual({ name: drop!.name, reason: drop!.reason, taken: drop!.taken, attempts: drop!.attempts, guild: drop!.guild, data: drop!.data }, { name: "chain", reason: "taken", taken: true, attempts: SCHEDULE_LIMITS.alarmAttempts, guild: GUILD, data: { round: 7 } });
});

test("release: a thrown dispatch clears the claim and fires the alarm again soon, counting nothing; a stale claim releases nothing", async () => {
  const { schedules, row, due } = await setup();
  const woken: Array<[string, number]> = [];
  schedules.onSet = (at, source) => { woken.push([source, at.getTime()]); };
  await schedules.at("b", "soon", 1_000, { n: 1 });
  await due("soon");
  const event = await claimOne(schedules);
  assert.equal(await schedules.take(event), true);
  const before = Date.now();
  assert.equal(await schedules.release(event), true);
  const released = await row("soon");
  assert.deepEqual([released.claim, released.taken_at, released.attempts], [null, null, 1]);
  assert.ok(released.next_at.getTime() >= before + SCHEDULE_LIMITS.alarmReleaseMs - 1_000 && released.next_at.getTime() <= Date.now() + SCHEDULE_LIMITS.alarmReleaseMs + 1_000, "fires again after alarmReleaseMs");
  assert.deepEqual(woken.filter(([source]) => source === "alarm").length, 2, "the wake is told of the new time (the set, then the release)");
  // The old claim is gone: releasing again, or taking it, does nothing; the next claim gets a new one.
  assert.equal(await schedules.release(event), false);
  assert.equal(await schedules.take(event), false);
  await due("soon");
  const again = await claimOne(schedules);
  assert.notEqual(again.claim, event.claim);
  assert.deepEqual(again.data, { n: 1 });
  // A repeating schedule's event is never released.
  assert.equal(await schedules.release({ kind: "schedule", bot: "b", name: "tick", at: 0, scheduledAt: 0, firedAt: 0, guild: null, channel: null, user: null }), false);
});

test("an alarm whose handler failed on the platform's side is kept by retry and, out of retries, dropped with its data", async () => {
  const { schedules, due, dropped } = await setup();
  await schedules.at("b", "flaky", 1_000, { k: 2 });
  await due("flaky");
  let event = await claimOne(schedules);
  assert.equal(await schedules.take(event), true);
  for (let run = 1; run < SCHEDULE_LIMITS.alarmRetries; run++) {
    assert.equal(await schedules.retry(event), true, `run ${run} is kept`);
    await due("flaky");
    event = await claimOne(schedules);
    assert.equal(await schedules.take(event), true);
  }
  assert.equal(await schedules.retry(event), false, "the last run drops it");
  const [drop] = await dropped();
  assert.deepEqual({ name: drop!.name, reason: drop!.reason, failed: drop!.failed, attempts: drop!.attempts, guild: drop!.guild, data: drop!.data }, { name: "flaky", reason: "failed", failed: true, attempts: SCHEDULE_LIMITS.alarmRetries, guild: null, data: { k: 2 } });
});
