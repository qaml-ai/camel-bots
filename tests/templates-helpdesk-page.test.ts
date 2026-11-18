// The help desk's compiled page and every answer its readers see, including empty and preview servers,
// private questions, plain text, and the only read that asks Discord for channel names.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, prunePage, type PageNode, type PageProp } from "../src/shared/pages/tree.ts";
import { CHAT_MODULE, COPY, DAILY_ANSWERS, PAGE } from "../templates/lib/helpdesk/config.ts";
import { SETTINGS } from "../templates/lib/helpdesk/settings.ts";
import { dashboardUi } from "../templates/lib/helpdesk/dashboard.ts";
import type { Note, Question } from "../templates/lib/helpdesk/store.ts";
import { checkBotClean, IDS, pageBudgetProblems, type TemplateRig } from "./template-harness.ts";
import {
  ASKER, DAY, FAQ, HELP, KAI, RULES, STAFF, alsoVerify, distressWords, freshWords, isoDay, oldWords, pool, privateWords,
  ok, read, requestProblem, seedBusy, setSettings, skip, start, writeRows, type Answer, type Args,
} from "./templates-helpdesk-page-rig.ts";

const options = { skip, timeout: 300_000 };
const guild = IDS.guildA;
async function compile() {
  const { files } = await assembleTemplate(["helpdesk"]);
  return checkBotClean(files, { pool });
}
let checked: ReturnType<typeof compile> | undefined;
const compiled = () => checked ??= compile();
let sharedRig: TemplateRig | undefined;
test.after(() => sharedRig?.close());
async function makeBoard() {
  const rig = sharedRig = await start();
  return { rig, seed: await seedBusy(rig) };
}
let seeded: ReturnType<typeof makeBoard> | undefined;
const board = () => seeded ??= makeBoard();

function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const literal = (p: PageProp | undefined) => p && "lit" in p ? p.lit : undefined;
/** A question as the question window's markdown shows it: Discord's quote, line by line. */
const md = (text: string) => text.split("\n").map(line => `> ${line}`).join("\n");
const firstPage = { page: 1, limit: 10 };
const fetches: Array<[string, Args]> = [
  ["helpdesk_overview", {}], ["helpdesk_questions", { view: "waiting", ...firstPage }],
  ["helpdesk_questions", { view: "unanswered", ...firstPage }],
  ["helpdesk_notes", { source: "all", show: "all", order: "used", ...firstPage }],
  ["helpdesk_questions", { view: "all", what: "all", rating: "all", ...firstPage }],
];

test("the help desk bot, page and all, checks with no problems and no warnings", options, async () => {
  const { problems, warnings, pages } = await compiled();
  console.log(JSON.stringify({ problems, warnings, pages: pages?.map(p => p.id) }, null, 2));
  assert.deepEqual([problems, warnings], [[], []]);
});

test("the compiled page has its five fetches in tab order, four methods and the cards' button labels", options, async () => {
  const bot = await compiled(), page = bot.pages!.find(p => p.id === "helpdesk")!;
  assert.deepEqual([page.access, literal(page.title)], ["guildAdmin", "Help desk"]);
  const tree = [...nodes(page.root)];
  const counts: Record<string, number> = {};
  for (const node of tree) counts[node.t] = (counts[node.t] ?? 0) + 1;
  assert.deepEqual(counts, { Page: 1, Section: 33, Text: 69, Button: 16, Chart: 1, DiscordLink: 3, Field: 34, FieldList: 1, Form: 7,
    List: 4, Person: 6, Progress: 1, Stat: 7, Switch: 1, Tab: 5, Table: 1, Tabs: 1, Tag: 3, Window: 2 });
  assert.deepEqual(page.data.map(f => [f.name, Object.fromEntries(Object.entries(f.args).map(([k, v]) => [k, literal(v)]))]), fetches);
  const methods = ["helpdesk_add", "helpdesk_note", "helpdesk_question", "helpdesk_settings"];
  assert.deepEqual([...page.methods].sort(), methods);
  const ui = bot.manifest!.ui!;
  assert.deepEqual(Object.keys(ui.data).sort(), ["helpdesk_notes", "helpdesk_overview", "helpdesk_questions"]);
  assert.deepEqual(Object.keys(ui.methods).sort(), methods);
  assert.deepEqual(pageBudgetProblems({ helpdesk: ui }), []);
  for (const entry of [...Object.values(dashboardUi.data!), ...Object.values(dashboardUi.methods!)]) assert.deepEqual(entry.needs, ["manageServer"]);
  for (const capability of ["roles", "moderation", "messages", "channels", "manageChannels"]) assert.ok(!Object.hasOwn(bot.manifest!, capability), capability);
  const labels = { take: COPY.take, done: COPY.done, dismiss: COPY.dismiss, answer: COPY.answer };
  assert.deepEqual(labels, { take: "I'll take it", done: "Done", dismiss: "Dismiss", answer: "Answer" });
  for (const [action, words] of Object.entries(labels)) {
    const buttons = tree.filter(n => {
      const args = n.p?.args;
      return n.t === "Button" && literal(n.p?.action) === "helpdesk_question" && args && "args" in args && literal(args.args.action) === action;
    });
    assert.ok(buttons.length > 0, action);
    for (const b of buttons) assert.equal(literal(b.p?.label), words);
  }
});

