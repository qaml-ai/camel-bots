// The node's parts on their own: cron, the outbound policy (against local servers), and schedules in Postgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { AI_TOO_SLOW, CamelRunAi, IMAGE_TOO_SLOW, jsonInText, maskModel, previewBudgetUsed, previewSpent, resetsIn } from "../src/app/ai.ts";
import { dailyBuilderLimit } from "../src/api/builder.ts";
import { commitReason } from "../src/app/dispatcher.ts";
import { modelWarnings } from "../src/api/bots.ts";
import { nextCron, parseCron } from "../src/app/cron.ts";
import { Outbound, textBody } from "../src/app/outbound.ts";
import { migrate } from "../src/db.ts";
import { alarmTime, SCHEDULE_LIMITS, scheduleData, Scheduler, Schedules, spec } from "../src/app/schedules.ts";
import { HostError } from "../src/discord/index.ts";
import type { ScheduleEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const at = (iso: string) => new Date(iso);
const next = (spec: string, after: string) => nextCron(parseCron(spec), at(after)).toISOString();

test("cron: fields, lists, ranges, steps and the either-day rule, in UTC", () => {
  assert.equal(next("0 9 * * *", "2026-10-07T08:59:30Z"), "2026-10-07T09:00:00.000Z");
  assert.equal(next("0 9 * * *", "2026-10-07T09:00:00Z"), "2026-10-08T09:00:00.000Z");
  assert.equal(next("*/15 * * * *", "2026-10-07T10:07:00Z"), "2026-10-07T10:15:00.000Z");
  assert.equal(next("30 8-10/2 * * 1-5", "2026-10-09T11:00:00Z"), "2026-10-12T08:30:00.000Z");
  assert.equal(next("0 0 29 2 *", "2026-03-01T00:00:00Z"), "2028-02-29T00:00:00.000Z");
  // Both day fields restricted: the 13th or a Friday, whichever comes first.
  assert.equal(next("0 12 13 * 5", "2026-10-07T00:00:00Z"), "2026-10-09T12:00:00.000Z");
  assert.equal(next("0 0 * * 7", "2026-10-07T00:00:00Z"), "2026-10-11T00:00:00.000Z");
  for (const bad of ["* * * *", "60 * * * *", "* * 0 * *", "a * * * *", "5-1 * * * *", "*/0 * * * *"]) assert.throws(() => parseCron(bad), /cron/i);
  assert.throws(() => nextCron(parseCron("0 0 31 2 *"), at("2026-01-01T00:00:00Z")), /never runs/);
  // */n on a day field follows Vixie cron's star semantics (AND, never turning */1 into every day).
  // 2026-10-07 is Wednesday; next Monday is 2026-10-12.
  assert.equal(next("0 9 */1 * 1", "2026-10-07T00:00:00Z"), "2026-10-12T09:00:00.000Z");
  assert.equal(next("0 9 15 * */1", "2026-10-07T00:00:00Z"), "2026-10-15T09:00:00.000Z");
  // */2 with weekday 1: odd day of month AND Monday (2026-10-12 is even, 2026-10-19 is odd Monday).
  assert.equal(next("0 9 */2 * 1", "2026-10-07T00:00:00Z"), "2026-10-19T09:00:00.000Z");
  // */2 with wildcard weekday still steps every 2nd day (1, 3, 5, 7, 9, ...).
  assert.equal(next("0 9 */2 * *", "2026-10-07T10:00:00Z"), "2026-10-09T09:00:00.000Z");
  // Sparse valid schedules >4 years out (e.g. Feb 1 on a Sunday, or Feb 29 across a century non-leap year) resolve cleanly.
  assert.equal(next("0 0 */31 2 0", "2026-11-30T00:00:00Z"), "2032-02-01T00:00:00.000Z");
  assert.equal(next("0 0 29 2 *", "2096-03-01T00:00:00Z"), "2104-02-29T00:00:00.000Z");
  // Impossible calendar dates still fail in nextCron() and spec() as a HostError.
  assert.throws(() => nextCron(parseCron("0 0 30 2 *"), at("2026-11-30T00:00:00Z")), /never runs/);
  assert.throws(() => spec("0 0 30 2 *"), (err: unknown) => err instanceof HostError && /never runs/.test(err.message));
  assert.throws(() => spec("0 0 31 4 *"), (err: unknown) => err instanceof HostError && /never runs/.test(err.message));
});

async function serve(handler: Parameters<typeof createServer>[1]) {
  const server: Server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, close: () => { server.closeAllConnections(); server.close(); } };
}

test("outbound: https only, no credentials, no private, loopback, link-local or metadata addresses, literal or resolved", async () => {
  const outbound = new Outbound({ resolve: async host => host === "rebind.example" ? [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }] : [{ address: "169.254.169.254", family: 4 }] });
  const refused = async (url: string, pattern: RegExp) => assert.rejects(outbound.fetch("bot", url), pattern);
  await refused("http://example.com/", /Only https/);
  await refused("ftp://example.com/", /Only https/);
  await refused("https://user:pw@example.com/", /credentials/);
  await refused("https://127.0.0.1/", /127\.0\.0\.1 is a private/);
  await refused("https://169.254.169.254/latest/meta-data/", /private, local or reserved/);
  await refused("https://[::ffff:127.0.0.1]/", /private, local or reserved/);
  await refused("https://[fd00:ec2::254]/", /private, local or reserved/);
  await refused("https://2130706433/", /private, local or reserved/);
  await refused("https://metadata.internal/", /resolves to 169\.254\.169\.254/);
  // One internal address among a name's addresses blocks it.
  await refused("https://rebind.example/", /resolves to 10\.0\.0\.5/);
  await assert.rejects(outbound.fetch("bot", "https://example.com/", { method: "CONNECT" }), /fetch takes/);
});

test("avatar downloads share the outbound request window across isolates", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const policy = { perMinute: 2, perMinuteBytes: 1, fetch: async () => new Response("x") };
  const a = new Outbound(policy), b = new Outbound(policy);
  const url = "https://93.184.216.34/";
  await a.fetch("cards", url);
  assert.equal(a.takeRequest("cards"), true); // Even with the byte allowance spent.
  assert.equal(a.takeRequest("cards"), false);
  b.merge(a.windows("cards"));
  await assert.rejects(b.fetch("cards", url), /2 requests a minute per bot/);
  assert.equal(b.takeRequest("other"), true);
  now += 60_000;
  assert.equal((await b.fetch("cards", url)).status, 200);
});

test("outbound: connects to the address it checked, caps time, size and rate, and follows no redirects", async () => {
  const server = await serve((req, res) => {
    if (req.url === "/big") return res.end("x".repeat(2 * 1024 * 1024));
    if (req.url === "/slow") return;
    if (req.url === "/redirect") return res.writeHead(302, { location: "http://10.0.0.1/" }).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ host: req.headers.host, method: req.method }));
  });
  try {
    let lookups = 0;
    // The name resolves to the test server only on the first lookup: a second one (a connection resolving it again)
    // would get an internal address. The connection uses the first.
    const outbound = new Outbound({
      allowHttp: true, allow: ["127.0.0.1/32"], timeoutMs: 300, perMinute: 5,
      resolve: async () => lookups++ === 0 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "10.9.9.9", family: 4 }],
    });
    const ok = await outbound.fetch("bot", `http://api.example:${server.port}/`, { method: "POST", body: "{}" });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { host: `api.example:${server.port}`, method: "POST" });
    assert.equal(lookups, 1);
    const direct = new Outbound({ allowHttp: true, allow: ["127.0.0.1/32"], timeoutMs: 300, perMinute: 3 });
    const base = `http://127.0.0.1:${server.port}`;
    assert.equal((await direct.fetch("bot", `${base}/redirect`)).status, 302);
    await assert.rejects(direct.fetch("bot", `${base}/big`), /over 1048576 bytes/);
    await assert.rejects(direct.fetch("bot", `${base}/slow`), /within 300 ms/);
    await assert.rejects(direct.fetch("bot", `${base}/`), /3 requests a minute/);
    // The rate is per bot.
    assert.equal((await direct.fetch("other", `${base}/`)).status, 200);
  } finally { server.close(); }
});

