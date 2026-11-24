import { test } from "node:test";
import assert from "node:assert/strict";
import { scheduleJitterMs, scheduleLimit, Schedules, staggeredSpec } from "../src/app/schedules.ts";
import { Inbox } from "../src/app/inbox.ts";
import { PreviewSchedules } from "../src/app/preview-schedules.ts";
import { pauseFailingSchedules, resumeSchedules } from "../src/ops/schedule-pauses.ts";
import { testDatabase } from "./storage-helpers.ts";

const GUILD = "100000000000000001";
const OTHER = "100000000000000002";

test("schedules and alarms retain their setting event's server; replacement and manifest reset it", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const schedules = new Schedules(db);
  await schedules.every("b", "repeat", 60_000, { value: 1 }, GUILD);
  await schedules.at("b", "alarm", 1_000, undefined, GUILD);
  await schedules.every("b", "legacy", 60_000);
  await schedules.at("b", "replaced", 1_000, undefined, GUILD);
  await schedules.at("b", "replaced", 1_000, undefined, GUILD);
  await schedules.at("b", "manifest", 1_000);
  await schedules.sync("b", { schedules: [{ name: "manifest", every: 60_000 }] });
  await db.query("update bot_schedules set next_at = now() - interval '1 second'");
  const events = await schedules.claimDue();
  assert.deepEqual(Object.fromEntries(events.map(event => [event.name, event.guild])), {
    repeat: GUILD, alarm: GUILD, legacy: null, replaced: GUILD, manifest: null,
  });
  assert.deepEqual(events.find(event => event.name === "repeat")?.data, { value: 1 });
});

test("preview schedules retain the server through list, manual take and automatic alarms", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const schedules = new PreviewSchedules(db);
  const owner = { bot: "b", generation: 1, code: "draft", actor: "person", guild: GUILD } as const;
  await db.query("insert into users (id, name) values ('300000000000000001', 'owner')");
  await db.query("insert into app_bots (bot, owner) values ('b', '300000000000000001')");
  await schedules.host(owner).every("repeat", 60_000);
  await schedules.host(owner).at("alarm", 1_000);
  await schedules.host({ ...owner, guild: null }).at("shared", 1_000);
  assert.equal((await schedules.list("b", 1)).find(s => s.name === "repeat")?.guild, GUILD);
  assert.equal((await schedules.take("b", 1, "repeat", GUILD))?.guild, GUILD);
  await db.query("update preview_schedules set next_at = now() - interval '1 second'");
  assert.deepEqual(Object.fromEntries((await schedules.due()).map(s => [s.name, s.guild])), { alarm: GUILD, shared: null });
});

test("same schedule names are independent in each server and shared storage, including cancel and alarm claims", async () => {
  const { pool } = await testDatabase();
  const db = pool(), schedules = new Schedules(db);
  for (const guild of [GUILD, OTHER, null]) await schedules.at("b", "same", 1_000, { guild }, guild);
  await schedules.at("b", "same", 2_000, { replaced: true }, GUILD);
  assert.equal((await db.query("select count(*)::int as n from bot_schedules")).rows[0].n, 3);
  await db.query("update bot_schedules set next_at = now() - interval '1 second'");
  const events = await schedules.claimDue();
  assert.equal(events.length, 3);
  assert.equal(new Set(events.map(e => e.claim)).size, 3);
  const first = events.find(e => e.guild === GUILD)!;
  assert.deepEqual(first.data, { replaced: true });
  assert.equal(await schedules.take({ ...first, guild: OTHER }), false);
  assert.equal(await schedules.take(first), true);
  await schedules.done(first);
  assert.equal(await schedules.cancel("b", "same", OTHER), true);
  assert.equal(await schedules.cancel("b", "same", OTHER), false);
  assert.deepEqual((await db.query("select guild from bot_schedules")).rows, [{ guild: null }]);
  await schedules.every("b", "repeat", 60_000, undefined, GUILD);
  await schedules.every("b", "repeat", 60_000, undefined, OTHER);
  await schedules.sync("b", { schedules: [{ name: "repeat", every: 120_000 }] });
  await schedules.sync("b", {});
  assert.equal((await db.query("select count(*)::int as n from bot_schedules where name = 'repeat'")).rows[0].n, 2);
});

