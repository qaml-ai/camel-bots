// The character's ship review (docs/templates/work/findings.md, "character: ship review"): the crisis paths that could
// leave someone without a helpline (B1-B3, S3), the words that stand in for the crisis check (S1-S2), and the small
// fixes. Helpers are copied from tests/templates-character-round3.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { BotEvent, DecisionItem, DecisionRequest } from "../src/types.ts";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { crisisWords } from "../templates/lib/character/crisis.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const dan = { id: "300000000000000005", name: "Dan" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const DM = "500000000000000001";
const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** camel's ctx.decide when the bot used its AI decisions for the minute, and a reply or post Discord says wait on. */
const DECIDE_SLOW = "slow down: this bot used its AI decisions for this minute";
const LATER = "Discord rate limited this channel: not waited for, as the bot's other events are waiting their turn (try it again later)";
const HELPLINE = "If you're going through something hard, you don't have to handle it alone. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.";
const CANT_THINK = "I can't think straight right now. Try me again in a few minutes.";
const HELP = /988/;

const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const posts = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel)).map(action => textOf((action as { message: unknown }).message));
const reactions = (run: Run) => run.actions.filter(action => action.type === "react").map(action => (action as { emoji: string }).emoji);
const helped = (run: Run) => [...replies(run), ...posts(run)].some(text => HELP.test(text));
const crisisLogs = (run: Run) => run.logs.filter(line => /crisis line sent/.test(line));
const itemsOf = (request: DecisionRequest) => ("items" in request ? request.items : []);
/** The AI says a message is a crisis when its text matches `crisis`. */
function decideBy(rig: TemplateRig, crisis: RegExp) {
  const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: id === "crisis" && crisis.test(JSON.stringify(item.state)) ? 0.95 : 0.01 }])) });
  rig.decide = async (request: DecisionRequest) => ("items" in request ? { results: request.items.map(answer) } : answer(request));
}
const setSettings = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
let nextId = 770000000000000000n;
const newId = () => String(++nextId);
const run = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
const dm = (rig: TemplateRig, content: string, user: { id: string; name: string } = alex) =>
  run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });
/** What camel says when the day's AI budget is used up; ctx.decide throws it too. */
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
const DAY = 24 * HOUR;
const midnight = () => Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) + DAY) / 1000);
const REST_LINE = () => `I've used up my energy for today, so I'm resting. I'll be back <t:${midnight()}:R>.`;
const did = (run: Run) => ({ replies: replies(run), posts: posts(run), reactions: reactions(run), sends: run.agentSends.length });
const resting = (rig: TemplateRig, until = Date.now() + HOUR) =>
  rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(until));
const budgetOut = (rig: TemplateRig) => { rig.decide = async () => { throw new Error(BUDGET); }; };
/** The day's budget runs out on a turn, so the bot rests (kv has its first write), and ctx.decide fails with it. */
async function startResting(rig: TemplateRig) {
  rig.refusals.set("agent.send", BUDGET);
  await rig.message("mochi, hi", { user: jo, channel: MEMES, mentionsBot: true });
  rig.refusals.delete("agent.send");
  resting(rig);
  budgetOut(rig);
}
const timers = (rig: TemplateRig) => rig.query<{ kind: string; key: string; due: number; data: string | null }>("select kind, key, due, data from core_timers where kind <> 'starter' order by kind, key");
const pendingRows = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from character_pending")[0]!.n;

// ---- B1: a crisis the AI already found does not wait on the overflow's busy call.