test("the whole page survives pruning for managers and owners, and every preview fetch respects the viewer", options, async () => {
  const bot = await compiled(), page = bot.pages!.find(p => p.id === "helpdesk")!, ui = bot.manifest!.ui!;
  const access = {
    data: Object.fromEntries(Object.entries(ui.data).map(([k, v]) => [k, v.access])),
    methods: Object.fromEntries(Object.entries(ui.methods).map(([k, v]) => [k, v.access])),
  };
  for (const a of [...Object.values(access.data), ...Object.values(access.methods)]) assert.equal(a, "guildAdmin");
  assert.equal(prunePage(page, "member", access), null);
  for (const as of ["owner", "guildAdmin"] as const) assert.deepEqual(prunePage(page, as, access), page);
  const { rig } = await board();
  for (const fetch of page.data) {
    const args = Object.fromEntries(Object.entries(fetch.args).map(([k, v]) => [k, literal(v)]));
    for (const who of ["owner", "manager", "member"] as const) {
      const run = await rig.pageAs(who, "data", fetch.name, args, { preview: true });
      if (who === "member") assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql], [false, "request", [], []]);
      else {
        assert.equal(run.outcome.ok, true, run.outcome.error);
        assert.deepEqual(run.outcome.result, await read(rig, fetch.name.slice(9), args, who));
      }
    }
  }
});

test("the overview counts the month's questions, ratings, notes and synced messages", options, async () => {
  const { rig, seed } = await board();
  const week = seed.days.filter(d => d.day >= isoDay(seed.now - 7 * DAY));
  const total = (field: "asked" | "written" | "quoted" | "helpful" | "unhelpful") => week.reduce((n, d) => n + d[field], 0);
  const used = new Set(rig.query<Question>("select * from helpdesk_questions where guild_id = ? and asked_at >= ?", guild, seed.now - 7 * DAY)
    .flatMap(q => JSON.parse(q.notes) as number[]));
  const answer = await read(rig, "overview");
  assert.deepEqual(answer, {
    waiting: seed.waiting.length, unanswered: 3, asked: total("asked"), answered: total("written") + total("quoted"), helped: total("helpful"), unhelped: total("unhelpful"),
    asked_hint: PAGE.askedOf(total("asked")), ...(total("unhelpful") ? { unhelped_hint: PAGE.saidNot(total("unhelpful")) } : {}),
    written: seed.days.at(-1)!.written, daily_answers: 300, ping_on: false, notes: 40, notes_unit: PAGE.notesUnit(250), flagged: 2,
    used_week: used.size, used_unit: PAGE.notesUnit(40), synced: [{ id: RULES, channel_id: RULES, notes_line: PAGE.syncedNotes(12) }],
    files_line: PAGE.files("import-notes", "export-notes"), staff_roles_line: PAGE.staffRoles([IDS.roleA]), show_help_channels: true, show_ping_role: false, days_any: true,
    settings: { helpChannels: [HELP, FAQ], staffChannel: STAFF, answerAddressed: true, topic: "Lantern Club walks and open studios", confidence: "balanced",
      whenUnknown: "say", unknownToStaff: "each", dailyAnswers: 300, perPerson: 15, staffRoles: [IDS.roleA], timezone: "Europe/London" },
    days: seed.days.map(d => ({ id: d.day, label: new Date(d.day).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }),
      written: d.written, quoted: d.quoted, unknown: d.unknown + d.unsure, handed: d.handed })),
  });
  assert.equal(answer.days.length, 30);
  assert.equal(answer.days.at(-1)!.id, isoDay(Date.now()));
  assert.equal(seed.days.reduce((sum, d) => sum + d.asked, 0), seed.total);
});