test("outbound: a body that isn't text comes as bytes, untouched; text by its type, or UTF-8 without one (#362)", async () => {
  // A 500 KB picture: read as UTF-8 text, its bytes became replacement characters, past the sandbox's 1 MiB result.
  const picture = Buffer.alloc(500_000, 0xff);
  picture.set([0x89, 0x50, 0x4e, 0x47], 0);
  const server = await serve((req, res) => {
    if (req.url === "/score.png") return res.writeHead(200, { "content-type": "image/png" }).end(picture);
    if (req.url === "/untyped") return res.end(Buffer.from([0xc3, 0x28]));
    if (req.url === "/untyped-text") return res.end("héllo");
    res.writeHead(200, { "content-type": "application/vnd.api+json; charset=utf-8" }).end('{"a":"é"}');
  });
  try {
    const outbound = new Outbound({ allowHttp: true, allow: ["127.0.0.1/32"] });
    const base = `http://127.0.0.1:${server.port}`;
    const image = await outbound.fetch("bot", `${base}/score.png`);
    assert.equal(image.body, "");
    assert.deepEqual(Buffer.from(image.bytes!), picture);
    assert.equal(Buffer.from((await outbound.fetch("bot", `${base}/untyped`)).bytes!).toString("hex"), "c328");
    assert.deepEqual([(await outbound.fetch("bot", `${base}/untyped-text`)).body, (await outbound.fetch("bot", `${base}/json`)).body], ["héllo", '{"a":"é"}']);
  } finally { server.close(); }
  assert.equal(textBody("text/html; charset=utf-8", Buffer.from("<p>")), "<p>");
  for (const type of ["application/json", "application/ld+json", "application/xml", "application/atom+xml", "text/csv", "image/svg+xml", "application/javascript"]) assert.equal(textBody(type, Buffer.from("x")), "x", type);
  for (const type of ["image/jpeg", "application/pdf", "application/octet-stream", "audio/mpeg", "application/zip"]) assert.equal(textBody(type, Buffer.from("x")), null, type);
  assert.equal(textBody(undefined, Buffer.from([]))!, "");
});

test("outbound: a file is up to 20 MiB (or the room asked for), text 1 MiB; a stated length over fails early; 200 MiB a minute per bot (#516)", async () => {
  const video = Buffer.alloc(5 * 1024 * 1024, 7);
  let sent = 0;
  const server = await serve((req, res) => {
    if (req.url === "/clip.mp4") { sent += video.byteLength; return res.writeHead(200, { "content-type": "video/mp4" }).end(video); }
    if (req.url === "/stated") return res.writeHead(200, { "content-type": "video/mp4", "content-length": String(30 * 1024 * 1024) }).end();
    if (req.url === "/text") return res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(2 * 1024 * 1024));
    res.end("x".repeat(2 * 1024 * 1024));
  });
  try {
    const outbound = new Outbound({ allowHttp: true, allow: ["127.0.0.1/32"], perMinuteBytes: 12 * 1024 * 1024 });
    const base = `http://127.0.0.1:${server.port}`;
    const clip = await outbound.fetch("bot", `${base}/clip.mp4`);
    assert.equal(clip.bytes!.byteLength, video.byteLength);
    await assert.rejects(outbound.fetch("bot", `${base}/clip.mp4`, { maxBytes: 1024 * 1024 }), /over 1048576 bytes/);
    await assert.rejects(outbound.fetch("bot", `${base}/stated`), /over 20971520 bytes \(it is 31457280\)/);
    await assert.rejects(outbound.fetch("bot", `${base}/text`), /over 1048576 bytes/);
    await assert.rejects(outbound.fetch("bot", `${base}/untyped`), /over 1048576 bytes of text/);
    // 5 MiB, 1 MiB cut short, and 2 MiB of untyped text: past 12 MiB the next file stops where the minute's bytes end.
    await assert.rejects(outbound.fetch("bot", `${base}/clip.mp4`), /12 MiB a minute per bot/);
    await assert.rejects(outbound.fetch("bot", `${base}/clip.mp4`), /12 MiB a minute per bot/);
    assert.equal((await outbound.fetch("other", `${base}/clip.mp4`)).bytes!.byteLength, video.byteLength);
    assert.ok(sent >= 3 * video.byteLength);
  } finally { server.close(); }
});

test("schedules: manifest ones sync on release, bots set their own, and due ones are claimed once", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const schedules = new Schedules(db);
  const rows = async () => (await db.query("select name, source, cron, interval_ms from bot_schedules where bot = 'b' order by name")).rows
    .map(row => [row.name, row.source, row.cron ?? Number(row.interval_ms)]);

  await schedules.sync("b", { schedules: [{ name: "daily", every: "0 9 * * *" }, { name: "often", every: 60_000 }] });
  const daily = (await db.query("select next_at from bot_schedules where name = 'daily'")).rows[0].next_at;
  await schedules.every("b", "mine", 120_000);
  await assert.rejects(schedules.every("b", "daily", 60_000), /manifest/);
  await assert.rejects(schedules.every("b", "fast", 1_000), /every 60000/);
  await assert.rejects(schedules.every("b", "bad", "* *"), /five fields/);
  await assert.rejects(schedules.cancel("b", "daily"), /manifest/);
  // A release without "often" stops it; "daily" is unchanged, so it keeps its next time.
  await schedules.sync("b", { schedules: [{ name: "daily", every: "0 9 * * *" }] });
  assert.deepEqual(await rows(), [["daily", "manifest", "0 9 * * *"], ["mine", "dynamic", 120_000]]);
  assert.deepEqual((await db.query("select next_at from bot_schedules where name = 'daily'")).rows[0].next_at, daily);
  for (let i = 0; i < SCHEDULE_LIMITS.dynamicPerBot - 1; i++) await schedules.every("b", `s${i}`, 60_000);
  await assert.rejects(schedules.every("b", "one-too-many", 60_000), /at most 100/);
  await schedules.cancel("b", "s0");
  await schedules.every("b", "one-too-many", 60_000);

  // Two nodes claiming at once share the due schedules between them, each once, and move them to their next time.
  await db.query("update bot_schedules set next_at = now() - interval '1 second'");
  const [first, second] = await Promise.all([schedules.claimDue(10), schedules.claimDue(10)]);
  const claimed = [...first, ...second].map(event => event.name);
  assert.equal(claimed.length, 20);
  assert.equal(new Set(claimed).size, 20);
  const third = await schedules.claimDue(100);
  assert.equal(third.length, 81);
  assert.deepEqual(await schedules.claimDue(100), []);
  assert.ok(third.every(event => event.kind === "schedule" && event.bot === "b" && event.channel === null));
});