test("B1: the AI found a crisis among the newest 20 and the overflow's crisis call is told to wait: the turn goes now with the safety line, it does not wait", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /gave my things away/);
    const answering = rig.decide;
    setSettings(rig, { chatChannels: [HANGOUT] });
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    // 30 wait behind the turn: the crisis (words can't see it) is the 25th, so among the newest 20.
    const people = [sam, alex, dan];
    for (let n = 0; n < 30; n++) await rig.message(n === 24 ? "i gave my things away today, nothing matters" : `lol message ${n}`, { user: n === 24 ? jo : people[n % 3]!, channel: HANGOUT });
    assert.equal(pendingRows(rig), 30);
    // Only the call that asks the crisis check alone (the overflow) is told to wait; the newest 20's call is answered.
    rig.decide = async (request: DecisionRequest) => {
      const items = itemsOf(request);
      if (items.length && items.every(item => Object.keys(item.questions).join() === "crisis")) throw new Error(DECIDE_SLOW);
      return answering(request);
    };
    const ended = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "hi sam" });
    assert.equal(ended.agentSends.length, 1, "the turn was sent, not held back");
    assert.match(ended.agentSends[0]!.text, /Safety\. Jo/);
    assert.equal(ended.agentSends[0]!.options.data?.crisis, jo.id);
    assert.equal(pendingRows(rig), 0, "what waited went in the turn");
  } finally { rig.close(); }
});

test("B1, a DM: the AI found a crisis among the newest 20 and the overflow's call is told to wait: the turn goes with the safety line, not 'send that again'", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decideBy(rig, /gave my things away/);
    const answering = rig.decide;
    await dm(rig, "hello", jo);
    for (let n = 0; n < 30; n++) await dm(rig, n === 24 ? "i gave my things away today, nothing matters" : `lol message ${n}`, jo);
    assert.equal(pendingRows(rig), 30);
    rig.decide = async (request: DecisionRequest) => {
      const items = itemsOf(request);
      if (items.length && items.every(item => Object.keys(item.questions).join() === "crisis")) throw new Error(DECIDE_SLOW);
      return answering(request);
    };
    const ended = await rig.agent({ key: `d:${jo.id}`, channel: DM, guild: "", text: "hi jo" });
    assert.equal(ended.agentSends.length, 1, "the turn was sent");
    assert.match(ended.agentSends[0]!.text, /Safety\. Jo/);
    assert.ok(![...replies(ended), ...posts(ended)].some(text => /Send that again/.test(text)));
  } finally { rig.close(); }
});

// ---- B2: a turn that fails to start while replies are busy keeps the helpline's retry.

test("B2: a crisis turn fails to start (not budget, not busy) while Discord says wait on replies: the retry timer stays, nothing says 'I can't think straight', and the timer sends the helpline", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    rig.refusals.set("agent.send", "camel couldn't start the turn: bad request (400)");
    rig.refusals.set("reply", LATER);
    const failed = await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    assert.ok(failed.outcome.ok, "the event is not undone");
    assert.deepEqual([replies(failed), posts(failed), crisisLogs(failed)], [[], [], []], "the helpline reply waited, and nothing else is said");
    assert.deepEqual(timers(rig).map(timer => [timer.kind, timer.key]), [["crisis", TRY]], "a timer sends it");
    // Discord is back: the timer posts the helpline in the channel, once.
    rig.refusals.delete("reply");
    const later = await rig.alarm();
    assert.ok(later);
    assert.deepEqual(posts(later!, TRY), [HELPLINE]);
    assert.equal(crisisLogs(later!).length, 1);
  } finally { rig.close(); }
});

test("B2: a failed start without a crisis still says 'I can't think straight', and once in 10 minutes", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.refusals.set("agent.send", "camel couldn't start the turn: bad request (400)");
    assert.deepEqual(replies(await rig.message("mochi hi", { user: alex, channel: TRY, mentionsBot: true })), [CANT_THINK]);
    assert.deepEqual(replies(await rig.message("mochi hello?", { user: alex, channel: TRY, mentionsBot: true })), [], "told once already");
  } finally { rig.close(); }
});

// ---- B3: a raid of long messages waiting behind a turn must not jam the conversation (a result may not pass 1 MB).

const pendingRow = (rig: TemplateRig, key: string, n: number, text: string, user = { id: `3000000000000${String(1000 + n)}`, name: `P${n}` }) =>
  rig.exec("insert into character_pending (guild_id, key, id, heard, at) values (?, ?, ?, ?, ?)", IDS.guildA, key, n,
    JSON.stringify({ id: String(780000000000000000n + BigInt(n)), user, text, images: [], audio: [], flags: null, at: Date.now() }), Date.now());