const question = (rig: TemplateRig, id: number) => rig.query<Question>("select * from helpdesk_questions where guild_id = ? and id = ?", guild, id)[0]!;
const idsOf = (rows: Answer[]) => rows.map(r => r.id);
async function rowsOf(rig: TemplateRig, name: string, args: Args): Promise<Answer[]> {
  const first = await read(rig, name, { ...args, ...firstPage });
  const rows: Answer[] = [...first.rows];
  for (let page = 2; page <= Math.ceil(first.total / 10); page++) {
    const next = await read(rig, name, { ...args, page, limit: 10 });
    assert.equal(next.total, first.total);
    rows.push(...next.rows);
  }
  assert.equal(rows.length, first.total);
  assert.equal(new Set(idsOf(rows)).size, first.total);
  return rows;
}

test("waiting requests start with the oldest hand-off, and private and voice requests can only be taken or finished", options, async () => {
  const { rig, seed } = await board();
  const waiting = await rowsOf(rig, "questions", { view: "waiting" });
  assert.deepEqual(idsOf(waiting), seed.waiting);
  const [claimed, publicRow, voice, privateRow, live] = waiting;
  assert.deepEqual([publicRow!.can_take, publicRow!.can_answer, publicRow!.stands_line], [true, true, PAGE.nobody]);
  const raw = question(rig, seed.claimed);
  assert.deepEqual(claimed, { id: raw.id, at: raw.asked_at, name: raw.user_name, text: raw.text, question_md: md(raw.text), said: COPY.iDidntKnow, tag: PAGE.tag.handed,
    tone: "default", tell_ok: true, can_take: false, can_answer: true, can_done: true, can_teach: false, can_dismiss: false, save_default: true,
    title_default: raw.text, channel_id: HELP, message_id: raw.message_id, stands_line: "kai is on it." });
  assert.deepEqual([privateRow!.can_take, privateRow!.can_answer, privateRow!.can_done, privateRow!.missing_line, privateRow!.where_line, privateRow!.channel_id, privateRow!.message_id],
    [true, false, true, PAGE.answerPrivate("/ask"), PAGE.privately("/ask"), undefined, undefined]);
  assert.deepEqual([voice!.name, voice!.can_answer, voice!.where_line, voice!.missing_line], [PAGE.someoneInVoice, false, PAGE.inVoice, PAGE.answerVoice]);
  assert.deepEqual([live!.can_take, live!.can_answer, live!.stands_line], [true, true, PAGE.nobody]);
});

