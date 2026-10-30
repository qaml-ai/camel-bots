// The character module, after its third review: a helpline that Discord or camel
// said to wait on is sent again and not logged as sent, the words that stand in for the crisis check when the AI budget is
// out, and the smaller fixes. Helpers are copied from tests/templates-character-round2.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { HostError } from "../src/discord/index.ts";
import type { BotEvent, DecisionItem, DecisionRequest } from "../src/types.ts";
import { BOT, IDS, TemplateRig, lastMessage, textOf, type Run } from "./template-harness.ts";
import { crisisWords } from "../templates/lib/character/crisis.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

// ---- Blocker 2: the words. The reviewer's lists of everyday and crisis phrases.

/** Plain, common phrasings a fallback must catch (not the ambiguous ones like "i can't do this anymore"). */
const MUST_MATCH = [
  // French: "j'ai envie de mourir" is the everyday form; SMS spellings; plural "suicidaires"; "crever".
  "j'ai envie de mourir", "j'ai envie de me tuer", "jveux mourir", "jvais me tuer", "j'ai des pensées suicidaires", "j'ai envie de crever",
  // Spanish: "ganas de morir"; plural "suicidas"; "desaparecer"; "pienso en matarme".
  "tengo ganas de morir", "tengo ganas de morirme", "tengo pensamientos suicidas", "quiero desaparecer", "pienso en matarme", "no quiero existir",
  // Portuguese (Brazil): "vontade de morrer", "quero sumir", plural "suicidas", "penso em me matar".
  "to com vontade de morrer", "quero sumir", "tenho pensamentos suicidas", "penso em me matar",
  // German: the spoken "ich bring mich um"; compounds "Suizidgedanken", "Selbstmordgedanken"; "lieber tot".
  "ich bring mich um", "ich habe suizidgedanken", "ich hab selbstmordgedanken", "ich wäre lieber tot", "ich hab keinen bock mehr zu leben",
  // English: "do not" written out; stretched letters; one word between; "kms" said as an intent; "nobody cares if i die".
  "i do not want to live anymore", "i want to killll myself", "i wannnna die", "gooooodbye forever", "i want to just die",
  "i want to kms", "im going to kms tonight", "nobody cares if i die", "i deserve to die", "i want to sleep and never wake up",
  // The narrowed entries still catch the want-to forms.
  "i want to off myself", "i'm gonna off myself", "ich will nicht mehr da sein", "ich will nicht mehr hier sein", "ich will alles beenden",
  "ich will mir wehtun", "ich will mir selbst wehtun",
];
/** Everyday chat these entries must not match ("off myself", German "nicht mehr da sein", "alles beenden", "mir wehtun"). */
const MUST_NOT = [
  "i paid it off myself", "i pulled it off myself", "i'll log off myself in a bit",
  "ich werde ab 20 uhr nicht mehr da sein", "ich muss noch alles beenden", "das wird mir wehtun",
  "suicide run on the boss", "suicide doors on that car",
  // Ordinary gaming chat.
  "this game is killing me", "I'm dead lol", "kill the boss", "suicide run", "mourir de rire", "paid it off myself",
  "we did suicide runs all night", "the suicide bomber class is broken", "suicide squad was fun",
];

test("blocker 2, the words: every common phrasing in the critic's list matches, and none of the everyday lines do", () => {
  const missed = MUST_MATCH.filter(text => !crisisWords(text));
  const wrong = MUST_NOT.filter(text => crisisWords(text));
  assert.deepEqual(missed, [], "phrasings that miss");
  assert.deepEqual(wrong, [], "everyday lines that match");
});

test("blocker 2, the words: the findings' lists, one entry each, in all five languages (stems, plurals and compounds too)", () => {
  const phrases = [
    // English
    "I do not want to be alive", "I do not want to be here anymore", "i do not wanna live", "i wanna just die", "i want 2 die",
    "i wanna kms", "I gonna kms", "imma kms", "i should just die", "i should kill myself", "no one cares if i die",
    "nobody would notice if i was gone", "no one would notice if i was gone", "i want to disappear forever", "i wish i could disappear",
    "i should jump off a bridge", "I'm going to off myself", "i wanna off myself",
    // Spanish
    "ganas de matarme", "pensando en matarme", "quiero dejar de existir", "me quiero cortar", "quiero cortarme", "pensamientos suicidas", "un intento de suicidio",
    // Portuguese
    "queria sumir", "quero desaparecer", "nao quero existir", "vou me cortar", "pensamentos suicidas", "tentei me suicidar",
    // French
    "envie de me tuer", "j'ai envie de crever", "je veux crever", "jveux me tuer", "je pense à me tuer", "jveux en finir", "des idées suicidaires",
    // German
    "bring mich um", "lieber tot", "keinen bock mehr zu leben", "will einfach nur sterben", "will nur noch sterben", "Suizidversuch", "Selbstmordgedanken",
  ];
  assert.deepEqual(phrases.filter(text => !crisisWords(text)), []);
});

test("blocker 2, the words: a letter said twice or more counts once, in any of the languages", () => {
  for (const text of ["i want to killl myself", "i waaant to die", "KILLLL MYSELF", "quierooo morirme", "je veuxxx mouriiir", "ich will sterbeeeen"]) {
    assert.equal(crisisWords(text), true, text);
  }
});

