import { test } from "node:test";
import assert from "node:assert/strict";
import { SCHEDULE_LIMITS, Schedules, skippedTicks } from "../src/app/schedules.ts";
import { testDatabase } from "./storage-helpers.ts";

const MINUTE = 60_000;

/** Three own apps (deleted, needs_token, ready) with a bot each, and a bot on the shared app. */
async function setup() {
  const { pool } = await testDatabase();
  const db = pool();
  const schedules = new Schedules(db);
  await db.query("insert into users (id, name) values ('300000000000000001', 'owner')");
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values
    ('600000000000000001', '300000000000000001', '600000000000000011', 'Gone', 'ab', 'sealed', 'deleted'),
    ('600000000000000002', '300000000000000001', '600000000000000012', 'Token', 'ab', 'sealed', 'needs_token'),
    ('600000000000000003', '300000000000000001', '600000000000000013', 'Fine', 'ab', 'sealed', 'ready')`);
  await db.query(`insert into discord_bots (bot, name, app) values
    ('bdel', 'gone', '600000000000000001'), ('btok', 'token', '600000000000000002'), ('bok', 'fine', '600000000000000003'), ('bshared', 'shared', null)`);
  const nextAt = async () => Object.fromEntries((await db.query<{ bot: string; name: string; next_at: Date; attempts: number }>("select bot, name, next_at, attempts from bot_schedules")).rows.map(row => [`${row.bot}:${row.name}`, row]));
  return { db, schedules, nextAt };
}

test("the rows of a bot whose own app is deleted or needs a token are not claimed, not advanced and not due", async () => {
  const { db, schedules, nextAt } = await setup();
  for (const bot of ["bdel", "btok", "bok", "bshared"]) await schedules.every(bot, "tick", MINUTE);
  await schedules.at("btok", "remind", 1_000);
  const due = new Date(Date.now() - 150_000);
  await db.query("update bot_schedules set next_at = $1", [due]);

  // Three claims: the ready app's and the shared app's bots run once each (150 s late: one run, then their cadence); the
  // down apps' rows are left exactly as they were, with no attempt used.
  const first = await schedules.claimDue();
  assert.deepEqual(first.map(event => event.bot).sort(), ["bok", "bshared"]);
  assert.deepEqual(await schedules.claimDue(), []);
  assert.deepEqual(await schedules.claimDue(), []);
  const rows = await nextAt();
  for (const key of ["bdel:tick", "btok:tick", "btok:remind"]) {
    assert.equal(rows[key]!.next_at.getTime(), due.getTime(), `${key} waits where it was`);
    assert.equal(rows[key]!.attempts, 0);
  }
  assert.equal(rows["bok:tick"]!.next_at.getTime(), due.getTime() + 3 * MINUTE);

  // The scheduler's next due time ignores them too, so it does not spin on rows it will never claim.
  await db.query("update bot_schedules set next_at = now() + interval '10 minutes' where bot in ('bok', 'bshared')");
  const ms = await schedules.nextDueMs();
  assert.ok(ms !== null && ms > 500_000, `next due in ${ms} ms: the ready bots' in 10 minutes, not the down apps' overdue rows`);
});

test("a taken or exhausted alarm of a down app is still claimed: the taken one released, the exhausted one dropped", async () => {
  const { db, schedules } = await setup();
  await schedules.at("btok", "taken", 1_000);
  await schedules.at("btok", "spent", 1_000);
  await schedules.at("btok", "waits", 1_000);
  await db.query("update bot_schedules set next_at = now() - interval '1 second'");
  await db.query("update bot_schedules set taken_at = now() - interval '2 hours' where name = 'taken'");
  await db.query("update bot_schedules set attempts = $1 where name = 'spent'", [SCHEDULE_LIMITS.alarmAttempts]);
  assert.deepEqual(await schedules.claimDue(), []);
  // Taken an hour and never done, with starts left: released to wait for the app like the rest; out of starts: dropped.
  assert.deepEqual((await db.query("select name, claim, taken_at from bot_schedules order by name")).rows, [{ name: "taken", claim: null, taken_at: null }, { name: "waits", claim: null, taken_at: null }]);
  assert.equal((await db.query("select count(*)::int as n from ops_events where kind = 'alarm_dropped'")).rows[0].n, 1);
  assert.deepEqual(await schedules.claimDue(), [], "released, it waits for the app as the others do");
});

test("once the app is ready again, a schedule runs once for the time it waited at and goes on at its cadence; its alarm fires late", async () => {
  const { db, schedules, nextAt } = await setup();
  await schedules.every("btok", "tick", MINUTE);
  await schedules.at("btok", "remind", 1_000);
  const due = new Date(Date.now() - 10 * MINUTE);
  await db.query("update bot_schedules set next_at = $1", [due]);
  assert.deepEqual(await schedules.claimDue(), []);
  await db.query("update discord_apps set status = 'ready' where application_id = '600000000000000002'");
  const skipped = skippedTicks();
  const fired = await schedules.claimDue(50, skipped);
  assert.deepEqual(fired.map(event => [event.name, event.once === true]).sort(), [["remind", true], ["tick", false]]);
  // The schedule's event says the time it waited at; an alarm's says the time it was set for (fire_at), as always.
  assert.equal(fired.find(event => event.name === "tick")!.scheduledAt, due.getTime());
  const rows = await nextAt();
  assert.ok(rows["btok:tick"]!.next_at.getTime() > Date.now(), "the next time is in the future, not ten catch-up runs");
  assert.equal((rows["btok:tick"]!.next_at.getTime() - due.getTime()) % MINUTE, 0, "in the schedule's phase");
  assert.equal(skipped.ticks, 10, "the ten minutes it waited are counted as skipped, not run");
  assert.deepEqual(await schedules.claimDue(), []);
});
