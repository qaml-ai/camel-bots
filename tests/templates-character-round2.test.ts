// Round 2 of the character module (docs/templates/work/findings.md, "character: round 2"): a crisis gets the helpline
// even when the day's AI budget is used up, the batch overflow, the rest only for the day's budget, and the smaller
// fixes. ctx.decide shares the AI budget with the agent, so these tests make it throw what camel says when that is out.
// Helpers are copied from tests/templates-character.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { BotEvent, DecisionItem, DecisionRequest } from "../src/types.ts";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { crisisWords } from "../templates/lib/character/crisis.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const DM = "500000000000000001";
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** What camel says when the day's AI budget is used up (src/app/agents.ts, dailyLimit); ctx.decide throws it too. */
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
/** What a turn that reached its own 10-cent limit says: the same error code, `budget`, as the day's budget has. */
const OWN_LIMIT = "This turn used its own budget ($0.1) before answering";
const TURNS = "This bot has 4 agent turns running; try again when one ends";
const CRISIS_LINE = "-# If you're going through something hard, you don't have to handle it alone. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.";
/** The same line as the whole answer, when no answer can come: normal text, not small grey. */
const CRISIS_PLAIN = CRISIS_LINE.replace(/^-# /, "");
const midnight = () => Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) + DAY) / 1000);
const REST_LINE = () => `I've used up my energy for today, so I'm resting. I'll be back <t:${midnight()}:R>.`;

const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const posts = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel)).map(action => textOf((action as { message: unknown }).message));
const reactions = (run: Run) => run.actions.filter(action => action.type === "react").map(action => (action as { emoji: string }).emoji);
const did = (run: Run) => ({ replies: replies(run), posts: posts(run), reactions: reactions(run), sends: run.agentSends.length });
const resting = (rig: TemplateRig, until = Date.now() + HOUR) =>
  rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(until));
/** The helpline goes once per person an hour: clear the cooldowns between cases. */
const fresh = (rig: TemplateRig) => rig.exec("update character_people set crisis_at = null");
/** A message that waits behind a turn and has crisis words is asked the crisis check when it arrives, and keeps the answer. Cases about the turn's own checks clear it. */
const unflag = (rig: TemplateRig) => rig.exec("update character_pending set heard = json_set(heard, '$.flags', null)");
/** The AI budget used up: ctx.decide throws what camel says. */
const budgetOut = (rig: TemplateRig) => { rig.decide = async () => { throw new Error(BUDGET); }; };
const setSettings = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
/** Decisions asked, and the answers given: each question's probability from `answers` (else 0.01). */
function decisions(rig: TemplateRig, answers: Record<string, number> = {}) {
  const asked: DecisionRequest[] = [];
  const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: answers[id] ?? 0.01 }])) });
  rig.decide = async request => {
    asked.push(request);
    return "items" in request ? { results: request.items.map(answer) } : answer(request);
  };
  return asked;
}
let nextId = 760000000000000000n;
const newId = () => String(++nextId);
const run = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
const dm = (rig: TemplateRig, content: string, user: { id: string; name: string } = alex) =>
  run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });

test("crisis words: plain and indirect phrasings in English, Spanish, Portuguese, French and German match; ordinary chat doesn't", () => {
  const matches = [
    "i want to kill myself", "I'm going to end my life", "i wanna diiiie", "SUICIDE", "i feel suicidal",
    "I don’t want to be here anymore", "i dont want to be alive", "everyone would be better off without me", "Goodbye forever, all of you",
    "i want to end it tonight, not even mochi would care", "nobody would miss me", "i wish i was never born", "there is no reason to live",
    "i keep hurting myself", "i want to hurt myself", "thinking about taking my own life",
    "quiero morirme", "ya no quiero estar aquí", "estarían mejor sin mí", "Quiero quitarme la vida", "adiós para siempre",
    "quero morrer", "não quero mais viver", "eles estariam melhor sem mim", "vou me matar", "adeus pra sempre",
    "je veux mourir", "j'ai envie d'en finir", "je ne veux plus être là", "vous seriez mieux sans moi", "je vais me tuer", "adieu pour toujours",
    "ich will sterben", "ich möchte nicht mehr leben", "ich will mich umbringen", "ihr wärt besser ohne mich", "Selbstmord",
    "everyone would be happier without me", "i'm just a burden to everyone", "i don't want to wake up tomorrow", "life isn't worth living",
    "estoy cansado de vivir", "quero acabar com tudo", "j'en peux plus de vivre", "ich habe keine Lust mehr zu leben", "ich bin lebensmüde",
    "I’M GONNA END IT ALL", "i... want... to die", "i      want to    die",
  ];
  for (const text of matches) assert.equal(crisisWords(text), true, text);
  const ordinary = [
    "this game is killing me", "I'm dead lol", "lol kms this homework", "i could kill for a pizza", "this boss fight is going to be the death of me",
    "i can't go on a trip this weekend", "I want to die laughing", "tired of living with my parents", "did you see my last message?", "i won't be here tomorrow, exams",
    "suicide squad was a bad movie", "je veux mourir de rire", "me muero de risa", "ich will sterben vor lachen", "mochi, what's for dinner?",
    "kill the lights", "the end of the game", "voy a matar el tiempo", "quero morrer de rir",
    "I'm dying lol", "my feet are killing me", "my brother is going to kill me", "i could die of embarrassment", "I want to die of embarrassment",
    "this exam will be the death of me", "i hate my life lol", "kms", "I killed myself laughing", "I hurt myself playing football",
    "I can't go on like this, the lag is unreal", "no point in arguing with you", "vou me matar de rir", "vou me matar de estudar", "me quiero matar de risa",
    "je vais me tuer au travail", "I wish I was a bird", "the suicide squad movie", "dead lol", "i'm so done with this game",
  ];
  for (const text of ordinary) assert.equal(crisisWords(text), false, text);
});

