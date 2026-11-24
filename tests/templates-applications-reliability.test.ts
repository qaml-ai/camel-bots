// Exercise the applicant's buttons, the settings panel and the actual timer and queue handlers in both stores.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { COPY, PAGE } from "../templates/lib/applications/copy.ts";
import { PRESETS, contentOf } from "../templates/lib/applications/positions.ts";
import { IDS, components, textOf, type Run, type TemplateRig } from "./template-harness.ts";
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

const posts = (run: Run, channel: string) => run.actions.filter(a => a.type === "send").filter(a => a.channel === channel);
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

async function drain(rig: TemplateRig, only?: string) {
  // Advance only the queue's clocks. Drafts, reminders and unrelated timers keep their deadlines.
  rig.exec("update core_queue set not_before = case when ? is null or kind = ? then 0 else ? end where module = 'applications' and guild = ?",
    only ?? null, only ?? null, Date.now() + DAY, G);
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
  const first = posts(await fire(rig, "step"), thread);
  assert.equal(first.length, 2);
  assert.match(textOf(first[0]!.message), /Staff application/);
  assert.ok(textOf(first[0]!.message).includes(COPY.introAi));
  assert.deepEqual(components(first[0]!.message).map(c => [c.label, c.customId]), [[COPY.cancelApplication, "applications:cancel:1"]]);
  assert.match(textOf(first[1]!.message), /Question 1 of 2/);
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
  const messages = JSON.parse(appRow(rig).question_messages) as Record<string, number | string>;
  const id = Object.keys(messages).find(id => messages[id] === 1);
  assert.ok(id);
  assert.match(said(await answer(rig, thread, "My second answer.", bo, id)), /Check your answers/);
  assert.equal(appRow(rig).step, 2);
});

both("A1. A busy replacement keeps the old check card until the new one is posted", async s => {
  const { rig } = s, thread = await checked(s);
  const before = appRow(rig), old = before.check_message_id;
  const question = Object.entries(JSON.parse(before.question_messages)).find(([, index]) => index === 0)![0];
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
    const first = Object.entries(JSON.parse(appRow(s.rig, n).question_messages)).find(([, index]) => index === 0)![0];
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
  await drain(s.rig, "card");
  assert.deepEqual(jobs(s.rig, "drop-card").map(j => j.lane), ["delete"]);
  const run = await drain(s.rig);
  assert.ok(run.actions.some(a => a.type === "delete" && a.messageId === card));
  assert.equal(appRow(s.rig).review_message_id, "");
  assert.deepEqual(left(s.rig), []);
});

