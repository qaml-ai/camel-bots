// Exercise the applicant's buttons, the settings panel and the actual timer and queue handlers in both stores.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { COPY, PAGE } from "../templates/lib/applications/copy.ts";
import { PRESETS, contentOf } from "../templates/lib/applications/positions.ts";
import type { Run, TemplateRig } from "./template-harness.ts";
import { DAY, G, ada, appRow, apply, bo, dee, fire, ok, onCard, read, said, sendIt, server, skip } from "./templates-applications-rig.ts";

const BUSY = "slow down: a bot can make 200 Discord actions per 10 s";
const REFUSED = "Missing Permissions";
type Server = Awaited<ReturnType<typeof server>>;

function both(name: string, check: (s: Server) => Promise<void>) {
  for (const storage of ["server", "bot"] as const) test(`${name} (${storage})`, { skip, timeout: 120_000 }, async () => {
    const { files, modules } = await assembleTemplate(["applications"]);
    files["bot.ts"] = botTs(modules, true, storage);
    const s = await server({ files });
    try {
      const staff = contentOf(PRESETS.staff!);
      s.rig.exec("update applications_positions set custom = ? where guild_id = ? and id = 'staff'", JSON.stringify({ ...staff, questions: staff.questions.slice(0, 2) }), G);
      await check(s);
    } finally { s.rig.close(); }
  });
}

const posts = (run: Run, channel: string) => run.actions.filter(a => a.type === "send" && a.channel === channel);
const jobs = (rig: TemplateRig, kind: string) => rig.query<{ tries: number; lane: string; not_before: number }>(
  "select tries,lane,not_before from core_queue where guild = ? and module = 'applications' and kind = ? order by id", G, kind);
const timers = (rig: TemplateRig, kind: string) => rig.query<{ key: string; due: number; data: string | null }>(
  "select key,due,data from core_timers where guild = ? and module = 'applications' and kind = ?", G, kind);
function armed(rig: TemplateRig, kind: string, since: number) {
  const scheduled = timers(rig, kind);
  assert.equal(scheduled.length, 1, kind);
  assert.ok(scheduled[0]!.due >= since + 30_000 && scheduled[0]!.due <= Date.now() + 30_000, `${kind} due in 30 seconds`);
  return scheduled[0]!;
}

async function drain(rig: TemplateRig) {
  // Advance only the queue's clocks. Drafts, reminders and unrelated timers keep their deadlines.
  rig.exec("update core_queue set not_before = 0 where module = 'applications' and guild = ?", G);
  rig.exec("update core_timers set due = 0 where module = 'core' and guild = '' and kind = 'queue'");
  const run = await rig.schedule("core:timer");
  ok(run);
  return run;
}

const answer = (rig: TemplateRig, thread: string, text: string, user = bo, replyTo?: string) =>
  rig.message(text, { channel: thread, user, replyTo });
async function checked(s: Server, user = bo, n = 1) {
  const { thread } = await apply(s.rig, s.panel, user);
  ok(await answer(s.rig, thread, "I help at game nights.", user));
  ok(await answer(s.rig, thread, "I have hosted a puzzle night.", user));
  assert.ok(appRow(s.rig, n).check_message_id);
  return thread;
}
async function sent(s: Server) {
  const thread = await checked(s);
  await sendIt(s.rig, thread);
  const card = appRow(s.rig).review_message_id as string;
  assert.ok(card);
  return { thread, card };
}
const accept = (s: Server, card: string) => onCard(s.rig, s.review, card, "applications:accept:1", ada);
async function retained(s: Server) {
  const ids = await sent(s);
  ok(await accept(s, ids.card));
  s.rig.exec("update applications_apps set decided_at = ? where guild_id = ? and number = 1", Date.now() - 91 * DAY, G);
  ok(await s.rig.schedule(s.rig.version.manifest.storage === "server" ? "core:server-sweep" : "core:sweep"));
  assert.ok(appRow(s.rig).answers_deleted_at);
  assert.equal(jobs(s.rig, "card").length, 1);
  return ids;
}
const left = (rig: TemplateRig) => JSON.parse(rig.query<{ value: string }>("select value from kv where key = ?", `applications:left:${G}`)[0]?.value ?? "[]");
const leftLine = async (rig: TemplateRig) => ((await read(rig, "overview")).problems as { id: string; text: string }[]).find(p => p.id === "answers-left")?.text;
const recheck = (s: Server) => s.rig.click("core:s:recheck:applications:answers-left", { messageId: s.panel, user: ada, permissions: ["manageServer"] });

