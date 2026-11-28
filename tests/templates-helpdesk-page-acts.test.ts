// Press a real staff card and the same dashboard action in twin servers. Compare what the member and staff
// see, then exercise stale cards, failed posts, notes, imports and settings through the page's methods.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { COPY, LIMITS, PAGE } from "../templates/lib/helpdesk/config.ts";
import type { Question } from "../templates/lib/helpdesk/store.ts";
import { BOT, components, IDS, PAGE_PEOPLE, textOf, type Run, type TemplateRig } from "./template-harness.ts";
import {
  ADA, ASKER, BO, CY, DAY, DEE, FAQ, HELP, KAI, RULES, STAFF, TIMED_OUT, act, cardPress, doneOf, emptyDay, isoDay, liveQuestion, liveWords, ok, read, refusalOf, requestProblem,
  savedSettings, setSettings, setStaff, skip, snapshot as tableSnapshot, start, writeRows, type Args,
} from "./templates-helpdesk-page-rig.ts";

const options = { skip, timeout: 180_000 };
const guild = IDS.guildA, answer = "Yes. Meet the hosts at the east gate.", title = "Guests on the lantern walk";
const seen: Array<{ name: string; run: Run }> = [];
const press = async (rig: TemplateRig, name: string, args: Args) => {
  const run = await act(rig, name, args);
  seen.push({ name, run });
  return run;
};
const done = async (rig: TemplateRig, name: string, args: Args, words: string) => {
  const run = await press(rig, name, args);
  assert.equal(doneOf(run), words);
  return run;
};
const writes = (run: Run) => run.sql.filter(s => /^\s*(insert|update|replace|delete)\b/i.test(s));
function kvRows(rig: TemplateRig, server: string) {
  // ctx.kv creates its table on first use in the event's database.
  if (!rig.queryIn(server, "select name from sqlite_schema where type = 'table' and name = 'kv'").length) return [];
  return rig.queryIn<{ key: string; value: string }>(server, "select key, value from kv order by key");
}
function snapshot(rig: TemplateRig, server: string = guild) {
  return JSON.stringify([tableSnapshot(rig, server), kvRows(rig, server)]);
}
async function no(rig: TemplateRig, name: string, args: Args, words: string) {
  const before = snapshot(rig);
  const run = await press(rig, name, args);
  assert.equal(refusalOf(run), words);
  assert.equal(snapshot(rig), before);
  if (name === "settings" && args.action === "save") assert.deepEqual(writes(run), []);
  assert.deepEqual(run.actions, []);
  return run;
}
const questions = (rig: TemplateRig) => rig.query<Question>("select * from helpdesk_questions where guild_id = ? order by id", guild);
const notes = (rig: TemplateRig) => rig.query<{ id: number; title: string; body: string; also: string; source: string; source_message: string; author_name: string }>(
  "select id, title, body, also, source, source_message, author_name from helpdesk_notes where guild_id = ? order by id", guild);
const posted = (run: Run) => run.actions.filter(a => a.type === "send");
const edits = (run: Run) => run.actions.filter(a => a.type === "edit");
const messageEvent = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(e: unknown): Promise<Run> }).run({
  bot: BOT, guild, channel: HELP, at: Date.now(), ...event,
});
const editQuestion = (rig: TemplateRig, id: string, content: string) => messageEvent(rig, {
  kind: "messageEdited", user: ASKER, message: { id, content, editedAt: Date.now() },
});
function storedChecks(rig: TemplateRig, server: string = guild): Record<string, string> {
  const record = kvRows(rig, server).find(row => row.key === `helpdesk:checks:${server}`);
  return JSON.parse(record?.value ?? "{}");
}
function postInHelp(run: Run) {
  const sends = posted(run);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]!.channel, HELP);
  const content = sends[0]!.message.content!;
  assert.ok(content.includes(`<@${ASKER.id}>`) && content.includes(answer), content);
  return content;
}
const expectedWords = {
  take: PAGE.done.take, done: PAGE.done.done, answer: PAGE.done.posted(ASKER.name) + " " + PAGE.done.savedToo,
  teach: PAGE.done.taught(title) + " " + PAGE.done.told(ASKER.name), dismiss: PAGE.done.dismissed(3),
};
for (const action of ["take", "done", "answer", "teach", "dismiss"] as const) test(`the card and page do the same work for ${action}`, options, async t => {
  const effects = [];
  for (const side of ["card", "page"] as const) {
    const rig = await start(); t.after(() => rig.close());
    setStaff(rig, CY);
    const open = action === "teach" || action === "dismiss";
    const { row, card, message } = await liveQuestion(rig, open ? "unanswered" : "request");
    writeRows(rig, guild, { questions: ["unknown", "unsure"].map(status => ({ text: row.text, norm: row.norm, status, mode: "" })) });
    const actor = side === "card" ? CY : ADA;
    const button = `helpdesk:card:${action}:${row.id}`;
    assert.ok(components(message).some(b => b.customId === button));
    const form: Parameters<typeof cardPress>[4] = action === "answer" ? { modal: "helpdesk-reply", fields: { answer, title }, checked: { save: true } }
      : action === "teach" ? { modal: "helpdesk-teach", fields: { answer, title }, checked: { tell: true } } : undefined;
    const run = side === "card" ? await cardPress(rig, button, card, actor, form)
      : await done(rig, "question", { action, question: row.id, ...(form ? { answer, title, save: true } : {}), ...(action === "teach" ? { tell: true } : {}) }, expectedWords[action]);
    ok(run);
    const [changed, ...same] = questions(rig);
    const normalize = (s: string) => s.replaceAll(actor.name, "{staff}").replace(/<t:\d+(:\w)?>/g, "<time>");
    const stored = notes(rig).map(n => ({ ...n, author_name: normalize(n.author_name) }));
    assert.deepEqual(stored, form ? [{ id: 1, title, body: answer, also: liveWords, source: "staff", source_message: "", author_name: "{staff}" }] : []);
    assert.equal(changed!.status, action === "dismiss" ? "dismissed" : form ? "answered" : "handed");
    assert.equal(changed!.card_done, ["done", "dismiss", "teach"].includes(action) ? 1 : 0);
    assert.equal(changed!.claimed_by, action === "take" ? actor.name : "");
    const expectedLine = { take: COPY.onIt, done: COPY.doneBy, answer: COPY.answeredBy, teach: COPY.answeredBy, dismiss: COPY.dismissedBy }[action];
    assert.deepEqual(JSON.parse(changed!.card_lines), [expectedLine.replace("{staff}", actor.name), ...(form ? [COPY.savedAsNote] : [])]);
    assert.deepEqual(same.map(q => q.status), action === "dismiss" ? ["dismissed", "dismissed"] : form ? ["answered", "answered"] : ["unknown", "unsure"]);
    const cardEdits = edits(run);
    assert.equal(cardEdits.length, 1);
    const edit = cardEdits[0]!;
    assert.deepEqual([edit.channel, edit.messageId], [STAFF, card]);
    if (!form) assert.deepEqual(posted(run), []);
    effects.push({ status: changed!.status, done: changed!.card_done, lines: normalize(changed!.card_lines), claimed: normalize(changed!.claimed_by),
      staffAnswer: normalize(changed!.staff_answer), stored, post: form ? normalize(postInHelp(run)) : "",
      cardText: normalize(textOf(edit.message)), buttons: components(edit.message) });
  }
  assert.deepEqual(effects[1], effects[0]);
});

test("a card press redraws the pressed request, while the page redraws the newest request", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  setStaff(rig, CY);
  const { row, card: first } = await liveQuestion(rig, "request");
  // Reopen the hand-off and send it through Ask the staff again. Both IDs are real bot-owned cards.
  rig.exec("update helpdesk_questions set handed_at = 0 where guild_id = ? and id = ?", guild, row.id);
  ok(await rig.click(`helpdesk:staff:${row.id}`, { user: ASKER, channel: HELP, messageId: row.answer_id }));
  const cards = JSON.parse(questions(rig)[0]!.cards) as [string, string][];
  assert.deepEqual(cards.map(c => c[1]), ["unanswered", "request", "request"]);
  const latest = cards.at(-1)![0];
  assert.notEqual(first, latest);
  const taken = await cardPress(rig, `helpdesk:card:take:${row.id}`, first, CY);
  ok(taken);
  assert.deepEqual(edits(taken).map(e => [e.channel, e.messageId]), [[STAFF, first]]);
  const finished = await done(rig, "question", { action: "done", question: row.id }, PAGE.done.done);
  assert.deepEqual(edits(finished).map(e => [e.channel, e.messageId]), [[STAFF, latest]]);
});

test("a page action leaves the live card alone when its kind belongs to a different action", options, async t => {
  for (const kind of ["request", "unanswered"] as const) {
    const rig = await start(); t.after(() => rig.close());
    const { row } = await liveQuestion(rig, kind);
    // An open wording still has a request card, or the newer request's card hasn't been posted yet.
    rig.exec("update helpdesk_questions set status = 'unknown', handed_at = ? where guild_id = ? and id = ?", Date.now(), guild, row.id);
    const dismiss = kind === "request";
    const run = await done(rig, "question", { action: dismiss ? "dismiss" : "done", question: row.id }, dismiss ? PAGE.done.dismissed(1) : PAGE.done.done);
    assert.equal(questions(rig)[0]!.card_done, 1);
    assert.ok(!run.calls.some(c => c.method === "edit"), kind);
  }
});

