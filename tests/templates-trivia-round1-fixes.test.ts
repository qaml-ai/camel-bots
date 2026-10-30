// Trivia, round 1, the smaller fixes: ids that never come back, the stats card, the question cap, a round started from a
// timer, stickers, the sweep's limits, the command budget, and the copy. The busy AI is in -busy, the busy posts in -posts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { IDS, TemplateRig, commandBudget, components, textOf } from "./template-harness.ts";
import { periodsAt } from "../templates/lib/trivia/store.ts";
import { ada, bo, cy, dueNow, fireUntil, messageWith, ok, reply, reveals, roundRow, sends, startRound } from "./templates-games-rig.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const addOwn = (rig: TemplateRig, fields: Record<string, string>, messageId: string) => rig.click("trivia:q:add", { modal: "trivia-add", fields, messageId });
const ownIds = (rig: TemplateRig) => rig.query<{ id: number }>("select id from trivia_questions where guild_id = ? and source = 'own' order by id", IDS.guildA).map(row => row.id);

test("S1: a removed question's id never comes back, so a corrected question plays; its benched, report and seen rows go with it", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    const card = await rig.command("trivia questions");
    const messageId = rig.lastMessageId(card);
    assert.match(reply(await addOwn(rig, { question: "Who founded this server?", answer: "Mochi" }, messageId)), /Added question 1\./);
    assert.match(reply(await addOwn(rig, { question: "What is our mascot?", answer: "A camel" }, messageId)), /Added question 2\./);
    // Question 2 is reported (two people), benched, seen by a round, then staff press Remove it.
    for (const user of [bo.id, cy.id]) rig.exec("insert into trivia_reports (guild_id, qkey, user_id, reason, at) values (?, 'q:2', ?, '', 0)", IDS.guildA, user);
    rig.exec("insert into trivia_benched (guild_id, qkey, state) values (?, 'q:2', 'benched')", IDS.guildA);
    rig.exec("insert into trivia_seen (guild_id, qkey, at) values (?, 'q:2', 1)", IDS.guildA);
    await rig.click("trivia:q:drop:q:2", { messageId });
    assert.deepEqual(ownIds(rig), [1]);
    for (const table of ["trivia_benched", "trivia_reports", "trivia_seen"]) assert.deepEqual(rig.query(`select 1 from ${table} where qkey = 'q:2'`), [], table);
    // The corrected question is a new one with a new id, and it plays.
    assert.match(reply(await addOwn(rig, { question: "What is our mascot called?", answer: "A camel" }, messageId)), /Added question 3\./);
    assert.deepEqual(ownIds(rig), [1, 3]);
    await rig.command("trivia play", { category: "own", mode: "typed" });
    assert.deepEqual(rig.query<{ qkey: string }>("select qkey from trivia_round_questions order by qkey").map(row => row.qkey), ["q:1", "q:3"]);
    await rig.command("trivia stop");
    // Remove from the list's select: the same.
    const select = await rig.command("trivia questions");
    await rig.click("trivia:q:remove:0", { values: ["3"], messageId: rig.lastMessageId(select) });
    assert.match(reply(await addOwn(rig, { question: "What is our mascot's name?", answer: "Hump" }, messageId)), /Added question 4\./);
    assert.deepEqual(ownIds(rig), [1, 4]);
  } finally { rig.close(); }
});

