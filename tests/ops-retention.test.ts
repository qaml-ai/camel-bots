// Bots' days in use and lives, kept for the team's retention figures (migrations/105_bot_days.sql; src/ops/activity.ts
// rollUpBots, and keepDeletedBot, which Bots.remove calls before a bot's events go), anonymized once a bot is deleted,
// and the retention tools that read them with builder_daily (src/ops/queries.ts actives and botCohorts, as
// src/ops/mcp.ts's tools answer them). Each test has its own schema. tests/api.test.ts deletes a real bot through the
// API and checks what stays.
import { deleteBotEventHistory } from "../src/ops/event-rollup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { BOT_ROLLUP_KEY, keepDeletedBot, rollUpBots } from "../src/ops/activity.ts";
import { opsTools } from "../src/ops/mcp.ts";
import type { Db } from "../src/db.ts";
import { lastTenth, testDatabase } from "./storage-helpers.ts";

/** The team's Discord user (OPS_MCP_USERS here); a pw_ account is the team's too. */
const TEAM = "300000000000000900";
const ANA = "300000000000000001";

/**
 * A fresh schema whose clock stands still at one moment, `now`, the last tenth of a second of a day (testDatabase's
 * `now`), with the times of clock(now), and its tools as the team's dashboard calls them (the input parsed as /ops/mcp
 * parses it). The rows, rollups, tools and the days a test expects all read that moment. On the database's clock, a
 * test running across midnight made its rows on one day and read them on the next.
 */
async function world() {
  const now = lastTenth();
  const { pool } = await testDatabase({ now });
  const db = pool();
  const tools = opsTools(db, [TEAM]);
  const tool = (name: string) => tools.find(entry => entry.name === name)!;
  const rows = async (name: string, args: Record<string, unknown> = {}) => (await tool(name).run(tool(name).input.parse(args))).rows as any[];
  return { db, tool, rows, now, ...clock(now) };
}

/**
 * Times for rows and checks, as of `now` (in SQL as `NOW`): `day(n)`, the UTC day `n` days back, in SQL, and `at(n)`
 * noon on it; `TODAY_AT`, a moment today (UTC) already past: a minute ago, or midnight just gone; `dayAgo(n)`, the UTC
 * day `n` days back, as the tools write it.
 */
function clock(now: Date) {
  const NOW = `'${now.toISOString()}'::timestamptz`;
  const day = (n: number) => `((${NOW} at time zone 'utc')::date - ${n})`;
  return {
    NOW, day,
    at: (n: number) => `((${day(n)} + time '12:00') at time zone 'utc')`,
    TODAY_AT: `greatest(${NOW} - interval '1 minute', (${NOW} at time zone 'utc')::date::timestamp at time zone 'utc')`,
    dayAgo: (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10),
  };
}

