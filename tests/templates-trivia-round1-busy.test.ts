// Trivia, round 1, the busy AI (B2): a busy or briefly-out ctx.decide is never a verdict. A typed guess waits and is
// asked again; at the close it is asked once more and then code decides with a plain line; only the budget turns AI
// judging off. The daily answer records nothing when the AI is busy. The busy posts are in the -posts file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import {
  bo, cy, BUDGET, BUSY, SLOW, decideFailing, decideWith, dueNow, fireUntil, guesses, messageWith, ok, ownQuestion, points, replies, revealText, reveals, roundRow, startRound, timers, typedRound,
} from "./templates-games-rig.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const later = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
const BIG_APPLE = "Which US city is nicknamed the Big Apple?";
const asksSecond = (run: Run) => run.actions.some(action => action.type === "send" && textOf(action.message).includes("Question 2 of"));

test("B2: a busy AI check keeps the guess pending, asks again in 3 seconds, and judges it right once the AI is back", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    const ai = decideFailing(BUSY, 2);
    rig.decide = ai.decide;
    await typedRound(rig, BIG_APPLE, "New York City");
    await rig.message("the big apple", { user: cy });
    const first = await rig.alarm();
    assert.ok(first?.outcome.ok);
    assert.deepEqual(guesses(rig), [{ user_id: IDS.cy, state: "pending" }], "a busy blip is no verdict");
    assert.equal(roundRow(rig)!.ai_note, 0, "AI judging stays on");
    assert.ok(!reveals(first), "the question stays open");
    const [again] = timers(rig, "settle");
    assert.ok(again && again.due - Date.now() > 1_500 && again.due - Date.now() <= 3_100, `settle again in ${again && again.due - Date.now()} ms`);
    const revealed = await fireUntil(rig, reveals);
    assert.equal(ai.calls(), 3, "busy, busy, then answered");
    assert.match(revealText(revealed), /✅ \*\*Cy\*\* got it with “the big apple”\. The answer is \*\*New York City\*\*\./);
    assert.doesNotMatch(revealText(revealed), /looser answers/);
    assert.ok(points(rig, IDS.cy) > 0);
  } finally { rig.close(); }
});

test("B2: still busy when the question closes: asked once more, then code decides, the line says so, and the next question still uses the AI", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    const ai = decideFailing(BUSY);
    rig.decide = ai.decide;
    rig.exec("delete from trivia_questions where guild_id = ? and source = 'own'", IDS.guildA);
    ownQuestion(rig, 1, BIG_APPLE, "New York City");
    ownQuestion(rig, 2, "Which city has the Eiffel Tower?", "Paris");
    await startRound(rig, { category: "own", mode: "typed", questions: 3 });
    const order = rig.query<{ snap: string }>("select snap from trivia_round_questions order by n").map(row => (JSON.parse(row.snap) as { a: string }).a);
    await rig.message(order[0] === "Paris" ? "the eiffel city" : "the big apple", { user: cy });
    ok(await rig.alarm());
    dueNow(rig, "close");
    const revealed = await fireUntil(rig, reveals, 6);
    assert.match(revealText(revealed), /Nobody got this one\./);
    assert.match(revealText(revealed), /I couldn't check looser answers on this question just now, so only close matches counted\./);
    assert.doesNotMatch(revealText(revealed), /until tomorrow/);
    assert.equal(roundRow(rig)!.ai_note, 0, "busy is not the budget: AI judging is not off for the round");
    assert.ok(ai.calls() >= 3, `asked ${ai.calls()} times`);
    assert.equal(points(rig, IDS.cy), 0);
    // The AI is back: the second question judges a loose answer.
    rig.decide = decideWith(0.95);
    await fireUntil(rig, asksSecond);
    await rig.message(order[1] === "Paris" ? "the eiffel city" : "the big apple", { user: cy });
    assert.match(revealText(await fireUntil(rig, reveals)), /✅ \*\*Cy\*\* got it with “/);
  } finally { rig.close(); }
});