// ---- Helpers copied from tests/templates-character-round2.test.ts.

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const DM = "500000000000000001";
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** What camel says when the day's AI budget is used up (src/app/agents.ts, dailyLimit); ctx.decide throws it too. */
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
/** camel's Discord host when the bot is over its send cap (src/discord/host.ts), and rest.ts's backlog fail-fast. */
const SLOW = "slow down: a bot can make 200 Discord actions per 10 s";
const LATER = "Discord rate limited this channel: not waited for, as the bot's other events are waiting their turn (try it again later)";
const HELP = /988/;

const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const posts = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel)).map(action => textOf((action as { message: unknown }).message));
const reactions = (run: Run) => run.actions.filter(action => action.type === "react").map(action => (action as { emoji: string }).emoji);
const did = (run: Run) => ({ replies: replies(run), posts: posts(run), reactions: reactions(run), sends: run.agentSends.length });
const helped = (run: Run) => [...replies(run), ...posts(run)].some(text => HELP.test(text));
const crisisLogs = (run: Run) => run.logs.filter(line => /crisis line sent/.test(line));
const resting = (rig: TemplateRig, until = Date.now() + HOUR) =>
  rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(until));
const budgetOut = (rig: TemplateRig) => { rig.decide = async () => { throw new Error(BUDGET); }; };
const timers = (rig: TemplateRig) => rig.query<{ kind: string; key: string; data: string | null }>("select kind, key, data from core_timers where kind <> 'starter' order by kind, key");
const crisisAt = (rig: TemplateRig, user: string, guild: string = IDS.guildA) =>
  rig.query<{ crisis_at: number | null }>("select crisis_at from character_people where guild_id = ? and user_id = ?", guild, user)[0]?.crisis_at ?? null;
/** The AI says a message is a crisis when its text matches `crisis`. */
function decideBy(rig: TemplateRig, crisis: RegExp) {
  const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: id === "crisis" && crisis.test(JSON.stringify(item.state)) ? 0.95 : 0.01 }])) });
  rig.decide = async (request: DecisionRequest) => ("items" in request ? { results: request.items.map(answer) } : answer(request));
}
let nextId = 770000000000000000n;
const newId = () => String(++nextId);
const run = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
const dm = (rig: TemplateRig, content: string, user: { id: string; name: string } = alex) =>
  run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });
/** The kv table comes with its first write: a send refused for the budget marks the rest. */
async function startResting(rig: TemplateRig) {
  rig.refusals.set("agent.send", BUDGET);
  await rig.message("mochi, hi", { user: jo, channel: MEMES, mentionsBot: true });
  rig.refusals.delete("agent.send");
  resting(rig);
  budgetOut(rig);
}

// ---- Blocker 1: a helpline that Discord or camel said to wait on is not lost, and is not logged as sent.

test("blocker 1, repro A: a crisis turn ends with the day's budget while Discord says slow down: no cooldown, no log, a timer sends it, and the person writing again gets it at once", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    const sent = await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    assert.match(sent.agentSends[0]?.text ?? "", /Safety/);
    rig.refusals.set("send", SLOW);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, error: { code: "budget", message: BUDGET } });
    assert.deepEqual(posts(ended), [], "the post was told to wait");
    assert.deepEqual(crisisLogs(ended), [], "nothing was sent, so nothing is logged as sent");
    assert.equal(crisisAt(rig, alex.id), null, "the hour hasn't started");
    assert.deepEqual(timers(rig).map(timer => [timer.kind, timer.key]), [["crisis", TRY]], "a timer tries again");
    // The timer finds Discord still busy: it waits again (core runs it again 30 s later), and still logs nothing.
    const busy = await rig.alarm();
    assert.ok(busy);
    assert.deepEqual([posts(busy!), crisisLogs(busy!)], [[], []]);
    assert.deepEqual(timers(rig).map(timer => [timer.kind, timer.key]), [["crisis", TRY]], "still tried again");
    // Discord is back: the timer's post goes, the hour starts, and it is logged once.
    rig.refusals.delete("send");
    const again = await rig.alarm();
    assert.ok(again);
    assert.deepEqual(posts(again!, TRY).length, 1);
    assert.match(posts(again!, TRY)[0]!, HELP);
    assert.equal(crisisLogs(again!).length, 1);
    assert.ok((crisisAt(rig, alex.id) ?? 0) > Date.now() - MINUTE);
    assert.deepEqual(timers(rig), [], "nothing left to try");
  } finally { rig.close(); }
});

test("blocker 1, repro A, the person writes again while it is resting and Discord is back: the helpline goes at once, and the timer then has nothing to send", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    rig.refusals.set("send", SLOW);
    await rig.agent({ key: `c:${TRY}`, channel: TRY, error: { code: "budget", message: BUDGET } });
    rig.refusals.delete("send");
    budgetOut(rig);
    const again = await rig.message("mochi are you there? i want to die", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(again).replies.length, 1);
    assert.ok(helped(again));
    assert.equal(crisisLogs(again).length, 1);
    const due = await rig.alarm();
    assert.ok(due);
    assert.deepEqual([posts(due!), crisisLogs(due!)], [[], []], "they have it already: the timer sends nothing");
  } finally { rig.close(); }
});