test("unanswered groups show their newest question, the number Teach and Dismiss affect, and whether staff can tell the asker", options, async () => {
  const { rig, seed } = await board();
  const rows = await rowsOf(rig, "questions", { view: "unanswered" });
  const groups = [seed.unanswered.fresh, seed.unanswered.mid, seed.unanswered.old];
  assert.deepEqual(idsOf(rows), groups.map(ids => ids.at(-1)));
  for (const [i, group] of groups.entries()) {
    const q = question(rig, group.at(-1)!), n = group.length;
    assert.ok(n > 1);
    // The count is the row's small line (one tag per row); Teach tells only this row's asker, and says so.
    assert.deepEqual(rows[i], { id: q.id, at: q.asked_at, name: q.user_name, text: q.text, question_md: md(q.text), title_default: q.text, tag: PAGE.tag[q.status], tone: "warning",
      said: PAGE.quiet, times: n, times_line: PAGE.timesLine(n), channel_id: HELP, message_id: q.message_id,
      can_take: false, can_done: false, can_answer: false, can_teach: true, can_dismiss: true, tell_ok: i !== 2, save_default: true,
      teach_line: PAGE.teachLine(n, q.user_name), dismiss_line: PAGE.dismissLine(n), tell_line: i === 2 ? PAGE.tellOld : PAGE.tellOne(q.user_name, n - 1) });
  }
  assert.equal(PAGE.timesLine(5), "Asked 5 times in 30 days.");
  assert.deepEqual([PAGE.teachLine(5, "tov"), PAGE.teachLine(5, ""), PAGE.teachLine(1, "tov"), PAGE.teachLine(1, "")],
    ["It was asked 5 times like this, most recently by tov. Your answer covers all 5.", "It was asked 5 times like this. Your answer covers all 5.", "tov asked this.", ""]);
  assert.equal(PAGE.tellOne("tov", 4), "I'll mention tov where they asked. Nobody is told about the other 4.");
  assert.deepEqual([PAGE.dismissLine(2), PAGE.dismissLine(5)],
    ["The 1 other question worded like this leaves it too.", "The 4 other questions worded like this leave it too."]);
  assert.deepEqual(idsOf(await rowsOf(rig, "questions", { view: "unanswered", q: "folding easel" })), [groups[2]!.at(-1)]);
});

test("question filters, words, names and exact user IDs find only matching visible questions", options, async () => {
  const { rig, seed } = await board();
  const visible = rig.query<Question>("select * from helpdesk_questions where guild_id = ? order by asked_at desc, id desc", guild).filter(q => q.id !== seed.hidden);
  const search = async (args: Args, keep: (q: Question) => boolean) => {
    assert.deepEqual(idsOf(await rowsOf(rig, "questions", { view: "all", ...args })), visible.filter(keep).map(q => q.id));
  };
  await search({}, () => true);
  await search({ q: privateWords }, () => false);
  await search({ q: "late ferry" }, q => q.text === freshWords);
  await search({ q: ASKER.name }, q => q.user_name === ASKER.name);
  await search({ q: ASKER.id }, q => q.user_id === ASKER.id);
  await search({ q: ASKER.id.slice(1, -1) }, () => false);
  await search({ what: "handed" }, q => q.handed_at > 0);
  await search({ what: "answered", rating: "helped" }, q => q.status === "answered" && ["notes", "general"].includes(q.mode) && q.rating === 1);
  await search({ what: "quoted", rating: "unhelped" }, q => q.status === "quoted" && q.rating === -1);
  await search({ what: "removed", rating: "none" }, q => q.status === "removed" && q.rating === 0);
  const quoted = visible.find(q => q.status === "quoted" && q.rating === -1)!;
  const [row] = (await read(rig, "questions", { view: "all", what: "quoted", rating: "unhelped" })).rows;
  const source = rig.query("select title from helpdesk_notes where guild_id = ? and id = ?", guild, JSON.parse(quoted.notes)[0])[0]!;
  assert.deepEqual(row, { id: quoted.id, at: quoted.asked_at, text: quoted.text, question_md: md(quoted.text), title_default: quoted.text, name: quoted.user_name,
    channel_id: quoted.channel_id, message_id: quoted.message_id, sources_line: source.title, said: quoted.answer, tag: PAGE.tag.quoted, tone: "default",
    rating_tag: PAGE.rating.unhelped, rating_tone: "danger", tell_ok: Date.now() - quoted.asked_at < 7 * DAY,
    can_take: false, can_done: false, can_answer: false, can_teach: false, can_dismiss: false, save_default: true });
  const staff = visible.find(q => q.staff_answer)!;
  const staffPage = await read(rig, "questions", { view: "all", q: staff.text });
  assert.equal(staffPage.total, 1);
  assert.deepEqual([staffPage.rows[0].tag, staffPage.rows[0].staff_answer], [PAGE.tag.staffAnswered, staff.staff_answer]);
  assert.ok(visible.some(q => q.text === oldWords));
});