test("preview same-name timers are scoped for replacement, manual take, cancellation and automatic claims", async () => {
  const { pool } = await testDatabase();
  const db = pool(), schedules = new PreviewSchedules(db);
  await db.query("insert into users (id, name) values ('owner', 'owner')");
  await db.query("insert into app_bots (bot, owner) values ('b', 'owner')");
  const owner = { bot: "b", generation: 1, code: "draft", actor: "person", guild: GUILD } as const;
  for (const guild of [GUILD, OTHER, null]) await schedules.host({ ...owner, guild }).at("same", 1_000);
  await schedules.host(owner).at("same", 2_000, { replaced: true });
  assert.equal((await schedules.list("b", 1)).length, 3);
  assert.deepEqual((await schedules.take("b", 1, "same", GUILD))?.data, { replaced: true });
  await schedules.host({ ...owner, guild: null }).cancel("same");
  await db.query("update preview_schedules set next_at = now() - interval '1 second'");
  const due = await schedules.due();
  assert.equal(due.length, 1);
  assert.equal(due[0].guild, OTHER);
  assert.deepEqual(await schedules.list("b", 1), []);
});

test("server limits count all guilds together and grow for 36 installations; legacy caps stay unchanged", async () => {
  const { pool } = await testDatabase();
  const db = pool(), schedules = new Schedules(db), previews = new PreviewSchedules(db);
  await db.query("insert into users (id, name) values ('owner', 'owner')");
  await db.query("insert into app_bots (bot, owner) values ('b', 'owner')");
  await db.query("insert into discord_bots (bot, name) values ('b', 'b')");
  await db.query("insert into discord_bindings (bot, guild) select 'b', (100000000000000000 + g)::text from generate_series(1,36) g");
  assert.equal(await scheduleLimit(db, "b", 100, true, null), 1800);
  assert.equal(await scheduleLimit(db, "b", 100, false, null), 100);
  assert.equal(await scheduleLimit(db, "b", 2000, true, null), 2000);
  const owner = { bot: "b", generation: 1, code: "draft", actor: "person", server: true } as const;
  // Ten of the same names in each of 36 servers: the previous per-bot namespace and 100 cap both broke this.
  for (let g = 1; g <= 36; g++) {
    const guild = `1000000000000000${String(g).padStart(2, "0")}`;
    for (let i = 0; i < 10; i++) {
      await schedules.every("b", `timer${i}`, 60_000, undefined, guild, true);
      await previews.host({ ...owner, guild }).every(`timer${i}`, 60_000);
    }
  }
  assert.equal((await db.query("select count(*)::int as n from bot_schedules")).rows[0].n, 360);
  assert.equal((await previews.list("b", 1)).length, 360);
  // Fill the aggregate budget with 1,440 different timers in A. B cannot escape the bot total.
  await db.query(`insert into bot_schedules (bot, name, guild, source, interval_ms, next_at)
    select 'b', 'extra' || i, $1, 'dynamic', 60000, now() from generate_series(1,1440) i`, [GUILD]);
  await assert.rejects(schedules.every("b", "overflow", 60_000, undefined, OTHER, true), /at most 1800/);
  await schedules.every("b", "timer0", 120_000, undefined, OTHER, true);
  await assert.rejects(schedules.every("b", "legacy", 60_000), /at most 100/);
  await db.query(`insert into preview_schedules (bot,generation,name,guild,source,interval_ms,next_at,code,actor)
    select 'b',1,'extra' || i,$1,'dynamic',60000,now(),'draft','person' from generate_series(1,1440) i`, [GUILD]);
  await assert.rejects(previews.host({ ...owner, guild: OTHER }).every("overflow", 60_000), /at most 1800/);
  await previews.host({ ...owner, guild: OTHER }).every("timer0", 120_000);
});

