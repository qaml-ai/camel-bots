// The help desk's compiled page and every answer its readers see, including empty and preview servers,
// private questions, plain text and the note window's related questions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatPageUsers } from "../src/api/page-users.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, prunePage, resolveValue, type PageNode, type PageProp } from "../src/shared/pages/tree.ts";
import { CHAT_MODULE, COPY, DAILY_ANSWERS, PAGE } from "../templates/lib/helpdesk/config.ts";
import { SETTINGS } from "../templates/lib/helpdesk/settings.ts";
import { dashboardUi } from "../templates/lib/helpdesk/dashboard.ts";
import { askedPrivately, type Note, type Question } from "../templates/lib/helpdesk/store.ts";
import { checkBotClean, IDS, pageBudgetProblems, type TemplateRig } from "./template-harness.ts";
import busyReplay from "./page-replay-seeds/helpdesk.ts";
import {
  ASKER, BO, DAY, FAQ, HELP, KAI, RULES, STAFF, alsoVerify, distressWords, freshWords, isoDay, oldWords, pool, privateWords,
  ok, read, refusalOf, requestProblem, seedBusy, setGeneralSettings, setSettings, skip, start, writeRows, type Answer, type Args,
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

test("the compiled page has its tab and note-window fetches, four methods and the cards' button labels", options, async () => {
  const bot = await compiled(), page = bot.pages!.find(p => p.id === "helpdesk")!;
  assert.deepEqual([page.access, literal(page.title)], ["guildAdmin", "Help desk"]);
  const tree = [...nodes(page.root)];
  const counts: Record<string, number> = {};
  for (const node of tree) counts[node.t] = (counts[node.t] ?? 0) + 1;
  assert.deepEqual(counts, { Page: 1, Section: 35, Text: 81, Button: 19, Chart: 1, DiscordLink: 3, Field: 36, FieldList: 1, Form: 7,
    List: 5, Person: 7, Progress: 1, Stat: 7, Switch: 1, Tab: 5, Table: 1, Tabs: 1, Tag: 7, Window: 2 });
  assert.deepEqual(page.data.slice(0, -1).map(f => [f.name, Object.fromEntries(Object.entries(f.args).map(([k, v]) => [k, literal(v)]))]), fetches);
  assert.deepEqual(page.data.at(-1), { name: "helpdesk_questions", args: { view: { lit: "rated" }, note: { row: ["id"] } } });
  const methods = ["helpdesk_add", "helpdesk_note", "helpdesk_question", "helpdesk_settings"];
  assert.deepEqual([...page.methods].sort(), methods);
  const ui = bot.manifest!.ui!;
  for (const form of ["helpdesk-teach", "helpdesk-teach-private"]) {
    const title = bot.manifest!.modals![form]!.fields.find(field => "id" in field && field.id === "title");
    assert.ok(title && "required" in title && title.required, form);
  }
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

test("follow-up buttons, warning tags and the marker's name are bound inside the existing rows and window", options, async () => {
  const page = (await compiled()).pages!.find(p => p.id === "helpdesk")!;
  const tree = [...nodes(page.root)];
  const tabRow = (title: string) => {
    const tab = tree.find(n => n.t === "Tab" && literal(n.p?.title) === title)!;
    const list = [...nodes(tab)].find(n => n.t === "List")!;
    assert.equal(literal(list.p?.opens), "question");
    return list.row!;
  };
  const question = tree.find(n => n.t === "Window" && literal(n.p?.id) === "question")!.row!;
  const waiting = tabRow("Waiting"), all = tabRow("Questions");
  const count = { data: 0, path: ["waiting"] };
  assert.deepEqual(tree.find(n => n.t === "Stat" && literal(n.p?.label) === "Waiting for staff")!.p?.value, count);
  assert.deepEqual(tree.find(n => n.t === "Tab" && literal(n.p?.title) === "Waiting")!.p?.count, count);
  const named = await formatPageUsers([page], "helpdesk_questions", { rows: [{ checked_by: IDS.bo }, { checked_by: IDS.cy }] },
    new Map(), async id => id === IDS.bo ? "Bo" : null);
  const { rows } = named as { rows: Array<{ checked_by: string }> };
  const hint = "Puts it in Waiting with a tag until someone on staff answers it. It pings nobody, so if it's urgent, reach out to them yourself.";
  for (const part of [waiting, all, question]) {
    const children = part.c!.filter(isPageNode);
    const button = (label: string) => children.find(n => n.t === "Button" && literal(n.p?.label) === label)!;
    const buttons = children.filter(n => n.t === "Button");
    if (part === all) assert.deepEqual(buttons, []);
    else {
      const firstAction = part === question ? children.findLastIndex(n => n.t !== "Button") + 1 : children.indexOf(buttons[0]!);
      assert.deepEqual(children.slice(firstAction, firstAction + 4).map(n => literal(n.p?.label)), ["I'll take it", "Answer", "Done", "Clear the mark"]);
    }
    for (const [action, label] of [["uncheck", "Clear the mark"], ["check", "Check on them"]] as const) {
      const b = button(label);
      if (part === all || (part === waiting && action === "check")) { assert.equal(b, undefined); continue; }
      assert.deepEqual([literal(b.p?.action), b.p?.args, b.p?.when],
        ["helpdesk_question", { args: { action: { lit: action }, question: { row: ["id"] } } }, { row: ["can_" + action] }]);
    }
    const help = children.find(n => n.t === "Text" && n.c?.some(c => !isPageNode(c) && literal(c) === hint));
    if (part === question) {
      assert.deepEqual(help?.p?.when, { row: ["can_check"] });
      assert.equal(children[children.indexOf(button("Check on them")) + 1], help);
    } else assert.equal(help, undefined);
    const tag = children.find(n => n.t === "Tag" && literal(n.p?.text) === "Check on them")!;
    assert.deepEqual([literal(tag.p?.tone), tag.p?.when], ["warning", { row: ["checked"] }]);
    const tags = children.filter(n => n.t === "Tag");
    if (part === all) {
      assert.deepEqual(tags.map(n => n.p?.text), [{ row: ["tag"] }, { lit: "Check on them" }, { row: ["rating_tag"] }]);
      assert.deepEqual(tags[0]?.p?.unless, { row: ["checked"] });
      assert.deepEqual(tags[2]?.p?.when, { row: ["rating_tag"] });
    }
    if (part === question) {
      const status = tags.find(n => n.p?.text && "row" in n.p.text)!;
      assert.deepEqual([status.p?.text, status.p?.tone, status.p?.when, status.p?.unless], [{ row: ["tag"] }, { row: ["tone"] }, undefined, undefined]);
    }
    const by = children.find(n => n.t === "Text" && n.c?.some(c => !isPageNode(c) && "row" in c && c.row[0] === "checked_by"))!;
    assert.deepEqual(by.p?.when, { row: ["checked"] });
    if (part === waiting) assert.deepEqual(children[children.indexOf(by) - 1]?.p?.when, { row: ["stands_line"] });
    assert.deepEqual(rows.map(row => by.c!.map(c => !isPageNode(c) && resolveValue(c, { row })).join("")),
      ["Marked by @Bo.", `Marked by ${IDS.cy}.`]);
  }
  const wordingButtons = tabRow("Couldn't answer").c!.filter(isPageNode).filter(n => n.t === "Button");
  assert.deepEqual(wordingButtons.map(n => [literal(n.p?.label), n.p?.when]),
    [["Teach me the answer", { row: ["can_teach"] }], ["Dismiss", { row: ["can_dismiss"] }]]);
});

test("the busy replay shows Noor's marked question in Questions and Waiting to another manager", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  await busyReplay.seed(rig);
  for (const view of ["all", "waiting"]) {
    const row = (await read(rig, "questions", { view })).rows.find((r: Answer) => r.text === distressWords);
    assert.deepEqual([row?.name, row?.checked, row?.checked_by, row?.can_uncheck], ["noor", true, BO.id, true]);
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
  const { rig, seed } = await board();
  for (const fetch of page.data) {
    const args = Object.fromEntries(Object.entries(fetch.args).map(([k, v]) => [k, resolveValue(v, { row: { id: seed.noteIds[1] } })]));
    for (const who of ["owner", "manager", "member"] as const) {
      const run = await rig.pageAs(who, "data", fetch.name, args, { preview: true });
      if (who === "member") assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql], [false, "request", [], []]);
      else {
        assert.equal(run.outcome.ok, true, run.outcome.error);
        assert.deepEqual(run.calls, []);
        assert.deepEqual(run.outcome.result, await read(rig, fetch.name.slice(9), args, who));
      }
    }
  }
});

test("the page binds the AI bar, staff form and question windows to their displayed values", options, async () => {
  const page = (await compiled()).pages!.find(p => p.id === "helpdesk")!;
  const tree = [...nodes(page.root)];
  const part = (type: PageNode["t"], key: string, value: string) => tree.find(n => n.t === type && literal(n.p?.[key]) === value)!;
  const progress = part("Progress", "label", "AI answers today");
  assert.deepEqual([progress.p?.hint, progress.p?.tone], [{ data: 0, path: ["written_hint"] }, { data: 0, path: ["written_tone"] }]);
  const recheck = part("Button", "label", "Check again");
  assert.deepEqual([literal(recheck.p?.action), recheck.p?.args], ["helpdesk_settings", { args: { action: { lit: "recheck" } } }]);
  const first = part("Tab", "title", "Waiting").c![0]!;
  assert.ok(isPageNode(first) && first.t === "Text" && literal(first.p?.tone) === "muted" && !first.p?.when);
  assert.deepEqual(first.c, [{ lit: "Oldest first. I'll take it tells the other staff you're on it." }]);

  const section = part("Section", "title", "Staff and time zone");
  const form = [...nodes(section)].find(n => n.t === "Form")!;
  assert.deepEqual(form.p?.args, { args: { action: { lit: "save" }, part: { lit: "staff" } } });
  const roles = [...nodes(form)].find(n => n.t === "Field" && literal(n.p?.name) === "helpdesk_staffRoles")!;
  assert.deepEqual([literal(roles.p?.type), literal(roles.p?.multiple), literal(roles.p?.max), roles.p?.default],
    ["role", true, 25, { data: 0, path: ["settings", "staffRoles"] }]);
  assert.deepEqual(SETTINGS.whenUnknown.choices, { quiet: "Stay quiet, and save it for the staff", say: "Say so, and offer the staff" });
  assert.deepEqual(literal(part("Field", "name", "whenUnknown").p?.choices),
    Object.entries(SETTINGS.whenUnknown.choices).map(([value, label]) => ({ label, value })));

  const question = part("Window", "id", "question");
  const buttons = tree.filter(n => n.t === "Button" && ["Answer", "Teach me the answer"].includes(String(literal(n.p?.label))));
  assert.equal(buttons.length, 4);
  for (const button of buttons) {
    const title = [...nodes(button)].find(n => n.t === "Field" && literal(n.p?.name) === "title")!;
    assert.deepEqual([literal(title.p?.label), title.p?.default, literal(title.p?.showIf), literal(title.p?.required)],
      ["Note title", { row: ["title_default"] }, { key: "save", equals: true }, true]);
  }
  for (const key of ["text", "spoiler_text"]) {
    const bound = { row: [key] };
    const textIn = (children: PageNode["c"]) => children?.filter(isPageNode).find(n => n.t === "Text" && n.p?.when && "row" in n.p.when && n.p.when.row[0] === key);
    const quote = textIn(question.row?.c)!;
    assert.deepEqual([literal(quote.p?.quote), Boolean(literal(quote.p?.spoiler)), quote.c], [true, key === "spoiler_text", [bound]]);
    for (const button of buttons) {
      const text = textIn(button.c)!;
      assert.deepEqual([Boolean(literal(text.p?.spoiler)), text.c], [key === "spoiler_text", [{ lit: "“" }, bound, { lit: "”" }]]);
    }
  }
  for (const button of buttons.filter(n => literal(n.p?.label) === "Teach me the answer")) {
    const tell = [...nodes(button)].find(n => n.t === "Field" && literal(n.p?.name) === "tell")!;
    assert.deepEqual([tell.p?.when, literal(tell.p?.hint)], [{ row: ["tell_ok"] }, "I'll mention them where they asked, and nobody else."]);
  }
  const note = [...nodes(part("Window", "id", "note"))];
  assert.deepEqual(note.find(n => n.t === "Section" && literal(n.p?.tone) === "warning")?.p?.when, { row: ["flag"] });
  const rated = note.find(n => n.t === "Section" && literal(n.p?.title) === "Questions it didn't help with")!;
  assert.deepEqual([...nodes(rated)].find(n => n.t === "List")?.p?.of, { data: page.data.length - 1, path: ["rows"] });
});

test("the overview counts the month's questions, ratings, notes and synced messages", options, async () => {
  const { rig, seed } = await board();
  const week = seed.days.filter(d => d.day >= isoDay(seed.now - 7 * DAY));
  const total = (field: "asked" | "written" | "quoted" | "helpful" | "unhelpful") => week.reduce((n, d) => n + d[field], 0);
  const used = new Set(rig.query<Question>("select * from helpdesk_questions where guild_id = ? and asked_at >= ?", guild, seed.now - 7 * DAY)
    .flatMap(q => JSON.parse(q.notes) as number[]));
  const [{ count }] = rig.query<{ count: number }>("select count(*) as count from helpdesk_questions where guild_id = ? and asked_at >= ? and status in ('unknown', 'unsure')",
    guild, seed.now - 30 * DAY);
  const answer = await read(rig, "overview");
  assert.deepEqual(answer, {
    waiting: seed.waiting.length, unanswered: 3, asked: total("asked"), answered: total("written") + total("quoted"), helped: total("helpful"), unhelped: total("unhelpful"),
    asked_hint: PAGE.askedOf(total("asked")), unanswered_hint: PAGE.unansweredTimes(count), helped_hint: PAGE.helpedHint(total("unhelpful")),
    written: seed.days.at(-1)!.written, written_hint: PAGE.written, daily_answers: 300, ping_on: false, notes: 40, notes_unit: PAGE.notesUnit(250), flagged: 2,
    used_week: used.size, used_unit: PAGE.usedUnit(40), synced: [{ id: RULES, channel_id: RULES, notes_line: PAGE.syncedNotes(12) }],
    files_line: PAGE.files("import-notes", "export-notes"), show_help_channels: true, show_ping_role: false, days_any: true,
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
const unmarked = { checked: false, checked_by: "", can_check: true, can_uncheck: false };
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
  assert.deepEqual(claimed, { ...unmarked, id: raw.id, at: raw.asked_at, name: raw.user_name, text: raw.text, said: COPY.iDidntKnow, tag: PAGE.tag.handed,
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
    assert.deepEqual(rows[i], { ...unmarked, can_check: false, id: q.id, at: q.asked_at, name: q.user_name, text: q.text, title_default: q.text, tag: PAGE.tag[q.status], tone: "warning",
      said: PAGE.quiet, times: n, times_line: PAGE.timesLine(n), channel_id: HELP, message_id: q.message_id,
      can_take: false, can_done: false, can_answer: false, can_teach: true, can_dismiss: true, tell_ok: i !== 2, save_default: true,
      teach_line: PAGE.teachLine(n, q.user_name), dismiss_line: PAGE.dismissLine(n), ...(i === 2 ? { tell_why: PAGE.tellOld } : {}) });
  }
  assert.equal(PAGE.timesLine(5), "Asked 5 times in 30 days.");
  assert.deepEqual([PAGE.teachLine(5, "tov"), PAGE.teachLine(5, ""), PAGE.teachLine(1, "tov"), PAGE.teachLine(1, "")],
    ["Asked 5 times like this. This one is tov's, and your answer covers all 5.", "Asked 5 times like this. Your answer covers all 5.", "tov asked this.", ""]);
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
  assert.deepEqual(row, { ...unmarked, id: quoted.id, at: quoted.asked_at, text: quoted.text, title_default: quoted.text, name: quoted.user_name,
    channel_id: quoted.channel_id, message_id: quoted.message_id, sources_line: source.title, said: quoted.answer, tag: PAGE.tag.quoted, tone: "default",
    rating_tag: PAGE.rating.unhelped, rating_tone: "danger", tell_ok: Date.now() - quoted.asked_at < 7 * DAY,
    can_take: false, can_done: false, can_answer: false, can_teach: false, can_dismiss: false, save_default: true });
  const staff = visible.find(q => q.staff_answer)!;
  const staffPage = await read(rig, "questions", { view: "all", q: staff.text });
  assert.equal(staffPage.total, 1);
  assert.deepEqual([staffPage.rows[0].tag, staffPage.rows[0].staff_answer], [PAGE.tag.staffAnswered, staff.staff_answer]);
  assert.ok(visible.some(q => q.text === oldWords));
});

test("answers asked privately by mode or message stay hidden, and a private hand-off stays on the list", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const [, , handed] = writeRows(rig, guild, { questions: [
    { text: privateWords, mode: "private", status: "answered" },
    { text: privateWords, message_id: "", mode: "notes", status: "answered" },
    { text: "Could a host move my booking?", message_id: "", mode: "private", status: "handed", handed_at: Date.now() - DAY, card_done: 1 },
  ] }).questions;
  const all = await read(rig, "questions", { view: "all" });
  assert.deepEqual([all.total, idsOf(all.rows)], [1, [handed]]);
  for (const args of [{ q: privateWords }, { what: "answered" }]) assert.deepEqual(await read(rig, "questions", { view: "all", ...args }), { rows: [], total: 0 });
  const listed = await read(rig, "questions", { view: "all", what: "handed" });
  assert.deepEqual([listed.total, listed.rows.map((r: Answer) => r.id)], [1, [handed]]);
  assert.ok(!("channel_id" in listed.rows[0]) && !("message_id" in listed.rows[0]));
});

test("a note lists its three newest public down-ratings and counts all of them in the last month", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const seed = await seedBusy(rig), note = seed.noteIds[1]!, now = Date.now();
  const seeded = rig.query<Question>("select * from helpdesk_questions where guild_id = ? and rating = -1 order by asked_at desc, id desc", guild)
    .filter(q => q.asked_at >= now - 30 * DAY && !askedPrivately(q) && JSON.parse(q.notes).includes(note));
  assert.ok(seeded.length > 0);
  const rated = async (args: Args) => {
    const run = await rig.pageAs("manager", "data", "helpdesk_questions", { view: "rated", ...args });
    assert.deepEqual(run.calls, []);
    return run;
  };
  const check = async (args: Args, expected: number[]) => {
    const run = await rated(args);
    ok(run);
    const { rows, total } = run.outcome.result as Answer;
    assert.deepEqual([total, idsOf(rows)], [expected.length, expected.slice(0, 3)]);
    for (const row of rows) assert.equal(row.rating_tag, PAGE.rating.unhelped);
  };
  await check({ note }, seeded.map(q => q.id));
  const down = { rating: -1, notes: JSON.stringify([seed.noteIds[0], note]) };
  const ids = writeRows(rig, guild, { questions: [
    ...[2, 4, 1, 3].map(i => ({ ...down, text: `When is refund ${i} due?`, asked_at: now - i })),
    { ...down, text: "My private refund", asked_at: now, mode: "private", message_id: "" },
    { ...down, text: "Private by mode", asked_at: now, mode: "private" },
    { ...down, text: "Private by message", asked_at: now, message_id: "" },
    { ...down, text: "Last month's refund", asked_at: now - 31 * DAY },
    { ...down, text: "This helped", asked_at: now, rating: 1 },
    { ...down, text: "No rating", asked_at: now, rating: 0 },
  ] }).questions;
  const expected = [ids[2]!, ids[0]!, ids[3]!, ids[1]!, ...seeded.map(q => q.id)];
  await check({ note, q: "no matching question", what: "removed", rating: "helped", page: 9, limit: 1 }, expected);
  await check({ note: seed.noteIds.at(-1) }, []);
  assert.equal(refusalOf(await rated({})), PAGE.refusal.reload);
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

const markup = /<[@#]|<t:|<\/[^>]+>|\d{15,}/;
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
    const exempt = /\.(channel_id|message_id|checked_by|source_channel|source_message|said|staff_answer|body|files_line|setup_steps)$|\.synced\[\]\.id$|\.settings\.(staffChannel|pingRole|staffRoles\[\]|helpChannels\[\])$/;
    if (!exempt.test(path) && markup.test(value)) problems.push(path + " contains Discord markup or a bare ID");
  }
}

test("every page of all three handlers keeps control characters, direction characters and raw IDs out of display text", options, async () => {
  const { rig, seed } = await board(), problems: string[] = [];
  inspect(await read(rig, "overview"), "overview", problems);
  for (const [name, args] of [["questions", { view: "all" }], ["questions", { view: "unanswered" }], ["questions", { view: "waiting" }], ["notes", {}]] as const) {
    inspect(await rowsOf(rig, name, args), name, problems);
  }
  inspect(await read(rig, "questions", { view: "rated", note: seed.noteIds[1] }), "rated", problems);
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
  assert.ok(full.length > 1000 && cut.length <= 500 && cut.endsWith("…") && full.startsWith(cut.slice(0, -1)));
  // The question is plain text in both the list and the window. The bot's answer keeps its markdown.
  assert.equal(row(seed.markup).text, "Did someone mean a channel at 2:00 PM?");
  for (const item of rows) assert.ok(!Object.hasOwn(item, "question_md"));
  assert.match(row(seed.markup).said, new RegExp(KAI.id));
  const q = question(rig, seed.distress);
  assert.deepEqual(row(q.id), { ...unmarked, id: q.id, at: q.asked_at, name: q.user_name, text: distressWords, title_default: distressWords, said: q.answer,
    tag: PAGE.tag.answered, tone: "success", channel_id: HELP, message_id: q.message_id, tell_ok: true,
    can_take: false, can_answer: false, can_done: false, can_teach: false, can_dismiss: false, save_default: true });
});

test("embedded and long bare IDs are replaced wherever they occur in the question", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  writeRows(rig, guild, { questions: [{ text: "user_123456789012345678, id123456789012345678, 1234567890123456789012345?" }] });
  const { rows: [row] } = await read(rig, "questions", { view: "all" });
  assert.equal(row.text, "user_an ID, idan ID, an ID?");
});

test("a long spoiler uses only spoiler_text and explains a voice question's missing Tell switch in every view", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const [note] = writeRows(rig, guild, { notes: [{ title: "Final walk", body: "Meet at the gate." }] }).notes;
  const text = "||Which gate?|| " + "x".repeat(800);
  writeRows(rig, guild, { questions: [{ text, mode: "agent", status: "unknown", message_id: "", channel_id: "", user_id: "", user_name: "",
    handed_at: Date.now(), rating: -1, notes: JSON.stringify([note]) }] });
  for (const view of ["all", "waiting", "unanswered", "rated"]) {
    const { rows: [row] } = await read(rig, "questions", view === "rated" ? { view, note } : { view });
    assert.deepEqual([row.text, row.question_md, row.spoiler_text], [undefined, undefined, text.slice(0, 499) + "…"]);
    assert.deepEqual([row.tell_ok, row.tell_why], [false, PAGE.tellNowhere]);
  }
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
    assert.equal(overview.problems_line, PAGE.problemWhy("no_permission", "request"));
    assert.equal(overview.problem_channel, STAFF);
    for (const [name, args] of fetches.slice(1)) {
      await read(rig, name.slice(9), args, who);
      assert.deepEqual(rig.runs.at(-1)!.calls, [], name);
    }
  }
  rig.exec("delete from core_problems where guild = ? and module = 'helpdesk'", guild);
  const overview = await read(rig, "overview");
  assert.deepEqual([overview.down_line, overview.problems_line, overview.problem_channel], [PAGE.downUnknown, undefined, undefined]);
  assert.deepEqual(rig.runs.at(-1)!.calls, []);
});