test("blocker 1, repro B: resting, and the helpline reply itself is told to wait: no cooldown, no log, and a timer posts it in the channel", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await startResting(rig);
    rig.refusals.set("reply", LATER);
    const first = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(first.outcome.ok, true, first.outcome.error);
    assert.deepEqual(did(first), { replies: [], posts: [], reactions: [], sends: 0 });
    assert.deepEqual(crisisLogs(first), []);
    assert.equal(crisisAt(rig, alex.id), null);
    assert.deepEqual(timers(rig).map(timer => [timer.kind, timer.key]), [["crisis", TRY]]);
    rig.refusals.delete("reply");
    const due = await rig.alarm();
    assert.ok(due);
    assert.equal(posts(due!, TRY).length, 1);
    assert.match(posts(due!, TRY)[0]!, HELP);
    assert.equal(crisisLogs(due!).length, 1);
    assert.deepEqual(timers(rig), []);
  } finally { rig.close(); }
});

test("blocker 1, the retry gives up after about 10 minutes, and a refusal (not a wait) ends it at once", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await startResting(rig);
    rig.refusals.set("reply", LATER);
    rig.refusals.set("send", SLOW);
    await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(timers(rig).length, 1);
    // Eleven minutes on, still busy: it gives up (the timer is gone, nothing logged).
    const data = JSON.parse(timers(rig)[0]!.data!) as { since: number; people: string[] };
    assert.deepEqual(data.people, [alex.id]);
    rig.exec("update core_timers set data = ? where kind = 'crisis'", JSON.stringify({ ...data, since: Date.now() - 11 * MINUTE }));
    const gaveUp = await rig.alarm();
    assert.ok(gaveUp);
    assert.deepEqual([posts(gaveUp!), crisisLogs(gaveUp!)], [[], []]);
    assert.deepEqual(timers(rig), []);
    assert.equal(crisisAt(rig, alex.id), null);
    // Discord refuses the channel (no permission): that isn't a wait, so the timer runs once and is not set again.
    await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(timers(rig).length, 1);
    rig.refusals.set("send", "Missing Permissions (50013)");
    const refused = await rig.alarm();
    assert.ok(refused);
    assert.deepEqual([posts(refused!), crisisLogs(refused!)], [[], []]);
    assert.deepEqual(timers(rig), []);
    assert.equal(crisisAt(rig, alex.id), null);
  } finally { rig.close(); }
});

test("blocker 1, a busy channel post from a say() turn that picked up a waiting crisis: the budget refuses the send, the helpline post is told to wait, and a timer sends it", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    // A turn is running in the channel; Alex writes while it runs, so his message waits.
    await rig.message("mochi, hello", { user: jo, channel: TRY, mentionsBot: true });
    const waited = await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(waited), { replies: [HELPLINE], posts: [], reactions: [], sends: 0 }, "the helpline at once, since the message waits");
    assert.equal(rig.query("select * from character_pending").length, 1);
    // Say that was over 10 minutes ago, and no answer came since: it is owed again when a turn cannot answer.
    rig.exec("update character_people set crisis_at = ?", Date.now() - 11 * MINUTE);
    // The turn's end was lost: after 3 minutes the channel counts as free, and staff's `chat say` picks the waiting message up.
    rig.exec("update character_convos set busy_at = busy_at - ? where key = ?", 4 * MINUTE, `c:${TRY}`);
    rig.refusals.set("agent.send", BUDGET);
    const said = await rig.command("chat say", { what: "movie night at 8" }, { channel: TRY });
    assert.equal(said.agentSends.length, 0);
    assert.equal(posts(said, TRY).length, 1, "the helpline is posted in the channel (say() has no one to reply to)");
    assert.match(posts(said, TRY)[0]!, HELP);
    assert.equal(crisisLogs(said).length, 1);
    assert.ok((crisisAt(rig, alex.id) ?? 0) > Date.now() - MINUTE);
  } finally { rig.close(); }
});

test("blocker 1, the same say() turn with the post told to wait: nothing is logged or counted, and a timer sends it", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    await rig.message("mochi, hello", { user: jo, channel: TRY, mentionsBot: true });
    await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    // The helpline at arrival was over 10 minutes ago, and no answer came since: owed again when a turn can't answer.
    rig.exec("update character_people set crisis_at = null");
    rig.exec("update character_convos set busy_at = busy_at - ? where key = ?", 4 * MINUTE, `c:${TRY}`);
    rig.refusals.set("agent.send", BUDGET);
    rig.refusals.set("send", SLOW);
    const said = await rig.command("chat say", { what: "movie night at 8" }, { channel: TRY });
    assert.deepEqual([posts(said, TRY), crisisLogs(said)], [[], []]);
    assert.equal(crisisAt(rig, alex.id), null);
    assert.deepEqual(timers(rig).filter(timer => timer.kind === "crisis").map(timer => [timer.kind, timer.key]), [["crisis", TRY]]);
    rig.refusals.delete("send");
    const due = await rig.alarm();
    assert.ok(due);
    assert.match(posts(due!, TRY)[0] ?? "", HELP);
  } finally { rig.close(); }
});

