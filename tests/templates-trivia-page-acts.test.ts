// Trivia's dashboard and its Discord cards start from the same server. Compare their words, the rows they keep,
// the daily post and its timers. A refused page action must leave the whole database as it found it.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { DecisionItem } from "../src/types.ts";
import { localDate } from "../templates/lib/core/time.ts";
import { planImport } from "../templates/lib/trivia/staff.ts";
import { periodsAt } from "../templates/lib/trivia/store.ts";
import { IDS, TemplateRig, components, lastMessage, textOf, type PagePerson, type Run } from "./template-harness.ts";
import { ADA, BO, CHANNELS, CY, DAY, GUILD, PLAYERS, ZONE, openedWith, seed, seedOther } from "./templates-trivia-page-seed.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const options = { skip, timeout: 180_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const memberNames = new Map<string, string>([[ADA.id, ADA.name], [BO.id, BO.name], [CY.id, CY.name], ...PLAYERS]);
const fetchMember = RecordingDiscordHost.prototype.fetchMember;
RecordingDiscordHost.prototype.fetchMember = async function (this: RecordingDiscordHost, guild: string, id: string) {
  const member = await fetchMember.call(this, guild, id);
  const name = memberNames.get(id);
  return name === undefined ? member : { ...member, name };
};

async function seeded(t: TestContext, now = Date.now()) {
  const rig = await TemplateRig.start(["trivia"], pool);
  t.after(() => {
    try {
      for (const run of rig.runs) {
        assert.deepEqual(run.calls.filter(c => ["dm", "kick", "ban"].includes(c.method)), []);
        assert.deepEqual(run.logs.filter(line => /^error:|\b[A-Z][a-zA-Z]*Error\b|\n\s+at /.test(line)), []);
        if (!run.outcome.ok && run.outcome.reason !== "request") {
          assert.equal(run.outcome.reason, "refused", run.outcome.error);
          const words = run.outcome.error ?? "";
          assert.match(words, /^[A-Z].*[.!?]$/u);
          plain(words);
        }
      }
    } finally { rig.close(); }
  });
  await seed(rig, now);
  return rig;
}

async function twins(t: TestContext) {
  const now = Date.now();
  return { page: await seeded(t, now), card: await seeded(t, now), now };
}

type Args = Record<string, unknown>;
/**
 * A page method as one of the people. A settings save sends what its form opened with (`was`) as the page does, from a
 * tab opened just now (trivia_admin read first), unless the test gives its own; for someone who can't read it, none.
 */
const method = async (rig: TemplateRig, name: string, args: Args, who: PagePerson = "owner") => {
  if (name !== "settings" || Object.hasOwn(args, "was")) return rig.pageAs(who, "method", `trivia_${name}`, args);
  const admin = await rig.pageAs(who, "data", "trivia_admin");
  const was = admin.outcome.ok ? (admin.outcome.result as { settings: Args }).settings : undefined;
  return rig.pageAs(who, "method", `trivia_${name}`, was ? { was, ...args } : args);
};
const ok = (run: Run) => { assert.equal(run.outcome.ok, true, run.outcome.error); return run; };
const message = (run: Run) => textOf(lastMessage(ok(run)));