both("A1. A busy first or next question is retried and can be answered", async ({ rig, panel }) => {
  rig.refusals.set("send", BUSY);
  const since = Date.now();
  const { thread } = await apply(rig, panel);
  armed(rig, "step", since);
  rig.refusals.clear();
  assert.match(said(await fire(rig, "step")), /Question 1 of 2/);
  rig.refuse.set(thread, BUSY);
  const answeredAt = Date.now();
  ok(await answer(rig, thread, "My first answer."));
  assert.equal(appRow(rig).step, 1);
  armed(rig, "step", answeredAt);
  const retryAt = Date.now();
  assert.equal(posts(await fire(rig, "step"), thread).length, 0);
  armed(rig, "step", retryAt);
  rig.refuse.clear();
  const second = await fire(rig, "step");
  assert.equal(posts(second, thread).length, 1);
  assert.match(said(second), /Question 2 of 2/);
  const messages = JSON.parse(appRow(rig).question_messages) as Record<string, number>;
  const id = Object.keys(messages).find(id => messages[id] === 1);
  assert.ok(id);
  assert.match(said(await answer(rig, thread, "My second answer.", bo, id)), /Check your answers/);
  assert.equal(appRow(rig).step, 2);
});

both("A1. A busy replacement keeps the old check card until the new one is posted", async s => {
  const { rig } = s, thread = await checked(s);
  const before = appRow(rig), old = before.check_message_id;
  const question = Object.keys(JSON.parse(before.question_messages))[0]!;
  rig.refuse.set(thread, BUSY);
  const busy = await answer(rig, thread, "My corrected answer.", bo, question);
  ok(busy);
  assert.equal(busy.calls.some(c => c.method === "delete" && c.args.includes(old)), false);
  assert.equal(appRow(rig).check_message_id, old);
  const retry = timers(rig, "step")[0]!;
  rig.refuse.clear();
  const run = await fire(rig, "step");
  const replacement = appRow(rig).check_message_id;
  assert.ok(replacement && replacement !== old);
  assert.match(said(run), /My corrected answer/);
  assert.deepEqual(run.actions.filter(a => a.type === "send" || a.type === "delete").map(a => a.type === "send" ? a.id : a.messageId), [replacement, old]);
  // Even replaying that same timer only replaces the old card it was set for.
  rig.exec("insert into core_timers (module,guild,kind,key,due,data) values ('applications',?,'step',?,0,?)", G, retry.key, retry.data);
  assert.equal(posts(await fire(rig, "step"), thread).length, 0);
});

both("A1. A draft retry posts nothing after Send or Cancel", async s => {
  for (const [i, user] of [bo, dee].entries()) {
    const n = i + 1, thread = await checked(s, user, n);
    const first = Object.keys(JSON.parse(appRow(s.rig, n).question_messages))[0]!;
    s.rig.refuse.set(thread, BUSY);
    ok(await answer(s.rig, thread, "An updated answer.", user, first));
    assert.equal(timers(s.rig, "step").length, 1);
    s.rig.refuse.clear();
    if (i === 0) await sendIt(s.rig, thread, user, n);
    else ok(await s.rig.click(`applications:cancel-yes:${n}`, { channel: thread, user }));
    assert.equal(posts(await fire(s.rig, "step"), thread).length, 0);
    assert.equal(timers(s.rig, "step").length, 0);
  }
});

both("A2. Busy edits share one job and the drained card shows Accepted", async s => {
  const { rig, review } = s, { card } = await sent(s);
  rig.refusals.set(`edit:${card}`, BUSY);
  ok(await onCard(rig, review, card, "applications:vote:1:up"));
  ok(await accept(s, card));
  assert.equal(appRow(rig).status, "accepted");
  assert.deepEqual(jobs(rig, "card").map(j => j.lane), ["send"]);
  await drain(rig);
  const [waiting] = jobs(rig, "card");
  assert.ok(waiting && waiting.tries === 0 && waiting.not_before > Date.now());
  rig.refusals.clear();
  const done = await drain(rig);
  assert.ok(done.actions.some(a => a.type === "edit" && a.messageId === card));
  assert.match(said(done), /Accepted/);
  assert.equal(jobs(rig, "card").length, 0);
});