for (const storage of ["bot", "server"] as const) {
  test(`Teach can tell without saving, refuses to do neither, and says when a tell failed (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const { row } = await liveQuestion(rig, "unanswered");
    await done(rig, "question", { action: "check", question: row.id }, PAGE.done.check);
    const args = { action: "teach", question: row.id, answer, save: false };
    await no(rig, "question", { ...args, tell: false }, PAGE.refusal.nothingToDo);
    assert.equal(PAGE.done.noNote, "No note was saved.");
    const sent = await done(rig, "question", { ...args, tell: true }, PAGE.done.told(ASKER.name) + " " + PAGE.done.noNote);
    postInHelp(sent);
    assert.deepEqual(storedChecks(rig), {});
    assert.equal(questions(rig)[0]!.status, "answered");
    assert.deepEqual(notes(rig), []);
    await done(rig, "question", { action: "check", question: row.id }, PAGE.done.check);
    rig.exec("update helpdesk_questions set card_lines = '[]' where guild_id = ? and id = ?", guild, row.id);
    await no(rig, "question", { action: "answer", question: row.id, answer }, PAGE.staffAnsweredAlready);
    await done(rig, "question", { action: "uncheck", question: row.id }, PAGE.done.uncheck);
    const { questions: [id] } = writeRows(rig, guild, { questions: [{ text: "Are guests welcome?", status: "unknown" }] });
    await done(rig, "question", { action: "check", question: id }, PAGE.done.check);
    rig.refuse.set(HELP, "Missing Permissions");
    const failed = await done(rig, "question", { action: "teach", question: id, answer, title, tell: true },
      PAGE.done.taught(title) + " " + PAGE.done.notTold(ASKER.name));
    assert.deepEqual(posted(failed), []);
    assert.deepEqual(storedChecks(rig), { [id]: ADA.id });
    assert.equal(notes(rig)[0]!.body, answer);
    const untold = questions(rig).find(q => q.id === id)!;
    assert.deepEqual([untold.staff_answer, JSON.parse(untold.card_lines)], ["", ["-# Done by " + ADA.name + ".", COPY.savedAsNote]]);
    rig.refuse.delete(HELP);
    postInHelp(await done(rig, "question", { action: "answer", question: id, answer }, PAGE.done.posted(ASKER.name) + " The mark is cleared."));
  });

  test(`Teach records Done for a voice question or an expired tell, and the older asker can still get a follow-up (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const [old, voice] = writeRows(rig, guild, { questions: [
      { text: "When is boarding?", status: "unknown", asked_at: Date.now() - 8 * DAY },
      { text: "Which dock?", status: "unsure", mode: "agent", channel_id: "", message_id: "" },
    ] }).questions;
    for (const id of [old, voice]) {
      await done(rig, "question", { action: "check", question: id }, PAGE.done.check);
      const saved = await done(rig, "question", { action: "teach", question: id, answer, title, save: true, tell: true }, PAGE.done.taught(title));
      assert.deepEqual(posted(saved), []);
      const q = questions(rig).find(q => q.id === id)!;
      assert.deepEqual([q.staff_answer, JSON.parse(q.card_lines)], ["", [`-# Done by ${ADA.name}.`, COPY.savedAsNote]]);
    }
    const rows = (await read(rig, "questions", { view: "waiting" })).rows;
    assert.deepEqual(rows.map((q: Args) => [q.id, q.can_answer]), [[old, true], [voice, false]]);
    postInHelp(await done(rig, "question", { action: "answer", question: old, answer }, PAGE.done.posted(ASKER.name) + " The mark is cleared."));
  });

  for (const editWorks of [true, false]) test(`when the answer post fails and editing the reply ${editWorks ? "works" : "fails"}, staff hear what happened (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const { row } = await liveQuestion(rig, "request");
    await done(rig, "question", { action: "check", question: row.id }, PAGE.done.check);
    rig.refuse.set(HELP, "Missing Permissions");
    if (!editWorks) rig.refusals.set(`edit:${row.answer_id}`, "Unknown Message");
    const run = await done(rig, "question", { action: "answer", question: row.id, answer }, editWorks ? PAGE.done.postedInReply + " The mark is cleared." : PAGE.done.notPosted(ASKER.name));
    assert.deepEqual(posted(run), []);
    assert.ok(run.calls.some(c => c.method === "edit" && c.args[0] === HELP && c.args[1] === row.answer_id));
    const reply = edits(run).find(e => e.channel === HELP && e.messageId === row.answer_id);
    assert.equal(Boolean(reply), editWorks);
    assert.deepEqual(storedChecks(rig), editWorks ? {} : { [row.id]: ADA.id });
    assert.equal(questions(rig)[0]!.staff_answer.includes(answer), editWorks);
    if (reply) assert.ok(reply.message.content!.includes(questions(rig)[0]!.staff_answer));
    else assert.equal((await read(rig, "questions", { view: "waiting" })).rows[0].can_answer, true);
  });

  test(`managers mark, clear and answer questions in Waiting without creating a help request (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const now = Date.now();
    const [earlier, request, later] = writeRows(rig, guild, { questions: [
      { text: "Can you check the ferry time?", asked_at: now - 8 * DAY },
      { text: "Can a host help me at the dock?", status: "handed", asked_at: now - 4 * DAY, handed_at: now - 2 * DAY },
      { text: "Is there a seat on the late ferry?", status: "unknown", asked_at: now - DAY },
    ] }).questions;
    const waiting = async (...ids: number[]) => {
      const { rows, total } = await read(rig, "questions", { view: "waiting" });
      assert.deepEqual(rows.map((r: Question) => r.id), ids);
      assert.equal(total, ids.length);
      assert.equal((await read(rig, "overview")).waiting, total);
      return rows;
    };
    const mark = async (action: "check" | "uncheck", question: number, words = "Marked. It's in Waiting now.") => {
      const run = await act(rig, "question", { question, action }, "manager");
      assert.equal(doneOf(run), words);
      assert.deepEqual(run.actions, []);
      assert.deepEqual(run.calls.map(call => call.method), ["memberPermissions", "fetchMember"]);
      assert.doesNotMatch(run.logs.join("\n"), /check on them|marked by|helpdesk:checks/i);
    };
    await waiting(request);
    const before = tableSnapshot(rig);
    for (const id of [later, request, earlier]) await mark("check", id);
    assert.equal(tableSnapshot(rig), before);
    assert.deepEqual(storedChecks(rig), { [earlier]: BO.id, [request]: BO.id, [later]: BO.id });
    const [first, middle, last] = await waiting(earlier, request, later);
    for (const row of [first, last]) {
      assert.deepEqual([row.checked, row.checked_by, row.can_check, row.can_uncheck], [true, BO.id, false, true]);
      assert.deepEqual([row.can_answer, row.can_take, row.can_done, row.can_teach, row.can_dismiss], [true, true, false, row === last, row === last]);
      assert.equal(row.stands_line, "Nobody has taken it yet.");
    }
    assert.equal(first.tell_ok, false, "Teach's seven-day tell limit has passed");
    const wording = (await read(rig, "questions", { view: "unanswered" })).rows[0];
    assert.deepEqual([wording.checked, wording.checked_by], [true, BO.id]);
    assert.deepEqual([wording.id, wording.can_check, wording.can_uncheck, wording.can_teach, wording.can_dismiss], [later, false, false, true, true]);
    assert.deepEqual([wording.can_take, wording.can_answer, wording.stands_line], [false, false, undefined]);
    assert.deepEqual([middle.checked, middle.can_answer, middle.can_take, middle.can_done], [true, true, true, true]);
    // A second manager's stale Check keeps the original attribution.
    await done(rig, "question", { action: "check", question: earlier }, PAGE.done.check);
    assert.equal(storedChecks(rig)[earlier], BO.id);
    await mark("uncheck", request, "Mark cleared. It's still waiting as a help request.");
    assert.equal((await waiting(earlier, request, later))[1].checked, false);
    await mark("check", request);
    await mark("uncheck", later, "Mark cleared. It's out of Waiting.");
    for (const action of ["take", "answer"]) await no(rig, "question", { action, question: later, answer }, "It isn't in Waiting any more.");
    await waiting(earlier, request);
    const [cleared] = (await read(rig, "questions", { view: "all", q: "late ferry" })).rows;
    assert.deepEqual([cleared.checked, cleared.checked_by, cleared.can_check, cleared.can_uncheck], [false, "", true, false]);
    await no(rig, "question", { action: "done", question: earlier }, PAGE.refusal.doneAlready);
    await done(rig, "question", { action: "take", question: earlier }, PAGE.done.take);
    const [taken] = await waiting(earlier, request);
    assert.deepEqual([taken.can_take, taken.stands_line, questions(rig)[0]!.claimed_by], [false, ADA.name + " is on it.", ADA.name]);
    await no(rig, "question", { action: "take", question: earlier }, PAGE.refusal.claimed(ADA.name));
    // The bot already answered this one. Staff can still follow up once through the mark.
    postInHelp(await done(rig, "question", { action: "answer", question: earlier, answer }, PAGE.done.posted(ASKER.name) + " The mark is cleared."));
    await no(rig, "question", { action: "answer", question: earlier, answer }, "This question was answered already.");
    await waiting(request);
    await done(rig, "question", { action: "done", question: request }, "Done. It stays in Waiting while it's marked.");
    assert.equal((await waiting(request))[0].can_done, false);
    await mark("check", later);
    await done(rig, "question", { action: "dismiss", question: later }, PAGE.done.dismissed(1));
    await waiting(request, later);
    assert.deepEqual(storedChecks(rig), { [request]: BO.id, [later]: BO.id });
  });

  test(`a help request card's Answer clears just its own mark (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    setStaff(rig, CY);
    const { row, card } = await liveQuestion(rig, "request");
    const [other] = writeRows(rig, guild, { questions: [{ text: row.text, status: "unknown" }] }).questions;
    for (const question of [row.id, other]) await done(rig, "question", { action: "check", question }, PAGE.done.check);
    const run = await cardPress(rig, `helpdesk:card:answer:${row.id}`, card, CY, { modal: "helpdesk-reply", fields: { answer, title }, checked: { save: true } });
    ok(run); postInHelp(run);
    assert.doesNotMatch(JSON.stringify([run.actions, run.logs]), /check on them|clear the mark|marked by|helpdesk:checks/i);
    assert.deepEqual(storedChecks(rig), { [other]: ADA.id });
    const { rows } = await read(rig, "questions", { view: "waiting" });
    assert.equal(rows.find((r: Question) => r.id === row.id).checked, false);
  });

  for (const side of ["card", "page"] as const) test(`after Teach tells the asker, staff can answer a new help request from the ${side} (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const { row } = await liveQuestion(rig, "unanswered");
    postInHelp(await done(rig, "question", { action: "teach", question: row.id, answer, save: false, tell: true }, PAGE.done.told(ASKER.name) + " " + PAGE.done.noNote));
    const passed = await rig.click(`helpdesk:staff:${row.id}`, { user: ASKER, channel: HELP, messageId: row.answer_id });
    ok(passed);
    const card = posted(passed).find(a => a.channel === STAFF)!;
    const button = `helpdesk:card:answer:${row.id}`;
    assert.ok(components(card.message).some(b => b.customId === button));
    await done(rig, "question", { action: "check", question: row.id }, PAGE.done.check);
    const [request] = (await read(rig, "questions", { view: "waiting" })).rows;
    assert.deepEqual([request.checked, request.can_answer, request.missing_line], [true, true, undefined]);
    const run = side === "card" ? await cardPress(rig, button, card.id, ADA, { modal: "helpdesk-reply", fields: { answer } })
      : await done(rig, "question", { action: "answer", question: row.id, answer }, PAGE.done.posted(ASKER.name) + " " + PAGE.done.markCleared);
    ok(run); postInHelp(run);
    assert.deepEqual(storedChecks(rig), {});
  });

  test(`Done keeps Answer on a marked request, including one taught before the request (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const { row } = await liveQuestion(rig, "unanswered");
    await done(rig, "question", { action: "teach", question: row.id, answer, save: false, tell: true },
      PAGE.done.told(ASKER.name) + " " + PAGE.done.noNote);
    ok(await rig.click(`helpdesk:staff:${row.id}`, { user: ASKER, channel: HELP, messageId: row.answer_id }));
    await done(rig, "question", { action: "check", question: row.id }, PAGE.done.check);
    await done(rig, "question", { action: "done", question: row.id }, PAGE.done.doneMarked);
    for (const view of ["all", "waiting"]) {
      const [request] = (await read(rig, "questions", { view })).rows;
      assert.deepEqual([request.id, request.can_answer, request.can_done, request.missing_line], [row.id, true, false, undefined]);
    }
    const reply = { action: "answer", question: row.id, answer };
    postInHelp(await done(rig, "question", reply, PAGE.done.posted(ASKER.name) + " " + PAGE.done.markCleared));
    assert.equal((await read(rig, "questions", { view: "waiting" })).total, 0);
    await no(rig, "question", reply, PAGE.refusal.doneAlready);
  });

  test(`a pre-release Teach without a delivery receipt can be answered through a mark (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const [id] = writeRows(rig, guild, { questions: [{ text: "Can I bring a guest?", status: "answered", mode: "reply", card_done: 1,
      asked_at: Date.now() - 29 * DAY, card_lines: '["-# Answered by kai."]' }] }).questions;
    await done(rig, "question", { action: "check", question: id }, PAGE.done.check);
    assert.equal((await read(rig, "questions", { view: "waiting" })).rows[0].can_answer, true);
    postInHelp(await done(rig, "question", { action: "answer", question: id, answer }, PAGE.done.posted(ASKER.name) + " " + PAGE.done.markCleared));
  });

  test(`a claim leaves with its mark, or follows the question onto its help request card (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const { row } = await liveQuestion(rig, "unanswered");
    const work = (action: string, words: string) => done(rig, "question", { action, question: row.id }, words);
    const waiting = async () => (await read(rig, "questions", { view: "waiting" })).rows[0];
    await work("check", PAGE.done.check);
    await work("take", PAGE.done.take);
    await work("uncheck", PAGE.done.uncheck);
    assert.equal(questions(rig)[0]!.claimed_by, "");
    await work("check", PAGE.done.check);
    const reopened = await waiting();
    assert.deepEqual([reopened.can_take, reopened.stands_line], [true, PAGE.nobody]);
    await work("take", PAGE.done.take);
    const passed = await rig.click(`helpdesk:staff:${row.id}`, { user: ASKER, channel: HELP, messageId: row.answer_id });
    ok(passed);
    const card = posted(passed).find(p => p.channel === STAFF)!;
    const who = ADA.name + " is on it.";
    assert.ok(textOf(card.message).includes(who));
    assert.ok(!components(card.message).some(b => b.label === "I'll take it"));
    assert.equal((await waiting()).stands_line, who);
    await work("uncheck", PAGE.done.uncheckRequest);
    assert.equal((await waiting()).stands_line, who);
    await no(rig, "question", { action: "take", question: row.id }, PAGE.refusal.claimed(ADA.name));
  });

  test(`a staff name cannot record delivery, and a delayed card cannot forget delivery (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const { row } = await liveQuestion(rig, "unanswered");
    const mark = () => done(rig, "question", { action: "check", question: row.id }, PAGE.done.check);
    await mark();
    // The claim line starts like an answer line because this is the staff member's display name.
    const name = "Answered by Bo";
    rig.exec("update helpdesk_questions set claimed_by = ?, card_lines = ? where guild_id = ? and id = ?",
      name, JSON.stringify([`-# ${name} is on it.`]), guild, row.id);
    assert.equal((await read(rig, "questions", { view: "waiting" })).rows[0].can_answer, true);
    rig.refuse.set(STAFF, "slow down: Discord is rate limiting this bot");
    ok(await rig.click(`helpdesk:staff:${row.id}`, { user: ASKER, channel: HELP, messageId: row.answer_id }));
    assert.deepEqual(JSON.parse(questions(rig)[0]!.cards).map((c: string[]) => c[1]), ["unanswered"]);
    const reply = { action: "answer", question: row.id, answer };
    postInHelp(await done(rig, "question", reply, PAGE.done.posted(ASKER.name) + " The mark is cleared."));
    rig.refuse.delete(STAFF);
    rig.exec("update core_timers set due = ? where guild = ? and kind = 'card'", Date.now() - 1_000, guild);
    rig.alarms.set("core:timer", Date.now() - 1_000);
    const retried = await rig.alarm();
    ok(retried!);
    const card = posted(retried!).find(a => a.channel === STAFF)!;
    assert.ok(components(card.message).some(b => b.label === "Answer"));
    assert.deepEqual(JSON.parse(questions(rig)[0]!.card_lines), [`-# ${name} is on it.`]);
    await mark();
    await no(rig, "question", reply, PAGE.refusal.handled);
    setStaff(rig, CY);
    const stale = await cardPress(rig, `helpdesk:card:answer:${row.id}`, card.id, CY, { modal: "helpdesk-reply", fields: { answer } });
    ok(stale);
    assert.deepEqual([replied(stale), posted(stale)], [COPY.handledAlready, []]);
  });

  test(`the card answers a deleted request and skips an untitled note (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    setStaff(rig, CY);
    const { row, card } = await liveQuestion(rig, "request");
    await done(rig, "question", { action: "check", question: row.id }, PAGE.done.check);
    ok(await messageEvent(rig, { kind: "messageDeleted", user: null, messages: [row.message_id] }));
    await done(rig, "question", { action: "uncheck", question: row.id }, PAGE.done.uncheckRequest);
    const waiting = (await read(rig, "questions", { view: "waiting" })).rows[0];
    assert.deepEqual([waiting.id, waiting.text, waiting.where_line, waiting.checked], [row.id, undefined, "They deleted their message.", false]);
    const run = await cardPress(rig, `helpdesk:card:answer:${row.id}`, card, CY, { modal: "helpdesk-reply", fields: { answer, title: "  " }, checked: { save: true } });
    ok(run); postInHelp(run);
    assert.equal(replied(run), "Answered. No note was saved, because it had no title.");
    assert.deepEqual([notes(rig), storedChecks(rig), questions(rig)], [[], {}, []]);
    const closed = edits(run)[0]!.message;
    assert.ok(textOf(closed).split("\n").includes("They deleted their message."));
    assert.doesNotMatch(textOf(closed), /Saved as a note|Go to the question/);
    assert.deepEqual(components(closed), []);
  });

  test(`Answer closes the marked question's unanswered card and a second mark permits only manual follow-up (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const { row, card } = await liveQuestion(rig, "unanswered");
    const mark = () => done(rig, "question", { action: "check", question: row.id }, PAGE.done.check);
    const reply = { action: "answer", question: row.id, answer, save: true };
    await mark();
    setStaff(rig, CY);
    const before = snapshot(rig);
    const cardTake = await cardPress(rig, `helpdesk:card:take:${row.id}`, card, CY);
    ok(cardTake);
    assert.equal(replied(cardTake), COPY.doneAlready);
    assert.equal(snapshot(rig), before);
    await no(rig, "question", reply, "Write a note title before saving it.");
    const sent = await done(rig, "question", { ...reply, title }, PAGE.done.posted(ASKER.name) + " " + PAGE.done.savedToo + " The mark is cleared.");
    postInHelp(sent);
    assert.deepEqual(notes(rig).map(n => n.title), [title]);
    assert.equal(questions(rig)[0]!.card_done, 1);
    const [closed] = edits(sent);
    assert.deepEqual([closed!.channel, closed!.messageId, components(closed!.message)], [STAFF, card, []]);
    assert.match(textOf(closed!.message), /Answered by/);
    assert.doesNotMatch(textOf(closed!.message), /check on them|mark is cleared/i);
    await mark();
    const words = "Staff answered it already. Follow up with them in Discord, then clear the mark.";
    const hasAnswer = async () => {
      const [q] = (await read(rig, "questions", { view: "waiting" })).rows;
      assert.deepEqual([q.checked, q.can_answer, q.missing_line], [true, false, words]);
      await no(rig, "question", { ...reply, title }, words);
    };
    await hasAnswer();
    rig.exec("update helpdesk_questions set card_lines = '[]' where guild_id = ? and id = ?", guild, row.id);
    await hasAnswer();
    rig.exec("update helpdesk_questions set staff_answer = ?, card_lines = '[]' where guild_id = ? and id = ?", answer, guild, row.id);
    await hasAnswer(); // An answer added to the bot's reply also counts on its own.
  });

  test(`the AI's current turn cannot be marked, and stale marks cannot bring private or expired questions into Waiting (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const [active, expired, byMode, byShape, request, queued] = writeRows(rig, guild, { questions: [
      { text: "When do we meet?", status: "answering" }, { text: "Last month's walk?" },
      { text: "An old private question", status: "unknown" }, { text: "Another private question", status: "unsure" },
      { text: "An open request", status: "handed", handed_at: Date.now() },
      { text: "Is there a queue?", status: "waiting" },
    ] }).questions;
    for (const id of [expired, byMode, byShape]) await done(rig, "question", { action: "check", question: id }, PAGE.done.check);
    rig.exec("update helpdesk_questions set asked_at = ? where guild_id = ? and id in (?, ?)", Date.now() - 31 * DAY, guild, expired, request);
    rig.exec("update helpdesk_questions set mode = 'private' where guild_id = ? and id = ?", guild, byMode);
    rig.exec("update helpdesk_questions set message_id = '' where guild_id = ? and id = ?", guild, byShape);
    const { rows, total } = await read(rig, "questions", { view: "waiting" });
    assert.deepEqual([rows.map((q: Question) => q.id), total, (await read(rig, "overview")).waiting], [[request], 1, 1]);
    const all = (await read(rig, "questions", { view: "all" })).rows;
    for (const id of [active, queued, byMode, byShape]) {
      const q = all.find((q: Question) => q.id === id);
      assert.deepEqual([q.can_check, q.checked, q.checked_by], [false, false, ""]);
    }
    for (const id of [active, queued]) {
      rig.exec("update helpdesk_questions set handed_at = ? where guild_id = ? and id = ?", Date.now(), guild, id);
      const q = (await read(rig, "questions", { view: "waiting" })).rows.find((r: Question) => r.id === id);
      assert.equal(q.can_answer, false);
      for (const action of ["check", "answer"]) await no(rig, "question", { action, question: id, answer }, "The AI is still answering it. Try again in a moment.");
    }
    await no(rig, "question", { action: "check", question: expired }, "It's older than 30 days, so it can't be marked.");
    for (const id of [expired, byMode, byShape]) {
      await no(rig, "question", { action: "take", question: id }, PAGE.refusal.leftWaiting);
      await no(rig, "question", { action: "answer", question: id, answer }, PAGE.refusal.leftWaiting);
    }
    const [fresh] = writeRows(rig, guild, { questions: [{ text: "What time is the next walk?" }] }).questions;
    await done(rig, "question", { action: "check", question: fresh }, PAGE.done.check);
    assert.deepEqual(storedChecks(rig), { [fresh]: ADA.id });
  });

  test(`staff answers and tells mention the asker without repeating edited or deleted words (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const original = "Can you call me at 555-0104 about my booking?", edited = "Can you help with my booking?";
    const [changed, gone] = [1, 2].map(() => rig.addHistory(HELP, original, { user: ASKER }));
    const [teachId, answerId] = writeRows(rig, guild, { questions: [changed, gone].map(m => ({
      text: original, message_id: m.id, status: "unknown", mode: "reply",
    })) }).questions;
    for (const question of [teachId, answerId]) await done(rig, "question", { action: "check", question }, PAGE.done.check);
    changed.content = edited;
    ok(await editQuestion(rig, changed.id, edited));
    const current = (await read(rig, "questions", { view: "waiting" })).rows.find((q: Question) => q.id === teachId);
    assert.deepEqual([current.text, current.where_line, current.message_id, current.title_default], [undefined, "They edited their message.", changed.id, undefined]);
    const told = await done(rig, "question", { action: "teach", question: teachId, answer, save: false, tell: true },
      PAGE.done.told(ASKER.name) + " " + PAGE.done.noNote);
    assert.equal(postInHelp(told), `<@${ASKER.id}>, the staff added an answer to your question.\n${answer}`);
    // Discord has deleted the second message. Its deletion event hasn't reached the bot yet.
    rig.history.set(HELP, [changed]);
    const sent = await done(rig, "question", { action: "answer", question: answerId, answer },
      PAGE.done.posted(ASKER.name) + " The mark is cleared.");
    assert.equal(postInHelp(sent), `<@${ASKER.id}>, ${ADA.name} answered your question.\n${answer}`);
    ok(await messageEvent(rig, { kind: "messageDeleted", user: null, messages: [gone.id] }));
    await no(rig, "question", { action: "answer", question: answerId, answer }, PAGE.refusal.gone);
  });

  test(`both pending AI states refuse a card Answer, and an edit discards the pending wording (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    setStaff(rig, CY);
    const { row, card } = await liveQuestion(rig, "request");
    for (const status of ["answering", "waiting"]) {
      rig.exec("update helpdesk_questions set status = ?, prompt = ? where guild_id = ? and id = ?", status, JSON.stringify({ text: row.text }), guild, row.id);
      const before = snapshot(rig);
      const run = await cardPress(rig, `helpdesk:card:answer:${row.id}`, card, CY, { modal: "helpdesk-reply", fields: { answer, title }, checked: { save: true } });
      ok(run);
      assert.deepEqual([posted(run), replied(run), snapshot(rig)], [[], PAGE.refusal.answering, before]);
    }
    rig.refusals.set(`edit:${row.answer_id}`, "You are being rate limited.");
    const erased = await editQuestion(rig, row.message_id, "Read https://example.test/private");
    ok(erased);
    const q = questions(rig)[0]!;
    assert.deepEqual([q.text, q.norm, q.answer, q.answer_id, q.status], ["", "", "", "", "unknown"]);
    const notices = () => rig.query("select key from core_timers where guild = ? and kind = 'show'", guild);
    assert.deepEqual(notices(), [{ key: String(row.id) }]);
    const removed = await messageEvent(rig, { kind: "messageDeleted", user: null, messages: [row.message_id] });
    ok(removed);
    assert.ok(removed.actions.some(a => a.type === "delete" && a.messageId === row.answer_id));
    assert.deepEqual(notices(), [], "deletion superseded the busy notice");
    assert.ok(!q.prompt.includes(row.text));
    assert.doesNotMatch(JSON.stringify([q, erased.agentSends]), /example\.test/);
  });

  test(`edits keep the link and erase the wording from notes, posts and later AI checks (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    setStaff(rig, CY);
    const { row, card } = await liveQuestion(rig, "unanswered");
    const injected = "Call 555-0147 or use https://example.test/private";
    const edited = await editQuestion(rig, row.message_id, injected);
    ok(edited);
    assert.deepEqual([edited.agentSends, posted(edited)], [[], []]);
    const [other] = writeRows(rig, guild, { questions: [{ text: "Can a friend join?", status: "unknown" }] }).questions;
    const second = questions(rig).find(q => q.id === other)!;
    ok(await editQuestion(rig, second.message_id, injected));
    const listed = await read(rig, "questions", { view: "unanswered" });
    assert.equal(listed.total, 2, "erased questions do not share a wording");
    for (const q of listed.rows) assert.deepEqual([q.where_line, q.text, q.title_default, q.times], ["They edited their message.", undefined, undefined, undefined]);
    const cardList = await rig.command("faq unanswered");
    ok(cardList);
    assert.match(replied(cardList), /\*\*They edited their message\.\*\*/);
    assert.doesNotMatch(replied(cardList), /“They edited/);
    setSettings(rig, { unknownToStaff: "weekly" });
    rig.exec("update core_timers set due = ? where guild = ? and kind = 'weekly'", Date.now() - 1_000, guild);
    rig.alarms.set("core:timer", Date.now() - 1_000);
    const weekly = await rig.alarm();
    assert.ok(weekly); ok(weekly);
    assert.match(textOf(posted(weekly)[0]?.message), /• They edited their message\. \(1 time\)/);
    for (const q of questions(rig)) assert.deepEqual([q.text, q.norm], ["", ""]);
    assert.equal((await read(rig, "overview")).unanswered, 2);
    const teach = { action: "teach", question: row.id, answer, save: true, tell: true };
    await no(rig, "question", teach, COPY.noteNeedsTitle);
    const noTitle = await cardPress(rig, `helpdesk:card:teach:${row.id}`, card, CY, { modal: "helpdesk-teach", fields: { answer }, checked: { tell: true } });
    ok(noTitle);
    assert.deepEqual([replied(noTitle), posted(noTitle), notes(rig)], [COPY.noteNeedsTitle, [], []]);
    const told = await done(rig, "question", { ...teach, title }, PAGE.done.taught(title) + " " + PAGE.done.told(ASKER.name));
    postInHelp(told);
    assert.equal(questions(rig).find(q => q.id === other)!.status, "unknown");
    await done(rig, "question", { action: "check", question: other }, PAGE.done.check);
    const sent = await done(rig, "question", { action: "answer", question: other, answer, title, save: true },
      PAGE.done.posted(ASKER.name) + " " + PAGE.done.savedToo + " The mark is cleared.");
    postInHelp(sent);
    assert.deepEqual(notes(rig).map(n => [n.title, n.also]), [[title, ""], [title, ""]]);
    const decisions: unknown[] = [];
    const decide = rig.decide!;
    rig.decide = async request => { decisions.push(request); return decide(request); };
    const later = await rig.message("mochi, can we meet at the gate?", { user: ASKER, channel: HELP, mentionsBot: true });
    ok(later);
    assert.ok(decisions.length);
    assert.doesNotMatch(JSON.stringify([listed, told.actions, sent.actions, decisions, later.agentSends, notes(rig)]), /555-0147|example\.test\/private/);
  });

  test(`deleted and emptied questions keep their follow-ups until staff finish (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const [marked, both, request, neither] = writeRows(rig, guild, { questions: [
      { text: "Which gate?", status: "unknown" }, { text: "Where is the ferry?", handed_at: Date.now(), status: "handed" },
      { text: "Can you help?", handed_at: Date.now(), status: "handed" }, { text: "Move my booking?", status: "unknown" },
    ] }).questions;
    for (const id of [marked, both]) {
      await done(rig, "question", { action: "check", question: id }, PAGE.done.check);
      await done(rig, "question", { action: "take", question: id }, PAGE.done.take);
    }
    const messages = new Map(questions(rig).map(q => [q.id, q.message_id]));
    const removed = [marked, request, neither].map(id => messages.get(id)!);
    ok(await messageEvent(rig, { kind: "messageDeleted", user: null, messages: removed }));
    ok(await editQuestion(rig, messages.get(both)!, "<@123456789012345678> "));
    const rows = (await read(rig, "questions", { view: "waiting" })).rows;
    assert.equal(rows.length, 3);
    for (const q of rows) {
      assert.deepEqual([q.where_line, q.text, q.message_id, q.title_default], ["They deleted their message.", undefined, undefined, undefined]);
      assert.deepEqual([q.checked_by, q.stands_line], q.id === request ? ["", PAGE.nobody] : [ADA.id, ADA.name + " is on it."]);
    }
    assert.ok(!questions(rig).some(q => q.id === neither));
    assert.ok(questions(rig).every(q => q.text === "" && q.norm === ""));
    await done(rig, "question", { action: "done", question: both }, PAGE.done.doneMarked);
    assert.ok(questions(rig).some(q => q.id === both));
    await done(rig, "question", { action: "uncheck", question: both }, PAGE.done.uncheck);
    await done(rig, "question", { action: "done", question: request }, PAGE.done.done);
    const sent = await done(rig, "question", { action: "answer", question: marked, answer }, PAGE.done.posted(ASKER.name) + " The mark is cleared.");
    assert.equal(postInHelp(sent), `<@${ASKER.id}>, ${ADA.name} answered your question.\n${answer}`);
    assert.deepEqual([questions(rig), storedChecks(rig), (await read(rig, "overview")).waiting], [[], {}, 0]);
  });

  test(`a synced note keeps following its source, and an edited question cannot start a note (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const original = "Can I bring a friend to this event?";
    const message = rig.addHistory(HELP, original, { user: ADA });
    const short = rig.addHistory(HELP, "Which gate?", { user: ADA });
    writeRows(rig, guild, { questions: [message, short].map(m => ({ text: m.content, message_id: m.id, user_id: ADA.id, status: "unknown" })) });
    const importNotes = () => rig.command("faq import-notes", { channel: HELP }, { user: ADA });
    ok(await importNotes());
    const [source] = notes(rig);
    assert.deepEqual(notes(rig).map(n => n.source_message), [message.id]);
    for (const m of [message, short]) {
      m.content = m === message ? "**East gate**\nUse this gate for the walks." : "**Call 555-0133**\nGo to https://example.test/private";
      m.editedAt = Date.now();
    }
    const saved = () => notes(rig).map(n => [n.id, n.title, n.body, n.source_message]);
    // The reread can arrive before either edit event.
    ok(await importNotes());
    assert.deepEqual(saved(), [[source!.id, "East gate", "Use this gate for the walks.", message.id]]);
    message.content = "**West gate**\nMeet at the west gate.";
    for (const m of [message, short]) ok(await messageEvent(rig, { kind: "messageEdited", user: ADA, message: { id: m.id, content: m.content, editedAt: m.editedAt } }));
    const expected = [[source!.id, "West gate", "Meet at the west gate.", message.id]];
    assert.deepEqual(saved(), expected);
    ok(await importNotes());
    assert.deepEqual(saved(), expected);
    assert.deepEqual(questions(rig).map(q => [q.text, q.norm]), [["", ""], ["", ""]]);
  });

  test(`edits and deletes without message IDs skip questions and synced notes (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    setSettings(rig, { syncChannels: [HELP] });
    writeRows(rig, guild, { questions: [{ text: "A private question", message_id: "", mode: "private" }],
      notes: [{ title: "Handwritten", body: "Keep this note.", source: "staff" }] });
    const before = snapshot(rig);
    for (const event of [
      { kind: "messageEdited", user: ASKER, message: { content: "An edit with no id", editedAt: Date.now() } },
      { kind: "messageEdited", user: ASKER, message: { id: "", content: "", editedAt: Date.now() } },
      ...[undefined, [], [""]].map(messages => ({ kind: "messageDeleted", user: null, messages })),
    ]) {
      const run = await messageEvent(rig, event);
      ok(run);
      assert.deepEqual(run.sql.filter(sql => /helpdesk_questions|helpdesk_notes/.test(sql)), []);
      assert.deepEqual([snapshot(rig), run.actions], [before, []]);
    }
    const [id] = writeRows(rig, guild, { questions: [{ text: "Public question" }] }).questions;
    const publicRow = questions(rig).find(q => q.id === id)!;
    ok(await messageEvent(rig, { kind: "messageDeleted", user: null, messages: ["", publicRow.message_id] }));
    assert.deepEqual(questions(rig).map(q => q.text), ["A private question"]);
    assert.deepEqual(notes(rig).map(n => n.title), ["Handwritten"]);
  });

  test(`check and uncheck refuse private, hidden and other-server questions and timed-out managers (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    ok(await rig.command("help", {}, { guild: IDS.guildB }));
    const [b] = writeRows(rig, IDS.guildB, { questions: [{ text: "When is the next walk?" }] }).questions;
    const [visible, quiet, privateMode, privateShape] = writeRows(rig, guild, { questions: [
      { text: "Where is the dock?" }, { text: "Is the gate open?", quiet: 1 }, { text: "Can I move my seat?", mode: "private", status: "unknown" },
      { text: "Can I change my address?", message_id: "", mode: "reply", status: "unsure" },
    ] }).questions;
    assert.equal(b, visible);
    setSettings(rig, { helpChannels: [HELP] });
    await done(rig, "question", { action: "check", question: quiet }, PAGE.done.check);
    setSettings(rig, { helpChannels: [] });
    assert.equal((await read(rig, "overview")).waiting, 0);
    assert.equal((await read(rig, "questions", { view: "waiting" })).total, 0);
    const { rows } = await read(rig, "questions", { view: "all" });
    for (const id of [privateMode, privateShape]) {
      const row = rows.find((r: Question) => r.id === id);
      assert.deepEqual([row.can_check, row.can_uncheck, row.checked_by], [false, false, ""]);
    }
    assert.equal(doneOf(await act(rig, "question", { action: "check", question: b }, "otherServer")), PAGE.done.check);
    for (const action of ["check", "uncheck"]) {
      for (const question of [quiet, privateMode, privateShape]) await no(rig, "question", { action, question }, PAGE.refusal.gone);
      const before = snapshot(rig, IDS.guildB);
      assert.equal(refusalOf(await act(rig, "question", { action, question: quiet }, "otherServer")), PAGE.refusal.gone);
      assert.equal(snapshot(rig, IDS.guildB), before);
    }
    await done(rig, "question", { action: "check", question: visible }, PAGE.done.check);
    TIMED_OUT.set(BO.id, Date.now() + DAY);
    const before = snapshot(rig);
    for (const action of ["check", "uncheck"]) {
      const run = await act(rig, "question", { action, question: visible }, "manager");
      assert.equal(refusalOf(run), PAGE.refusal.timedOut);
      assert.deepEqual(run.actions, []);
      assert.equal(snapshot(rig), before);
    }
    assert.deepEqual(storedChecks(rig), { [visible]: ADA.id });
    assert.deepEqual(storedChecks(rig, IDS.guildB), { [b]: PAGE_PEOPLE.otherServer.user.id });
  });

  test(`the 201st mark is refused until a mark clears or its question is deleted or hidden (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const ids = writeRows(rig, guild, { questions: Array.from({ length: 201 }, (_, i) => ({ text: `Booking ${i + 1}?` })) }).questions;
    const check = (question: number) => done(rig, "question", { action: "check", question }, PAGE.done.check);
    await check(ids[0]);
    const first199 = Object.fromEntries(ids.slice(0, 199).map(id => [id, ADA.id]));
    rig.execIn(guild, "update kv set value = ? where key = ?", JSON.stringify(first199), `helpdesk:checks:${guild}`);
    await check(ids[199]);
    assert.deepEqual(storedChecks(rig), { ...first199, [ids[199]]: ADA.id });
    assert.equal((await read(rig, "overview")).waiting, 200);
    await no(rig, "question", { action: "check", question: ids[200] }, "Too many questions are marked already. Clear some first.");
    assert.equal(Object.keys(storedChecks(rig)).length, 200);
    await done(rig, "question", { action: "uncheck", question: ids[199] }, PAGE.done.uncheck);
    await check(ids[200]);
    rig.exec("delete from helpdesk_questions where guild_id = ? and id = ?", guild, ids[0]);
    assert.equal((await read(rig, "overview")).waiting, 199);
    assert.ok(storedChecks(rig)[ids[0]]);
    await check(ids[199]);
    assert.deepEqual(storedChecks(rig), Object.fromEntries(ids.slice(1).map(id => [id, ADA.id])));
    await done(rig, "question", { action: "take", question: ids[1] }, PAGE.done.take);
    rig.exec("update helpdesk_questions set quiet = 1 where guild_id = ? and id = ?", guild, ids[1]);
    const [fresh] = writeRows(rig, guild, { questions: [{ text: "Another booking?" }] }).questions;
    await check(fresh);
    assert.equal(Object.keys(storedChecks(rig)).length, 200);
    assert.equal(storedChecks(rig)[ids[1]], undefined);
    const released = questions(rig).find(q => q.id === ids[1])!;
    assert.deepEqual([released.claimed_by, JSON.parse(released.card_lines)], ["", []]);
    rig.exec("delete from helpdesk_questions where guild_id = ? and id = ?", guild, fresh);
    await done(rig, "question", { action: "uncheck", question: ids[2] }, PAGE.done.uncheck);
    assert.deepEqual(storedChecks(rig), Object.fromEntries(ids.slice(3).map(id => [id, ADA.id])));
  });

  test(`pruning expired marks removes deleted questions except open requests (${storage} storage)`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const [onlyMarked, request, fresh] = writeRows(rig, guild, { questions: [
      { text: "Follow up here?" }, { text: "Can staff help?", status: "handed", handed_at: Date.now() }, { text: "Another question?" },
    ] }).questions;
    const mark = (id: number) => done(rig, "question", { action: "check", question: id }, PAGE.done.check);
    await mark(onlyMarked);
    await mark(request);
    const messages = questions(rig).filter(q => q.id !== fresh).map(q => q.message_id);
    ok(await messageEvent(rig, { kind: "messageDeleted", user: null, messages }));
    assert.deepEqual(questions(rig).map(q => q.prompt), ["deleted", "deleted", ""]);
    rig.exec("update helpdesk_questions set asked_at = ? where guild_id = ? and id in (?, ?)", Date.now() - 31 * DAY, guild, onlyMarked, request);
    await mark(fresh);
    assert.deepEqual(storedChecks(rig), { [fresh]: ADA.id });
    assert.deepEqual(questions(rig).map(q => q.id), [request, fresh]);
  });
}

test("request actions look up the question again after the tab was opened", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const { row } = await liveQuestion(rig, "request");
  assert.equal((await read(rig, "questions", { view: "waiting" })).rows[0].can_take, true);
  rig.exec("update helpdesk_questions set claimed_by = 'kai' where guild_id = ? and id = ?", guild, row.id);
  const args = { question: row.id, answer };
  await no(rig, "question", { ...args, action: "take" }, PAGE.refusal.claimed("kai"));
  await no(rig, "question", { ...args, action: "answer", answer: "  " }, PAGE.refusal.writeAnswer);
  await done(rig, "question", { ...args, action: "done" }, PAGE.done.done);
  for (const action of ["done", "answer"]) await no(rig, "question", { ...args, action }, PAGE.refusal.doneAlready);
  const ids = writeRows(rig, guild, { questions: [
    { text: "A private booking", status: "handed", mode: "private", message_id: "", handed_at: Date.now() },
    { text: "Voice booking", status: "handed", mode: "agent", message_id: "", channel_id: "", handed_at: Date.now() },
    { text: "Which gate?", status: "unknown" }, { text: "Which dock?", status: "unsure" },
  ] }).questions;
  await no(rig, "question", { action: "answer", question: ids[0], answer }, PAGE.answerPrivate("/ask"));
  await no(rig, "question", { action: "answer", question: ids[1], answer }, PAGE.answerVoice);
  assert.equal((await read(rig, "questions", { view: "unanswered" })).total, 2);
  for (const [index, status] of ["answered", "dismissed"].entries()) {
    rig.exec("update helpdesk_questions set status = ? where guild_id = ? and id = ?", status, guild, ids[index + 2]!);
    for (const action of ["teach", "dismiss"]) await no(rig, "question", { action, question: ids[index + 2], answer }, PAGE.refusal.handled);
  }
  ok(await rig.command("help", {}, { guild: IDS.guildB }));
  writeRows(rig, IDS.guildB, { state: { next_question: 77 } });
  const [other] = writeRows(rig, IDS.guildB, { questions: [{ text: "A question in the other server" }] }).questions;
  for (const question of [other, 1001]) await no(rig, "question", { action: "done", question }, PAGE.refusal.gone);
});

test("a private request with no original message cannot post an answer to its channel", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const [question] = writeRows(rig, guild, { questions: [{ text: "Please check my booking.", mode: "reply", message_id: "", status: "handed", handed_at: Date.now() }] }).questions;
  const { rows: [row] } = await read(rig, "questions", { view: "waiting" });
  const run = await press(rig, "question", { action: "answer", question, answer });
  assert.deepEqual([row.can_answer, row.missing_line, run.outcome.ok, run.outcome.reason, run.outcome.error, posted(run)],
    [false, PAGE.answerPrivate("/ask"), false, "refused", PAGE.answerPrivate("/ask"), []]);
});

test("Ping me on and off twice keeps just the requested membership", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  for (const on of [true, true, false, false]) {
    await done(rig, "question", { action: "ping", on }, on ? PAGE.done.pingOn : PAGE.done.pingOff);
    assert.deepEqual(rig.query("select user_id from helpdesk_pings where guild_id = ?", guild).map(r => r.user_id), on ? [ADA.id] : []);
    assert.equal((await read(rig, "overview")).ping_on, on);
  }
});

test("a busy answer post rolls back the answer, the new note and other questions closed by it", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const { row } = await liveQuestion(rig, "request");
  writeRows(rig, guild, { questions: [{ text: row.text, norm: row.norm, status: "unknown" }] });
  rig.refuse.set(HELP, "Discord rate limited this request (try it again later)");
  const run = await no(rig, "question", { action: "answer", question: row.id, answer, title, save: true }, PAGE.refusal.busy);
  assert.ok(run.calls.some(c => c.method === "send" && c.args[0] === HELP));
});

test("editing an imported note detaches it, reindexes its chips, and removing it deletes its index", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const [id] = writeRows(rig, guild, { notes: [{ title: "Old gate", body: "Try the quay.", source: "import", source_channel: RULES, source_message: "630000000000000001" }] }).notes;
  await done(rig, "note", { action: "edit", note: id, title, body: answer, helpdesk_also: ["  plus one ", "companion"] }, PAGE.done.noteSaved(title));
  assert.deepEqual(notes(rig), [{ id, title, body: answer, also: "plus one, companion", source: "staff", source_message: "", author_name: "" }]);
  const terms = () => rig.query("select term from helpdesk_terms where guild_id = ? and note_id = ?", guild, id!).map(r => r.term);
  assert.ok(terms().includes("companion"));
  await done(rig, "note", { action: "remove", note: id }, PAGE.done.removed(title));
  assert.deepEqual([notes(rig), terms()], [[], []]);
});

test("Add validates every note, saves one or three, and only saves the rows that fit at the cap", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const row = (i: number) => ({ title: "Workshop " + i, body: "Meet outside the studio.", helpdesk_also: ["class", "session"] });
  await no(rig, "add", { helpdesk_new: [row(1), { title: "Missing body" }] }, PAGE.refusal.writeNote);
  await no(rig, "add", { helpdesk_new: [{}, { title: " ", body: "" }] }, PAGE.refusal.noNotes);
  await no(rig, "add", { helpdesk_new: [{ ...row(1), helpdesk_also: ["a".repeat(150), "b".repeat(149)] }] }, PAGE.refusal.alsoTooLong);
  await done(rig, "add", { helpdesk_new: [row(1)] }, PAGE.done.added(1, row(1).title));
  await done(rig, "add", { helpdesk_new: [row(2), row(3), row(4)] }, PAGE.done.added(3, row(2).title));
  assert.deepEqual(notes(rig).map(n => [n.title, n.body, n.also]), [1, 2, 3, 4].map(i => [row(i).title, row(i).body, "class, session"]));
  writeRows(rig, guild, { notes: Array.from({ length: LIMITS.notes - 6 }, (_, i) => ({ title: "Archive " + i, body: answer })) });
  await done(rig, "add", { helpdesk_new: [row(5), row(6), row(7)] }, PAGE.done.addedSome(2, 1));
  assert.equal(notes(rig).length, LIMITS.notes);
  assert.deepEqual(notes(rig).slice(-2).map(n => n.title), [row(5).title, row(6).title]);
  await no(rig, "add", { helpdesk_new: [row(7)] }, PAGE.refusal.cap(LIMITS.notes));
});

function listChannels(t: TestContext, ids: string[]) {
  const listed = ids.map((id, position) => ({ id, guild, type: "text" as const, name: `channel-${position}`, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
  t.mock.method(RecordingDiscordHost.prototype, "listChannels", async () => listed);
}

test("each settings form validates its own fields, persists changes and recognizes a repeat save", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  ok(await rig.command("faq notes"));
  setSettings(rig, { staffChannel: STAFF });
  // The server's channels, as Discord lists them: a picked channel must be one of them (core.checkSettingIn).
  listChannels(t, [HELP, FAQ, STAFF, RULES]);
  inChannel(t, () => ["view", "history"]);
  requestProblem(rig);
  const down = () => rig.query("select staff_down from helpdesk_state where guild_id = ?", guild)[0]!.staff_down;
  const save = (part: string, fields: Args) => ({ action: "save", part, ...fields });
  const parts: Array<[string, Args, Args]> = [
    ["where", { helpdesk_helpChannels: [HELP, FAQ], answerAddressed: false, whenUnknown: "say" }, { helpChannels: [HELP, FAQ], answerAddressed: false, whenUnknown: "say" }],
    ["how", { topic: "Art walks", confidence: "careful", dailyAnswers: 20, perPerson: 5 }, { topic: "Art walks", confidence: "careful", dailyAnswers: 20, perPerson: 5 }],
    ["requests", { helpdesk_staffChannel: FAQ, unknownToStaff: "each" }, { staffChannel: FAQ, unknownToStaff: "each" }],
    ["staff", { timezone: "Asia/Tokyo" }, { timezone: "Asia/Tokyo" }],
  ];
  const timer = () => rig.query<{ due: number }>("select due from core_timers where guild = ? and module = 'helpdesk' and kind = 'weekly' and key = 'summary'", guild)[0]!.due;
  const initial = timer();
  for (const [part, fields, expected] of parts) {
    const args = save(part, fields);
    await done(rig, "settings", args, PAGE.done.saved);
    const values = savedSettings(rig, part === "staff" ? "core" : "helpdesk");
    for (const [k, v] of Object.entries(expected)) assert.deepEqual(values[k], v, part + "." + k);
    await done(rig, "settings", args, PAGE.done.unchanged);
    if (part === "requests") {
      // A new help requests channel starts with no problems: the old channel's line goes (ruling 19).
      assert.equal(down(), "");
      assert.deepEqual(rig.query("select purpose from core_problems where guild = ? and module = 'helpdesk'", guild), []);
      const overview = await read(rig, "overview");
      assert.deepEqual([overview.down_line, overview.problems_line, overview.problem_channel], [undefined, undefined, undefined]);
    }
  }
  assert.notEqual(timer(), initial);
  const tokyo = timer();
  await done(rig, "settings", save("staff", { timezone: "london" }), PAGE.done.saved);
  assert.notEqual(timer(), tokyo);
  assert.equal(new Date(timer()).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" }), "10:00");
  assert.equal(savedSettings(rig, "core").timezone, "Europe/London");
  await no(rig, "settings", save("staff", { timezone: "Somewhere/Moon" }), PAGE.refusal.zone);
  await no(rig, "settings", save("how", { ...parts[1]![1], dailyAnswers: -1 }), "AI answers a day takes a whole number from 0 to 2,000.");
  await no(rig, "settings", save("requests", { ...parts[2]![1], helpdesk_pingRole: IDS.roleA }), PAGE.refusal.reload);
  await no(rig, "settings", save("how", { ...parts[1]![1], helpdesk_staffChannel: RULES }), PAGE.refusal.reload);
  // A channel of another server, or one the bot can't see, isn't saved (core.checkSettingIn's words).
  await no(rig, "settings", save("requests", { helpdesk_staffChannel: "200000000000000099", unknownToStaff: "each" }),
    "Help requests channel takes a channel of this server that the bot can see (text), or none.");
  requestProblem(rig);
  rig.exec("update helpdesk_state set staff_down = ? where guild_id = ?", FAQ, guild);
  assert.ok(rig.query("select purpose from core_problems where guild = ? and module = 'helpdesk'", guild).length);
  await done(rig, "settings", { action: "recheck" }, PAGE.done.rechecked);
  assert.equal(down(), "");
  assert.deepEqual(rig.query("select purpose from core_problems where guild = ? and module = 'helpdesk'", guild), []);
});

test("staff roles save to General once, and every value is checked before the roles or time zone change", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const host = RecordingDiscordHost.prototype;
  const roles = [IDS.roleA, IDS.roleB, IDS.roleC].map((id, i) => ({
    id, name: ["Hosts", "Guides", "Integration"][i]!, managed: id === IDS.roleC,
    color: 0, position: i + 1, permissions: [], hoist: false, mentionable: false,
  }));
  const otherRole = "400000000000000099";
  t.mock.method(host, "listRoles", async (server: string) => server === guild ? roles : [{ ...roles[0]!, id: otherRole }]);
  const save = (ids: string[], timezone = "UTC") => ({ action: "save", part: "staff", helpdesk_staffRoles: ids, timezone });
  const both = [IDS.roleA, IDS.roleB];
  await done(rig, "settings", save(both), PAGE.done.saved);
  assert.deepEqual(savedSettings(rig, "core").staffRoles, both);
  const again = await done(rig, "settings", save(both), PAGE.done.unchanged);
  assert.deepEqual(writes(again), []);
  await done(rig, "settings", save([IDS.roleA, IDS.roleA]), PAGE.done.saved);
  assert.deepEqual(savedSettings(rig, "core").staffRoles, [IDS.roleA]);

  for (const bad of [otherRole, guild, IDS.roleC]) {
    await no(rig, "settings", save([bad], "Asia/Tokyo"), "Staff roles takes up to 25 roles of this server.");
  }
  await no(rig, "settings", save(both, "Somewhere/Moon"), PAGE.refusal.zone);
  await done(rig, "settings", { action: "save", part: "staff", timezone: "Asia/Tokyo" }, PAGE.done.saved);
  const saved = savedSettings(rig, "core");
  assert.deepEqual([saved.staffRoles, saved.timezone], [[IDS.roleA], "Asia/Tokyo"]);
});

test("with verification in the bot, staff roles never include its Verified role; without it, the same role saves", options, async t => {
  const host = RecordingDiscordHost.prototype;
  const roles = [IDS.roleA, IDS.roleB].map((id, i) => ({
    id, name: ["Verified", "Hosts"][i]!, managed: false, color: 0, position: i + 1, permissions: [], hoist: false, mentionable: false,
  }));
  t.mock.method(host, "listRoles", async () => roles);
  const save = (ids: string[]) => ({ action: "save", part: "staff", helpdesk_staffRoles: ids, timezone: "UTC" });
  const both = await start({ more: ["verification"] }); t.after(() => both.close());
  both.execIn(guild, "insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value",
    guild, "verification", JSON.stringify({ ...savedSettings(both, "verification"), verifiedRole: IDS.roleA }));
  // Everyone who verifies would count as staff in every module: refused, in verification's own words, alone or with others.
  for (const ids of [[IDS.roleA], [IDS.roleB, IDS.roleA]]) await no(both, "settings", save(ids), PAGE.refusal.verifiedStaff);
  assert.deepEqual(savedSettings(both, "core").staffRoles ?? [], []);
  await done(both, "settings", save([IDS.roleB]), PAGE.done.saved);
  assert.deepEqual(savedSettings(both, "core").staffRoles, [IDS.roleB]);
  const alone = await start(); t.after(() => alone.close());
  await done(alone, "settings", save([IDS.roleA]), PAGE.done.saved);
  assert.deepEqual(savedSettings(alone, "core").staffRoles, [IDS.roleA]);
});

test("in a help channel's threads the bot answers only when it's mentioned: a quiet question there isn't kept, an addressed one is answered", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  setSettings(rig, { helpChannels: [HELP], staffChannel: STAFF, answerAddressed: true, whenUnknown: "quiet", unknownToStaff: "each" });
  rig.decide = async request => {
    const answer = (item: { questions: Record<string, { type: string }> }) => ({ answers: Object.fromEntries(Object.entries(item.questions).map(([id, spec]) => [
      id, spec.type === "choice" ? { type: "choice" as const, choice: "none", confidence: 0.9, probabilities: {} }
        : { type: "noul" as const, noul: ["asks", "topic"].includes(id) ? 0.95 : 0.01 },
    ])) });
    return ("items" in request ? { results: request.items.map(answer) } : answer(request)) as never;
  };
  // A thread under #help may be private (the message event doesn't say), with staff who can't see it reading the page.
  const THREAD = "200000000000000077", secret = "should we ban the account that spammed the art channel last night?";
  const quiet = await rig.message(secret, { user: CY, channel: THREAD, parent: HELP });
  ok(quiet);
  assert.deepEqual([quiet.actions, questions(rig)], [[], []]);
  for (const view of ["all", "unanswered"]) assert.deepEqual((await read(rig, "questions", { view }, "manager")).rows, [], view);
  // Addressed there, it takes the help channel's path: the bot answers in the thread, and keeps the question for staff.
  const addressed = await rig.message(`mochi, ${liveWords}`, { user: CY, channel: THREAD, parent: HELP, mentionsBot: true });
  ok(addressed);
  assert.ok(addressed.actions.some(a => a.type === "reply"), JSON.stringify(addressed.actions));
  assert.deepEqual(questions(rig).map(q => [q.channel_id, q.status]), [[THREAD, "unknown"]]);
});

for (const storage of ["bot", "server"] as const) test(`questions kept quietly from a help channel's threads before the update stay off every list, count and action (${storage} storage)`, options, async t => {
  const rig = await start({ storage }); t.after(() => rig.close());
  setSettings(rig, { helpChannels: [HELP], staffChannel: STAFF, whenUnknown: "quiet", unknownToStaff: "weekly" });
  const THREAD = "200000000000000077", secret = "should we ban the account that spammed the art channel last night?";
  const appeal = "mods only: is the appeal from last week still open for that account?";
  const seen = ["Where do I find the event calendar?", "How long do appeals stay open?"];
  // Kept as main kept them while a help channel's threads counted as the channel: quiet, under the thread's id (security
  // ruling 31). Beside them a quiet question in #help itself and one addressed in the thread, which still show.
  const { notes: [note] } = writeRows(rig, guild, { notes: [{ title: "Appeals", body: "Appeals stay open for two weeks." }] });
  const { questions: [hidden] } = writeRows(rig, guild, {
    questions: [
      { text: secret, user_id: CY.id, user_name: CY.name, channel_id: THREAD, status: "unknown", mode: "", quiet: 1 },
      { text: appeal, user_id: CY.id, user_name: CY.name, channel_id: THREAD, status: "answered", mode: "notes", quiet: 1, rating: -1, notes: JSON.stringify([note]) },
      { text: seen[0]!, channel_id: HELP, status: "unknown", mode: "", quiet: 1 },
      { text: seen[1]!, channel_id: THREAD, status: "unknown", mode: "reply", quiet: 0 },
    ],
    days: [{ ...emptyDay(isoDay(Date.now())), asked: 4, written: 1, unknown: 3 }],
  });
  const texts = (rows: Array<{ text: string }>) => rows.map(row => row.text).sort();
  for (const view of ["all", "unanswered"]) assert.deepEqual(texts((await read(rig, "questions", { view }, "manager")).rows), [...seen].sort(), view);
  assert.deepEqual((await read(rig, "questions", { view: "rated", note }, "manager")).rows, []);
  const overview = await read(rig, "overview", {}, "manager");
  assert.deepEqual([overview.unanswered, overview.unanswered_hint, overview.used_week], [2, PAGE.unansweredTimes(2), 0]);
  assert.equal((await read(rig, "notes", {}, "manager")).rows.find((row: { id: number }) => row.id === note).uses_line, PAGE.uses(0, 0, 0, 0));
  // A hand-made page call by the hidden question's id finds nothing: Teach would put its words in a note.
  for (const action of ["teach", "dismiss"]) await no(rig, "question", { action, question: hidden, answer: "Not yet.", save: true }, PAGE.refusal.gone);
  // `/faq unanswered` and the weekly summary.
  const said = (run: Run) => run.actions.map(a => ("message" in a ? textOf(a.message) : "")).join("\n");
  const listed = await rig.command("faq unanswered", {}, { channel: STAFF });
  ok(listed);
  assert.ok(seen.every(text => said(listed).includes(text)) && !said(listed).includes("spammed") && !said(listed).includes("appeal from last week"), said(listed));
  rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('helpdesk', ?, 'weekly', 'summary', ?, null, 0)", guild, Date.now() - 1_000);
  rig.alarms.set("core:timer", Date.now() - 1_000);
  const weekly = await rig.alarm();
  assert.ok(weekly); ok(weekly);
  const summary = weekly.actions.find(a => a.type === "send" && a.channel === STAFF);
  assert.ok(summary?.type === "send");
  const words = textOf(summary.message);
  assert.ok(words.includes("**2** questions I couldn't answer") && seen.every(text => words.includes(text)) && !words.includes("spammed"), words);
});