function plain(words: string) {
  assert.ok(words.length <= 200, words);
  assert.doesNotMatch(words, /<[@#]|<t:|<\/|\*\*|`|\d{15,}|[\n\r]/);
}

function said(run: Run, words: string) {
  assert.deepEqual(ok(run).outcome.result, { done: words });
  plain(words);
}

function state(rig: TemplateRig, guild: string | null = GUILD) {
  const tables = rig.queryIn<{ name: string }>(guild, "select name from sqlite_schema where type = 'table' and (name glob 'trivia_*' or name glob 'core_*') order by name");
  return Object.fromEntries(tables.map(({ name }) => [name, rig.queryIn(guild, `select * from ${name} order by rowid`)]));
}

async function refused(rig: TemplateRig, name: string, args: Args, words: string, who: PagePerson = "owner", reason: "refused" | "request" = "refused") {
  const before = state(rig), shared = state(rig, null);
  const run = await method(rig, name, args, who), { outcome } = run;
  assert.deepEqual([outcome.ok, outcome.reason, outcome.error], [false, reason, words]);
  plain(words);
  assert.deepEqual(state(rig), before, `refused by trivia_${name}`);
  assert.deepEqual(state(rig, null), shared, "shared rows");
  return run;
}

function noWrites(run: Run) {
  assert.deepEqual(run.sql.filter(sql => /\b(insert|replace|update|delete)\s/i.test(sql)), []);
}

const ownRows = (rig: TemplateRig) => rig.query<{ id: number; question: string; answer: string; also: string; wrong: string; category: string; kind: string; added_by: string }>(
  "select id, question, answer, also, wrong, category, kind, added_by from trivia_questions where guild_id = ? and source = 'own' order by id", GUILD);
const reports = (rig: TemplateRig) => ({
  benched: rig.query("select * from trivia_benched order by guild_id, qkey"),
  reports: rig.query("select * from trivia_reports order by guild_id, qkey, user_id"),
  seen: rig.query("select * from trivia_seen order by guild_id, qkey"),
});

const cardId = async (rig: TemplateRig, command: string) => rig.lastMessageId(ok(await rig.command(command)));
type Parts = { question: string; answer: string; also?: readonly string[]; wrong?: readonly string[]; category?: string };
const parts: Parts = { question: "What did our first winner collect?", answer: "Stamps", also: ["Postage stamps", "Stamp sets"], wrong: ["Coins", "Shells", "Badges"], category: "Club history" };
const fields = (item: Parts) => ({ question: item.question, answer: item.answer, trivia_also: item.also ?? [], trivia_wrong: item.wrong ?? [], category: item.category ?? "" });
const addOnCard = (rig: TemplateRig, messageId: string, item: Parts) => rig.click("trivia:q:add", {
  messageId, modal: "trivia-add", fields: { question: item.question, answer: item.answer, also: (item.also ?? []).join(", "), wrong: (item.wrong ?? []).join("\n"), category: item.category ?? "" },
});

test("Adding a question saves the same options and author as the Discord form, and omitting wrong options makes it typed only.", options, async t => {
  const { page, card } = await twins(t), panel = await cardId(card, "trivia questions");
  for (const [id, item, pageWords, cardWords] of [
    [43, parts, "Added. It plays in this server's rounds from now on.", "Added question 43. It plays in Our questions rounds."],
    [44, { question: "What is the oldest club?", answer: "Chess" } as Parts,
      "Added. It's asked typed only, since it has no wrong options.", "Added question 44. It's asked typed only, since it has no wrong options."],
  ] as const) {
    said(await method(page, "question", { what: "add", ...fields(item) }), pageWords);
    assert.equal(message(await addOnCard(card, panel, item)), cardWords);
    assert.deepEqual(ownRows(page), ownRows(card));
    assert.deepEqual(ownRows(page).at(-1), { id, question: item.question, answer: item.answer, also: JSON.stringify(item.also ?? []),
      wrong: JSON.stringify(item.wrong ?? []), category: item.category ?? "", kind: item.wrong ? "any" : "typed", added_by: ADA.id });
  }
});

test("The page and the Add form refuse two wrong options, the right answer among them and a question already in the list.", options, async t => {
  const { page, card } = await twins(t), panel = await cardId(card, "trivia questions");
  for (const [item, words, cardWords] of [
    [{ ...parts, wrong: ["Coins", "Shells"] }, "Give three wrong options, or leave them empty."],
    [{ ...parts, wrong: ["Coins", "STAMPS", "Shells"] }, "One of the wrong options is the right answer."],
    [{ ...parts, question: ownRows(page)[0]!.question }, "That question is in your list already.", "That question is in your list already (question 1)."],
  ] as const) {
    await refused(page, "question", { what: "add", ...fields(item) }, words);
    assert.equal(message(await addOnCard(card, panel, item)), cardWords ?? words);
    assert.deepEqual(ownRows(card), ownRows(page));
  }
});

test("The page refuses to add a question when the question or its answer is blank after trimming spaces.", options, async t => {
  const page = await seeded(t);
  const words = "Write the question and its right answer.";
  for (const item of [{ ...parts, question: " " }, { ...parts, answer: " " }]) {
    await refused(page, "question", { what: "add", ...fields(item) }, words);
  }
});

test("The page refuses to add a question with a wrong option over 80 characters.", options, async t => {
  const page = await seeded(t);
  const item = { ...parts, wrong: ["x".repeat(81), "Coins", "Shells"] };
  const words = "An answer or option is 80 characters at most.";
  await refused(page, "question", { what: "add", ...fields(item) }, words);
});

test("A paste adds exactly the questions planned for the file importer and lists only the first three skip reasons.", options, async t => {
  const rig = await seeded(t), before = ownRows(rig);
  const text = ["Which city hosts the club?|Lima;Lima City|Cusco|Puno|Tacna|History", "Who keeps the records?|Jo",
    before[0]!.question + "|Other", "No answer here|", "Pick a color|Blue|Red|Green", "Pick a road|A|B|C|A"].join("\n");
  const plan = planImport(text, before.map(row => row.question));
  said(await method(rig, "question", { what: "import", text }),
    "Imported 2 questions. Skipped 4. Line 3 is in your list already. Line 4 has no answer. Line 5 has two wrong options, so give three or none.");
  assert.deepEqual(ownRows(rig), [...before, ...plan.adding.map((item, i) => ({
    id: 43 + i, question: item.question, answer: item.answer, also: JSON.stringify(item.also), wrong: JSON.stringify(item.wrong),
    category: item.category, kind: item.wrong.length ? "any" : "typed", added_by: ADA.id,
  }))]);
  await refused(rig, "question", { what: "import", text: "  \n" }, "Paste at least one question, one a line.");
});

test("A long import notice fits in 200 characters even when the first three skip reasons would take more.", options, async t => {
  const rig = await seeded(t), before = ownRows(rig);
  const text = "\n".repeat(1000) + Array(12).fill("Which road?|East|East|South|West").join("\n");
  said(await method(rig, "question", { what: "import", text }),
    "Imported 0 questions. Skipped 12. Line 1001 has the right answer among its wrong options. Line 1002 has the right answer among its wrong options. Line 1003 has the right answer among its wrong…");
  assert.deepEqual(ownRows(rig), before);
});

test("A paste can take the last place on the list and neither Add nor Import can take it past 500 questions.", options, async t => {
  const { page, card } = await twins(t);
  for (const rig of [page, card]) {
    rig.exec(`with recursive ids(n) as (values(43) union all select n+1 from ids where n<499)
      insert into trivia_questions (guild_id,id,source,difficulty,kind,question,answer,at)
      select ?, n, 'own','m','typed','Filler ' || n,'Yes',0 from ids`, GUILD);
    rig.exec("update trivia_ids set last = 499 where guild_id = ?", GUILD);
  }
  const panel = await cardId(card, "trivia questions");
  const full = "You have 500 questions, the most a server can keep. Remove some first.";
  said(await method(page, "question", { what: "import", text: "Last seat?|Yes\nExtra seat?|No" }), "Imported 1 question. Skipped 1. Line 2 and after: the list is full.");
  assert.equal(message(await addOnCard(card, panel, { question: "Last seat?", answer: "Yes" })), "Added question 500. It's asked typed only, since it has no wrong options.");
  assert.equal(ownRows(page).length, 500);
  await refused(page, "question", { what: "add", ...fields(parts) }, full);
  assert.equal(message(await addOnCard(card, panel, parts)), full);
  said(await method(page, "question", { what: "import", text: "One more?|No" }), "Imported 0 questions. Skipped 1. Line 1 and after: the list is full.");
  assert.deepEqual(ownRows(page), ownRows(card));
});

function markSeen(rig: TemplateRig, id: number) {
  rig.exec("insert into trivia_seen (guild_id, qkey, at) values (?, ?, 123)", GUILD, `q:${id}`);
}
function gone(rig: TemplateRig, id: number) {
  assert.ok(!ownRows(rig).some(row => row.id === id));
  for (const rows of Object.values(reports(rig))) assert.ok(!rows.some(row => row.qkey === `q:${id}`));
}

test("Editing a benched question replaces it under a fresh number just as removing it and adding its new words would.", options, async t => {
  const { page, card } = await twins(t), panel = await cardId(card, "trivia questions");
  for (const rig of [page, card]) markSeen(rig, 6);
  const original = ownRows(page).find(row => row.id === 6)!;
  const before = state(page);
  const same = await method(page, "question", { what: "edit", question_id: 6, ...fields({ ...original, also: JSON.parse(original.also), wrong: JSON.parse(original.wrong) }) });
  said(same, "Nothing changed.");
  noWrites(same);
  assert.deepEqual(state(page), before);
  // If the replacement can't be added, the original keeps its number, reports and history.
  await refused(page, "question", { what: "edit", question_id: 6, ...fields({ ...parts, question: ownRows(page)[0]!.question }) }, "That question is in your list already.");
  said(await method(page, "question", { what: "edit", question_id: 6, ...fields(parts) }), "Saved. Its reports start again.");
  ok(await card.click("trivia:q:remove:0", { messageId: panel, values: ["6"] }));
  assert.equal(message(await addOnCard(card, panel, parts)), "Added question 43. It plays in Our questions rounds.");
  gone(page, 6);
  assert.deepEqual(ownRows(page), ownRows(card));
  assert.deepEqual(reports(page), reports(card));
  await refused(page, "question", { what: "edit", question_id: 6, ...fields(parts) }, "That question is gone.");
});

test("Removing an own question clears its reports, bench and seen history just like the card's Remove select.", options, async t => {
  const { page, card } = await twins(t), panel = await cardId(card, "trivia questions");
  for (const rig of [page, card]) markSeen(rig, 7);
  said(await method(page, "question", { what: "remove", question_id: 7 }), "Removed. It's deleted for good, with its reports.");
  assert.ok(message(await card.click("trivia:q:remove:0", { messageId: panel, values: ["7"] })).includes("Removed question 7."));
  gone(page, 7);
  assert.deepEqual(ownRows(page), ownRows(card));
  assert.deepEqual(reports(page), reports(card));
  await refused(page, "question", { what: "remove", question_id: 7 }, "That question is gone.");
});

for (const what of ["keep", "drop"] as const) {
  test(`The page and the card ${what === "keep" ? "keep" : "remove"} built-in, AI and own questions with the same effect on their reports.`, options, async t => {
    const { page, card } = await twins(t);
    for (const [key, benched] of [["b:sci07", true], ["a:1", false], ["q:6", true]] as const) {
      // A card already open can outlive a bench. Open it while the AI question is benched, then restore the seed's
      // one report so the button and the page start the action from identical rows.
      if (!benched) card.exec("insert into trivia_benched (guild_id, qkey, state) values (?, ?, 'benched')", GUILD, key);
      const panel = await cardId(card, "trivia questions");
      const detail = ok(await card.click("trivia:q:bench", { messageId: panel, values: [key] }));
      const button = `trivia:q:${what}:${key}`;
      assert.ok(components(lastMessage(detail)).some(component => component.customId === button));
      if (!benched) card.exec("delete from trivia_benched where guild_id = ? and qkey = ?", GUILD, key);
      assert.deepEqual(reports(page), reports(card));
      const keep = what === "keep", dropped = "Removed. It won't be asked here again.", kept = "Kept. It's back in rounds.";
      const words = keep ? (benched ? kept : "Kept. Its reports are cleared.") : (key === "q:6" ? "Removed. It's deleted for good, with its reports." : dropped);
      said(await method(page, "question", { what, key }), words);
      assert.ok(message(await card.click(button, { messageId: panel })).includes(keep ? kept : dropped));
      assert.deepEqual(reports(page), reports(card));
      assert.deepEqual(ownRows(page), ownRows(card));
      const bench = reports(page).benched.find(row => row.qkey === key);
      if (keep) {
        assert.equal(bench?.state, benched ? "kept" : undefined);
        assert.ok(!reports(page).reports.some(row => row.qkey === key));
      } else if (key === "q:6") gone(page, 6);
      else assert.equal(bench?.state, "removed");
      await refused(page, "question", { what, key }, "That question is gone.");
    }
    await refused(page, "question", { what, key: "q:2" }, "That question is gone.");
    await refused(page, "question", { what, key: "q:bad" }, "That didn't work. Reload the page and try again.");
  });
}

const scores = (rig: TemplateRig) => rig.query("select * from trivia_scores order by guild_id, user_id");
const periods = (rig: TemplateRig) => rig.query("select * from trivia_periods order by guild_id, period, user_id");

test("Giving, taking and resetting points from the picker or a leaderboard row changes the same scores and periods as the command.", options, async t => {
  const { page, card, now } = await twins(t), { week, month } = periodsAt(now, ZONE);
  for (const [what, amount, all, thisWeek, thisMonth] of [
    ["give", 500, 2650, 920, 1530], ["take", 1000, 1650, 0, 530], ["take", 100000, 0, 0, 0],
  ] as const) {
    const line = `has ${all.toLocaleString("en-US")} points now (${thisWeek} this week).`;
    const target = what === "give" ? { what, trivia_member: BO.id } : { action: what, member: BO.id };
    said(await method(page, "points", { ...target, amount }), `Bo ${line}`);
    assert.equal(message(await card.command("trivia points", { action: what, member: BO.id, amount })), `<@${BO.id}> ${line}`);
    assert.deepEqual(scores(page), scores(card));
    assert.deepEqual(periods(page), periods(card));
    assert.equal(scores(page).find(row => row.user_id === BO.id)?.points, all);
    for (const [period, value] of [[week, thisWeek], [month, thisMonth]] as const) {
      assert.equal(periods(page).find(row => row.user_id === BO.id && row.period === period)?.points, value);
    }
  }
  await refused(page, "points", { action: "take", what: "give", member: BO.id, amount: 1 }, "That didn't work. Reload the page and try again.");
  said(await method(page, "points", { action: "reset", member: BO.id }), "Bo's trivia points and streaks are reset.");
  assert.equal(message(await card.command("trivia points", { action: "reset", member: BO.id })), `<@${BO.id}>'s trivia points and streaks are reset.`);
  assert.deepEqual(scores(page), scores(card));
  assert.deepEqual(periods(page), periods(card));
  assert.ok(![...scores(page), ...periods(page)].some(row => row.user_id === BO.id));
});

test("Reset everyone clears all 44 members' points and periods in this server through either entry point.", options, async t => {
  const { page, card } = await twins(t);
  await seedOther(page);
  const other = state(page, IDS.guildB), confirm = ok(await card.command("trivia points", { action: "reset" }));
  const words = "Trivia points reset for 44 members.";
  said(await method(page, "points", { everyone: true }), words);
  assert.ok(message(await card.click("trivia:reset-all", { messageId: card.lastMessageId(confirm) })).includes(words));
  assert.deepEqual([scores(page), periods(page), scores(card), periods(card)], [[], [], [], []]);
  assert.deepEqual(state(page, IDS.guildB), other);
});

test("Points refuse invalid amounts, bots, absent people without scores and a member lookup Discord could not answer.", options, async t => {
  const { page, card } = await twins(t);
  const words = "Give an amount from 1 to 100,000.";
  for (const amount of [0, 100001]) {
    await refused(page, "points", { what: "give", member: BO.id, amount }, words);
    assert.equal(message(await card.command("trivia points", { action: "give", member: BO.id, amount })), words);
  }
  const bot = "300000000000000010", absent = "300000000000000011", host = RecordingDiscordHost.prototype;
  const original = host.fetchMember;
  t.mock.method(host, "fetchMember", async function (this: RecordingDiscordHost, guild: string, id: string) {
    const member = await original.call(this, guild, id);
    return id === bot ? { ...member, bot: true } : member;
  });
  page.inServer.set(`${GUILD}:${absent}`, null);
  await refused(page, "points", { what: "give", member: bot, amount: 1 }, "Bots don't play trivia.");
  await refused(page, "points", { what: "give", member: absent, amount: 1 }, "They aren't in this server, and they have no trivia points here.");
  page.refusals.set(`fetchMember:${BO.id}`, "Discord is busy");
  await refused(page, "points", { what: "reset", member: BO.id }, "Discord didn't answer. Try again in a minute.");
});

const notifyOn = "Done. I'll mention you when each question of the day posts.";
const bellOn = "Done. I'll mention you when each daily question posts. Press 🔔 again to stop.";
const notifyOff = "Done. No more mentions for the daily question.";

test("The notification switch affects only the presser, matches the bell and can be turned on twice.", options, async t => {
  const { page, card } = await twins(t), before = scores(page);
  for (const on of [true, false]) {
    said(await method(page, "notify", { on }, "member"), on ? notifyOn : notifyOff);
    assert.equal(message(await card.click("trivia:notify", { user: CY })), on ? bellOn : notifyOff);
    assert.deepEqual(scores(page), scores(card));
    assert.deepEqual(scores(page).filter(row => row.user_id !== CY.id), before);
    assert.equal(scores(page).find(row => row.user_id === CY.id)?.notify, Number(on));
    if (on) {
      const again = await method(page, "notify", { on }, "member");
      said(again, notifyOn);
      noWrites(again);
    }
  }
  await refused(page, "notify", {}, "The method's args: $.on: required", "member", "request");
});

test("The forty-first person is refused on the switch and the bell until someone turns mentions off.", options, async t => {
  const { page, card } = await twins(t);
  for (const rig of [page, card]) rig.exec("update trivia_scores set notify = user_id in (select user_id from trivia_scores order by user_id limit 40)");
  const full = "The list is full, sorry. 40 people get mentioned at most.";
  await refused(page, "notify", { on: true }, full, "member");
  assert.equal(message(await card.click("trivia:notify", { user: CY })), full);
  said(await method(page, "notify", { on: false }), notifyOff);
  assert.equal(message(await card.click("trivia:notify", { user: ADA })), notifyOff);
  said(await method(page, "notify", { on: true }, "member"), notifyOn);
  assert.equal(message(await card.click("trivia:notify", { user: CY })), bellOn);
  assert.deepEqual(scores(page), scores(card));
  assert.equal(scores(page).filter(row => row.notify === 1).length, 40);
});

const stored = (rig: TemplateRig): Args => JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'trivia'", GUILD)[0]!.value);
const settingWrites = (run: Run) => run.sql.filter(sql => /^(insert into|update) core_settings\b/i.test(sql.trim()));
const due = (rig: TemplateRig, kind: "daily" | "gen") => rig.query<{ due: number }>(
  "select due from core_timers where module = 'trivia' and guild = ? and kind = ? and key = ?", GUILD, kind, kind === "gen" ? "daily" : "")[0]?.due;
const used = (rig: TemplateRig) => rig.query<{ ai_rounds: number }>(
  "select ai_rounds from trivia_usage where guild_id = ? and date = ?", GUILD, localDate(Date.now(), ZONE))[0]?.ai_rounds;

type PanelValue = { action: "set"; values: string[] } | { action: "ask"; typed: string; modal: "core-text" | "core-value" } | { action: "flip" };
const pick = (...values: string[]): PanelValue => ({ action: "set", values });
const typeValue = (typed: string, modal: "core-text" | "core-value" = "core-text"): PanelValue => ({ action: "ask", typed, modal });
function changePanel(rig: TemplateRig, messageId: string, key: string, value: PanelValue) {
  return rig.click(`core:s:${value.action}:trivia:${key}`, { messageId,
    ...(value.action === "set" ? { values: value.values } : value.action === "ask" ? { modal: value.modal, fields: { value: value.typed } } : {}) });
}

test("All twelve page settings store the values their pickers, forms and switches store in Discord.", options, async t => {
  const { page, card } = await twins(t), panel = await cardId(card, "settings");
  const choices: Array<[string, string, unknown, PanelValue, string]> = [
    ["answerMode", "answerMode", "typed", pick("typed"), "How people answer"],
    ["questions", "questions", 7, typeValue("7", "core-value"), "Questions a round"],
    ["questionTime", "trivia_questionTime", 45000, typeValue("45s", "core-value"), "Time to answer"],
    ["difficulty", "difficulty", "hard", pick("hard"), "Difficulty"],
    ["channels", "trivia_channels", [IDS.general, CHANNELS.offTopic], pick(IDS.general, CHANNELS.offTopic), "Trivia channels"],
    ["language", "language", "Français", typeValue(" Français "), "Language for AI questions"],
    ["aiRounds", "aiRounds", 8, typeValue("8", "core-value"), "AI rounds a day"],
    ["dailyChannel", "trivia_dailyChannel", CHANNELS.offTopic, pick(CHANNELS.offTopic), "Daily question channel"],
    ["dailyHour", "dailyHour", "20", pick("20"), "Daily question time"],
    ["dailySource", "dailySource", "own", pick("own"), "Daily questions from"],
    ["dailyTopic", "dailyTopic", "Volcanoes", typeValue("Volcanoes"), "Daily topic"],
    ["weekly", "weekly", false, { action: "flip" }, "Weekly results"],
  ];
  const sent: Args = {};
  for (const [key, arg, value, control, label] of choices) {
    // Resend unchanged fields along with the next change, as a complete page form does.
    sent[arg] = value;
    const before = stored(page);
    const run = await method(page, "settings", sent);
    said(run, "Saved.");
    assert.equal(settingWrites(run).length, 1, key);
    assert.ok(message(await changePanel(card, panel, key, control)).includes(`Saved: ${label}.`));
    assert.deepEqual(stored(page), { ...before, [key]: value });
    assert.deepEqual(stored(page), stored(card));
    if (key === "dailyChannel" || key === "dailyHour") {
      const when = due(page, "daily");
      assert.ok(when && when > Date.now() && when <= Date.now() + 25 * 3_600_000);
      assert.equal(when, due(card, "daily"));
      assert.equal(new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(when),
        key === "dailyChannel" ? "18:00" : "20:00");
    }
  }
  const again = await method(page, "settings", sent);
  said(again, "Nothing changed.");
  noWrites(again);
});

test("An invalid setting refuses the entire form and turning the daily question back on requires a channel.", options, async t => {
  const { page, card } = await twins(t), panel = await cardId(card, "settings");
  await refused(page, "settings", { answerMode: "typed", questions: 21, daily: false }, "Questions a round takes a whole number from 3 to 20.");
  said(await method(page, "settings", { daily: false }), "Saved.");
  ok(await changePanel(card, panel, "dailyChannel", pick()));
  assert.deepEqual(stored(page), stored(card));
  assert.equal(stored(page).dailyChannel, null);
  assert.equal(due(page, "daily"), undefined);
  await refused(page, "settings", { daily: true }, "Pick a channel for the question of the day.");
  said(await method(page, "settings", { daily: true, trivia_dailyChannel: CHANNELS.offTopic }), "Saved.");
  ok(await changePanel(card, panel, "dailyChannel", pick(CHANNELS.offTopic)));
  assert.deepEqual(stored(page), stored(card));
  assert.equal(due(page, "daily"), due(card, "daily"));
  const kept = await method(page, "settings", { daily: true });
  said(kept, "Nothing changed.");
  noWrites(kept);
});

test("A new channel must be one of this server's that the bot can see, of the setting's kinds (core.checkSettingIn, one read), even sent without the page's picker; a refused form saves nothing; a channel left as it is asks Discord nothing", options, async t => {
  const page = await seeded(t);
  // The seed's channels are listed as text (serverChannels); the voice channel Lounge is listed too, for this test.
  const listChannels = RecordingDiscordHost.prototype.listChannels;
  RecordingDiscordHost.prototype.listChannels = async function (guild) {
    return [...await listChannels.call(this, guild),
      { id: IDS.lounge, guild: String(guild ?? GUILD), name: "Lounge", type: "voice" as const, topic: null, category: null, slowmode: 0, nsfw: false, position: 99, overwrites: [] }];
  };
  try {
    const reads = (run: Run) => run.calls.filter(call => ["listChannels", "getChannel"].includes(call.method)).map(call => call.method);
    const daily = "Daily question channel takes a channel of this server that the bot can see (text or announcement), or none.";
    // rig.pageAs runs the method as any call would, without the page API's picker check: a bot can have the method
    // without the page. Another server's channel isn't listed, so it is read on its own (getChannel needs `channels`,
    // which trivia hasn't: a no); a voice channel is listed, of a kind the question of the day doesn't take.
    for (const [args, words, asked] of [
      [{ daily: true, trivia_dailyChannel: IDS.otherGeneral }, daily, ["listChannels", "getChannel"]],
      [{ daily: true, trivia_dailyChannel: IDS.lounge }, daily, ["listChannels"]],
      [{ trivia_channels: [CHANNELS.night, IDS.otherGeneral] }, "Trivia channels takes up to 25 channels of this server that the bot can see.", ["listChannels", "getChannel"]],
      // Beside a change that passes (the difficulty, checked first): nothing is saved, as every check comes first.
      [{ difficulty: "hard", trivia_dailyChannel: IDS.otherGeneral }, daily, ["listChannels", "getChannel"]],
    ] as const) assert.deepEqual(reads(await refused(page, "settings", args, words)), asked, JSON.stringify(args));
    // The server's own: saved after one read of its channels.
    const moved = await method(page, "settings", { trivia_channels: [CHANNELS.night, CHANNELS.movies] });
    said(moved, "Saved.");
    assert.deepEqual(reads(moved), ["listChannels"]);
    const today = await method(page, "settings", { daily: true, trivia_dailyChannel: CHANNELS.offTopic });
    said(today, "Saved.");
    assert.deepEqual([stored(page).channels, stored(page).dailyChannel, reads(today)], [[CHANNELS.night, CHANNELS.movies], CHANNELS.offTopic, ["listChannels"]]);
    const kept = await method(page, "settings", { trivia_channels: [CHANNELS.night, CHANNELS.movies], trivia_dailyChannel: CHANNELS.offTopic });
    said(kept, "Nothing changed.");
    assert.deepEqual(reads(kept), []);
  } finally { RecordingDiscordHost.prototype.listChannels = listChannels; }
});

test("A form from a tab opened before a /settings change saves only what was changed in it: the daily question turned off in /settings stays off when the old tab changes only the hour, and the trivia channels picked since stay.", options, async t => {
  const rig = await seeded(t), panel = await cardId(rig, "settings");
  // Bo's tab opens with the question of the day on in #daily at 18:00, and rounds in any channel.
  const was = await openedWith(rig);
  assert.deepEqual([was.dailyChannel, was.dailyHour, was.channels, was.weekly], [CHANNELS.daily, "18", [], true]);
  // Ada turns the question of the day off and picks the trivia channels in /settings.
  ok(await changePanel(rig, panel, "dailyChannel", pick()));
  ok(await changePanel(rig, panel, "channels", pick(CHANNELS.night)));
  assert.deepEqual([stored(rig).dailyChannel, due(rig, "daily")], [null, undefined]);
  // Bo changes only the hour. The old tab sends the rest as it opened: on, in #daily.
  const hour = await method(rig, "settings", { was, daily: true, trivia_dailyChannel: CHANNELS.daily, dailyHour: "9", dailySource: was.dailySource });
  said(hour, "Saved.");
  assert.deepEqual([stored(rig).dailyChannel, stored(rig).dailyHour], [null, "9"], "still off, at the new hour");
  assert.equal(due(rig, "daily"), undefined, "no daily timer comes back");
  assert.equal(hour.calls.filter(call => ["listChannels", "getChannel"].includes(call.method)).length, 0, "an unchanged channel is never checked");
  // The old Rounds form, changing only the difficulty, keeps Ada's channels.
  said(await method(rig, "settings", { was, answerMode: was.answerMode, questions: was.questions, trivia_questionTime: was.questionTime, difficulty: "hard", trivia_channels: was.channels }), "Saved.");
  assert.deepEqual([stored(rig).difficulty, stored(rig).channels], ["hard", [CHANNELS.night]]);
  // The old tab's form sent as it opened: nothing changed, nothing written, though what is stored differs from it.
  const untouched = await method(rig, "settings", { was, daily: true, trivia_dailyChannel: CHANNELS.daily, dailyHour: was.dailyHour, dailySource: was.dailySource });
  said(untouched, "Nothing changed.");
  noWrites(untouched);
  assert.deepEqual([stored(rig).dailyChannel, stored(rig).dailyHour], [null, "9"]);
  // Its switch sends the one value it turns to.
  said(await method(rig, "settings", { was, weekly: false }), "Saved.");
  assert.equal(stored(rig).weekly, false);
});

test("A settings save without what its form opened with is refused in the page's reload words, and one of another shape is turned away before the bot runs; nothing changes.", options, async t => {
  const rig = await seeded(t);
  const before = state(rig);
  const bare = await rig.pageAs("owner", "method", "trivia_settings", { difficulty: "hard" });
  assert.deepEqual([bare.outcome.ok, bare.outcome.reason, bare.outcome.error], [false, "refused", "That didn't work. Reload the page and try again."]);
  for (const was of ["mixed", ["mixed"], { difficulty: 3 }, { championRole: IDS.roleA }, { nope: true }]) {
    const run = await rig.pageAs("owner", "method", "trivia_settings", { was, difficulty: "hard" });
    assert.deepEqual([run.outcome.ok, run.outcome.reason], [false, "request"], JSON.stringify(was));
  }
  assert.deepEqual(state(rig), before);
});

test("The daily timer mentions exactly the subscribed people in its channel post.", options, async t => {
  // Day 30 was posted yesterday so the next scheduled post has a new local date even just before the chosen hour.
  const rig = await seeded(t, Date.now() - DAY);
  said(await method(rig, "notify", { on: false }), notifyOff);
  said(await method(rig, "notify", { on: true }, "member"), notifyOn);
  said(await method(rig, "settings", { trivia_dailyChannel: CHANNELS.offTopic, dailyHour: "20", weekly: false }), "Saved.");
  const expected = scores(rig).filter(row => row.notify === 1).map(row => row.user_id);
  assert.ok(expected.includes(CY.id) && !expected.includes(ADA.id));
  // Fire this daily timer, even if an earlier alarm was armed before the channel changed.
  const when = due(rig, "daily");
  assert.ok(when);
  rig.alarms.set("core:timer", when);
  const run = await rig.alarm();
  assert.ok(run);
  const posts = ok(run).actions.flatMap(action => action.type === "send" ? [action] : []);
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.channel, CHANNELS.offTopic);
  const body = textOf(posts[0]!.message);
  assert.match(body, /Day 31 ·/);
  assert.deepEqual([...body.matchAll(/<@(\d+)>/g)].map(match => match[1]), expected);
});

function recordWriter(rig: TemplateRig) {
  const prompts: string[] = [];
  rig.ai = async request => {
    prompts.push(String(request.prompt));
    return { text: "", json: { qs: [{ q: "What is the scientific study of landforms called?", a: "Geomorphology",
      w: ["Ornithology", "Botany", "Astronomy"], d: "e", why: "It studies the shape of Earth's surface." }] } };
  };
  const approve = (item: DecisionItem) => ({
    answers: Object.fromEntries(Object.keys(item.questions).map(key => [key, { type: "noul" as const, noul: 1 }])),
  });
  rig.decide = async request => "items" in request ? { results: request.items.map(approve) } : approve(request);
  return prompts;
}

async function fireGen(rig: TemplateRig) {
  const when = due(rig, "gen");
  assert.ok(when, "a daily gen timer is due");
  rig.alarms.set("core:timer", when);
  const fired = await rig.alarm();
  assert.ok(fired);
  ok(fired);
}

test("The page and the settings panel each spend the last two AI rounds on two new topics and defer the third.", options, async t => {
  const { page, card } = await twins(t), panel = await cardId(card, "settings");
  const pageWrites = recordWriter(page), cardWrites = recordWriter(card);
  said(await method(page, "settings", { aiRounds: 8, dailySource: "topic" }), "Saved.");
  ok(await changePanel(card, panel, "aiRounds", typeValue("8", "core-value")));
  ok(await changePanel(card, panel, "dailySource", pick("topic")));
  assert.deepEqual([used(page), used(card)], [6, 6]);
  for (const [topic, count] of [["Volcanoes", 7], ["Glaciers", 8]] as const) {
    const before = Date.now();
    said(await method(page, "settings", { dailyTopic: topic }), `Saved. I'm writing questions about ${topic} now.`);
    assert.ok(message(await changePanel(card, panel, "dailyTopic", typeValue(topic))).includes("Saved: Daily topic."));
    assert.deepEqual([used(page), used(card)], [count, count]);
    for (const rig of [page, card]) {
      const when = due(rig, "gen");
      assert.ok(when && when >= before && when <= Date.now() + 2_000, "one batch due now");
    }
    const again = await method(page, "settings", { dailyTopic: topic });
    said(again, "Nothing changed.");
    noWrites(again);
    assert.equal(used(page), count);
    await fireGen(page);
    await fireGen(card);
    assert.equal(pageWrites.length, count - 6);
    assert.deepEqual(pageWrites, cardWrites);
    assert.ok(pageWrites.at(-1)!.includes(topic));
    assert.deepEqual([due(page, "gen"), due(card, "gen")], [undefined, undefined]);
    for (const rig of [page, card]) {
      assert.deepEqual(rig.query("select answer from trivia_questions where guild_id = '' and source = 'ai' and topic = ?", topic.toLowerCase()),
        [{ answer: "Geomorphology" }]);
    }
  }
  said(await method(page, "settings", { dailyTopic: "Mountains" }), "Saved. Today's AI rounds are used up, so I'll write questions about Mountains after the next question of the day posts.");
  ok(await changePanel(card, panel, "dailyTopic", typeValue("Mountains")));
  for (const rig of [page, card]) {
    assert.equal(stored(rig).dailyTopic, "Mountains");
    assert.equal(used(rig), 8);
    assert.equal(due(rig, "gen"), undefined);
  }
});

test("Submitting the same topic repeatedly through /settings never takes trivia_usage.ai_rounds past aiRounds, and once the rounds are used up a submit sets no gen timer and adds no questions.", options, async t => {
  const rig = await seeded(t), panel = await cardId(rig, "settings");
  const aiRounds = 8, topic = typeValue("Clouds"), writes = recordWriter(rig);
  ok(await changePanel(rig, panel, "aiRounds", typeValue(String(aiRounds), "core-value")));
  ok(await changePanel(rig, panel, "dailySource", pick("topic")));
  for (const count of [7, aiRounds]) {
    assert.ok(message(await changePanel(rig, panel, "dailyTopic", topic)).includes("Saved: Daily topic."));
    assert.equal(used(rig), count);
    await fireGen(rig);
  }
  const questions = "select * from trivia_questions order by guild_id, id";
  const before = rig.query(questions), batches = writes.length;
  for (let n = 0; n < 2; n++) {
    assert.ok(message(await changePanel(rig, panel, "dailyTopic", topic)).includes("Saved: Daily topic."));
    assert.equal(used(rig), aiRounds);
    assert.equal(due(rig, "gen"), undefined);
    assert.equal(writes.length, batches);
    assert.deepEqual(rig.query(questions), before);
  }
});

test("After quick topic saves, the writer runs at most as many batches as the AI rounds counted, and the count stays within the daily limit.", options, async t => {
  const rig = await seeded(t), prompts = recordWriter(rig);
  const aiRounds = 8, before = used(rig) ?? 0;
  said(await method(rig, "settings", { aiRounds, dailySource: "topic", dailyTopic: "Clouds" }), "Saved. I'm writing questions about Clouds now.");
  said(await method(rig, "settings", { dailyTopic: "Tides" }), "Saved. I'm writing questions about Tides now.");
  said(await method(rig, "settings", { dailyTopic: "Lakes" }), "Saved. Today's AI rounds are used up, so I'll write questions about Lakes after the next question of the day posts.");
  for (let n = before; n < aiRounds && due(rig, "gen") !== undefined; n++) await fireGen(rig);
  assert.equal(due(rig, "gen"), undefined);
  const counted = used(rig) ?? 0;
  assert.ok(prompts.length > 0);
  assert.ok(prompts.length <= counted - before);
  assert.ok(counted <= aiRounds);
});

test("Zero AI rounds defers the saved topic and explains when writing can resume with the daily question on or off.", options, async t => {
  const rig = await seeded(t);
  for (const [daily, topic, words] of [
    [true, "Space", "Saved. AI rounds a day is 0, so I'll write questions about Space after the next question of the day posts."],
    [false, "Stars", "Saved. AI rounds a day is 0, so I'll write questions about Stars once the question of the day is on and posts."],
  ] as const) {
    said(await method(rig, "settings", { daily, aiRounds: 0, dailySource: "topic", dailyTopic: topic }), words);
    assert.equal(stored(rig).dailyTopic, topic);
    assert.equal(used(rig), 6);
    assert.equal(due(rig, "gen"), undefined);
  }
});

test("The topic in the confirmation is cleaned, put on one line and cut to forty characters.", options, async t => {
  const rig = await seeded(t);
  const start = "Deep space ", topic = "Deep\u202e\nspace\u0002   " + "x".repeat(60);
  const short = start + "x".repeat(39 - start.length) + "…";
  said(await method(rig, "settings", { dailySource: "topic", dailyTopic: topic }), `Saved. I'm writing questions about ${short} now.`);
  assert.equal(stored(rig).dailyTopic, topic);
});

test("The confirmation shows the topic on one line, cut to forty characters, with controls removed and literal asterisks kept.", options, async t => {
  const rig = await seeded(t);
  const topic = "Deep\u202e\n**bold**\u0002 " + "x".repeat(60);
  const short = "Deep **bold** " + "x".repeat(25) + "…";
  const run = ok(await method(rig, "settings", { dailySource: "topic", dailyTopic: topic }));
  assert.deepEqual(run.outcome.result, { done: `Saved. I'm writing questions about ${short} now.` });
});