// With one database per server, a server the bot was never used in has no tables: each data gives its `empty`. With
// the bot's one database the tables are there (guild A made them), so each data runs and finds nothing of guild B's.
for (const storage of ["server", "bot"] as const) test(`a new guild gets nothing in ${storage} storage: each data's empty, or an answer with nothing in it`, options, async t => {
  const rig = await start({ storage }); t.after(() => rig.close());
  const results = [], expected = [];
  for (const [name, args] of [...fetches, ["helpdesk_questions", { view: "rated", note: 1 }] as const]) {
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
    for (const key of ["waiting", "unanswered", "unanswered_hint", "asked", "answered", "helped", "unhelped", "helped_hint", "written", "written_hint", "notes", "used_week", "flagged", "ping_on", "synced", "settings"]) {
      assert.deepEqual(overview[key], empty[key], key);
    }
    assert.deepEqual([overview.setup_line, overview.setup_steps], [PAGE.setupNone, allSetupSteps]);
    assert.ok(overview.days.length === 30 && overview.days.every((d: Answer) => d.written + d.quoted + d.unknown + d.handed === 0));
  }
});

const allSetupSteps = `1. ${PAGE.setupNotes}\n2. ${PAGE.setupHelp}\n3. ${PAGE.setupRequests}`;

test("a new server's page shows the defaults and all setup steps, and hides the chart until a question", options, async () => {
  const empty = dashboardUi.data!.overview!.empty as Answer;
  assert.deepEqual(empty.settings, {
    helpChannels: [], answerAddressed: !CHAT_MODULE, topic: SETTINGS.topic.default, confidence: SETTINGS.confidence.default,
    whenUnknown: SETTINGS.whenUnknown.default, unknownToStaff: SETTINGS.unknownToStaff.default, dailyAnswers: DAILY_ANSWERS,
    perPerson: SETTINGS.perPerson.default, staffRoles: [], timezone: "UTC",
  });
  assert.deepEqual([empty.daily_answers, empty.notes, empty.setup_line, empty.setup_steps, empty.files_line, empty.days, empty.days_any, empty.written_off_line],
    [DAILY_ANSWERS, 0, PAGE.setupNone, allSetupSteps, PAGE.filesUnnamed, [], undefined, undefined]);
  assert.deepEqual([empty.unanswered_hint, empty.helped_hint, empty.written_hint, empty.written_tone],
    [PAGE.unansweredTimes(0), PAGE.helpedHint(0), PAGE.written, undefined]);
  assert.deepEqual(dashboardUi.data!.notes!.empty, { rows: [], total: 0 });
  // The page draws the setup notice from that answer, and the chart only once a day has a question.
  const page = (await compiled()).pages!.find(p => p.id === "helpdesk")!;
  const whenOf = (node: PageNode) => {
    const when = node.p?.when;
    return when && "data" in when && typeof when.data === "number" ? [page.data[when.data]!.name, ...when.path].join(".") : undefined;
  };
  const tree = [...nodes(page.root)];
  const setup = tree.find(node => node.t === "Section" && literal(node.p?.tone) === "warning" && whenOf(node) === "helpdesk_overview.setup_line")!;
  assert.deepEqual(setup.c?.filter(isPageNode).map(n => [n.t, literal(n.p?.format), n.c]), [
    ["Text", undefined, [{ data: 0, path: ["setup_line"] }]],
    ["Text", "markdown", [{ data: 0, path: ["setup_steps"] }]],
  ]);
  const chart = tree.find(node => node.t === "Chart")!;
  assert.equal(whenOf(chart), "helpdesk_overview.days_any");
  assert.deepEqual(literal(chart.p?.y), ["handed", "quoted", "written", "unknown"]);
});