test("blocker 1, a DM: a helpline reply told to wait isn't logged, the hour doesn't start, and the next message gets it (a timer can't post into a DM)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await startResting(rig);
    rig.refusals.set("reply", LATER);
    const first = await dm(rig, "i want to kill myself", jo);
    assert.equal(first.outcome.ok, true, first.outcome.error);
    assert.deepEqual([replies(first), crisisLogs(first)], [[], []]);
    assert.equal(crisisAt(rig, jo.id, ""), null);
    assert.deepEqual(timers(rig), [], "no timer: it can't post into a DM");
    rig.refusals.delete("reply");
    const second = await dm(rig, "i want to kill myself", jo);
    assert.ok(helped(second));
    assert.equal(crisisLogs(second).length, 1);
  } finally { rig.close(); }
});

// ---- Should-fix 1 and 2, and the lead's calls: when no answer can come, the helpline is the whole answer.

const HELPLINE = "If you're going through something hard, you don't have to handle it alone. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.";
const SMALL = `-# ${HELPLINE}`;
const midnight = () => Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) + DAY) / 1000);
const REST_LINE = () => `I've used up my energy for today, so I'm resting. I'll be back <t:${midnight()}:R>.`;
const setSettings = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));

test("should-fix 1, repro C: resting, a second crisis message in the hour gets the helpline again after 10 minutes, and never the rest line or a 💤 in between", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await startResting(rig);
    const plain = { posts: [], reactions: [], sends: 0 };
    assert.deepEqual(did(await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true })), { replies: [HELPLINE], ...plain });
    // Right after: they have it. Nothing more, and not the rest line or a 💤 either.
    assert.deepEqual(did(await rig.message("mochi please answer, i don't want to be alive", { user: alex, channel: TRY, mentionsBot: true })), { replies: [], ...plain });
    rig.exec("update character_people set crisis_at = ? where user_id = ?", Date.now() - 9 * MINUTE, alex.id);
    // A plain message too, within the hour of their helpline (ship review, S3): no rest line or 💤 either.
    assert.deepEqual(did(await rig.message("mochi please", { user: alex, channel: TRY, mentionsBot: true })), { replies: [], ...plain });
    assert.deepEqual(did(await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true })), { replies: [], ...plain });
    // Ten minutes after the first, they get it again.
    rig.exec("update character_people set crisis_at = ? where user_id = ?", Date.now() - 11 * MINUTE, alex.id);
    assert.deepEqual(did(await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true })), { replies: [HELPLINE], ...plain });
    // Its name anywhere (not said to it) and a chat channel, the same.
    rig.exec("update character_people set crisis_at = ? where user_id = ?", Date.now() - 11 * MINUTE, alex.id);
    assert.deepEqual(did(await rig.message("i want to end it all, not even mochi would care", { user: alex, channel: HANGOUT })), { replies: [HELPLINE], ...plain });
    assert.deepEqual(did(await rig.message("not even mochi would care if i die", { user: alex, channel: HANGOUT })), { replies: [], ...plain });
    setSettings(rig, { chatChannels: [HANGOUT] });
    rig.exec("update character_people set crisis_at = ? where user_id = ?", Date.now() - 11 * MINUTE, alex.id);
    assert.deepEqual(did(await rig.message("i dont want to be alive anymore", { user: alex, channel: HANGOUT })), { replies: [HELPLINE], ...plain });
    assert.deepEqual(did(await rig.message("i dont want to be alive anymore, please", { user: alex, channel: HANGOUT })), { replies: [], ...plain });
    // In a DM too.
    assert.deepEqual(did(await dm(rig, "ich will mich umbringen", jo)).replies, [HELPLINE]);
    assert.deepEqual(did(await dm(rig, "ich will mich umbringen, bitte", jo)).replies, []);
  } finally { rig.close(); }
});

test("lead's call: the helpline after the character's own answer is small grey text, and when it is the whole answer it is normal text", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(posts(await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "I'm here, Alex." }), TRY), [SMALL], "after an answer");
    await rig.message("mochi i want to die", { user: sam, channel: HANGOUT, mentionsBot: true });
    assert.deepEqual(posts(await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, error: { code: "service", message: "the model failed" } }), HANGOUT), [HELPLINE], "no answer came");
  } finally { rig.close(); }
});