test("#198: a bot whose own app is down gets no schedule events: its rows wait, due and untouched, until the app is ready", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const schedules = new Schedules(db);
  await db.query("insert into users (id, name) values ('300000000000000001', 'owner')");
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status)
    values ('600000000000000009', '300000000000000001', '600000000000000010', 'Waves', 'ab', 'sealed', 'needs_token')`);
  await db.query("insert into discord_bots (bot, name, app) values ('b1cf9575e872e02c4', 'waves-intime-roleplay', '600000000000000009'), ('bshared', 'shared', null)");
  await schedules.sync("b1cf9575e872e02c4", { schedules: [{ name: "takt", every: 300_000 }] });
  await schedules.sync("bshared", { schedules: [{ name: "tick", every: 300_000 }] });
  await schedules.at("b1cf9575e872e02c4", "remind", 1_000);
  const dueAt = new Date(Date.now() - 1_000);
  await db.query("update bot_schedules set next_at = $1", [dueAt]);

  // Only the shared bot's runs. The other's rows are not claimed at all: its repeating schedule and its alarm stay due,
  // untouched, with no attempt used; they are not "due" to the scheduler either, so it does not spin on them.
  assert.deepEqual((await schedules.claimDue()).map(event => [event.bot, event.name]), [["bshared", "tick"]]);
  const row = async (name: string) => (await db.query("select next_at, attempts, claim from bot_schedules where name = $1", [name])).rows[0];
  const takt = await row("takt"), remind = await row("remind");
  assert.equal(takt.next_at.getTime(), dueAt.getTime());
  assert.equal(remind.next_at.getTime(), dueAt.getTime());
  assert.deepEqual([remind.attempts, remind.claim], [0, null]);
  assert.ok((await schedules.nextDueMs())! > 50_000);
  // However long it stays down, the alarm is never given up on for it.
  for (let n = 0; n < SCHEDULE_LIMITS.alarmAttempts + 2; n++) {
    await db.query("update bot_schedules set next_at = now() - interval '1 second' where name = 'remind'");
    assert.deepEqual(await schedules.claimDue(), []);
  }
  assert.equal((await row("remind")).attempts, 0);

  // A new token: the schedule runs once for the time it waited at, and the alarm fires with it (late).
  await db.query("update discord_apps set status = 'ready'");
  const fired = await schedules.claimDue();
  assert.deepEqual(fired.map(event => [event.name, event.once === true]).sort(), [["remind", true], ["takt", false]]);
  assert.equal(fired.find(event => event.name === "takt")!.scheduledAt, dueAt.getTime());
  assert.ok((await row("takt")).next_at.getTime() > Date.now(), "then it goes on at its cadence from the next future time");
});

test("alarms: when (a delay, a Date's ISO string or an ISO time) and data, checked", () => {
  const now = Date.parse("2026-10-08T12:00:00Z");
  assert.equal(alarmTime(1_000, now).toISOString(), "2026-10-08T12:00:01.000Z");
  assert.equal(alarmTime(90_000.4, now).toISOString(), "2026-10-08T12:01:30.000Z");
  assert.equal(alarmTime("2026-10-08T12:00:00.500Z", now).toISOString(), "2026-10-08T12:00:00.500Z");
  assert.equal(alarmTime("2026-10-09T09:00:00+02:00", now).toISOString(), "2026-10-09T07:00:00.000Z");
  assert.equal(alarmTime(SCHEDULE_LIMITS.maxDelayMs, now).getTime(), now + SCHEDULE_LIMITS.maxDelayMs);
  const refused = (when: unknown, pattern: RegExp) => assert.throws(() => alarmTime(when, now), pattern);
  refused(999, /1000 ms at least/);
  refused(-5_000, /1000 ms at least/);
  refused(Number.NaN, /1000 ms at least/);
  // An epoch time passed as a number is far more than a year: the error says to pass a time.
  refused(now + 60_000, /a year .* at most; for a time, pass a Date/);
  refused("2026-10-08T11:59:59Z", /has passed/);
  refused("2026-10-08T12:00:00Z", /has passed/);
  refused("2027-10-09T12:00:00Z", /within a year/);
  refused("tomorrow", /not an ISO-8601 time/);
  refused("2026-13-01T00:00:00Z", /not an ISO-8601 time/);
  refused("10/09/2026", /not an ISO-8601 time/);
  refused(null, /a Date, an ISO-8601 string or a delay/);
  assert.equal(scheduleData(undefined), null);
  assert.equal(scheduleData(null), null);
  assert.equal(scheduleData({ a: [1, "b"] }), '{"a":[1,"b"]}');
  assert.equal(scheduleData("x".repeat(4_094))?.length, 4_096);
  assert.throws(() => scheduleData("x".repeat(4_095)), /4096 bytes/);
  // Bytes, not characters.
  assert.throws(() => scheduleData("é".repeat(2_048)), /4096 bytes/);
});

test("alarms: set, replaced and cancelled by name beside schedules, up to the most, claimed once and run only by the claim that holds them", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const schedules = new Schedules(db);
  const row = async (name: string) => (await db.query("select source, cron, interval_ms, data, fire_at, next_at, claim, attempts, taken_at from bot_schedules where bot = 'b' and name = $1", [name])).rows[0];
  const set: Date[] = [];
  schedules.onSet = at => set.push(at);

  await schedules.sync("b", { schedules: [{ name: "daily", every: "0 9 * * *" }] });
  const before = Date.now();
  await schedules.at("b", "remind", 60_000, { note: "tea" });
  const remind = await row("remind");
  assert.equal(remind.source, "alarm");
  assert.deepEqual(remind.data, { note: "tea" });
  assert.ok(Math.abs(remind.fire_at.getTime() - (before + 60_000)) < 1_000);
  assert.deepEqual(remind.next_at, remind.fire_at);
  assert.deepEqual(set, [remind.fire_at]);
  // A name is one thing: an alarm replaces a dynamic schedule and the other way round; a manifest's is the manifest's.
  await schedules.every("b", "remind", 120_000, { room: 2 });
  assert.equal((await row("remind")).source, "dynamic");
  assert.deepEqual((await row("remind")).data, { room: 2 });
  assert.equal((await row("remind")).fire_at, null);
  const iso = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
  await schedules.at("b", "remind", iso);
  assert.deepEqual([(await row("remind")).source, (await row("remind")).data, (await row("remind")).fire_at.toISOString()], ["alarm", null, iso]);
  await assert.rejects(schedules.at("b", "daily", 5_000), /manifest/);
  await assert.rejects(schedules.at("b", "", 5_000), /1-64 characters/);
  await assert.rejects(schedules.at("b", "x", 5_000, { big: "x".repeat(5_000) }), /4096 bytes/);
  await schedules.cancel("b", "remind");
  assert.equal(await row("remind"), undefined);
  // A manifest schedule takes the name over from an alarm.
  await schedules.at("b", "weekly", 5_000, { a: 1 });
  await schedules.sync("b", { schedules: [{ name: "daily", every: "0 9 * * *" }, { name: "weekly", every: "0 9 * * 1" }] });
  assert.deepEqual([(await row("weekly")).source, (await row("weekly")).data, (await row("weekly")).fire_at], ["manifest", null, null]);

  // Alarms apart from the schedules: one past the most is refused, replacing one is not, and one gone makes room.
  for (let i = 0; i < SCHEDULE_LIMITS.dynamicPerBot; i++) await schedules.every("b", `s${i}`, 60_000);
  for (let i = 0; i < SCHEDULE_LIMITS.alarmsPerBot; i++) await schedules.at("b", `a${i}`, 3_600_000 + i);
  await assert.rejects(schedules.at("b", "a-too-many", 5_000), /at most 2000 alarms/);
  await assert.rejects(schedules.every("b", "s-too-many", 60_000), /at most 100 schedules/);
  await schedules.at("b", "a0", 7_200_000);
  await schedules.cancel("b", "a1");
  await schedules.at("b", "a-too-many", 5_000);
  // Another bot has its own.
  await schedules.at("other", "a0", 5_000);

  // Due: two nodes claim at once, and each alarm goes to one of them, with a claim token and a lease.
  await db.query("update bot_schedules set next_at = now() - interval '1 second', fire_at = now() - interval '1 second' where source = 'alarm'");
  const [first, second] = await Promise.all([schedules.claimDue(1_100), schedules.claimDue(1_100)]);
  const alarms = [...first, ...second].filter(event => event.once);
  assert.equal(alarms.length, SCHEDULE_LIMITS.alarmsPerBot + 1);
  assert.equal(new Set(alarms.map(event => `${event.bot}/${event.name}`)).size, SCHEDULE_LIMITS.alarmsPerBot + 1);
  assert.ok(alarms.every(event => event.claim && event.scheduledAt < event.firedAt && event.at === event.firedAt));
  assert.deepEqual(await schedules.claimDue(500), []);
  const a0 = alarms.find(event => event.bot === "b" && event.name === "a0")!;
  assert.equal((await row("a0")).claim, a0.claim);
  assert.equal((await row("a0")).attempts, 0, "a claim is not a start");
  assert.ok((await row("a0")).next_at.getTime() > Date.now() + SCHEDULE_LIMITS.alarmLeaseMs - 5_000);

  // The owner runs a claim that still holds its alarm, marking it taken (a forged claim runs nothing). A taken alarm is
  // claimed no more; the same claim again (a retry after its node died mid-handler) runs; once done it is gone.
  assert.equal(await schedules.take({ ...a0, claim: "forged" }), false);
  assert.equal(await schedules.take(a0), true);
  assert.ok((await row("a0")).taken_at);
  assert.equal((await row("a0")).attempts, 1, "a take is a start");
  assert.deepEqual(await schedules.claimDue(500), []);
  assert.equal(await schedules.take(a0), true);
  assert.equal((await row("a0")).attempts, 1, "the same claim taken again is the same start");
  await schedules.done(a0);
  assert.equal(await row("a0"), undefined);
  assert.equal(await schedules.take(a0), false);
  // Taken and never done (its owner died with it): released once due an hour later, its claim cleared, and claimed again
  // by the next claim; the lost run's claim takes nothing.
  const a5 = alarms.find(event => event.bot === "b" && event.name === "a5")!;
  assert.equal(await schedules.take(a5), true);
  await db.query("update bot_schedules set next_at = now() where bot = 'b' and name = 'a5'");
  assert.deepEqual(await schedules.claimDue(10), []);
  assert.deepEqual([(await row("a5")).claim, (await row("a5")).taken_at, (await row("a5")).attempts], [null, null, 1]);
  assert.equal(await schedules.take(a5), false);
  const [a5again] = await schedules.claimDue(10);
  assert.equal(a5again!.name, "a5");
  assert.equal(await schedules.take(a5again!), true);
  await schedules.done(a5again!);
  assert.equal(await row("a5"), undefined);
  // Cancelled or replaced while in flight: the claim no longer holds it.
  const a2 = alarms.find(event => event.bot === "b" && event.name === "a2")!, a3 = alarms.find(event => event.bot === "b" && event.name === "a3")!;
  await schedules.cancel("b", "a2");
  await schedules.at("b", "a3", 60_000);
  assert.equal(await schedules.take(a2), false);
  assert.equal(await schedules.take(a3), false);
  assert.equal((await row("a3")).claim, null);
  // A repeating schedule's event needs no take.
  assert.equal(await schedules.take({ kind: "schedule", bot: "b", name: "s0", at: 0, scheduledAt: 0, firedAt: 0, guild: null, channel: null, user: null }), true);

  // A claim whose event never reached the owner lapses: the alarm is claimed again with a new token, and the old
  // claim, arriving late, runs nothing. However often that happens (the queue's delay, not the bot's), it is kept:
  // only starts count, and it is dropped after `alarmAttempts` of them (tests/schedule-alarm-attempts.test.ts).
  const a4 = alarms.find(event => event.bot === "b" && event.name === "a4")!;
  await db.query("update bot_schedules set next_at = now() where bot = 'b' and name = 'a4'");
  const [again] = await schedules.claimDue(10);
  assert.equal(again.name, "a4");
  assert.notEqual(again.claim, a4.claim);
  assert.equal(again.scheduledAt, a4.scheduledAt);
  assert.equal(await schedules.take(a4), false);
  for (let lapse = 2; lapse <= SCHEDULE_LIMITS.alarmAttempts + 2; lapse++) {
    await db.query("update bot_schedules set next_at = now() where bot = 'b' and name = 'a4'");
    assert.equal((await schedules.claimDue(10)).length, 1, `lapse ${lapse}`);
  }
  assert.deepEqual([(await row("a4")).attempts, (await row("a4")).taken_at], [0, null]);
});

test("scheduler: an alarm set on this node wakes it, to fire within its second; one missed while no scheduler ran fires late when one starts", async t => {
  const start = Date.UTC(2026, 10, 17, 12);
  const { pool } = await testDatabase({ now: new Date(start) });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const db = pool();
  await db.query(`create table scheduler_clock as select now() as at;
    create or replace function now() returns timestamptz language sql stable as $$ select at from scheduler_clock $$`);
  const advance = async (ms: number) => {
    await db.query("update scheduler_clock set at = $1", [new Date(Date.now() + ms)]);
    t.mock.timers.tick(ms);
  };

  const fired: ScheduleEvent[] = [];
  const taken: Promise<void>[] = [];
  const startNode = (schedules: Schedules) => {
    const scheduler = new Scheduler(schedules, async event => {
      fired.push(event);
      const handle = schedules.take(event).then(async ok => {
        assert.ok(ok);
        await schedules.done(event);
      });
      taken.push(handle);
      await handle;
    }, 60_000);
    const tick = t.mock.method(scheduler, "tick");
    const due = t.mock.method(schedules, "nextDueMs");
    scheduler.start();
    return {
      stop: () => scheduler.stop(),
      // Hold both clocks at the deadline through the real Postgres claim and the read that arms the next timer.
      async wakeIn(ms: number) {
        const i = tick.mock.callCount();
        await advance(ms);
        assert.equal(tick.mock.callCount(), i + 1, `scheduler did not wake at ${Date.now()}`);
        await tick.mock.calls[i]!.result;
        await due.mock.calls[i]!.result;
        await Promise.all(taken);
      },
      ticks: () => tick.mock.callCount(),
    };
  };

  const schedules = new Schedules(db);
  // Start asleep for a full minute, so only a local set can bring the first wake forward.
  await schedules.at("b", "later", 120_000);
  const node = startNode(schedules);
  try {
    await node.wakeIn(0);
    await schedules.cancel("b", "later");
    await schedules.at("b", "soon", 1_200, { n: 1 });
    await schedules.at("b", "sooner", new Date(start + 1_000).toISOString());
    await advance(999);
    assert.equal(node.ticks(), 1);
    await node.wakeIn(1);
    await advance(199);
    assert.equal(node.ticks(), 2);
    await node.wakeIn(1);
    assert.deepEqual(fired.map(e => [e.name, e.data, e.scheduledAt - start, e.firedAt - start]), [
      ["sooner", undefined, 1_000, 1_000], ["soon", { n: 1 }, 1_200, 1_200],
    ]);
    assert.equal((await db.query("select count(*)::int as n from bot_schedules")).rows[0].n, 0);
  } finally { node.stop(); }

  await schedules.at("b", "missed", 1_000, { why: "outage" });
  await advance(1_500);
  const restarted = startNode(new Schedules(db));
  try {
    await restarted.wakeIn(0);
    assert.deepEqual(fired.slice(2).map(e => [e.name, e.data, e.scheduledAt - start, e.firedAt - start]),
      [["missed", { why: "outage" }, 2_200, 2_700]]);
  } finally { restarted.stop(); }
});

test("ai: stateless runs (/v2/runs/text), JSON mode, local end-user credits and preview metering", async () => {
  const runs: Array<{ path: string; body: any; key: string | undefined; auth: string | undefined }> = [];
  const finished = (output: unknown) => ({ text: "{\"mood\":\"good\"}", output, error: null, usage: { costUsd: 0.35 } });
  const server = await serve(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    res.setHeader("content-type", "application/json");
    const body = JSON.parse(text);
    runs.push({ path: req.url!, body, key: req.headers["idempotency-key"] as string | undefined, auth: req.headers.authorization });
    res.end(JSON.stringify(finished(body.outputSchema ? { mood: "good" } : undefined)));
  });
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const ai = new CamelRunAi({ db, url: `http://127.0.0.1:${server.port}`, apiKey: "k", dailyUsd: 1 });
    assert.deepEqual(await ai.run("b", { prompt: "how are you?", json: true, system: "Be brief" }), { text: "{\"mood\":\"good\"}", json: { mood: "good" } });
    assert.equal(runs[0].path, "/v2/runs/text");
    assert.deepEqual(runs[0].body, {
      input: "how are you?", instructions: "Be brief", timeoutMs: 25_000,
      outputSchema: { type: "object", additionalProperties: true },
    });
    assert.equal(runs[0].auth, "Bearer k");
    assert.ok(runs[0].key);
    // A conversation is one input.
    await ai.run("b", { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "again" }] });
    assert.equal(runs[1].body.input, "User: hi\n\nAssistant: hello\n\nUser: again");
    assert.deepEqual(await ai.run("b", { prompt: "more" }), { text: "{\"mood\":\"good\"}" });
    // Each cost recorded for the dashboard (bot_ai_spend).
    assert.ok(Math.abs(Number((await db.query("select usd from bot_ai_spend where bot = 'b'")).rows[0].usd) - 1.05) < 1e-9);
    await ai.run("c", { prompt: "hi" });
    // The model is the bots' (BOT_MODEL), whatever a bot asks for: camelRun's default without one.
    await ai.run("m", { prompt: "hi", model: "anthropic/claude-opus-5" });
    assert.equal(runs.at(-1)!.body.model, undefined);
    const locked = new CamelRunAi({ db, url: `http://127.0.0.1:${server.port}`, apiKey: "k", dailyUsd: 1, model: "bots/the-model" });
    await locked.run("m", { prompt: "hi", model: "anthropic/claude-opus-5" });
    assert.equal(runs.at(-1)!.body.model, "bots/the-model");

    // A preview's cost goes to builder_preview_spend, never bot_ai_spend.
    await db.query("insert into users (id, name) values ('ana', 'Ana')");
    const previews = new CamelRunAi({ db, url: `http://127.0.0.1:${server.port}`, apiKey: "k", dailyUsd: 1, previewDailyUsd: 10 });
    const heard: number[] = [];
    const preview = { bot: "c", preview: { owner: "ana" }, spent: (usd: number) => heard.push(usd) };
    const botSpend = async () => Number((await db.query("select usd from bot_ai_spend where bot = 'c'")).rows[0].usd);
    const before = await botSpend();
    await previews.run(preview, { prompt: "try it" });
    assert.deepEqual(heard, [0.35]);
    assert.equal(await previewSpent(db, "ana"), 0.35);
    assert.equal(await botSpend(), before);
    // A preview nobody owns has nobody to pay for it.
    await assert.rejects(previews.run({ bot: "c", preview: { owner: "" } }, { prompt: "x" }), /AI is not available in previews here/);
  } finally { server.close(); }
});

