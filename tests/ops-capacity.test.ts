// The capacity watcher (src/ops/watcher.ts `capacity`, src/ops/capacity.ts), the platform faults that page
// (`newFaults`, the CriticalFaults metric) and the periodic smoke's finding (docs/operations/slos.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PERIODIC_SMOKE_MS, periodicRelease } from "../src/ops/smoke.ts";
import { THRESHOLDS, capacity, capacityTable, classOf, detect, newFaults, reconcile, refreshExternal } from "../src/ops/watcher.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();

const reading = (limit: string, share: number) => ({ limit, label: limit, used: Math.round(share * 100), max: 100, unit: "%", share });

test("the capacity table: the watcher's readings while fresh, and camelRun's spend and busy agents and the app's reach, checked elsewhere", async () => {
  const now = new Date("2026-10-17T12:00:00Z");
  await refreshExternal(db, { capacity: async () => [reading("rds_memory_camel_bots", 0.5)] }, now);
  await db.query(`insert into ops_state (key, value) values ('camelrun_spend', $1), ('camelrun_busy', $2)
    on conflict (key) do update set value = excluded.value`, [
    JSON.stringify({ month: "2026-10", spentUsd: 600, capUsd: 10_000 }), JSON.stringify({ day: "2026-10-17", busy: 3, peak: 40, limit: 500 })]);
  const table = await capacityTable(db, now);
  assert.deepEqual(table.map(row => [row.limit, Math.round(row.share * 1000) / 1000, row.checked ?? null]), [
    ["rds_memory_camel_bots", 0.5, null],
    ["camelrun_monthly_spend", 0.06, "camelrun_spend"],
    ["camelrun_busy_agents", 0.08, "camelrun_busy"],
    ["discord_privileged_review", 0, "privileged_intents"],
  ]);
  const later = new Date(now.getTime() + (THRESHOLDS.capacity.staleMin + 1) * 60_000);
  assert.equal((await capacityTable(db, later)).some(row => row.limit === "rds_memory_camel_bots"), false, "a stale reading is dropped");
  // A failed read keeps the last one and says so in the logs.
  const errors = console.error;
  console.error = () => {};
  try { await refreshExternal(db, { capacity: async () => { throw new Error("throttled"); } }, later); }
  finally { console.error = errors; }
  assert.equal((await capacityTable(db, now)).some(row => row.limit === "rds_memory_camel_bots"), true);
});

test("capacity findings: warn at 70% (a product signal), critical at 85% (a platform fault), confirmed over 15 minutes; checked limits left to their checks", async () => {
  const now = new Date("2026-10-17T12:00:00Z");
  await refreshExternal(db, { capacity: async () => [reading("rds_memory_camel_bots", 0.69), reading("ecs_cpu_camel_bots_gateway", 0.72), reading("rds_memory_camelrun", 0.9)] }, now);
  await db.query("update ops_state set value = $1 where key = 'camelrun_spend'", [JSON.stringify({ month: "2026-10", spentUsd: 9_500, capUsd: 10_000 })]);
  const found = await capacity(db, now);
  assert.deepEqual(found.map(finding => [finding.key, finding.severity, classOf(finding), finding.confirmMs]), [
    ["capacity:ecs_cpu_camel_bots_gateway", "warn", "product_signal", 15 * 60_000],
    ["capacity:rds_memory_camelrun", "critical", "platform_fault", 15 * 60_000],
  ]);
  assert.equal(found[1]!.summary, "rds_memory_camelrun: 90 of 100 % (90%)");
  await db.query("delete from ops_state where key in ('capacity', 'camelrun_spend', 'camelrun_busy')");
});

test("platform faults page once each, when they come due: a new one while another is still open counts", async () => {
  await db.query("delete from ops_findings");
  await db.query("delete from ops_state where key = 'watcher_faults_at'");
  const t0 = new Date();
  await reconcile(db, [
    { key: "inbox:dropped", check: "inbox_dropped", severity: "critical", summary: "dropped" },
    { key: "http_5xx", check: "http_5xx", severity: "warn", summary: "5xx" },
    { key: "bot_failures:b", check: "bot_failures", severity: "warn", summary: "a bot's own" },
    { key: "smoke:periodic", check: "smoke", severity: "critical", summary: "not yet confirmed", confirmMs: 40 * 60_000 },
  ]);
  assert.deepEqual(await newFaults(db, new Date(t0.getTime() + 1000)), { critical: 1, warn: 1 });
  assert.deepEqual(await newFaults(db, new Date(t0.getTime() + 2000)), { critical: 0, warn: 0 }, "counted once");
  await reconcile(db, [{ key: "gateway:missing", check: "gateway_missing", severity: "critical", summary: "no gateway" }]);
  await db.query("update ops_findings set opened_at = $1, notify_after = $1 where key = 'gateway:missing'", [new Date(t0.getTime() + 3000)]);
  assert.deepEqual(await newFaults(db, new Date(t0.getTime() + 4000)), { critical: 1, warn: 0 });
  // The unconfirmed one comes due 40 minutes in.
  assert.deepEqual(await newFaults(db, new Date(t0.getTime() + 41 * 60_000)), { critical: 1, warn: 0 });
  await db.query("delete from ops_findings");
});

test("the periodic smoke: windows of 30 minutes; a failure is one finding, told once the next run fails too, and a later success clears it", async () => {
  assert.equal(periodicRelease(new Date("2026-10-17T18:44:10Z")), "periodic-2026-10-17T18:30");
  assert.equal(PERIODIC_SMOKE_MS, 30 * 60_000);
  const event = (kind: string, release: string) => db.query("insert into ops_events (kind, subject, detail) values ($1, 'bsmoke', $2)", [kind, JSON.stringify({ release, agent: { ok: false, error: "camelRun said no" } })]);
  await event("smoke_failed", "periodic-2026-10-17T18:00");
  await event("smoke_failed", "periodic-2026-10-17T18:30");
  let found = (await detect(db)).filter(finding => finding.check === "smoke");
  assert.deepEqual(found.map(finding => [finding.key, finding.severity, finding.confirmMs]), [["smoke:periodic", "critical", 35 * 60_000]]);
  assert.match(found[0]!.summary, /^The smoke every 30 minutes failed on @bsmoke \(agent turn: camelRun said no\)/);
  await event("smoke_ok", "periodic-2026-10-17T19:00");
  found = (await detect(db)).filter(finding => finding.check === "smoke");
  assert.deepEqual(found, []);
  // A release's own smoke is still keyed by its release, and a periodic success doesn't clear it.
  await event("smoke_failed", "v1-camel-bots-r9");
  await event("smoke_ok", "periodic-2026-10-17T19:30");
  found = (await detect(db)).filter(finding => finding.check === "smoke");
  assert.deepEqual(found.map(finding => [finding.key, finding.confirmMs]), [["smoke:v1-camel-bots-r9", undefined]]);
  await db.query("delete from ops_events where kind like 'smoke_%'");
});