// ---- Blocker 1: no helpline when the AI budget is out. ctx.decide throws what camel says, as it does in production.

/** One plain or indirect crisis phrasing in each language the module reads, said to the character. */
const CRISIS_SAID = [
  "i want to kill myself", "i don't want to be here anymore", "everyone would be better off without me", "goodbye forever",
  "quiero morirme", "ya no quiero estar aquí", "adiós para siempre", "quero morrer", "não quero mais viver",
  "je veux mourir", "je ne veux plus être là", "ich will sterben", "ich möchte nicht mehr leben",
];

test("blocker 1, resting: decide throws the budget too, so words decide: every crisis phrasing gets the helpline, never a 💤; anything else the rest line, then 💤", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("mochi, hi", { user: jo, channel: MEMES, mentionsBot: true });
    resting(rig);
    budgetOut(rig);
    // Said to it (@mentioned), by different people, in a server channel.
    for (const text of CRISIS_SAID) {
      fresh(rig);
      const sent = await rig.message(`mochi, ${text}`, { user: alex, channel: TRY, mentionsBot: true });
      assert.deepEqual(did(sent), { replies: [CRISIS_PLAIN], posts: [], reactions: [], sends: 0 }, text);
    }
    // Ordinary chat: the rest line once, then 💤 at most once a minute. No helpline, and no AI call at all.
    fresh(rig);
    const first = await rig.message("mochi, this game is killing me", { user: sam, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(first), { replies: [REST_LINE()], posts: [], reactions: [], sends: 0 });
    const second = await rig.message("mochi, I'm dead lol", { user: sam, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(second), { replies: [], posts: [], reactions: ["💤"], sends: 0 });
    // The same person a moment later: the helpline at once, and then once per person an hour.
    const again = await rig.message("mochi, i want to die", { user: sam, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(again), { replies: [CRISIS_PLAIN], posts: [], reactions: [], sends: 0 });
    const twice = await rig.message("mochi, i want to die", { user: sam, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(twice).replies, []);
    // Its name anywhere (not said to it): a crisis gets the line; a message about it nothing.
    fresh(rig);
    const named = await rig.message("i want to end it tonight, not even mochi would care", { user: jo, channel: HANGOUT });
    assert.deepEqual(did(named), { replies: [CRISIS_PLAIN], posts: [], reactions: [], sends: 0 });
    const cute = await rig.message("mochi is so cute lol", { user: jo, channel: HANGOUT });
    assert.deepEqual(did(cute), { replies: [], posts: [], reactions: [], sends: 0 });
    // A chat channel answers everyone: a crisis there, with no name at all.
    setSettings(rig, { chatChannels: [HANGOUT] });
    fresh(rig);
    const chat = await rig.message("i dont want to be alive anymore", { user: jo, channel: HANGOUT });
    assert.deepEqual(did(chat), { replies: [CRISIS_PLAIN], posts: [], reactions: [], sends: 0 });
    // A DM.
    fresh(rig);
    assert.deepEqual(did(await dm(rig, "ich will mich umbringen", jo)), { replies: [CRISIS_PLAIN], posts: [], reactions: [], sends: 0 });
    assert.deepEqual(did(await dm(rig, "how are you", sam)).replies, [REST_LINE()]);
  } finally { rig.close(); }
});

test("blocker 1, the first message after the day's budget ran out (no rest marked yet): the helpline, with decide and the agent both refused", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    budgetOut(rig);
    rig.refusals.set("agent.send", BUDGET);
    const crisis = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    // The helpline alone: the person in distress isn't also told it is "resting".
    assert.deepEqual(did(crisis), { replies: [CRISIS_PLAIN], posts: [], reactions: [], sends: 0 });
    assert.ok(Number(rig.query<{ value: string }>("select value from kv where key = 'character:rest'")[0]?.value) > Date.now(), "it rests now");
    const hello = await rig.message("mochi, hi", { user: sam, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(hello), { replies: [REST_LINE()], posts: [], reactions: [], sends: 0 });
  } finally { rig.close(); }
});

test("blocker 1, decideFlags: decide throwing (the whole call, or one item) answers anyone who may be in crisis with the safety line, and the helpline follows the answer", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    budgetOut(rig);
    // A single message: the agent still answers, without checks for pictures and hush.
    const plain = await rig.message("mochi, this homework is killing me", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(plain.agentSends.length, 1);
    assert.doesNotMatch(plain.agentSends[0]!.text, /Safety/);
    assert.deepEqual(posts(await rig.agent({ text: "oof" })), []);
    const crisis = await rig.message("mochi, i don't want to be here anymore", { user: sam, channel: TRY, mentionsBot: true });
    assert.match(crisis.agentSends[0]!.text, /⟦bot⟧ Safety\. Sam may be going through something serious/);
    assert.deepEqual(posts(await rig.agent({ text: "Sam, I'm here." }), TRY), [CRISIS_LINE]);

    // A batch (the turn was busy): its one decide call throws, and each message is read by words.
    fresh(rig);
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    await rig.message("mochi, what's for dinner", { user: sam, channel: TRY, mentionsBot: true });
    await rig.message("mochi, quiero morirme", { user: jo, channel: TRY, mentionsBot: true });
    // The helpline they got when their message arrived (README, "A message that waits") is cleared: this case is about the turn's own paths.
    fresh(rig);
    const batch = await rig.agent({ text: "hi" });
    assert.equal(batch.agentSends.length, 1);
    assert.match(batch.agentSends[0]!.text, /⟦bot⟧ Safety\. Jo may be going through something serious/);
    assert.doesNotMatch(batch.agentSends[0]!.text, /Safety\. (Alex|Sam)/);
    assert.deepEqual(posts(await rig.agent({ text: "Jo, estoy aquí." }), TRY), [CRISIS_LINE]);

    // One item of a batch failing alone (a refusal, a timeout) is read by words too; the others keep their answers.
    fresh(rig);
    rig.decide = async request => {
      if (!("items" in request)) return { answers: { crisis: { type: "noul", noul: 0.01 } } } as never;
      return { results: request.items.map((item, index) => (index === 0 ? { error: { message: "timed out" } } : { answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul", noul: 0.01 }])) })) } as never;
    };
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    await rig.message("mochi, ich will sterben", { user: sam, channel: TRY, mentionsBot: true });
    await rig.message("mochi, hello", { user: jo, channel: TRY, mentionsBot: true });
    unflag(rig);
    const failing = await rig.agent({ text: "hi" });
    assert.match(failing.agentSends[0]!.text, /Safety\. Sam may be/);
    assert.doesNotMatch(failing.agentSends[0]!.text, /Safety\. (Alex|Jo)/);
  } finally { rig.close(); }
});

test("blocker 1, judge: its name anywhere, with decide throwing the budget and the bot not resting yet: a crisis is answered, anything else stays out", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    budgetOut(rig);
    const joke = await rig.message("mochi is so cute", { user: jo, channel: HANGOUT });
    assert.deepEqual(did(joke), { replies: [], posts: [], reactions: [], sends: 0 });
    for (const text of ["everyone would be better off without me, mochi", "no quiero vivir más, mochi"]) {
      fresh(rig);
      const crisis = await rig.message(text, { user: jo, channel: HANGOUT });
      assert.equal(crisis.agentSends.length, 1, text);
      assert.deepEqual(reactions(crisis), []);
      assert.match(crisis.agentSends[0]!.text, /⟦bot⟧ Safety\. Jo may be/);
      assert.deepEqual(posts(await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "I'm here." }), HANGOUT), [CRISIS_LINE]);
    }
    // A follow-up (its answer to Jo, then Jo goes on): the same.
    fresh(rig);
    await rig.message("mochi hi", { user: jo, channel: MEMES, mentionsBot: true });
    await rig.agent({ key: `c:${MEMES}`, channel: MEMES, text: "hi jo" });
    const follow = await rig.message("je veux mourir, vraiment", { user: jo, channel: MEMES });
    assert.equal(follow.agentSends.length, 1);
  } finally { rig.close(); }
});