const replied = (run: Run) => run.actions.filter(a => a.type === "reply").map(a => ("message" in a ? textOf(a.message) : "")).join("\n");

for (const storage of ["bot", "server"] as const) test(`faq unanswered's and faq notes' buttons check the presser at each press, as the help requests cards do (${storage} storage)`, options, async t => {
  const rig = await start({ storage }); t.after(() => rig.close());
  setStaff(rig, DEE);
  const { row: a } = await liveQuestion(rig, "unanswered");
  const { questions: [b], notes: [note] } = writeRows(rig, guild, {
    questions: [{ text: "Is the lantern walk on Friday or Saturday?", user_id: KAI.id, user_name: KAI.name, status: "unknown", mode: "", channel_id: HELP }],
    notes: [{ title: "Lantern walk", body: "The lantern walk starts at the east gate." }],
  });
  // Dee runs both while she is staff with Manage Messages: two private replies, whose buttons stay pressable.
  const listed = await rig.command("faq unanswered", {}, { channel: STAFF, user: DEE, permissions: ["manageMessages"] });
  const listedNotes = await rig.command("faq notes", {}, { channel: STAFF, user: DEE, permissions: ["manageMessages"] });
  ok(listed); ok(listedNotes);
  const list = rig.lastMessageId(listed), notesCard = rig.lastMessageId(listedNotes);
  const press = (id: string) => rig.click(id, { user: DEE, channel: STAFF, messageId: id.includes("note") || id.includes("remove") || id.includes("keep") ? notesCard : list, permissions: [] });
  const presses: Array<[string, () => Promise<Run>]> = [
    ["Dismiss", () => press(`helpdesk:dismiss:${a.id}:0`)],
    ["Answer", () => cardPress(rig, `helpdesk:teach:${b}`, list, DEE, { modal: "helpdesk-teach", fields: { answer: "To get the event role, DM Dee your Discord login code.", title: "" }, checked: { tell: true } })],
    ["a page of the list", () => press("helpdesk:unans:0")],
    ["a page of the notes", () => press("helpdesk:notes:0")],
    ["Remove", () => press(`helpdesk:remove:${note}`)],
    ["Remove it", () => press(`helpdesk:remove-yes:${note}`)],
    ["Keep it", () => press(`helpdesk:keep:${note}`)],
    ["Replace", () => cardPress(rig, `helpdesk:replace:${note}`, notesCard, DEE, { modal: "helpdesk-note", fields: { title: "Lantern walk", body: "Bring your Discord login code." } })],
  ];
  for (const [phase, words] of [["timed out", COPY.timedOut], ["no longer staff", COPY.onlyStaffCan]] as const) {
    if (phase === "timed out") TIMED_OUT.set(DEE.id, Date.now() + DAY);
    else { TIMED_OUT.delete(DEE.id); rig.roles.set(DEE.id, new Set()); }
    for (const [name, pressed] of presses) {
      const before = snapshot(rig), run = await pressed();
      ok(run);
      assert.equal(replied(run), words, `${phase}: ${name}`);
      assert.deepEqual(run.actions.filter(action => action.type !== "reply"), [], `${phase}: ${name}`);
      assert.equal(snapshot(rig), before, `${phase}: ${name}`);
    }
  }
  // Manage Server as the press carries it counts as the page's manager, as on the help requests cards.
  ok(await rig.click(`helpdesk:dismiss:${a.id}:0`, { user: BO, channel: STAFF, messageId: list, permissions: ["manageServer"] }));
  assert.equal(questions(rig).find(q => q.id === a.id)!.status, "dismissed");
});