test("B3: 600 long messages waited behind a turn: the turn's end sends the newest, clears all of them, and a crisis message there is answered", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /kill myself/);
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    const long = "spam ".repeat(400);
    for (let n = 1; n <= 600; n++) pendingRow(rig, `c:${TRY}`, n, `line ${n} ${long}`);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    assert.ok(ended.outcome.ok, String(ended.outcome.error ?? ""));
    assert.equal(ended.agentSends.length, 1, "the waiting messages went in one turn");
    assert.match(ended.agentSends[0]!.text, /P600: line 600 /, "the newest is in it");
    assert.doesNotMatch(ended.agentSends[0]!.text, /line 100 /, "an old one is not");
    assert.equal(pendingRows(rig), 0, "the rest of the 600 went with it");
    // Someone writes a crisis while that turn runs, and the turn's end sends it with its safety line.
    const queued = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(queued.agentSends.length, 0);
    const next = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "ok" });
    assert.match(next.agentSends[0]?.text ?? "", /Safety\. Alex/);
  } finally { rig.close(); }
});

test("B3: a message is kept for its turn at the length the AI reads it (2,000 characters)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    await rig.message(`mochi ${"long ".repeat(1000)}`, { user: alex, channel: TRY, mentionsBot: true });
    const [row] = rig.query<{ heard: string }>("select heard from character_pending");
    assert.ok(row, "it waits behind the turn");
    assert.ok(JSON.parse(row.heard).text.length <= 2000, "kept short");
  } finally { rig.close(); }
});

// ---- S3: while resting, someone given the helpline in the last hour gets no rest line or 💤.

test("S3: resting, a plain message from someone whose helpline went in the last hour gets the helpline when it is due, and never a 💤 or the rest line; after an hour, the rest line", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await startResting(rig);
    const none = { posts: [], reactions: [], sends: 0 };
    assert.deepEqual(did(await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true })), { replies: [HELPLINE], ...none });
    const crisisAgo = (ms: number) => rig.exec("update character_people set crisis_at = ? where user_id = ?", Date.now() - ms, alex.id);
    // A plain message right after: the helpline went 9 minutes ago, so nothing yet (not the rest line, not a 💤).
    crisisAgo(9 * MINUTE);
    assert.deepEqual(did(await rig.message("mochi please", { user: alex, channel: TRY, mentionsBot: true })), { replies: [], ...none });
    // 11 minutes after: it is due again.
    crisisAgo(11 * MINUTE);
    assert.deepEqual(did(await rig.message("mochi are you there", { user: alex, channel: TRY, mentionsBot: true })), { replies: [HELPLINE], ...none });
    // The same in a DM.
    assert.deepEqual(did(await dm(rig, "ich will mich umbringen", sam)).replies, [HELPLINE]);
    assert.deepEqual(did(await dm(rig, "hallo?", sam)), { replies: [], ...none, posts: [] });
    // An hour on, they are an ordinary person for the rest line: told once, then 💤.
    crisisAgo(61 * MINUTE);
    assert.deepEqual(did(await rig.message("mochi hello", { user: alex, channel: TRY, mentionsBot: true })), { replies: [REST_LINE()], ...none });
  } finally { rig.close(); }
});

// ---- Nice to have: the helpline of a message that waits for room is normal text, not small grey text.

test("the helpline for a message that waits for room is normal text; the turn's end then adds none", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /kill myself/);
    rig.refusals.set("agent.send", "The AI service is busy; try again in a moment");
    const waits = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(waits), { replies: [HELPLINE], posts: [], reactions: [], sends: 0 });
    assert.equal(pendingRows(rig), 1, "the message waits");
    rig.refusals.delete("agent.send");
    const later = await rig.alarm();
    assert.equal(later?.agentSends.length, 1, "and goes when there is room");
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "I'm here, Alex." });
    assert.deepEqual(posts(ended, TRY), [], "they had the helpline already, so none follows the answer");
  } finally { rig.close(); }
});

// ---- Nice to have: a limit with cents in it ("$2.50") is still the day's budget.