test("B2: a winner stands over later waiting guesses, but the reveal waits for an earlier one", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    rig.decide = decideFailing(BUSY).decide;
    // Bo's exact answer came first: Cy's loose one, after it, can't change the winner, so the reveal need not wait.
    await typedRound(rig, BIG_APPLE, "New York City");
    await rig.message("New York City", { user: bo });
    await later();
    await rig.message("the big apple", { user: cy });
    assert.match(revealText(await fireUntil(rig, reveals)), /✅ \*\*Bo\*\* got it in/);
    // Cy's loose answer came first: the reveal waits for the AI, and then Cy wins.
    await typedRound(rig, BIG_APPLE, "New York City");
    await rig.message("the big apple", { user: cy });
    await later();
    await rig.message("New York City", { user: bo });
    const waiting = ok(await rig.alarm());
    assert.ok(!reveals(waiting), "Cy's guess is earlier and unchecked: no reveal yet");
    rig.decide = decideWith(0.95);
    assert.match(revealText(await fireUntil(rig, reveals)), /✅ \*\*Cy\*\* got it with “the big apple”/);
  } finally { rig.close(); }
});

test("round 2: the same text as a pending guess gets its verdict, so the earlier Discord time wins and one check serves both", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  const asked: number[] = [];
  rig.decide = (async (request: { items?: unknown[] }) => { asked.push(request.items?.length ?? 1); return decideWith(0.95)(request as never, undefined as never); }) as never;
  try {
    await rig.command("help");
    await typedRound(rig, BIG_APPLE, "New York City");
    const t = Date.now();
    // Bo's guess is handled first; Cy said the same thing half a second earlier (a reply to the card overtook it).
    await messageWith(rig, "the big apple", {}, bo, IDS.general, t);
    await messageWith(rig, "the big apple", {}, cy, IDS.general, t - 500);
    assert.deepEqual(guesses(rig).map(guess => guess.state), ["pending", "pending"]);
    assert.match(revealText(await fireUntil(rig, reveals)), /✅ \*\*Cy\*\* got it with “the big apple”/);
    assert.deepEqual(asked, [1], "one check for the one text");
    // The AI says no: both are wrong, and nobody is asked twice.
    rig.decide = decideWith(0.1);
    await typedRound(rig, BIG_APPLE, "New York City");
    await rig.message("Boston", { user: bo });
    await rig.message("Boston", { user: cy });
    assert.deepEqual(guesses(rig).map(guess => guess.state), ["pending", "pending"]);
    ok(await rig.alarm());
    assert.deepEqual(guesses(rig).map(guess => guess.state), ["wrong", "wrong"]);
  } finally { rig.close(); }
});

const DOWN = "ctx.decide is not available right now: try again later, or fall back to ctx.ai";
const REFUSED = "ctx.decide's request was refused: state too large";

test("round 2: decisions that are down, or a request camel refused, aren't the budget and aren't retried: the close judges by code and says so", { skip, timeout: 120_000 }, async () => {
  for (const trouble of [DOWN, REFUSED]) {
    const rig = await TemplateRig.start(["trivia"], pool);
    try {
      await rig.command("help");
      const ai = decideFailing(trouble);
      rig.decide = ai.decide;
      await typedRound(rig, BIG_APPLE, "New York City");
      await rig.message("the big apple", { user: cy });
      ok(await rig.alarm());
      assert.equal(ai.calls(), 1);
      assert.deepEqual(timers(rig, "settle"), [], `${trouble}: no retry for what will not come back`);
      assert.equal(roundRow(rig)!.ai_note, 0, "not the budget");
      dueNow(rig, "close");
      const revealed = revealText(await fireUntil(rig, reveals));
      assert.match(revealed, /Nobody got this one\./);
      assert.match(revealed, /I couldn't check looser answers on this question just now, so only close matches counted\./);
      assert.doesNotMatch(revealed, /until tomorrow/);
      assert.equal(ai.calls(), 2, "asked once more at the close, not four times");
    } finally { rig.close(); }
  }
});

test("round 2: decisions down: a topic can't be checked, and a daily typed answer says so without using the try", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    rig.decide = decideFailing(DOWN).decide;
    assert.equal(replies(await rig.command("trivia play", { topic: "volcanoes" }, { user: bo }))[0], "I can't check topics right now. Pick a category instead, or try again later.");
    const snap = { key: "q:1", q: BIG_APPLE, a: "New York City", also: [], wrong: [], kind: "typed", cat: "Our questions", d: "m", why: "", options: [], right: -1, typed: true };
    rig.exec("insert into trivia_daily (guild_id, day, date, qkey, snap, channel_id, message_id, posted_at, closes_at) values (?, 5, '2026-10-29', 'q:1', ?, ?, '900000000000000555', 0, ?)",
      IDS.guildA, JSON.stringify(snap), IDS.general, Date.now() + 86_400_000);
    for (const trouble of [DOWN, REFUSED]) {
      rig.decide = decideFailing(trouble).decide;
      const answered = await rig.click("trivia:dt:5", { modal: "trivia-daily", fields: { answer: "the big apple" }, user: cy });
      assert.deepEqual(replies(answered), ["I can't check answers like that right now, so only close matches count. Try again later."], trouble);
    }
    assert.equal(rig.query("select 1 from trivia_daily_answers").length, 0);
    // An answer code can match still counts without the AI.
    const close = await rig.click("trivia:dt:5", { modal: "trivia-daily", fields: { answer: "NEW YORK CITY" }, user: cy });
    assert.match(replies(close)[0]!, /^Right!/);
  } finally { rig.close(); }
});