test("a private question answered by the bot is never listed; one passed to the staff stays listed, as its card showed it to them", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const [answered, handed] = writeRows(rig, guild, { questions: [
    { text: privateWords, message_id: "", mode: "private", status: "answered" },
    { text: "Could a host move my booking?", message_id: "", mode: "private", status: "handed", handed_at: Date.now() - DAY, card_done: 1 },
  ] }).questions;
  for (const args of [{}, { q: privateWords }, { what: "answered" }]) assert.ok(!(await read(rig, "questions", { view: "all", ...args })).rows.some((r: Answer) => r.id === answered), JSON.stringify(args));
  const listed = await read(rig, "questions", { view: "all", what: "handed" });
  assert.deepEqual([listed.total, listed.rows.map((r: Answer) => r.id)], [1, [handed]]);
  assert.ok(!("channel_id" in listed.rows[0]) && !("message_id" in listed.rows[0]));
});

test("note filters, sort orders and searches keep the source, detachment warning, ratings and recent use count", options, async () => {
  const { rig, seed } = await board();
  const stored = rig.query<Note & { created_at: number }>("select * from helpdesk_notes where guild_id = ? order by uses desc, id", guild);
  // Most used (the first order) puts the notes rated down first, then by uses.
  const down = (n: Note) => n.unhelpful >= n.helpful + 3;
  const notes = [...stored].sort((a, b) => Number(down(b)) - Number(down(a)));
  assert.deepEqual(notes.map(down).slice(0, 3), [true, true, false]);
  const cases: Array<[Args, typeof notes]> = [
    [{}, notes], [{ order: "newest" }, [...notes].sort((a, b) => b.created_at - a.created_at || b.id - a.id)],
    [{ order: "title" }, [...notes].sort((a, b) => a.title.toLowerCase() < b.title.toLowerCase() ? -1 : 1)],
    [{ show: "unused" }, notes.filter(n => n.uses === 0)], [{ show: "flagged" }, notes.filter(n => n.unhelpful >= n.helpful + 3)],
    ...["staff", "import", "file", "setup", "tickets"].map((source): [Args, typeof notes] => [{ source }, notes.filter(n => n.source === source)]),
    [{ q: "refunds" }, notes.filter(n => n.title === "Refunds")], [{ q: "account email out of the screenshot" }, [stored[0]!]], [{ q: "green badge" }, [stored[0]!]],
  ];
  for (const [args, expected] of cases) {
    const rows = await rowsOf(rig, "notes", args);
    assert.deepEqual(idsOf(rows), expected.map(n => n.id), JSON.stringify(args));
    if (args.show === "flagged") assert.deepEqual(rows.map(r => [r.flag, r.flag_tone]), Array(2).fill([PAGE.flagged, "danger"]));
    if (args.show === "unused") assert.equal(rows.length, 5);
  }
  const first = (await read(rig, "notes", { q: "green badge" })).rows[0];
  const verify = stored[0]!;
  // A note that didn't come from a synced channel is gone for good once removed: its window says so.
  assert.equal(first.remove_line, PAGE.cantUndo);
  assert.equal(first.body, verify.body);
  assert.ok(first.body.length >= 1300 && first.body.length <= 1500);
  assert.deepEqual(first.also_list, alsoVerify);
  const synced = notes.find(n => n.source === "import")!;
  const recent = rig.query<Question>("select notes from helpdesk_questions where guild_id = ? and asked_at >= ?", guild, seed.now - 30 * DAY)
    .filter(q => JSON.parse(q.notes).includes(synced.id)).length;
  const imported = (await read(rig, "notes", { source: "import" })).rows[0];
  assert.deepEqual(imported, { id: synced.id, title: synced.title, body: synced.body, also_list: [], uses: synced.uses, helpful: synced.helpful, unhelpful: synced.unhelpful,
    source_channel: RULES, source_message: synced.source_message, tag: PAGE.source.import, source_line: PAGE.sourceLine.import,
    remove_line: PAGE.comesBack, detach_line: PAGE.detach, uses_line: PAGE.uses(synced.uses, recent, synced.helpful, synced.unhelpful) });
});

