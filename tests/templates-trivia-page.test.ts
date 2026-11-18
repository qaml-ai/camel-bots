// The compiled trivia page and what survives pruning. Its real data handlers are checked against their schemas,
// the seeded server's scores and history, and the words a player or manager sees on the page.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, PAGE_LIMITS, prunePage, type PageNode, type PageProp, type PageTree } from "../src/shared/pages/tree.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { DAILY_POINTS, POINTS, SPEED_SHARE, STREAK_BONUS, STREAK_FROM, STUCK_MS } from "../templates/lib/trivia/config.ts";
import { localDate } from "../templates/lib/core/time.ts";
import { dashboardUi } from "../templates/lib/trivia/dashboard.ts";
import { checkBotClean, MEMBER_METHODS, pageBudgetProblems, TemplateRig, unacknowledged, type PagePerson } from "./template-harness.ts";
import { ADA, BO, CHANNELS, DAY, GUILD, HOUR, OWN_QUESTIONS, PLAYERS, SNEAKY, ZONE, saveSettings, seed, seedOther } from "./templates-trivia-page-seed.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import replay from "./page-replay-seeds/trivia.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
const options = { skip, timeout: 240_000 };
type Args = Record<string, unknown>;
type Answer = Record<string, any>;
const periods = ["week", "month", "all", "last"] as const;
type Period = typeof periods[number];

/**
 * trivia_notify is a member method, so the check warns about it, as about every one. MEMBER_METHODS
 * (tests/template-harness.ts) will list it with its proof when the batch is integrated; until then this file names it.
 */
const ACKNOWLEDGED = MEMBER_METHODS;

async function start(t: TestContext) {
  const rig = await TemplateRig.start(["trivia"], pool);
  t.after(() => rig.close());
  return rig;
}

async function seeded(t: TestContext) {
  const rig = await start(t);
  const facts = await seed(rig);
  await seedOther(rig, facts.now);
  return { rig, ...facts };
}

/** The lines the page shows as markdown, for a command's pill (`</play>`): that pill is their only markup. */
const MARKDOWN_LINES = new Set(["rounds_line", "me_line"]);
function plainLines(value: unknown, path: string) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (key.endsWith("_line") || key === "done") {
      assert.equal(typeof child, "string", `${path}.${key}`);
      const text = MARKDOWN_LINES.has(key) ? (child as string).replace(/<\/[a-z][a-z ]*>/g, "/play") : child as string;
      assert.doesNotMatch(text, /<@|<#|<t:|<\/|\*\*|`|\d{15,}/, `${path}.${key}`);
    } else {
      plainLines(child, `${path}.${key}`);
    }
  }
}

async function read(rig: TemplateRig, short: string, args: Args = {}, who: PagePerson = "owner"): Promise<Answer> {
  const name = `trivia_${short}`, label = `${who} ${name} ${JSON.stringify(args)}`;
  const run = await rig.pageAs(who, "data", name, args);
  assert.equal(run.outcome.ok, true, `${label}: ${run.outcome.reason}: ${run.outcome.error}`);
  const result = run.outcome.result;
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[name]!.output!, result, PAGE_LIMITS.resultCharacters), null, label);
  plainLines(result, label);
  return result as Answer;
}

async function compile() {
  const { files, problems } = await assembleTemplate(["trivia"]);
  assert.deepEqual(problems, []);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual([checked.problems, unacknowledged(checked.warnings, ACKNOWLEDGED)], [[], []]);
  const page = checked.pages?.find(page => page.id === "trivia");
  assert.ok(page);
  return { files, page, ui: checked.manifest!.ui! };
}
let compilation: ReturnType<typeof compile> | undefined;
const compiled = () => compilation ??= compile();
test.after(() => pool.close());

const lit = (prop?: PageProp) => prop && "lit" in prop ? prop.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const plan = (page: PageTree) => page.data.map(fetch => [fetch.name, Object.fromEntries(Object.entries(fetch.args).map(([k, v]) => [k, lit(v)]))]);
const fetches = [
  ["trivia_me", {}], ["trivia_board", { view: "board", when: "week", page: 1, limit: 10 }], ["trivia_board", { view: "rounds" }],
  ["trivia_admin", {}], ["trivia_questions", { view: "reported", page: 1, limit: 10 }],
  ["trivia_questions", { view: "own", show: "all", page: 1, limit: 10 }],
];
const methods = ["trivia_notify", "trivia_points", "trivia_question", "trivia_settings"];