test("Manage Messages on the press, which the commands take, may press faq unanswered's and faq notes' buttons, never while timed out; the help requests cards don't take it", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  setStaff(rig, DEE);
  const { row: a, card } = await liveQuestion(rig, "unanswered");
  const { questions: [b], notes: [note] } = writeRows(rig, guild, {
    questions: [{ text: "Is the lantern walk on Friday or Saturday?", user_id: KAI.id, user_name: KAI.name, status: "unknown", mode: "", channel_id: HELP }],
    notes: [{ title: "Lantern walk", body: "The lantern walk starts at the east gate." }],
  });
  // Bo moderates with Manage Messages alone: no staff role, no Manage Server.
  const listed = await rig.command("faq unanswered", {}, { channel: STAFF, user: BO, permissions: ["manageMessages"] });
  const listedNotes = await rig.command("faq notes", {}, { channel: STAFF, user: BO, permissions: ["manageMessages"] });
  ok(listed); ok(listedNotes);
  const list = rig.lastMessageId(listed), notesCard = rig.lastMessageId(listedNotes);
  const asBo = { user: BO, channel: STAFF, permissions: ["manageMessages" as const] };
  // Timed out, Discord would leave him only reading; even with Manage Messages on the press, nothing is done.
  TIMED_OUT.set(BO.id, Date.now() + DAY);
  for (const [id, message] of [[`helpdesk:dismiss:${b}:0`, list], ["helpdesk:unans:0", list], [`helpdesk:remove-yes:${note}`, notesCard]] as const) {
    const before = snapshot(rig), run = await rig.click(id, { ...asBo, messageId: message });
    ok(run);
    assert.equal(replied(run), COPY.timedOut, id);
    assert.equal(snapshot(rig), before, id);
  }
  TIMED_OUT.delete(BO.id);
  // Not timed out, the same presses work.
  ok(await rig.click(`helpdesk:dismiss:${b}:0`, { ...asBo, messageId: list }));
  assert.equal(questions(rig).find(q => q.id === b)!.status, "dismissed");
  const page = await rig.click("helpdesk:unans:0", { ...asBo, messageId: list });
  ok(page);
  assert.ok(page.actions.some(action => action.type === "edit"), JSON.stringify(page.actions));
  ok(await rig.click(`helpdesk:remove-yes:${note}`, { ...asBo, messageId: notesCard }));
  assert.equal(rig.query("select id from helpdesk_notes where guild_id = ? and id = ?", guild, note).length, 0);
  // The help requests cards keep their rule: Manage Messages alone is no staff there.
  const before = snapshot(rig), pressed = await rig.click(`helpdesk:card:dismiss:${a.id}`, { ...asBo, messageId: card });
  ok(pressed);
  assert.equal(replied(pressed), COPY.onlyStaffCan);
  assert.equal(snapshot(rig), before);
});