both("A2. A gone review card finishes its queued edit", async s => {
  const { card } = await sent(s);
  s.rig.refusals.set(`edit:${card}`, BUSY);
  ok(await accept(s, card));
  assert.equal(jobs(s.rig, "card").length, 1);
  s.rig.refusals.set(`edit:${card}`, "Unknown Message (10008)");
  const run = await drain(s.rig);
  assert.ok(run.calls.some(c => c.method === "edit" && c.args.includes(card)));
  assert.equal(jobs(s.rig, "card").length, 0);
  assert.deepEqual(left(s.rig), []);
});

both("A3. A refused cut-down deletes the review card instead", async s => {
  const { card } = await retained(s);
  s.rig.refusals.set(`edit:${card}`, REFUSED);
  const run = await drain(s.rig);
  assert.ok(run.actions.some(a => a.type === "delete" && a.messageId === card));
  assert.equal(appRow(s.rig).review_message_id, "");
  assert.deepEqual(left(s.rig), []);
});

both("A3. Three refusals keep the card on both problem lines until Recheck deletes it", async s => {
  const { rig } = s, { card } = await retained(s);
  rig.refusals.set(`edit:${card}`, REFUSED);
  rig.refusals.set(`delete:${card}`, REFUSED);
  for (const tries of [1, 2]) {
    await drain(rig);
    assert.deepEqual(jobs(rig, "card").map(j => j.tries), [tries]);
    assert.deepEqual(left(rig), []);
  }
  await drain(rig);
  assert.deepEqual(jobs(rig, "card"), []);
  assert.deepEqual(left(rig), [{ number: 1, channel: s.review, message: card }]);
  const settings = await rig.click("core:s:go:applications", { messageId: s.panel, user: ada, permissions: ["manageServer"] });
  ok(settings);
  assert.ok(said(settings).includes(COPY.answersLeft([1], false)), said(settings));
  assert.equal(await leftLine(rig), PAGE.problem.answersLeft([1], false));
  ok(await recheck(s));
  assert.equal(await leftLine(rig), PAGE.problem.answersLeft([1], false));
  rig.refusals.delete(`delete:${card}`);
  assert.ok((await drain(rig)).actions.some(a => a.type === "delete" && a.messageId === card));
  assert.deepEqual([left(rig), await leftLine(rig)], [[], undefined]);
  assert.deepEqual(rig.query("select purpose from core_problems where guild = ? and module = 'applications' and purpose = 'answers-left'", G), []);
});

both("A3. Recheck keeps the outcome when the card can be cut down again", async s => {
  const { rig } = s, { card } = await retained(s);
  rig.refusals.set(`edit:${card}`, REFUSED);
  rig.refusals.set(`delete:${card}`, REFUSED);
  for (let i = 0; i < 3; i++) await drain(rig);
  assert.equal(left(rig).length, 1);
  ok(await recheck(s));
  rig.refusals.delete(`edit:${card}`);
  const run = await drain(rig);
  assert.match(said(run), /Answers deleted/);
  assert.match(said(run), /Accepted/);
  assert.equal(run.calls.some(call => call.method === "delete"), false);
  assert.deepEqual([left(rig), await leftLine(rig)], [[], undefined]);
});

both("A3. A busy cut-down waits without spending a try and removes the answers", async s => {
  const { card } = await retained(s);
  s.rig.refusals.set(`edit:${card}`, "a handler can make at most 200 Discord actions per event");
  const busy = await drain(s.rig);
  assert.equal(busy.calls.some(c => c.method === "delete" && c.args.includes(card)), false);
  assert.deepEqual(jobs(s.rig, "card").map(j => j.tries), [0]);
  s.rig.refusals.clear();
  const done = await drain(s.rig);
  assert.match(said(done), /Answers deleted/);
  assert.doesNotMatch(said(done), /I help at game nights/);
  assert.deepEqual([jobs(s.rig, "card"), left(s.rig)], [[], []]);
});

both("A3. Delete their records keeps a refused thread and Recheck accepts a gone thread", async s => {
  const { rig } = s, { thread, card } = await sent(s);
  ok(await rig.click(`applications:rec-del-yes:${bo.id}`, { user: ada, messageId: s.panel }));
  assert.equal(appRow(rig), undefined);
  rig.refusals.set("deleteChannel", "this bot isn't added to channel " + thread);
  rig.refusals.set(`delete:${card}`, "Unknown Message (10008)");
  for (let i = 0; i < 3; i++) await drain(rig);
  assert.deepEqual(left(rig), [{ number: 1, thread }]);
  assert.equal(await leftLine(rig), PAGE.problem.answersLeft([1], false));
  ok(await recheck(s));
  rig.refusals.set("deleteChannel", "Unknown Channel (10003)");
  await drain(rig);
  assert.deepEqual([left(rig), await leftLine(rig), jobs(rig, "drop-thread")], [[], undefined, []]);
});

