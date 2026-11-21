// A single transaction makes a server with 250 notes, 20,000 questions and six months of daily counts.
// Each filtered list is checked against the seed's own ordered IDs, at both ends, with the real read and size limits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fitText } from "../templates/lib/core/text.ts";
import { PAGE } from "../templates/lib/helpdesk/config.ts";
import { askedPrivately } from "../templates/lib/helpdesk/store.ts";
import { IDS, type TemplateRig } from "./template-harness.ts";
import {
  DAY, HELP, RULES, act, doneOf, emptyDay, inTransaction, isoDay, people, read, skip, start, writeRows,
  type Args, type NoteSeed, type QuestionSeed,
} from "./templates-helpdesk-page-rig.ts";

const options = { skip, timeout: 600_000 };
const guild = IDS.guildA, groups = 600, open = 3_000, waiting = 400;
const special = "Can someone show me how to get a ferry pass?";
const sources = ["staff", "import", "file", "setup", "tickets"] as const;
const pad = (i: number) => String(i).padStart(4, "0");

async function seedScale() {
  const rig = await start();
  const now = Date.now();
  const notes = Array.from({ length: 250 }, (_, i) => ({
    title: (i % 5 === 0 ? "Ferry " : "Workshop ") + pad(i + 1), body: i % 10 === 0 ? 'Bring your "field guide". '.repeat(57) : "Bring the field guide along.",
    source: sources[i % sources.length]!, source_channel: i % 5 === 1 ? RULES : "", source_message: i % 5 === 1 ? String(680000000000000000n + BigInt(i)) : "",
    uses: i % 9, helpful: i % 9 ? 1 : 0, unhelpful: i % 9 === 8 ? 5 : 0, created_at: now - (i % 12) * DAY, id: i + 1,
  } satisfies NoteSeed));
  const countDays = Array.from({ length: 180 }, (_, i) => emptyDay(isoDay(now - (179 - i) * DAY)));
  const byDay = new Map(countDays.map(day => [day.day, day]));
  const questions = Array.from({ length: 20_000 }, (_, i) => {
    const id = i + 1, isOpen = i < open, isWaiting = i >= open && i < open + waiting, isPrivate = id % 10 === 0;
    // One wording is much more frequent than the others. Tied times exercise the ID tiebreak on every list.
    const wording = i < 50 ? 0 : 1 + (i - 50) % (groups - 1);
    const term = i % 4 === 0 ? "ferry" : "workshop";
    const text = isOpen ? wording === 0 ? special : `What time is the ${wording % 4 ? "studio" : "ferry"} session ${pad(wording)}?`
      : `Where is the ${term} pickup for booking ${id}?` + (i % 997 === 0 ? ' My map says "east gate".'.repeat(50) : "");
    const status = isOpen ? i % 2 ? "unsure" : "unknown" : isWaiting ? "handed" : i % 19 === 0 ? "removed" : i % 9 === 0 ? "quoted" : "answered";
    const mode = isPrivate ? "private" : isOpen || isWaiting ? "reply" : status === "quoted" ? "quote" : "notes";
    const asked_at = now - Math.floor(i / 3) * 365_000 - 1_000;
    const handed_at = isWaiting ? asked_at + 100 : 0;
    const person = people[i % people.length]!;
    const q = {
      id, text, status, mode, asked_at, handed_at, message_id: isPrivate ? "" : String(670000000000000000n + BigInt(i)),
      channel_id: HELP, user_id: person.id, user_name: person.name, rating: isOpen || isWaiting ? 0 : i % 7 === 1 ? -1 : i % 7 < 5 ? 1 : 0,
      notes: JSON.stringify(isOpen || isWaiting ? [] : [1 + i % 250]), answer: isOpen ? "" : i % 997 === 0 ? 'Use the "east gate". '.repeat(54) : "Meet at the east gate.",
    } satisfies QuestionSeed;
    const day = byDay.get(isoDay(asked_at))!;
    day.asked++;
    if (status === "answered") day.written++;
    if (status === "quoted") day.quoted++;
    if (status === "unknown" || status === "unsure") day[status]++;
    if (isWaiting) day.handed++;
    if (q.rating === 1) day.helpful++;
    if (q.rating === -1) day.unhelpful++;
    return q;
  });
  try {
    inTransaction(rig, guild, db => writeRows(db, guild, { questions, notes, days: countDays }));
    const [counts] = rig.query(`select count(*) as questions, sum(message_id = '') as private,
      sum(handed_at > 0 and handoff_at = 0 and card_done = 0) as waiting,
      sum(status in ('unknown','unsure')) as open, count(distinct case when status in ('unknown','unsure') then norm end) as wordings
      from helpdesk_questions where guild_id = ?`, guild);
    assert.deepEqual({ ...counts }, { questions: 20_000, private: 2_000, waiting: 400, open: 3_000, wordings: 600 });
    assert.equal(rig.query("select day from helpdesk_days where guild_id = ?", guild).length, 180);
    assert.deepEqual({ ...rig.query("select notes, next_note from helpdesk_state where guild_id = ?", guild)[0] }, { notes: 250, next_note: 251 });
    return { rig, questions, notes };
  } catch (error) { rig.close(); throw error; }
}
let seeded: ReturnType<typeof seedScale> | undefined;
const board = () => seeded ??= seedScale();
const timings: Array<{ name: string; args: Args; ms: number }> = [];
test.after(async () => {
  if (timings.length) {
    const slowest = timings.reduce((a, b) => a.ms >= b.ms ? a : b);
    console.log(`Slowest help desk read of ${timings.length}: ${slowest.name} ${JSON.stringify(slowest.args)} in ${Math.round(slowest.ms)} ms.`);
  }
  if (seeded) (await seeded.catch(() => undefined))?.rig.close();
});

