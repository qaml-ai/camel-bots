import { test } from "node:test";
import assert from "node:assert/strict";
import { scheduleLimit, Schedules } from "../src/app/schedules.ts";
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