test("ai: a stop or refusal says which: the bot's daily budget (camelRun's end-user credit), or camelRun's own (the tenant's monthly cap)", async () => {
  // Each create answers the next scripted response: a run stopped at a spend limit having spent `cost`, or a 402.
  const replies: Array<{ status: number; body: unknown }> = [];
  const stopped = (cost: number) => ({ status: 200, body: { id: "run_x", status: "failed", text: "", error: { code: "spend_limit", message: "The run reached its spend limit" }, usage: { costUsd: cost }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null } });
  const server = await serve(async (req, res) => {
    for await (const _ of req);
    const reply = replies.shift()!;
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  const errors = console.error;
  console.error = () => {};
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const ai = new CamelRunAi({ db, url: `http://127.0.0.1:${server.port}`, apiKey: "k", dailyUsd: 1 });
    // Cut at the line by the end user's credit, or refused for it (402 END_USER_CREDIT): the bot's daily budget.
    const cut = stopped(0.4);
    replies.push({ ...cut, body: { ...cut.body as object, error: { code: "end_user_credit", message: "This end user has used today's allowance" } } });
    await assert.rejects(ai.run("d", { prompt: "hi" }), /^HostError: This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.$/);
    replies.push({ status: 402, body: { error: "This end user has used today's allowance for bot:d", code: "END_USER_CREDIT" } });
    await assert.rejects(ai.run("d", { prompt: "hi" }), /This bot's owner has used today's AI budget/);
    // A spend limit (a run has none of its own): the service's.
    replies.push(stopped(1));
    await assert.rejects(ai.run("s", { prompt: "hi" }), (e: Error) => /AI service's spending limit/.test(e.message) && !/today/.test(e.message));
    // Refused outright (402: the tenant at its cap): the service's.
    replies.push({ status: 402, body: { error: { code: "payment_required", message: "This tenant has reached its monthly spend limit of $1000.00" } } });
    await assert.rejects(ai.run("t", { prompt: "hi" }), /AI service's spending limit/);
  } finally { console.error = errors; server.close(); }
});

test("ai: a model that hasn't answered by the call's deadline fails the call, in time for the handler to answer", async () => {
  const bodies: any[] = [];
  const server = await serve(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    bodies.push(JSON.parse(text));
    // Never answers: a model hanging past camelRun's maxSeconds.
  });
  const errors = console.error;
  console.error = () => {};
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const ai = new CamelRunAi({ db, url: `http://127.0.0.1:${server.port}`, apiKey: "k", dailyUsd: 1, fallbackModel: "other/model" });
    const started = Date.now();
    await assert.rejects(ai.run("b", { prompt: "hi" }, { deadline: started + 1_600 }), (e: Error) => e.message === AI_TOO_SLOW);
    const took = Date.now() - started;
    assert.ok(took >= 900 && took < 2_500, `${took} ms`);
    // camelRun is asked to end it by then too, and no fallback run is tried past the deadline.
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].timeoutMs, 1_000);
    // Too little time left: refused before any run.
    await assert.rejects(ai.run("b", { prompt: "hi" }, { deadline: Date.now() + 500 }), (e: Error) => e.message === AI_TOO_SLOW);
    assert.equal(bodies.length, 1);
    assert.match(AI_TOO_SLOW, /stops 5 s before the event's time limit/);
  } finally { console.error = errors; server.close(); }
});

