// The trivia template (templates/lib/trivia/, docs/templates/games.md, scenarios 1-38 and 46-50): it checks clean
// alone and in the games combo, and its rounds, typed answers, AI questions, daily question, leaderboards and staff
// tools run through the real runtime as a preview runs a bot (tests/template-harness.ts). The bank's format is
// tests/templates-trivia-bank.test.ts; counting and dice have their own files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { BUNDLE_BUDGET, checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { planImport } from "../templates/lib/trivia/staff.ts";
import { codeMatches, hintPattern } from "../templates/lib/trivia/judge.ts";
import { periodsAt } from "../templates/lib/trivia/store.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

type User = { id: string; name: string };
const ada: User = { id: IDS.ada, name: "Ada" }, bo: User = { id: IDS.bo, name: "Bo" }, cy: User = { id: IDS.cy, name: "Cy" };
const ok = (run: Run | undefined): Run => { assert.ok(run, "no alarm was set"); assert.equal(run.outcome.ok, true, run.outcome.error); return run; };
const sends = (run: Run) => run.actions.flatMap(action => (action.type === "send" ? [action] : []));
const edits = (run: Run) => run.actions.flatMap(action => (action.type === "edit" ? [action] : []));
const replies = (run: Run) => run.actions.flatMap(action => (action.type === "reply" ? [textOf(action.message)] : []));
const reply = (run: Run) => { ok(run); const [text] = replies(run); assert.ok(text !== undefined, "no reply"); return text; };
const logged = (run: Run, pattern: RegExp) => run.logs.filter(line => pattern.test(line));
const setTrivia = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'trivia', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
const roundRow = (rig: TemplateRig, channel: string = IDS.general, guild: string = IDS.guildA) =>
  rig.query<{ round_id: string; state: string; n: number; total: number; message_id: string; lobby_id: string; note: string; source: string }>("select * from trivia_rounds where guild_id = ? and channel_id = ?", guild, channel)[0];
const asked = (rig: TemplateRig, n: number, channel: string = IDS.general) =>
  JSON.parse(rig.query<{ snap: string }>("select snap from trivia_round_questions where guild_id = ? and channel_id = ? and n = ?", IDS.guildA, channel, n)[0]!.snap) as { a: string; options: string[]; right: number; d: "e" | "m" | "h"; q: string; typed: boolean };
const points = (rig: TemplateRig, user: string) => rig.query<{ points: number }>("select points from trivia_scores where guild_id = ? and user_id = ?", IDS.guildA, user)[0]?.points ?? 0;

/** Fire alarms until a run did what `until` looks for (a round's steps are timers): that run. */
async function fireUntil(rig: TemplateRig, until: (run: Run) => boolean, most = 8): Promise<Run> {
  for (let i = 0; i < most; i++) {
    const run = ok(await rig.alarm());
    if (until(run)) return run;
  }
  throw new Error("nothing happened");
}
const asksQuestion = (n: number) => (run: Run) => sends(run).some(send => textOf(send.message).includes(`Question ${n} of`));
const reveals = (run: Run) => edits(run).some(edit => /The answer is \*\*|got it/.test(textOf(edit.message)));

/** Start a round (Bo by default) and ask question 1: the card's send. */
async function startRound(rig: TemplateRig, options: Record<string, string | number> = {}, user = bo, channel: string = IDS.general) {
  const play = await rig.command("trivia play", options, { user, channel });
  ok(play);
  const card = await fireUntil(rig, asksQuestion(1));
  return { play, card, cardId: sends(card)[0]!.id };
}
/** Move a question's open time back by `ms` (so clicks and guesses can be timed against it). */
const openedAgo = (rig: TemplateRig, n: number, ms: number) =>
  rig.exec("update trivia_round_questions set asked_at = asked_at - ?, closes_at = closes_at - ? where guild_id = ? and channel_id = ? and n = ?", ms, ms, IDS.guildA, IDS.general, n);