async function timed(rig: TemplateRig, name: string, args: Args) {
  const start = performance.now();
  const data = await read(rig, name, args);
  const ms = performance.now() - start;
  timings.push({ name, args, ms });
  const label = name + " " + JSON.stringify(args);
  assert.ok(ms < 5_000, `${label}: ${Math.round(ms)} ms`);
  assert.ok(JSON.stringify(data).length < 64_000, label);
  return data;
}
type Id = { id: number };
async function ends(rig: TemplateRig, name: string, args: Args, expected: Id[]) {
  const last = Math.max(1, Math.ceil(expected.length / 10));
  const seen = new Set<number>();
  for (const page of new Set([1, last])) {
    const result = await timed(rig, name, { ...args, page, limit: 10 });
    assert.equal(result.total, expected.length, JSON.stringify(args));
    const ids = (result.rows as Id[]).map(r => r.id);
    assert.deepEqual(ids, expected.slice((page - 1) * 10, page * 10).map(r => r.id), JSON.stringify({ ...args, page }));
    for (const id of ids) { assert.ok(!seen.has(id), "repeated ID " + id); seen.add(id); }
  }
}

const isOpen = (q: { status: string }) => ["unknown", "unsure"].includes(q.status);
test("the overview and question lists fit, count and page stably for every filter at 20,000 questions", options, async () => {
  const { rig, questions } = await board();
  const overview = await timed(rig, "overview", {});
  assert.deepEqual([overview.notes, overview.waiting, overview.unanswered, overview.days.length], [250, waiting, groups, 30]);
  const newest = [...questions].sort((a, b) => b.asked_at - a.asked_at || b.id - a.id);
  const grouped = new Map<string, typeof questions[number]>();
  for (const q of newest.filter(isOpen)) if (!grouped.has(q.text)) grouped.set(q.text, q);
  const unanswered = [...grouped.values()];
  const oldest = questions.filter(q => q.handed_at).sort((a, b) => a.handed_at - b.handed_at || a.id - b.id);
  await ends(rig, "questions", { view: "waiting" }, oldest);
  await ends(rig, "questions", { view: "unanswered" }, unanswered);
  await ends(rig, "questions", { view: "unanswered", q: "ferry" }, unanswered.filter(q => q.text.includes("ferry")));
  const all = newest.filter(q => !askedPrivately(q) || q.handed_at || isOpen(q));
  await ends(rig, "questions", { view: "all" }, all);
  for (const [what, list] of [
    ["answered", all.filter(q => q.status === "answered")], ["quoted", all.filter(q => q.status === "quoted")],
    ["unknown", all.filter(isOpen)], ["handed", all.filter(q => q.handed_at)], ["removed", all.filter(q => q.status === "removed")],
  ] as const) await ends(rig, "questions", { view: "all", what }, list);
  for (const [rating, score] of [["helped", 1], ["unhelped", -1], ["none", 0]] as const) {
    await ends(rig, "questions", { view: "all", rating }, all.filter(q => q.rating === score));
  }
  await ends(rig, "questions", { view: "all", q: "ferry" }, all.filter(q => q.text.includes("ferry")));
  await ends(rig, "questions", { view: "all", what: "answered", rating: "helped", q: "ferry" },
    all.filter(q => q.status === "answered" && q.rating === 1 && q.text.includes("ferry")));
});