test("Trivia checks clean alone, with the other games, with economy and alongside moderation's page.", options, async () => {
  const { ui } = await compiled();
  assert.deepEqual([Object.keys(ui.data).length, Object.keys(ui.methods).length], [4, 4]);
  assert.deepEqual(pageBudgetProblems({ trivia: ui }), []);
  for (const ids of [["trivia", "counting", "dice"], ["trivia", "economy"], ["trivia", "moderation"]]) {
    const { files, problems } = await assembleTemplate(ids);
    assert.deepEqual(problems, [], ids.join(", "));
    const checked = await checkBotClean(files, { pool });
    assert.deepEqual([checked.problems, unacknowledged(checked.warnings, ACKNOWLEDGED)], [[], []], ids.join(", "));
    const pages = checked.pages?.map(page => page.id) ?? [];
    assert.ok(pages.includes("trivia"));
    if (ids.includes("moderation")) assert.deepEqual(pages.sort(), ["moderation", "trivia"]);
  }
});

test("The compiled Trivia page fits its byte limits and has 161 parts, six fetches and four methods.", options, async () => {
  const { files, page } = await compiled();
  assert.deepEqual([lit(page.title), page.kit, page.access, page.refresh, page.order], ["Trivia", 4, "member", "off", 30]);
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  assert.deepEqual(parts, { Page: 1, Person: 2, Section: 22, Stat: 15, Tabs: 1, Tab: 5, Table: 1, Button: 12, Text: 50, Field: 33,
    DiscordLink: 2, Switch: 2, List: 4, Tag: 4, Form: 3, Progress: 2, Chart: 1, Window: 1 });
  assert.equal(Object.values(parts).reduce((sum, n) => sum + n, 0), 161);
  assert.deepEqual(plan(page), fetches);
  assert.deepEqual([...page.methods].sort(), methods);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= PAGE_LIMITS.treeBytes);
  assert.ok(Buffer.byteLength(files["ui/trivia.tsx"]) <= PAGE_LIMITS.sourceBytes);
});

test("Members can see each player's standings, while managers and owners also get the Questions and Settings tabs and the buttons to change points.", options, async () => {
  const { page, ui } = await compiled();
  const access = {
    data: Object.fromEntries(Object.entries(ui.data).map(([k, v]) => [k, v.access])),
    methods: Object.fromEntries(Object.entries(ui.methods).map(([k, v]) => [k, v.access])),
  };
  assert.deepEqual(access, {
    data: { trivia_me: "member", trivia_board: "member", trivia_questions: "guildAdmin", trivia_admin: "guildAdmin" },
    methods: { trivia_notify: "member", trivia_points: "guildAdmin", trivia_question: "guildAdmin", trivia_settings: "guildAdmin" },
  });
  for (const kind of ["data", "methods"] as const) {
    for (const [short, entry] of Object.entries(dashboardUi[kind]!)) {
      const level: string | undefined = access[kind][`trivia_${short}`];
      assert.deepEqual(entry.needs, level === "member" ? [] : ["manageServer"], short);
    }
  }
  for (const who of ["member", "guildAdmin", "owner"] as const) {
    const pruned = prunePage(page, who, access);
    assert.ok(pruned, who);
    const member = who === "member", parts = [...nodes(pruned.root)];
    assert.deepEqual(plan(pruned), member ? [fetches[0], fetches[1], fetches[2]] : fetches);
    assert.deepEqual([...pruned.methods].sort(), member ? ["trivia_notify"] : methods);
    assert.deepEqual(parts.filter(n => n.t === "Tab").map(n => lit(n.p?.title)),
      member ? ["Leaderboard", "You", "Rounds"] : ["Leaderboard", "You", "Rounds", "Questions", "Settings"]);
    assert.equal(parts.some(n => n.t === "Section" && lit(n.p?.tone) === "danger"), !member);
    assert.equal(parts.some(n => n.t === "Button" && lit(n.p?.label) === "Change someone's points"), !member);
    const window = parts.find(n => n.t === "Window");
    const player = [...nodes(window!.row!)].filter(n => n.t !== "Section");
    const stats = ["Person", "Stat", "Stat", "Stat"];
    assert.deepEqual(player.map(n => n.t), member ? stats : [...stats, "Button", "Text", "Field", "Button", "Text", "Field", "Button", "Text"], who);
    assert.deepEqual(player.filter(n => n.t === "Stat").map(n => lit(n.p?.label)), ["This week", "This month", "All time"]);
    assert.deepEqual(player.filter(n => n.t === "Button").map(n => lit(n.p?.label)), member ? [] : ["Give points", "Take points", "Reset points"]);
  }
});

