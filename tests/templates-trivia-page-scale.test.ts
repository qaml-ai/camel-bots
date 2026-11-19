// The trivia dashboard in a server of 5,000 players. Long names and questions put JSON escaping on the page budget.
// Check each list against the fixture, keep a second server with overlapping ids, and time every page read.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { bank, fromRow, toAsk, type Question } from "../templates/lib/trivia/questions.ts";
import { periodsAt } from "../templates/lib/trivia/store.ts";
import { IDS, TemplateRig } from "./template-harness.ts";
import { ADA, BO, CHANNELS, DAY, HOUR, PLAYERS, ZONE, seed, seedOther } from "./templates-trivia-page-seed.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const options = { skip, timeout: 300_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
/**
 * This server's 25 channels share its server-wide permissions. The test host normally knows only its own channels.
 */
const memberPermissions = RecordingDiscordHost.prototype.memberPermissions;
RecordingDiscordHost.prototype.memberPermissions = function (guild, user) { return memberPermissions.call(this, guild, user, null); };
test.after(() => { RecordingDiscordHost.prototype.memberPermissions = memberPermissions; });
const A = IDS.guildA, B = IDS.guildB;
const PEOPLE = 5_000, OWN = 500, REPORTS = 300, CHANNEL_COUNT = 25, PER_ROUND = 50;
const firstIds = [ADA.id, BO.id, ...PLAYERS.map(([id]) => id)];
const idOf = (i: number) => firstIds[i] ?? String(600000000000000000n + BigInt(i));
const sequence = <T>(count: number, f: (i: number) => T) => Array.from({ length: count }, (_, i) => f(i));
const escaped = (length: number, prefix = "") => prefix.padEnd(length, '"\\');

function playerName(guild: string, i: number) {
  if (guild === B) return escaped(32, `Guild B ${i} `);
  if (i === PER_ROUND - 1) return escaped(32, "Club A winner ");
  if (i % 4 === 0) return "🌋".repeat(16);
  if (i % 11 === 0) return escaped(32, `Club A 50%_ ${i} `);
  if (i % 13 === 0) return escaped(32, `Club A 50%x ${i} `);
  if (i % 17 === 0) return escaped(32, `Club A 50x_ ${i} `);
  return escaped(32);
}

function players(guild: string) {
  return sequence(guild === A ? PEOPLE : 300, i => {
    // Different orders, with ties, so a period cannot accidentally use all-time scores or another period's rows.
    const extra = guild === A ? 0 : 5_000;
    return { id: idOf(i), name: playerName(guild, i), all: 4 * extra + 20_000 + Math.floor(i / 7),
      week: extra + 1 + (i % 871), last: extra + 877 - (i % 877), month: extra + 2_000 + (i * 37) % 1_237 };
  });
}
type Player = ReturnType<typeof players>[number];
type When = "all" | "week" | "last" | "month";
const whens: When[] = ["all", "week", "last", "month"];

function insertPlayers(rig: TemplateRig, guild: string, people: Player[], now: number) {
  const json = JSON.stringify(people);
  rig.execIn(guild, `insert into trivia_scores (guild_id, user_id, name, points)
    select ?, json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.all') from json_each(?) where true
    on conflict (guild_id, user_id) do update set name = excluded.name, points = excluded.points`, guild, json);
  const zone = guild === A ? ZONE : "UTC", { week, month } = periodsAt(now, zone);
  const last = periodsAt(now - 7 * DAY, zone).week;
  for (const [field, period] of [["week", week], ["last", last], ["month", month]] as const) {
    rig.execIn(guild, `insert or replace into trivia_periods (guild_id, user_id, period, points)
      select ?, json_extract(value, '$.id'), ?, json_extract(value, '$.${field}') from json_each(?)`, guild, period, json);
  }
}