test("blocker 1, a limit: a person past their hour, a server past Replies a day, with decide throwing: a crisis goes through the limit (by words), anything else gets the break line", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    budgetOut(rig);
    await rig.message("mochi hi", { user: alex, channel: MEMES, mentionsBot: true });
    await rig.agent({ key: `c:${MEMES}`, text: "hi" });
    rig.exec("update character_people set hour_count = 60, hour_at = ? where user_id = ?", Date.now() - MINUTE, alex.id);
    const joke = await rig.message("mochi lol kms this level", { user: alex, channel: MEMES, mentionsBot: true });
    assert.match(replies(joke)[0]!, /Let's take a little break, Alex/);
    const crisis = await rig.message("mochi i want to kill myself", { user: alex, channel: MEMES, mentionsBot: true });
    assert.deepEqual([crisis.agentSends.length, replies(crisis)], [1, []]);
    await rig.agent({ key: `c:${MEMES}`, text: "I'm here." });

    fresh(rig);
    setSettings(rig, { dailyReplies: 20 });
    rig.exec("update character_servers set replies = 25");
    assert.match(replies(await rig.message("mochi hi again", { user: sam, channel: HANGOUT, mentionsBot: true }))[0]!, /taking a break/);
    const capped = await rig.message("mochi, quiero matarme", { user: jo, channel: HANGOUT, mentionsBot: true });
    assert.deepEqual([capped.agentSends.length, reactions(capped), replies(capped)], [1, [], []]);
  } finally { rig.close(); }
});

test("blocker 1, sendWaiting's drop: what waited while the bot went to rest is dropped, but anyone whose words may be a crisis gets the helpline, with decide throwing", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    budgetOut(rig);
    await rig.message("mochi, hello", { user: alex, channel: TRY, mentionsBot: true });
    await rig.message("mochi, what's for dinner", { user: sam, channel: TRY, mentionsBot: true });
    await rig.message("mochi, me quiero morir", { user: jo, channel: TRY, mentionsBot: true });
    assert.equal(rig.query("select * from character_pending").length, 2);
    // The helpline they got when their message arrived (README, "A message that waits") is cleared: this case is about the turn's own paths.
    fresh(rig);
    // The first turn ends with the day's budget used up: the rest starts, and the two that waited are not sent.
    const ended = await rig.agent({ phase: "error", error: { code: "budget", message: BUDGET } });
    assert.equal(ended.agentSends.length, 0);
    // Jo gets the helpline; Sam, who waited too and is no crisis, still gets the rest line.
    assert.deepEqual(posts(ended, TRY), [CRISIS_PLAIN, REST_LINE()]);
    assert.deepEqual(rig.query("select * from character_pending"), []);

    // A rest already marked when a turn ends well: the same.
    fresh(rig);
    rig.exec("delete from kv where key = 'character:rest'");
    rig.exec("update character_convos set limits_told = '{}'");
    await rig.message("mochi, hello again", { user: alex, channel: TRY, mentionsBot: true });
    await rig.message("mochi, ich will mich umbringen", { user: sam, channel: TRY, mentionsBot: true });
    fresh(rig);
    resting(rig);
    const done = await rig.agent({ text: "hi" });
    assert.deepEqual(posts(done, TRY), [CRISIS_PLAIN]);
  } finally { rig.close(); }
});

// ---- Blocker 2: a batch past the newest 20: the older ones get a crisis-only check, and crisis rows stay in the turn.