test("Before any tables exist each data handler returns its declared empty result after one SQL read and no Discord calls.", options, async t => {
  const rig = await start(t);
  for (const [short, args] of [["me", {}], ["admin", {}], ["board", { view: "board" }], ["board", { view: "rounds" }],
    ["questions", { view: "own" }], ["questions", { view: "reported" }]] as const) {
    const name = `trivia_${short}`;
    const run = await rig.pageAs("owner", "data", name, args);
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.deepEqual(run.outcome.result, dashboardUi.data![short].empty);
    assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[name].output!, run.outcome.result), null, name);
    plainLines(run.outcome.result, name);
    assert.deepEqual([run.sql, run.calls], [["select module, count from core_migrations"], []], name);
  }
});

test("Every view and filter the owner, a manager or a member can read fits its declared output and uses plain words.", options, async t => {
  const { rig } = await seeded(t);
  for (const run of rig.runs) plainLines(run.outcome.result, "seed");
  for (const who of ["owner", "manager", "member"] as const) {
    await read(rig, "me", {}, who);
    await read(rig, "board", { view: "rounds" }, who);
    for (const when of periods) await read(rig, "board", { view: "board", when, limit: 50 }, who);
    if (who === "member") continue;
    await read(rig, "admin", {}, who);
    await read(rig, "questions", { view: "reported" }, who);
    for (const show of ["all", "benched", "typed"]) {
      for (let page = 1; page <= (show === "all" ? 5 : 1); page++) await read(rig, "questions", { view: "own", show, page }, who);
    }
  }
});

// The scores before ranking or searching. The last six players sat out this week and tie this month.
function ranked(when: Period) {
  const players = [
    { id: ADA.id, name: "Ada", week: 1315, month: 3890, all: 8420, last: 2040 },
    { id: BO.id, name: "Bo", week: 420, month: 1030, all: 2150, last: 610 },
    ...PLAYERS.map(([id, name], i) => ({ id, name, week: i < 36 ? 2480 - i * 64 : 0,
      month: i < 36 ? 5200 - i * 120 : 400, all: 12600 - i * 270, last: 2200 - i * 50 })),
  ];
  const order = (period: Period) => players.filter(p => p[period] > 0).sort((a, b) => b[period] - a[period] || a.id.localeCompare(b.id));
  const lines = (period: Period) => {
    const board = order(period);
    return new Map(board.map((p, i) => [p.id, `#${i + 1} of ${board.length} players`]));
  };
  const week = lines("week"), month = lines("month"), all = lines("all");
  return order(when).map((p, i) => {
    const name = p.name === SNEAKY ? "kaignilrats" : p.name;
    return {
      id: p.id, user_id: p.id, avatar: `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(p.id) >> 22n) % 6n)}.png`,
      place: i + 1, place_label: `#${i + 1}`, name, row_name: p.id === ADA.id ? "Ada (you)" : name, points: p[when],
      week_points: p.week, ...(p.week ? { week_line: week.get(p.id) } : {}),
      month_points: p.month, month_line: month.get(p.id), all_points: p.all, all_line: all.get(p.id),
    };
  });
}

test("Each leaderboard puts the best scores first, breaks ties by user id and keeps places and totals across pages.", options, async t => {
  const { rig } = await seeded(t);
  for (const when of periods) {
    const all = ranked(when);
    for (let page = 1; page <= Math.ceil(all.length / 10) + 1; page++) {
      assert.deepEqual(await read(rig, "board", { view: "board", when, page }), { total: all.length, rows: all.slice((page - 1) * 10, page * 10) }, `${when} page ${page}`);
    }
    assert.deepEqual(await read(rig, "board", { when, q: "aDa" }), { total: 1, rows: all.filter(p => p.id === ADA.id) });
  }
});