test("setup numbers only the outstanding steps and disappears once the server is ready", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const check = async (line?: string, steps?: string) => {
    const data = await read(rig, "overview");
    assert.deepEqual([data.setup_line, data.setup_steps], [line, steps]);
    const problems: string[] = [];
    inspect(data, "overview", problems);
    assert.deepEqual(problems, []);
  };
  await check(PAGE.setupNone, allSetupSteps);
  writeRows(rig, guild, { notes: [{ title: "Walks", body: "Meet at the gate." }] });
  await check(PAGE.setupLeft, `1. ${PAGE.setupHelp}\n2. ${PAGE.setupRequests}`);
  setSettings(rig, { staffChannel: STAFF });
  await check(PAGE.setupLeft, `1. ${PAGE.setupHelp}`);
  setSettings(rig, { helpChannels: [HELP] });
  await check();
});

test("a server that answers only when addressed has no help-channel setup step", options, async t => {
  const rig = await start({ config: [["ADDRESSED_ONLY = false", "ADDRESSED_ONLY = true"]] }); t.after(() => rig.close());
  const data = await read(rig, "overview");
  assert.deepEqual([data.setup_line, data.setup_steps], [PAGE.setupNone, `1. ${PAGE.setupNotes}\n2. ${PAGE.setupRequests}`]);
});