test("failing schedules pause only that server, and cancel does not resume another server's pause", async () => {
  const { pool } = await testDatabase();
  const db = pool(), schedules = new Schedules(db);
  await db.query("insert into users (id,name) values ('owner','owner')");
  await db.query("insert into app_bots (bot,owner) values ('b','owner')");
  await db.query("insert into discord_bots (bot,name) values ('b','b')");
  await db.query("insert into bot_versions (bot,version,script,manifest) values ('b',1,'','{}')");
  await db.query("insert into bot_releases (bot,version,released_at) values ('b',1,now()-interval '1 day')");
  for (const guild of [GUILD, OTHER]) await schedules.every("b", "same", 60_000, undefined, guild);
  await db.query(`insert into bot_events(bot,version,kind,name,ok,error,wall_ms,node,guild,reason)
    select 'b',1,'schedule','same',false,'no such table: items',1,'node',$1,'code' from generate_series(1,50)`, [GUILD]);
  assert.equal(await pauseFailingSchedules(db), 1);
  await db.query("update bot_schedules set next_at=now()-interval '1 second'");
  const due = await schedules.claimDue();
  assert.deepEqual(due.map(e => e.guild), [OTHER]);
  assert.equal(await schedules.take({ ...due[0], guild: GUILD }), false);
  await schedules.cancel("b", "same", OTHER);
  assert.equal((await db.query("select count(*)::int as n from bot_schedule_pauses where resumed_at is null")).rows[0].n, 1);
  await resumeSchedules(db, "b", "same", "owner", GUILD);
  assert.equal((await db.query("select count(*)::int as n from bot_schedule_pauses where resumed_at is null")).rows[0].n, 0);
});

test("core:sweep and 17 * * * * crons stagger across minutes 0..59, manifest crons carry 0..45s jitter, and Inbox.enqueue defers due_at", async () => {
  const { pool } = await testDatabase();
  const db = pool(), schedules = new Schedules(db);

  // Staggering spreads 30 bots deterministically across many distinct minutes instead of all hitting :17.
  const minutes = new Set<number>();
  for (let i = 0; i < 30; i++) {
    const bot = `bot_${i}`;
    await schedules.sync(bot, { schedules: [{ name: "core:sweep", every: "17 * * * *" }] });
    const { rows: [row] } = await db.query<{ cron: string; next_at: Date }>("select cron, next_at from bot_schedules where bot = $1 and name = 'core:sweep'", [bot]);
    assert.match(row!.cron, /^\d+ \* \* \* \*$/);
    const minute = Number(row!.cron.split(" ")[0]);
    assert.ok(minute >= 0 && minute <= 59);
    assert.equal(row!.next_at.getUTCMinutes(), minute);
    minutes.add(minute);
    // Re-syncing preserves next_at (unchanged spec).
    const before = row!.next_at.getTime();
    await schedules.sync(bot, { schedules: [{ name: "core:sweep", every: "17 * * * *" }] });
    const { rows: [after] } = await db.query<{ next_at: Date }>("select next_at from bot_schedules where bot = $1 and name = 'core:sweep'", [bot]);
    assert.equal(after!.next_at.getTime(), before);
  }
  assert.ok(minutes.size >= 15, `expected core:sweep spread across >=15 distinct minutes, got ${minutes.size}`);
  assert.equal(staggeredSpec("bot_a", "custom", { cron: "0 9 * * *", intervalMs: null }).cron, "0 9 * * *");

  // Claiming a manifest cron attaches deterministic jitterMs in 0..45,000 ms.
  await db.query("update bot_schedules set next_at = now() - interval '1 second' where bot in ('bot_0', 'bot_1', 'bot_2')");
  const claimed = await schedules.claimDue();
  assert.equal(claimed.length, 3);
  for (const ev of claimed) {
    const expected = scheduleJitterMs(ev.bot, ev.name, ev.guild);
    assert.ok(expected >= 0 && expected <= 45_000);
    assert.equal(ev.jitterMs ?? 0, expected);
  }

  // Inbox.enqueue with delayMs stores session = null and due_at in the future (does not run immediately).
  const dispatched: string[] = [];
  const inbox = new Inbox({
    db, node: "n1", session: () => "s1",
    dispatch: async event => { dispatched.push(event.bot); return { ran: true, node: "n1", outcome: { ok: true, wallMs: 1, logs: [] } }; },
  });
  const ok = await inbox.enqueue("schedule:bot_0:core:sweep:123", [claimed[0]!], 20_000);
  assert.equal(ok, true);
  assert.equal(dispatched.length, 0);
  const { rows: [queued] } = await db.query<{ session: string | null; attempts: number; due_ahead: boolean }>(
    "select session, attempts, due_at > now() + interval '10 seconds' as due_ahead from event_inbox where key = $1",
    ["schedule:bot_0:core:sweep:123"],
  );
  assert.deepEqual(queued, { session: null, attempts: 0, due_ahead: true });
});

