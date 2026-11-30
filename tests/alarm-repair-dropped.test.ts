import { test } from "node:test";
import assert from "node:assert/strict";
import { ALARM_CHAIN_REPAIR, ALARM_REPAIR_STAGGER, AlarmRepair } from "../src/app/alarm-repair.ts";
import { Schedules } from "../src/app/schedules.ts";
import { testDatabase } from "./storage-helpers.ts";

const GUILD = "100000000000000001";
const SINCE = new Date("2026-11-24T00:00:00Z");

async function setup() {
  const { pool } = await testDatabase();
  const db = pool();
  const schedules = new Schedules(db);
  const repair = new AlarmRepair({ db, schedules, node: "test-node" });
  await db.query("insert into users (id, name) values ('u1', 'Ana')");
  const bot = async (id: string, options: { released?: boolean; paused?: boolean; row?: boolean } = {}) => {
    if (options.row !== false) await db.query("insert into app_bots (bot, owner, paused) values ($1, 'u1', $2)", [id, options.paused === true]);
    await db.query("insert into discord_bots (bot, name) values ($1, $2)", [id, `${id}-bot`]);
    await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{}')", [id]);
    if (options.released !== false) await db.query("insert into bot_releases (bot, version) values ($1, 1)", [id]);
  };
  /** An alarm_dropped ops event as claimDue writes it: the old shape (name, attempts, scheduledAt) or the new one. */
  const dropped = async (id: string, name: string, at: string, detail: Record<string, unknown> = {}) => {
    await db.query("insert into ops_events (kind, subject, detail, at) values ('alarm_dropped', $1, $2, $3)", [id, { name, attempts: 10, scheduledAt: at, ...detail }, at]);
  };
  await bot("live");
  await bot("paused", { paused: true });
  await bot("draft", { released: false });
  await bot("gone", { row: false });
  return { db, schedules, repair, dropped };
}