test("B2: only the budget turns AI judging off for the round, and says so", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    rig.decide = decideFailing(BUDGET).decide;
    await typedRound(rig, BIG_APPLE, "New York City");
    await rig.message("the big apple", { user: cy });
    ok(await rig.alarm());
    assert.deepEqual(guesses(rig), [{ user_id: IDS.cy, state: "wrong" }]);
    assert.equal(roundRow(rig)!.ai_note, 1);
    assert.match(revealText(await fireUntil(rig, reveals)), /I can't check looser answers until tomorrow\./);
  } finally { rig.close(); }
});

test("B2, the daily: a busy AI check records nothing, so the try and the streak are still theirs", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    const snap = { key: "q:1", q: BIG_APPLE, a: "New York City", also: [], wrong: [], kind: "typed", cat: "Our questions", d: "m", why: "", options: [], right: -1, typed: true };
    rig.exec("insert into trivia_daily (guild_id, day, date, qkey, snap, channel_id, message_id, posted_at, closes_at) values (?, 5, '2026-10-29', 'q:1', ?, ?, '900000000000000555', 0, ?)",
      IDS.guildA, JSON.stringify(snap), IDS.general, Date.now() + 86_400_000);
    rig.exec("insert into trivia_scores (guild_id, user_id, name, daily_streak, daily_best, daily_last) values (?, ?, 'Cy', 4, 4, 4)", IDS.guildA, IDS.cy);
    for (const trouble of [BUSY, "The decision failed; try again", SLOW]) {
      rig.decide = decideFailing(trouble).decide;
      const answered = await rig.click("trivia:dt:5", { modal: "trivia-daily", fields: { answer: "the big apple" }, user: cy });
      assert.deepEqual(replies(answered), ["I couldn't check that just now. Try again in a minute."], trouble);
    }
    assert.equal(rig.query("select 1 from trivia_daily_answers").length, 0);
    assert.deepEqual(rig.query("select daily_streak, daily_last from trivia_scores where user_id = ?", IDS.cy), [{ daily_streak: 4, daily_last: 4 }]);
    rig.decide = decideWith(0.95);
    const again = await rig.click("trivia:dt:5", { modal: "trivia-daily", fields: { answer: "the big apple" }, user: cy });
    assert.match(replies(again)[0]!, /^Right! The answer is \*\*New York City\*\*\. That's 5 days in a row/);
    // The budget is used up: code decides alone and the try is spent (as before, on purpose).
    rig.decide = decideFailing(BUDGET).decide;
    const spent = await rig.click("trivia:dt:5", { modal: "trivia-daily", fields: { answer: "the big apple" }, user: bo });
    assert.match(replies(spent)[0]!, /^Not this time\./);
  } finally { rig.close(); }
});
