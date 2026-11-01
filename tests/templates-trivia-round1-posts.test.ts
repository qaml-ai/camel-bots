// Trivia, round 1, busy posts: Discord saying "slow down" to a post or an edit must not lose a question, a reveal, an end
// card, the day's question or last week's results, and must not hand out half points for a hint nobody saw.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { IDS, TemplateRig, components, textOf, type Run } from "./template-harness.ts";
import { periodsAt } from "../templates/lib/trivia/store.ts";
import {
  BUDGET, SLOW, ada, bo, called, decideWith, dueNow, edits, fireUntil, ok, points, reveals, roundRow, sends, startRound, timers, typedRound,
} from "./templates-games-rig.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const GONE = "Unknown Message (10008)";
const dataOf = (rig: TemplateRig, kind: string) => JSON.parse(timers(rig, kind)[0]?.data ?? "{}") as Record<string, unknown>;

test("S3: a busy question post is tried again and the round isn't taken for stuck; after a while it ends as away, with its end card", { skip, timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    ok(await rig.command("trivia play", {}, { user: bo }));
    rig.exec("update trivia_rounds set due_at = ? where channel_id = ?", Date.now() - 30_000, IDS.general);
    rig.refusals.set("send", SLOW);
    ok(await rig.alarm());
    assert.equal(roundRow(rig)!.state, "lobby", "still waiting to ask");
    assert.ok(roundRow(rig)!.due_at > Date.now(), "its deadline moved on, so the sweep doesn't end it");
    assert.equal(dataOf(rig, "ask").again, 1);
    // Busy again and again: each try moves the deadline; the question comes once Discord lets it.
    for (let i = 0; i < 3; i++) ok(await rig.alarm());
    assert.equal(dataOf(rig, "ask").again, 4);
    rig.refusals.delete("send");
    const asked = await fireUntil(rig, run => sends(run).some(send => /Question 1 of/.test(textOf(send.message))));
    assert.equal(roundRow(rig)!.n, 1);
    assert.ok(asked);
    // Busy for good: the round ends as away after its tries, and the end card waits for Discord too.
    await rig.command("trivia stop", {}, { user: bo });
    ok(await rig.command("trivia play", {}, { user: bo }));
    rig.refusals.set("send", SLOW);
    for (let i = 0; i < 14; i++) ok(await rig.alarm());
    assert.equal(roundRow(rig)!.state, "done");
    assert.equal(dataOf(rig, "end").how, "away", "the end card is waiting to be posted");
    rig.refusals.delete("send");
    const card = await fireUntil(rig, run => sends(run).some(send => /Round stopped/.test(textOf(send.message))));
    assert.match(textOf(sends(card)[0]!.message), /This round stopped because I was away for a bit\./);
    assert.deepEqual(timers(rig, "end"), []);
  } finally { rig.close(); }
});

test("S3: a busy reveal edit lands later, on its own question's card", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    const { card, cardId } = await startRound(rig, { questions: 3 });
    const q1 = JSON.parse(rig.query<{ snap: string }>("select snap from trivia_round_questions where n = 1")[0]!.snap) as { right: number };
    await rig.click(String(components(sends(card)[0]!.message)[q1.right]!.customId), { messageId: cardId, user: ada });
    dueNow(rig, "close");
    rig.refusals.set("edit", SLOW);
    const missed = ok(await rig.alarm());
    assert.ok(missed.calls.some(call => call.method === "edit"), "the reveal was tried");
    assert.deepEqual(timers(rig, "show").map(timer => timer.key), [`${IDS.general}:1`]);
    rig.refusals.delete("edit");
    // Question 2 is asked first (5 s), then the reveal edit lands on question 1's card.
    const shown = await fireUntil(rig, run => edits(run).some(edit => edit.messageId === cardId && /The answer is \*\*/.test(textOf(edit.message))));
    assert.equal(roundRow(rig)!.n, 2, "the round went on while the edit waited");
    assert.notEqual(roundRow(rig)!.message_id, cardId);
    assert.match(textOf(edits(shown)[0]!.message), /1 of 1 got it\./);
    assert.deepEqual(timers(rig, "show"), []);
  } finally { rig.close(); }
});