test("the repair puts back each dropped alarm once, with the drop's data or the last captured event's, for live bots that have not set it again", async () => {
  const { db, repair, dropped } = await setup();
  // A chain dropped twice (11-24, then 11-26): the latest drop counts; its data comes from a captured event, the drops
  // being older than the detail's `data`.
  await dropped("live", "chain:1", "2026-11-24T01:10:00Z");
  await dropped("live", "chain:1", "2026-11-26T02:50:00Z", { taken: true });
  const { rows: [captured] } = await db.query("insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, name, at) values ('live', 1, 'schedule', false, 'host', 'Workerd request failed', 5, 'n', 'chain:1', '2026-11-26T02:40:00Z') returning id");
  await db.query("insert into bot_event_payloads (event_id, bot, kind, name, ok, payload, at) values ($1, 'live', 'schedule', 'chain:1', false, $2, '2026-11-26T02:40:00Z')", [captured.id, JSON.stringify({ kind: "schedule", name: "chain:1", once: true, guild: null, data: { round: 3 } })]);
  // A new-shape drop with no data, and one in a server's storage with data.
  await dropped("live", "plain", "2026-11-28T10:00:00Z", { reason: "taken", taken: true, guild: null, data: null });
  await dropped("live", "scoped", "2026-11-28T11:00:00Z", { reason: "attempts", guild: GUILD, data: { g: 1 } });
  // Set again since (a row of its name), or run since (the chain went on by itself): left alone.
  await dropped("live", "rearmed", "2026-11-27T09:00:00Z");
  await db.query("insert into bot_schedules (bot, name, source, next_at, fire_at) values ('live', 'rearmed', 'alarm', now() + interval '1 hour', now() + interval '1 hour')");
  await dropped("live", "ransince", "2026-11-27T09:00:00Z");
  await db.query("insert into bot_events (bot, version, kind, ok, wall_ms, node, name, at) values ('live', 1, 'schedule', true, 5, 'n', 'ransince', '2026-11-27T09:05:00Z')");
  // Bots that are not live: paused, never released, gone.
  await dropped("paused", "x", "2026-11-27T12:00:00Z");
  await dropped("draft", "y", "2026-11-27T12:00:00Z");
  await dropped("gone", "z", "2026-11-27T12:00:00Z");
  // Before the window.
  await dropped("live", "early", "2026-11-23T12:00:00Z");

  const by = { by: "operator", via: "test", reason: "the 11-24..28 chains" };
  const dry = await repair.repair({ dryRun: true, since: SINCE, ...by });
  assert.deepEqual({ dryRun: dry.dryRun, since: dry.since, candidates: dry.candidates, armed: dry.armed, skipped: dry.skipped, refused: dry.refused }, {
    dryRun: true, since: SINCE.toISOString(), candidates: 8, armed: 3, skipped: { notLive: 3, rearmed: 2, repaired: 0 }, refused: [],
  });
  assert.deepEqual(dry.perBot, [{ bot: "live", botName: "live-bot", alarms: 3, drops: 4 }]);
  assert.deepEqual(dry.sample.map(row => [row.name, row.guild, row.droppedAt, row.reason, row.drops, row.hasData]), [
    ["chain:1", null, "2026-11-26T02:50:00.000Z", "taken", 2, true],
    ["plain", null, "2026-11-28T10:00:00.000Z", "taken", 1, false],
    ["scoped", GUILD, "2026-11-28T11:00:00.000Z", "attempts", 1, true],
  ]);
  assert.equal((await db.query("select count(*)::int as n from bot_schedules")).rows[0].n, 1, "a dry run changes nothing");
  assert.equal((await db.query("select count(*)::int as n from ops_events where kind = 'alarm_repaired'")).rows[0].n, 0);

  // One bot only.
  const one = await repair.repair({ dryRun: true, since: SINCE, bot: "paused", ...by });
  assert.deepEqual([one.candidates, one.armed, one.skipped.notLive], [1, 0, 1]);

  const before = Date.now();
  const run = await repair.repair({ dryRun: false, since: SINCE, ...by });
  assert.deepEqual([run.armed, run.skipped, run.refused], [3, { notLive: 3, rearmed: 2, repaired: 0 }, []]);
  const rows = (await db.query<{ name: string; guild: string | null; data: unknown; fire_at: Date; source: string }>("select name, guild, data, fire_at, source from bot_schedules where bot = 'live' and name <> 'rearmed' order by name")).rows;
  assert.deepEqual(rows.map(row => [row.name, row.source, row.guild, row.data]), [["chain:1", "alarm", null, { round: 3 }], ["plain", "alarm", null, null], ["scoped", "alarm", GUILD, { g: 1 }]]);
  for (const row of rows) {
    const delay = row.fire_at.getTime() - before;
    assert.ok(delay >= ALARM_REPAIR_STAGGER.firstMs - 1_000 && delay <= ALARM_REPAIR_STAGGER.firstMs + ALARM_REPAIR_STAGGER.spreadSeconds * ALARM_REPAIR_STAGGER.stepMs + 5_000, `${row.name} fires in ${delay} ms`);
  }
  const recorded = (await db.query<{ subject: string; node: string; detail: Record<string, unknown> }>("select subject, node, detail from ops_events where kind = 'alarm_repaired' order by id")).rows;
  assert.deepEqual(recorded.map(row => [row.subject, row.node, row.detail.name, row.detail.droppedAt, row.detail.repair, row.detail.hadData, row.detail.by, row.detail.reason]), [
    ["live", "test-node", "chain:1", "2026-11-26T02:50:00.000Z", ALARM_CHAIN_REPAIR, true, "operator", "the 11-24..28 chains"],
    ["live", "test-node", "plain", "2026-11-28T10:00:00.000Z", ALARM_CHAIN_REPAIR, false, "operator", "the 11-24..28 chains"],
    ["live", "test-node", "scoped", "2026-11-28T11:00:00.000Z", ALARM_CHAIN_REPAIR, true, "operator", "the 11-24..28 chains"],
  ]);

  // A second run puts back nothing: each drop was answered (even once the alarms have fired and gone).
  await db.query("delete from bot_schedules where bot = 'live' and name in ('chain:1', 'plain')");
  const again = await repair.repair({ dryRun: false, since: SINCE, ...by });
  assert.deepEqual([again.armed, again.skipped], [0, { notLive: 3, rearmed: 2, repaired: 3 }]);
  assert.equal((await db.query("select count(*)::int as n from ops_events where kind = 'alarm_repaired'")).rows[0].n, 3);
  // A drop after the repair is a new one, put back on its own.
  await dropped("live", "chain:1", "2026-11-29T03:00:00Z", { reason: "taken", taken: true, guild: null, data: { round: 9 } });
  const later = await repair.repair({ dryRun: false, since: SINCE, ...by });
  assert.deepEqual([later.armed, later.skipped.repaired], [1, 2]);
  assert.deepEqual((await db.query("select data from bot_schedules where bot = 'live' and name = 'chain:1'")).rows, [{ data: { round: 9 } }]);
});

