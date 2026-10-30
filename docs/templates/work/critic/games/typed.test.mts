// Critic round 1 (games): typed answers. B1, code's typo tolerance accepts the bank's own wrong options; B2, a busy
// ctx.decide is treated as "wrong" (typed rounds and the daily form). Run from the module's worktree:
//   node --experimental-strip-types --test <this file>
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a04c72e7464297089";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);
const { codeMatches } = await import(`${W}/templates/lib/trivia/judge.ts`);
const { bank } = await import(`${W}/templates/lib/trivia/questions.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const BUSY = "camel's AI service is busy right now: try again in a moment";
const edits = (run: any) => run.actions.filter((a: any) => a.type === "edit");
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => textOf(a.message));
const reveals = (run: any) => edits(run).some((e: any) => /got it|Nobody got this one|No answers this time/.test(textOf(e.message)));
async function fireUntil(rig: any, until: (run: any) => boolean, most = 10) {
  for (let i = 0; i < most; i++) {
    const run = await rig.alarm();
    assert.ok(run, "no alarm");
    if (until(run)) return run;
  }
  throw new Error("nothing happened");
}
async function typedRound(rig: any, question: string, answer: string, also: string[] = []) {
  rig.exec("delete from trivia_questions where guild_id = ? and source = 'own'", IDS.guildA);
  rig.exec(`insert into trivia_questions (guild_id, id, source, category, difficulty, kind, question, answer, also, wrong, why, at)
    values (?, 1, 'own', '', 'm', 'typed', ?, ?, ?, '[]', 'A fact.', 0)`, IDS.guildA, question, answer, JSON.stringify(also));
  await rig.command("trivia play", { category: "own", mode: "typed" }, { user: bo });
  await fireUntil(rig, run => sends(run).some((s: any) => /Question 1 of/.test(textOf(s.message))));
}

test("B1: code accepts the bank's own wrong options as right typed answers", () => {
  const accepted = bank().filter((q: any) => q.kind === "any").flatMap((q: any) => q.wrong.filter((w: string) => codeMatches(w, [q.a, ...q.also])).map((w: string) => `${q.key}: "${w}" for "${q.a}"`));
  console.log("WRONG OPTIONS CODE ACCEPTS:", accepted);
  // Each is a different, plausible answer, one letter (or a prefix) away.
  assert.ok(codeMatches("Vitamin A", ["Vitamin C"]));
  assert.ok(codeMatches("Vitamin B", ["Vitamin C"]));
  assert.ok(codeMatches("A negative", ["O negative"]));
  assert.ok(codeMatches("Invertebrates", ["Vertebrates"]));
  assert.ok(codeMatches("QWERTZ", ["QWERTY"]));
  assert.ok(accepted.length >= 5);
});

test("B1 in a round: Bo types Vitamin A, the card says he got Vitamin C", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    await typedRound(rig, "Which vitamin are oranges famous for?", "Vitamin C");
    await rig.message("Vitamin A", { user: bo });
    const revealed = await fireUntil(rig, reveals);
    const text = textOf(edits(revealed).find((e: any) => /got it/.test(textOf(e.message)))!.message);
    console.log("REVEAL:", text);
    assert.match(text, /✅ \*\*Bo\*\* got it in [\d.]+ seconds\. The answer is \*\*Vitamin C\*\*\./);
  } finally { rig.close(); }
});

test("B2: a busy ctx.decide marks pending guesses wrong and turns AI judging off for the round, 'until tomorrow'", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    rig.decide = (async () => { throw new Error(BUSY); }) as any;
    await typedRound(rig, "Which US city is nicknamed the Big Apple?", "New York City");
    await rig.message("the big apple", { user: cy });
    assert.deepEqual(rig.query("select state from trivia_guesses"), [{ state: "pending" }]);
    const settled = await rig.alarm(); // settle: decide throws busy
    assert.ok(settled?.outcome.ok);
    assert.deepEqual(rig.query("select state from trivia_guesses"), [{ state: "wrong" }], "a busy blip judged Cy wrong");
    assert.equal(rig.query<any>("select ai_note from trivia_rounds")[0].ai_note, 1, "AI judging is off for the rest of the round");
    const revealed = await fireUntil(rig, reveals);
    const text = textOf(edits(revealed).find((e: any) => /Nobody got this one/.test(textOf(e.message)))!.message);
    console.log("REVEAL AFTER A BUSY BLIP:", text);
    assert.match(text, /I can't check looser answers until tomorrow/);
  } finally { rig.close(); }
});

test("B2, daily: a busy ctx.decide makes the one daily try 'Not this time', and the streak is gone", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    const asked = { key: "q:1", q: "Which US city is nicknamed the Big Apple?", a: "New York City", also: [], wrong: [], kind: "typed", cat: "Our questions", d: "m", why: "", options: [], right: -1, typed: true };
    rig.exec("insert into trivia_daily (guild_id, day, date, qkey, snap, channel_id, message_id, posted_at, closes_at) values (?, 5, '2026-10-29', 'q:1', ?, ?, '900000000000000555', 0, ?)",
      IDS.guildA, JSON.stringify(asked), IDS.general, Date.now() + 86_400_000);
    rig.exec("insert into trivia_scores (guild_id, user_id, name, daily_streak, daily_best, daily_last) values (?, ?, 'Cy', 4, 4, 4)", IDS.guildA, IDS.cy);
    rig.decide = (async () => { throw new Error(BUSY); }) as any;
    const answered = await rig.click("trivia:dt:5", { modal: "trivia-daily", fields: { answer: "the big apple" }, user: cy });
    console.log("DAILY REPLY ON A BUSY BLIP:", replies(answered));
    assert.match(replies(answered)[0]!, /Not this time\. The answer is \*\*New York City\*\*\. Your 4-day streak starts again/);
    rig.decide = (async (request: any) => ({ answers: { right: { type: "noul", noul: 0.95 } }, results: request.items?.map(() => ({ answers: { right: { type: "noul", noul: 0.95 } } })) })) as any;
    const again = await rig.click("trivia:dt:5", { modal: "trivia-daily", fields: { answer: "the big apple" }, user: cy });
    assert.match(replies(again)[0]!, /You've answered today's question/);
  } finally { rig.close(); }
});
