// The numbers owners get (src/shared/safety-limits.ts), and how limits stored before them read: the moderation rate's
// default and two ceilings, "wait" on by default, the breaker's limits as they were; a stored `queue: false` that was only
// the old default goes on (migrations/202610301907), one its owner chose stays off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MIGRATIONS } from "../src/db.ts";
import { moderationWaitAllowed, BACKLOGGED, BACKLOGGED_RATE_WAIT_MS } from "../src/app/dispatcher.ts";
import { SAFETY_CEILING, SAFETY_DEFAULTS, SAFETY_KINDS, SAFETY_RATE_CEILING, moderationRate, raisedText, safetyChoices, safetyLimitsChanged, safetyLimitsFrom, safetyLimitsProblem, safetyLimitsRaised, safetyRateChoices } from "../src/shared/safety-limits.ts";
import { testDatabase } from "./storage-helpers.ts";

test("the rate's default and ceilings; the breaker's limits and their 5x stay", () => {
  assert.equal(SAFETY_DEFAULTS.moderationPerMinute, 120);
  assert.equal(SAFETY_DEFAULTS.queue, true);
  assert.deepEqual(SAFETY_RATE_CEILING, { sharedApp: 300, ownApp: 1000 });
  assert.deepEqual(SAFETY_DEFAULTS.breaker, { members: 20, channels: 5, roles: 5, expressions: 10, events: 5, messages: 500, joins: 50, voice: 60, ranks: 60, erlc: 20 });
  assert.equal(SAFETY_CEILING, 5);
  assert.deepEqual(safetyChoices(SAFETY_DEFAULTS.breaker.members), [20, 40, 60, 80, 100]);
  for (const kind of SAFETY_KINDS) {
    const at = (value: number) => safetyLimitsProblem({ ...SAFETY_DEFAULTS, breaker: { ...SAFETY_DEFAULTS.breaker, [kind]: value } }, true);
    assert.equal(at(SAFETY_DEFAULTS.breaker[kind] * 5), null);
    assert.match(at(SAFETY_DEFAULTS.breaker[kind] * 5 + 1)!, new RegExp(`breaker.${kind}`));
  }
  assert.deepEqual([safetyRateChoices(false), safetyRateChoices(true)], [[120, 300], [120, 300, 600, 1000]]);
});

test("a rate as used: held to its app's ceiling, never below the default or the node's floor", () => {
  assert.equal(moderationRate(1000, true), 1000);
  assert.equal(moderationRate(1000, false), 300);
  assert.equal(moderationRate(30, false), 120);
  assert.equal(moderationRate(150, false), 150);
  // A node's own limiter above the ceiling isn't lowered by it.
  assert.equal(moderationRate(0, false, 500), 500);
  assert.equal(moderationRate(1000, false, 500), 500);
});

test("stored limits read: a rate below the default is the default, and only a stored false is off", () => {
  assert.equal(safetyLimitsFrom({ moderationPerMinute: 30 }).moderationPerMinute, 120);
  assert.equal(safetyLimitsFrom({ moderationPerMinute: 150 }).moderationPerMinute, 150);
  assert.equal(safetyLimitsFrom({ moderationPerMinute: 1000 }).moderationPerMinute, 1000);
  assert.equal(safetyLimitsFrom({}).queue, true);
  assert.equal(safetyLimitsFrom({ queue: "no" }).queue, true);
  assert.equal(safetyLimitsFrom({ queue: false }).queue, false);
  // Saved at 30 or 60 and otherwise the defaults: nothing raised, and nothing to say.
  const old = safetyLimitsFrom({ moderationPerMinute: 60, queue: true });
  assert.deepEqual([safetyLimitsRaised(old), safetyLimitsChanged(old), raisedText(old)], [false, false, ""]);
  // Waiting off is a change, not a raise.
  const off = safetyLimitsFrom({ queue: false });
  assert.deepEqual([safetyLimitsRaised(off), safetyLimitsChanged(off)], [false, true]);
});

test("a moderation wait gives way to people and agents behind it, and shortens when its bot is backlogged", () => {
  assert.equal(moderationWaitAllowed(0, 0), Infinity);
  assert.equal(moderationWaitAllowed(3, 3), Infinity);
  assert.equal(moderationWaitAllowed(BACKLOGGED, BACKLOGGED), BACKLOGGED_RATE_WAIT_MS);
  assert.equal(moderationWaitAllowed(1, 0), 0);
  assert.equal(moderationWaitAllowed(5, 4), 0);
});

test("the migration turns waiting on where false was only the old default, and leaves an owner's choice", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const insert = (bot: string, limits: object) => db.query("insert into bot_safety_limits (bot, limits, set_by, set_at) values ($1, $2, 'u1', '2026-10-29T12:00:00Z')", [bot, JSON.stringify(limits)]);
  for (const bot of ["never", "chose", "on"]) await db.query("insert into discord_bots (bot, name) values ($1, $1)", [bot]);
  const breaker = { ...SAFETY_DEFAULTS.breaker, channels: 25 };
  await insert("never", { moderationPerMinute: 30, queue: false, breaker });
  await insert("chose", { moderationPerMinute: 90, queue: false, breaker });
  await insert("on", { moderationPerMinute: 90, queue: true, breaker });
  await db.query("insert into bot_safety_limit_changes (bot, limits, set_by) values ('chose', $1, 'u1'), ('chose', $2, 'u1')", [JSON.stringify({ queue: true, breaker }), JSON.stringify({ queue: false, breaker })]);

  await db.query(readFileSync(`${MIGRATIONS}/202610301907_safety_limits_wait_default.sql`, "utf8"));

  const { rows } = await db.query("select bot, limits->'queue' as queue, set_by, set_at from bot_safety_limits order by bot");
  assert.deepEqual(rows.map(row => [row.bot, row.queue, row.set_by, row.set_at.toISOString()]), [
    ["chose", false, "u1", "2026-10-29T12:00:00.000Z"], ["never", true, "u1", "2026-10-29T12:00:00.000Z"], ["on", true, "u1", "2026-10-29T12:00:00.000Z"],
  ]);
  const changes = await db.query("select bot, limits->'queue' as queue, set_by from bot_safety_limit_changes where set_by = 'camel'");
  assert.deepEqual(changes.rows, [{ bot: "never", queue: true, set_by: "camel" }]);
});