test("a window of 1,500 drops is repaired in pages, each drop once, however many pages or re-runs", async () => {
  const { db, repair, dropped } = await setup();
  await db.query("insert into ops_events (kind, subject, detail, at) select 'alarm_dropped', 'live', jsonb_build_object('name', 'c:' || g, 'attempts', 10), '2026-11-26T00:00:00Z'::timestamptz + g * interval '1 second' from generate_series(1, 1500) g");
  await db.query("insert into ops_events (kind, subject, detail, at) select 'alarm_dropped', 'paused', jsonb_build_object('name', 'p:' || g), '2026-11-26T03:00:00Z'::timestamptz + g * interval '1 second' from generate_series(1, 30) g");
  const by = { by: "operator", via: "test" };
  const sweep = async (dryRun: boolean, extra: { limit?: number; budgetMs?: number } = {}) => {
    const total = { candidates: 0, armed: 0, notLive: 0, repaired: 0, rearmed: 0, pages: 0 };
    let after: string | undefined;
    for (;;) {
      const view = await repair.repair({ dryRun, since: SINCE, ...(after ? { after } : {}), ...extra, ...by });
      total.candidates += view.candidates; total.armed += view.armed; total.notLive += view.skipped.notLive; total.repaired += view.skipped.repaired; total.rearmed += view.skipped.rearmed; total.pages++;
      if (!view.more) return total;
      assert.ok(view.next && view.next !== after, "a page moves the cursor on");
      after = view.next;
    }
  };
  const dry = await sweep(true);
  assert.deepEqual(dry, { candidates: 1530, armed: 1500, notLive: 30, repaired: 0, rearmed: 0, pages: 8 });
  assert.equal((await db.query("select count(*)::int as n from ops_events where kind = 'alarm_repaired'")).rows[0].n, 0);
  // The default page is 200; a tiny time budget makes a run hand over a cursor early, and the sweep still ends with each drop put back once.
  const run = await sweep(false, { budgetMs: 0 });
  assert.equal(run.armed, 1500);
  assert.equal(run.candidates, 1530);
  assert.equal((await db.query("select count(*)::int as n from bot_schedules where bot = 'live'")).rows[0].n, 1500);
  assert.equal((await db.query("select count(distinct detail->>'name')::int as n from ops_events where kind = 'alarm_repaired'")).rows[0].n, 1500);
  const again = await sweep(false);
  assert.deepEqual([again.armed, again.repaired], [0, 1500]);
});