/** A bot event: `when` is SQL (at(n), TODAY_AT); acted and worked as Dispatcher.record writes them (null: from before). */
const event = (db: Db, bot: string, when: string, kind: string, fields: { ok?: boolean; acted?: boolean | null; worked?: boolean | null } = {}) =>
  db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, acted, worked, at) values ($1, 1, $2, $3, 5, 'n', $4, $5, ${when})`,
    [bot, kind, fields.ok ?? true, fields.acted === undefined ? true : fields.acted, fields.worked === undefined ? null : fields.worked]);

const botDays = async (db: Db) => (await db.query("select bot, owner, to_char(day, 'YYYY-MM-DD') as day from bot_days order by bot, day")).rows;
const lifetimes = async (db: Db) => (await db.query(`
  select bot, owner, created_at, first_live_at, deleted_at, deleted_at is not null as deleted from bot_lifetimes order by bot`)).rows;

/** A rollup as the watcher runs it, with the team (OPS_MCP_USERS) it removes deleted bots of; `now`: as of then. */
const roll = (db: Db, options: { maxDays?: number; signal?: AbortSignal; now?: Date } = {}) => rollUpBots(db, { team: [TEAM], ...options });
/** Rollups until every day back to the first event is read (each reads a month of days at most). */
async function rollUpAll(db: Db) {
  while (!(await roll(db)).caughtUp);
}

/** What Bots.remove does to the database once keepDeletedBot has run: its events, releases, versions and row go. */
async function deleteRows(db: Db, bot: string) {
  await deleteBotEventHistory(db, bot);
  for (const table of ["bot_releases", "bot_versions", "app_bots"]) await db.query(`delete from ${table} where bot = $1`, [bot]);
}

test("the bot rollup keeps bots' lives and days in use: used and quiet count; heard, failed, untracked and AI work don't; again, the same rows", async () => {
  // Its rows and every rollup as of one moment, the last tenth of a second of a day. As of the clock instead, a run
  // started at 23:59:57 UTC (2026-11-11) had the second rollup read its last minutes as two days, one each side of
  // midnight.
  const { db, now, NOW, at, TODAY_AT, dayAgo } = await world();
  const [R1, R2, R3, ORPHAN] = ["b0000000000000r01", "b0000000000000r02", "b0000000000000r03", "b0000000000000r09"];
  await db.query("insert into users (id, name) values ($1, 'Ana'), ($2, 'Teammate')", [ANA, TEAM]);
  // Ana's bot, made 12 days ago, live 10 days ago (and again 3 days ago); her draft, never published; the team's bot.
  await db.query(`insert into app_bots (bot, owner, created_at) values ($1, $4, ${at(12)}), ($2, $4, ${at(11)}), ($3, $5, ${at(11)})`, [R1, R2, R3, ANA, TEAM]);
  await db.query(`insert into bot_versions (bot, version, script, manifest, created_at) values
    ($1, 1, '', '{}', ${at(10)}), ($1, 2, '', '{}', ${at(3)}), ($2, 1, '', '{}', ${at(9)})`, [R1, R3]);
  // A command counts whatever it did (acted null: from before that was recorded); quiet work counts; the rest doesn't.
  await event(db, R1, at(9), "command", { acted: null });
  await event(db, R1, at(8), "message", { acted: false, worked: true });
  await event(db, R1, at(7), "message", { acted: false, worked: false });
  await event(db, R1, at(6), "message", { ok: false });
  await event(db, R1, at(5), "message", { acted: null });
  await event(db, R1, at(4), "agent");
  await event(db, R1, at(2), "interaction", { acted: false });
  await event(db, R1, TODAY_AT, "message");
  await event(db, R3, at(9), "command");
  // A bot with no app_bots row (scripts/release.ts's) has no owner to keep.
  await event(db, ORPHAN, at(9), "command");

  const first = await roll(db, { now });
  // Back to the first event, a UTC day at a time: from noon 9 days ago to now is 10 days.
  assert.deepEqual([first.kept, first.days, first.caughtUp, first.added], [3, 10, true, 5]);
  const days = [
    { bot: R1, owner: ANA, day: dayAgo(9) }, { bot: R1, owner: ANA, day: dayAgo(8) }, { bot: R1, owner: ANA, day: dayAgo(2) }, { bot: R1, owner: ANA, day: dayAgo(0) },
    { bot: R3, owner: TEAM, day: dayAgo(9) },
  ];
  assert.deepEqual(await botDays(db), days);
  const kept = await db.query(`select bot, owner, created_at = ${at(12)} or created_at = ${at(11)} as made, first_live_at, deleted_at from bot_lifetimes order by bot`);
  const live = async (bot: string) => (await db.query("select min(created_at) as at from bot_versions where bot = $1", [bot])).rows[0].at;
  assert.deepEqual(kept.rows, [
    { bot: R1, owner: ANA, made: true, first_live_at: await live(R1), deleted_at: null },
    { bot: R2, owner: ANA, made: true, first_live_at: null, deleted_at: null },
    { bot: R3, owner: TEAM, made: true, first_live_at: await live(R3), deleted_at: null },
  ]);
  const { rows: [state] } = await db.query("select value from ops_state where key = $1", [BOT_ROLLUP_KEY]);
  assert.equal(JSON.parse(state.value).at, first.through);

  // Again: the last minutes only, and nothing new.
  const again = await roll(db, { now });
  assert.deepEqual([again.kept, again.added, again.days, again.caughtUp], [0, 0, 1, true]);
  assert.deepEqual(await botDays(db), days);

  // The draft goes live: its first-live time is kept at the next rollup. An event written just before the last rollup
  // read past its time (its insert began then) is read by the next.
  await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{}')", [R2]);
  await event(db, R2, `${NOW} - interval '2 minutes'`, "command");
  await db.query("update ops_state set value = $2 where key = $1", [BOT_ROLLUP_KEY, JSON.stringify({ at: now.toISOString() })]);
  const published = await roll(db, { now });
  assert.deepEqual([published.kept, published.added], [1, 1]);
  assert.deepEqual((await lifetimes(db)).map(row => [row.bot, row.first_live_at !== null]), [[R1, true], [R2, true], [R3, true]]);
  const { rows: [r2Day] } = await db.query("select to_char((at at time zone 'utc')::date, 'YYYY-MM-DD') as day from bot_events where bot = $1", [R2]);
  assert.deepEqual((await botDays(db)).filter(row => row.bot === R2), [{ bot: R2, owner: ANA, day: r2Day.day }]);

  // Read again from the start, a few days a call: each call goes on from where the last got, to the same rows.
  await db.query("delete from bot_days");
  await db.query("delete from ops_state where key = $1", [BOT_ROLLUP_KEY]);
  const partial = await roll(db, { maxDays: 4, now });
  assert.deepEqual([partial.days, partial.caughtUp, partial.through], [4, false, new Date(`${dayAgo(5)}T00:00:00Z`).toISOString()]);
  assert.deepEqual(await botDays(db), [{ bot: R1, owner: ANA, day: dayAgo(9) }, { bot: R1, owner: ANA, day: dayAgo(8) }, { bot: R3, owner: TEAM, day: dayAgo(9) }]);
  assert.equal((await roll(db, { signal: AbortSignal.abort(), now })).days, 0, "stopped: no day read, its progress kept");
  assert.equal((await roll(db, { now })).caughtUp, true);
  assert.deepEqual(await botDays(db), [...days.slice(0, 4), { bot: R2, owner: ANA, day: r2Day.day }, days[4]]);

  // A kept bot whose app_bots row went another way than Bots.remove (its making failed) is marked deleted, and
  // anonymized in the same round: its day stays, under a random id with no owner.
  await deleteRows(db, R2);
  assert.equal((await roll(db, { now })).anonymized, 1);
  const kept2 = await lifetimes(db);
  assert.deepEqual(kept2.map(row => [row.bot.startsWith("gone_") ? "gone" : row.bot, row.owner, row.deleted]), [[R1, ANA, false], [R3, TEAM, false], ["gone", null, true]]);
  assert.deepEqual((await botDays(db)).filter(row => row.owner === null), [{ bot: kept2[2].bot, owner: null, day: r2Day.day }]);
  assert.ok(!JSON.stringify([await botDays(db), kept2]).includes(R2));
});

test("a deleted bot's days stay, those no rollup read yet too; the next rollup anonymizes them, and removes the team's", async () => {
  const { db, rows, now, day, at, TODAY_AT, dayAgo } = await world();
  const DEE = "300000000000000002", REVIEWER = "pw_retention000001";
  const [GONE, KEPT, QUICK, TEAMS, REVIEWED] = ["b0000000000000g01", "b0000000000000g02", "b0000000000000g03", "b0000000000000g04", "b0000000000000g05"];
  await db.query("insert into users (id, name) values ($1, 'Ana'), ($2, 'Dee'), ($3, 'Teammate'), ($4, 'Reviewer')", [ANA, DEE, TEAM, REVIEWER]);
  // Dee's bot and Ana's, both live 15 days ago; Ana's is never used nor deleted.
  await db.query(`insert into app_bots (bot, owner, created_at) values ($1, $3, ${at(20)}), ($2, $4, ${at(20)})`, [GONE, KEPT, DEE, ANA]);
  await db.query(`insert into bot_versions (bot, version, script, manifest, created_at) values ($1, 1, '', '{}', ${at(15)}), ($2, 1, '', '{}', ${at(15)})`, [GONE, KEPT]);
  await event(db, GONE, at(14), "command");
  await event(db, GONE, at(13), "message", { acted: false, worked: false });
  await roll(db);
  // Used again since that rollup, and quietly too, then deleted before the next: kept with its id and owner till then.
  await event(db, GONE, TODAY_AT, "message", { acted: false, worked: true });
  await event(db, GONE, at(1), "command");
  const firstLive = (await db.query("select created_at from bot_versions where bot = $1", [GONE])).rows[0].created_at as Date;
  await keepDeletedBot(db, GONE);
  await deleteRows(db, GONE);
  assert.deepEqual((await botDays(db)).filter(row => row.bot === GONE).map(row => [row.owner, row.day]), [[DEE, dayAgo(14)], [DEE, dayAgo(1)], [DEE, dayAgo(0)]]);
  const gone = (await lifetimes(db)).find(row => row.bot === GONE);
  assert.deepEqual([gone.owner, gone.first_live_at, gone.deleted], [DEE, firstLive, true]);
  // Deleting again (a delete that failed after this step) keeps the same.
  await keepDeletedBot(db, GONE);
  assert.deepEqual((await botDays(db)).filter(row => row.bot === GONE).map(row => row.day), [dayAgo(14), dayAgo(1), dayAgo(0)]);
  // Made and deleted between two rollups, Dee's and the team's (an OPS_MCP_USERS member's, and an operator-made
  // account's): their rows are made from app_bots and bot_versions then.
  for (const [bot, owner] of [[QUICK, DEE], [TEAMS, TEAM], [REVIEWED, REVIEWER]]) {
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
    await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{}')", [bot]);
    await event(db, bot, TODAY_AT, "command");
    await keepDeletedBot(db, bot);
    await deleteRows(db, bot);
  }
  assert.deepEqual((await lifetimes(db)).filter(row => row.bot === QUICK).map(row => [row.owner, row.first_live_at !== null, row.deleted]), [[DEE, true, true]]);
  assert.deepEqual((await botDays(db)).filter(row => row.bot === QUICK).map(row => row.day), [dayAgo(0)]);

  // A day of a bot gone with no life kept (made after a round and deleted before the next by a node from before this
  // release, without keepDeletedBot): nothing to keep it by.
  await db.query(`insert into bot_days (bot, owner, day) values ('b0000000000000g06', $1, ${day(0)})`, [DEE]);

  // The next rollup: Dee's two under random ids with no owner, their times cut to the UTC day; the team's gone, and the
  // day of the one never kept.
  const rollup = await roll(db);
  assert.deepEqual([rollup.anonymized, rollup.removed], [2, 3]);
  const days = await botDays(db), lives = await lifetimes(db);
  const text = JSON.stringify([days, lives]);
  for (const id of [GONE, QUICK, TEAMS, REVIEWED, "b0000000000000g06", DEE, TEAM, REVIEWER]) assert.ok(!text.includes(id), `${id} is still in a row`);
  assert.deepEqual(lives.filter(row => row.owner !== null).map(row => [row.bot, row.owner]), [[KEPT, ANA]]);
  const anonymous = lives.filter(row => row.owner === null);
  assert.equal(anonymous.length, 2);
  for (const row of anonymous) {
    assert.match(row.bot, /^gone_[0-9a-f]{16}$/);
    assert.equal(row.deleted, true);
    for (const time of [row.created_at, row.first_live_at, row.deleted_at]) assert.equal((time as Date).toISOString().slice(10), "T00:00:00.000Z");
  }
  const anonymousOf = (live: Date) => anonymous.find(row => row.first_live_at.toISOString().slice(0, 10) === live.toISOString().slice(0, 10))!;
  const [goneNow, quickNow] = [anonymousOf(firstLive), anonymousOf(now)];
  assert.notEqual(goneNow.bot, quickNow.bot);
  assert.deepEqual(days.filter(row => row.bot === goneNow.bot).map(row => [row.owner, row.day]), [[null, dayAgo(14)], [null, dayAgo(1)], [null, dayAgo(0)]]);
  assert.deepEqual(days.filter(row => row.bot === quickNow.bot).map(row => [row.owner, row.day]), [[null, dayAgo(0)]]);

  // Again: nothing to do, the same rows. Dee's account deleted: the anonymized rows stay (they have no owner).
  assert.deepEqual(await roll(db).then(again => [again.anonymized, again.removed]), [0, 0]);
  assert.deepEqual([await botDays(db), await lifetimes(db)], [days, lives]);
  await db.query("delete from users where id = $1", [DEE]);
  assert.deepEqual([await botDays(db), await lifetimes(db)], [days, lives]);

  // Both still count where they were used: actives and bot_cohorts read the days kept, an owner-less one as outside.
  const today = (await rows("actives", { days: 1 }))[0];
  assert.deepEqual([today.bots, today.bots_7d, today.bots_30d], [2, 2, 2], "the two deleted bots used today and yesterday; the kept one only 15 days back");
  const fifteen = (await rows("actives", { days: 15 })).find(entry => entry.day === dayAgo(14));
  assert.equal(fifteen.bots, 1);
  const weekOf = (n: number) => {
    const date = new Date(now.getTime() - n * 86_400_000);
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    return date.toISOString().slice(0, 10);
  };
  const cohorts = await rows("bot_cohorts", { weeks: 4 });
  assert.equal(cohorts.find(entry => entry.cohort === weekOf(15) && entry.week === 0).size, 2, "the deleted bot is still one of its go-live week's");
  assert.equal(cohorts.find(entry => entry.cohort === weekOf(0) && entry.week === 0)?.size, 1, "the one made and deleted today too, not the team's");
});

test("actives: per UTC day, who was active that day and in the 7 and 30 days ending it, and of the 7 days' ones who is new, returning or back, and who was lost", async () => {
  const { db, tool, rows, day, at, TODAY_AT, dayAgo } = await world();
  const people = ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9"].map((name, index) => ({ name, id: `30000000000000010${index}` }));
  const id = (name: string) => people.find(person => person.name === name)!.id;
  await db.query("insert into users (id, name) select unnest($1::text[]), unnest($2::text[])", [people.map(person => person.id), people.map(person => person.name)]);
  await db.query("insert into users (id, name) values ($1, 'Teammate'), ('pw_retention000000', 'Reviewer'), ($2, 'Ana')", [TEAM, ANA]);
  // builder_daily, a source a row: the first row of a 90-day read is 89 days back, its 7 days 95 to 89 back, the 7
  // before 102 to 96, its 30 days 118 to 89. P1 messaged 100 and 92 days back (returning there); P2 110 (in its 30 days
  // alone); P3 98 (lost); P4 200 and 90 (back); P5 89, their first (new). Today's 7 days are 6 to 0 back and the 7 before
  // 13 to 7: P6 messaged 8, 1 and 0 back (two sources today: once); P7 3 (new); P8 10 (lost); P9 37 and 29 (the 30-day
  // read's first row: returning; today, in its 30 days). The team's accounts messaged on those days too, and count nowhere.
  const sent: Array<[string, number, string]> = [
    ["P1", 100, "web"], ["P1", 92, "dm"], ["P2", 110, "web"], ["P3", 98, "history"], ["P4", 200, "history"], ["P4", 90, "web"], ["P5", 89, "mcp"],
    ["P6", 8, "web"], ["P6", 1, "web"], ["P6", 0, "web"], ["P6", 0, "dm"], ["P7", 3, "web"], ["P8", 10, "web"], ["P9", 37, "web"], ["P9", 29, "web"],
  ];
  for (const [name, n, source] of sent) await db.query(`insert into builder_daily (owner, day, source, messages) values ($1, ${day(n)}, $2, 1)`, [id(name), source]);
  for (const n of [89, 92, 0, 3]) {
    await db.query(`insert into builder_daily (owner, day, source, messages) values ($1, ${day(n)}, 'web', 2), ('pw_retention000000', ${day(n)}, 'web', 1)`, [TEAM]);
  }

  // Bots, by their events: B1 used 20, 12 and 0 days back (returning today); B2 3 (new), and today after the last
  // rollup; B3 9 and 1, then deleted (returning); B6 40 and 2 (back); B7 11 (lost); B5 only heard and failed today
  // (not in use); the team's B4 today (counts nowhere).
  const bots = { B1: "b0000000000000a01", B2: "b0000000000000a02", B3: "b0000000000000a03", B4: "b0000000000000a04", B5: "b0000000000000a05", B6: "b0000000000000a06", B7: "b0000000000000a07" };
  await db.query(`insert into app_bots (bot, owner, created_at) select unnest($1::text[]), $2, ${at(60)}`, [Object.values(bots).filter(bot => bot !== bots.B4), ANA]);
  await db.query(`insert into app_bots (bot, owner, created_at) values ($1, $2, ${at(60)})`, [bots.B4, TEAM]);
  for (const n of [20, 12]) await event(db, bots.B1, at(n), "command");
  await event(db, bots.B1, TODAY_AT, "message");
  await event(db, bots.B2, at(3), "schedule", { acted: false, worked: true });
  for (const n of [9, 1]) await event(db, bots.B3, at(n), "interaction");
  await event(db, bots.B4, TODAY_AT, "command");
  await event(db, bots.B5, TODAY_AT, "message", { acted: false, worked: false });
  await event(db, bots.B5, TODAY_AT, "command", { ok: false });
  for (const n of [40, 2]) await event(db, bots.B6, at(n), "command");
  await event(db, bots.B7, at(11), "reaction");
  await rollUpAll(db);
  await keepDeletedBot(db, bots.B3);
  await deleteRows(db, bots.B3);
  assert.equal((await roll(db)).anonymized, 1, "B3, from here on under a random id");
  await event(db, bots.B2, TODAY_AT, "command");
  assert.equal((await db.query(`select count(*)::int as n from bot_days where bot = $1 and day = ${day(0)}`, [bots.B2])).rows[0].n, 0, "B2's use today is in no rollup yet");

  const fields = ["", "_7d", "_30d", "_new", "_returning", "_back", "_lost"];
  const of = (row: any, kind: "builders" | "bots") => Object.fromEntries(fields.map(field => [field.slice(1) || "day", row[`${kind}${field}`]]));
  const ninety = await rows("actives", { days: 90 });
  assert.deepEqual([ninety.length, ninety[0].day, ninety.at(-1).day], [90, dayAgo(89), dayAgo(0)]);
  assert.deepEqual(Object.keys(ninety[0]), ["day", ...["builders", "bots"].flatMap(kind => fields.map(field => `${kind}${field}`))]);
  // The first row reads back past itself: 30 days, and the 7 before its 7.
  assert.deepEqual(of(ninety[0], "builders"), { day: 1, "7d": 3, "30d": 5, new: 1, returning: 1, back: 1, lost: 1 });
  assert.deepEqual(of(ninety.at(-1), "builders"), { day: 1, "7d": 2, "30d": 4, new: 1, returning: 1, back: 0, lost: 1 });
  // Today: B1 and B2 (read from today's events, no rollup yet); in 7 days B1, B2, B3 (deleted) and B6; in 30 B7 too.
  assert.deepEqual(of(ninety.at(-1), "bots"), { day: 2, "7d": 4, "30d": 5, new: 1, returning: 2, back: 1, lost: 1 });
  for (const row of ninety) {
    for (const kind of ["builders", "bots"] as const) {
      const n = of(row, kind);
      assert.equal(n.new + n.returning + n.back, n["7d"], `${kind} ${row.day}: new + returning + back`);
      assert.ok(n.day <= n["7d"] && n["7d"] <= n["30d"], `${kind} ${row.day}`);
    }
  }
  // The same day reads the same from a shorter read: its windows reach back past its first row.
  const thirty = await rows("actives", { days: 30 });
  assert.deepEqual(thirty, ninety.slice(-30));
  assert.deepEqual(of(thirty[0], "builders"), { day: 1, "7d": 1, "30d": 1, new: 0, returning: 1, back: 0, lost: 0 }, "P9, 29 days back");
  assert.deepEqual(await rows("actives", { days: 1 }), ninety.slice(-1));
  assert.equal((await rows("actives")).length, 30, "30 days by default");

  // builders is daily's builders_active, day by day; bots its bots_active but for the deleted bot, whose events are gone.
  const daily = await rows("daily", { days: 90 });
  assert.deepEqual(ninety.map(row => row.builders), daily.map(row => row.builders_active));
  assert.deepEqual(ninety.map((row, index) => row.bots - daily[index].bots_active), ninety.map(row => (row.day === dayAgo(9) || row.day === dayAgo(1) ? 1 : 0)));

  for (const days of [0, 91, 1.5]) assert.equal(tool("actives").input.safeParse({ days }).success, false, String(days));
});

test("bot_cohorts: outside bots by the UTC week they went live, and how many were in use each week since; never used, deleted, minimum, complete", async () => {
  const { db, tool, rows, now, NOW, TODAY_AT } = await world();
  await db.query("insert into users (id, name) values ($1, 'Ana'), ($2, 'Teammate')", [ANA, TEAM]);
  // Mondays (UTC) n days before this week's, in SQL, and as the tools write them; today's day of the week (0: Monday).
  const monday = (n: number) => `(date_trunc('week', (${NOW} at time zone 'utc')::date::timestamp)::date - ${n})`;
  const noon = (n: number, plus = 0) => `((${monday(n)} + ${plus} + time '12:00') at time zone 'utc')`;
  const weekday = (now.getUTCDay() + 6) % 7;
  const [weeks21, weeks7, weeks0] = (await db.query(`select to_char(${monday(21)}, 'YYYY-MM-DD') as a, to_char(${monday(7)}, 'YYYY-MM-DD') as b, to_char(${monday(0)}, 'YYYY-MM-DD') as c`)).rows
    .map(row => [row.a, row.b, row.c])[0];
  const bot = (name: string) => `b0000000000000${name}`;
  const make = async (name: string, owner: string, live: string | null) => {
    await db.query(`insert into app_bots (bot, owner, created_at) values ($1, $2, ${noon(28)})`, [bot(name), owner]);
    if (live) await db.query(`insert into bot_versions (bot, version, script, manifest, created_at) values ($1, 1, '', '{}', ${live})`, [bot(name)]);
  };
  // Three weeks back, on its Monday: A1 goes live and is used in its weeks 0 and 1; A2 is never used; A3 is used in its
  // weeks 0 and 2, then deleted; the team's T1 is used too (in no cohort). Last week: B1 on its Monday, used in its
  // week 0 and today (its week 1, after the last rollup); B2 on its Sunday, used that day. Today: C1, never used. D1
  // never goes live (in no cohort).
  await make("ca1", ANA, noon(21));
  await make("ca2", ANA, noon(21));
  await make("ca3", ANA, noon(21));
  await make("ct1", TEAM, noon(21));
  await make("cb1", ANA, noon(7));
  await make("cb2", ANA, noon(7, 6));
  await make("cc1", ANA, TODAY_AT);
  await make("cd1", ANA, null);
  await event(db, bot("ca1"), noon(21), "command");
  await event(db, bot("ca1"), noon(21, 9), "message");
  await event(db, bot("ca3"), noon(21, 1), "message", { acted: false, worked: true });
  await event(db, bot("ca3"), noon(21, 15), "command");
  await event(db, bot("ct1"), noon(21), "command");
  await event(db, bot("cb1"), noon(7, 1), "command");
  await event(db, bot("cb2"), noon(7, 6), "command");
  // Heard only, and failed: no use.
  await event(db, bot("cc1"), TODAY_AT, "message", { acted: false, worked: false });
  await event(db, bot("cc1"), TODAY_AT, "command", { ok: false });
  await keepDeletedBot(db, bot("ca3"));
  await deleteRows(db, bot("ca3"));
  await roll(db);
  assert.deepEqual((await db.query("select count(*) filter (where bot = $1)::int as old, count(*) filter (where owner is null)::int as anonymous from bot_lifetimes", [bot("ca3")])).rows[0],
    { old: 0, anonymous: 1 }, "A3, anonymized");
  await event(db, bot("cb1"), TODAY_AT, "command");
  // What bots did was recorded from the day after 065 was applied (063 the day before): ten days after that Monday.
  await db.query(`update schema_migrations set applied_at = (${monday(21)} + 9 + time '08:00') at time zone 'utc' where name = '063_bot_event_acted.sql'`);
  await db.query(`update schema_migrations set applied_at = (${monday(21)} + 10 + time '08:00') at time zone 'utc' where name = '065_bot_event_worked.sql'`);

  const cells = await rows("bot_cohorts", { weeks: 4 });
  assert.deepEqual(Object.keys(cells[0]), ["cohort", "size", "week", "reached", "active", "complete", "minimum"]);
  const of = (cohort: string) => cells.filter(entry => entry.cohort === cohort).map(entry => [entry.size, entry.week, entry.reached, entry.active, entry.complete, entry.minimum]);
  assert.deepEqual(of(weeks21), [[3, 0, 3, 2, true, true], [3, 1, 3, 1, true, true], [3, 2, 3, 1, true, false], [3, 3, 3, 0, false, false]],
    "week 0 isn't all of them; the deleted bot counts; a week reaching back to the day 065 was applied is a minimum; this week isn't over");
  // B2 went live on Sunday: its week 1 begins this Sunday.
  const sunday = weekday === 6;
  assert.deepEqual(of(weeks7), [[2, 0, 2, 2, sunday, false], [2, 1, sunday ? 2 : 1, 1, false, false]]);
  assert.deepEqual(of(weeks0), [[1, 0, 1, 0, false, false]]);
  assert.deepEqual(cells.map(entry => entry.cohort), [...cells.map(entry => entry.cohort)].sort(), "oldest first");
  // 12 weeks by default; one: this week's go-live bots alone.
  assert.deepEqual(await rows("bot_cohorts"), cells);
  assert.deepEqual((await rows("bot_cohorts", { weeks: 1 })).map(entry => entry.cohort), [weeks0]);
  for (const weeks of [0, 13]) assert.equal(tool("bot_cohorts").input.safeParse({ weeks }).success, false, String(weeks));
});