both("A3. Three refusals keep the card on both problem lines until Recheck deletes it", async s => {
  const { rig } = s, { card } = await retained(s);
  rig.refusals.set(`edit:${card}`, REFUSED);
  rig.refusals.set(`delete:${card}`, REFUSED);
  await drain(rig, "card");
  for (const tries of [1, 2]) {
    await drain(rig);
    assert.deepEqual(jobs(rig, "drop-card").map(j => j.tries), [tries]);
    assert.deepEqual(left(rig), []);
  }
  await drain(rig);
  assert.deepEqual(jobs(rig, "drop-card"), []);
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
  await drain(rig, "card"); // the refused edit queues the delete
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
  const legacy = [{ thread: thread(1) }, { channel: s.review, message: thread(2) }];
  const existing = [...legacy, ...Array.from({ length: 198 }, (_, i) => ({ number: i + 3, thread: thread(i + 3) }))];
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
  const parked = rig.query<{ value: string }>("select value from kv where key glob ?", `applications:cleanup-wait:${G}:*`).map(r => JSON.parse(r.value));
  assert.equal(parked.length, 2);
  for (const item of legacy) assert.ok(parked.some(row => row.thread === item.thread && row.message === item.message));
  assert.match((await leftLine(rig))!, /199 old applications \(#3, #4, #5 and 196 more\) and some older ones/);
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
  rig.refuse.set(review, "Discord POST /channels/123/messages is rate limited for 2000 ms: not waited for, as the bot's other events are waiting their turn (try it again later)");
  const retryAt = Date.now();
  await fire(rig, "post-card");
  armed(rig, "post-card", retryAt);
  rig.refuse.set(review, "the Discord request queue is full (200)");
  const queueFullAt = Date.now();
  await fire(rig, "post-card");
  armed(rig, "post-card", queueFullAt);
  assert.deepEqual(rig.query("select purpose from core_problems where guild = ? and module = 'applications' and purpose = 'review'", G), []);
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

both("G1. The intro comes once when only the first question was busy", async ({ rig, panel }) => {
  const original = rig.refusals.get.bind(rig.refusals);
  let sends = 0;
  rig.refusals.get = key => key === "send" && ++sends === 2 ? BUSY : original(key);
  const { run, thread } = await apply(rig, panel);
  rig.refusals.get = original;
  const intro = posts(run, thread);
  assert.equal(intro.length, 1);
  assert.equal(JSON.parse(appRow(rig).question_messages).intro, intro[0]!.id);
  assert.ok(textOf(intro[0]!.message).includes(COPY.introAi));
  const retry = posts(await fire(rig, "step"), thread);
  assert.equal(retry.length, 1);
  assert.match(textOf(retry[0]!.message), /Question 1 of 2/);
  // A reply to the intro answers the current question.
  assert.match(said(await answer(rig, thread, "I help members.", bo, intro[0]!.id)), /Question 2 of 2/);
});

both("G2. Sent retries with Withdraw only while the application waits and the message is missing", async s => {
  const { rig } = s, thread = await checked(s);
  rig.refuse.set(thread, "Discord request timed out");
  const since = Date.now();
  await sendIt(rig, thread);
  armed(rig, "sent", since);
  assert.equal(appRow(rig).sent_message_id, "");
  assert.ok(appRow(rig).review_message_id);
  const later = Date.now();
  assert.equal(posts(await fire(rig, "sent"), thread).length, 0);
  armed(rig, "sent", later);
  rig.refuse.clear();
  const sent = posts(await fire(rig, "sent"), thread);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.id, appRow(rig).sent_message_id);
  assert.ok(textOf(sent[0]!.message).includes(COPY.sent));
  assert.deepEqual(components(sent[0]!.message).map(c => [c.label, c.customId]), [[COPY.withdraw, "applications:withdraw:1"]]);
  rig.exec("insert into core_timers (module,guild,kind,key,due) values ('applications',?,'sent','1',0)", G);
  assert.equal(posts(await fire(rig, "sent"), thread).length, 0);

  const other = await checked(s, dee, 2);
  rig.refuse.set(other, BUSY);
  await sendIt(rig, other, dee, 2);
  assert.equal(timers(rig, "sent").length, 1);
  rig.refuse.clear();
  ok(await onCard(rig, s.review, appRow(rig, 2).review_message_id, "applications:accept:2", ada));
  assert.equal(appRow(rig, 2).status, "accepted");
  assert.equal(posts(await fire(rig, "sent"), other).length, 0);
  assert.equal(appRow(rig, 2).sent_message_id, "");
});

both("G3. The upgrade queues old cards and ended threads once before their records age out", async s => {
  const { rig, review } = s, { thread, card } = await sent(s);
  const now = Date.now();
  rig.exec("update applications_apps set status = 'accepted', answers_deleted_at = ?, decided_at = ? where guild_id = ? and number = 1", now - DAY, now - 91 * DAY, G);
  const id = (n: number) => String(650000000000000000n + BigInt(n));
  for (const [i, status] of ["withdrawn", "cancelled", "expired", "denied", "drafting", "waiting", "interview"].entries()) {
    rig.exec(`insert into applications_apps (guild_id, number, position_id, position_name, user_id, status, questions,
      thread_id, review_channel, review_message_id, started_at, last_at, decided_at) values (?, ?, 'staff', 'Staff', ?, ?, '[]', ?, ?, ?, ?, ?, ?)`,
      G, i + 2, bo.id, status, id(i), review, status === "withdrawn" ? id(20) : "", now, now, status === "cancelled" ? now - 31 * DAY : now);
  }
  const sweep = () => rig.schedule(rig.version.manifest.storage === "server" ? "core:server-sweep" : "core:sweep");
  const queued = () => rig.query<{ n: number; lane: string; kind: string }>(
    "select json_extract(data, '$.number') as n, lane, kind from core_queue where guild = ? and module = 'applications' order by n,kind", G)
    .map(j => [j.n, j.lane, j.kind]);
  const expected = [[1, "send", "card"], [1, "delete", "drop-thread"], [2, "send", "card"], [2, "delete", "drop-thread"],
    [3, "delete", "drop-thread"], [4, "delete", "drop-thread"]];
  ok(await sweep());
  assert.deepEqual(queued(), expected);
  assert.equal(appRow(rig, 3), undefined);
  ok(await sweep());
  assert.deepEqual(queued(), expected);

  rig.refusals.set(`edit:${id(20)}`, "Unknown Message (10008)");
  rig.refusals.set("deleteChannel", "Unknown Channel (10003)");
  rig.refusals.set(`deleteChannel:${thread}`, REFUSED);
  const first = await drain(rig);
  assert.ok(first.actions.some(a => a.type === "edit" && a.messageId === card && textOf(a.message).includes("Answers deleted")));
  assert.equal(appRow(rig, 2).review_message_id, "");
  for (let i = 0; i < 2; i++) await drain(rig);
  assert.deepEqual(left(rig), [{ number: 1, thread }]);
  assert.equal(await leftLine(rig), PAGE.problem.answersLeft([1], false));
  ok(await sweep());
  assert.deepEqual(queued(), []); // the retained row still points at the cut-down card and refused thread
});

both("G4. Five Rechecks queue each listed copy once, including a newly listed item", async s => {
  const { rig } = s, { thread, card } = await retained(s);
  rig.refusals.set(`edit:${card}`, REFUSED);
  rig.refusals.set(`delete:${card}`, REFUSED);
  rig.refusals.set("deleteChannel", REFUSED);
  await drain(rig, "card"); // the refused edit queues the delete
  for (let i = 0; i < 3; i++) await drain(rig);
  assert.equal(left(rig).length, 2);
  for (let i = 0; i < 5; i++) ok(await recheck(s));
  assert.deepEqual([jobs(rig, "drop-thread").length, jobs(rig, "drop-card").length], [1, 1]);
  const extra = { number: 2, thread: "650000000000000022" };
  rig.exec("update kv set value = ? where key = ?", JSON.stringify([...left(rig), extra]), `applications:left:${G}`);
  ok(await recheck(s));
  assert.deepEqual([jobs(rig, "drop-thread").length, jobs(rig, "drop-card").length], [2, 1]);
  for (let i = 0; i < 3; i++) await drain(rig);
  assert.deepEqual([jobs(rig, "drop-thread"), jobs(rig, "drop-card")], [[], []]);
  rig.refusals.clear();
  rig.refusals.set("deleteChannel", "Unknown Channel");
  ok(await recheck(s));
  const done = await drain(rig);
  assert.ok(done.calls.some(c => c.method === "deleteChannel" && c.args.includes(thread)));
  assert.deepEqual([left(rig), await leftLine(rig)], [[], undefined]);
});

both("G5. A timeout or 5xx leaves the review card for staff even with an older retry pending", async s => {
  const { rig, review } = s;
  for (const [i, user] of [bo, dee].entries()) {
    const number = i + 1, thread = await checked(s, user, number);
    const error = i === 0 ? "Discord POST /channels/123/messages timed out" : "Discord POST /channels/123/messages failed: 503";
    rig.refuse.set(review, error);
    await sendIt(rig, thread, user, number);
    assert.deepEqual(timers(rig, "post-card"), []);
    rig.refuse.clear();
    for (const key of [String(number), `from-${number}`]) {
      rig.exec("insert into core_timers (module,guild,kind,key,due) values ('applications',?,'post-card',?,0)", G, key);
    }
    assert.equal(posts(await fire(rig, "post-card"), review).length, 0);
    assert.equal(appRow(rig, number).review_message_id, "");
    const repost = await rig.click("applications:repost", { user: ada, messageId: s.panel });
    ok(repost);
    assert.equal(posts(repost, review).length, 1);
    assert.ok(appRow(rig, number).review_message_id);
  }
});

both("G7. Change an answer retries the selected question once and returns to the check card", async s => {
  const { rig } = s, thread = await checked(s), check = appRow(rig).check_message_id;
  rig.refuse.set(thread, BUSY);
  ok(await rig.click("applications:change:1", { messageId: check, values: ["1"], channel: thread, user: bo }));
  const [retry] = timers(rig, "step");
  assert.ok(retry);
  rig.refuse.clear();
  const changed = posts(await fire(rig, "step"), thread);
  assert.equal(changed.length, 1);
  assert.match(textOf(changed[0]!.message), /Question 2 of 2/);
  assert.ok(textOf(changed[0]!.message).includes(COPY.changingAnswer));
  rig.exec("insert into core_timers (module,guild,kind,key,due,data) values ('applications',?,'step',?,0,?)", G, retry.key, retry.data);
  assert.equal(posts(await fire(rig, "step"), thread).length, 0);
  assert.match(said(await answer(rig, thread, "I host puzzle nights every Friday.")), /Check your answers[\s\S]*every Friday/);
  assert.equal(appRow(rig).changing, -1);
});

both("G7. A position with no questions retries the intro and goes straight to Send", async s => {
  const { rig, panel } = s;
  rig.exec("update applications_positions set custom = json_set(custom, '$.questions', json('[]')) where guild_id = ? and id = 'staff'", G);
  rig.refusals.set("send", BUSY);
  const { thread } = await apply(rig, panel);
  rig.refusals.clear();
  const messages = posts(await fire(rig, "step"), thread);
  assert.equal(messages.length, 2);
  assert.ok(textOf(messages[0]!.message).includes(COPY.introAi));
  assert.equal(messages[1]!.id, appRow(rig).check_message_id);
  assert.deepEqual(components(messages[1]!.message).map(c => c.customId), ["applications:send:1", "applications:cancel:1"]);
  await sendIt(rig, thread);
  assert.ok(appRow(rig).review_message_id);
});

both("G7. A refused cut-down of a withdrawn card queues its deletion", async s => {
  const { rig } = s, { thread, card } = await sent(s);
  rig.refusals.set(`edit:${card}`, REFUSED);
  ok(await rig.click("applications:withdraw-yes:1", { user: bo, channel: thread }));
  assert.equal(appRow(rig).status, "withdrawn");
  assert.deepEqual(jobs(rig, "drop-card").map(j => j.lane), ["delete"]);
  assert.ok((await drain(rig)).actions.some(a => a.type === "delete" && a.messageId === card));
  assert.equal(appRow(rig).review_message_id, "");
});

both("G7. Pre-v32 delete jobs without a number can be rechecked after the last refusal", async s => {
  const { rig, review } = s, { thread } = await apply(rig, s.panel);
  rig.exec("update applications_apps set status = 'cancelled' where guild_id = ? and number = 1", G);
  const card = { channel: review, message: "650000000000000090" };
  for (const [kind, item] of [["drop-thread", { thread }], ["drop-card", card]] as const) {
    rig.exec("insert into core_queue (module,guild,kind,lane,data,tries,not_before) values ('applications',?,?,'delete',?,2,0)", G, kind, JSON.stringify(item));
  }
  rig.exec("insert into core_timers (module,guild,kind,key,due) values ('core','','queue','drain',0)");
  rig.refusals.set("deleteChannel", REFUSED);
  rig.refusals.set("delete", REFUSED);
  await drain(rig);
  assert.deepEqual(left(rig), [{ number: 1, thread }, card]);
  assert.equal(await leftLine(rig), PAGE.problem.answersLeft([1], true));
  ok(await recheck(s));
  rig.refusals.set("deleteChannel", "Unknown Channel (10003)");
  rig.refusals.set("delete", "Unknown Message (10008)");
  await drain(rig);
  assert.deepEqual([left(rig), await leftLine(rig), appRow(rig).thread_id], [[], undefined, ""]);
});

const sweep = (rig: TemplateRig, guild: string = G) =>
  rig.schedule(rig.version.manifest.storage === "server" ? "core:server-sweep" : "core:sweep", guild);
const cursor = (rig: TemplateRig, guild = G) => JSON.parse(rig.queryIn<{ value: string }>(guild,
  "select value from kv where key = ?", `applications:cleanup-v32:${guild}`)[0]?.value ?? "null");
const seedOld = (rig: TemplateRig, guild: string, count: number, decided: number | null = null) => rig.execIn(guild,
  `with recursive apps(n) as (select 1 union all select n + 1 from apps where n < ?)
   insert into applications_apps (guild_id, number, position_id, position_name, user_id, status, questions,
     started_at, last_at, answers_deleted_at, decided_at, thread_id, review_channel, review_message_id)
   select ?, n, 'staff', 'Staff', ?, 'accepted', '[]', 1, 1, 2, ?, cast(650000000000000000 + n as text), ?,
     cast(660000000000000000 + n as text) from apps`, count, guild, bo.id, decided, IDS.general);

both("Q1. An hourly catch-up shares its 200 applications across the servers in that sweep", async ({ rig }) => {
  const counts = (guild: string) => rig.queryIn<{ kind: string; n: number }>(guild,
    "select kind, count(*) as n from core_queue where module = 'applications' and guild = ? group by kind order by kind", guild).map(j => [j.kind, j.n]);
  ok(await rig.message("hello", { guild: IDS.guildB, channel: IDS.otherGeneral }));
  seedOld(rig, G, 225, Date.now() - 366 * DAY);
  seedOld(rig, IDS.guildB, 190);
  ok(await sweep(rig));
  assert.deepEqual(counts(G), [["card", 200], ["drop-thread", 200]]);
  assert.equal(cursor(rig), 200);
  assert.deepEqual(timers(rig, "catch-up"), []);
  assert.equal(appRow(rig, 225), undefined, "the record expires on time");
  assert.deepEqual(counts(IDS.guildB), []);
  const separate = rig.version.manifest.storage === "server";
  if (separate) ok(await sweep(rig, IDS.guildB));
  ok(await sweep(rig));
  assert.deepEqual(counts(G), [["card", 225], ["drop-thread", 225]]);
  assert.deepEqual(counts(IDS.guildB), [["card", separate ? 190 : 175], ["drop-thread", separate ? 190 : 175]]);
  assert.equal(cursor(rig), true);
  ok(await sweep(rig));
  assert.deepEqual(counts(G), [["card", 225], ["drop-thread", 225]]);
  assert.deepEqual(counts(IDS.guildB), [["card", 190], ["drop-thread", 190]]);
});

both("Q1. A catch-up timer uses only the unused part of its sweep", async ({ rig }) => {
  seedOld(rig, G, 5);
  rig.exec("insert into core_timers (module,guild,kind,key,due,data) values ('applications',?,'catch-up','v32',0,'2')", G);
  ok(await fire(rig, "catch-up"));
  assert.equal(cursor(rig), 2);
  assert.equal(jobs(rig, "card").length, 2);
  assert.deepEqual(timers(rig, "catch-up"), []);
  ok(await sweep(rig));
  assert.equal(cursor(rig), true);
  assert.equal(jobs(rig, "card").length, 5);
});

both("J1. A full leftovers list pauses catch-up and preserves every refused copy", async s => {
  const { rig } = s;
  const key = `applications:left:${G}`;
  const existing = Array.from({ length: 200 }, (_, i) => ({ number: 10 + i, thread: String(670000000000000000n + BigInt(i)) }));
  const setLeft = (items: typeof existing) => rig.exec("insert or replace into kv (key,value) values (?,?)", key, JSON.stringify(items));
  setLeft(existing);
  seedOld(rig, G, 1);
  ok(await sweep(rig));
  assert.deepEqual([jobs(rig, "card"), jobs(rig, "drop-thread")], [[], []]);
  assert.notEqual(cursor(rig), true);
  assert.deepEqual(left(rig), existing);

  setLeft(existing.slice(2));
  ok(await sweep(rig));
  assert.equal(jobs(rig, "card").length, 1);
  assert.equal(jobs(rig, "drop-thread").length, 1);
  // Other cleanup can fill the list between the sweep and the jobs' final refusals.
  setLeft(existing);
  rig.refusals.set("edit", REFUSED);
  rig.refusals.set("delete", REFUSED);
  rig.refusals.set("deleteChannel", REFUSED);
  await drain(rig, "card");
  for (let i = 0; i < 3; i++) await drain(rig);
  assert.deepEqual(left(rig), existing);
  ok(await sweep(rig));
  assert.deepEqual([jobs(rig, "drop-card"), jobs(rig, "drop-thread")], [[], []]);

  setLeft(existing.slice(2));
  ok(await sweep(rig));
  for (let i = 0; i < 4; i++) await drain(rig);
  assert.deepEqual(left(rig).slice(0, 198), existing.slice(2));
  assert.deepEqual(left(rig).slice(198).map((item: { thread?: string; message?: string }) => item.thread ?? item.message).sort(),
    ["650000000000000001", "660000000000000001"]);
  assert.equal(cursor(rig), true);
});

both("Q2. A refusal displaces the oldest catch-up copy to waiting until Recheck makes room", async s => {
  const { rig } = s;
  const thread = (n: number) => String(650000000000000000n + BigInt(n));
  const existing = Array.from({ length: 200 }, (_, i) => ({ number: i + 1, thread: thread(i + 1) }));
  // The catch-up finished and all 200 threads reached their last refusal.
  seedOld(rig, G, 200);
  rig.exec("update applications_apps set review_message_id = '', review_channel = '' where guild_id = ?", G);
  rig.exec("insert or replace into kv (key, value) values (?, 'true'), (?, ?)",
    `applications:cleanup-v32:${G}`, `applications:left:${G}`, JSON.stringify(existing));
  const ordinary = { number: 900, thread: thread(900) };
  rig.exec("insert into core_queue (module,guild,kind,lane,data,tries,not_before) values ('applications',?,'drop-thread','delete',?,2,0)",
    G, JSON.stringify(ordinary));
  rig.exec("insert or replace into core_timers (module,guild,kind,key,due) values ('core','','queue','drain',0)");
  rig.refusals.set("deleteChannel", REFUSED);
  await drain(rig);
  const waiting = () => rig.query<{ value: string }>("select value from kv where key glob ?", `applications:cleanup-wait:${G}:*`).map(r => JSON.parse(r.value));
  assert.deepEqual(left(rig), [...existing.slice(1), ordinary]);
  assert.deepEqual(waiting(), [{ guild: G, ...existing[0] }]);
  assert.equal(await leftLine(rig), PAGE.problem.answersLeft([...existing.map(r => r.number), 900], false));
  ok(await sweep(rig));
  assert.deepEqual(jobs(rig, "drop-thread"), []);

  rig.refusals.clear();
  ok(await recheck(s));
  while (jobs(rig, "drop-thread").length) {
    const before = jobs(rig, "drop-thread").length;
    rig.exec("delete from core_lanes");
    await drain(rig);
    assert.ok(jobs(rig, "drop-thread").length < before);
  }
  assert.equal(await leftLine(rig), PAGE.problem.answersLeft([1], false));
  ok(await sweep(rig));
  assert.deepEqual(waiting(), []);
  assert.deepEqual(left(rig), [existing[0]]);
  assert.equal(jobs(rig, "drop-thread").length, 1);
  rig.exec("delete from core_lanes");
  await drain(rig);
  assert.equal(appRow(rig, 1).thread_id, "");
  assert.deepEqual([left(rig), await leftLine(rig)], [[], undefined]);
});

both("Q3. Two consecutive uncertain review posts leave the remaining cards for staff", async s => {
  const { rig, review } = s;
  rig.exec(`insert into applications_apps (guild_id, number, position_id, position_name, user_id, status, questions, started_at, last_at, sent_at)
    select ?, value, 'staff', 'Staff', ?, 'waiting', '[]', 1, 2, 2 from json_each('[1,2,3,4,5]')`, G, bo.id);
  rig.refuse.set(review, "Discord POST /channels/123/messages timed out");
  ok(await rig.click("applications:repost", { user: ada, messageId: s.panel }));
  assert.deepEqual(timers(rig, "post-card").map(t => t.key), ["from-2"]);
  // #2 posts, then #3 times out. The confirmed card broke the streak.
  const get = rig.refuse.get.bind(rig.refuse);
  let attempted = 0;
  rig.refuse.get = channel => channel === review && ++attempted === 1 ? undefined : get(channel);
  const resumed = await fire(rig, "post-card");
  ok(resumed);
  assert.equal(posts(resumed, review).length, 1);
  assert.equal(appRow(rig, 2).review_message_id, posts(resumed, review)[0]!.id);
  assert.deepEqual(timers(rig, "post-card").map(t => t.key), ["from-4"]);
  rig.refuse.get = get;
  rig.refuse.set(review, "Discord POST /channels/123/messages failed: 503");
  ok(await fire(rig, "post-card"));
  assert.deepEqual(timers(rig, "post-card"), []);
  for (const n of [1, 3, 4]) assert.deepEqual([appRow(rig, n).review_channel, appRow(rig, n).review_message_id], [review, ""]);
  assert.deepEqual([appRow(rig, 5).review_channel, appRow(rig, 5).review_message_id], ["", ""]);
  rig.refuse.clear();
  const done = await rig.click("applications:repost", { user: ada, messageId: s.panel });
  ok(done);
  assert.equal(posts(done, review).length, 4);
  assert.equal(appRow(rig, 5).review_message_id, posts(done, review)[3]!.id);
});

both("J3. A refused intro stays out of later question retries", async ({ rig, panel }) => {
  rig.refusals.set("send", BUSY);
  const { thread } = await apply(rig, panel);
  // The retry's intro is refused, then the question meets a busy Discord.
  const get = rig.refusals.get.bind(rig.refusals);
  let sends = 0;
  rig.refusals.get = key => key === "send" && ++sends === 1 ? REFUSED : get(key);
  const refused = await fire(rig, "step");
  ok(refused);
  assert.ok(refused.logs.some(line => line.includes(REFUSED)));
  rig.refusals.get = get;
  rig.refusals.clear();
  const later = posts(await fire(rig, "step"), thread);
  assert.equal(later.length, 1);
  assert.match(textOf(later[0]!.message), /Question 1 of 2/);
  assert.equal(JSON.parse(appRow(rig).question_messages).intro, undefined);
});

both("J4. A full host queue preserves another review channel's problem", async s => {
  const { rig, review } = s;
  rig.refuse.set(review, REFUSED);
  await sendIt(rig, await checked(s));
  const problem = () => rig.query("select channel_id, kind, failures, detail, at from core_problems where guild = ? and module = 'applications' and purpose = 'review'", G);
  const before = problem();
  assert.equal(before[0]?.channel_id, review);
  rig.exec("update applications_positions set review_channel = ? where guild_id = ? and id = 'staff'", IDS.general, G);
  rig.refuse.set(IDS.general, "the Discord request queue is full (200)");
  await sendIt(rig, await checked(s, dee, 2), dee, 2);
  assert.deepEqual(timers(rig, "post-card").map(t => t.key), ["2"]);
  assert.deepEqual(problem(), before);
});