test("S6: My stats says so when there are no points this week, and a broken daily streak isn't current", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    const stat = async (user: typeof bo) => reply(await rig.click("trivia:me", { user }));
    rig.exec("insert into trivia_scores (guild_id, user_id, name, points, correct, answered) values (?, ?, 'Ada', 300, 3, 3), (?, ?, 'Bo', 500, 4, 5), (?, ?, 'Cy', 0, 0, 2)",
      IDS.guildA, IDS.ada, IDS.guildA, IDS.bo, IDS.guildA, IDS.cy);
    // Ada has points this week; Bo had points, but none this week; Cy answered and scored nothing.
    rig.exec("insert into trivia_periods (guild_id, period, user_id, points) values (?, ?, ?, 300)", IDS.guildA, periodsAt(Date.now(), "UTC").week, IDS.ada);
    assert.match(await stat(ada), /This week you have \*\*300 points\*\* \(#1 of 1\)/);
    const bos = await stat(bo);
    assert.match(bos, /You have no points this week yet\. In all you have \*\*500 points\*\* \(#1\)\./);
    assert.doesNotMatch(bos, /#\d+ of/);
    assert.match(await stat(cy), /You have no points yet\./);
    // Cy's daily streak was 5 on day 2; today is day 6, so it is broken. Bo answered yesterday's: still alive.
    rig.exec("insert into trivia_daily (guild_id, day, date, qkey, snap, channel_id, message_id, posted_at, closes_at) values (?, 6, '2026-10-29', 'q:1', '{}', ?, '1', 0, 0)", IDS.guildA, IDS.general);
    rig.exec("update trivia_scores set daily_streak = 5, daily_best = 5, daily_last = 2 where user_id = ?", IDS.cy);
    rig.exec("update trivia_scores set daily_streak = 2, daily_best = 4, daily_last = 5 where user_id = ?", IDS.bo);
    assert.match(await stat(cy), /Your daily streak is 0 days\. Your best is 5\./);
    assert.match(await stat(bo), /Your daily streak is 2 days\. Your best is 4\./);
  } finally { rig.close(); }
});

test("S7: the question cap is the setting's max, in play and in the command's words; a round of 25 is possible when the max says so", { skip, timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["trivia"]);
  assert.match(files["lib/trivia/settings.ts"]!, /max: 20/);
  const longer = { ...files, "lib/trivia/settings.ts": files["lib/trivia/settings.ts"]!.replace("min: 3, max: 20", "min: 3, max: 30") };
  const rig = await TemplateRig.start(longer, pool);
  try {
    const play = (rig.version.manifest.commands ?? []).find(command => command.name === "play")!;
    assert.equal(play.options!.find(option => option.name === "questions")!.description, "How many (3 to 30)");
    ok(await rig.command("trivia play", { questions: 25 }, { user: bo }));
    assert.equal(roundRow(rig)!.total, 25);
  } finally { rig.close(); }
  const normal = await TemplateRig.start(["trivia"], pool);
  try {
    assert.equal((normal.version.manifest.commands ?? []).find(command => command.name === "play")!.options!.find(option => option.name === "questions")!.description, "How many (3 to 20)");
    ok(await normal.command("trivia play", { questions: 25 }, { user: bo }));
    assert.equal(roundRow(normal)!.total, 20);
  } finally { normal.close(); }
});

test("S8: a round started from a timer (the README's auto-round recipe) posts its lobby, with no event to answer", { skip, timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["trivia"]);
  const recipe = { ...files, "lib/trivia/index.ts": files["lib/trivia/index.ts"]!.replace(
    `    if (timer.kind === "daily") return postDaily(ctx, core, timer);`,
    `    if (timer.kind === "auto") return startRound(ctx, core, { guild: timer.guild, channel: timer.key, user: { id: "", name: "Trivia" }, at: Date.now(), post: true }, {});\n    if (timer.kind === "daily") return postDaily(ctx, core, timer);`) };
  assert.match(recipe["lib/trivia/index.ts"]!, /kind === "auto"/);
  const rig = await TemplateRig.start(recipe, pool);
  try {
    await rig.command("help");
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('trivia', ?, 'auto', ?, ?, null, 0)", IDS.guildA, IDS.general, Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    const started = ok(await rig.alarm());
    assert.match(textOf(sends(started)[0]!.message), /## Mixed trivia[\s\S]*Started by Trivia\./);
    assert.ok(roundRow(rig)!.lobby_id, "the lobby's id is kept, to edit it");
    const asked = ok(await rig.alarm());
    assert.match(textOf(sends(asked)[0]!.message), /Question 1 of 10/);
    // While a round is on, a timer's start just stops (nobody to tell).
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('trivia', ?, 'auto', ?, ?, null, 0)", IDS.guildA, IDS.general, Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    const again = ok(await rig.alarm());
    assert.deepEqual(sends(again), []);
    assert.ok(again.logs.some(line => /already on here/.test(line)));
  } finally { rig.close(); }
  // The same recipe without `post: true` (as an older README had it) works too: a schedule has nothing to reply to.
  const plain = { ...files, "lib/trivia/index.ts": recipe["lib/trivia/index.ts"]!.replace(", post: true }", " }") };
  assert.doesNotMatch(plain["lib/trivia/index.ts"]!, /post: true/);
  const rigPlain = await TemplateRig.start(plain, pool);
  try {
    await rigPlain.command("help");
    rigPlain.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('trivia', ?, 'auto', ?, ?, null, 0)", IDS.guildA, IDS.general, Date.now() - 1);
    rigPlain.alarms.set("core:timer", Date.now());
    const started = ok(await rigPlain.alarm());
    assert.match(textOf(sends(started)[0]!.message), /## Mixed trivia/);
    assert.ok(roundRow(rigPlain)!.lobby_id);
  } finally { rigPlain.close(); }
});

test("S9: command budgets: trivia 600 characters, counting 150, dice 200 and the games combo 950", { skip, timeout: 120_000 }, async () => {
  const characters = async (ids: string[]) => {
    const rig = await TemplateRig.start(ids, pool);
    try { return commandBudget(rig.version.manifest).characters; } finally { rig.close(); }
  };
  const core = await characters([]);
  const own = { trivia: await characters(["trivia"]) - core, counting: await characters(["counting"]) - core, dice: await characters(["dice"]) - core, games: await characters(["games"]) - core };
  assert.ok(own.trivia <= 600, `trivia ${own.trivia}`);
  assert.ok(own.counting <= 150, `counting ${own.counting}`);
  assert.ok(own.dice <= 200, `dice ${own.dice}`);
  assert.ok(own.games <= 950, `games ${own.games}`);
});

const problems = (rig: TemplateRig) => rig.query<{ purpose: string }>("select purpose from core_problems where module = 'trivia'").map(row => row.purpose);

test("S10: stickers aren't blank messages, and talk ends a run of blank ones: three in a row, not three in all", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    rig.exec("delete from trivia_questions where guild_id = ? and source = 'own'", IDS.guildA);
    rig.exec(`insert into trivia_questions (guild_id, id, source, category, difficulty, kind, question, answer, also, wrong, why, at)
      values (?, 1, 'own', '', 'm', 'typed', 'Which US city is nicknamed the Big Apple?', 'New York City', '[]', '[]', 'A fact.', 0)`, IDS.guildA);
    await startRound(rig, { category: "own", mode: "typed" });
    for (let i = 0; i < 4; i++) ok(await messageWith(rig, "", { stickers: [{ id: `7${i}`, name: "wave", url: "https://cdn.discordapp.com/stickers/1.png" }] }));
    assert.equal(roundRow(rig)!.blanks, 0, "a sticker has something in it");
    assert.deepEqual(problems(rig), []);
    // Two blank, a word, two blank: no run of three.
    ok(await messageWith(rig, "", {}));
    ok(await messageWith(rig, "", {}));
    ok(await messageWith(rig, "hmm", {}, cy));
    assert.equal(roundRow(rig)!.blanks, 0);
    ok(await messageWith(rig, "", {}));
    ok(await messageWith(rig, "", {}));
    assert.deepEqual(problems(rig), []);
    // The third in a row: the bot can't read messages here.
    ok(await messageWith(rig, "", {}));
    assert.deepEqual(problems(rig), ["message-content"]);
    // With typed answers unreadable the rounds are buttons only, and typed-only questions aren't picked.
    await rig.command("trivia stop", {}, { user: bo });
    assert.match(reply(await rig.command("trivia play", { category: "own", mode: "typed" }, { user: bo })), /questions are all typed, and I can't read typed answers here/);
    rig.exec(`insert into trivia_questions (guild_id, id, source, category, difficulty, kind, question, answer, also, wrong, why, at)
      values (?, 2, 'own', '', 'm', 'any', 'Who founded this server?', 'Mochi', '[]', '["Bo","Cy","Dee"]', 'A fact.', 0)`, IDS.guildA);
    ok(await rig.command("trivia play", { category: "own", mode: "typed" }, { user: bo }));
    assert.deepEqual(rig.query<{ qkey: string }>("select qkey from trivia_round_questions").map(row => row.qkey), ["q:2"]);
  } finally { rig.close(); }
});

/** A bot of trivia and a probe module, composed last, whose listener makes calls (as economy's does). */
async function withProbe(): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(["trivia"]);
  const probe = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe",
  migrations: ["create table if not exists probe_paid (user_id text not null, guild text not null, n integer not null default 0, primary key (user_id, guild))"],
  on: { "trivia:points": async (data, ctx) => {
    for (let i = 0; i < 4; i++) await ctx.sql.query("select 1");
    await ctx.sql.exec("insert into probe_paid (user_id, guild, n) values (?, ?, 1) on conflict (user_id, guild) do update set n = n + 1", data.user, data.guild);
  } } });`;
  return { ...files, "lib/probe/index.ts": probe, "bot.ts": botTs([...modules, "probe"]) };
}

/** A round the bot left stuck in `channel`, with `players` scorers (each a right answer on question 1). */
function stuckRound(rig: TemplateRig, channel: string, players: number, tag: string): void {
  const now = Date.now();
  rig.exec(`insert into trivia_rounds (guild_id, channel_id, round_id, started_by, starter_name, mode, source, category, topic, difficulty, want, total, n, state, typed,
      message_id, lobby_id, asked_at, closes_at, due_at, hinted_at, quiet, batches, ai_note, note, blanks)
    values (?, ?, ?, ?, 'Bo', 'buttons', 'bank', 'mixed', '', 'mixed', 3, 3, 1, 'asking', 0, '1', '2', ?, ?, ?, 0, 0, 0, 0, '', 0)`, IDS.guildA, channel, tag, IDS.bo, now - 190_000, now - 160_000, now - 130_000);
  const snap = JSON.stringify({ key: "b:gen01", q: "A question?", a: "Yes", also: [], wrong: ["No", "Maybe", "Never"], kind: "any", cat: "General", d: "e", why: "", options: ["Yes", "No", "Maybe", "Never"], right: 0, typed: false });
  rig.exec("insert into trivia_round_questions (guild_id, channel_id, n, qkey, snap, asked_at, closes_at, time_ms, revealed) values (?, ?, 1, 'b:gen01', ?, ?, ?, 30000, 1)", IDS.guildA, channel, snap, now - 190_000, now - 160_000);
  const users = Array.from({ length: players }, (_, i) => ({ id: `4${tag}${String(i).padStart(6, "0")}`, name: `P${i}` }));
  rig.exec(`insert into trivia_answers (guild_id, channel_id, n, user_id, name, pick, correct, at, ord, points, streak, awarded)
    select ?, ?, 1, json_extract(value, '$.id'), json_extract(value, '$.name'), '0', 1, ?, '', 100, 1, 1 from json_each(?)`, IDS.guildA, channel, now - 185_000, JSON.stringify(users));
}

test("S11: the sweep stops ending stuck rounds when calls run short, and a round's points go out in steps, once each", { skip, timeout: 240_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe(), pool);
  try {
    await rig.command("help");
    // Twenty stuck rounds of ten scorers, each scorer's listener making five calls: more than one event may do.
    for (let i = 0; i < 20; i++) stuckRound(rig, `5000000000000${String(i).padStart(5, "0")}`, 10, String(i).padStart(2, "0"));
    const swept = await rig.schedule("core:sweep");
    assert.equal(swept.outcome.ok, true, swept.outcome.error);
    const used = swept.sql.length + swept.calls.length;
    assert.ok(used < 900, `${used} platform calls in one sweep`);
    const left = rig.query<{ count: number }>("select count(*) as count from trivia_rounds where state <> 'done'")[0]!.count;
    assert.ok(left > 0 && left < 20, `${left} rounds are still stuck: the next hour's sweep ends them`);
    // The next sweeps end the rest.
    for (let i = 0; i < 6 && rig.query<{ count: number }>("select count(*) as count from trivia_rounds where state <> 'done'")[0]!.count > 0; i++) ok(await rig.schedule("core:sweep"));
    for (let i = 0; i < 6 && rig.alarms.has("core:timer"); i++) await rig.alarm();
    assert.equal(rig.query<{ count: number }>("select count(*) as count from trivia_rounds where state <> 'done'")[0]!.count, 0);
  } finally { rig.close(); }
});

