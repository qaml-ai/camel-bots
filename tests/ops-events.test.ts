// Ops events' limits a minute on a node (src/ops/events.ts): sign-in failures, which anyone can cause, have their own,
// so a flood of them can't crowd the other kinds out of the minute. On Postgres; the clock held at one minute.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { opsEvent, SIGNIN_FAILED_PER_MINUTE } from "../src/ops/events.ts";
import { testDatabase } from "./storage-helpers.ts";

/** events.ts' PER_MINUTE: every kind's events a minute on a node. */
const PER_MINUTE = 120;

test("sign-in failures past their own limit are dropped before they take places from the other kinds", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const counts = async () => Object.fromEntries((await db.query("select kind, count(*)::int as n from ops_events group by kind")).rows.map(row => [row.kind, row.n]));
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 12, 12, 0, 5) });
  try {
    // A flood of failed sign-ins: only their own limit is kept, and only that many count toward the minute.
    for (let i = 0; i < SIGNIN_FAILED_PER_MINUTE + 50; i++) await opsEvent(db, "signin_failed", "signin_expired", { stage: "state" });
    assert.deepEqual(await counts(), { signin_failed: SIGNIN_FAILED_PER_MINUTE });
    // So every other kind still has the rest of the minute, and no more: the shared limit is as it was.
    for (let i = 0; i < PER_MINUTE; i++) await opsEvent(db, "http_5xx", null, { method: "GET", route: "/api/bots", status: 500 });
    await opsEvent(db, "builder_send", "300000000000000001");
    assert.deepEqual(await counts(), { signin_failed: SIGNIN_FAILED_PER_MINUTE, http_5xx: PER_MINUTE - SIGNIN_FAILED_PER_MINUTE });
    // The next minute, both start again.
    mock.timers.tick(60_000);
    await opsEvent(db, "signin_failed", "signin_cancelled", { stage: "callback", discordError: "access_denied" });
    await opsEvent(db, "builder_send", "300000000000000001");
    assert.deepEqual(await counts(), { signin_failed: SIGNIN_FAILED_PER_MINUTE + 1, http_5xx: PER_MINUTE - SIGNIN_FAILED_PER_MINUTE, builder_send: 1 });
  } finally {
    mock.timers.reset();
  }
});
