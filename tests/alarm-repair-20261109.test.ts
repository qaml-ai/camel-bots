// The one-off repair of the alarms lost in the 2026-11-09 deploy (migrations/202611092137_repair_alarms_lost_20261109.sql):
// which failed events it puts an alarm back for, what it never touches, and that a second run does nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALARM_REPAIR, reportAlarmRepair } from "../src/app/schedules.ts";
import { MIGRATIONS, migrate } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";

const BEFORE = "202611091807_bot_changes.sql";
const LOST = "Error: there is no unique or exclusion constraint matching the ON CONFLICT specification";

test("the repair puts back each lost alarm once, with its data, and touches nothing else", async () => {
  const { pool } = await testDatabase({ upTo: BEFORE });
  const db = pool();
  await db.query("insert into users (id, name) values ('u1', 'Ana')");
  const bot = async (id: string, released = true) => {
    await db.query("insert into app_bots (bot, owner) values ($1, 'u1')", [id]);
    await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{}')", [id]);
    if (released) await db.query("insert into bot_releases (bot, version) values ($1, 1)", [id]);
  };
  /** A failed (or not) schedule event at `at`, with its captured payload (null: none was kept). */
  const event = async (id: string, name: string, at: string, payload: object | null, fields: { ok?: boolean; error?: string; kind?: string } = {}) => {
    const { rows: [row] } = await db.query(
      "insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, name, at) values ($1, 1, $2, $3, 'code', $4, 5, 'old-node', $5, $6) returning id",
      [id, fields.kind ?? "schedule", fields.ok ?? false, fields.ok ? null : fields.error ?? LOST, name, at]);
    if (payload) await db.query("insert into bot_event_payloads (event_id, bot, kind, name, ok, payload, at) values ($1, $2, 'schedule', $3, false, $4, $5)", [row.id, id, name, JSON.stringify(payload), at]);
  };
  const alarm = (name: string, data?: unknown) => ({ kind: "schedule", name, once: true, guild: null, ...(data !== undefined ? { data } : {}) });

  await bot("chain");
  await bot("draft", false);
  // Lost: a chain's alarm that failed three times (its watchdog set it again each time, then stopped): the latest data.
  await event("chain", "restock:1", "2026-11-09 18:09:50+00", alarm("restock:1", { guild: "1", round: 1 }));
  await event("chain", "restock:1", "2026-11-09 18:10:50+00", alarm("restock:1", { guild: "1", round: 2 }));
  await event("chain", "restock:1", "2026-11-09 18:11:50+00", alarm("restock:1", { guild: "1", round: 3 }));
  // Lost: one set without data.
  await event("chain", "plain", "2026-11-09 18:10:00+00", alarm("plain"));
  // Not lost: the bot has set it again since (its data is kept), and a manifest's schedule and an `every` that failed.
  await event("chain", "tick", "2026-11-09 18:10:05+00", alarm("tick", { n: 1 }));
  await db.query("insert into bot_schedules (bot, name, source, next_at, fire_at, data) values ('chain', 'tick', 'alarm', now() + interval '1 hour', now() + interval '1 hour', '{\"n\":7}')");
  await event("chain", "heartbeat", "2026-11-09 18:10:10+00", { kind: "schedule", name: "heartbeat", guild: null });
  await db.query("insert into bot_schedules (bot, name, source, interval_ms, next_at) values ('chain', 'heartbeat', 'manifest', 60000, now() + interval '1 minute')");
  await event("chain", "panel", "2026-11-09 18:10:15+00", { kind: "schedule", name: "panel", guild: null, data: { channel: "9" } });
  // Not ours: a repeating schedule with no row left, another error, a run that worked, outside the window, another
  // kind, no payload kept, a payload cut to what identifies it, a bot that is gone, and one never released.
  await event("chain", "gone-every", "2026-11-09 18:10:20+00", { kind: "schedule", name: "gone-every", guild: null });
  await event("chain", "boom", "2026-11-09 18:10:25+00", alarm("boom"), { error: "Error: boom" });
  await event("chain", "worked", "2026-11-09 18:10:30+00", alarm("worked"), { ok: true });
  await event("chain", "early", "2026-11-09 18:04:59+00", alarm("early"));
  await event("chain", "late", "2026-11-09 18:15:00+00", alarm("late"));
  await event("chain", "command", "2026-11-09 18:10:35+00", alarm("command"), { kind: "command" });
  await event("chain", "unkept", "2026-11-09 18:10:40+00", null);
  await event("chain", "cut", "2026-11-09 18:10:45+00", { kind: "schedule", bot: "chain", truncated: 40000 });
  await event("deleted", "restock:2", "2026-11-09 18:10:50+00", alarm("restock:2"));
  await event("draft", "restock:3", "2026-11-09 18:10:55+00", alarm("restock:3"));

  const before = Date.now();
  const ran = await migrate(db);
  // Later migrations run here too (any branch's); what matters is that the repair ran, and what it changed.
  assert.ok(ran.includes(ALARM_REPAIR), JSON.stringify(ran));
  const rows = async () => (await db.query("select bot, name, source, data, guild, attempts, claim, next_at, fire_at from bot_schedules order by bot, name")).rows;
  const after = await rows();
  assert.deepEqual(after.map(row => [row.bot, row.name, row.source, row.data]), [
    ["chain", "heartbeat", "manifest", null],
    ["chain", "plain", "alarm", null],
    ["chain", "restock:1", "alarm", { guild: "1", round: 3 }],
    ["chain", "tick", "alarm", { n: 7 }],
  ]);
  for (const row of after.filter(row => row.name === "plain" || row.name === "restock:1")) {
    assert.equal(row.guild, null);
    assert.equal(row.attempts, 0);
    assert.equal(row.claim, null);
    // Due in 10 minutes: after the rollout that runs this.
    assert.ok(Math.abs(row.next_at.getTime() - before - 600_000) < 60_000 && row.fire_at.getTime() === row.next_at.getTime(), `due ${row.next_at.getTime() - before} ms on`);
  }

  // What it put back is on record, and the node that ran it says so: a line each, and the count.
  const lines: string[] = [];
  assert.equal(await reportAlarmRepair(db, ran, line => lines.push(line)), 2);
  assert.deepEqual(lines.map(line => JSON.parse(line)), [
    { type: "alarm_repaired", repair: "2026-11-09", bot: "chain", name: "plain" },
    { type: "alarm_repaired", repair: "2026-11-09", bot: "chain", name: "restock:1" },
    { type: "alarm_repair", repair: "2026-11-09", count: 2 },
  ]);
  // A node that didn't run it (every other one, and every later start) says nothing.
  assert.deepEqual(await migrate(db), []);
  assert.equal(await reportAlarmRepair(db, [], () => assert.fail("nothing to say")), 0);

  // Run again by hand, after one of them fired and its handler set the next: nothing is added or changed.
  await db.query("update bot_schedules set data = '{\"guild\":\"1\",\"round\":4}', next_at = now() + interval '3 minutes' where bot = 'chain' and name = 'restock:1'");
  const settled = await rows();
  await db.query(readFileSync(join(MIGRATIONS, ALARM_REPAIR), "utf8"));
  assert.deepEqual(await rows(), settled);
  assert.equal((await db.query("select count(*)::int as n from ops_events where kind = 'alarm_repaired'")).rows[0].n, 2);
});

test("with nothing lost (any other database, or after the payloads are gone) the repair does nothing and says 0", async () => {
  const { pool } = await testDatabase({ upTo: BEFORE });
  const db = pool();
  const ran = await migrate(db);
  const lines: string[] = [];
  assert.equal(await reportAlarmRepair(db, ran, line => lines.push(line)), 0);
  assert.deepEqual(lines.map(line => JSON.parse(line)), [{ type: "alarm_repair", repair: "2026-11-09", count: 0 }]);
  assert.equal((await db.query("select count(*)::int as n from bot_schedules")).rows[0].n, 0);
});
