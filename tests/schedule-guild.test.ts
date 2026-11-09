import { test } from "node:test";
import assert from "node:assert/strict";
import { Schedules } from "../src/app/schedules.ts";
import { PreviewSchedules } from "../src/app/preview-schedules.ts";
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
  await schedules.at("b", "replaced", 1_000, undefined, OTHER);
  await schedules.at("b", "manifest", 1_000, undefined, GUILD);
  await schedules.sync("b", { schedules: [{ name: "manifest", every: 60_000 }] });
  await db.query("update bot_schedules set next_at = now() - interval '1 second'");
  const events = await schedules.claimDue();
  assert.deepEqual(Object.fromEntries(events.map(event => [event.name, event.guild])), {
    repeat: GUILD, alarm: GUILD, legacy: null, replaced: OTHER, manifest: null,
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
  assert.equal((await schedules.take("b", 1, "repeat"))?.guild, GUILD);
  await db.query("update preview_schedules set next_at = now() - interval '1 second'");
  assert.deepEqual(Object.fromEntries((await schedules.due()).map(s => [s.name, s.guild])), { alarm: GUILD, shared: null });
});