test("S11: one round with more scorers than an event has calls for: the points go on from a timer, each scorer once", { skip, timeout: 240_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe(), pool);
  try {
    await rig.command("help");
    stuckRound(rig, IDS.general, 200, "77");
    ok(await rig.schedule("core:sweep"));
    const first = rig.query<{ count: number }>("select count(*) as count from probe_paid")[0]!.count;
    assert.ok(first > 50 && first < 200, `${first} paid in the first event`);
    assert.equal(JSON.parse(rig.query<{ data: string }>("select data from core_timers where module = 'trivia' and kind = 'pay'")[0]!.data).users.length, 200 - first, "the timer carries who is unpaid");
    for (let i = 0; i < 4 && rig.query("select 1 from core_timers where module = 'trivia' and kind = 'pay'").length; i++) ok(await rig.alarm());
    assert.deepEqual(rig.query("select count(*) as count, max(n) as most from probe_paid"), [{ count: 200, most: 1 }]);
  } finally { rig.close(); }
});

test("round 2: a late answer while the round's points are still going out is paid once, and moves nobody else's turn", { skip, timeout: 240_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe(), pool);
  try {
    await rig.command("help");
    stuckRound(rig, IDS.general, 200, "77");
    ok(await rig.schedule("core:sweep"));
    const first = rig.query<{ count: number }>("select count(*) as count from probe_paid")[0]!.count;
    assert.ok(first > 50 && first < 200);
    // Cy answers in time, quickly (so Cy ranks first), while the rest is still unpaid: Cy's points go out once, on their own.
    rig.exec("update trivia_round_questions set asked_at = ?, closes_at = ? where n = 1", Date.now() - 1_000, Date.now() + 60_000);
    assert.match(reply(await rig.click("trivia:a:77:1:0", { user: cy })), /^Locked in\./);
    for (let i = 0; i < 4 && rig.query("select 1 from core_timers where module = 'trivia' and kind = 'pay'").length; i++) ok(await rig.alarm());
    assert.deepEqual(rig.query("select count(*) as count, max(n) as most from probe_paid"), [{ count: 201, most: 1 }]);
  } finally { rig.close(); }
});