test("Name searches take percent and underscore literally, a missing name reads Someone and even a large limit returns at most 50.", options, async t => {
  const { rig } = await seeded(t);
  const names = ["50% match", "50X match", "user_name", "userXname", "", "Extra five", "Extra six", "Extra seven"];
  names.forEach((name, i) => rig.exec("insert into trivia_scores (guild_id, user_id, name, points) values (?, ?, ?, ?)",
    GUILD, String(600000000000000000n + BigInt(i)), name, i + 1));
  for (const [q, name, place] of [["%", names[0], 52], ["_", names[2], 50]] as const) {
    const result = await read(rig, "board", { when: "all", q });
    assert.equal(result.total, 1);
    assert.deepEqual(result.rows.map((r: Answer) => [r.name, r.place]), [[name, place]]);
  }
  const first = await read(rig, "board", { when: "all", limit: 200 });
  assert.deepEqual([first.total, first.rows.length, first.rows.at(-1).place], [52, 50, 50]);
  assert.equal(first.rows.find((r: Answer) => r.id === "600000000000000004")?.name, "Someone");
  assert.deepEqual((await read(rig, "board", { when: "all", limit: 200, page: 2 })).rows.map((r: Answer) => r.place), [51, 52]);
});

test("Rounds shows the live game first, then the four recent results with their channel, starter, progress and winner.", options, async t => {
  const { rig, now } = await seeded(t);
  const ended = (id: string, title: string, at: number, starter: string, progress_line: string, result_line: string) => ({
    id, channel_id: id, title, at, started_line: `Started by ${starter}`, tag: "Ended", tone: "default", progress_line, result_line,
  });
  assert.deepEqual(await read(rig, "board", { view: "rounds" }), { total: 5, empty_line: "No rounds from the last 7 days.", rows: [
    { id: CHANNELS.general, channel_id: CHANNELS.general, title: "Mixed trivia", at: now - 5000, started_line: "Started by Mika",
      tag: "Playing now", tone: "success", progress_line: "Question 4 of 10.", result_line: "Ada leads with 450 points. 5 players so far." },
    ended(CHANNELS.night, "Science trivia", now - 2 * HOUR, "Rowan", "All 10 questions played.", "kai won with 1,250 points. 6 players."),
    ended(CHANNELS.staff, "Trivia with our questions", now - 5 * HOUR, "Bo", "All 5 questions played.", "Bo won with 600 points. 2 players."),
    ended(CHANNELS.movies, "Trivia about 90s cartoons", now - 26 * HOUR, "Jun Park", "Ended after question 4 of 10.", "Jun Park won with 300 points. 3 players."),
    ended(CHANNELS.offTopic, "Geography trivia", now - 3 * DAY, "Theo", "All 5 questions played.", "Theo played alone and scored 475 points."),
  ] });
});

test("A stuck round shows as ended and an old round or one that ended before the first question stays off the list.", options, async t => {
  const { rig, now } = await seeded(t);
  rig.exec("update trivia_rounds set due_at = ? where guild_id = ? and channel_id = ?", now - STUCK_MS - 1, GUILD, CHANNELS.general);
  const [stuck] = (await read(rig, "board", { view: "rounds" })).rows;
  assert.deepEqual([stuck.channel_id, stuck.tag, stuck.tone, stuck.progress_line],
    [CHANNELS.general, "Ended", "default", "This round stopped because I was away for a bit. Points so far are kept."]);
  rig.exec("delete from trivia_rounds where guild_id = ? and channel_id not in (?, ?)", GUILD, CHANNELS.general, CHANNELS.old);
  rig.exec("update trivia_rounds set state = 'done', n = 0, asked_at = 0 where guild_id = ? and channel_id = ?", GUILD, CHANNELS.general);
  // No round to list: nobody is asked about, so it is the line anyone reads (templates-trivia-page-who.test.ts).
  assert.deepEqual(await read(rig, "board", { view: "rounds" }), { rows: [], total: 0, empty_line: "No rounds to show yet." });
});

const shortDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short" });
const suffix = { one: "st", two: "nd", few: "rd" } as Record<string, string>;
const ordinal = suffix[new Intl.PluralRules("en", { type: "ordinal" }).select(STREAK_FROM)] ?? "th";
const pointsLine = [
  `A right answer in a round scores ${POINTS.e} for an easy question, ${POINTS.m} for a medium one and ${POINTS.h} for a hard one.`,
  `When you pick from the choices, a fast answer scores up to ${Math.round(SPEED_SHARE * 100)}% more.`,
  "When you type the answer, it scores half once the bot shows how many letters it has.",
  `Your ${STREAK_FROM}${ordinal} right answer in a row, and each one after it, scores ${STREAK_BONUS} extra.`,
  `The question of the day scores ${DAILY_POINTS.base}, plus ${DAILY_POINTS.perDay} for each day of your streak after the first, up to ${DAILY_POINTS.most}.`,
].join("\n");
const roundsLine = "Each channel keeps its latest round for 7 days. Start one in Discord with </play>.";

test("You shows Ada's places, accuracy, streaks and her newest 10 answered days, while Cy sees an invitation to play.", options, async t => {
  const { rig, now } = await seeded(t);
  const days = rig.query<{ day: number; date: string; snap: string }>("select day, date, snap from trivia_daily where guild_id = ? order by day desc", GUILD)
    .filter(({ day }) => day < 30 && day !== 3 && day !== 11).map(({ day, date, snap }) => {
      const { q, a, cat } = JSON.parse(snap);
      const right = day !== 8 && day !== 23;
      return { id: String(day), question: q, day_line: `${cat} · ${shortDate(date)}`, answer_line: `The answer was ${a}.`,
        tag: right ? "Right" : "Wrong", tone: right ? "success" : "default" };
    }).slice(0, 10);
  const open = { daily_on: true, today_line: "Today's question is open. You haven't answered it yet.", today_closes_at: now + 21 * HOUR,
    today_channel_id: CHANNELS.daily, today_message_id: "800000000000000030",
    points_line: pointsLine, rounds_line: roundsLine, streak_unit: "days" };
  assert.deepEqual(await read(rig, "me"), { ...open, name: "Ada", avatar: "https://cdn.discordapp.com/embed/avatars/0.png",
    week_points: 1315, month_points: 3890, all_points: 8420, week_place: "#20", week_place_hint: "of 38 players this week", all_place_line: "#17 of 44 players",
    right: 310, answered: 402, right_hint: "77% of 402", best_streak: 7, rounds: 44, wins: 9, daily_streak: 6, daily_best: 12, notify: true, days });
  assert.deepEqual(await read(rig, "me", {}, "member"), { ...open, name: "Cy", avatar: "https://cdn.discordapp.com/embed/avatars/0.png",
    week_points: 0, month_points: 0, all_points: 0, week_place: "No points yet",
    right: 0, answered: 0, right_hint: "0% of 0", best_streak: 0, rounds: 0, wins: 0, daily_streak: 0, daily_best: 0, notify: false, days: [],
    me_line: "You have no trivia points yet. Play a round in Discord with </play>, or answer the question of the day." });
});

test("Today's line distinguishes right, wrong, waiting and off, and only a newer question releases the previous answer.", options, async t => {
  const { rig, now } = await seeded(t);
  rig.exec("insert into trivia_daily_answers (guild_id, day, user_id, correct, at) values (?, 30, ?, 1, ?)", GUILD, ADA.id, now);
  const me = await read(rig, "me");
  assert.equal(me.today_line, "You answered today's question, and you got it right.");
  assert.deepEqual([me.days[0].id, me.days[0].tag, Object.hasOwn(me.days[0], "answer_line")], ["30", "Right", false]);
  rig.exec("update trivia_daily_answers set correct = 0 where guild_id = ? and day = 30 and user_id = ?", GUILD, ADA.id);
  const wrong = await read(rig, "me");
  assert.deepEqual([wrong.today_line, wrong.days[0].tag], ["You answered today's question, and got it wrong.", "Wrong"]);
  rig.exec("update trivia_daily set closes_at = ? where guild_id = ? and day = 30", now - 1, GUILD);
  const waiting = await read(rig, "me");
  assert.equal(waiting.today_line, "No question of the day is open right now.");
  assert.equal(Object.hasOwn(waiting.days[0], "answer_line"), false);
  assert.equal(waiting.today_closes_at, undefined);
  assert.ok(waiting.next_at > now);
  const off = await saveSettings(rig, { daily: false });
  assert.equal(off.outcome.ok, true, off.outcome.error);
  const disabled = await read(rig, "me");
  assert.deepEqual([disabled.daily_on, disabled.today_line, disabled.next_at], [false, "The question of the day is off in this server.", undefined]);
});