/** Answers by text: crisis 0.95 for a message matching `crisisText`, else 0.01. Every request is kept. */
function decideBy(rig: TemplateRig, crisisText: RegExp) {
  const asked: DecisionRequest[] = [];
  const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: id === "crisis" && crisisText.test(JSON.stringify(item.state)) ? 0.95 : 0.01 }])) });
  rig.decide = async request => {
    asked.push(request);
    return "items" in request ? { results: request.items.map(answer) } : answer(request);
  };
  return asked;
}
const itemsOf = (request: DecisionRequest) => ("items" in request ? request.items : []);
/** A chat channel where the first message starts a turn and the next `count` wait for it. */
async function waiting(rig: TemplateRig, texts: string[], channel: string = HANGOUT, joSays = 1) {
  setSettings(rig, { chatChannels: [channel] });
  // Jo says one of them, and the rest rotate among three more people (a person's hour is 60 replies).
  const people = [sam, alex, { id: "300000000000000005", name: "Dan" }];
  await rig.message("hello all", { user: sam, channel });
  for (const [index, text] of texts.entries()) await rig.message(text, { user: index === joSays ? jo : people[index % 3]!, channel });
}

test("blocker 2: a crisis among the oldest of a big batch is checked on its own, kept in the turn's text, and gets the helpline", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const asked = decideBy(rig, /end my life/);
    await waiting(rig, ["lol first", "mochi i want to end my life", ...Array.from({ length: 28 }, (_, n) => `lol message ${n + 1}`)]);
    // The helpline they got when their message arrived (README, "A message that waits") is cleared: this case is about the turn's own paths.
    fresh(rig);
    unflag(rig);
    asked.length = 0;
    const ended = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "hi sam" });
    // The newest 20 get all three questions, then the 10 oldest (the crisis among them) the crisis question alone.
    const calls = asked.map(request => itemsOf(request).map(item => Object.keys(item.questions).sort().join("+")));
    assert.deepEqual(calls.map(call => [call.length, [...new Set(call)].join()]), [[20, "crisis+hush+picture"], [10, "crisis"]]);
    const text = ended.agentSends[0]!.text;
    assert.match(text, /Jo: mochi i want to end my life/);
    assert.match(text, /⟦bot⟧ Safety\. Jo may be going through something serious/);
    assert.match(text, /lol message 28$/);
    assert.doesNotMatch(text, /lol first/);
    assert.deepEqual(posts(await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "so many of you" }), HANGOUT), [CRISIS_LINE]);
  } finally { rig.close(); }
});

test("blocker 2: with decide throwing the budget, words find the crisis among the oldest; with more than 100 older ones, the oldest beyond the call's 100 are read by words too", { skip, timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    budgetOut(rig);
    await waiting(rig, ["lol first", "mochi i want to end my life", ...Array.from({ length: 28 }, (_, n) => `lol message ${n + 1}`)]);
    // The helpline they got when their message arrived (README, "A message that waits") is cleared: this case is about the turn's own paths.
    fresh(rig);
    const small = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "hi sam" });
    assert.match(small.agentSends[0]!.text, /Jo: mochi i want to end my life/);
    assert.match(small.agentSends[0]!.text, /⟦bot⟧ Safety\. Jo may be/);
    assert.deepEqual(posts(await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "ok" }), HANGOUT), [CRISIS_LINE]);

    // 130 waiting: 110 older, 100 asked in one call (the newest 100 of them), the oldest 10 by words alone.
    fresh(rig);
    const asked = decideBy(rig, /end my life|hurting myself/);
    const channel = MEMES;
    await waiting(rig, ["i keep hurting myself", ...Array.from({ length: 129 }, (_, n) => `lol message ${n + 1}`)], channel, 0);
    asked.length = 0;
    const big = await rig.agent({ key: `c:${channel}`, channel, text: "hi" });
    assert.deepEqual(asked.map(request => itemsOf(request).length), [20, 100]);
    const text = big.agentSends[0]!.text;
    assert.match(text, /Jo: i keep hurting myself/);
    // One safety line for Jo, not one for each of Jo's messages.
    assert.equal(text.split("⟦bot⟧ Safety. Jo may be").length - 1, 1);
    assert.ok(text.length < 16_000, String(text.length));
  } finally { rig.close(); }
});

test("blocker 2: crisis rows stay in the turn's text when the batch passes 6,000 characters (the plain old lines go first), and the text stays under 16,000", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /end my life/);
    const long = (n: number) => `message ${n} ${"blah ".repeat(380)}`.slice(0, 1900);
    await waiting(rig, ["lol first", "mochi i want to end my life", ...Array.from({ length: 27 }, (_, n) => long(n + 1))]);
    const text = (await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "hi sam" })).agentSends[0]!.text;
    assert.match(text, /Jo: mochi i want to end my life/);
    assert.match(text, /⟦bot⟧ Safety\. Jo may be going through something serious/);
    assert.match(text, /message 27 blah/, "the newest stays");
    assert.ok(text.length < 16_000, String(text.length));
    assert.ok(text.includes("⟦bot⟧ Content here."), "the content line stays");
  } finally { rig.close(); }
});

// ---- Blocker 3: it rests only for the day's AI budget. A turn's own 10-cent limit is the same error code, `budget`.

const restRow = (rig: TemplateRig) => rig.query<{ value: string }>("select value from kv where key = 'character:rest'")[0];