test("ai: a JSON-mode run that ended without its output: the JSON the model wrote as text, else once more on the fallback model", async () => {
  assert.deepEqual(jsonInText("```json\n{\"mood\": \"good\"}\n```"), { mood: "good" });
  assert.deepEqual(jsonInText('Sure! {"a": [1, 2]} hope that helps'), { a: [1, 2] });
  assert.equal(jsonInText("no json here"), null);
  assert.equal(jsonInText("[1, 2]"), null);
  const replies: unknown[] = [];
  const bodies: any[] = [];
  const run = (fields: object) => ({ id: "run_x", status: "completed", text: "", error: null, usage: { costUsd: 0.01 }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null, ...fields });
  const missing = (text: string) => run({ status: "failed", text, error: { code: "output_missing", message: "The model ended its turn without calling final_output, so the run has no output" } });
  const server = await serve(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    bodies.push(JSON.parse(text));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(replies.shift()));
  });
  const errors = console.error;
  console.error = () => {};
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const ai = new CamelRunAi({ db, url: `http://127.0.0.1:${server.port}`, apiKey: "k", dailyUsd: 1, model: "bots/model", fallbackModel: "other/model" });
    replies.push(missing("```json\n{\"mood\": \"good\"}\n```"));
    assert.deepEqual((await ai.run("b", { prompt: "how?", json: true })).json, { mood: "good" });
    assert.equal(bodies.length, 1);
    replies.push(missing("I feel good"), run({ text: "{}", output: { mood: "fine" } }));
    assert.deepEqual((await ai.run("b", { prompt: "how?", json: true })).json, { mood: "fine" });
    assert.deepEqual(bodies.slice(1).map(body => body.model), ["bots/model", "other/model"]);
    // Both without it: the bot is told, as before.
    replies.push(missing("no"), missing("still no"));
    await assert.rejects(ai.run("b", { prompt: "how?", json: true }), /The AI run failed: The model ended its turn without calling final_output/);
  } finally { console.error = errors; server.close(); }
});