test("manifest schedules with scope: 'guild' fan out one isolated event per installed server, skipping paused guilds", async () => {
  const { pool } = await testDatabase();
  const db = pool(), schedules = new Schedules(db);
  await db.query("insert into users (id, name) values ('owner', 'owner')");
  await db.query("insert into app_bots (bot, owner) values ('multi', 'owner'), ('empty', 'owner')");
  await db.query("insert into discord_bots (bot, name) values ('multi', 'Multi'), ('empty', 'Empty')");
  await db.query("insert into discord_bindings (bot, guild) values ('multi', $1), ('multi', $2)", [GUILD, OTHER]);

  await schedules.sync("multi", { schedules: [{ name: "guild_tick", every: 300_000, scope: "guild" }] });
  await schedules.sync("empty", { schedules: [{ name: "guild_tick", every: 300_000, scope: "guild" }] });

  // Pause OTHER guild only.
  await db.query("insert into bot_schedule_pauses (bot, name, guild, reason, signature, failures) values ('multi', 'guild_tick', $1, 'failing', 'sig_1', 50)", [OTHER]);
  await db.query("update bot_schedules set next_at = now() - interval '1 second'");

  const first = await schedules.claimDue();
  assert.deepEqual(first.map(e => ({ bot: e.bot, name: e.name, guild: e.guild })), [{ bot: "multi", name: "guild_tick", guild: GUILD }]);

  // Resume OTHER guild: next tick fans out to both guilds with distinct deterministic jitter.
  await resumeSchedules(db, "multi", "guild_tick", "owner", OTHER);
  await db.query("update bot_schedules set next_at = now() - interval '1 second'");
  const second = await schedules.claimDue();
  assert.deepEqual(second.map(e => e.guild), [GUILD, OTHER]);
  for (const ev of second) {
    assert.equal(ev.jitterMs ?? 0, scheduleJitterMs("multi", "guild_tick", ev.guild));
  }

  // Verify the 202611241930 migration SQL spreads legacy :17 core:sweep rows and backfills v2_agent.
  await db.query("insert into bot_schedules (bot, name, source, cron, interval_ms, next_at) values ('legacy_1', 'core:sweep', 'manifest', '17 * * * *', null, now() + interval '10 minutes'), ('legacy_2', 'core:sweep', 'manifest', '17 * * * *', null, now() - interval '10 minutes')");
  await db.query("insert into users (id, name) values ('u_mig', 'Mig')");
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ('u_mig', 'agt_backfill_123', '', 'v2', null)");
  const migrationSql = (await import("node:fs")).readFileSync(new URL("../migrations/202611241930_stagger_core_sweep_and_backfill_v2_agent.sql", import.meta.url), "utf8");
  await db.query(migrationSql);
  const { rows: migSweeps } = await db.query<{ bot: string; cron: string; future: boolean }>(
    "select bot, cron, next_at > now() as future from bot_schedules where bot in ('legacy_1', 'legacy_2') order by bot",
  );
  assert.equal(migSweeps.length, 2);
  for (const r of migSweeps) {
    assert.match(r.cron, /^\d+ \* \* \* \*$/);
    assert.equal(r.future, true);
  }
  const { rows: [migAgent] } = await db.query<{ v2_agent: string | null }>("select v2_agent from builder_agents where owner = 'u_mig'");
  assert.equal(migAgent!.v2_agent, "agt_backfill_123");
});