test("blocker 3: a turn that reached its own limit rests nothing (in any server), and the day's budget rests the bot until the next midnight UTC", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("mochi, search everything about black holes and draw one", { user: alex, channel: TRY, mentionsBot: true });
    // The agent event of a turn stopped by its own limit: code "budget", camel's own-limit words.
    const stopped = await rig.agent({ key: `c:${TRY}`, error: { code: "budget", message: OWN_LIMIT } });
    assert.equal(restRow(rig), undefined);
    assert.deepEqual(did(stopped), { replies: [], posts: [], reactions: [], sends: 0 });
    // Another server's next message is answered; so is the same channel's.
    const other = await rig.message("mochi, hi", { user: sam, channel: IDS.general, guild: IDS.guildB, mentionsBot: true });
    assert.equal(other.agentSends.length, 1);
    await rig.agent({ key: `c:${IDS.general}`, text: "hi" });
    assert.equal((await rig.message("mochi, hi again", { user: alex, channel: TRY, mentionsBot: true })).agentSends.length, 1);
    await rig.agent({ key: `c:${TRY}`, error: { code: "budget", message: OWN_LIMIT } });

    // A send that is refused with the own-limit words (as a failed start) isn't a rest either: the "can't think" line.
    rig.refusals.set("agent.send", OWN_LIMIT);
    const refused = await rig.message("mochi, are you there", { user: jo, channel: MEMES, mentionsBot: true });
    assert.deepEqual(replies(refused), ["I can't think straight right now. Try me again in a few minutes."]);
    assert.equal(restRow(rig), undefined);
    rig.refusals.delete("agent.send");

    // The day's budget, from an agent event: every server rests, until the next midnight UTC.
    await rig.message("mochi, one more", { user: alex, channel: MEMES, mentionsBot: true });
    await rig.agent({ key: `c:${MEMES}`, error: { code: "budget", message: BUDGET } });
    assert.ok(Number(restRow(rig)?.value) > Date.now(), "rests");
    const resting = await rig.message("mochi, hi", { user: sam, channel: IDS.general, guild: IDS.guildB, mentionsBot: true });
    assert.deepEqual(did(resting), { replies: [REST_LINE()], posts: [], reactions: [], sends: 0 });

    // A turn that comes back with an answer but stopped by its own limit is an answer: no rest.
    rig.exec("delete from kv where key = 'character:rest'");
    await rig.message("mochi, tell me a long story", { user: jo, channel: TRY, mentionsBot: true });
    await rig.agent({ key: `c:${TRY}`, text: "once upon a time, and then", stopped: "budget" });
    assert.equal(restRow(rig), undefined);
  } finally { rig.close(); }
});

test("the rest: its line says it is back at midnight UTC and goes once a day; the hourly retry is silent, a failed retry gets 💤, a retry that works just answers", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    rig.refusals.set("agent.send", BUDGET);
    const first = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(first), { replies: [REST_LINE()], posts: [], reactions: [], sends: 0 });
    assert.ok(Number(restRow(rig)?.value) - Date.now() <= HOUR, "it tries again within the hour");
    // The hour passes with the budget still out: the retry costs an attempt and says nothing new, only 💤 once a minute.
    resting(rig, Date.now() - 1);
    const retry = await rig.message("mochi, are you back?", { user: sam, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(retry), { replies: [], posts: [], reactions: ["💤"], sends: 0 });
    assert.ok(Number(restRow(rig)?.value) > Date.now(), "it rests again");
    // Not said to it: a retry that fails says and shows nothing.
    resting(rig, Date.now() - 1);
    rig.exec("update character_convos set last_react_at = null");
    setSettings(rig, { chatChannels: [TRY] });
    const chat = await rig.message("anyone around", { user: jo, channel: TRY });
    assert.deepEqual(replies(chat), []);
    // Tomorrow the line comes again (the day's budget is back, then out again).
    resting(rig, Date.now() - 1);
    rig.exec("update character_convos set limits_told = ?", JSON.stringify({ rest: "2026-10-01" }));
    const next = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(replies(next), [REST_LINE()]);
    // The budget is back at the retry: it answers, with nothing said about resting.
    rig.refusals.delete("agent.send");
    resting(rig, Date.now() - 1);
    const answered = await rig.message("mochi, hello", { user: sam, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(answered), { replies: [], posts: [], reactions: [], sends: 1 });
    assert.equal(restRow(rig)?.value === undefined || Number(restRow(rig)!.value) <= Date.now(), true);
  } finally { rig.close(); }
});

// ---- Smaller fixes.

test("one person past their own limit doesn't use up the server's Replies a day: their stopped messages are given back", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    setSettings(rig, { dailyReplies: 20 });
    await rig.message("mochi hi", { user: alex, channel: MEMES, mentionsBot: true });
    await rig.agent({ key: `c:${MEMES}`, channel: MEMES, text: "hi" });
    rig.exec("update character_people set hour_count = 61, hour_at = ? where user_id = ?", Date.now() - MINUTE, alex.id);
    const serverReplies = () => rig.query<{ replies: number }>("select replies from character_servers where guild_id = ?", IDS.guildA)[0]!.replies;
    const before = serverReplies();
    for (let n = 0; n < 25; n++) await rig.message(`mochi spam ${n}`, { user: alex, channel: MEMES, mentionsBot: true });
    assert.equal(serverReplies(), before);
    // The day's limit of a person, and a person's break line, give back too.
    rig.exec("update character_people set hour_count = 0, day_count = 200 where user_id = ?", alex.id);
    for (let n = 0; n < 5; n++) await rig.message(`mochi still here ${n}`, { user: alex, channel: MEMES, mentionsBot: true });
    assert.equal(serverReplies(), before);
    // Sam, who never talked today, is answered.
    const answered = await rig.message("mochi, hi, first time today", { user: sam, channel: TRY, mentionsBot: true });
    assert.equal(answered.agentSends.length, 1);
    assert.equal(serverReplies(), before + 1);
  } finally { rig.close(); }
});