test("ai: the bots' model is never named to a bot: camelRun's words without it, the real ones logged", async () => {
  assert.equal(maskModel("No azure deployment is configured for azure/gpt-6-luna", "azure/gpt-6-luna"), "No azure deployment is configured for the model");
  // Any provider/model id, and BOT_MODEL said bare; not a URL's path, a file's or a media type.
  assert.equal(maskModel("openai/gpt-5 is overloaded (luna-x)", "luna-x"), "the model is overloaded (the model)");
  for (const kept of ["Fetch https://cdn.example.com/a/b failed: image/png in src/bot.ts", "src/app/agents.ts:12"]) assert.equal(maskModel(kept), kept);
  assert.equal(maskModel("Unknown model openai/gpt-5.1-mini."), "Unknown model the model.");

  const replies: Array<{ status: number; body: unknown }> = [];
  const failed = (code: string, message: string, cost = 0) => ({ status: 200, body: { id: "run_x", status: "failed", text: "", error: { code, message }, usage: { costUsd: cost }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null } });
  const server = await serve(async (req, res) => {
    for await (const _ of req);
    const reply = replies.shift()!;
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  const errors = console.error;
  const logged: string[] = [];
  console.error = (line: string) => { logged.push(line); };
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const ai = new CamelRunAi({ db, url: `http://127.0.0.1:${server.port}`, apiKey: "k", dailyUsd: 1, model: "azure/gpt-6-luna" });
    replies.push(failed("model_key_missing", "No azure deployment is configured for azure/gpt-6-luna"));
    await assert.rejects(ai.run("b", { prompt: "hi" }), (e: Error) => e.message === "The AI run failed: No azure deployment is configured for the model");
    replies.push(failed("model_error", "anthropic/claude-sonnet-5-5: invalid x-api-key"));
    await assert.rejects(ai.run("b", { prompt: "hi" }), (e: Error) => !/claude|anthropic|luna|azure/.test(e.message));
    assert.ok(logged.some(line => line.includes("azure/gpt-6-luna") && JSON.parse(line).type === "ai_run_failed"));
    // A bot asking for a model: logged once per bot (and place), never said to it.
    const logs = console.log;
    const ignored: string[] = [];
    console.log = (line: string) => { ignored.push(line); };
    try {
      for (const bot of ["b", "b", "c"]) {
        replies.push({ status: 200, body: { id: "run_x", status: "completed", text: "ok", error: null, usage: { costUsd: 0 }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null } });
        assert.deepEqual(await ai.run(bot, { prompt: "hi", model: "openai/gpt-5" }), { text: "ok" });
      }
    } finally { console.log = logs; }
    assert.deepEqual(ignored.map(line => JSON.parse(line)), [{ type: "ai_model_ignored", bot: "b", place: "ctx.ai" }, { type: "ai_model_ignored", bot: "c", place: "ctx.ai" }]);
  } finally { console.error = errors; server.close(); }
});

test("ai: BOT_MODEL_FALLBACK takes a ctx.ai run the bots' model failed for credit, rate or a 5xx, once", async () => {
  // Each create answers the next scripted reply, and records the model it was asked for.
  const replies: Array<{ status: number; body: unknown }> = [];
  const models: Array<string | undefined> = [];
  const limits: unknown[] = [];
  const done = (cost: number) => ({ status: 200, body: { id: "run_x", status: "completed", text: "ok", output: null, error: null, usage: { costUsd: cost }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null } });
  const failed = (message: string, cost: number) => ({ status: 200, body: { id: "run_x", status: "failed", text: "", error: { code: "model_error", message }, usage: { costUsd: cost }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null } });
  const server = await serve(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    models.push(body.model);
    limits.push(body.spendLimit);
    const reply = replies.shift()!;
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  const errors = console.error;
  const logged: any[] = [];
  console.error = (line: string) => { logged.push(JSON.parse(line)); };
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const spend = async (bot: string) => Number((await db.query("select usd from bot_ai_spend where bot = $1", [bot])).rows[0]?.usd ?? 0);
    const url = `http://127.0.0.1:${server.port}`;
    const ai = new CamelRunAi({ db, url, apiKey: "k", dailyUsd: 1, model: "azure/luna", fallbackModel: "anthropic/sonnet" });

    // A run that failed for the provider's credit: billed what it used, and the fallback takes it, once (camelRun holds
    // the end user's credit for both: no limit of the run's own).
    replies.push(failed("402 Insufficient credit on the deployment", 0.1), done(0.2));
    assert.deepEqual(await ai.run("a", { prompt: "hi" }), { text: "ok" });
    assert.deepEqual(models, ["azure/luna", "anthropic/sonnet"]);
    assert.deepEqual(limits, [undefined, undefined]);
    assert.ok(Math.abs(await spend("a") - 0.3) < 1e-9);
    assert.equal(logged.filter(line => line.type === "ai_model_fallback").length, 1);
    // Rate limited (429) and a provider's 500 as camelRun words a run's; a 5xx from camelRun itself.
    replies.push(failed("429 Too Many Requests", 0), done(0));
    assert.deepEqual(await ai.run("b", { prompt: "hi" }), { text: "ok" });
    replies.push(failed("500 Internal Server Error", 0), done(0));
    assert.deepEqual(await ai.run("b", { prompt: "hi" }), { text: "ok" });
    assert.deepEqual(models.slice(2), ["azure/luna", "anthropic/sonnet", "azure/luna", "anthropic/sonnet"]);
    // camelRun's own 5xx: v2 POST is not replayed on primary, and the fallback takes it once.
    models.length = 0;
    const unavailable = { status: 503, body: { error: { code: "unavailable", message: "busy" } } };
    replies.push(unavailable, done(0));
    assert.deepEqual(await ai.run("b", { prompt: "hi" }), { text: "ok" });
    assert.deepEqual(models, ["azure/luna", "anthropic/sonnet"]);
    // Only once: the fallback failing too fails the call, and nothing else is tried.
    models.length = 0;
    replies.push(failed("429 Too Many Requests", 0), failed("503 Service Unavailable on anthropic/sonnet", 0));
    await assert.rejects(ai.run("b", { prompt: "hi" }), (e: Error) => /The AI run failed/.test(e.message) && !/sonnet|luna/.test(e.message));
    assert.equal(models.length, 2);
    // Other failures aren't retried.
    models.length = 0;
    replies.push(failed("context length exceeded", 0));
    await assert.rejects(ai.run("b", { prompt: "hi" }), /The AI run failed/);
    assert.equal(models.length, 1);

    // Without BOT_MODEL_FALLBACK, as before: the failed run fails the call.
    const plain = new CamelRunAi({ db, url, apiKey: "k", dailyUsd: 1, model: "azure/luna" });
    models.length = 0;
    replies.push(failed("429 Too Many Requests", 0));
    await assert.rejects(plain.run("c", { prompt: "hi" }), /The AI run failed/);
    replies.push({ status: 402, body: { error: { code: "payment_required", message: "This tenant has reached its monthly spend limit" } } });
    await assert.rejects(plain.run("c", { prompt: "hi" }), /AI service's spending limit/);
    assert.deepEqual(models, ["azure/luna", "azure/luna"]);
  } finally { console.error = errors; server.close(); }
});

test("ai: transcription through camelRun (ctx.transcribe, and audio in ctx.ai), billed to the bot's day", async () => {
  // POST /v2/transcriptions answers the next scripted reply; /v2/runs/text answers a finished run.
  const replies: Array<{ status: number; body: unknown }> = [];
  const calls: Array<{ path: string; body?: any; form?: FormData }> = [];
  const baseUrl = "http://camelrun.test";
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.method === "GET" && url.hostname === "cdn.discordapp.com") {
      return new Response(new Uint8Array([79, 103, 103, 83]), { status: 200, headers: { "content-type": "audio/ogg" } });
    }
    if (url.pathname === "/v2/runs/text") {
      const body = await request.json();
      calls.push({ path: url.pathname, body });
      return Response.json({ text: "a summary", output: undefined, error: null, usage: { costUsd: 0.01 } });
    }
    calls.push({ path: url.pathname, form: await request.formData() });
    const reply = replies.shift() ?? { status: 200, body: { text: "Hello from camelRun.", language: "en", durationSeconds: 65, model: "openai/gpt-transcribe", costUsd: 0.004875 } };
    return Response.json(reply.body, { status: reply.status });
  };
  const errors = console.error;
  console.error = () => {};
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const spent = async (bot: string) => Number((await db.query("select usd from bot_ai_spend where bot = $1", [bot])).rows[0]?.usd ?? 0);
    const ai = new CamelRunAi({ db, url: baseUrl, apiKey: "k", dailyUsd: 1, fetch: fetcher });
    const url = "https://cdn.discordapp.com/attachments/1/2/voice-message.ogg?ex=1";
    assert.deepEqual(await ai.transcribe("b", { url, seconds: 65 }, { language: "en", prompt: "Acme" }), { text: "Hello from camelRun.", language: "en", seconds: 65 });
    assert.equal(calls[0].path, "/v2/transcriptions");
    assert.equal(calls[0].form!.get("language"), "en");
    assert.equal(calls[0].form!.get("prompt"), "Acme");
    assert.equal(await spent("b"), 0.004875);

    // ctx.ai with audio: transcribed first, its transcript ahead of the prompt, both costs on the day.
    assert.deepEqual(await ai.run("b", { prompt: "Summarize it", audio: [{ url, name: "voice-message.ogg" }] }), { text: "a summary" });
    assert.equal(calls[2].body.input, "[Audio voice-message.ogg (1:05, en), transcript:\nHello from camelRun.\n]\n\nSummarize it");
    assert.ok(Math.abs(await spent("b") - (0.004875 * 2 + 0.01)) < 1e-9);

    // camelRun's refusals, in words for people.
    replies.push({ status: 415, body: { error: "The audio is not audio transcription takes", code: "UNSUPPORTED_AUDIO" } });
    await assert.rejects(ai.transcribe("b", { url }), /The audio could not be transcribed: The audio is not audio transcription takes/);
    replies.push({ status: 402, body: { error: "This tenant has reached its monthly spend limit", code: "SPEND_LIMIT" } });
    await assert.rejects(ai.transcribe("b", { url }), /AI service's spending limit/);
    replies.push({ status: 502, body: { error: "provider down", code: "TRANSCRIPTION_FAILED" } });
    await assert.rejects(ai.transcribe("b", { url }), /The transcription failed; try again/);

    // The day's budget is camelRun's: its refusal (402 END_USER_CREDIT) in the bot's words.
    replies.push({ status: 402, body: { error: "This end user has used today's allowance for bot:b", code: "END_USER_CREDIT" } });
    await assert.rejects(ai.transcribe("b", { url }), /This bot's owner has used today's AI budget/);
  } finally { console.error = errors; }
});