const markup = /<[@#]|<t:|<\/[^>]+:\d+>|\d{15,}/;
function inspect(value: unknown, path: string, problems: string[]) {
  if (Array.isArray(value)) { value.forEach(v => inspect(v, path + "[]", problems)); return; }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (/crisis|self.?harm|distress|suicid|urgent|check_on/i.test(k)) problems.push(path + "." + k);
      inspect(v, path + "." + k, problems);
    }
  } else if (typeof value === "string") {
    // Tabs and line breaks are the person's own; any other control or direction character isn't kept.
    if (/[^\P{Cc}\t\n]|\p{Bidi_Control}|[\u200b-\u200d\u2060\ufeff]/u.test(value)) problems.push(path + " contains control, direction or zero-width characters");
    const exempt = /\.(channel_id|message_id|source_channel|source_message|question_md|said|staff_answer|body|files_line|staff_roles_line)$|\.synced\[\]\.id$|\.settings\.(staffChannel|pingRole|staffRoles\[\]|helpChannels\[\])$/;
    if (!exempt.test(path) && markup.test(value)) problems.push(path + " contains Discord markup or a bare ID");
  }
}

test("every page of all three handlers keeps control characters, direction characters and raw IDs out of display text", options, async () => {
  const { rig } = await board(), problems: string[] = [];
  inspect(await read(rig, "overview"), "overview", problems);
  for (const [name, args] of [["questions", { view: "all" }], ["questions", { view: "unanswered" }], ["questions", { view: "waiting" }], ["notes", {}]] as const) {
    inspect(await rowsOf(rig, name, args), name, problems);
  }
  assert.deepEqual([...new Set(problems)], []);
});

test("spoilers are concealed, long questions are cut, and a question about self-harm is an ordinary answered row", options, async () => {
  const { rig, seed } = await board();
  const bot = await compiled();
  const page = bot.pages!.find(p => p.id === "helpdesk");
  assert.doesNotMatch(JSON.stringify([page, bot.manifest!.ui!.data]), /crisis|self.?harm|distress|suicid|check_on/i);
  const rows = await rowsOf(rig, "questions", { view: "all" });
  const row = (id: number) => rows.find(r => r.id === id)!;
  assert.equal(row(seed.spoiler).spoiler_text, question(rig, seed.spoiler).text);
  assert.ok(!("text" in row(seed.spoiler)));
  const full = question(rig, seed.long).text, cut = row(seed.long).text;
  assert.ok(full.length > 1000 && cut.length <= 1000 && cut.endsWith("…") && full.startsWith(cut.slice(0, -1)));
  // In a row, mentions read as plain words and a Discord time in the server's zone (Europe/London); the window's
  // markdown keeps them for the page to draw with the server's names.
  assert.equal(row(seed.markup).text, "Did someone mean a channel at 2:00 PM?");
  assert.equal(row(seed.markup).question_md, md(question(rig, seed.markup).text));
  assert.match(row(seed.markup).question_md, new RegExp(`^> Did <@${KAI.id}> mean <#\\d+> at <t:1795010400:t>\\?$`));
  assert.match(row(seed.markup).said, new RegExp(KAI.id));
  const q = question(rig, seed.distress);
  assert.deepEqual(row(q.id), { id: q.id, at: q.asked_at, name: q.user_name, text: distressWords, question_md: md(distressWords), title_default: distressWords, said: q.answer,
    tag: PAGE.tag.answered, tone: "success", channel_id: HELP, message_id: q.message_id, tell_ok: true,
    can_take: false, can_answer: false, can_done: false, can_teach: false, can_dismiss: false, save_default: true });
});