test("a search on the waiting list pages only requests matching those words", options, async () => {
  const { rig, questions } = await board();
  const matching = questions.filter(q => q.handed_at && q.text.includes("ferry")).sort((a, b) => a.handed_at - b.handed_at || a.id - b.id);
  await ends(rig, "questions", { view: "waiting", q: "ferry" }, matching);
});

test("notes fit and page stably at the cap for every source, rating, order and a title search", options, async () => {
  const { rig, notes } = await board();
  const used = [...notes].sort((a, b) => b.uses - a.uses || a.id - b.id);
  await ends(rig, "notes", { order: "used" }, used);
  for (const source of sources) await ends(rig, "notes", { source }, used.filter(n => n.source === source));
  await ends(rig, "notes", { show: "flagged" }, used.filter(n => n.unhelpful >= n.helpful + 3));
  await ends(rig, "notes", { show: "unused" }, used.filter(n => !n.uses));
  await ends(rig, "notes", { order: "newest" }, [...notes].sort((a, b) => b.created_at - a.created_at || b.id - a.id));
  await ends(rig, "notes", { order: "title" }, [...notes].sort((a, b) => a.title.localeCompare(b.title, "en")));
  await ends(rig, "notes", { q: "ferry" }, used.filter(n => n.title.startsWith("Ferry")));
  await ends(rig, "notes", { source: "import", show: "flagged", q: "field guide", order: "newest" },
    notes.filter(n => n.source === "import" && n.unhelpful >= n.helpful + 3).sort((a, b) => b.created_at - a.created_at || b.id - a.id));
});

test("one Teach closes all fifty open questions of the same wording at the notes cap", options, async () => {
  const { rig } = await board();
  const found = await timed(rig, "questions", { view: "unanswered", q: special });
  assert.equal(found.total, 1);
  const [row] = found.rows;
  assert.equal(row.times, 50);
  const words = doneOf(await act(rig, "question", { action: "teach", question: row.id, answer: "Collect a pass at the booth.", save: false, tell: true }));
  assert.equal(words, PAGE.done.told(row.name) + " " + PAGE.done.noNote);
  const [after] = rig.query("select count(*) as n, sum(status = 'answered') as answered from helpdesk_questions where guild_id = ? and text = ?", guild, special);
  assert.deepEqual({ ...after }, { n: 50, answered: 50 });
  assert.equal((await timed(rig, "questions", { view: "unanswered", q: special })).total, 0);
  assert.equal((await timed(rig, "questions", { view: "unanswered" })).total, 599);
});

for (const escaped of [true, false]) test(`ten ${escaped ? "quote-and-newline" : "ordinary"} questions with full answers fit in every manager list`, options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const notes = Array.from({ length: 12 }, (_, i) => ({ title: `Walk ${i} `.padEnd(100, "x"), body: "Meet the host at the gate." }));
  const noteIds = writeRows(rig, guild, { notes }).notes;
  const textFor = (i: number) => escaped ? `q${i}?` + '"\n'.repeat(995) : `Walk ${i}? `.padEnd(1_000, "When does the last walk leave? ");
  const answer = escaped ? '"\n'.repeat(900) : "".padEnd(1_800, "The next walk leaves at noon. ");
  const staff = escaped ? '\n"'.repeat(750) : "".padEnd(1_500, "Meet the host by the gate. ");
  const presses = ["kai is on it.", "Answered by bo.", "Saved as a note."];
  const questions = Array.from({ length: 10 }, (_, i) => ({
    text: textFor(i), status: i % 2 ? "unsure" : "unknown", mode: "notes", handed_at: Date.now(),
    answer, staff_answer: staff, notes: JSON.stringify(noteIds), card_lines: JSON.stringify(presses),
  }));
  const ids = writeRows(rig, guild, { questions }).questions;
  const sources = notes.map(n => n.title).join(" · ");
  for (const view of ["all", "unanswered", "waiting"]) {
    const result = await read(rig, "questions", { view, page: 1, limit: 10 }, "manager");
    const length = JSON.stringify(result).length;
    assert.ok(length < 64_000, `${view}: ${length} characters`);
    assert.equal(result.total, 10, view);
    assert.deepEqual(result.rows.map((r: Id) => r.id).sort((a: number, b: number) => a - b), ids, view);
    for (const row of result.rows) {
      assert.ok(row.text.length <= 500 && row.text.endsWith("…"), view);
      assert.equal(row.text, fitText(questions[ids.indexOf(row.id)]!.text, 500));
      assert.deepEqual([row.said, row.staff_answer, row.sources_line, row.stands_line],
        [fitText(answer, 500), fitText(staff, 500), fitText(sources, 300), view === "unanswered" ? undefined : presses.join(" ")]);
      assert.ok(!Object.hasOwn(row, "question_md"));
    }
  }
});