test("S2: half points need a hint that showed; a busy hint is tried again, a hint that can't be shown never starts them", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    await typedRound(rig, "Which US city is nicknamed the Big Apple?", "New York City");
    dueNow(rig, "hint");
    rig.refusals.set("edit", SLOW);
    ok(await rig.alarm());
    assert.equal(roundRow(rig)!.hinted_at, 0, "no hint on the card, no half points");
    const [again] = timers(rig, "hint");
    assert.ok(again && again.due - Date.now() <= 3_100, "tried again in a few seconds");
    rig.refusals.delete("edit");
    const shown = ok(await rig.alarm());
    assert.match(textOf(edits(shown)[0]!.message), /Hint\. It looks like `N__ Y___ C___`/);
    assert.ok(roundRow(rig)!.hinted_at > 0);
    // The card is gone (not busy): the hint never shows, so the winner still gets full points.
    await rig.command("trivia stop", {}, { user: bo });
    await typedRound(rig, "Which US city is nicknamed the Big Apple?", "New York City");
    dueNow(rig, "hint");
    rig.refusals.set("edit", GONE);
    ok(await rig.alarm());
    assert.equal(roundRow(rig)!.hinted_at, 0);
    assert.deepEqual(timers(rig, "hint"), [], "not busy: no second try");
    rig.refusals.delete("edit");
    await rig.message("New York City", { user: bo });
    assert.match(textOf(edits(await fireUntil(rig, reveals))[0]!.message), /✅ \*\*Bo\*\* got it/);
    assert.equal(points(rig, IDS.bo), 150, "a medium question is 150, not half");
  } finally { rig.close(); }
});

test("S3: a busy daily post is posted again; the day's row isn't left without its card", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    const panel = rig.lastMessageId(await rig.command("settings"));
    ok(await rig.click("core:s:set:trivia:dailyChannel", { messageId: panel, values: [IDS.levels] }));
    rig.refusals.set("send", SLOW);
    // Monday's results come a minute before that day's question, so at some hours the test runs they're the first alarm.
    await fireUntil(rig, run => run.calls.some(call => call.method === "send"));
    assert.deepEqual(rig.query("select day, message_id from trivia_daily"), [{ day: 1, message_id: "" }]);
    assert.equal(dataOf(rig, "dpost").day, 1);
    rig.refusals.delete("send");
    const card = ok(await rig.alarm());
    assert.match(textOf(sends(card).find(send => send.channel === IDS.levels)!.message), /## Question of the day\n-# Day 1 ·/);
    assert.equal(rig.query<{ message_id: string }>("select message_id from trivia_daily")[0]!.message_id.length > 0, true);
    assert.deepEqual(timers(rig, "dpost"), []);
    // And answering the card works as before.
    const day = JSON.parse(rig.query<{ snap: string }>("select snap from trivia_daily")[0]!.snap) as { right: number };
    const [answer] = (await rig.click(`trivia:d:1:${day.right}`, { user: ada })).actions;
    assert.ok(answer && "message" in answer, "no message was answered");
    assert.match(textOf(answer.message), /^Right!/);
  } finally { rig.close(); }
});

test("round 2 S3: yesterday's card is closed later when its edit was busy", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    const panel = rig.lastMessageId(await rig.command("settings"));
    ok(await rig.click("core:s:set:trivia:dailyChannel", { messageId: panel, values: [IDS.levels] }));
    // Monday's results come a minute before that day's question, between two days' at some hours the test runs.
    const dayCard = (run: Run) => sends(run).some(send => send.channel === IDS.levels && /Question of the day/.test(textOf(send.message)));
    const day1 = sends(await fireUntil(rig, dayCard)).find(send => send.channel === IDS.levels)!;
    assert.match(textOf(day1.message), /Day 1 ·/);
    // Day 2 posts, but closing day 1's card is told to slow down.
    rig.refusals.set("edit", SLOW);
    const day2 = await fireUntil(rig, dayCard);
    assert.match(textOf(sends(day2).find(send => send.channel === IDS.levels)!.message), /Day 2 ·/);
    assert.deepEqual(timers(rig, "dclose").map(timer => timer.key), ["1"]);
    rig.refusals.delete("edit");
    const closed = ok(await rig.alarm());
    const edit = edits(closed).find(found => found.messageId === day1.id)!;
    assert.match(textOf(edit.message), /## Yesterday's question\n-# Day 1 ·[\s\S]*The answer was \*\*.+\*\*\. 0 of 0 got it right\./);
    assert.deepEqual(components(edit.message), []);
    assert.deepEqual(timers(rig, "dclose"), []);
  } finally { rig.close(); }
});