test("reads ask Discord nothing, a problem on the help requests channel included", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  await seedBusy(rig);
  for (const who of ["owner", "manager"] as const) {
    for (const [name, args] of fetches) {
      await read(rig, name.slice(9), args, who);
      assert.deepEqual(rig.runs.at(-1)!.calls, [], name);
    }
  }
  requestProblem(rig);
  for (const who of ["owner", "manager"] as const) {
    const overview = await read(rig, "overview", {}, who);
    assert.deepEqual(rig.runs.at(-1)!.calls, []);
    assert.equal(overview.down_line, PAGE.down);
    assert.equal(overview.problems_line, "My role can't send messages in the channel.");
    assert.equal(overview.problem_channel, STAFF);
    for (const [name, args] of fetches.slice(1)) {
      await read(rig, name.slice(9), args, who);
      assert.deepEqual(rig.runs.at(-1)!.calls, [], name);
    }
  }
});

// With one database per server, a server the bot was never used in has no tables: each data gives its `empty`. With
// the bot's one database the tables are there (guild A made them), so each data runs and finds nothing of guild B's.
for (const storage of ["server", "bot"] as const) test(`a new guild gets nothing in ${storage} storage: each data's empty, or an answer with nothing in it`, options, async t => {
  const rig = await start({ storage }); t.after(() => rig.close());
  const results = [], expected = [];
  for (const [name, args] of fetches) {
    const run = await rig.pageAs("otherServer", "data", name, args);
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[name]!.output!, run.outcome.result), null);
    results.push([name, run.outcome.result]);
    expected.push([name, dashboardUi.data![name.slice(9)]!.empty]);
  }
  if (storage === "server") assert.deepEqual(results, expected);
  else {
    const [overview, ...lists] = results.map(([, result]) => result as Answer);
    for (const list of lists) assert.deepEqual(list, { rows: [], total: 0 });
    const empty = expected[0]![1] as Answer;
    for (const key of ["waiting", "unanswered", "asked", "answered", "helped", "unhelped", "written", "notes", "used_week", "flagged", "ping_on", "synced", "settings"]) {
      assert.deepEqual(overview[key], empty[key], key);
    }
    assert.equal(overview.setup_line, PAGE.setupNotes);
    assert.ok(overview.days.length === 30 && overview.days.every((d: Answer) => d.written + d.quoted + d.unknown + d.handed === 0));
  }
});

test("a new server's page shows the code's defaults and its first setup step, and hides the chart until a question", options, async () => {
  const empty = dashboardUi.data!.overview!.empty as Answer;
  assert.deepEqual(empty.settings, {
    helpChannels: [], answerAddressed: !CHAT_MODULE, topic: SETTINGS.topic.default, confidence: SETTINGS.confidence.default,
    whenUnknown: SETTINGS.whenUnknown.default, unknownToStaff: SETTINGS.unknownToStaff.default, dailyAnswers: DAILY_ANSWERS,
    perPerson: SETTINGS.perPerson.default, staffRoles: [], timezone: "UTC",
  });
  assert.deepEqual([empty.daily_answers, empty.notes, empty.setup_line, empty.files_line, empty.staff_roles_line, empty.days, empty.days_any, empty.written_off_line],
    [DAILY_ANSWERS, 0, PAGE.setupNotes, PAGE.filesUnnamed, PAGE.staffRoles([]), [], undefined, undefined]);
  assert.deepEqual(dashboardUi.data!.notes!.empty, { rows: [], total: 0 });
  // The page draws the setup notice from that answer, and the chart only once a day has a question.
  const page = (await compiled()).pages!.find(p => p.id === "helpdesk")!;
  const whenOf = (node: PageNode) => {
    const when = node.p?.when;
    return when && "data" in when && typeof when.data === "number" ? [page.data[when.data]!.name, ...when.path].join(".") : undefined;
  };
  const tree = [...nodes(page.root)];
  assert.ok(tree.some(node => node.t === "Section" && literal(node.p?.tone) === "warning" && whenOf(node) === "helpdesk_overview.setup_line"));
  assert.equal(whenOf(tree.find(node => node.t === "Chart")!), "helpdesk_overview.days_any");
});