test("ai: images through camelRun (ctx.images.generate), billed to the bot's day; its refusals in words for people", async () => {
  const replies: Array<{ status: number; body: unknown }> = [];
  const calls: Array<{ path: string; body: any; authorization?: string }> = [];
  const png = Buffer.from([137, 80, 78, 71]);
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.method === "GET" && url.hostname === "cdn.discordapp.com") {
      return new Response(new Uint8Array([9, 8, 7]), { status: 200, headers: { "content-type": "image/png" } });
    }
    if (request.method === "GET" && url.pathname === "/v2/images/img_1") {
      return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
    }
    calls.push({ path: url.pathname, body: await request.json(), authorization: request.headers.get("authorization") ?? undefined });
    const reply = replies.shift() ?? { status: 200, body: { id: "img_1", contentType: "image/png", costUsd: 0.01037 } };
    return Response.json(reply.body, { status: reply.status });
  };
  const errors = console.error;
  console.error = () => {};
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const spent = async (bot: string) => Number((await db.query("select usd from bot_ai_spend where bot = $1", [bot])).rows[0]?.usd ?? 0);
    const ai = new CamelRunAi({ db, url: "http://camelrun.test", apiKey: "k", dailyUsd: 1, fetch: fetcher });
    const url = "https://cdn.discordapp.com/attachments/1/2/cat.png?ex=1";
    const image = await ai.image("b", { prompt: "a camel", size: "1536x1024", quality: "low", images: [{ url }, { data: new Uint8Array([1, 2, 3]), contentType: "image/png" }] });
    assert.deepEqual(image, { data: new Uint8Array(png), contentType: "image/png", width: 0, height: 0 });
    assert.deepEqual(calls[0], { path: "/v2/images", authorization: "Bearer k", body: {
      prompt: "a camel", size: "1536x1024", quality: "low",
      images: [{ data: Buffer.from([9, 8, 7]).toString("base64"), mediaType: "image/png" }, { data: "AQID", mediaType: "image/png" }],
    } });
    assert.equal(await spent("b"), 0.01037);

    replies.push({ status: 400, body: { type: "error", error: "OpenAI's safety system refused this request (violence)", code: "IMAGE_REFUSED", stage: "input", categories: ["violence"] } });
    await assert.rejects(ai.image("b", { prompt: "x" }), /^HostError: The image was refused: OpenAI's safety system refused this request \(violence\)$/);
    replies.push({ status: 402, body: { error: "This tenant has reached its monthly spend limit", code: "SPEND_LIMIT" } });
    await assert.rejects(ai.image("b", { prompt: "x" }), /AI service's spending limit/);
    replies.push({ status: 415, body: { error: "images[0] is image/gif; images are PNG, JPEG or WebP", code: "UNSUPPORTED_IMAGE" } });
    await assert.rejects(ai.image("b", { prompt: "x" }), /The image could not be made: images\[0\] is image\/gif/);
    replies.push({ status: 400, body: { error: "No OpenAI key", code: "IMAGE_UNAVAILABLE" } });
    await assert.rejects(ai.image("b", { prompt: "x" }), /Making images is not available right now/);
    replies.push({ status: 502, body: { error: "provider down", code: "IMAGE_FAILED" } });
    await assert.rejects(ai.image("b", { prompt: "x" }), /Making the image failed; try again/);
    assert.equal(await spent("b"), 0.01037);

    // The day's budget is camelRun's: its refusal (402 END_USER_CREDIT) in the bot's words.
    replies.push({ status: 402, body: { error: "This end user has used today's allowance for bot:b", code: "END_USER_CREDIT" } });
    await assert.rejects(ai.image("b", { prompt: "x" }), /This bot's owner has used today's AI budget/);
  } finally { console.error = errors; }
});

test("ai: an image not made by the call's deadline fails the call, in time for the handler to answer; its cost is still recorded", async () => {
  let answer: (() => void) | null = null;
  const server = await serve(async (req, res) => {
    for await (const _ of req);
    if (req.method === "GET" && req.url === "/v2/images/img_slow") {
      res.setHeader("content-type", "image/png");
      return res.end(Buffer.from("iVBORw==", "base64"));
    }
    // Answers only when told: an image provider taking longer than the event has.
    answer = () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "img_slow", contentType: "image/png", costUsd: 0.02 }));
    };
  });
  const errors = console.error;
  console.error = () => {};
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const spent = async (bot: string) => Number((await db.query("select usd from bot_ai_spend where bot = $1", [bot])).rows[0]?.usd ?? 0);
    const ai = new CamelRunAi({ db, url: `http://127.0.0.1:${server.port}`, apiKey: "k", dailyUsd: 1 });
    const started = Date.now();
    await assert.rejects(ai.image("b", { prompt: "a camel" }, { deadline: started + 3_500 }), (e: Error) => e.message === IMAGE_TOO_SLOW);
    const took = Date.now() - started;
    assert.ok(took >= 3_300 && took < 4_500, `${took} ms`);
    // The request goes on: when it ends, its cost is the bot's.
    assert.ok(answer, "the request reached camelRun");
    (answer as () => void)();
    for (let i = 0; i < 50 && (await spent("b")) !== 0.02; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await spent("b"), 0.02);
    // Too little time left: refused before any request.
    answer = null;
    await assert.rejects(ai.image("b", { prompt: "a camel" }, { deadline: Date.now() + 1_000 }), (e: Error) => e.message === IMAGE_TOO_SLOW);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(answer, null);
    assert.match(IMAGE_TOO_SLOW, /stops 5 s before the event's time limit/);
  } finally { console.error = errors; server.close(); }
});

