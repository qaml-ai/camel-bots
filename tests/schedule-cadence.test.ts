import { test } from "node:test";
import assert from "node:assert/strict";
import { nextTick, Schedules, skippedTicks } from "../src/app/schedules.ts";
import { testDatabase } from "./storage-helpers.ts";

const MINUTE = 60_000;
const INTERVAL = { cron: null, intervalMs: MINUTE } as const;
const HOURLY = { cron: "0 * * * *", intervalMs: null } as const;

test("nextTick keeps an interval's phase, passes over the times a late claim missed, and never claims a time twice", () => {
  const at = new Date("2026-11-28T12:00:00Z");
  const after = (ms: number) => new Date(at.getTime() + ms);
  // Claimed 3 s late: the next time is one interval after the scheduled time, not after the claim.
  assert.deepEqual(nextTick(INTERVAL, at, after(3_000)), { nextAt: after(MINUTE), skipped: 0 });
  // Claimed 150 s late: +60 and +120 are passed over, never run; the next time is the first past now.
  assert.deepEqual(nextTick(INTERVAL, at, after(150_000)), { nextAt: after(3 * MINUTE), skipped: 2 });
  // Exactly one interval late: +60 is due now too, and is skipped rather than run as a second tick in a burst.
  assert.deepEqual(nextTick(INTERVAL, at, after(MINUTE)), { nextAt: after(2 * MINUTE), skipped: 1 });
  // A claimer whose clock trails the database's (the time is "in the future"): one interval on, never the same time.
  assert.deepEqual(nextTick(INTERVAL, at, after(-2_000)), { nextAt: after(MINUTE), skipped: 0 });
  // A day late: one run now, the schedule goes on from the next future time, 1,440 ticks counted as skipped.
  assert.deepEqual(nextTick(INTERVAL, at, after(24 * 60 * MINUTE + 10_000)), { nextAt: after(24 * 60 * MINUTE + MINUTE), skipped: 1_440 });
  // Cron: the next matching minute after the claim; matching minutes between the time and the claim are counted.
  assert.deepEqual(nextTick(HOURLY, at, after(20_000)), { nextAt: new Date("2026-11-28T13:00:00Z"), skipped: 0 });
  assert.deepEqual(nextTick(HOURLY, at, new Date("2026-11-28T14:30:00Z")), { nextAt: new Date("2026-11-28T15:00:00Z"), skipped: 2 });
  assert.deepEqual(nextTick(HOURLY, at, after(-2_000)), { nextAt: new Date("2026-11-28T13:00:00Z"), skipped: 0 });
});

test("claimDue advances late schedules at their cadence and counts the ticks it passed over, once per claim loop", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const schedules = new Schedules(db);
  await db.query("insert into users (id, name) values ('owner', 'owner')");
  await db.query("insert into app_bots (bot, owner) values ('b', 'owner'), ('p', 'owner')");
  await db.query("update app_bots set paused = true where bot = 'p'");
  await schedules.every("b", "late", MINUTE);
  await schedules.every("b", "ontime", MINUTE);
  await schedules.every("p", "paused", MINUTE);
  const late = new Date(Date.now() - 150_000), onTime = new Date(Date.now() - 3_000);
  await db.query("update bot_schedules set next_at = $1 where name in ('late', 'paused')", [late]);
  await db.query("update bot_schedules set next_at = $1 where name = 'ontime'", [onTime]);

  const skipped = skippedTicks();
  const events = await schedules.claimDue(50, skipped);
  assert.deepEqual(events.map(event => event.name).sort(), ["late", "ontime"]);
  // The event says the time it was due, and when it was claimed.
  const lateEvent = events.find(event => event.name === "late")!;
  assert.equal(lateEvent.scheduledAt, late.getTime());
  assert.ok(lateEvent.firedAt >= late.getTime() + 150_000);

  const nextAt = Object.fromEntries((await db.query<{ name: string; next_at: Date }>("select name, next_at from bot_schedules")).rows.map(row => [row.name, row.next_at.getTime()]));
  // 150 s late: +60 and +120 are gone; the next time is +180, in the schedule's phase (before: the claim's time + 60 s).
  assert.equal(nextAt.late, late.getTime() + 3 * MINUTE);
  // 3 s late: the next time is the scheduled one plus an interval, so the lag does not compound.
  assert.equal(nextAt.ontime, onTime.getTime() + MINUTE);
  // A paused bot's schedule advances at its cadence too, without an event.
  assert.equal(nextAt.paused, late.getTime() + 3 * MINUTE);

  // Only the dispatched late schedule's missed times count as skipped; a loop's accumulator records nothing by itself.
  assert.equal(skipped.ticks, 2);
  assert.equal(skipped.schedules, 1);
  assert.equal(skipped.sample.length, 1);
  assert.equal(skipped.sample[0]!.name, "late");
  assert.equal(skipped.sample[0]!.skipped, 2);
  assert.ok(skipped.sample[0]!.lateMs >= 150_000 && skipped.sample[0]!.lateMs < 160_000, `lateMs ${skipped.sample[0]!.lateMs}`);
  const recorded = async () => (await db.query<{ detail: { ticks: number; schedules: number; sample: unknown[] }; node: string | null }>("select detail, node from ops_events where kind = 'schedule_ticks_skipped' order by id")).rows;
  assert.equal((await recorded()).length, 0);
  await schedules.recordSkipped(skipped, "cf-worker-cron");
  const [event] = await recorded();
  assert.deepEqual({ ticks: event!.detail.ticks, schedules: event!.detail.schedules, sample: event!.detail.sample.length, node: event!.node }, { ticks: 2, schedules: 1, sample: 1, node: "cf-worker-cron" });
  // Nothing skipped: nothing recorded.
  await schedules.recordSkipped(skippedTicks(), "cf-worker-cron");
  assert.equal((await recorded()).length, 1);

  // A claim without an accumulator (Node's Scheduler) records its own skips.
  await db.query("update bot_schedules set next_at = now() - interval '130 seconds' where name = 'late'");
  const again = await schedules.claimDue();
  assert.deepEqual(again.map(event => event.name), ["late"]);
  assert.equal((await recorded()).length, 2);
  assert.equal((await recorded())[1]!.detail.ticks, 2);
  assert.equal((await recorded())[1]!.node, null);
  // An on-time claim records nothing.
  await db.query("update bot_schedules set next_at = now() - interval '1 second' where name = 'late'");
  await schedules.claimDue();
  assert.equal((await recorded()).length, 2);
});