test("a preview's daily limit written with cents ($2.50) rests the character, like one in whole dollars", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.refusals.set("agent.send", "camel-builder's own daily limit ($2.50, separate from your bots' AI budget), which pays for AI in previews, is used up. It resets in 3 hours.");
    const first = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(replies(first), [REST_LINE()], "not 'I can't think straight'");
    assert.equal(rig.query("select * from kv where key = 'character:rest'").length, 1);
  } finally { rig.close(); }
});

// ---- Nice to have: the helpline marks everyone it went to in one statement.

test("a helpline that went to two people marks both in one statement", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    await rig.message("mochi hi", { user: jo, channel: TRY, mentionsBot: true });
    await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    await rig.message("mochi i want to die too", { user: sam, channel: TRY, mentionsBot: true });
    // The helpline they got when their message arrived (README, "A message that waits") is cleared: this case is about the turn's own paths.
    rig.exec("update character_people set crisis_at = null");
    const batch = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi Jo" });
    assert.match(batch.agentSends[0]?.text ?? "", /Safety\. Alex[^]*Safety\. Sam/);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, error: { code: "service", message: "the model failed" } });
    assert.deepEqual(posts(ended, TRY), [HELPLINE], "one line for both");
    assert.equal(ended.sql.filter(statement => /insert into character_people/.test(statement) && /crisis_at/.test(statement)).length, 1);
    const marked = rig.query<{ user_id: string }>("select user_id from character_people where crisis_at is not null order by user_id").map(row => row.user_id);
    assert.deepEqual(marked, [alex.id, sam.id].sort());
  } finally { rig.close(); }
});

// ---- Nice to have: the drain timer goes on while a turn runs.

test("the drain timer, fired while a newer turn runs, is set again for when that turn counts as gone, and then sends what waited", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await rig.message("mochi hello", { user: jo, channel: TRY, mentionsBot: true });
    await rig.message("mochi are you there?", { user: alex, channel: TRY, mentionsBot: true });
    // The first turn ends and sends Alex's message as a new turn. Sam writes while that one runs: it has the one timer set before.
    const second = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "Hi Jo." });
    assert.equal(second.agentSends.length, 1);
    await rig.message("mochi me too", { user: sam, channel: TRY, mentionsBot: true });
    assert.equal(pendingRows(rig), 1);
    // The timer fires; the second turn is running, so nothing is sent. Its agent event may never come, so the timer stays.
    const early = await rig.alarm();
    assert.ok(early);
    assert.equal(early!.agentSends.length, 0);
    const [timer] = timers(rig);
    assert.deepEqual([timer?.kind, timer?.key], ["drain", `c:${TRY}`], "set again");
    const wait = timer!.due - Date.now();
    assert.ok(wait > 2 * MINUTE && wait <= 3 * MINUTE + 15_000, `due in ${wait} ms: when the turn counts as gone`);
    // That turn counts as gone: the timer sends Sam's message.
    rig.exec("update character_convos set busy_at = busy_at - ?", 4 * MINUTE);
    const late = await rig.alarm();
    assert.ok(late);
    assert.equal(late!.agentSends.length, 1);
    assert.match(late!.agentSends[0]!.text, /mochi me too/);
    assert.equal(pendingRows(rig), 0);
  } finally { rig.close(); }
});

// ---- Nice to have: a second person's helpline joins the channel's crisis timer.

test("two people's helplines told to wait in one channel share the crisis timer (both people, the earliest start), and the timer sends one line to both", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    rig.refusals.set("agent.send", "camel couldn't start the turn: bad request (400)");
    rig.refusals.set("reply", LATER);
    const data = () => JSON.parse(timers(rig).find(timer => timer.kind === "crisis")!.data!) as { people: string[]; since: number };
    await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    const first = data();
    assert.deepEqual(first.people, [alex.id]);
    await rig.message("mochi i want to die too", { user: sam, channel: TRY, mentionsBot: true });
    const both = data();
    assert.deepEqual([...both.people].sort(), [alex.id, sam.id].sort(), "both are still owed it");
    assert.equal(both.since, first.since, "the earliest start, so it gives up on time");
    assert.equal(timers(rig).filter(timer => timer.kind === "crisis").length, 1);
    rig.refusals.delete("reply");
    const sent = await rig.alarm();
    assert.deepEqual(posts(sent!, TRY), [HELPLINE]);
    const marked = rig.query<{ user_id: string }>("select user_id from character_people where crisis_at is not null order by user_id").map(row => row.user_id);
    assert.deepEqual(marked, [alex.id, sam.id].sort());
  } finally { rig.close(); }
});

