import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Schedules } from "../src/app/schedules.ts";
import { transaction } from "../src/db.ts";
import type { DiscordRest } from "../src/discord/rest.ts";
import { notAddedMessage } from "../src/discord/manage.ts";
import { appNews, OwnerNotices, notAddedProblems } from "../src/ops/owner-notices.ts";
import { pauseFailingSchedules, resumeSchedules } from "../src/ops/schedule-pauses.ts";
import { Ownership } from "../src/storage/index.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const schedules = new Schedules(db);
const ownership = new Ownership(db, { node: "schedule-pauses" });
after(() => ownership.stop());
const dms: string[] = [], emails: string[] = [];
const rest = { async post(path: string, options: { body: { content?: string } }) {
  if (path === "/users/@me/channels") return { id: "dm" };
  dms.push(options.body.content!);
  return { id: "message" };
} } as unknown as DiscordRest;
const notices = (send = true) => new OwnerNotices({ db, ownership, rest, publicUrl: "https://bots.example", send,
  mail: { from: "bots@example.com", mailer: { async send(message) { emails.push(message.text); } } } });
const channel = "200000000000000001";
const error = notAddedMessage(channel, "feeds");

beforeEach(async () => {
  await db.query(`delete from permission_notices; delete from placement_notices; delete from bot_events; delete from bot_schedules;
    delete from bot_schedule_pauses; delete from bot_releases; delete from bot_versions; delete from app_bots;
    delete from discord_bots; delete from builder_app_news; delete from users; delete from ops_events;
    delete from discord_bindings; delete from bot_channels; delete from discord_guilds`);
  dms.length = 0; emails.length = 0;
});

async function bot(id = "feeds", owner = "owner") {
  await db.query("insert into users (id, name, email) values ($1, $1, 'owner@example.com') on conflict do nothing", [owner]);
  await db.query("insert into discord_bots (bot, name, manifest) values ($1, $1, '{}')", [id]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, owner]);
  await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{}')", [id]);
  await db.query("insert into bot_releases (bot, version, released_at) values ($1, 1, now() - interval '2 days')", [id]);
  await schedules.sync(id, { schedules: [{ name: "refresh", every: 300_000 }, { name: "healthy", every: 300_000 }] });
  return id;
}
async function runs(bot: string, count: number, error: string | null = "no such table: feeds", name = "refresh", hours = 0.5) {
  await db.query(`insert into bot_events (bot, version, kind, name, ok, error, wall_ms, node, at)
    select $1, 1, 'schedule', $2, $3::text is null, $3, 1, 'test', now() - $5::double precision * interval '1 hour'
    from generate_series(1, $4::int)`, [bot, name, error, count, hours]);
}
const paused = async () => (await db.query("select bot, name, reason, failures from bot_schedule_pauses where resumed_at is null order by bot, name")).rows;

test("50 identical failures pause one schedule; 49, successes, other names, old failures and different tables do not", async () => {
  const at50 = await bot("at50"); await runs(at50, 50); await runs(at50, 1, null, "healthy");
  const at49 = await bot("at49"); await runs(at49, 49);
  const worked = await bot("worked"); await runs(worked, 50); await runs(worked, 1, null);
  const mixed = await bot("mixed"); await runs(mixed, 25); await runs(mixed, 25, "no such table: posts");
  const names = await bot("names"); await runs(names, 25); await runs(names, 25, undefined, "healthy");
  const old = await bot("old"); await runs(old, 50, undefined, "refresh", 25);
  const draft = await bot("draft"); await runs(draft, 50); await db.query("delete from bot_releases where bot = $1", [draft]);
  assert.equal(await pauseFailingSchedules(db), 1);
  assert.deepEqual(await paused(), [{ bot: at50, name: "refresh", reason: "no such table: feeds", failures: 50 }]);
  assert.equal(await pauseFailingSchedules(db), 0);
});

test("normalization folds volatile ids but preserves table and column names, including digits", async () => {
  const id = await bot();
  await runs(id, 25, "request 123 timed out\nstack one"); await runs(id, 25, "request 456 timed out\nstack two");
  assert.equal(await pauseFailingSchedules(db), 1);
  const second = await bot("columns");
  await runs(second, 25, "no such column: version1"); await runs(second, 25, "no such column: version2");
  assert.equal(await pauseFailingSchedules(db), 0);
});

test("a paused schedule is skipped, including already queued events; its other schedule still fires after restart", async () => {
  const id = await bot(); await runs(id, 50); await pauseFailingSchedules(db);
  await db.query("update bot_schedules set next_at = now() - interval '1 minute'");
  const restarted = new Schedules(db);
  const due = await restarted.claimDue();
  assert.deepEqual(due.map(event => event.name), ["healthy"]);
  assert.equal(await restarted.take({ ...due[0], name: "refresh" }), false);
  assert.ok((await restarted.nextDueMs())! > 0);
  // Replacing a dynamic schedule doesn't evade its pause.
  await schedules.every(id, "dynamic", 60_000); await runs(id, 50, undefined, "dynamic"); await pauseFailingSchedules(db);
  await schedules.every(id, "dynamic", 120_000);
  assert.equal((await paused()).length, 2);
});