function ownQuestions() {
  return sequence(OWN, i => {
    const id = i + 1;
    const q = id === 1 ? escaped(300) : escaped(300, id % 17 === 0 ? `Club A 50%_ ${id}?` : `${id}?`);
    const a = id === 1 ? escaped(80) : escaped(80, id % 19 === 0 ? "Survey" : "Yes");
    const typed = id % 11 === 0;
    return { id, key: `q:${id}`, q, a, cat: escaped(40), also: sequence(10, n => escaped(80, `also ${n}`)),
      wrong: typed ? [] : sequence(3, n => escaped(80, `no ${n}`)), kind: typed ? "typed" : "any", d: "m", why: "" } satisfies Question & { id: number };
  });
}
type Own = ReturnType<typeof ownQuestions>[number];

function insertQuestions(rig: TemplateRig, questions: Own[], now: number) {
  rig.exec(`insert or replace into trivia_questions (guild_id, id, source, question, answer, category, also, wrong, kind, difficulty, added_by, at)
    select ?, value->>'id', 'own', value->>'q', value->>'a', value->>'cat', value->'also', value->'wrong', value->>'kind', 'm', ?, ? from json_each(?)`,
    A, ADA.id, now, JSON.stringify(questions));
  rig.exec("update trivia_ids set last = ? where guild_id = ?", OWN, A);
  // The hundred AI keys in the reports each have a matching cache row.
  rig.exec(`insert or replace into trivia_questions (guild_id, id, source, topic, language, question, answer, wrong, kind, difficulty, added_by, at)
    select '', id, 'ai', 'club a volcanoes', 'English', substr('Club A cached ' || id || ' ' || question, 1, 250), ?,
      json_array(?, ?, ?), 'any', 'm', 'ai', ? from trivia_questions where guild_id = ? and id <= 100`,
    escaped(60, "Basalt"), escaped(60, "one"), escaped(60, "two"), escaped(60, "three"), now, A);
}

function insertReports(rig: TemplateRig, now: number) {
  const builtIn = bank().slice(0, 100).map(item => item.key);
  const keys = [...sequence(100, i => `q:${i + 1}`), ...builtIn, ...sequence(100, i => `a:${i + 1}`)];
  const reports = keys.map((key, i) => ({ key, benched: i % 100 < 50, at: now - i * 60_000 }));
  rig.exec("delete from trivia_reports where guild_id = ?", A);
  rig.exec("delete from trivia_benched where guild_id = ?", A);
  rig.exec(`insert into trivia_reports (guild_id, qkey, user_id, at)
    select ?, r.value->>'key', u.value, r.value->>'at' from json_each(?) r
      join json_each(?) u on u.key = 0 or r.value->>'benched' = 1`, A, JSON.stringify(reports), JSON.stringify([idOf(2), idOf(3)]));
  rig.exec(`insert into trivia_benched (guild_id, qkey, state)
    select ?, value->>'key', 'benched' from json_each(?) where value->>'benched' = 1`, A, JSON.stringify(reports));
  return reports.sort((a, b) => Number(b.benched) - Number(a.benched) || b.at - a.at);
}

function insertDays(rig: TemplateRig, questions: Own[]) {
  const snaps = questions.slice(0, 30).map(item => toAsk(item, item.kind === "typed"));
  rig.exec(`update trivia_daily set qkey = 'q:' || day, snap = json_extract(?, '$[' || (day - 1) || ']')
    where guild_id = ?`, JSON.stringify(snaps), A);
  // Five days per statement leaves room under the database's deadline.
  for (let day = 1; day <= 30; day += 5) {
    rig.exec(`insert or replace into trivia_daily_answers (guild_id, day, user_id, correct, at)
      select d.guild_id, d.day, p.user_id, d.day % 4 <> 0, d.posted_at + 60000 from trivia_daily d
      join trivia_scores p on p.guild_id = d.guild_id where d.guild_id = ? and d.day between ? and ?`, A, day, day + 4);
  }
}