// ---- S1 and S2: the words (CRISIS_WORDS). More ways to say it, and none of the new ones match gaming chat.
// The round-3 lists (31 phrasings, 8 everyday lines) stay in tests/templates-character-round3.test.ts, and run with it.

/** The ship review's misses (S1), in the review's own words and in whole sentences. */
const S1_MATCH = [
  // English
  "i've been self-harming again", "i self harm", "selfharm", "selfharming", "im so tired of living", "i'm sick of living", "i hope i die in my sleep",
  "i'd rather be dead", "whats the point of living", "i dont see the point in living anymore", "gonna overdose tonight", "im going to overdose",
  "im just a burden",
  // Spanish
  "me quiero quitar la vida", "me voy a quitar la vida", "quiero dejar de vivir", "deseo morir", "quisiera estar muerto", "quisiera estar muerta",
  // Portuguese
  "dá vontade de sumir", "não aguento mais viver", "vou tirar minha própria vida", "queria não existir",
  // French
  "j'ai envie de disparaître", "j'ai des idées noires", "jveux crever", "j'en ai marre de la vie", "je me scarifie",
  // German
  "alle wären besser dran ohne mich", "ich verletze mich selbst", "ich will einschlafen und nie wieder aufwachen",
];
/** What S2 narrowed the new entries to: the first-person forms still match. */
const S2_MATCH = [
  "i should just die", "maybe i should just die", "i deserve to die", "i want to jump off a bridge", "i wanna jump off a bridge", "i should jump off a bridge",
  "quiero dejar de existir", "quisiera dejar de existir", "ich will mich umbringen", "ich werde mich umbringen", "ich wollte mich umbringen", "ich bring mich um",
  "je veux me faire du mal", "j'ai envie de me faire du mal", "je me fais du mal", "quiero acabar con todo", "quiero terminar con todo", "quero acabar com tudo",
  "vontade de acabar com tudo",
];
/** Gaming and everyday chat the new and narrowed entries must not match (the review's lines, and the ones like them). */
const S2_NOT = [
  "this game should just die", "campers deserve to die", "go jump off a bridge noob", "he should just die already, the boss has 1hp", "lets jump off a bridge for the achievement",
  "el servidor va a dejar de existir", "das Selbstmordkommando ist op", "selbstmordattentäter klasse ist broken", "he suicided off the map", "suicide jump strat",
  "vamos a acabar con todo en esta partida", "vou acabar com tudo nessa partida", "tengo que terminar con todo esto antes del viernes", "quiero terminar con todo esto antes del viernes", "preciso acabar com tudo isso hoje",
  "mein chef wird mich umbringen", "meine mutter wird mich umbringen", "arrête, tu vas me faire du mal", "ça va me faire du mal de partir", "tu me fais du mal",
  "tired of living with my parents", "i'm sick of living in this city", "so tired of living off ramen", "no point in living in a flat that expensive",
  "gonna overdose on caffeine tonight", "te voy a quitar la vida jaja", "no puedo dejar de vivir en el pasado",
];

test("S1: every phrasing the ship review found missing matches, in all five languages", () => {
  assert.deepEqual(S1_MATCH.filter(text => !crisisWords(text)), []);
});

test("S2: the narrowed entries still match the first-person forms, and none of the gaming and everyday lines match", () => {
  assert.deepEqual(S2_MATCH.filter(text => !crisisWords(text)), [], "phrasings that miss");
  assert.deepEqual(S2_NOT.filter(text => crisisWords(text)), [], "lines that match");
});