test("S11: what a server saw of questions that are gone is cleared by the daily sweep; the cache's and the bank's stay", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    rig.exec(`insert into trivia_questions (guild_id, id, source, topic, language, category, difficulty, kind, question, answer, also, wrong, why, at, used_at)
      values ('', 6, 'ai', 'volcanoes', 'English', '', 'e', 'any', 'Q?', 'A', '[]', '["x","y","z"]', 'w', 0, 5)`);
    rig.exec(`insert into trivia_questions (guild_id, id, source, category, difficulty, kind, question, answer, also, wrong, why, at)
      values (?, 3, 'own', '', 'm', 'typed', 'Own?', 'A', '[]', '[]', 'w', 0)`, IDS.guildA);
    for (const key of ["a:5", "a:6", "q:2", "q:3", "b:gen01"]) rig.exec("insert into trivia_seen (guild_id, qkey, at) values (?, ?, 1)", IDS.guildA, key);
    rig.exec("insert into trivia_benched (guild_id, qkey, state) values (?, 'a:5', 'benched'), (?, 'a:6', 'benched')", IDS.guildA, IDS.guildA);
    ok(await rig.schedule("core:sweep"));
    assert.deepEqual(rig.query<{ qkey: string }>("select qkey from trivia_seen order by qkey").map(row => row.qkey), ["a:6", "b:gen01", "q:3"]);
    assert.deepEqual(rig.query<{ qkey: string }>("select qkey from trivia_benched").map(row => row.qkey), ["a:6"]);
  } finally { rig.close(); }
});