function insertRounds(rig: TemplateRig, people: Player[], now: number) {
  const seededChannels = [CHANNELS.general, CHANNELS.night, CHANNELS.movies, CHANNELS.staff, CHANNELS.offTopic];
  const channels = sequence(CHANNEL_COUNT, i => seededChannels[i] ?? String(200000000000000100n + BigInt(i)));
  const json = JSON.stringify(channels);
  // The most recent round replaces the previous one in each of the five seeded channels.
  for (const table of ["trivia_answers", "trivia_round_questions"]) {
    rig.exec(`delete from ${table} where guild_id = ? and channel_id in (select value from json_each(?))`, A, json);
  }
  rig.exec(`insert or replace into trivia_rounds (guild_id, channel_id, round_id, started_by, starter_name, mode, source, category, topic, difficulty, want, total, n, state, asked_at, due_at)
    select ?, value, 'round' || key, ?, ?, 'buttons', 'ai', 'mixed', ?, 'mixed', 3, 3, 3, 'done', ? - key * 60000, 0 from json_each(?)`,
    A, ADA.id, escaped(32), escaped(100, "Club A volcanoes "), now - HOUR, json);
  const cached = rig.query<Parameters<typeof fromRow>[0]>("select * from trivia_questions where guild_id = '' and source = 'ai' order by id limit 3");
  const snaps = cached.map(row => toAsk(fromRow(row), false));
  rig.exec(`insert into trivia_round_questions (guild_id, channel_id, n, qkey, snap, asked_at, closes_at, time_ms, revealed)
    select r.guild_id, r.channel_id, s.key+1, s.value->>'key', s.value, r.asked_at-(2-s.key)*30000, r.asked_at-(2-s.key)*30000+20000, 20000, 1
    from trivia_rounds r cross join json_each(?) s where r.guild_id = ? and r.channel_id in (select value from json_each(?))`, JSON.stringify(snaps), A, json);
  rig.exec(`insert into trivia_answers (guild_id, channel_id, n, user_id, name, pick, correct, at, points, awarded)
    select q.guild_id, q.channel_id, q.n, u.value->>'id', u.value->>'name', q.snap->>'right', 1, q.asked_at + 1000, 100 + u.key, 1
    from trivia_round_questions q cross join json_each(?) u
    where q.guild_id = ? and q.channel_id in (select value from json_each(?))`, JSON.stringify(people.slice(0, PER_ROUND)), A, json);
  return channels;
}

async function buildWorld() {
  const { files, modules } = await assembleTemplate(["trivia"]);
  files["bot.ts"] = botTs(modules, true, "server");
  const rig = await TemplateRig.start(files, pool);
  try {
    const now = Date.now();
    await seed(rig, now);
    await seedOther(rig, now);
    const a = players(A), b = players(B), questions = ownQuestions();
    insertPlayers(rig, A, a, now);
    insertPlayers(rig, B, b, now);
    insertQuestions(rig, questions, now);
    const reported = insertReports(rig, now);
    insertDays(rig, questions);
    const channels = insertRounds(rig, a, now);
    return { rig, a, b, questions, reported, channels };
  } catch (error) { rig.close(); throw error; }
}

let world: ReturnType<typeof buildWorld> | undefined;
const seeded = () => world ??= buildWorld();
type Args = Record<string, string | number>;
type Handler = "trivia_board" | "trivia_questions" | "trivia_me" | "trivia_admin";
type Read = { handler: Handler; guild: string; args: Args; ms: number; characters: number };
const slowest = new Map<Handler, Read>();
test.after(async () => {
  try {
    if (world) {
      console.log(JSON.stringify({ slowest: [...slowest.values()] }));
      (await world).rig.close();
    }
  } finally { await pool.close(); }
});

async function read<T>(rig: TemplateRig, guild: string, handler: Handler, args: Args): Promise<T> {
  // Read as the same person in both guilds, including the private daily history.
  const started = performance.now();
  const run = await rig.page("data", handler, args, { user: ADA, guild, rights: "manager" });
  const ms = performance.now() - started, at = `${handler} ${JSON.stringify(args)} in ${guild}`;
  assert.equal(run.outcome.ok, true, `${at}: ${run.outcome.reason}: ${run.outcome.error}`);
  const json = JSON.stringify(run.outcome.result), characters = json.length;
  if (ms > (slowest.get(handler)?.ms ?? -1)) slowest.set(handler, { handler, guild, args, ms, characters });
  assert.ok(ms < 5_000, `${at}: ${ms} ms`);
  assert.ok(characters < 64_000 && characters <= PAGE_LIMITS.resultCharacters, `${at}: ${characters} characters`);
  assert.doesNotMatch(json, guild === A ? /guild b/i : /club a/i, at);
  return run.outcome.result as T;
}