test("round 2: the lobby edit that says the AI couldn't write is tried again when it was busy", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  rig.ai = async () => { throw new Error(BUDGET); };
  rig.decide = decideWith(0.97);
  try {
    await rig.command("trivia play", { topic: "volcanoes", questions: 3 }, { user: bo });
    rig.refusals.set("edit", SLOW);
    const fell = ok(await rig.alarm());
    assert.ok(called(fell, "edit").length > 0 && !edits(fell).length, "the lobby edit was tried and told to wait");
    assert.deepEqual(timers(rig, "lobby").map(timer => timer.key), [IDS.general]);
    rig.refusals.delete("edit");
    const shown = await fireUntil(rig, run => edits(run).some(edit => /couldn.t write/.test(textOf(edit.message))), 4);
    assert.equal(edits(shown)[0]!.messageId, roundRow(rig)!.lobby_id);
    assert.deepEqual(timers(rig, "lobby"), []);
  } finally { rig.close(); }
});

test("round 2: a weekly post told to wait is posted again without moving the champion role again", { skip, timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["trivia"]);
  const rig = await TemplateRig.start({ ...files, "lib/trivia/config.ts": files["lib/trivia/config.ts"]!.replace("export const TRIVIA_CHAMPION = false;", "export const TRIVIA_CHAMPION = true;") }, pool);
  try {
    await rig.command("help");
    const panel = rig.lastMessageId(await rig.command("settings"));
    ok(await rig.click("core:s:set:trivia:championRole", { messageId: panel, values: [IDS.roleA] }));
    ok(await rig.click("core:s:set:trivia:dailyChannel", { messageId: panel, values: [IDS.levels] }));
    const reported = periodsAt(Date.now() - 86_400_000, "UTC").week;
    rig.exec("insert into trivia_periods (guild_id, period, user_id, points) values (?, ?, ?, 500), (?, ?, ?, 300)", IDS.guildA, reported, IDS.bo, IDS.guildA, reported, IDS.ada);
    rig.exec("delete from core_timers where module = 'trivia' and kind = 'daily'");
    dueNow(rig, "week");
    rig.refusals.set("send", SLOW);
    const first = ok(await rig.alarm());
    assert.equal(called(first, "addRole").length, 1, "the champion got the role");
    rig.refusals.delete("send");
    const again = ok(await rig.alarm());
    assert.equal(called(again, "addRole").length + called(again, "removeRole").length, 0, "and is not given it again");
    assert.match(textOf(sends(again)[0]!.message), new RegExp(`<@${IDS.bo}> has the .+ role this week\\.`));
  } finally { rig.close(); }
});

test("S3: a busy weekly post is posted again and the week is marked posted only once it is", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    const panel = rig.lastMessageId(await rig.command("settings"));
    ok(await rig.click("core:s:set:trivia:dailyChannel", { messageId: panel, values: [IDS.levels] }));
    dueNow(rig, "week");
    const reported = periodsAt(Date.now() - 86_400_000, "UTC").week;
    rig.exec("insert into trivia_periods (guild_id, period, user_id, points) values (?, ?, ?, 500), (?, ?, ?, 300)", IDS.guildA, reported, IDS.bo, IDS.guildA, reported, IDS.ada);
    rig.exec("delete from core_timers where module = 'trivia' and kind = 'daily'");
    rig.refusals.set("send", SLOW);
    ok(await rig.alarm());
    assert.deepEqual(rig.query("select posted from trivia_weeks where period = ?", reported), [], "not marked posted: nothing was");
    assert.equal(dataOf(rig, "wpost").week, reported);
    rig.refusals.delete("send");
    const results = ok(await rig.alarm());
    assert.match(textOf(sends(results)[0]!.message), /## Last week's trivia champions\n🥇 <@\d+> · 500 points/);
    assert.deepEqual(rig.query("select posted from trivia_weeks where period = ?", reported), [{ posted: 1 }]);
    assert.deepEqual(timers(rig, "wpost"), []);
  } finally { rig.close(); }
});