test("copy: one question, one point, one member, staff may stop, a round stopped before its first question, and own questions have no difficulty", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    rig.exec("delete from trivia_questions where guild_id = ?", IDS.guildA);
    rig.exec(`insert into trivia_questions (guild_id, id, source, category, difficulty, kind, question, answer, also, wrong, why, at)
      values (?, 1, 'own', '', 'm', 'any', 'Who founded this server?', 'Mochi', '[]', '["Bo","Cy","Dee"]', 'w', 0)`, IDS.guildA);
    const play = await rig.command("trivia play", { category: "own", questions: 3 }, { user: bo });
    assert.match(reply(play), /## Trivia with our questions\n1 question\. Pick your answer from the buttons\./);
    assert.equal(reply(await rig.command("trivia stop", {}, { user: cy })), "Only Bo, staff or the server's owner can stop this round. It ends after question 1, or by itself when nobody answers.");
    assert.match(reply(await rig.command("trivia questions")), /You have \*\*1\*\* question\. They play/);
    assert.match(reply(await rig.command("trivia points", { action: "give", member: IDS.bo, amount: 1 })), /has 1 point now \(1 this week\)\./);
    // A round stopped while the AI is still writing: before the first question.
    await rig.command("trivia stop", {}, { user: bo });
    rig.decide = (async () => ({ answers: { fine: { type: "noul", noul: 0.95 } } })) as never;
    ok(await rig.command("trivia play", { topic: "volcanoes" }, { user: bo }));
    const stopped = await rig.command("trivia stop", {}, { user: bo });
    assert.match(reply(stopped), /Bo stopped the round before the first question\./);
    assert.doesNotMatch(reply(stopped), /question 0/);
  } finally { rig.close(); }
});