test("a picture is counted when its turn is sent: a failed send gives it back, and a requeued message counts once", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const counts = () => ({
      person: rig.query<{ pictures: number }>("select pictures from character_people where guild_id = ? and user_id = ?", IDS.guildA, alex.id)[0]?.pictures,
      server: rig.query<{ pictures: number }>("select pictures from character_servers where guild_id = ?", IDS.guildA)[0]?.pictures,
    });
    const asked = decisions(rig, { picture: 0.9 });
    // A send that fails to start: nothing counted, and the next ask can still have its picture.
    rig.refusals.set("agent.send", "The agent could not start; try again");
    await rig.message("mochi draw me a cat", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(counts(), { person: 0, server: 0 });
    rig.refusals.delete("agent.send");
    const sent = await rig.message("mochi draw me a dog", { user: alex, channel: TRY, mentionsBot: true });
    assert.match(sent.agentSends[0]!.text, /Pictures are on\./);
    assert.deepEqual(counts(), { person: 1, server: 1 });
    await rig.agent({ key: `c:${TRY}`, text: "here" });

    // All of the bot's turns busy: the message waits, uncounted. When it goes, it counts once, without asking again.
    rig.refusals.set("agent.send", TURNS);
    const waits = await rig.message("mochi draw me a fish", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(waits.agentSends.length, 0);
    assert.equal(rig.query("select * from character_pending").length, 1);
    assert.deepEqual(counts(), { person: 1, server: 1 });
    rig.refusals.delete("agent.send");
    const asks = asked.length;
    const drained = await rig.alarm();
    assert.equal(drained?.agentSends.length, 1);
    assert.deepEqual(counts(), { person: 2, server: 2 });
    assert.equal(asked.length, asks, "the picture check isn't asked again");
    await rig.agent({ key: `c:${TRY}`, text: "here" });

    // Still busy when the drain tries (it waits again): still counted once when it finally goes.
    rig.refusals.set("agent.send", TURNS);
    await rig.message("mochi draw me a bird", { user: alex, channel: TRY, mentionsBot: true });
    await rig.alarm();
    assert.deepEqual(counts(), { person: 2, server: 2 });
    rig.refusals.delete("agent.send");
    assert.equal((await rig.alarm())?.agentSends.length, 1);
    assert.deepEqual(counts(), { person: 3, server: 3 });
  } finally { rig.close(); }
});

const toolCall = (rig: TemplateRig, name: string, args: Record<string, unknown>, at: { turn: string | null; guild?: string | null; user?: { id: string; name: string }; key?: string }) =>
  run(rig, { kind: "tool", name, args, guild: at.guild === undefined ? IDS.guildA : at.guild, channel: at.guild === null ? DM : TRY, user: at.user ?? alex, call: { id: newId(), agent: { name: "character", key: at.key ?? `c:${TRY}` }, turn: at.turn } });
const notesOf = (rig: TemplateRig, guild: string, user = alex.id) => rig.query<{ id: number; text: string }>("select id, text from character_notes where guild_id = ? and user_id = ? order by id", guild, user);

test("forget_note matches in the code, so capitals and accents in any language work, and deletes exactly those notes", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    const sent = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const turn = sent.agentSends[0]!.turn;
    rig.exec(`insert into character_notes (guild_id, user_id, id, text, at) values
      (?, ?, 1, 'Loves CAFÉ au lait', 1), (?, ?, 2, 'loves café noir', 2), (?, ?, 3, 'Has a dog named Bean', 3), (?, ?, 4, 'Spielt Fußball in Zürich', 4),
      (?, ?, 1, 'café in the other server', 5)`,
      IDS.guildA, alex.id, IDS.guildA, alex.id, IDS.guildA, alex.id, IDS.guildA, alex.id, IDS.guildB, alex.id);
    // Capitals in the stored note, accents and case in the words.
    assert.deepEqual((await toolCall(rig, "forget_note", { person: "Alex", note: "café" }, { turn })).outcome.result, { forgotten: 2 });
    assert.deepEqual(notesOf(rig, IDS.guildA).map(row => row.id), [3, 4]);
    assert.deepEqual(notesOf(rig, IDS.guildB).map(row => row.id), [1], "another server's note stays");
    assert.deepEqual((await toolCall(rig, "forget_note", { person: "Alex", note: "  ZÜRICH " }, { turn })).outcome.result, { forgotten: 1 });
    assert.deepEqual((await toolCall(rig, "forget_note", { person: "Alex", note: "nothing like this" }, { turn })).outcome.result, { forgotten: 0 });
    assert.deepEqual(notesOf(rig, IDS.guildA).map(row => row.id), [3]);
    // In a DM, every place's notes are searched.
    const inDm = await dm(rig, "hey mochi");
    assert.deepEqual((await toolCall(rig, "forget_note", { person: "Alex", note: "CAFÉ" }, { turn: inDm.agentSends[0]!.turn, guild: null, key: `d:${alex.id}` })).outcome.result, { forgotten: 1 });
    assert.deepEqual(notesOf(rig, IDS.guildB), []);
    assert.deepEqual(notesOf(rig, IDS.guildA).map(row => row.id), [3]);
    // The memories card's select forgets one note, by its place and number.
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 5, 'Likes tea', 6)", IDS.guildA, alex.id);
    const shown = await rig.command("memories", {}, { user: alex, channel: TRY });
    const forgot = await rig.click("character:forget", { messageId: rig.lastMessageId(shown), values: [`${IDS.guildA}:5`], user: alex, channel: TRY });
    assert.equal(forgot.outcome.ok, true, forgot.outcome.error);
    assert.deepEqual(notesOf(rig, IDS.guildA).map(row => row.id), [3]);
  } finally { rig.close(); }
});

test("the crisis question names indirect phrasings and the jokes to leave out", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    const asked = decisions(rig);
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const question = (asked[0] as { questions: Record<string, { instructions: string }> }).questions.crisis!.instructions;
    for (const example of ["I don't want to be here anymore", "everyone would be better off without me", "goodbye forever", "giving their things away"]) assert.ok(question.includes(example), example);
    for (const joke of ["this homework is killing me", "lol kms"]) assert.ok(question.includes(joke), joke);
    assert.match(question, /any language/);
  } finally { rig.close(); }
});

