// The trivia template (templates/lib/trivia/, docs/templates/games.md, scenarios 1-38 and 46-50): it checks clean
// alone and in the games combo, and its rounds, typed answers, AI questions, daily question, leaderboards and staff
// tools run through the real runtime as a preview runs a bot (tests/template-harness.ts). The bank's format is
// tests/templates-trivia-bank.test.ts; counting and dice have their own files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { BUNDLE_BUDGET, bundleSize, checkBot, checkBotClean, components, IDS, lastMessage, TemplateRig, textOf, TYPECHECK_WARM_MS, unacknowledged, type Run } from "./template-harness.ts";
import { planImport } from "../templates/lib/trivia/staff.ts";
import { BANK } from "../templates/lib/trivia/bank.ts";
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

/** A bot of these modules with every export of lib/core kept, bundled: its bytes (as tests/templates.test.ts measures). */
async function withAllOfCore(ids: string[]): Promise<number> {
  const { files } = await assembleTemplate(ids);
  const bot = `${files["bot.ts"]}\nimport * as allOfCore from "./lib/core/index.ts";\nexport const keepAllOfCore = allOfCore;\n`;
  return (await bundleSize({ ...files, "bot.ts": bot }, pool)).bytes;
}

test("trivia, counting, dice and the games combo check clean: no problems, no warnings but trivia_notify's acknowledged member method; sizes, commands and times", { skip, timeout: 120_000 }, async () => {
  const core = await withAllOfCore([]);
  const coreCommands = (await checkBotClean((await assembleTemplate([])).files, { pool })).commands!.characters;
  // The bank is data beside trivia's code: one string in the bundle.
  const bankBytes = Buffer.byteLength(BANK);
  for (const ids of [["trivia"], ["counting"], ["dice"], ["games"]]) {
    const { files, problems } = await assembleTemplate(ids);
    assert.deepEqual(problems, []);
    const checked = await checkBotClean(files, { pool });
    assert.deepEqual(checked.problems, [], ids.join());
    // trivia_notify is a member method, listed with the test that proves it touches only the caller's rows (MEMBER_METHODS).
    assert.deepEqual(unacknowledged(checked.warnings), [], ids.join());
    const budget = checked.commands!;
    const own = (await withAllOfCore(ids)) - core;
    const bank = ids[0] === "trivia" || ids[0] === "games" ? bankBytes : 0;
    console.log(JSON.stringify({ template: ids.join(), code: own - bank, bank, target: ids[0] === "games" ? null : BUNDLE_BUDGET.target(ids[0]!), bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: { total: budget.total, top: budget.top, characters: budget.characters, own: budget.characters - coreCommands } }));
    if (ids[0] !== "games") assert.ok(own <= BUNDLE_BUDGET.module(ids[0]!), `${ids[0]} adds ${own} bytes, over ${BUNDLE_BUDGET.module(ids[0]!)}`);
    assert.ok(checked.typecheckMs.warm < TYPECHECK_WARM_MS && budget.characters < 8_000);
  }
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
    assert.equal(reply(await rig.command("trivia stop", {}, { user: cy })), "Only Bo, staff or the server's owner can stop this round. It ends after question 10, or by itself when nobody answers.");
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
    const open = ok(await rig.alarm());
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

/** Seven written questions: one dated, one with two equal options, one giving its answer away, and four good ones. */
const WRITTEN = { qs: [
  { q: "Which volcano is currently the most active in Hawaii?", a: "Kilauea", w: ["Mauna Loa", "Haleakala", "Mauna Kea"], d: "e", why: "x" },
  { q: "What is molten rock under the ground called?", a: "Magma", w: ["Lava", "Lava", "Basalt"], d: "e", why: "x" },
  { q: "Mount Vesuvius erupted onto which city, Pompeii or Rome?", a: "Pompeii", w: ["Rome", "Naples", "Capua"], d: "m", why: "x" },
  { q: "What is molten rock called once it reaches the surface?", a: "Lava", w: ["Magma", "Ash", "Pumice"], d: "e", why: "Magma becomes lava at the surface." },
  { q: "Which country has Mount Fuji?", a: "Japan", w: ["China", "Korea", "Philippines"], d: "e", why: "Fuji is Japan's highest peak." },
  { q: "What is the ring of volcanoes around the Pacific called?", a: "Ring of Fire", w: ["Ring of Ash", "Pacific Belt", "Fire Line"], d: "m", why: "It circles the Pacific Ocean." },
  { q: "Which gas makes up most volcanic gas?", a: "Water vapor", w: ["Helium", "Neon", "Ozone"], d: "h", why: "Steam is the main volcanic gas." },
] };

test("AI questions: written in a timer, checked by code and six AI checks, cached bot-wide; the topic check, caps and failures (scenarios 23-27)", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  let wrote = 0;
  rig.ai = async () => { wrote++; return { text: "", json: WRITTEN }; };
  // The topic is fine; every check passes but "correct" for the Ring of Fire question.
  rig.decide = decideWith((state, question) => (question === "correct" && String(state.question).includes("ring of volcanoes") ? 0.3 : 0.97));
  try {
    // 23: the command answers at once; ctx.ai writes in the gen timer; the 3 that pass are cached and asked.
    const play = await rig.command("trivia play", { topic: "volcanoes", questions: 3 }, { user: bo });
    assert.match(reply(play), /## Trivia about volcanoes[\s\S]*I'm writing the questions now\. The first one comes in about 20 seconds\./);
    assert.equal(wrote, 0, "never in the command");
    const gen = ok(await rig.alarm());
    assert.equal(wrote, 1);
    assert.match(textOf(edits(gen)[0]!.message), /The first question comes <t:\d+:R>\./);
    const cached = rig.query<{ question: string }>("select question from trivia_questions where guild_id = '' and topic = 'volcanoes'").map(row => row.question);
    assert.deepEqual(cached.sort(), ["What is molten rock called once it reaches the surface?", "Which country has Mount Fuji?", "Which gas makes up most volcanic gas?"]);
    const keys = rig.query<{ qkey: string }>("select qkey from trivia_round_questions where channel_id = ?", IDS.general);
    assert.equal(keys.length, 3);
    assert.ok(keys.every(row => row.qkey.startsWith("a:")));
    const first = await fireUntil(rig, asksQuestion(1));
    assert.match(textOf(sends(first)[0]!.message), /Question 1 of 3 · volcanoes/);
    await rig.command("trivia stop", {}, { user: bo });

    // 24: a topic the check refuses: no round, no writing.
    rig.decide = decideWith(0.1);
    assert.equal(reply(await rig.command("trivia play", { topic: "something rude" })), "I can't make questions about that topic. Try another one.");
    assert.equal(wrote, 1);

    // 25: the day's AI rounds used up.
    rig.exec("insert into trivia_usage (guild_id, date, ai_rounds, ai_checks) values (?, ?, 20, 0) on conflict (guild_id, date) do update set ai_rounds = 20", IDS.guildA, new Date().toISOString().slice(0, 10));
    assert.equal(reply(await rig.command("trivia play", { topic: "rivers" })), "This server has used its 20 AI rounds for today. Pick a category instead, or try again tomorrow.");
    setTrivia(rig, { aiRounds: 0 });
    assert.equal(reply(await rig.command("trivia play", { topic: "rivers" })), "AI rounds are off in this server. Pick a category instead.");
    // A topic that names a category plays the bank.
    assert.match(reply(await rig.command("trivia play", { topic: "movies" }, { channel: IDS.levels })), /## Film & TV trivia/);

    // 26: another server generates its own questions and never reads this server's cache.
    rig.decide = decideWith(0.97);
    ok(await rig.command("trivia play", { topic: "Volcanoes", questions: 3 }, { guild: IDS.guildB, channel: IDS.otherGeneral }));
    ok((await rig.alarm("core:timer", IDS.guildB))!);
    assert.equal(wrote, 2);
    assert.equal(rig.queryIn(IDS.guildB, "select 1 from trivia_round_questions where guild_id = ?", IDS.guildB).length, 3);
    assert.equal(rig.query("select 1 from trivia_round_questions where guild_id = ?", IDS.guildB).length, 0);

    // 27: the AI fails: the lobby says so and Mixed bank questions follow.
    rig.ai = async () => { throw new Error("the model didn't answer in time"); };
    setTrivia(rig, { aiRounds: 20 }, IDS.guildA);
    rig.exec("delete from trivia_usage");
    rig.exec("delete from trivia_questions where guild_id = ''");
    await rig.command("trivia stop", {}, { channel: IDS.levels });
    await rig.command("trivia play", { topic: "volcanoes" }, { user: cy, channel: IDS.levels });
    const failed = await fireUntil(rig, run => edits(run).some(edit => /couldn.t write/.test(textOf(edit.message))));
    assert.match(textOf(edits(failed).find(edit => /couldn.t write/.test(textOf(edit.message)))!.message), /I couldn't write good questions about “volcanoes” this time, so this round uses Mixed questions\./);
    assert.ok(rig.query<{ qkey: string }>("select qkey from trivia_round_questions where channel_id = ?", IDS.levels).every(row => row.qkey.startsWith("b:")));
  } finally { rig.close(); }
});

const settingsPanel = async (rig: TemplateRig) => rig.lastMessageId(await rig.command("settings"));
const nextDue = (rig: TemplateRig, kind: string) => rig.query<{ due: number }>("select due from core_timers where module = 'trivia' and kind = ?", kind)[0]?.due;
const postsDaily = (day: number) => (run: Run) => sends(run).some(send => textOf(send.message).includes(`Day ${day} ·`));

const CANT_SEE = "I can't see this channel, so I can't run trivia here. Ask staff to let me see it, or start it in a channel I can see.";
const reads = (runs: Run[]) => runs.flatMap(run => run.calls.filter(call => call.method === "fetchMessages"));

test("trivia play in a channel Discord won't let the bot read asks Discord once in 10 minutes: free checks come first, the refusal is remembered per channel, and the mark runs out", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    // Hidden from the bot. Before, every play read the channel, the refusal was swallowed and a round began.
    rig.refusals.set(`fetchMessages:${IDS.general}`, "the bot's Discord app can't see that channel (it needs View Channel there)");
    const hidden = [await rig.command("trivia play", {}, { user: bo }), await rig.command("trivia play", {}, { user: cy }), await rig.command("trivia play", { topic: "movies" }, { user: bo })];
    for (const play of hidden) assert.equal(reply(play), CANT_SEE);
    assert.equal(reads(hidden).length, 1, "Discord is asked once");
    assert.equal(roundRow(rig), undefined, "no round begins");
    const mark = `trivia:unseen:${IDS.guildA}:${IDS.general}`;
    assert.equal(rig.query("select key from kv where key = ?", mark).length, 1, "the channel is marked");
    // Another channel is its own: read once, and a round already on there is answered before any read.
    const levels = await rig.command("trivia play", {}, { user: bo, channel: IDS.levels });
    assert.match(reply(levels), /## Mixed trivia/);
    assert.equal(reads([levels]).length, 1);
    const on = await rig.command("trivia play", {}, { user: cy, channel: IDS.levels });
    assert.equal(reply(on), "A round is already on here. It ends after question 10.");
    assert.deepEqual(reads([on]), [], "no read for a round already on");
    // An AI round past the day's rounds is answered before the read too.
    setTrivia(rig, { aiRounds: 0 });
    const ai = await rig.command("trivia play", { topic: "rivers" }, { user: bo, channel: IDS.spam });
    assert.equal(reply(ai), "AI rounds are off in this server. Pick a category instead.");
    assert.deepEqual(reads([ai]), []);
    // Ten minutes on, the mark has run out: asked again, and a channel the bot can see now starts a round.
    rig.exec("update kv set value = ? where key = ?", JSON.stringify(Date.now() - 11 * 60_000), mark);
    rig.refusals.delete(`fetchMessages:${IDS.general}`);
    const back = await rig.command("trivia play", {}, { user: bo });
    assert.match(reply(back), /## Mixed trivia/);
    assert.equal(reads([back]).length, 1);
    assert.equal(rig.query("select key from kv where key = ?", mark).length, 0, "the old mark is gone");
  } finally { rig.close(); }
});

test("a topic the AI refuses is one of the day's AI rounds, taken before the check: the same topic again and again asks the AI only until the day's rounds are used", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  let asked = 0;
  rig.decide = (async (request: never) => { asked++; return decideWith(0.1)(request); }) as never;
  try {
    ok(await rig.command("trivia scores"));
    setTrivia(rig, { aiRounds: 3 });
    const said: string[] = [];
    for (let i = 0; i < 6; i++) said.push(reply(await rig.command("trivia play", { topic: "something rude" }, { user: bo })));
    assert.deepEqual(said, [
      ...Array(3).fill("I can't make questions about that topic. Try another one."),
      ...Array(3).fill("This server has used its 3 AI rounds for today. Pick a category instead, or try again tomorrow."),
    ]);
    assert.equal(asked, 3, "the AI is asked once per AI round of the day, never past them");
    assert.equal(rig.query<{ n: number }>("select coalesce(sum(ai_rounds), 0) as n from trivia_usage where guild_id = ?", IDS.guildA)[0]!.n, 3);
    assert.equal(roundRow(rig), undefined, "no round");
  } finally { rig.close(); }
});

test("the daily question: armed by /settings, one try, streaks, yesterday closed, Notify me, the time zone (scenarios 28-32)", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    // 28: staff pick the channel: the timer is for the next 18:00 UTC; it posts Day 1 there.
    const panel = await settingsPanel(rig);
    ok(await rig.click("core:s:set:trivia:dailyChannel", { messageId: panel, values: [IDS.levels] }));
    const due = new Date(nextDue(rig, "daily")!);
    assert.deepEqual([due.getUTCHours(), due.getUTCMinutes()], [18, 0]);
    assert.ok(due.getTime() > Date.now() && due.getTime() <= Date.now() + 86_400_000);
    // 31: Ada asks to be told before it posts.
    assert.equal(reply(await rig.click("trivia:notify", { user: ada })), "Done. I'll mention you when each daily question posts. Press 🔔 again to stop.");
    const day1 = await fireUntil(rig, postsDaily(1));
    const card1 = sends(day1).find(send => send.channel === IDS.levels)!;
    assert.match(textOf(card1.message), /## Question of the day\n-# Day 1 · [^·]+ · (Easy|Medium|Hard)\n### .+[\s\S]*One try each, and only you see how you did\. Closes <t:\d+:R>\./);
    assert.match(textOf(card1.message), new RegExp(`For <@${IDS.ada}>, who asked to be told\\.`));
    const today = JSON.parse(rig.query<{ snap: string }>("select snap from trivia_daily where day = 1")[0]!.snap) as { right: number; options: string[] };

    // 29: right on day 1, then on day 2: a 2-day streak for 110 points; a second try is refused.
    assert.match(reply(await rig.click(`trivia:d:1:${today.right}`, { user: ada })), /^Right! The answer is \*\*.+\*\*\. That's 100 points\. 1 of 1 have it right so far\.$/);
    assert.match(reply(await rig.click(`trivia:d:1:${today.right}`, { user: ada })), /^You've answered today's question\. The next one comes <t:\d+:R>\.$/);
    assert.match(reply(await rig.click(`trivia:d:1:${today.right === 0 ? 1 : 0}`, { user: bo })), /^Not this time\. The answer is \*\*.+\*\*\. Try again tomorrow\.$/);
    const day2 = await fireUntil(rig, postsDaily(2));
    // 30: day 1's card is closed with how many got it.
    const closed = edits(day2).find(edit => edit.messageId === card1.id)!;
    assert.match(textOf(closed.message), /## Yesterday's question\n-# Day 1 · [^\n]+\n### [\s\S]*The answer was \*\*.+\*\*\. 1 of 2 got it right\./);
    assert.deepEqual(components(closed.message), []);
    const second = JSON.parse(rig.query<{ snap: string }>("select snap from trivia_daily where day = 2")[0]!.snap) as { right: number };
    assert.match(reply(await rig.click(`trivia:d:2:${second.right}`, { user: ada })), /That's 2 days in a row, for 110 points\./);
    assert.equal(reply(await rig.click(`trivia:d:1:${today.right}`, { user: cy })), `This question has closed. Today's is in <#${IDS.levels}>.`);
    assert.equal(points(rig, IDS.ada), 210);

    // 32: the server's time zone and hour move the timer; a change of zone moves it again.
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ timezone: "America/New_York" }));
    ok(await rig.click("core:s:set:trivia:dailyHour", { messageId: panel, values: ["20"] }));
    const ny = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(nextDue(rig, "daily")!);
    assert.equal(ny, "20");
    ok(await rig.click("core:s:set:core:timezone", { messageId: panel, values: ["Europe/London"] }));
    assert.equal(new Intl.DateTimeFormat("en-US", { timeZone: "Europe/London", hour: "numeric", hourCycle: "h23" }).format(nextDue(rig, "daily")!), "20");
  } finally { rig.close(); }
});

test("leaderboards, weekly results, the champion role behind TRIVIA_CHAMPION (scenarios 33-34)", { skip, timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["trivia"]);
  const rig = await TemplateRig.start(files, pool);
  try {
    await rig.command("help");
    const now = periodsAt(Date.now(), "UTC"), last = periodsAt(Date.now() - 7 * 86_400_000, "UTC");
    rig.exec("insert into trivia_scores (guild_id, user_id, name, points) values (?, ?, 'Ada', 300), (?, ?, 'Bo', 500)", IDS.guildA, IDS.ada, IDS.guildA, IDS.bo);
    rig.exec("insert into trivia_periods (guild_id, period, user_id, points) values (?, ?, ?, 300), (?, ?, ?, 500)", IDS.guildA, now.week, IDS.ada, IDS.guildA, last.week, IDS.bo);
    // 33: this week lists Ada only; all time both, Bo first.
    const week = await rig.command("trivia scores");
    assert.match(textOf(lastMessage(week)), /## Trivia leaderboard\n-# This week · since Monday\n\*\*1\.\*\* Ada · 300 points[\s\S]*-# 1 player this week/);
    assert.doesNotMatch(textOf(lastMessage(week)), /Bo/);
    const all = await rig.click("trivia:top:a:0", { messageId: rig.lastMessageId(week) });
    assert.match(textOf(lastMessage(all)), /-# All time\n\*\*1\.\*\* Bo · 500 points\n\*\*2\.\*\* Ada · 300 points/);
    assert.match(reply(await rig.click("trivia:me", { user: ada })), /This week you have \*\*300 points\*\* \(#1 of 1\)\. In all you have \*\*300 points\*\* \(#2\)\./);
    assert.match(reply(await rig.click("trivia:me", { user: cy })), /^## Your trivia\nYou have no trivia points yet\. Play a round with `\/play`/);

    // 34: weekly results on Monday a minute before the daily hour, with mentions; no roles asked for or changed.
    assert.equal(rig.version.manifest.roles, undefined);
    const panel = await settingsPanel(rig);
    ok(await rig.click("core:s:set:trivia:dailyChannel", { messageId: panel, values: [IDS.levels] }));
    const weekDue = new Date(nextDue(rig, "week")!);
    assert.deepEqual([weekDue.getUTCDay(), weekDue.getUTCHours(), weekDue.getUTCMinutes()], [1, 17, 59]);
    // The week that just ended is the one the timer reports: move the points there.
    const reported = periodsAt(weekDue.getTime() - 86_400_000, "UTC").week;
    rig.exec("delete from trivia_periods");
    rig.exec("insert into trivia_periods (guild_id, period, user_id, points) values (?, ?, ?, 500), (?, ?, ?, 300)", IDS.guildA, reported, IDS.bo, IDS.guildA, reported, IDS.ada);
    const results = await fireUntil(rig, run => sends(run).some(send => /Last week's trivia champions/.test(textOf(send.message))), 12);
    assert.match(textOf(sends(results).find(send => /champions/.test(textOf(send.message)))!.message), new RegExp(`## Last week's trivia champions\\n🥇 <@${IDS.bo}> · 500 points\\n🥈 <@${IDS.ada}> · 300 points\\n-# 2 people played\\. A new week has started\\.`));
    assert.ok(!results.calls.some(call => call.method === "addRole"));
  } finally { rig.close(); }
  // With TRIVIA_CHAMPION on: roles asked for, and the role moves from last week's holder to the new winner.
  const champion = { ...files, "lib/trivia/config.ts": files["lib/trivia/config.ts"]!.replace("export const TRIVIA_CHAMPION = false;", "export const TRIVIA_CHAMPION = true;") };
  const on = await TemplateRig.start(champion, pool);
  try {
    assert.equal(on.version.manifest.roles, true);
    const panel = await settingsPanel(on);
    ok(await on.click("core:s:set:trivia:championRole", { messageId: panel, values: [IDS.roleA] }));
    ok(await on.click("core:s:set:trivia:dailyChannel", { messageId: panel, values: [IDS.levels] }));
    const reported = periodsAt(nextDue(on, "week")! - 86_400_000, "UTC").week;
    on.exec("insert into trivia_weeks (guild_id, period, posted, winner_id) values (?, 'w2000-01', 1, ?)", IDS.guildA, IDS.ada);
    on.roles.set(IDS.ada, new Set([IDS.roleA]));
    on.exec("insert into trivia_periods (guild_id, period, user_id, points) values (?, ?, ?, 400)", IDS.guildA, reported, IDS.cy);
    const results = await fireUntil(on, run => sends(run).some(send => /champions/.test(textOf(send.message))), 12);
    assert.match(textOf(sends(results).find(send => /champions/.test(textOf(send.message)))!.message), new RegExp(`<@${IDS.cy}> has the .+ role this week\\.`));
    assert.ok(!on.roles.get(IDS.ada)?.has(IDS.roleA) && on.roles.get(IDS.cy)?.has(IDS.roleA));
  } finally { on.close(); }
});

test("staff: the server's own questions (add, import, remove, bench, keep), reports, points (scenarios 35-38)", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    // 35: the add form: two wrong options are refused; three are stored, and an Our questions round asks it.
    const card = await rig.command("trivia questions");
    assert.match(reply(card), /## This server's questions\nYou have no questions yet\. Add one, or import a file of them\./);
    assert.deepEqual(components(lastMessage(card)).map(component => [component.customId, component.modal ?? null]), [["trivia:q:add", "trivia-add"], ["trivia:q:import", "trivia-import"]]);
    const add = (fields: Record<string, string>) => rig.click("trivia:q:add", { modal: "trivia-add", fields, messageId: rig.lastMessageId(card) });
    assert.equal(reply(await add({ question: "Who founded this server?", answer: "Mochi", wrong: "Bo\nCy" })), "Give three wrong options, or leave them empty.");
    assert.equal(reply(await add({ question: "Who founded this server?", answer: "Mochi", wrong: "Bo\nCy\nMochi" })), "One of the wrong options is the right answer.");
    assert.equal(reply(await add({ question: "Who founded this server?", answer: "Mochi", wrong: "Bo\nCy\nDee", category: "Server history" })), "Added question 1. It plays in Our questions rounds.");
    assert.equal(reply(await add({ question: "Who founded this server?", answer: "Mochi" })), "That question is in your list already (question 1).");
    assert.equal(reply(await add({ question: "What is our mascot?", answer: "A camel" })), "Added question 2. It's asked typed only, since it has no wrong options.");
    const own = await rig.command("trivia play", { category: "own" });
    assert.match(reply(own), /## Trivia with our questions/);
    assert.deepEqual(rig.query<{ qkey: string }>("select qkey from trivia_round_questions order by qkey").map(row => row.qkey), ["q:1", "q:2"]);
    await rig.command("trivia stop");

    // 36: import: the file's lines (as planImport reads them; the rig serves no files, so a real file is unreadable here).
    const plan = planImport("question|answer|wrong|wrong|wrong\nWhat color is our logo?|Orange|Red|Blue|Green\nWho runs events?|Bo;Bobby\nWhat is 2+2?|4|3|5\nWho founded this server?|Mochi\nOur birthday month?|May|June|July|April|Server history", ["Who founded this server?"]);
    assert.equal(plan.reply, "Imported 3 questions. Skipped 2.\nLine 4 has two wrong options, so give three or none.\nLine 5 is in your list already.");
    assert.deepEqual(plan.adding.map(item => [item.question, item.answer, item.also, item.wrong.length, item.category]), [
      ["What color is our logo?", "Orange", [], 3, ""], ["Who runs events?", "Bo", ["Bobby"], 0, ""], ["Our birthday month?", "May", [], 3, "Server history"],
    ]);
    assert.equal(planImport('"Which, of these?",Yes,No,Maybe,Never', []).adding[0]!.question, "Which, of these?");
    assert.equal(reply(await rig.click("trivia:q:import", { modal: "trivia-import", messageId: rig.lastMessageId(card) })), "I couldn't read that file. Use a .txt or .csv file under 1 MB.");

    // 37: two people's reports bench a question in this server; it isn't picked again; the card shows it.
    await startRound(rig, { category: "sci", questions: 3 });
    const reportKey = rig.query<{ qkey: string }>("select qkey from trivia_round_questions where n = 1")[0]!.qkey;
    const end = await rig.command("trivia stop", {}, { user: bo });
    const select = components(lastMessage(end)).find(component => String(component.customId).startsWith("trivia:report:"))!;
    assert.equal(reply(await rig.click(String(select.customId), { values: [reportKey], user: bo })), "Thanks. Staff will see it in `/questions`.");
    assert.equal(reply(await rig.click(String(select.customId), { values: [reportKey], user: cy })), "Thanks. I've taken that question out of this server's rounds until staff look at it.");
    const benchedCard = await rig.command("trivia questions");
    assert.match(reply(benchedCard), /\*\*1 benched\.\*\* People reported them/);
    for (let n = 0; n < 4; n++) {
      await rig.command("trivia play", { category: "sci" }, { user: bo });
      assert.ok(!rig.query<{ qkey: string }>("select qkey from trivia_round_questions").some(row => row.qkey === reportKey));
      await rig.command("trivia stop", {}, { user: bo });
    }
    const view = await rig.click("trivia:q:bench", { values: [reportKey], messageId: rig.lastMessageId(benchedCard) });
    assert.match(textOf(lastMessage(view)), /The answer is \*\*.+\*\*\. Wrong options: .+\.[\s\S]*Reported by 2 people\./);
    assert.match(textOf(lastMessage(await rig.click(`trivia:q:keep:${reportKey}`, { messageId: rig.lastMessageId(benchedCard) }))), /Kept\. It's back in rounds\./);
    // One report from the owner benches at once.
    assert.match(reply(await rig.click(String(select.customId), { values: ["q:2"], user: ada })), /taken that question out/);
    assert.match(textOf(lastMessage(await rig.click("trivia:q:remove:0", { values: ["2"], messageId: rig.lastMessageId(benchedCard) }))), /Removed question 2\./);

    // 38: points: give 500 to Bo (all time and this week), take, reset; amounts and bots checked.
    assert.equal(reply(await rig.command("trivia points", { action: "give", member: IDS.bo, amount: 0 })), "Give an amount from 1 to 100,000.");
    const before = points(rig, IDS.bo);
    assert.match(reply(await rig.command("trivia points", { action: "give", member: IDS.bo, amount: 500 })), new RegExp(`^<@${IDS.bo}> has ${(before + 500).toLocaleString("en-US")} points now \\(\\d[\\d,]* this week\\)\\.$`));
    assert.equal(points(rig, IDS.bo), before + 500);
    assert.ok(rig.query<{ points: number }>("select points from trivia_periods where user_id = ? and period = ?", IDS.bo, periodsAt(Date.now(), "UTC").week)[0]!.points >= 500);
    ok(await rig.command("trivia points", { action: "take", member: IDS.bo, amount: 100_000 }));
    assert.equal(points(rig, IDS.bo), 0);
    assert.equal(reply(await rig.command("trivia points", { action: "reset", member: IDS.bo })), `<@${IDS.bo}>'s trivia points and streaks are reset.`);
    const confirm = await rig.command("trivia points", { action: "reset" });
    assert.match(reply(confirm), /## Reset everyone's trivia points\?[\s\S]*This can't be undone\./);
    assert.match(textOf(lastMessage(await rig.click("trivia:reset-all", { messageId: rig.lastMessageId(confirm) }))), /Trivia points reset for \d+ members\./);
    assert.equal((await rig.command("trivia points", { action: "give", member: IDS.bo, amount: 5 }, { user: bo })).outcome.reason, "refused");
  } finally { rig.close(); }
});

test("the games combo: grouped names, history and no other flags, the hot path, command budgets (scenarios 46, 49, 50)", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["games"], pool);
  try {
    const manifest = rig.version.manifest;
    assert.deepEqual((manifest.commands ?? []).filter(command => command.group).map(command => `${command.group} ${command.name}`).sort(),
      ["count restore", "count stats", "fun coinflip", "fun pick", "fun roll", "fun rolls", "trivia play", "trivia points", "trivia questions", "trivia scores", "trivia stop"]);
    assert.equal(manifest.history, true);
    for (const flag of ["edits", "messages", "moderation", "roles", "channels", "members", "manageChannels"] as const) assert.equal(manifest[flag], undefined, flag);
    // 49: a plain message in a channel with no round and no counting: core's two queries and trivia's one, no Discord call.
    await rig.command("help");
    const plain = await rig.message("hello everyone", { user: bo });
    ok(plain);
    assert.equal(plain.sql.length, 5, plain.sql.join("\n"));
    assert.deepEqual(plain.calls, []);
    // In the combo, copy names grouped commands.
    assert.match(reply(await rig.click("trivia:me", { user: cy })), /`\/trivia play`/);
  } finally { rig.close(); }
});