type Row = { id: string; [key: string]: unknown };
type List = { total: number; rows: Row[] };

/** Compare whole pages to our ordered ids, then request the biggest result again with a limit the page can't send. */
async function pages(rig: TemplateRig, guild: string, handler: Handler, args: Args, limit: number, ids: string[],
  which: "every" | number, check?: (row: Row, index: number) => void) {
  const last = Math.max(1, Math.ceil(ids.length / limit));
  const numbers = which === "every" ? sequence(last + 1, i => i + 1) : [...new Set([1, Math.ceil(last / 2), last, last + 1, which])];
  let largest: { list: List; page: number; chars: number } | undefined;
  for (const page of numbers) {
    const list = await read<List>(rig, guild, handler, { ...args, page, limit }), start = (page - 1) * limit;
    const at = `${handler} ${JSON.stringify(args)} page ${page}`;
    assert.equal(list.total, ids.length, at);
    assert.deepEqual(list.rows.map(row => row.id), ids.slice(start, start + limit), at);
    list.rows.forEach((row, i) => check?.(row, start + i));
    const chars = JSON.stringify(list).length;
    if (!largest || chars > largest.chars) largest = { list, page, chars };
  }
  assert.ok(largest);
  const clamped = await read<List>(rig, guild, handler, { ...args, page: largest.page, limit: 200 });
  assert.deepEqual(clamped, largest.list, `${handler} holds limit 200 to ${limit}`);
}

function board(people: Player[], when: When, q: string) {
  const order = (period: When) => [...people].sort((a, b) => b[period] - a[period] || a.id.localeCompare(b.id));
  const total = people.length.toLocaleString("en-US");
  const lines = (period: When) => new Map(order(period).map((p, i) => [p.id, `#${(i + 1).toLocaleString("en-US")} of ${total} players`]));
  const week = lines("week"), month = lines("month"), all = lines("all");
  return order(when)
    .map(({ id, name, ...scores }, i) => ({ id, user_id: id, name, row_name: id === ADA.id ? `${name} (you)` : name,
      points: scores[when], place: i + 1, place_label: `#${(i + 1).toLocaleString("en-US")}`,
      week_points: scores.week, week_line: week.get(id), month_points: scores.month, month_line: month.get(id), all_points: scores.all, all_line: all.get(id),
      avatar: `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(id) >> 22n) % 6n)}.png` }))
    .filter(row => row.name.toLowerCase().includes(q.toLowerCase()));
}

async function boardPages(rig: TemplateRig, guild: string, people: Player[], when: When, q = "") {
  const expected = board(people, when, q);
  let biggest = 1, chars = 0;
  for (let offset = 0; offset < expected.length; offset += 50) {
    const size = JSON.stringify(expected.slice(offset, offset + 50)).length;
    if (size > chars) { biggest = offset / 50 + 1; chars = size; }
  }
  await pages(rig, guild, "trivia_board", { view: "board", when, q }, 50, expected.map(row => row.id), biggest,
    (row, i) => assert.deepEqual(row, expected[i]));
}

test("Five thousand players rank and page independently for this week, last week, this month and all time.", options, async () => {
  const { rig, a } = await seeded();
  for (const when of whens) await boardPages(rig, A, a, when);
});

test("A name search keeps places on the full board and treats percent, underscore and backslash literally.", options, async () => {
  const { rig, a } = await seeded();
  for (const q of ["cLuB a", "50%_", "\\", "🌋", "Guild B"]) await boardPages(rig, A, a, "week", q);
});