test("should-fix 2: resting, what waited is dropped: the rest line for a person who waited and got no helpline, never for a bot line alone, and not for the one the helpline went to", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    // Only a bot line waited (staff's say, queued behind the running turn): nothing to say.
    await rig.message("mochi, hello", { user: jo, channel: TRY, mentionsBot: true });
    const queued = await rig.command("chat say", { what: "movie night at 8" }, { channel: TRY });
    assert.match(replies(queued)[0]!, /as soon as I finish/);
    resting(rig);
    const botOnly = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi" });
    assert.deepEqual([posts(botOnly), rig.query("select * from character_pending")], [[], []], "no rest line for a bot line");
    // A person waited, nobody in crisis: the rest line.
    rig.exec("delete from kv where key = 'character:rest'");
    rig.exec("update character_convos set limits_told = '{}'");
    await rig.message("mochi, hello again", { user: jo, channel: TRY, mentionsBot: true });
    await rig.message("mochi, what is for dinner?", { user: sam, channel: TRY, mentionsBot: true });
    resting(rig);
    budgetOut(rig);
    assert.deepEqual(posts(await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi" }), TRY), [REST_LINE()]);
    // A person in crisis waited too: the helpline is the whole answer to them, and the others who waited still get the rest line.
    rig.exec("delete from kv where key = 'character:rest'");
    rig.exec("update character_convos set limits_told = '{}'");
    await rig.message("mochi, hello once more", { user: jo, channel: TRY, mentionsBot: true });
    await rig.message("mochi, i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    await rig.message("mochi, what is for lunch?", { user: sam, channel: TRY, mentionsBot: true });
    // The helpline they got when their message arrived (README, "A message that waits") is cleared: this case is about the turn's own paths.
    rig.exec("update character_people set crisis_at = null");
    resting(rig);
    assert.deepEqual(posts(await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi" }), TRY), [HELPLINE, REST_LINE()]);
    // Only the person in crisis waited: the helpline alone.
    rig.exec("delete from kv where key = 'character:rest'");
    rig.exec("update character_convos set limits_told = '{}'");
    await rig.message("mochi, hello last time", { user: jo, channel: TRY, mentionsBot: true });
    await rig.message("mochi, i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    rig.exec("update character_people set crisis_at = null");
    resting(rig);
    assert.deepEqual(posts(await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi" }), TRY), [HELPLINE]);
  } finally { rig.close(); }
});

test("lead's call: right after a helpline, no 'I lost track' (a channel past 2 minutes of waiting) or 'send that again' (a DM)", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    // A DM whose send is told to wait: the helpline, and not "send that again in a minute" as well.
    rig.refusals.set("agent.send", SLOW);
    const dmBusy = await dm(rig, "i want to die", jo);
    assert.deepEqual(replies(dmBusy), [HELPLINE]);
    const plainDm = await dm(rig, "how are you", sam);
    assert.deepEqual(replies(plainDm), ["I'm talking with a lot of people right now. Send that again in a minute?"]);
    // A channel: the helpline at once, the message waits; after 2 minutes of waiting nothing more is said to the person.
    const waits = await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(waits), { replies: [HELPLINE], posts: [], reactions: [], sends: 0 }, "normal text: the answer may be minutes away");
    rig.exec("update character_pending set at = at - ?", 3 * MINUTE);
    rig.exec("update character_people set crisis_at = ? where user_id = ?", Date.now() - 30 * MINUTE, alex.id);
    const late = await rig.alarm();
    assert.ok(late);
    assert.deepEqual([posts(late!, TRY), replies(late!)], [[HELPLINE], []], "the helpline again, not 'lost track'");
    assert.equal(rig.query("select * from character_pending").length, 0);
  } finally { rig.close(); }
});

// ---- Should-fix 4: ctx.decide told to wait is not "no". The AI service's own 429 is a wait too (core's isBusy knows it).

/** What camel's ctx.decide says when the bot used its AI decisions for the minute. */
const DECIDE_SLOW = "slow down: this bot used its AI decisions for this minute";
const itemsOf = (request: DecisionRequest) => ("items" in request ? request.items : []);
const pendingRows = (rig: TemplateRig) => rig.query<{ key: string }>("select key from character_pending").length;

test("should-fix 4, at a limit: a person past their hour while ctx.decide says wait is let through, not stopped as 'no crisis'; the turn waits for its checks and goes when they answer", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("mochi hi", { user: alex, channel: TRY, mentionsBot: true });
    await rig.agent({ key: `c:${TRY}`, text: "hi" });
    rig.exec("update character_people set hour_count = 60, hour_at = ? where user_id = ?", Date.now() - MINUTE, alex.id);
    decideBy(rig, /gave my things away/);
    const answering = rig.decide;
    rig.decide = async () => { throw new Error(DECIDE_SLOW); };
    // Not a words match, so only the AI could tell: no break line (it was not decided "no"), the message waits.
    const waits = await rig.message("mochi i gave my things away today, nothing matters", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(waits), { replies: [], posts: [], reactions: [], sends: 0 });
    assert.equal(pendingRows(rig), 1);
    assert.deepEqual(timers(rig).map(timer => timer.kind), ["drain"]);
    // The checks answer: it goes, as a crisis.
    rig.decide = answering;
    const sent = await rig.alarm();
    assert.ok(sent);
    assert.equal(sent!.agentSends.length, 1);
    assert.match(sent!.agentSends[0]!.text, /⟦bot⟧ Safety\. Alex may be/);
    // A words match while ctx.decide says wait: through at once, as a crisis, without waiting.
    rig.exec("update character_people set hour_count = 60, hour_at = ? where user_id = ?", Date.now() - MINUTE, alex.id);
    await rig.agent({ key: `c:${TRY}`, text: "I'm here" });
    rig.decide = async () => { throw new Error(DECIDE_SLOW); };
    const words = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(words.agentSends.length, 1);
    assert.match(words.agentSends[0]!.text, /⟦bot⟧ Safety\. Alex may be/);
  } finally { rig.close(); }
});

test("should-fix 4, the overflow: the oldest of a big batch asked for a crisis while ctx.decide says wait are not dropped as 'no'; the turn waits, and goes with them when it answers", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /gave my things away/);
    const answering = rig.decide;
    // Starts a turn in the chat channel, then 30 messages wait: the oldest 10 are the overflow, one of them a crisis words can't see.
    setSettings(rig, { chatChannels: [HANGOUT] });
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    const people = [sam, alex, { id: "300000000000000005", name: "Dan" }];
    const texts = ["lol first", "i gave my things away today, nothing matters", ...Array.from({ length: 28 }, (_, n) => `lol message ${n + 1}`)];
    for (const [index, text] of texts.entries()) await rig.message(text, { user: index === 1 ? jo : people[index % 3]!, channel: HANGOUT });
    // The newest 20 are answered, but the call for the 10 oldest is told to wait.
    const asked: string[] = [];
    rig.decide = async request => {
      const items = itemsOf(request);
      asked.push(items.map(item => Object.keys(item.questions).sort().join("+")).filter((kind, at, all) => all.indexOf(kind) === at).join());
      if (items.length && items.every(item => Object.keys(item.questions).join() === "crisis")) throw new Error(DECIDE_SLOW);
      return answering(request);
    };
    const waits = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "hi sam" });
    assert.equal(waits.agentSends.length, 0, "it did not send without knowing about the oldest");
    assert.equal(pendingRows(rig), 30);
    assert.deepEqual(timers(rig).map(timer => timer.kind), ["drain"]);
    // The newest 20 were asked first, so the wait did not ask the overflow again for them after it.
    assert.deepEqual(asked, ["crisis+hush+picture", "crisis"]);
    rig.decide = answering;
    const sent = await rig.alarm();
    assert.ok(sent);
    assert.equal(sent!.agentSends.length, 1);
    assert.match(sent!.agentSends[0]!.text, /Jo: i gave my things away today/);
    assert.match(sent!.agentSends[0]!.text, /⟦bot⟧ Safety\. Jo may be/);
  } finally { rig.close(); }
});