test("words people wrote reach the page with no control, direction or zero-width characters, and long lines are cut", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  // C1, the Arabic letter mark, zero-width space, word joiner and byte-order mark, and a zero-width joiner.
  const dirty = "Is\u0085 the\u061c gate\u200b open\u2060 to\ufeff gue\u200dsts?";
  const lines = Array.from({ length: 60 }, (_, i) => `-# Bo looked at it, time ${i + 1}.`);
  writeRows(rig, guild, {
    questions: [
      { text: dirty, status: "unknown", answer: `I didn't\u200b know\u0085.`, staff_answer: `Ask\u061c Bo\u2060.` },
      { text: "Is the gate open?", status: "handed", mode: "reply", handed_at: Date.now() - DAY, card_lines: JSON.stringify(lines) },
    ],
    notes: [{ title: "Gate\u200b times", body: "Open\u0085 9 to 5\ufeff.", source: "file", source_file: `${"lantern-club-".repeat(30)}faq.md` }],
  });
  const problems: string[] = [];
  for (const view of ["all", "unanswered", "waiting"]) inspect(await rowsOf(rig, "questions", { view }), view, problems);
  inspect(await rowsOf(rig, "notes", {}), "notes", problems);
  assert.deepEqual([...new Set(problems)], []);
  const [asked] = (await read(rig, "questions", { view: "unanswered" })).rows;
  assert.deepEqual([asked.text, asked.question_md, asked.said, asked.staff_answer], ["Is the gate open to guests?", "> Is the gate open to guests?", "I didn't know.", "Ask Bo."]);
  // The stands line keeps the newest presses whole, under 400 characters, and says there were more.
  const [request] = (await read(rig, "questions", { view: "waiting" })).rows;
  assert.ok(request.stands_line.length <= 402 && request.stands_line.startsWith("… ") && request.stands_line.endsWith("Bo looked at it, time 60."), request.stands_line);
  const [note] = (await read(rig, "notes", {})).rows;
  assert.ok(note.source_line.length <= 120 && note.source_line.startsWith(PAGE.sourceLine.file("").slice(0, -1)), note.source_line);
  assert.deepEqual([note.title, note.body], ["Gate times", "Open 9 to 5."]);
});

test("problem lines are the help desk's own words by kind, never Discord's or the host's", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  writeRows(rig, guild, {});
  setSettings(rig, { staffChannel: STAFF });
  const problem = (purpose: string, kind: string, detail: string, channel = "") => rig.exec(
    "insert into core_problems (guild,module,purpose,channel_id,kind,detail,at) values (?, 'helpdesk', ?, ?, ?, ?, ?) on conflict (guild, module, purpose) do update set kind = excluded.kind, detail = excluded.detail, channel_id = excluded.channel_id",
    guild, purpose, channel, kind, detail, Date.now());
  for (const kind of ["not_added", "no_permission", "no_access", "gone", "invalid", "other", "anything"]) {
    for (const purpose of ["request", "answer"]) {
      const words = PAGE.problemWhy(kind, purpose);
      assert.ok(words.endsWith(".") && words.length <= 120 && !/[<:]|\d{15,}/.test(words), words);
    }
  }
  // Discord's own refusal, as core keeps it, never reaches the page.
  problem("request", "other", `Discord refused it in <#${STAFF}>: Missing Access (50001)`, STAFF);
  let overview = await read(rig, "overview");
  assert.deepEqual([overview.down_line, overview.problems_line, overview.problem_channel], [PAGE.problem, PAGE.problemWhy("other", "request"), STAFF]);
  assert.doesNotMatch(JSON.stringify(overview), /Missing Access|50001/);
  // An answer the bot couldn't post (the module's own problem, with Discord's words in it) says so in a help channel's words.
  rig.exec("delete from core_problems where guild = ?", guild);
  problem("answer", "other", `I can't post in <#${HELP}>. Missing Permissions (50013)`);
  overview = await read(rig, "overview");
  assert.deepEqual([overview.down_line, overview.problems_line, overview.problem_channel], [PAGE.answerProblem, PAGE.problemWhy("other", "answer"), HELP]);
  assert.doesNotMatch(JSON.stringify(overview), /Missing Permissions|50013/);
  // Check the channel again clears it too.
  ok(await rig.pageAs("owner", "method", "helpdesk_settings", { action: "recheck" }));
  overview = await read(rig, "overview");
  assert.deepEqual([overview.down_line, overview.problems_line], [undefined, undefined]);
});