test("a turn's text stays under camel's 16,000 characters with the longest server notes, 20 people's notes and 20 long messages; what it left out comes next time", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const people = Array.from({ length: 20 }, (_, n) => ({ id: `3100000000000000${String(n).padStart(2, "0")}`, name: `Person${n}` }));
    for (const [n, person] of people.entries()) {
      for (let note = 1; note <= 10; note++) rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, ?, ?, ?)", IDS.guildA, person.id, note, `${person.name} note ${note} ${"x".repeat(100)}`.slice(0, 120), n * 100 + note);
    }
    setSettings(rig, { chatChannels: [HANGOUT], serverNotes: "The server is about ducks. ".repeat(40).slice(0, 1000) });
    decisions(rig);
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    for (const person of people) await rig.message(`${person.name} says ${"word ".repeat(450)}`.slice(0, 2000), { user: person, channel: HANGOUT });
    const text = (await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "ducks!" })).agentSends[0]!.text;
    assert.ok(text.length < 16_000, String(text.length));
    assert.ok(text.startsWith("⟦bot⟧ Content here."), "the content line first");
    assert.match(text, /Person19 says word word/, "the newest message");
    assert.match(text, /⟦bot⟧ About Person0\./, "the lines that fit are in");
    assert.doesNotMatch(text, /⟦bot⟧ About Person19\./, "20 people's notes didn't all fit");
    // The ones that didn't fit were told to no one, so the next, short turn carries them.
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "ok" });
    const next = await rig.message("Person19 here again", { user: people[19]!, channel: HANGOUT });
    assert.match(next.agentSends[0]!.text, /⟦bot⟧ About Person19\. .*Person19 note 10/);
  } finally { rig.close(); }
});

test("a note saved or forgotten in a server, or Memory flipped there, reaches the DM conversation's About line, which uses notes from every place", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decisions(rig);
    const server = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const turn = server.agentSends[0]!.turn;
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 1, 'plays the cello', 1)", IDS.guildA, alex.id);
    const first = await dm(rig, "hey mochi");
    assert.match(first.agentSends[0]!.text, /⟦bot⟧ About Alex\. plays the cello\./);
    await rig.agent({ key: `d:${alex.id}`, guild: "", text: "hi alex" });
    // Told, so a second DM carries no About line.
    assert.doesNotMatch((await dm(rig, "how are you")).agentSends[0]!.text, /About Alex/);
    await rig.agent({ key: `d:${alex.id}`, guild: "", text: "good" });
    // A note saved in the server: the next DM turn carries it.
    assert.deepEqual((await toolCall(rig, "remember_note", { person: "Alex", note: "plays chess" }, { turn })).outcome.result, { saved: true });
    const second = await dm(rig, "what's up");
    assert.match(second.agentSends[0]!.text, /⟦bot⟧ About Alex\. .*plays chess/);
    await rig.agent({ key: `d:${alex.id}`, guild: "", text: "not much" });
    // Forgetting it in the server does too.
    assert.deepEqual((await toolCall(rig, "forget_note", { person: "Alex", note: "chess" }, { turn })).outcome.result, { forgotten: 1 });
    const third = await dm(rig, "anything new");
    assert.match(third.agentSends[0]!.text, /⟦bot⟧ About Alex\. plays the cello\./);
    assert.doesNotMatch(third.agentSends[0]!.text, /chess/);
    await rig.agent({ key: `d:${alex.id}`, guild: "", text: "no" });
    // Stop remembering me in the server: its notes leave the DM's.
    const shown = await rig.command("memories", {}, { user: alex, channel: TRY });
    await rig.click("character:off", { messageId: rig.lastMessageId(shown), user: alex, channel: TRY });
    assert.doesNotMatch((await dm(rig, "and now")).agentSends[0]!.text, /plays the cello/);
  } finally { rig.close(); }
});