test("pause times name midnight, UTC and cities with spaces", () => {
  assert.equal(PAGE.pausedUntil("12:00 AM", "UTC"), "midnight UTC");
  assert.equal(PAGE.pausedUntil("12:00 AM", "Europe/London"), "midnight, London time");
  assert.equal(PAGE.pausedUntil("7:00 PM", "America/New_York"), "7:00 PM, New York time");
  assert.equal(PAGE.pausedUntil("9:00 PM", "America/Argentina/Buenos_Aires"), "9:00 PM, Buenos Aires time");
});

for (const zone of ["Europe/London", "UTC", "America/New_York"]) test(`a pause lasts until the next UTC midnight in ${zone}`, options, async t => {
  const rig = await start(); t.after(() => rig.close());
  if (zone === "Europe/London") await seedBusy(rig);
  else {
    writeRows(rig, guild, {});
    if (zone !== "UTC") setGeneralSettings(rig, { timezone: zone });
  }
  const today = isoDay(Date.now());
  const midnight = Date.parse(today) + DAY;
  const time = new Intl.DateTimeFormat("en-US", { timeStyle: "short", timeZone: zone }).format(midnight).replace(/\u202f/g, " ");
  const check = async (day: string, hint: string, tone?: string) => {
    rig.exec("update helpdesk_state set ai_off = ? where guild_id = ?", day, guild);
    const data = await read(rig, "overview");
    assert.deepEqual([data.settings.timezone, data.written_hint, data.written_tone], [zone, hint, tone]);
  };
  await check(today, PAGE.paused(PAGE.pausedUntil(time, zone)), "warning");
  await check(isoDay(midnight - 2 * DAY), PAGE.written);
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
  assert.deepEqual([asked.text, asked.said, asked.staff_answer], ["Is the gate open to guests?", "I didn't know.", "Ask Bo."]);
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
      assert.ok(words.endsWith(".") && words.split(". ").every(sentence => sentence.length <= 120) && !/[<:]|\d{15,}/.test(words), words);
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
  // Check again clears the answer problem too.
  ok(await rig.pageAs("owner", "method", "helpdesk_settings", { action: "recheck" }));
  overview = await read(rig, "overview");
  assert.deepEqual([overview.down_line, overview.problems_line], [undefined, undefined]);
});