test("A player who answered 31 daily questions sees their newest 10 days with only the current answer withheld.", options, async t => {
  const { rig, now } = await seeded(t);
  rig.exec(`insert into trivia_daily (guild_id, day, date, qkey, snap, channel_id, posted_at, closes_at)
    select guild_id, 31, ?, qkey, snap, channel_id, ?, ? from trivia_daily where guild_id = ? and day = 1`, localDate(now, ZONE), now, now + DAY, GUILD);
  rig.exec(`insert or ignore into trivia_daily_answers (guild_id, day, user_id, correct, at)
    select guild_id, day, ?, 1, posted_at from trivia_daily where guild_id = ?`, ADA.id, GUILD);
  const { days } = await read(rig, "me");
  assert.deepEqual(days.map((r: Answer) => r.id), Array.from({ length: 10 }, (_, i) => String(31 - i)));
  assert.deepEqual(days.filter((r: Answer) => !Object.hasOwn(r, "answer_line")).map((r: Answer) => r.id), ["31"]);
});

const listWords = (items: string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
function ownRows() {
  return OWN_QUESTIONS.split("\n").map((line, i) => {
    const id = i + 1, [question, answers, ...rest] = line.split("|"), [answer, ...also] = answers.split(";");
    const wrong = rest.slice(0, 3), category = rest[3] ?? "", benched = id === 6 || id === 7;
    return { id: String(id), question_id: id, question, short: question, answer, wrong, also, category, answer_line: `The answer is ${answer}`,
      wrong_line: wrong.length ? `Wrong options are ${listWords(wrong)}` : "Asked typed only, as it has no wrong options",
      ...(also.length ? { also_line: `${listWords(also)} ${also.length === 1 ? "is" : "are"} right too` } : {}), ...(category ? { category_line: category } : {}),
      ...(benched ? { tag: "On hold", tone: "warning" } : wrong.length ? {} : { tag: "Typed only", tone: "default" }) };
  });
}

test("Your questions shows the edit defaults and display lines for all 42 in number order and filters by bench, typed answers or search.", options, async t => {
  const { rig } = await seeded(t);
  const all = ownRows();
  for (let page = 1; page <= 6; page++) {
    assert.deepEqual(await read(rig, "questions", { view: "own", page }), { total: 42, rows: all.slice((page - 1) * 10, page * 10) });
  }
  for (const [show, tag, total] of [["benched", "On hold", 2], ["typed", "Typed only", 3]] as const) {
    assert.deepEqual(await read(rig, "questions", { view: "own", show }), { total, rows: all.filter(r => r.tag === tag) });
  }
  for (const [q, id] of [["server's mascot", 4], ["cANbERRa", 11]] as const) {
    assert.deepEqual(await read(rig, "questions", { view: "own", q }), { total: 1, rows: [all[id - 1]] });
  }
});

test("Reported puts benched questions first and then the newest reports, explains each source and action, and excludes removed keys from both counts.", options, async t => {
  const { rig } = await seeded(t);
  const own = ownRows();
  function row(key: string, question: string, answer: string, wrong: string[], from_line: string, reports: number, benched: boolean, short = question) {
    return { id: key, key, question, short, answer_line: `The answer is ${answer}`, wrong_line: `Wrong options are ${listWords(wrong)}`, from_line,
      reports_line: reports === 1 ? "Reported by 1 player" : "Reported by 2 players",
      tag: benched ? "On hold" : "Reported", tone: benched ? "warning" : "default",
      keep_line: benched ? "It goes back into rounds, and players can report it again." : "It stays in rounds, and players can report it again.",
      remove_line: key.startsWith("q:") ? "It's deleted for good, with its reports." : "It won't be asked in this server again." };
  }
  const reportedOwn = (id: number, reports: number) => {
    const { question, answer, wrong, also, category } = own[id - 1];
    return { ...row(`q:${id}`, question, answer, wrong, "Your question", reports, true), question_id: id, answer, wrong, also, category };
  };
  const rows = [
    row("b:sci07", "What is the closest star to Earth?", "The Sun", ["Proxima Centauri", "Sirius", "Polaris"], "Built-in · Science", 2, true),
    reportedOwn(7, 1), reportedOwn(6, 2),
    row("a:1", "Which 90s cartoon featured a pair of mischievous squirrels named Chip and Dale?", "Chip 'n Dale: Rescue Rangers",
      ["DuckTales", "TaleSpin", "Darkwing Duck"], "Written by AI · 90s cartoons", 1, false, "Which 90s cartoon featured a pair of mischievous squirrels…"),
    row("b:geo12", "What is the capital of Spain?", "Madrid", ["Barcelona", "Seville", "Valencia"], "Built-in · Geography", 1, false),
  ];
  const check = async (expected: typeof rows) => {
    const reported = await read(rig, "questions", { view: "reported" });
    assert.deepEqual(reported, { total: expected.length, rows: expected });
    assert.equal((await read(rig, "admin")).reported, reported.total);
  };
  await check(rows);
  rig.exec("update trivia_benched set state = 'removed' where guild_id = ? and qkey = 'b:sci07'", GUILD);
  await check(rows.slice(1));
});

test("The admin view shows all twelve settings, the server's question and player counts, its last seven AI totals and its next daily post.", options, async t => {
  const { rig } = await seeded(t);
  const usage = rig.query<{ date: string; ai_rounds: number }>("select date, ai_rounds from trivia_usage where guild_id = ? order by date", GUILD);
  const before = Date.now();
  const { next_at, ...admin } = await read(rig, "admin");
  const after = Date.now();
  assert.deepEqual(admin, { settings: { answerMode: "buttons", questions: 10, questionTime: 20000, difficulty: "mixed", channels: [], language: "English",
    aiRounds: 20, dailyChannel: CHANNELS.daily, dailyHour: "18", dailySource: "bank", dailyTopic: "", weekly: true },
    daily_on: true, own: 42, own_hint: "of 500", own_benched: 2, benched: 3, reported: 5,
    report_line: "Players report a wrong question from a round's end card. Reports from 2 players take it out of this server's rounds until you keep or remove it, and one from the server's owner does at once.",
    own_line: "They play when someone picks Our questions, and in the question of the day when it's set to use them. A server keeps 500 at most.",
    ai_today: 6, ai_max: 20, checks_today: 234, checks_max: 2000, ai_days: usage.map(row => ({ id: row.date, day: weekday(row.date), rounds: row.ai_rounds })),
    daily_line: "On. It posts every day at 18:00.", zone_line: "Times are in New York time. Change it with /settings in Discord.",
    reset_line: "44 players have points, all time." });
  // Seven days in a row: seven different weekdays, short enough for a phone's chart.
  assert.equal(new Set(admin.ai_days.map((row: Answer) => row.day)).size, 7);
  assert.deepEqual(admin.ai_days.map((row: Answer) => row.rounds), [3, 5, 0, 2, 7, 4, 6]);
  // The very next 18:00 in New York, including the 23- and 25-hour days around the clock change.
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  assert.ok(next_at > before && next_at <= after + 25 * HOUR);
  assert.equal(next_at % 1000, 0);
  assert.equal(clock.format(next_at), "18:00:00");
  const lastPost = [23, 24, 25].map(hours => next_at - hours * HOUR).find(at => clock.format(at) === "18:00:00");
  assert.ok(lastPost !== undefined && lastPost <= after);
});

test("The replay seed's server is its own rig's: the member names it gives are put back when that rig closes, and its presses still answer with done words.", options, async () => {
  const host = RecordingDiscordHost.prototype, before = host.fetchMember;
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    const made = await replay.seed(rig) as { press?: Array<{ method: string; args: Args }> } | undefined;
    assert.notEqual(host.fetchMember, before, "the seed's names, while it records");
    for (const press of made?.press ?? []) {
      const run = await rig.pageAs("owner", "method", press.method, press.args);
      assert.equal(run.outcome.ok, true, `${press.method} ${JSON.stringify(press.args)}: ${run.outcome.reason}: ${run.outcome.error}`);
      assert.equal(typeof (run.outcome.result as { done?: unknown }).done, "string");
    }
  } finally { rig.close(); }
  assert.equal(host.fetchMember, before, "the test server as it was, for whatever is recorded next");
});