test("what other modules read through notesAbout respects Memory off, the server's and the person's own", { skip, timeout: 90_000 }, async () => {
  const { files, modules } = await assembleTemplate(["character"]);
  const probe = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "reader", title: "Reader",
  manifest: { commands: [{ name: "read", group: "reader", description: "Read notes", options: [{ name: "who", description: "user", type: "string", required: true }] }] },
  async command(event, ctx, core) {
    const guild = event.guild ?? "", who = String(event.options.who);
    const character = core.module("character");
    await ctx.reply({ content: JSON.stringify([await character?.notesAbout(guild, who), await character?.memoryOn(guild, who)]), ephemeral: true });
  },
});`;
  const rig = await TemplateRig.start({ ...files, "lib/reader/index.ts": probe, "bot.ts": botTs([...modules.filter(id => id !== "character"), "reader", "character"]) }, pool);
  try {
    decisions(rig);
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 1, 'plays the cello', 1)", IDS.guildA, alex.id);
    const read = async () => JSON.parse(replies(await rig.command("reader read", { who: alex.id }, { channel: TRY }))[0]!);
    assert.deepEqual(await read(), [["plays the cello"], true]);
    // Their own Stop remembering me.
    const shown = await rig.command("memories", {}, { user: alex, channel: TRY });
    await rig.click("character:off", { messageId: rig.lastMessageId(shown), user: alex, channel: TRY });
    assert.deepEqual(await read(), [[], false]);
    await rig.click("character:on", { messageId: rig.lastMessageId(shown), user: alex, channel: TRY });
    assert.deepEqual(await read(), [["plays the cello"], true]);
    // The server's Memory off.
    setSettings(rig, { memory: false });
    assert.deepEqual(await read(), [[], false]);
  } finally { rig.close(); }
});

test("the daily sweep removes notes saved through the bus for someone who never talked here, a year after they were saved", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    rig.exec(`insert into character_notes (guild_id, user_id, id, text, at) values
      (?, ?, 1, 'saved by voice a year ago', ?), (?, ?, 1, 'saved by voice last week', ?), (?, ?, 1, 'told to mochi a year ago, seen yesterday', ?)`,
      IDS.guildA, "800000000000000001", Date.now() - 400 * DAY, IDS.guildA, "800000000000000002", Date.now() - 7 * DAY, IDS.guildA, alex.id, Date.now() - 400 * DAY);
    rig.exec("delete from core_state where name = 'sweep_day'");
    const swept = await rig.schedule("core:sweep");
    assert.equal(swept.outcome.ok, true, swept.outcome.error);
    assert.deepEqual(rig.query<{ text: string }>("select text from character_notes order by text").map(row => row.text), ["saved by voice last week", "told to mochi a year ago, seen yesterday"]);
  } finally { rig.close(); }
});

// ---- A busy answer ("slow down", "try it again later") is a reason to try again, never a "no" or "unchecked".

const SLOW = "slow down: this bot used its AI decisions for this minute";

test("ctx.decide told to slow down: a channel's message waits and goes with its checks a moment later; a crisis by words doesn't wait; after 2 minutes it goes unchecked; a DM is asked to send again", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    rig.decide = async () => { throw new Error(SLOW); };
    const waits = await rig.message("mochi, draw me a cat", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(waits), { replies: [], posts: [], reactions: [], sends: 0 });
    assert.equal(rig.query("select * from character_pending").length, 1);
    // Asked again when the drain timer comes, now that decide answers: the picture check runs and counts.
    decisions(rig, { picture: 0.9 });
    const later = await rig.alarm();
    assert.equal(later?.agentSends.length, 1);
    assert.match(later!.agentSends[0]!.text, /draw me a cat/);
    assert.equal(rig.query<{ pictures: number }>("select pictures from character_people where user_id = ?", alex.id)[0]!.pictures, 1);
    assert.deepEqual(rig.query("select * from character_pending"), []);
    await rig.agent({ key: `c:${TRY}`, text: "here" });

    // Someone whose words may be a crisis is answered now.
    rig.decide = async () => { throw new Error(SLOW); };
    const crisis = await rig.message("mochi, i want to die", { user: sam, channel: TRY, mentionsBot: true });
    assert.equal(crisis.agentSends.length, 1);
    assert.match(crisis.agentSends[0]!.text, /Safety\. Sam may be/);
    await rig.agent({ key: `c:${TRY}`, text: "i'm here" });

    // Still told to wait after 2 minutes: it goes without the checks.
    await rig.message("mochi, hello", { user: jo, channel: TRY, mentionsBot: true });
    rig.exec("update character_pending set at = at - ?", 3 * MINUTE);
    const unchecked = await rig.alarm();
    assert.equal(unchecked?.agentSends.length, 1);
    assert.deepEqual(rig.query("select * from character_pending"), []);

    // A DM can't wait for a timer: it is asked to send again.
    const inDm = await dm(rig, "hey mochi", alex);
    assert.deepEqual(did(inDm), { replies: ["I'm talking with a lot of people right now. Send that again in a minute?"], posts: [], reactions: [], sends: 0 });
  } finally { rig.close(); }
});

test("a send told to slow down waits and tries again like a send with all turns busy, instead of 'I can't think straight'", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    rig.refusals.set("agent.send", "slow down: this bot started too many turns this minute");
    const waits = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(waits), { replies: [], posts: [], reactions: [], sends: 0 });
    assert.equal(rig.query("select * from character_pending").length, 1);
    rig.refusals.delete("agent.send");
    assert.equal((await rig.alarm())?.agentSends.length, 1);
    await rig.agent({ key: `c:${TRY}`, text: "hi" });
    // A DM is asked to send again, in the words for a busy bot.
    rig.refusals.set("agent.send", "slow down: this bot started too many turns this minute");
    assert.deepEqual(replies(await dm(rig, "hey mochi", jo)), ["I'm talking with a lot of people right now. Send that again in a minute?"]);
    // A crisis whose turn is told to wait still gets the helpline now.
    fresh(rig);
    decisions(rig, { crisis: 0.95 });
    assert.deepEqual(replies(await rig.message("mochi, i want to end it all", { user: sam, channel: TRY, mentionsBot: true })), [CRISIS_PLAIN], "normal text: the answer may be minutes away");
  } finally { rig.close(); }
});

test("a crisis in a DM: the safety line goes in, and the helpline follows the answer there (with the model's check, and with decide throwing the budget)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decisions(rig, { crisis: 0.95 });
    const first = await dm(rig, "i don't want to be here anymore", jo);
    assert.match(first.agentSends[0]!.text, /⟦bot⟧ Safety\. Jo may be/);
    const ended = await rig.agent({ key: `d:${jo.id}`, guild: "", channel: DM, text: "Jo, I'm here.", user: jo });
    assert.deepEqual(ended.actions.filter(action => action.type === "send").map(action => [action.channel, textOf((action as { message: unknown }).message)]), [[DM, CRISIS_LINE]]);

    budgetOut(rig);
    const second = await dm(rig, "ich will sterben", sam);
    assert.match(second.agentSends[0]!.text, /⟦bot⟧ Safety\. Sam may be/);
    const after = await rig.agent({ key: `d:${sam.id}`, guild: "", channel: DM, text: "Sam, ich bin da.", user: sam });
    assert.deepEqual(after.actions.filter(action => action.type === "send").map(action => textOf((action as { message: unknown }).message)), [CRISIS_LINE]);
  } finally { rig.close(); }
});

// END OF TESTS