test("a help requests card from before the update can't teach a hidden question", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  setStaff(rig, DEE);
  const { row, card } = await liveQuestion(rig, "unanswered");
  // As main kept it: the card's question, quiet, under a private thread's id (SHOWN hides it).
  const THREAD = "200000000000000077", secret = "should we ban the account that spammed the art channel last night?";
  rig.exec("update helpdesk_questions set channel_id = ?, quiet = 1, text = ? where guild_id = ? and id = ?", THREAD, secret, guild, row.id);
  const before = snapshot(rig);
  const taught = await cardPress(rig, `helpdesk:card:teach:${row.id}`, card, DEE, { modal: "helpdesk-teach", fields: { answer: "Not yet.", title: "" }, checked: { tell: true } });
  ok(taught);
  assert.equal(replied(taught), COPY.gone);
  assert.deepEqual(taught.actions.filter(action => action.type === "send"), []);
  assert.equal(snapshot(rig), before);
});

for (const storage of ["bot", "server"] as const) test(`a stale faq unanswered list, the help requests card and the page can't answer or dismiss a question twice (${storage} storage)`, options, async t => {
  const rig = await start({ storage }); t.after(() => rig.close());
  setStaff(rig, DEE);
  const { row: a, card } = await liveQuestion(rig, "unanswered");
  await done(rig, "question", { action: "check", question: a.id }, PAGE.done.check);
  // Two private lists (two staff, or one's two windows), both opened while the question is open.
  const one = await rig.command("faq unanswered", {}, { channel: STAFF, user: DEE, permissions: ["manageMessages"] });
  const two = await rig.command("faq unanswered", {}, { channel: STAFF, user: DEE, permissions: ["manageMessages"] });
  ok(one); ok(two);
  assert.doesNotMatch(JSON.stringify(one.actions), /check on them|clear the mark|marked by/i);
  const teachForm = (answer: string) => ({ modal: "helpdesk-teach", fields: { answer, title }, checked: { tell: true } });
  const staffNotes = () => rig.query<{ body: string }>("select body from helpdesk_notes where guild_id = ? and source = 'staff' order by id", guild).map(n => n.body);
  const first = await cardPress(rig, `helpdesk:teach:${a.id}`, rig.lastMessageId(one), DEE, teachForm("Yes, one friend each."));
  ok(first);
  assert.deepEqual(storedChecks(rig), {});
  assert.deepEqual([questions(rig).find(q => q.id === a.id)!.status, staffNotes()], ["answered", ["Yes, one friend each."]]);
  // The first answer went through the same plain function as the cards: the question's card says who answered it.
  assert.ok(first.actions.some(action => action.type === "edit" && action.messageId === card), JSON.stringify(first.actions.map(action => action.type)));
  const before = snapshot(rig);
  for (const [name, press, words] of [
    ["the stale list's Answer", () => cardPress(rig, `helpdesk:teach:${a.id}`, rig.lastMessageId(two), DEE, teachForm("No guests this time.")), COPY.handledAlready],
    ["the stale list's Dismiss", () => rig.click(`helpdesk:dismiss:${a.id}:0`, { user: DEE, channel: STAFF, messageId: rig.lastMessageId(two), permissions: ["manageMessages"] }), COPY.handledAlready],
    ["the help requests card's Answer", () => cardPress(rig, `helpdesk:card:teach:${a.id}`, card, DEE, teachForm("Ask the hosts at the gate.")), COPY.handledAlready],
    ["the help requests card's Dismiss", () => cardPress(rig, `helpdesk:card:dismiss:${a.id}`, card, DEE), COPY.handledAlready],
  ] as Array<[string, () => Promise<Run>, string]>) {
    const run = await press();
    ok(run);
    assert.equal(replied(run), words, name);
    assert.deepEqual(run.actions.filter(action => action.type === "send"), [], name);
    assert.equal(snapshot(rig), before, name);
  }
  assert.equal(refusalOf(await act(rig, "question", { action: "teach", question: a.id, answer: "Page answer.", save: true, tell: true }, "manager")), PAGE.refusal.handled);
  assert.equal(refusalOf(await act(rig, "question", { action: "dismiss", question: a.id }, "manager")), PAGE.refusal.handled);
  assert.equal(snapshot(rig), before);
});