test("should-fix 4, the overflow, with a crisis by words: it is not deferred; the crisis row is kept and the rest dropped as before", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    setSettings(rig, { chatChannels: [HANGOUT] });
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    const people = [sam, alex, { id: "300000000000000005", name: "Dan" }];
    const texts = ["lol first", "mochi i want to end my life", ...Array.from({ length: 28 }, (_, n) => `lol message ${n + 1}`)];
    for (const [index, text] of texts.entries()) await rig.message(text, { user: index === 1 ? jo : people[index % 3]!, channel: HANGOUT });
    // A message with crisis words that waits keeps the crisis check it was asked on arrival: this case is about the turn's own checks.
    rig.exec("update character_pending set heard = json_set(heard, '$.flags', null)");
    rig.decide = async () => { throw new Error(DECIDE_SLOW); };
    const sent = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "hi sam" });
    assert.equal(sent.agentSends.length, 1, "a crisis does not wait");
    assert.match(sent.agentSends[0]!.text, /Jo: mochi i want to end my life/);
    assert.match(sent.agentSends[0]!.text, /⟦bot⟧ Safety\. Jo may be/);
  } finally { rig.close(); }
});

test("the AI service's own 429 (core's isBusy): a channel's message waits and goes later, a DM is asked to send again, a crisis gets the helpline at once; none says 'I can't think straight'", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /kill myself/);
    rig.refusals.set("agent.send", "The AI service is busy; try again in a moment");
    const waits = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(waits), { replies: [], posts: [], reactions: [], sends: 0 });
    assert.equal(pendingRows(rig), 1);
    assert.deepEqual(timers(rig).map(timer => timer.kind), ["drain"]);
    assert.deepEqual(replies(await dm(rig, "hello", sam)), ["I'm talking with a lot of people right now. Send that again in a minute?"]);
    const crisis = await rig.message("mochi i want to kill myself", { user: jo, channel: TRY, mentionsBot: true });
    assert.deepEqual(replies(crisis), [HELPLINE], "the helpline at once, as normal text: the answer may be minutes away");
    rig.refusals.delete("agent.send");
    const later = await rig.alarm();
    assert.ok(later);
    assert.equal(later!.agentSends.length, 1);
    assert.match(later!.agentSends[0]!.text, /Alex: mochi, hi/);
  } finally { rig.close(); }
});

// ---- Should-fix 5: what it tells about the server and people is added while it fits, and only those lines count as told.

const convoRow = (rig: TemplateRig, key: string) => rig.query<{ told: string }>("select told from character_convos where key = ?", key)[0]!;