test("guild isolation: ran_since, payload lookup, alarm_repaired dedup, and insert-only re-arm never leak or overwrite newer alarms", async () => {
  const { db, schedules, repair, dropped } = await setup();
  const G1 = "200000000000000001";
  const G2 = "200000000000000002";
  const by = { by: "operator", via: "test" };

  // 1) Cross-guild ran_since: both G1 and G2 dropped "tick" at the same timestamp, only G1 ran since.
  //    G1 must be skipped as rearmed, G2 must still be repaired.
  const sameAt = "2026-11-28T12:00:00Z";
  await dropped("live", "tick", sameAt, { reason: "taken", guild: G1, data: { g: "G1" } });
  await dropped("live", "tick", sameAt, { reason: "taken", guild: G2, data: { g: "G2" } });
  await db.query("insert into bot_events (bot, version, kind, ok, wall_ms, node, name, guild, at) values ('live', 1, 'schedule', true, 5, 'n', 'tick', $1, '2026-11-28T12:05:00Z')", [G1]);

  // 2) Cross-guild payload lookup + explicit null global alarm:
  //    Explicit global alarm (guild: null, data: null) must NOT pick up G2's payload or become guild G2.
  await dropped("live", "shared", "2026-11-28T13:00:00Z", { reason: "taken", guild: null, data: null });
  const { rows: [evG2] } = await db.query("insert into bot_events (bot, version, kind, ok, wall_ms, node, name, guild, at) values ('live', 1, 'schedule', false, 5, 'n', 'shared', $1, '2026-11-28T12:55:00Z') returning id", [G2]);
  await db.query("insert into bot_event_payloads (event_id, bot, kind, name, ok, payload, at) values ($1, 'live', 'schedule', 'shared', false, $2, '2026-11-28T12:55:00Z')", [evG2.id, JSON.stringify({ kind: "schedule", name: "shared", once: true, guild: G2, data: { secret: "from-G2" } })]);

  // 3) Guild-scoped payload lookup when drop has explicit guild G1 and data: null:
  //    Must pick G1's payload, NOT a newer G2 payload of the same alarm name.
  await dropped("live", "scoped-nodata", "2026-11-28T14:00:00Z", { reason: "taken", guild: G1, data: null });
  const { rows: [evScopedG1] } = await db.query("insert into bot_events (bot, version, kind, ok, wall_ms, node, name, guild, at) values ('live', 1, 'schedule', false, 5, 'n', 'scoped-nodata', $1, '2026-11-28T13:50:00Z') returning id", [G1]);
  const { rows: [evScopedG2] } = await db.query("insert into bot_events (bot, version, kind, ok, wall_ms, node, name, guild, at) values ('live', 1, 'schedule', false, 5, 'n', 'scoped-nodata', $1, '2026-11-28T13:55:00Z') returning id", [G2]);
  await db.query("insert into bot_event_payloads (event_id, bot, kind, name, ok, payload, at) values ($1, 'live', 'schedule', 'scoped-nodata', false, $2, '2026-11-28T13:50:00Z')", [evScopedG1.id, JSON.stringify({ kind: "schedule", name: "scoped-nodata", once: true, guild: G1, data: { owner: "G1" } })]);
  await db.query("insert into bot_event_payloads (event_id, bot, kind, name, ok, payload, at) values ($1, 'live', 'schedule', 'scoped-nodata', false, $2, '2026-11-28T13:55:00Z')", [evScopedG2.id, JSON.stringify({ kind: "schedule", name: "scoped-nodata", once: true, guild: G2, data: { owner: "G2" } })]);

  // 4) Same bot, name, droppedAt across two guilds where G1 was already repaired:
  //    G1 must be skipped as repaired, G2 must still be repaired!
  const dupAt = "2026-11-28T15:00:00Z";
  await dropped("live", "dup", dupAt, { reason: "taken", guild: G1, data: { which: 1 } });
  await dropped("live", "dup", dupAt, { reason: "taken", guild: G2, data: { which: 2 } });
  await db.query("insert into ops_events (kind, subject, detail, at) values ('alarm_repaired', 'live', $1, $2)", [
    { name: "dup", guild: G1, droppedAt: "2026-11-28T15:00:00.000Z", repair: ALARM_CHAIN_REPAIR }, dupAt,
  ]);

  // 5) Legacy pre-guild drop (no `guild` key in detail) can still fall back to payload_guild.
  await dropped("live", "legacy", "2026-11-25T10:00:00Z");
  const { rows: [evLegacy] } = await db.query("insert into bot_events (bot, version, kind, ok, wall_ms, node, name, guild, at) values ('live', 1, 'schedule', false, 5, 'n', 'legacy', $1, '2026-11-25T09:55:00Z') returning id", [G1]);
  await db.query("insert into bot_event_payloads (event_id, bot, kind, name, ok, payload, at) values ($1, 'live', 'schedule', 'legacy', false, $2, '2026-11-25T09:55:00Z')", [evLegacy.id, JSON.stringify({ kind: "schedule", name: "legacy", once: true, guild: G1, data: { legacy: true } })]);

  const run = await repair.repair({ dryRun: false, since: SINCE, ...by });
  assert.deepEqual([run.armed, run.skipped], [5, { notLive: 0, rearmed: 1, repaired: 1 }]);

  const rows = (await db.query<{ name: string; guild: string | null; data: unknown }>(
    "select name, guild, data from bot_schedules where bot = 'live' order by name, guild nulls first",
  )).rows;
  assert.deepEqual(rows, [
    { name: "dup", guild: G2, data: { which: 2 } },
    { name: "legacy", guild: G1, data: { legacy: true } },
    { name: "scoped-nodata", guild: G1, data: { owner: "G1" } },
    { name: "shared", guild: null, data: null },
    { name: "tick", guild: G2, data: { g: "G2" } },
  ]);

  // Second run skips everything as repaired (including the legacy drop whose guild came from payload_guild) even after alarms fire.
  await db.query("delete from bot_schedules where bot = 'live'");
  const again = await repair.repair({ dryRun: false, since: SINCE, ...by });
  assert.deepEqual([again.armed, again.skipped], [0, { notLive: 0, rearmed: 1, repaired: 6 }]);

  // 6) Insert-only re-arm race: if the bot sets a newer alarm right before atIfAbsent executes,
  //    the newer alarm must NOT be overwritten and no alarm_repaired event may be written.
  await dropped("live", "raced", "2026-11-28T16:00:00Z", { reason: "taken", guild: G1, data: { old: true } });
  const racedAt = new Date(Date.now() + 600_000);
  const origAtIfAbsent = schedules.atIfAbsent.bind(schedules);
  const racedRepair = new AlarmRepair({
    db,
    node: "test-node",
    schedules: {
      async atIfAbsent(bot, name, when, data, guild, server) {
        if (name === "raced") await schedules.at(bot, "raced", racedAt.toISOString(), { fresh: true }, G1);
        return origAtIfAbsent(bot, name, when, data, guild, server);
      },
    },
  });
  const racedView = await racedRepair.repair({ dryRun: false, since: SINCE, ...by });
  assert.equal(racedView.armed, 0);
  assert.equal(racedView.skipped.rearmed, 2);
  const { rows: [kept] } = await db.query<{ data: unknown; fire_at: Date }>(
    "select data, fire_at from bot_schedules where bot = 'live' and name = 'raced' and guild = $1",
    [G1],
  );
  assert.deepEqual(kept.data, { fresh: true });
  assert.equal(kept.fire_at.getTime(), racedAt.getTime());
  assert.equal((await db.query("select count(*)::int as n from ops_events where kind = 'alarm_repaired' and detail->>'name' = 'raced'")).rows[0].n, 0);
});