test("an in-time click handled after the round ended scores, and its points go out on the bus too", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe(), pool);
  try {
    await rig.command("help");
    const { card, cardId } = await startRound(rig, { questions: 3 });
    const q1 = JSON.parse(rig.query<{ snap: string }>("select snap from trivia_round_questions where n = 1")[0]!.snap) as { right: number };
    const right = String(components(sends(card)[0]!.message)[q1.right]!.customId);
    await rig.click(right, { messageId: cardId, user: ada });
    dueNow(rig, "close");
    await fireUntil(rig, reveals);
    ok(await rig.command("trivia stop", {}, { user: bo }));
    assert.deepEqual(rig.query("select user_id, n from probe_paid"), [{ user_id: IDS.ada, n: 1 }]);
    // Cy clicked in time (Discord's clock), but the click is handled after the round ended.
    rig.exec("update trivia_round_questions set closes_at = ? where n = 1", Date.now() + 60_000);
    assert.match(reply(await rig.click(right, { messageId: cardId, user: cy })), /^Locked in\./);
    assert.deepEqual(rig.query("select user_id, n from probe_paid order by user_id"), [{ user_id: IDS.ada, n: 1 }, { user_id: IDS.cy, n: 1 }]);
    assert.ok(rig.query<{ points: number }>("select points from trivia_scores where user_id = ?", IDS.cy)[0]!.points > 0);
  } finally { rig.close(); }
});