test("The 500 own questions page by number through all, benched and typed questions at their largest field lengths.", options, async () => {
  const { rig, questions, reported } = await seeded();
  const benched = new Set(reported.filter(item => item.benched).map(item => item.key));
  for (const show of ["all", "typed", "benched"]) {
    const found = questions.filter(item => show === "all" || (show === "typed" ? item.kind === "typed" : benched.has(item.key)));
    await pages(rig, A, "trivia_questions", { view: "own", show }, 10, found.map(item => String(item.id)), "every", (row, i) => {
      const item = found[i]!;
      assert.deepEqual([row.question, row.answer, row.category, row.also, row.wrong], [item.q, item.a, item.cat, item.also, item.wrong]);
    });
  }
  for (const q of ["50%_", "sURvey", "Guild B"]) {
    const found = questions.filter(item => [item.q, item.a].some(value => value.toLowerCase().includes(q.toLowerCase())));
    await pages(rig, A, "trivia_questions", { view: "own", q }, 10, found.map(item => String(item.id)), "every");
  }
});

test("All 300 reported questions page in report order with the 150 benched first, and the tab counts the same keys.", options, async () => {
  const { rig, reported } = await seeded();
  const admin = await read<{ own: number; benched: number; reported: number }>(rig, A, "trivia_admin", {});
  assert.deepEqual([admin.own, admin.benched, admin.reported], [OWN, REPORTS / 2, REPORTS]);
  await pages(rig, A, "trivia_questions", { view: "reported" }, 10, reported.map(r => r.key), "every", (row, i) => {
    const item = reported[i]!;
    assert.equal(row.tag, item.benched ? "On hold" : "Reported");
    assert.equal(row.reports_line, item.benched ? "Reported by 2 players" : "Reported by 1 player");
    assert.notEqual(row.question, "This question isn't kept any more.");
    assert.equal(typeof row.answer_line, "string");
  });
});

test("The rounds list holds 25 channels and counts all fifty players in each round.", options, async () => {
  const { rig, channels, a } = await seeded();
  const winner = a[PER_ROUND - 1]!.name;
  await pages(rig, A, "trivia_board", { view: "rounds" }, 25, channels, "every", row => {
    assert.equal(row.result_line, `${winner} won with 447 points. 50 players.`);
  });
});

test("One player's ten newest of thirty longest daily questions fit with 150,000 answers in the server.", options, async () => {
  const { rig, questions, a } = await seeded();
  assert.equal(rig.query("select count(*) as n from trivia_daily_answers where guild_id = ?", A)[0]!.n, 30 * PEOPLE);
  const me = await read<{ all_points: number; days: Row[] }>(rig, A, "trivia_me", {});
  assert.equal(me.all_points, a[0]!.all);
  assert.equal(me.days.length, 10);
  for (const [i, day] of me.days.entries()) {
    const number = 30 - i, item = questions[number - 1]!;
    assert.deepEqual([day.id, day.question, day.answer_line], [String(number), item.q, i === 0 ? undefined : `The answer was ${item.a}.`]);
  }
});

test("Guild B's 300 overlapping player ids have B's scores, questions, report, round and private daily history.", options, async () => {
  const { rig, b } = await seeded();
  for (const when of whens) await boardPages(rig, B, b, when);
  await boardPages(rig, B, b, "all", "Club A");
  const own = await read<List>(rig, B, "trivia_questions", { view: "own", limit: 200 });
  assert.deepEqual([own.total, own.rows.map(row => [row.id, row.question, row.answer])], [1, [["7", "Guild B question?", "Guild B answer"]]]);
  const flagged = await read<List>(rig, B, "trivia_questions", { view: "reported", limit: 200 });
  assert.deepEqual([flagged.total, flagged.rows.map(row => [row.id, row.question])], [1, [["q:7", "Guild B question?"]]]);
  const rounds = await read<List>(rig, B, "trivia_board", { view: "rounds", limit: 200 });
  assert.deepEqual([rounds.total, rounds.rows.map(row => [row.id, row.title])], [1, [[CHANNELS.night, "Trivia about guild B secrets"]]]);
  const me = await read<{ all_points: number; days: Row[] }>(rig, B, "trivia_me", {});
  assert.deepEqual([me.all_points, me.days.map(day => day.question)], [b[0]!.all, ["Guild B daily?"]]);
  const admin = await read<{ reported: number; own: number; benched: number; ai_max: number }>(rig, B, "trivia_admin", {});
  assert.deepEqual([admin.reported, admin.own, admin.benched, admin.ai_max], [1, 1, 0, 5]);
});