both("A3. The list keeps the newest 200 copies and counts each application once", async s => {
  const { rig } = s, key = `applications:left:${G}`;
  const thread = (n: number) => String(640000000000000000n + BigInt(n));
  const existing = Array.from({ length: 200 }, (_, i) => ({ number: i + 1, thread: thread(i + 1) }));
  rig.exec("insert or replace into kv (key,value) values (?,?)", key, JSON.stringify(existing));
  const card = { number: 201, channel: s.review, message: thread(202) };
  const lastThread = { number: 201, thread: thread(201) };
  for (const [kind, item] of [["drop-card", card], ["drop-thread", lastThread]] as const) {
    rig.exec("insert into core_queue (module,guild,kind,lane,data,tries,not_before) values ('applications',?,?,'delete',?,2,0)", G, kind, JSON.stringify(item));
  }
  rig.exec("insert or replace into core_timers (module,guild,kind,key,due) values ('core','','queue','drain',0)");
  rig.refusals.set("deleteChannel", REFUSED);
  rig.refusals.set("delete", REFUSED);
  await drain(rig);
  assert.deepEqual(left(rig), [...existing.slice(2), card, lastThread]);
  assert.match((await leftLine(rig))!, /199 old applications \(#3, #4, #5 and 196 more\)/);
  ok(await recheck(s));
  assert.deepEqual([jobs(rig, "drop-thread").length, jobs(rig, "drop-card").length], [199, 1]);
});

both("A4. A busy Send retries until it posts exactly one review card", async s => {
  const { rig, review } = s, thread = await checked(s);
  rig.refuse.set(review, BUSY);
  const since = Date.now();
  await sendIt(rig, thread);
  assert.equal(appRow(rig).review_message_id, "");
  armed(rig, "post-card", since);
  const retryAt = Date.now();
  await fire(rig, "post-card");
  armed(rig, "post-card", retryAt);
  rig.refuse.clear();
  const run = await fire(rig, "post-card");
  assert.equal(posts(run, review).length, 1);
  const id = appRow(rig).review_message_id;
  assert.ok(id);
  rig.exec("insert into core_timers (module,guild,kind,key,due) values ('applications',?,'post-card','1',0)", G);
  assert.equal(posts(await fire(rig, "post-card"), review).length, 0);
  assert.equal(appRow(rig).review_message_id, id);
});

both("A4. A review post retry skips decided and withdrawn applications", async s => {
  const { rig, review } = s;
  for (const [i, user] of [bo, dee].entries()) {
    const n = i + 1, thread = await checked(s, user, n);
    rig.refuse.set(review, BUSY);
    await sendIt(rig, thread, user, n);
    assert.equal(timers(rig, "post-card").length, 1);
    rig.refuse.clear();
    if (i === 0) ok(await rig.pageAs("owner", "method", "applications_decide", { app: n, action: "accept" }));
    else ok(await rig.click(`applications:withdraw-yes:${n}`, { channel: thread, user }));
    assert.equal(appRow(rig, n).status, i === 0 ? "accepted" : "withdrawn");
    assert.equal(posts(await fire(rig, "post-card"), review).length, 0);
    assert.equal(appRow(rig, n).review_message_id, "");
  }
});

both("A4. Post them again resumes all remaining cards after a busy post", async s => {
  const { rig, review } = s;
  rig.refuse.set(review, REFUSED);
  for (const [i, user] of [bo, dee].entries()) await sendIt(rig, await checked(s, user, i + 1), user, i + 1);
  assert.deepEqual(timers(rig, "post-card"), []);
  rig.refuse.set(review, BUSY);
  ok(await rig.click("applications:repost", { user: ada, messageId: s.panel }));
  assert.equal(timers(rig, "post-card").length, 1);
  rig.refuse.clear();
  const run = await fire(rig, "post-card");
  assert.equal(posts(run, review).length, 2);
  const ids = [appRow(rig).review_message_id, appRow(rig, 2).review_message_id];
  assert.ok(ids.every(Boolean) && ids[0] !== ids[1]);
  assert.deepEqual(timers(rig, "post-card"), []);
});