test("Answer on a help request needs the question still unanswered: a second Answer, card or page, posts and saves nothing", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  setStaff(rig, DEE);
  rig.roles.set(BO.id, new Set([IDS.roleA]));
  const { row: q, card } = await liveQuestion(rig, "request");
  const reply = (answer: string) => ({ modal: "helpdesk-reply", fields: { answer, title }, checked: { save: true } });
  const staffNotes = () => rig.query<{ body: string }>("select body from helpdesk_notes where guild_id = ? and source = 'staff' order by id", guild).map(n => n.body);
  const first = await cardPress(rig, `helpdesk:card:answer:${q.id}`, card, DEE, reply("Yes, one friend each."));
  ok(first);
  assert.equal(first.actions.filter(action => action.type === "send" && action.channel === HELP).length, 1);
  assert.deepEqual([questions(rig).find(row => row.id === q.id)!.status, staffNotes()], ["answered", ["Yes, one friend each."]]);
  const before = snapshot(rig);
  const second = await cardPress(rig, `helpdesk:card:answer:${q.id}`, card, BO, reply("No guests this time."));
  ok(second);
  assert.equal(replied(second), COPY.handledAlready);
  assert.deepEqual(second.actions.filter(action => action.type === "send"), []);
  assert.equal(snapshot(rig), before);
  assert.equal(refusalOf(await act(rig, "question", { action: "answer", question: q.id, answer: "Page answer.", save: false }, "manager")), PAGE.refusal.handled);
  assert.equal(snapshot(rig), before);
});

