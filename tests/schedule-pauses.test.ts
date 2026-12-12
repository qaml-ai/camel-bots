import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { THRESHOLDS } from "../src/ops/watcher.ts";
import { failureSignature } from "../src/ops/failure-signature.ts";
import { Schedules } from "../src/app/schedules.ts";
import { transaction } from "../src/db.ts";
import type { DiscordRest } from "../src/discord/rest.ts";
import { notAddedMessage } from "../src/discord/manage.ts";
import { appNews, OwnerNotices, droppedAlarmsNotice, notAddedProblems } from "../src/ops/owner-notices.ts";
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
async function runs(bot: string, count: number, error: string | null = "no such table: feeds", name = "refresh", hours = 0.5, reason: string | null = "code") {
  await db.query(`insert into bot_events (bot, version, kind, name, ok, error, wall_ms, node, at, reason)
    select $1, 1, 'schedule', $2, $3::text is null, $3, 1, 'test', now() - $5::double precision * interval '1 hour', $6
    from generate_series(1, $4::int)`, [bot, name, error, count, hours, reason]);
}
const paused = async () => (await db.query("select bot, name, reason, failures from bot_schedule_pauses where resumed_at is null order by bot, name")).rows;

test("50 identical failures pause one schedule; 49, successes, other names, old failures and different tables do not", async () => {
  const at50 = await bot("at50"); await runs(at50, 50); await runs(at50, 1, null, "healthy");
  const at49 = await bot("at49"); await runs(at49, 49, "no such table: at49");
  const worked = await bot("worked"); await runs(worked, 50, "no such table: worked"); await runs(worked, 1, null);
  const mixed = await bot("mixed"); await runs(mixed, 25, "no such table: mixed"); await runs(mixed, 25, "no such table: posts");
  const names = await bot("names"); await runs(names, 25, "no such table: names"); await runs(names, 25, "no such table: names", "healthy");
  const old = await bot("old"); await runs(old, 50, undefined, "refresh", 25);
  const draft = await bot("draft"); await runs(draft, 50, "no such table: draft"); await db.query("delete from bot_releases where bot = $1", [draft]);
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

test("platform, provider, Discord, and unknown failures never count toward a pause", async () => {
  const excluded: Array<[string | null, string]> = [
    ["host", "no such table: feeds"], ["code", "The AI run failed: unavailable"],
    ["code", "Discord POST /messages failed: 503"], ["code", "Rate limit exceeded"],
    ["code", "Discord POST /messages timed out after 30000 ms"],
    ["code", "Error: This bot reached its daily database activity capacity (Standard). It resets at midnight UTC."],
    ["code", "Missing Permissions"], ["code", "used today's AI budget"],
    ["code", "content_filter"], ["code", "only in servers it is added to"],
    ["code", "The event's writes were not saved: connection lost"],
    ["code", "Discord POST /messages failed: 400"], [null, "unknown failure"],
  ];
  for (const [i, [reason, error]] of excluded.entries()) {
    const id = await bot(`platform${i}`);
    await runs(id, 50, error, "refresh", 0.5, reason);
  }
  const mixed = await bot("mixed");
  await runs(mixed, 49, "no such table: local");
  await runs(mixed, 1, "no such table: local", "refresh", 0.5, "host");
  assert.equal(await pauseFailingSchedules(db), 0);
  assert.deepEqual(await paused(), []);
  const own = await bot("own"); await runs(own, 50);
  assert.equal(await pauseFailingSchedules(db), 1);
  assert.equal((await paused())[0].bot, own);
});

test("a signature shared by the platform threshold of other bots is not paused", async () => {
  for (let i = 0; i <= THRESHOLDS.platformWide.bots; i++) {
    const id = await bot(`shared${i}`);
    await runs(id, 50, `service request '${id}' failed`);
    await runs(id, 50, "runtime unavailable", "healthy", 0.5, "host");
  }
  const own = await bot("own"); await runs(own, 50);
  assert.equal(await pauseFailingSchedules(db), 1);
  assert.deepEqual((await paused()).map(row => row.bot), [own]);
  // One fewer *other* bot is below the threshold; old failures also do not count.
  await db.query("update bot_events set at = now() - interval '25 hours' where bot = $1", [`shared${THRESHOLDS.platformWide.bots}`]);
  assert.equal(await pauseFailingSchedules(db), THRESHOLDS.platformWide.bots);
});

test("pause storage, owner notices, and builder news use only the normalized signature", async () => {
  const id = await bot();
  await runs(id, 50, 'Error: invalid message "private customer text" at request 123\nprivate stack text');
  assert.equal(await pauseFailingSchedules(db), 1);
  const { rows: [pause] } = await db.query("select reason, signature from bot_schedule_pauses where bot = $1", [id]);
  assert.equal(pause.reason, "error: invalid message <name> at request <n>");
  assert.equal(pause.signature, pause.reason);
  // Old rows may still contain the raw reason. Neither delivery path should read it.
  await db.query("update bot_schedule_pauses set reason = 'private legacy text'");
  await notices().deliverSchedulePauses();
  const news = await appNews(db, "owner", "https://bots.example");
  for (const text of [...dms, ...emails, news!]) {
    assert.doesNotMatch(text, /private|123/);
    assert.match(text.replaceAll("\\", "").replaceAll("‹", "<"), /invalid message <name> at request <n>/);
  }
  assert.equal(failureSignature('no such table: feeds2 while reading "private text"'), 'no such table: feeds2 while reading <name>');
  assert.equal(failureSignature('no such column: "version2"'), 'no such column: "version2"');
  // Apostrophes inside words are prose, not quotes (production's not_added text was cut to "isn<name>s own").
  assert.equal(failureSignature("Error: this bot isn't added to channel 1548755661003694233 (#session): it can only use the channels it is added to (and the ones it made, and the event's own)."),
    "error: this bot isn't added to channel <n> (#session): it can only use the channels it is added to (and the ones it made, and the event's own).");
  assert.equal(failureSignature("TypeError: Cannot read properties of undefined (reading 'map')"), "typeerror: cannot read properties of undefined (reading <name>)");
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

test("cancelling a paused repeat clears its pause; a later alarm fires even with a stale pause", async () => {
  const id = await bot();
  await schedules.every(id, "later", 60_000);
  await runs(id, 50, undefined, "later");
  assert.equal(await pauseFailingSchedules(db), 1);
  assert.equal(await schedules.cancel(id, "later"), true);
  assert.deepEqual(await paused(), []);
  await schedules.at(id, "later", 1_000);
  // Simulate a stale pause from an older node; alarms must ignore it at every stage.
  await db.query("update bot_schedule_pauses set resumed_at = null where bot = $1 and name = 'later'", [id]);
  await db.query("update bot_schedules set next_at = now() - interval '1 second' where bot = $1 and name = 'later'", [id]);
  assert.equal(await schedules.nextDueMs(), 0);
  const due = await schedules.claimDue();
  assert.equal(due.length, 1);
  assert.equal(due[0].name, "later");
  assert.equal(due[0].once, true);
  assert.equal(await schedules.take(due[0]), true);
  await schedules.done(due[0]);
  assert.equal((await db.query("select 1 from bot_schedules where bot = $1 and name = 'later'", [id])).rowCount, 0);
});

test("a paused bot's alarm waits for it, using no attempt; resumed, it fires; one dropped is on record", async () => {
  const id = await bot();
  await schedules.at(id, "later", 1_000);
  await db.query("update bot_schedules set next_at = now() - interval '1 second', fire_at = now() - interval '1 second' where bot = $1 and name = 'later'", [id]);
  await db.query("update app_bots set paused = true where bot = $1", [id]);
  assert.deepEqual((await schedules.claimDue()).filter(event => event.name === "later"), []);
  const { rows: [row] } = await db.query("select attempts, next_at > now() as later from bot_schedules where bot = $1 and name = 'later'", [id]);
  assert.deepEqual([row.attempts, row.later], [0, true]);
  await db.query("update app_bots set paused = false where bot = $1", [id]);
  await db.query("update bot_schedules set next_at = now() - interval '1 second' where bot = $1 and name = 'later'", [id]);
  const due = (await schedules.claimDue()).filter(event => event.name === "later");
  assert.equal(due.length, 1);
  await db.query("update bot_schedules set attempts = $2, next_at = now() - interval '1 second' where bot = $1 and name = 'later'", [id, 10]);
  assert.deepEqual((await schedules.claimDue()).filter(event => event.name === "later"), []);
  assert.equal((await db.query("select 1 from ops_events where kind = 'alarm_dropped' and subject = $1", [id])).rowCount, 1);
});

test("dropped alarms tell the owner once, singular or plural, and again only for later ones", async () => {
  const id = await bot();
  const dropped = (name: string) => db.query("insert into ops_events (kind, subject, detail) values ('alarm_dropped', $1, $2)", [id, { name, taken: true }]);
  await dropped("aviso");
  await notices().deliverDroppedAlarms();
  assert.equal(dms.length, 1);
  assert.match(dms[0], /1 one-time alarm that never ran \\\(aviso\\\), so it's gone/);
  assert.equal(droppedAlarmsNotice({ bot: id, botName: id, names: ["a"] }, "https://bots.example").subject, `@${id}: 1 alarm didn't run`);
  assert.equal(droppedAlarmsNotice({ bot: id, botName: id, names: ["a", "b"] }, "https://bots.example").subject, `@${id}: 2 alarms didn't run`);
  await notices().deliverDroppedAlarms();
  assert.equal(dms.length, 1, "told once");
  await db.query("update permission_notices set at = now() - interval '7 hours'");
  await notices().deliverDroppedAlarms();
  assert.equal(dms.length, 1, "nothing new since");
  await dropped("a"); await dropped("b"); await dropped("c"); await dropped("d");
  await notices().deliverDroppedAlarms();
  assert.equal(dms.length, 2);
  assert.match(dms[1], /4 one-time alarms that never ran \\\(d, c, b, and more\\\), so they're gone/);
  assert.match(dms[1], /Set them again/);
});

test("replacing a paused dynamic schedule with an alarm clears the pause", async () => {
  const id = await bot();
  await schedules.every(id, "later", 60_000);
  await runs(id, 50, undefined, "later");
  await pauseFailingSchedules(db);
  await schedules.at(id, "later", 1_000);
  assert.deepEqual(await paused(), []);
});

test("a Missing Permissions notice does not suppress not_added for the same channel for a week", async () => {
  const id = await bot(); await runs(id, 3, error);
  await db.query(`insert into permission_notices (bot, user_id, kind, via, result, channels, at)
    values ($1, 'owner', 'missing_permissions', 'dm', 'sent', $2, now() - interval '7 hours')`, [id, [channel]]);
  await notices().deliverNotAdded();
  assert.equal(dms.length, 1);
  assert.match(dms[0], /isn't added there/);
  await db.query("update permission_notices set at = now() - interval '7 hours'");
  await notices().deliverNotAdded();
  assert.equal(dms.length, 1, "the same notice kind still suppresses repeat channel notices");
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

test("not_added tells the owner at the first try, and of a schedule that runs daily", async () => {
  const id = await bot(); await runs(id, 1, error, "refresh", 20);
  await notices().deliverNotAdded();
  assert.equal(dms.length, 1);
  assert.match(dms[0], /#feeds/);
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