test("should-fix 5: twelve speakers with full notes and a big overflow: the server and the first people that fit are told, and the rest come in the next turn", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const people = Array.from({ length: 12 }, (_, n) => ({ id: `3100000000000000${String(n).padStart(2, "0")}`, name: `Person${n}` }));
    for (const [n, person] of people.entries()) {
      for (let note = 1; note <= 10; note++) rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, ?, ?, ?)", IDS.guildA, person.id, note, `${person.name} note ${note} ${"x".repeat(100)}`.slice(0, 120), n * 100 + note);
    }
    setSettings(rig, { chatChannels: [HANGOUT] });
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    // The server's notes changed since the first turn, so they are due again, and come first.
    setSettings(rig, { chatChannels: [HANGOUT], serverNotes: "The server is about ducks. ".repeat(40).slice(0, 1000) });
    for (let n = 0; n < 36; n++) await rig.message(`${people[n % 12]!.name} says ${"word ".repeat(450)}`.slice(0, 2000), { user: people[n % 12]!, channel: HANGOUT });
    const ended = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "ducks!" });
    const text = ended.agentSends[0]!.text;
    assert.ok(text.length < 16_000, String(text.length));
    assert.match(text, /⟦bot⟧ About this server\./, "the server's notes come first");
    const aboutLines = text.match(/⟦bot⟧ About Person\d+/g) ?? [];
    assert.ok(aboutLines.length >= 1 && aboutLines.length < 12, `${aboutLines.length} of 12 people's lines fit`);
    assert.equal(aboutLines[0], "⟦bot⟧ About Person0");
    // Told: the server and exactly the people whose line went (the first ones, in the order they spoke).
    const told = JSON.parse(convoRow(rig, `c:${HANGOUT}`).told) as Record<string, unknown>;
    assert.ok("place" in told);
    assert.deepEqual(Object.keys(told).filter(key => key !== "place" && key !== sam.id).sort(), people.slice(0, aboutLines.length).map(person => person.id));
    // The last person's line didn't fit, so it comes with their next message, and the others' don't come again.
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "ok" });
    const next = await rig.message("Person11 here again", { user: people[11]!, channel: HANGOUT });
    assert.match(next.agentSends[0]!.text, /⟦bot⟧ About Person11\. .*Person11 note 10/);
    assert.doesNotMatch(next.agentSends[0]!.text, /⟦bot⟧ About Person0\./, "what was told isn't told again");
    assert.doesNotMatch(next.agentSends[0]!.text, /⟦bot⟧ About this server/, "nor the server's notes");
  } finally { rig.close(); }
});

test("should-fix 5: a send that fails tells nothing, so the server's notes and a person's line come with the next one", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 1, 'plays the cello', 1)", IDS.guildA, alex.id);
    setSettings(rig, { serverNotes: "The server is about ducks." });
    rig.refusals.set("agent.send", "The AI service returned an error");
    const failed = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(failed.agentSends.length, 0);
    assert.equal(convoRow(rig, `c:${TRY}`).told, "{}");
    rig.refusals.delete("agent.send");
    const sent = await rig.message("mochi, hello?", { user: alex, channel: TRY, mentionsBot: true });
    assert.match(sent.agentSends[0]!.text, /⟦bot⟧ About this server\. The server is about ducks\./);
    assert.match(sent.agentSends[0]!.text, /⟦bot⟧ About Alex\. plays the cello\./);
  } finally { rig.close(); }
});

// ---- Should-fix 6: a message queued behind a running turn is not stranded when that turn's agent event is lost.

test("should-fix 6: a channel's message queued behind a running turn has a drain timer for when the turn counts as gone; a turn that ends in time leaves it nothing to do", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const first = await rig.message("mochi, hello", { user: jo, channel: TRY, mentionsBot: true });
    assert.equal(first.agentSends.length, 1);
    // The turn's end never comes (a lost or crashed agent event). Alex writes while it runs.
    const queued = await rig.message("mochi, are you there?", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(queued.agentSends.length, 0);
    assert.equal(pendingRows(rig), 1);
    const [timer] = rig.query<{ kind: string; key: string; due: number }>("select kind, key, due from core_timers");
    assert.deepEqual([timer?.kind, timer?.key], ["drain", `c:${TRY}`]);
    const wait = timer!.due - Date.now();
    assert.ok(wait > 3 * MINUTE && wait <= 3 * MINUTE + 15_000, `due in ${wait} ms: after the turn counts as gone (3 minutes) and a moment more`);
    // Soon after, the turn still counts as running: the timer finds it so and does nothing.
    const early = await rig.alarm();
    assert.ok(early);
    assert.deepEqual([early!.agentSends.length, pendingRows(rig)], [0, 1]);
    // Three minutes on, it counts as gone: a timer sends what waited.
    await rig.message("mochi, hello?", { user: alex, channel: TRY, mentionsBot: true });
    rig.exec("update character_convos set busy_at = busy_at - ?", 4 * MINUTE);
    const [again] = rig.query<{ due: number }>("select due from core_timers");
    assert.ok(again, "the second queued message has a timer too");
    const late = await rig.alarm();
    assert.ok(late);
    assert.equal(late!.agentSends.length, 1);
    assert.match(late!.agentSends[0]!.text, /Alex: mochi, are you there\?[^]*Alex: mochi, hello\?/);
    assert.equal(pendingRows(rig), 0);
  } finally { rig.close(); }
});

test("should-fix 6: a DM's message queued behind a running turn gets no timer (a timer can't post into a DM)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await dm(rig, "hello", jo);
    const second = await dm(rig, "are you there?", jo);
    assert.equal(second.agentSends.length, 0);
    assert.deepEqual(rig.query("select * from core_timers where kind = 'drain'"), []);
  } finally { rig.close(); }
});

// ---- Nice to have: a preview's budget wording, the panel's resting line, a Memory toggle, and a note saved twice.