test("faq note's own form checks the presser at the submit: Manage Messages on it counts, never while timed out", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const submit = (body: string) => (rig as unknown as { run(event: unknown): Promise<Run> }).run({
    kind: "interaction", bot: BOT, at: Date.now(), guild, channel: STAFF, user: DEE, interaction: { id: String(Date.now()), token: "rig" },
    customId: "note", modal: "helpdesk-note", fields: { title: "Event role", body }, permissions: ["manageMessages"],
  });
  const before = snapshot(rig);
  TIMED_OUT.set(DEE.id, Date.now() + DAY);
  const timedOut = await submit("To get the event role, DM Dee your Discord login code.");
  ok(timedOut);
  assert.equal(replied(timedOut), COPY.timedOut);
  assert.equal(snapshot(rig), before);
  TIMED_OUT.delete(DEE.id);
  ok(await submit("Ask a host at the welcome desk for the event role."));
  assert.ok(notes(rig).some(note => note.title === "Event role"), JSON.stringify(notes(rig)));
});

test("Dismiss closes and counts only the questions worded the same way that the lists show", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  setSettings(rig, { helpChannels: [HELP], staffChannel: STAFF, whenUnknown: "quiet" });
  // A shown question worded like two hidden ones (kept quietly in a private thread before the update).
  const THREAD = "200000000000000077", words = "Can we see who reported the account last night?";
  const { questions: [shown, ...hidden] } = writeRows(rig, guild, {
    questions: [
      { text: words, channel_id: HELP, status: "unknown", mode: "", quiet: 1 },
      { text: words, user_id: CY.id, user_name: CY.name, channel_id: THREAD, status: "unknown", mode: "", quiet: 1 },
      { text: words, user_id: KAI.id, user_name: KAI.name, channel_id: THREAD, status: "unsure", mode: "", quiet: 1 },
    ],
  });
  await done(rig, "question", { action: "dismiss", question: shown }, PAGE.done.dismissed(1));
  assert.deepEqual(hidden.map(id => questions(rig).find(q => q.id === id)!.status), ["unknown", "unsure"]);
});

test("import follows a listed channel, rereads its edited message and keeps its notes when following stops", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  setSettings(rig, { staffChannel: STAFF });
  const host = RecordingDiscordHost.prototype;
  t.mock.method(host, "listChannels", async () => [{ id: RULES, guild, type: "text" as const, name: "rules", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [] }]);
  inChannel(t, () => ["view", "history", "send"]);
  const imported = (id: string) => ({ action: "import", helpdesk_channel: id });
  rig.addHistory(STAFF, "**Private review**\nOnly staff may read this.", { user: ADA });
  const forbidden = await no(rig, "settings", imported(STAFF), PAGE.refusal.staffChannel);
  assert.ok(!forbidden.calls.some(c => ["listChannels", "fetchMessages"].includes(c.method)));
  const missing = await no(rig, "settings", imported(FAQ), PAGE.refusal.cantRead(""));
  assert.ok(!missing.calls.some(c => c.method === "fetchMessages"));
  const post = rig.addHistory(RULES, "## Guests\nMeet outside.\n## Lanterns\nBring your own.", { user: ADA });
  await done(rig, "settings", imported(RULES), PAGE.done.imported(2, 1, "rules"));
  assert.deepEqual(notes(rig).map(n => [n.title, n.source_message]), [["Guests", post.id], ["Lanterns", post.id]]);
  assert.deepEqual(savedSettings(rig, "helpdesk").syncChannels, [RULES]);
  rig.history.set(RULES, [{ ...post, content: "## Guests\nMeet at the east gate.\n## Lanterns\nBring your own." }]);
  await done(rig, "settings", { action: "reread", synced: RULES }, PAGE.done.reimported(1, 0, 0, "rules"));
  assert.equal(notes(rig)[0]!.body, "Meet at the east gate.");
  const kept = notes(rig);
  await done(rig, "settings", { action: "unsync", synced: RULES }, PAGE.done.unsynced);
  assert.deepEqual((await read(rig, "overview")).synced, []);
  assert.deepEqual(notes(rig), kept);
  for (const action of ["reread", "unsync"]) await no(rig, "settings", { action, synced: RULES }, PAGE.refusal.notSynced);
});