/** An own question to play, typed-only unless it has wrong options. */
const ownQuestion = (rig: TemplateRig, id: number, question: string, answer: string, wrong: string[] = [], also: string[] = []) =>
  rig.exec(`insert into trivia_questions (guild_id, id, source, category, difficulty, kind, question, answer, also, wrong, why, at)
    values (?, ?, 'own', '', 'm', ?, ?, ?, ?, ?, 'A fact.', 0)`, IDS.guildA, id, wrong.length ? "any" : "typed", question, answer, JSON.stringify(also), JSON.stringify(wrong));

/** decide as camelRun answers it: `noul` for every question of every item, or by a function of the item's state. */
function decideWith(noul: number | ((state: Record<string, unknown>, question: string) => number)): TemplateRig["decide"] {
  const answer = (item: { state: unknown; questions: Record<string, unknown> }) => ({
    answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: typeof noul === "number" ? noul : noul(item.state as Record<string, unknown>, id) }])),
  });
  return (async (request: { items?: Array<{ state: unknown; questions: Record<string, unknown> }>; state?: unknown; questions?: Record<string, unknown> }) =>
    request.items ? { results: request.items.map(answer) } : answer(request as { state: unknown; questions: Record<string, unknown> })) as unknown as TemplateRig["decide"];
}

test("judging by code: case, accents, articles, number words, small typos; lists and short answers exact; the hint's pattern", () => {
  assert.ok(codeMatches("mitocondria", ["Mitochondria"]));
  assert.ok(codeMatches("the  Beatles!", ["The Beatles"]));
  assert.ok(codeMatches("pokemon", ["Pokémon"]));
  assert.ok(codeMatches("twenty one", ["21"]) === false);
  assert.ok(codeMatches("seven", ["7"]));
  assert.ok(codeMatches("1,000", ["1000"]));
  assert.ok(codeMatches("newyork city", ["New York City"]));
  assert.ok(!codeMatches("Paris or Rome", ["Paris"]));
  assert.ok(!codeMatches("cat", ["Car"]));
  assert.ok(!codeMatches("boston", ["New York City"]));
  assert.deepEqual(hintPattern("New York City"), { pattern: "N__ Y___ C___", letters: 11 });
});

test("trivia, counting, dice and the games combo check clean: no problems, no warnings; sizes, commands and times", { skip, timeout: 120_000 }, async () => {
  const core = (await checkBot((await assembleTemplate([])).files, { pool })).bundleBytes;
  const coreCommands = (await checkBot((await assembleTemplate([])).files, { pool })).commands!.characters;
  const over: string[] = [];
  for (const ids of [["trivia"], ["counting"], ["dice"], ["games"]]) {
    const { files, problems } = await assembleTemplate(ids);
    assert.deepEqual(problems, []);
    const checked = await checkBot(files, { pool });
    assert.deepEqual(checked.problems, [], ids.join());
    assert.deepEqual(checked.warnings, [], ids.join());
    const budget = checked.commands!;
    const own = checked.bundleBytes - core;
    console.log(JSON.stringify({ template: ids.join(), own, target: ids[0] === "games" ? null : BUNDLE_BUDGET.target(ids[0]!), bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: { total: budget.total, top: budget.top, characters: budget.characters, own: budget.characters - coreCommands } }));
    if (ids[0] !== "games" && own > BUNDLE_BUDGET.module(ids[0]!)) over.push(`${ids[0]} adds ${own} bytes, over ${BUNDLE_BUDGET.module(ids[0]!)}`);
    assert.ok(checked.typecheckMs.warm < 4_000 && budget.characters < 8_000);
  }
  assert.deepEqual(over, []);
});