test("ai: images in ctx.ai reach camelRun as the run's files, billed as its run; over its limits, refused in words for people first", async () => {
  const replies: Array<{ status: number; body: unknown }> = [];
  const calls: Array<{ path: string; body: any }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.method === "GET" && url.hostname === "cdn.discordapp.com") {
      const isAudio = url.pathname.endsWith(".ogg");
      return new Response(isAudio ? new Uint8Array([79, 103, 103, 83]) : new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
        status: 200, headers: { "content-type": isAudio ? "audio/ogg" : "image/png" },
      });
    }
    if (url.pathname === "/v2/transcriptions") {
      calls.push({ path: url.pathname, body: null });
      return Response.json({ text: "What is this?", language: "en", durationSeconds: 5, model: "openai/gpt-transcribe", costUsd: 0.000375 });
    }
    calls.push({ path: url.pathname, body: await request.json() });
    const reply = replies.shift() ?? { status: 200, body: { text: "a cat", output: undefined, error: null, usage: { costUsd: 0.004 } } };
    return Response.json(reply.body, { status: reply.status });
  };
  const errors = console.error;
  console.error = () => {};
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const spent = async (bot: string) => Number((await db.query("select usd from bot_ai_spend where bot = $1", [bot])).rows[0]?.usd ?? 0);
    const ai = new CamelRunAi({ db, url: "http://camelrun.test", apiKey: "k", dailyUsd: 1, fetch: fetcher });
    const url = "https://cdn.discordapp.com/attachments/1/2/image.png?ex=1";
    const other = "https://cdn.discordapp.com/attachments/1/3/image.png?ex=1";
    const png = { url, name: "image.png", contentType: "image/png", size: 1_000 };

    // Attachments by URL (fetched and base64-encoded for v2) and inline bytes.
    assert.deepEqual(await ai.run("b", { prompt: "Describe it", images: [png, { url: other, name: "image.png", size: 2_000 }, { data: new Uint8Array([1, 2, 3]), name: "image-1.png", contentType: "image/png" }, { data: new Uint8Array([4, 5]), name: "Photo.JPG" }] }), { text: "a cat" });
    const pngB64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
    assert.deepEqual(calls[0], { path: "/v2/runs/text", body: {
      input: "Describe it",
      timeoutMs: 25_000,
      images: [
        { mediaType: "image/png", data: pngB64 },
        { mediaType: "image/png", data: pngB64 },
        { mediaType: "image/png", data: "AQID" },
        { mediaType: "image/jpeg", data: "BAU=" },
      ],
    } });
    // Their tokens are the run's: its cost on the day.
    assert.equal(await spent("b"), 0.004);
    // Audio says what to do with them, without a prompt.
    await ai.run("b", { audio: [{ url: "https://cdn.discordapp.com/attachments/1/4/voice-message.ogg", name: "voice-message.ogg" }], images: [png] });
    assert.deepEqual(calls[2].body, {
      input: "[Audio voice-message.ogg (0:05, en), transcript:\nWhat is this?\n]",
      timeoutMs: 25_000,
      images: [{ mediaType: "image/png", data: pngB64 }],
    });

    // Over camelRun's limits, or with nothing said: refused before it is asked.
    const asked = calls.length;
    await assert.rejects(ai.run("b", { prompt: "x", images: [png, png, png, png, png] }), /^HostError: ctx.ai takes 4 images at most$/);
    await assert.rejects(ai.run("b", { prompt: "x", images: [{ url, name: "scan.bmp", contentType: "image/bmp" }] }), /^HostError: images\[0\] is image\/bmp; the model sees PNG, JPEG, GIF or WebP images$/);
    await assert.rejects(ai.run("b", { prompt: "x", images: [png, { url, name: "photo" }] }), /^HostError: images\[1\] is of no known type; the model sees PNG, JPEG, GIF or WebP images$/);
    await assert.rejects(ai.run("b", { prompt: "x", images: [{ data: new Uint8Array([1]), name: "notes.bin", contentType: "application/octet-stream" }] }), /^HostError: images\[0\] is of no known type/);
    await assert.rejects(ai.run("b", { prompt: "x", images: [{ ...png, size: 5 * 1024 * 1024 + 1 }] }), /^HostError: images\[0\] is over 5 MiB, the most an image the model sees may be$/);
    await assert.rejects(ai.run("b", { prompt: "x", images: [{ data: new Uint8Array(4.5 * 1024 * 1024), name: "big.png" }] }), /^HostError: images\[0\] is over 4 MiB, the most an image made or bytes may be: make it smaller, or pass a message's attachment$/);
    await assert.rejects(ai.run("b", { prompt: "x", images: [{ data: new Uint8Array(6 * 1024 * 1024), name: "big.png" }] }), /images\[0\] is over 4 MiB/);
    const half = { data: new Uint8Array(2.5 * 1024 * 1024), name: "half.png" };
    await assert.rejects(ai.run("b", { prompt: "x", images: [half, half] }), /^HostError: ctx.ai's files \(images made or bytes\) are 4 MiB in all at most: pass fewer, or a message's attachments$/);
    await assert.rejects(ai.run("b", { prompt: "x", images: [{ data: new Uint8Array(4 * 1024 * 1024), name: "edge.png" }] }), /^HostError: images\[0\] is over 4 MiB/);
    const quarter = { data: new Uint8Array(1024 * 1024), name: "quarter.png" };
    await assert.rejects(ai.run("b", { prompt: "x", images: [quarter, quarter, quarter, quarter] }), /^HostError: ctx.ai's files \(images made or bytes\) are 4 MiB in all/);
    await assert.rejects(ai.run("b", { images: [png] }), /^HostError: ctx.ai needs a prompt with its images, saying what to do with them \(or messages or audio\)$/);
    await assert.rejects(ai.run("b", { prompt: " ", images: [png] }), /needs a prompt with its images/);
    assert.equal(calls.length, asked);

    // camelRun's own words for images it won't take.
    replies.push({ status: 415, body: { error: "images[0] could not be fetched (404)", code: "FILE_UNREADABLE" } });
    await assert.rejects(ai.run("b", { prompt: "x", images: [png] }), /^HostError: The AI request was refused: images\[0\] could not be fetched \(404\)$/);
    // Without images, a refusal is a failure as before.
    replies.push({ status: 400, body: { error: "input is invalid", code: "INVALID_REQUEST" } });
    await assert.rejects(ai.run("b", { prompt: "x" }), /^HostError: The AI request failed; try again$/);
    // A used-up day (camelRun's end-user credit refusing it) refuses images as any request.
    replies.push({ status: 402, body: { error: "This end user has used today's allowance for bot:b", code: "END_USER_CREDIT" } });
    await assert.rejects(ai.run("b", { prompt: "x", images: [png] }), /This bot's owner has used today's AI budget/);
    assert.equal(calls.length, asked + 3);
  } finally { console.error = errors; }
});

test("a failed commit's reason: what the bot's writes ran into is code, losing the bot is host", () => {
  const failed = (code?: string) => Object.assign(new Error("x"), code ? { code } : {});
  assert.deepEqual(["quota", "timeout", "refused", "ERR_SQLITE_ERROR", "lost_claim", undefined].map(code => commitReason(failed(code))), ["code", "code", "code", "code", "host", "host"]);
});

test("model warnings: a model named for ctx.ai or a manifest agent is ignored, said without failing", () => {
  const warned = modelWarnings({ agents: { help: { instructions: "Help", model: "x/y" }, other: { instructions: "Other" } } }, {
    "bot.ts": "await ctx.ai({\n  prompt,\n  model: 'x',\n});",
    "lib/short.ts": "const model = 'x'; ctx.ai({ prompt, model })",
    "lib/plain.ts": "ctx.ai({ prompt: 'the model is fine' }); const model = 1;",
  });
  assert.deepEqual(warned, [
    "ctx.ai's model option (in bot.ts) is ignored: camel chooses the model every bot's AI runs on",
    "ctx.ai's model option (in lib/short.ts) is ignored: camel chooses the model every bot's AI runs on",
    "Agent \"help\"'s model is ignored: camel chooses the model every bot's AI runs on",
  ]);
  assert.deepEqual(modelWarnings(undefined, { "bot.ts": "ctx.ai({ prompt })" }), []);
});

test("camel-builder's daily limit says what it is and when it starts again, in hours from now", () => {
  const at = (hour: number, minute = 0) => Date.UTC(2026, 9, 13, hour, minute);
  assert.equal(resetsIn(at(19)), "in 5 hours");
  assert.equal(resetsIn(at(19, 1)), "in 5 hours");
  assert.equal(resetsIn(at(23, 30)), "in about an hour");
  assert.equal(resetsIn(at(0)), "in 24 hours");
  assert.equal(dailyBuilderLimit(2, at(19)), "camel-builder's own daily limit (separate from your bots' AI budget) is used up. It resets in 5 hours.");
  assert.equal(previewBudgetUsed(2, at(22)), "camel-builder's own daily limit (separate from your bots' AI budget), which pays for AI in previews, is used up. It resets in 2 hours.");
});