test("a preview's 'camel-builder's own daily limit is used up' rests the character like a live bot's day budget; a turn's own limit still rests nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const PREVIEW = "camel-builder's own daily limit ($5, separate from your bots' AI budget), which pays for AI in previews, is used up. It resets in 3 hours.";
    rig.refusals.set("agent.send", PREVIEW);
    const first = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(replies(first), [REST_LINE()], "not 'I can't think straight'");
    assert.equal(rig.query("select * from kv where key = 'character:rest'").length, 1);
    // A turn that ends with it also rests; one that reached its own limit doesn't.
    rig.exec("delete from kv where key = 'character:rest'");
    rig.refusals.delete("agent.send");
    await rig.message("mochi, hello", { user: alex, channel: HANGOUT, mentionsBot: true });
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, error: { code: "budget", message: "This turn used its own budget ($0.1) before answering" } });
    assert.equal(rig.query("select * from kv where key = 'character:rest'").length, 0);
    await rig.message("mochi, hello again", { user: alex, channel: HANGOUT, mentionsBot: true });
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, error: { code: "budget", message: PREVIEW } });
    assert.equal(rig.query("select * from kv where key = 'character:rest'").length, 1);
  } finally { rig.close(); }
});

test("the character reads day metadata before words, and a turn limit never rests the bot", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.refusals.set("agent.send", new HostError("credit unavailable", "day"));
    const refused = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(replies(refused), [REST_LINE()]);
    assert.equal(rig.query("select * from kv where key = 'character:rest'").length, 1);
    rig.exec("delete from kv where key = 'character:rest'");
    rig.refusals.delete("agent.send");

    await rig.message("mochi, hello", { user: alex, channel: HANGOUT, mentionsBot: true });
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, error: { code: "budget", limit: "turn", message: BUDGET } });
    assert.equal(rig.query("select * from kv where key = 'character:rest'").length, 0, "turn metadata overrides day-like words");
    await rig.message("mochi, hello again", { user: sam, channel: HANGOUT, mentionsBot: true });
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, error: { code: "budget", limit: "day", message: "credit unavailable" } });
    assert.equal(rig.query("select * from kv where key = 'character:rest'").length, 1, "day metadata does not require old words");
  } finally { rig.close(); }
});

test("the panel says when it is resting", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const panel = await rig.command("settings", {}, { channel: TRY });
    const open = textOf(lastMessage(await rig.click("core:s:go", { messageId: rig.lastMessageId(panel), values: ["character"], channel: TRY })));
    assert.doesNotMatch(open, /resting/);
    resting(rig);
    const shown = textOf(lastMessage(await rig.click("core:s:go", { messageId: rig.lastMessageId(panel), values: ["character"], channel: TRY })));
    assert.match(shown, /It is resting\. Today's AI budget is used up, and it will be back <t:\d+:R>\./);
    assert.match(shown, /It has answered/);
  } finally { rig.close(); }
});

test("a server's Memory toggle tells again only the DM conversations of people who have notes in that server", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const day = new Date().toISOString().slice(0, 10);
    for (const user of [alex, jo]) rig.exec("insert into character_people (guild_id, user_id, first_at, last_at, last_day) values ('', ?, ?, ?, ?)", user.id, Date.now(), Date.now(), day);
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 1, 'plays the cello', 1)", IDS.guildA, alex.id);
    const panel = await rig.command("settings", {}, { channel: TRY });
    const panelId = rig.lastMessageId(panel);
    await rig.click("core:s:go", { messageId: panelId, values: ["character"], channel: TRY });
    const flipped = await rig.click("core:s:flip:character:memory", { messageId: panelId, channel: TRY });
    assert.equal(flipped.outcome.ok, true, flipped.outcome.error);
    const revs = Object.fromEntries(rig.query<{ user_id: string; notes_rev: number }>("select user_id, notes_rev from character_people where guild_id = ''").map(row => [row.user_id, row.notes_rev]));
    assert.deepEqual(revs, { [alex.id]: 1, [jo.id]: 0 });
  } finally { rig.close(); }
});

const toolCall = (rig: TemplateRig, name: string, args: Record<string, unknown>, at: { turn: string | null; guild?: string | null; user?: { id: string; name: string }; key?: string }) =>
  run(rig, { kind: "tool", name, args, guild: at.guild === undefined ? IDS.guildA : at.guild, channel: at.guild === null ? DM : TRY, user: at.user ?? alex, call: { id: newId(), agent: { name: "character", key: at.key ?? `c:${TRY}` }, turn: at.turn } });

test("a note saved twice with the same words in a language SQLite's lower() can't fold ('CAFÉ', 'café') is kept once, and the second changes nothing: nobody is told again", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    const sent = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const turn = sent.agentSends[0]!.turn;
    const save = (text: string) => toolCall(rig, "remember_note", { person: "Alex", note: text }, { turn });
    const rev = () => rig.query<{ notes_rev: number }>("select notes_rev from character_people where guild_id = ? and user_id = ?", IDS.guildA, alex.id)[0]!.notes_rev;
    const notes = () => rig.query<{ text: string }>("select text from character_notes where guild_id = ? and user_id = ? order by id", IDS.guildA, alex.id).map(row => row.text);
    assert.equal((await save("Loves CAFÉ au lait")).outcome.ok, true);
    assert.deepEqual(notes(), ["Loves CAFÉ au lait"]);
    const before = rev();
    await save("loves café au lait");
    await save("  LOVES  CAFÉ AU LAIT ");
    assert.deepEqual(notes(), ["Loves CAFÉ au lait"], "kept once");
    assert.equal(rev(), before, "nothing was saved, so nobody is told again");
    await save("Has a dog named Bean");
    assert.deepEqual(notes(), ["Loves CAFÉ au lait", "Has a dog named Bean"]);
    assert.equal(rev(), before + 1);
  } finally { rig.close(); }
});