test("rounds: zero-config start, picks lock, speed points and the reveal, late and in-time clicks, closing early (scenarios 1-6)", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    // 1: no settings; Bo starts a round of 10 Mixed questions with buttons; question 1 comes ~10 s later.
    const { play, card, cardId } = await startRound(rig);
    assert.match(textOf(lastMessage(play)), /## Mixed trivia[\s\S]*10 questions, easy ones first\. Pick your answer from the buttons\. Faster right answers score more\.[\s\S]*The first question comes <t:\d+:R>\.[\s\S]*Started by Bo\. They can stop it with `\/stop`\./);
    const sent = sends(card)[0]!;
    assert.equal(sent.channel, IDS.general);
    assert.match(textOf(sent.message), /^-# Question 1 of 10 · \w/m);
    const buttons = components(sent.message);
    assert.ok(buttons.length === 2 || buttons.length === 4, String(buttons.length));
    assert.ok(buttons.every(button => String(button.customId).startsWith("trivia:a:")));
    const q1 = asked(rig, 1);
    const id = (i: number) => String(buttons[i]!.customId);
    const wrong = q1.right === 0 ? 1 : 0;

    // 2: a pick locks; a second click says so, and only one row is kept.
    assert.equal(reply(await rig.click(id(q1.right), { messageId: cardId, user: ada })), `Locked in. You picked ${q1.options[q1.right]!.replace(/([\\*_~`|>#[\]()-])/g, "\\$1")}.`);
    assert.match(reply(await rig.click(id(wrong), { messageId: cardId, user: ada })), /^You already picked .+\. Answers can't be changed\.$/);
    await rig.click(id(q1.right), { messageId: cardId, user: bo });
    await rig.click(id(wrong), { messageId: cardId, user: cy });
    assert.equal(rig.query("select 1 from trivia_answers where user_id = ?", IDS.ada).length, 1);

    // 3: Ada right 2 s after the card's time, Bo at 15 s, Cy wrong: the reveal, and Ada's points are base + speed.
    rig.exec("update trivia_answers set at = (select asked_at from trivia_round_questions where n = 1) + (case user_id when ? then 2000 else 15000 end)", IDS.ada);
    const revealed = await fireUntil(rig, reveals);
    const shown = textOf(edits(revealed).find(edit => edit.messageId === cardId)!.message);
    assert.match(shown, /The answer is \*\*.+\*\*\. 2 of 3 got it\. Fastest was \*\*Ada\*\* in 2 seconds\./);
    const base = { e: 100, m: 150, h: 200 }[q1.d];
    assert.equal(points(rig, IDS.ada), base + Math.round((base * 0.5 * 0.9) / 5) * 5);
    assert.ok(points(rig, IDS.ada) > points(rig, IDS.bo) && points(rig, IDS.bo) > 0 && points(rig, IDS.cy) === 0);
    const revealedButtons = components(edits(revealed)[0]!.message);
    assert.ok(revealedButtons.every(button => button.disabled === true) && revealedButtons[q1.right]!.style === "success");

    // 4: a click made after the question closed: Time's up, no row.
    rig.exec("update trivia_round_questions set closes_at = ? where n = 1", Date.now() - 60_000);
    assert.equal(reply(await rig.click(id(0), { messageId: cardId, user: { id: "300000000000000009", name: "Di" } })), "Time's up for this question.");
    // 5: a click made in time but handled after the reveal still counts, and scores.
    rig.exec("update trivia_round_questions set closes_at = ? where n = 1", Date.now() + 60_000);
    const late = await rig.click(id(q1.right), { messageId: cardId, user: { id: "300000000000000009", name: "Di" } });
    assert.match(reply(late), /^Locked in\./);
    assert.ok(points(rig, "300000000000000009") > 0);

    // 6: question 2: once everyone who answered question 1 has answered, it closes a second later.
    const second = await fireUntil(rig, asksQuestion(2));
    const card2 = sends(second)[0]!;
    const ids2 = components(card2.message).map(button => String(button.customId));
    const closesAt = rig.query<{ due: number }>("select due from core_timers where module = 'trivia' and kind = 'close'")[0]!.due;
    for (const user of [ada, bo, cy]) await rig.click(ids2[0]!, { messageId: card2.id, user });
    assert.ok(rig.query<{ due: number }>("select due from core_timers where module = 'trivia' and kind = 'close'")[0]!.due > closesAt - 25_000, "still open: Di answered question 1");
    await rig.click(ids2[0]!, { messageId: card2.id, user: { id: "300000000000000009", name: "Di" } });
    const early = rig.query<{ due: number }>("select due from core_timers where module = 'trivia' and kind = 'close'")[0]!.due;
    assert.ok(early < closesAt - 15_000 && early <= Date.now() + 1_500, `${early - Date.now()} ms`);
    const revealed2 = await fireUntil(rig, reveals);
    assert.match(textOf(edits(revealed2)[0]!.message), /of 4 got it|Nobody got this one/);
  } finally { rig.close(); }
});

test("rounds: quiet rounds stop, one a channel and three a server, stop, no repeats, posting refused, a stuck round (scenarios 16-21)", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    // 16: three questions closing with no answers end the round.
    await startRound(rig, { questions: 5 });
    const quiet = await fireUntil(rig, run => sends(run).some(send => /Nobody answered the last 3 questions/.test(textOf(send.message))), 12);
    assert.match(textOf(sends(quiet).at(-1)!.message), /## Round stopped[\s\S]*Nobody answered the last 3 questions, so I stopped the round\. Start a new one with `\/play`\./);
    assert.equal(roundRow(rig)!.state, "done");

    // 17: one round a channel, three a server.
    await startRound(rig);
    assert.equal(reply(await rig.command("trivia play", {}, { user: cy })), "A round is already on here. It ends after question 10.");
    ok(await rig.command("trivia play", {}, { channel: IDS.levels }));
    ok(await rig.command("trivia play", {}, { channel: IDS.spam }));
    assert.equal(reply(await rig.command("trivia play", {}, { channel: "200000000000000004" })), "Three rounds are already on in this server. Join one, or wait for one to end.");

    // 18: Cy can't stop Bo's round; Bo can; the owner (Ada) can stop Cy's.
    assert.equal(reply(await rig.command("trivia stop", {}, { user: cy })), "Only Bo or the server's owner can stop this round. It ends after question 10, or by itself when nobody answers.");
    const stopped = await rig.command("trivia stop", {}, { user: bo });
    assert.match(reply(stopped), /^## Round stopped\nBo stopped the round after question 1\. Points so far are kept\./);
    assert.ok(components(lastMessage(stopped)).some(component => String(component.customId).startsWith("trivia:again:")));
    assert.equal(reply(await rig.command("trivia stop", {}, { user: bo })), "There's no trivia round in this channel.");
    ok(await rig.command("trivia stop", {}, { channel: IDS.levels }));
    await rig.command("trivia play", {}, { user: cy, channel: IDS.levels });
    assert.match(reply(await rig.command("trivia stop", {}, { user: ada, channel: IDS.levels })), /## Round stopped/);

    // 19: no repeats: a second Science round asks none of the first's questions.
    await rig.command("trivia stop", {}, { channel: IDS.spam });
    await rig.command("trivia play", { category: "sci" }, { channel: IDS.spam });
    const first = rig.query<{ qkey: string }>("select qkey from trivia_round_questions where channel_id = ?", IDS.spam).map(row => row.qkey);
    await rig.command("trivia stop", {}, { channel: IDS.spam });
    await rig.command("trivia play", { category: "sci" }, { channel: IDS.spam });
    const again = rig.query<{ qkey: string }>("select qkey from trivia_round_questions where channel_id = ?", IDS.spam).map(row => row.qkey);
    assert.equal(first.length, 10);
    assert.ok(first.every(key => key.startsWith("b:sci")));
    assert.deepEqual(again.filter(key => first.includes(key)), []);
    await rig.command("trivia stop", {}, { channel: IDS.spam });

    // 20: posting refused: the round is cleared and a "trivia-round" problem stored.
    rig.refuse.set(IDS.levels, `this bot isn't added to channel ${IDS.levels} (#levels): it can only use the channels it is added to`);
    await rig.command("trivia play", {}, { channel: IDS.levels });
    await fireUntil(rig, run => run.calls.some(call => call.method === "send" && call.args[0] === IDS.levels));
    assert.equal(roundRow(rig, IDS.levels), undefined);
    assert.equal(rig.query<{ purpose: string }>("select purpose from core_problems where module = 'trivia'")[0]?.purpose, "trivia-round");
    rig.refuse.delete(IDS.levels);

    // 21: a round two minutes past its deadline is ended by the next play there, and a new one starts.
    rig.exec("update trivia_rounds set due_at = ?, closes_at = ? where channel_id = ?", Date.now() - 120_000, Date.now() - 120_000, IDS.general);
    rig.exec("update trivia_rounds set state = 'asking' where channel_id = ?", IDS.general);
    const restart = await rig.command("trivia play", {}, { user: cy });
    ok(restart);
    assert.match(textOf(sends(restart)[0]!.message), /This round stopped because I was away for a bit\. Points so far are kept\./);
    assert.match(reply(restart), /## Mixed trivia/);
  } finally { rig.close(); }
});

/** A bot of trivia and a probe module, composed last: it logs what reaches it (STOP tests, the bus). */
async function withProbe(ids: string[], probe: string): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(ids);
  return { ...files, "lib/probe/index.ts": probe, "bot.ts": botTs([...modules, "probe"]) };
}
const PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe",
  async message(event, ctx, core) { if (event.message.forOtherBot) return; core.log("probe heard", event.message.content); },
  on: { "trivia:points": async (data, ctx, core) => { core.log("points", JSON.stringify(data)); } } });`;


/** A typed round of one own question (a round asks what it has): the question card's id. Earlier own questions go. */
async function typedRound(rig: TemplateRig, question: string, answer: string, also: string[] = []): Promise<string> {
  rig.exec("delete from trivia_questions where guild_id = ? and source = 'own'", IDS.guildA);
  ownQuestion(rig, 1, question, answer, [], also);
  return (await startRound(rig, { category: "own", mode: "typed" })).cardId;
}
const guesses = (rig: TemplateRig) => rig.query<{ user_id: string; state: string }>("select user_id, state from trivia_guesses order by at");
const revealText = (run: Run) => textOf(edits(run).find(edit => /got it|Nobody got this one|No answers this time/.test(textOf(edit.message)))!.message);

test("typed answers: code matches, the AI's call, the earliest right wins, caps, budget out, replies STOP, forOtherBot (scenarios 7-15)", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe(["trivia"], PROBE), pool);
  const calls: Array<{ items?: unknown[] }> = [];
  const decide = (noul: number) => { rig.decide = (async (request: never) => { calls.push(request); return decideWith(noul)(request); }) as never; };
  await rig.command("help");
  try {
    // 7: "mitocondria" is a typo away: code accepts it, no AI call; the settle step names the winner.
    decide(0.95);
    const cardId = await typedRound(rig, "Which part of a cell is nicknamed its powerhouse?", "Mitochondria");
    const card = rig.runs.at(-1)!;
    assert.match(textOf(sends(card)[0]!.message), /### Which part of a cell[\s\S]*-# Type your answer in this channel\. Ends <t:\d+:R>\./);
    assert.deepEqual(components(sends(card)[0]!.message), []);
    ok(await rig.message("mitocondria", { user: bo }));
    assert.deepEqual(guesses(rig), [{ user_id: IDS.bo, state: "right" }]);
    const won = await fireUntil(rig, reveals);
    assert.equal(calls.length, 0);
    assert.match(revealText(won), /✅ \*\*Bo\*\* got it in [\d.]+ seconds\. The answer is \*\*Mitochondria\*\*\./);
    assert.equal(edits(won).find(edit => /got it/.test(textOf(edit.message)))!.messageId, cardId);
    assert.equal(guesses(rig).length, 0, "guesses are people's messages: gone at the reveal");
    assert.equal(points(rig, IDS.bo), 150);

    // 8: "the big apple" needs the AI: one decide call with one item.
    await typedRound(rig, "Which US city is nicknamed the Big Apple?", "New York City", ["NYC"]);
    await rig.message("the big apple", { user: cy });
    assert.deepEqual(guesses(rig), [{ user_id: IDS.cy, state: "pending" }]);
    const judged = await fireUntil(rig, reveals);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.items!.length, 1);
    assert.match(revealText(judged), /✅ \*\*Cy\*\* got it with “the big apple”\. The answer is \*\*New York City\*\*\./);

    // 9: Cy's "the big apple" came before Bo's exact answer: the earliest right guess wins, though the AI judged it.
    await typedRound(rig, "Which US city is nicknamed the Big Apple?", "New York City");
    await rig.message("the big apple", { user: cy });
    await rig.message("New York City", { user: bo });
    assert.match(revealText(await fireUntil(rig, reveals)), /✅ \*\*Cy\*\* got it with “the big apple”/);

    // 10 and 11: the AI says no to "Boston"; non-answers aren't guesses at all; the hint shows at half time.
    decide(0.2);
    calls.length = 0;
    await typedRound(rig, "Which US city is nicknamed the Big Apple?", "New York City");
    await rig.message("x".repeat(120), { user: cy });
    await rig.message("is it a city?", { user: cy });
    await rig.message("New York City", { user: cy, replyTo: "900000000000000001" });
    assert.deepEqual(guesses(rig), []);
    await rig.message("Boston", { user: cy });
    const open = await rig.alarm();
    ok(open);
    assert.equal(calls.length, 1, "the settle step's call");
    assert.ok(!reveals(open), "no winner: the question stays open");
    const hinted = await fireUntil(rig, run => edits(run).some(edit => /Hint\./.test(textOf(edit.message))));
    assert.match(textOf(edits(hinted)[0]!.message), /Hint\. It looks like `N__ Y___ C___` \(11 letters\)\. Half points from now\./);
    assert.match(revealText(await fireUntil(rig, reveals)), /Nobody got this one\. The answer is \*\*New York City\*\*\./);

    // 12 and 15: a reply to the card is a guess and STOPs the chain; a message for another camel bot isn't a guess.
    await typedRound(rig, "Which US city is nicknamed the Big Apple?", "New York City");
    const card12 = roundRow(rig)!.message_id;
    const toCard = await rig.message("Boston", { user: bo, replyTo: card12 });
    assert.equal(logged(toCard, /probe heard/).length, 0);
    assert.equal(logged(await rig.message("Chicago", { user: cy }), /probe heard/).length, 1);
    await rig.message("New York City", { user: ada, forOtherBot: true });
    assert.ok(!guesses(rig).some(guess => guess.user_id === IDS.ada));

    // 13: 5 different short wrong guesses from Bo: 3 go to the AI.
    for (const guess of ["Dallas", "Denver", "Miami", "Austin"]) await rig.message(guess, { user: bo });
    assert.equal(guesses(rig).filter(guess => guess.user_id === IDS.bo && guess.state === "pending").length, 3);
    await fireUntil(rig, reveals);

    // 14: the AI budget is out: the round goes on, an exact answer still wins, and the reveal says why, once.
    rig.decide = async () => { throw new Error("the bot's daily AI budget is used up"); };
    await typedRound(rig, "Which US city is nicknamed the Big Apple?", "New York City");
    await rig.message("the big apple", { user: cy });
    ok(await rig.alarm());
    assert.equal(roundRow(rig)!.state, "asking");
    await rig.message("nyc", { user: bo });
    await rig.message("New York City", { user: bo });
    const budget = await fireUntil(rig, reveals);
    assert.match(revealText(budget), /✅ \*\*Bo\*\* got it[\s\S]*-# Typed answers have to match closely for now\. I can't check looser answers until tomorrow\./);
  } finally { rig.close(); }
});

test("points leave on the bus at a round's end, for scorers only; staff changes emit nothing (scenario 22)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe(["trivia"], PROBE), pool);
  try {
    const { card, cardId } = await startRound(rig, { questions: 3 });
    const q1 = asked(rig, 1);
    const ids = components(sends(card)[0]!.message).map(button => String(button.customId));
    await rig.click(ids[q1.right]!, { messageId: cardId, user: bo });
    await rig.click(ids[q1.right === 0 ? 1 : 0]!, { messageId: cardId, user: cy });
    await fireUntil(rig, reveals);
    const stopped = await rig.command("trivia stop", {}, { user: bo });
    const emitted = logged(stopped, /\[probe\] points/).map(line => JSON.parse(line.replace(/^.*\[probe\] points /, "")));
    assert.deepEqual(emitted, [{ guild: IDS.guildA, user: IDS.bo, name: "Bo", points: points(rig, IDS.bo), reason: "round", players: 2, rank: 1 }]);
    assert.ok(points(rig, IDS.bo) >= 100);
    const given = await rig.command("trivia points", { action: "give", member: IDS.bo, amount: 500 });
    assert.equal(logged(given, /\[probe\] points/).length, 0);
  } finally { rig.close(); }
});