test("Resume starts fresh; a release clears manifest and dynamic pauses and records transitions", async () => {
  const id = await bot(); await runs(id, 50); await pauseFailingSchedules(db);
  await transaction(db, sql => resumeSchedules(sql, id, "refresh", "owner"));
  assert.deepEqual(await paused(), []);
  assert.equal(await pauseFailingSchedules(db), 0, "old failures do not immediately re-pause it");
  await runs(id, 50, undefined, "refresh", 0);
  await schedules.every(id, "dynamic", 60_000); await runs(id, 50, undefined, "dynamic", 0);
  assert.equal(await pauseFailingSchedules(db), 2);
  await transaction(db, async sql => {
    await sql.query("update bot_releases set released_at = now() where bot = $1", [id]);
    await schedules.sync(id, { schedules: [{ name: "refresh", every: 300_000 }, { name: "healthy", every: 300_000 }] }, sql);
  });
  assert.deepEqual(await paused(), []);
  assert.equal(await pauseFailingSchedules(db), 0);
  const transitions = (await db.query("select kind, detail->>'source' as source from ops_events order by id")).rows;
  assert.equal(transitions.filter(event => event.kind === "schedule_paused").length, 3);
  assert.deepEqual(transitions.filter(event => event.kind === "schedule_resumed").map(event => event.source), ["owner", "release", "release"]);
});

test("not_added names its channel, shares the owner rate limit across bots, and repeats a channel only after 7 days", async () => {
  const id = await bot(); await runs(id, 3, error);
  const other = await bot("other"); await runs(other, 3, error);
  const n = notices();
  await Promise.all([n.deliverNotAdded(), notices().deliverNotAdded()]);
  assert.equal(dms.length, 1); assert.equal(emails.length, 1);
  assert.match(dms[0], /#feeds/); assert.match(dms[0], /\/bots\/feeds\/add/);
  assert.match(emails[0], /Add to channel/);
  assert.equal((await db.query("select distinct kind from permission_notices")).rows[0].kind, "not_added");
  await n.deliverNotAdded(); assert.equal(dms.length, 1);
  // The other bot can get its notice after 6h; the first's channel waits a week.
  await db.query("update permission_notices set at = now() - interval '7 hours'");
  await n.deliverNotAdded(); assert.equal(dms.length, 2);
  await db.query("update permission_notices set at = now() - interval '8 days'");
  await n.deliverNotAdded(); assert.equal(dms.length, 3);
});

test("not_added ignores a channel now added or a failure before the latest release", async () => {
  const id = await bot(); await runs(id, 3, error);
  await db.query("insert into discord_bindings (bot, guild, channels) values ($1, 'guild', $2)", [id, [channel]]);
  assert.deepEqual(await notAddedProblems(db), []);
  await db.query("delete from discord_bindings");
  await db.query("update bot_releases set released_at = now() where bot = $1", [id]);
  assert.deepEqual(await notAddedProblems(db), []);
});

test("pause and not_added never double-notify in a round, even when another bot of the owner is due", async () => {
  const id = await bot(); await runs(id, 50, error);
  const other = await bot("other"); await runs(other, 3, error);
  const n = notices();
  const plan = await n.plan();
  assert.equal(dms.length + emails.length, 0);
  assert.equal((await paused()).length, 0, "the plan does not pause schedules");
  assert.ok(plan.notAdded.length);
  await n.run();
  assert.equal(dms.length, 1); assert.equal(emails.length, 1);
  assert.match(dms[0], /paused that schedule/);
  assert.deepEqual((await db.query("select distinct kind from permission_notices")).rows, [{ kind: "schedule_paused" }]);
  await db.query("update permission_notices set at = now() - interval '8 days'");
  await n.deliverSchedulePauses(); assert.equal(dms.length, 1, "one notice per pause, even after a week");
});

test("opt-out records both new kinds as skipped and does not prevent pausing; send off records neither", async () => {
  const id = await bot(); const other = await bot("other", "second");
  await runs(id, 50); await runs(other, 3, error);
  await db.query("update users set notify_offline = false");
  await notices().run();
  assert.equal((await paused()).length, 1); assert.equal(dms.length + emails.length, 0);
  assert.deepEqual((await db.query("select distinct kind, result from permission_notices order by kind")).rows,
    [{ kind: "not_added", result: "skipped" }, { kind: "schedule_paused", result: "skipped" }]);
  await db.query("delete from permission_notices");
  await notices(false).run();
  assert.equal((await db.query("select 1 from permission_notices")).rowCount, 0);
  assert.equal(dms.length + emails.length, 0);
});

test("camel-builder hears a pause once, and not_added with its channel and add flow", async () => {
  const id = await bot(); await runs(id, 50, error); await pauseFailingSchedules(db);
  const news = await appNews(db, "owner", "https://bots.example");
  assert.match(news!, /schedule refresh was paused/); assert.match(news!, /#feeds/); assert.match(news!, /resumeSchedule/);
  assert.equal(await appNews(db, "owner", "https://bots.example"), null);
});


test("not_added that persists three days after the notice is paused, without another notice in that round", async () => {
  const id = await bot();
  await db.query("update bot_releases set released_at = now() - interval '5 days' where bot = $1", [id]);
  await runs(id, 3, error);
  const n = notices(); await n.deliverNotAdded();
  assert.equal(dms.length, 1);
  await db.query("update permission_notices set at = now() - interval '3 days'");
  await runs(id, 50, error);
  await n.run();
  assert.equal((await paused()).length, 1);
  assert.equal(dms.length, 2, "the later round only sends the pause notice");
  assert.match(dms[1], /paused that schedule/);
});

test("a recent notice in the other ledgers holds both new kinds for six hours", async () => {
  const id = await bot(); await runs(id, 50);
  const other = await bot("other"); await runs(other, 3, error);
  await db.query("insert into placement_notices (bot, user_id, kind, via, result) values ($1, 'owner', 'no_channel', 'dm', 'sent')", [id]);
  await pauseFailingSchedules(db);
  const n = notices();
  await n.deliverSchedulePauses(); await n.deliverNotAdded();
  assert.equal(dms.length + emails.length, 0);
  await db.query("update placement_notices set at = now() - interval '7 hours'");
  await n.deliverSchedulePauses(); await n.deliverNotAdded();
  assert.equal(dms.length, 1);
});