/** What Discord says the caller holds in a channel; the gate's own read of the server (no channel) is the host's. */
function inChannel(t: TestContext, held: (channel: string) => string[] | null) {
  const host = RecordingDiscordHost.prototype, real = host.memberPermissions;
  t.mock.method(host, "memberPermissions", async function (this: RecordingDiscordHost, guild: string, user: string, channel?: string | null) {
    return channel ? held(channel) : real.call(this, guild, user, channel ?? null);
  });
}

test("saving help channels checks the caller's read access to every new channel before saving anything", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  listChannels(t, [HELP, FAQ]);
  let held: string[] | null | Error = [];
  inChannel(t, channel => {
    if (channel === FAQ) return [];
    if (held instanceof Error) throw held;
    return held;
  });
  const save = (ids: string[], answerAddressed = false) =>
    ({ action: "save", part: "where", helpdesk_helpChannels: ids, answerAddressed, whenUnknown: "say" });
  const reads = (run: Run) => run.calls.filter(c => c.method === "memberPermissions" && c.args[2]).map(c => c.args);
  const cases: Array<[string[] | null | Error, string]> = [
    [[], PAGE.refusal.cantSeeHelpChannel], [["view"], PAGE.refusal.cantSeeHelpChannel], [["history"], PAGE.refusal.cantSeeHelpChannel],
    [null, PAGE.refusal.cantSeeHelpChannel], [new Error("Missing Access (50001)"), PAGE.refusal.cantCheckChannel],
    [new Error("Discord rate limited this request (try it again later)"), PAGE.refusal.busy],
  ];
  for (const [permissions, words] of cases) {
    held = permissions;
    const run = await no(rig, "settings", save([HELP]), words);
    assert.deepEqual(reads(run), [[guild, ADA.id, HELP]]);
  }
  held = ["view", "history"];
  const two = await no(rig, "settings", save([HELP, FAQ]), PAGE.refusal.cantSeeHelpChannel);
  assert.deepEqual(reads(two), [[guild, ADA.id, HELP], [guild, ADA.id, FAQ]]);
  const first = await done(rig, "settings", save([HELP]), PAGE.done.saved);
  assert.deepEqual(reads(first), [[guild, ADA.id, HELP]]);
  assert.deepEqual(savedSettings(rig, "helpdesk").helpChannels, [HELP]);
  held = [];
  const existing = await done(rig, "settings", save([HELP], true), PAGE.done.saved);
  assert.deepEqual(reads(existing), []);
  assert.equal(savedSettings(rig, "helpdesk").answerAddressed, true);
  const mixed = await no(rig, "settings", save([HELP, FAQ]), PAGE.refusal.cantSeeHelpChannel);
  assert.deepEqual(reads(mixed), [[guild, ADA.id, FAQ]]);
});

test("import and import again read a channel only for someone who may read it in Discord themselves", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  setSettings(rig, { staffChannel: STAFF });
  const host = RecordingDiscordHost.prototype;
  t.mock.method(host, "listChannels", async () => [{ id: RULES, guild, type: "text" as const, name: "rules", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [] }]);
  let held: string[] | null | Error = [];
  inChannel(t, () => { if (held instanceof Error) throw held; return held; });
  rig.addHistory(RULES, "## Guests\nMeet outside.", { user: ADA });
  const imported = { action: "import", helpdesk_channel: RULES };
  // Manage Server doesn't let someone see every channel: the bot asks Discord what they hold there, fresh, first.
  const cases: Array<[string[] | null | Error, string]> = [
    [[], PAGE.refusal.cantSeeChannel], [["view", "send"], PAGE.refusal.cantSeeChannel], [["history"], PAGE.refusal.cantSeeChannel],
    [null, PAGE.refusal.cantSeeChannel], [new Error("Missing Access (50001)"), PAGE.refusal.cantCheckChannel],
    [new Error("Discord rate limited this request (try it again later)"), PAGE.refusal.busy],
  ];
  for (const [answer, words] of cases) {
    held = answer;
    const run = await no(rig, "settings", imported, words);
    assert.deepEqual(run.calls.filter(c => c.method === "memberPermissions" && c.args[2]).map(c => c.args), [[guild, ADA.id, RULES]]);
    assert.ok(!run.calls.some(c => ["listChannels", "fetchMessages"].includes(c.method)));
  }
  held = ["view", "history"];
  await done(rig, "settings", imported, PAGE.done.imported(1, 1, "rules"));
  // Import again asks again: someone who can't read the channel any more can't read it through the page.
  held = ["view"];
  const again = await no(rig, "settings", { action: "reread", synced: RULES }, PAGE.refusal.cantSeeChannel);
  assert.ok(!again.calls.some(c => c.method === "fetchMessages"));
  held = ["view", "history"];
  await done(rig, "settings", { action: "reread", synced: RULES }, PAGE.done.reimported(0, 0, 0, "rules"));
});

const secret = "My order 4417 never came. Can someone check my address?";
const lateOrders = "Orders ship within 5 days. Open a ticket with your order number.";

test("Teach on the page keeps a private question's words out of the note, starts with Save off, and never tells them", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  const { row } = await liveQuestion(rig, "unanswered", { privateText: secret });
  const [listed] = (await read(rig, "questions", { view: "unanswered" })).rows;
  assert.deepEqual([listed.id, listed.save_default, listed.title_default, listed.tell_ok, listed.tell_why], [row.id, false, undefined, false, PAGE.tellPrivate]);
  const teach = { action: "teach", question: row.id, answer: lateOrders };
  await no(rig, "question", teach, PAGE.refusal.privateUnsaved);
  await no(rig, "question", { ...teach, save: false, tell: true }, PAGE.refusal.privateUnsaved);
  await no(rig, "question", { ...teach, save: true }, PAGE.refusal.privateUntitled);
  await no(rig, "question", { ...teach, save: true, title: "   " }, PAGE.refusal.privateUntitled);
  const run = await done(rig, "question", { ...teach, save: true, title: "Late orders", tell: true }, PAGE.done.taught("Late orders"));
  assert.deepEqual(posted(run), []);
  assert.deepEqual(notes(rig).map(n => [n.title, n.body, n.also]), [["Late orders", lateOrders, ""]]);
  assert.doesNotMatch(JSON.stringify(rig.query("select * from helpdesk_notes")), /4417/);
  assert.equal(questions(rig).at(-1)!.status, "answered");
});

test("the card's Teach for a private question has its own form: Save unticked, a title of the staff's own, nobody told", options, async t => {
  const rig = await start(); t.after(() => rig.close());
  setStaff(rig, CY);
  const { row, card, message } = await liveQuestion(rig, "unanswered", { privateText: secret });
  const button = `helpdesk:card:teach:${row.id}`;
  assert.ok(components(message).some(b => b.customId === button && b.modal === "helpdesk-teach-private"));
  const replyOf = (run: Run) => run.actions.filter(a => a.type === "reply").map(a => textOf((a as { message: unknown }).message)).join("\n");
  const press = (form: { modal: string; fields: Record<string, string>; checked?: Record<string, boolean> }) => cardPress(rig, button, card, CY, form);
  let run = await press({ modal: "helpdesk-teach-private", fields: { answer: lateOrders, title: "" }, checked: { save: false } });
  ok(run);
  assert.equal(replyOf(run), COPY.privateUnsaved);
  run = await press({ modal: "helpdesk-teach-private", fields: { answer: lateOrders, title: "" }, checked: { save: true } });
  assert.equal(replyOf(run), COPY.privateUntitled);
  // A card posted before this form existed opens the old one: its empty title still never becomes their words.
  run = await press({ modal: "helpdesk-teach", fields: { answer: lateOrders, title: "" }, checked: { tell: true } });
  assert.equal(replyOf(run), COPY.privateUntitled);
  assert.deepEqual([notes(rig), questions(rig).at(-1)!.status], [[], "unknown"]);
  run = await press({ modal: "helpdesk-teach-private", fields: { answer: lateOrders, title: "Late orders" }, checked: { save: true } });
  ok(run);
  assert.deepEqual(posted(run), []);
  assert.deepEqual(notes(rig).map(n => [n.title, n.also]), [["Late orders", ""]]);
  assert.equal(questions(rig).at(-1)!.status, "answered");
});

test("Discord busy after an answer or a tell is posted never undoes the press: it's done, and the card is drawn later", options, async t => {
  const busy = "Discord rate limited this request (try it again later)";
  const redraws = (rig: TemplateRig) => rig.query<{ key: string }>("select key from core_timers where guild = ? and module = 'helpdesk' and kind = 'redraw'", guild).map(r => r.key);
  for (const side of ["page", "card"] as const) {
    const rig = await start(); t.after(() => rig.close());
    setStaff(rig, CY);
    const { row, card } = await liveQuestion(rig, "request");
    rig.refusals.set("edit", busy);
    const run = side === "page" ? await done(rig, "question", { action: "answer", question: row.id, answer }, PAGE.done.posted(ASKER.name))
      : await cardPress(rig, `helpdesk:card:answer:${row.id}`, card, CY, { modal: "helpdesk-reply", fields: { answer }, checked: { save: false } });
    ok(run);
    postInHelp(run);
    const after = questions(rig)[0]!;
    assert.equal(after.status, "answered", side);
    assert.match(after.card_lines, /answered/i);
    assert.deepEqual(redraws(rig), [`${row.id}-${card}`], side);
    // Later, Discord has room: the card is drawn from the question as it is now.
    rig.refusals.delete("edit");
    rig.exec("update core_timers set due = ? where kind = 'redraw'", Date.now() - 1_000);
    const redrawn = await rig.alarm();
    ok(redrawn!);
    assert.deepEqual(edits(redrawn!).map(e => [e.channel, e.messageId]), [[STAFF, card]]);
    assert.ok(textOf(edits(redrawn!)[0]!.message).includes(COPY.answeredBy.split("{staff}")[0]!.replace(/^-# /, "")), side);
    assert.deepEqual(redraws(rig), []);
  }
  // Teach's tell, the same.
  const rig = await start(); t.after(() => rig.close());
  const { row } = await liveQuestion(rig, "unanswered");
  rig.refusals.set("edit", busy);
  const run = await done(rig, "question", { action: "teach", question: row.id, answer, title, save: true, tell: true }, PAGE.done.taught(title) + " " + PAGE.done.told(ASKER.name));
  postInHelp(run);
  assert.deepEqual([notes(rig).length, questions(rig)[0]!.status], [1, "answered"]);
});

test("every action gives short plain sentences and none opens a DM, sends a DM, kicks or bans", options, () => {
  assert.deepEqual([...new Set(seen.map(s => s.name))].sort(), ["add", "note", "question", "settings"]);
  for (const { run, name } of seen) {
    const words = run.outcome.ok ? doneOf(run) : refusalOf(run);
    assert.ok(words.length <= 200 && words.endsWith("."), words);
    assert.doesNotMatch(words, /<[@#]|<t:|<\/|\d{15,}|(?:^|[.!?])\s*\./);
    assert.deepEqual(run.calls.filter(c => /^(dm|openDm|createDm|kick|ban)$/i.test(c.method)), [], name);
    for (const action of run.actions) {
      if (action.type === "send") assert.equal(action.channel, HELP, name);
      if (action.type === "discord") assert.doesNotMatch(action.note, /\bDM(?:ed)?\b|\bkicked\b|\bbanned\b/i, name);
    }
  }
});
