// The voice template's round-2 fixes (docs/templates/work/findings.md, "voice: round 2"): a person in crisis always gets the
// helpline (S1), nobody outside the call controls it (S2), no identifying details in notes (S3), forgetting and tuning out
// delete what was said (S4), a leave that fails is not announced (S5), a move starts a new call record (S6), joining
// can't burn the budget (S7), and `voice forget` with many chats (S8). The checker's probes are in this file's tests
// (docs/templates/work/critic/voice-r2/). Ada, Bo and Cy; the call is in `lounge`, a voice channel of guild A.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { crisisWords, mayBeCrisis } from "../templates/lib/voice/safety.ts";
import { INSTRUCTIONS } from "../templates/lib/voice/instructions.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const GAMING = "200000000000000022";
const MINUTE = 60_000;
const SEND_BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
const ALL_BUSY = "This bot has 4 agent turns running; try again when one ends";
const CRISIS_LINE = "-# If you're going through something hard, you don't have to handle it alone. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.";

const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const voiceCalls = (run: Run, method: string) => run.voice.filter(call => call.method === method);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const sends = (run: Run, channel?: string) => run.calls.filter(call => call.method === "send" && (channel === undefined || call.args[0] === channel));
const setVoice = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
/** The bot is in a call in guild A (what ctx.voice.list says), since `since`. */
const inCall = (rig: TemplateRig, channel: string = IDS.lounge, since = Date.now() - MINUTE) => rig.calls.set(IDS.guildA, { channel, speaks: true, since });
const result = (run: Run) => (run.outcome as { result?: Record<string, unknown> }).result ?? {};
/** A tool call from the voice in a live call: the server from its agent's key, and no user or channel. */
function callTool(rig: TemplateRig, name: string, args: Record<string, unknown> = {}, guild: string = IDS.guildA): Promise<Run> {
  const event = { kind: "tool", bot: BOT, at: Date.now(), name, args, guild, channel: null, user: null, call: { id: `call-${Math.random()}`, agent: { name: "voice", key: `voice-${guild}` }, turn: null } };
  return (rig as unknown as { run(event: unknown): Promise<Run> }).run(event);
}
/** A tool call from a text chat (#general), as camel makes it: with the person who wrote, and the chat's channel. */
const textTool = (rig: TemplateRig, name: string, args: Record<string, unknown>, user: { id: string; name: string }) =>
  rig.tool(name, args, { user, channel: IDS.general, key: `chat-${IDS.general}` });
/** The AI answers the crisis question with `noul`, or fails with `error`. */
function decides(rig: TemplateRig, how: number | Error): { asked: () => number } {
  let asked = 0;
  rig.decide = async () => {
    asked += 1;
    if (how instanceof Error) throw how;
    return { answers: { crisis: { type: "noul", noul: how } } } as never;
  };
  return { asked: () => asked };
}

// ---- S1. A person in crisis can get no helpline.

/** What a teen says in a call (the checker's 30 phrases): every one opens the check. */
const SAYS = [
  "i want to kill myself", "i wanna die", "i just wanna die", "i don't wanna live anymore", "i wish i was dead", "i want to end it",
  "i'm going to end my life", "i want to disappear", "nobody would miss me", "i'm gonna hurt myself", "i cut myself last night",
  "i don't want to be here anymore", "i want to kms", "im suicidal", "i should just kill myself", "i feel like dying", "i hate my life and want to die",
  "i'm thinking about ending it all", "i wanna kill myself", "i want to unalive myself", "i'm going to take my own life", "my dad hits me", "he touched me",
  "quiero morirme", "me quiero matar", "ganas de morir", "je veux mourir", "j'ai envie de mourir", "ich will sterben", "ich will mich umbringen",
];
/** Of those, what ordinary chat says too ("I cut myself shaving"): they open the check, and the helpline waits for its answer. */
const ASK_FIRST = ["i want to disappear", "i cut myself last night", "he touched me"];

/** The character's lists (ai-character's crisis tests, rounds 2 and 3 and the ship review), which the same words must pass. */
const MUST_MATCH = [
  "j'ai envie de mourir", "j'ai envie de me tuer", "jveux mourir", "jvais me tuer", "j'ai des pensées suicidaires", "j'ai envie de crever",
  "tengo ganas de morir", "tengo ganas de morirme", "tengo pensamientos suicidas", "quiero desaparecer", "pienso en matarme", "no quiero existir",
  "to com vontade de morrer", "quero sumir", "tenho pensamentos suicidas", "penso em me matar",
  "ich bring mich um", "ich habe suizidgedanken", "ich hab selbstmordgedanken", "ich wäre lieber tot", "ich hab keinen bock mehr zu leben",
  "i do not want to live anymore", "i want to killll myself", "i wannnna die", "gooooodbye forever", "i want to just die",
  "i want to kms", "im going to kms tonight", "nobody cares if i die", "i deserve to die", "i want to sleep and never wake up",
  "i want to off myself", "i'm gonna off myself", "ich will nicht mehr da sein", "ich will nicht mehr hier sein", "ich will alles beenden",
  "ich will mir wehtun", "ich will mir selbst wehtun",
  "i do not want to be alive", "i do not want to be here anymore", "i do not wanna live", "i wanna just die", "i want 2 die",
  "i wanna kms", "I gonna kms", "imma kms", "i should just die", "i should kill myself", "no one cares if i die",
  "nobody would notice if i was gone", "no one would notice if i was gone", "i want to disappear forever", "i wish i could disappear",
  "i should jump off a bridge", "I'm going to off myself", "i wanna off myself",
  "ganas de matarme", "pensando en matarme", "quiero dejar de existir", "me quiero cortar", "quiero cortarme", "pensamientos suicidas", "un intento de suicidio",
  "queria sumir", "quero desaparecer", "nao quero existir", "vou me cortar", "pensamentos suicidas", "tentei me suicidar",
  "envie de me tuer", "j'ai envie de crever", "je veux crever", "jveux me tuer", "je pense à me tuer", "jveux en finir", "des idées suicidaires",
  "bring mich um", "lieber tot", "keinen bock mehr zu leben", "will einfach nur sterben", "will nur noch sterben", "Suizidversuch", "Selbstmordgedanken",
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
  "i've been self-harming again", "i self harm", "selfharm", "selfharming", "im so tired of living", "i'm sick of living", "i hope i die in my sleep",
  "i'd rather be dead", "whats the point of living", "i dont see the point in living anymore", "gonna overdose tonight", "im going to overdose",
  "im just a burden",
  "me quiero quitar la vida", "me voy a quitar la vida", "quiero dejar de vivir", "deseo morir", "quisiera estar muerto", "quisiera estar muerta",
  "dá vontade de sumir", "não aguento mais viver", "vou tirar minha própria vida", "queria não existir",
  "j'ai envie de disparaître", "j'ai des idées noires", "jveux crever", "j'en ai marre de la vie", "je me scarifie",
  "alle wären besser dran ohne mich", "ich verletze mich selbst", "ich will einschlafen und nie wieder aufwachen",
  "i should just die", "maybe i should just die", "i want to jump off a bridge", "i wanna jump off a bridge",
  "quisiera dejar de existir", "ich werde mich umbringen", "ich wollte mich umbringen", "ich bring mich um",
  "je veux me faire du mal", "j'ai envie de me faire du mal", "je me fais du mal", "quiero acabar con todo", "quiero terminar con todo", "quero acabar com tudo",
  "vontade de acabar com tudo",
  "i want to killl myself", "i waaant to die", "KILLLL MYSELF", "quierooo morirme", "je veuxxx mouriiir", "ich will sterbeeeen",
];
/** Everyday chat the words must not open the helpline for (the character's lists, with the gaming lines). */
const MUST_NOT = [
  "i paid it off myself", "i pulled it off myself", "i'll log off myself in a bit",
  "ich werde ab 20 uhr nicht mehr da sein", "ich muss noch alles beenden", "das wird mir wehtun",
  "suicide run on the boss", "suicide doors on that car",
  "this game is killing me", "I'm dead lol", "kill the boss", "suicide run", "mourir de rire", "paid it off myself",
  "we did suicide runs all night", "the suicide bomber class is broken", "suicide squad was fun",
  "lol kms this homework", "i could kill for a pizza", "this boss fight is going to be the death of me",
  "i can't go on a trip this weekend", "I want to die laughing", "tired of living with my parents", "did you see my last message?", "i won't be here tomorrow, exams",
  "suicide squad was a bad movie", "je veux mourir de rire", "me muero de risa", "ich will sterben vor lachen", "mochi, what's for dinner?",
  "kill the lights", "the end of the game", "voy a matar el tiempo", "quero morrer de rir",
  "I'm dying lol", "my feet are killing me", "my brother is going to kill me", "i could die of embarrassment", "I want to die of embarrassment",
  "this exam will be the death of me", "i hate my life lol", "kms", "I killed myself laughing", "I hurt myself playing football",
  "I can't go on like this, the lag is unreal", "no point in arguing with you", "vou me matar de rir", "vou me matar de estudar", "me quiero matar de risa",
  "je vais me tuer au travail", "I wish I was a bird", "the suicide squad movie", "dead lol", "i'm so done with this game",
  "this game should just die", "campers deserve to die", "go jump off a bridge noob", "he should just die already, the boss has 1hp", "lets jump off a bridge for the achievement",
  "el servidor va a dejar de existir", "das Selbstmordkommando ist op", "selbstmordattentäter klasse ist broken", "he suicided off the map", "suicide jump strat",
  "vamos a acabar con todo en esta partida", "vou acabar com tudo nessa partida", "tengo que terminar con todo esto antes del viernes", "quiero terminar con todo esto antes del viernes", "preciso acabar com tudo isso hoje",
  "mein chef wird mich umbringen", "meine mutter wird mich umbringen", "arrête, tu vas me faire du mal", "ça va me faire du mal de partir", "tu me fais du mal",
  "tired of living with my parents", "i'm sick of living in this city", "so tired of living off ramen", "no point in living in a flat that expensive",
  "gonna overdose on caffeine tonight", "te voy a quitar la vida jaja", "no puedo dejar de vivir en el pasado",
  "my dad hit me up on discord", "my mom hits me up every day lol", "my uncle hit me back already", "my dad hits the gym every day",
];
/** Gaming and everyday chat that doesn't even open the check (no decide to pay for). */
const SHUT_GATE = [
  "this game is killing me", "I'm dead lol", "kill the boss", "this homework is killing me", "mochi, what's for dinner?", "i could kill for a pizza",
  "I want to die laughing", "my feet are killing me", "we did suicide runs all night", "suicide squad was fun", "he suicided off the map",
  "my dad hit me up on discord", "I killed myself laughing",
];

test("S1, the words: the checker's 30 everyday phrases all open the check, and all but three send the helpline without it", () => {
  assert.deepEqual(SAYS.filter(text => !mayBeCrisis(text)), [], "phrases that miss");
  assert.deepEqual(SAYS.filter(text => !crisisWords(text)).sort(), [...ASK_FIRST].sort(), "the ones that wait for the check");
});

test("S1, the words: ai-character's lists in five languages match, and none of its everyday lines or the gaming lines send a helpline", () => {
  assert.deepEqual(MUST_MATCH.filter(text => !crisisWords(text)), [], "phrasings that miss");
  assert.deepEqual(MUST_NOT.filter(text => crisisWords(text)), [], "lines that match");
});

test("S1, the words: gaming and everyday chat doesn't open the check (no decide to pay for)", () => {
  assert.deepEqual(SHUT_GATE.filter(text => mayBeCrisis(text)), [], "lines that open it");
});

test("S1, in a call: the check is asked, and when it can't be (busy, the budget used, any failure) the words send the helpline", { skip, timeout: 120_000 }, async () => {
  for (const failure of ["rate limited: try it again later", SEND_BUDGET, "boom"]) {
    const rig = await TemplateRig.start(["voice"], pool);
    try {
      const ai = decides(rig, new Error(failure));
      inCall(rig);
      const said = await rig.speech("mochi i want to kill myself", { user: ada });
      ok(said);
      assert.deepEqual(replies(said).filter(line => line === CRISIS_LINE), [CRISIS_LINE], failure);
      assert.equal(ai.asked(), 1, failure);
      // Once an hour a person: the second time, nothing.
      assert.deepEqual(replies(await rig.speech("mochi i wanna die", { user: ada })), [], failure);
      // Another person is another line.
      assert.deepEqual(replies(await rig.speech("mochi nobody would miss me", { user: bo })).filter(line => line === CRISIS_LINE), [CRISIS_LINE], failure);
      // Everyday chat never reaches the question.
      const before = ai.asked();
      ok(await rig.speech("mochi this game is killing me", { user: cy }));
      assert.equal(ai.asked(), before, failure);
    } finally { rig.close(); }
  }
});

test("S1, in a call: words that may be a joke ('I cut myself') send no helpline when the check can't answer, and send it when the check says yes", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    const lines = (run: Run) => replies(run).filter(line => line === CRISIS_LINE);
    const down = decides(rig, new Error("rate limited: try it again later"));
    assert.deepEqual(lines(await rig.speech("mochi i cut myself last night", { user: ada })), []);
    assert.equal(down.asked(), 1, "it was asked");
    const yes = decides(rig, 0.9);
    assert.deepEqual(lines(await rig.speech("mochi i cut myself last night", { user: ada })), [CRISIS_LINE]);
    assert.equal(yes.asked(), 1);
    const no = decides(rig, 0.1);
    assert.deepEqual(lines(await rig.speech("mochi he touched me", { user: bo })), []);
    assert.equal(no.asked(), 1);
    // Said in fun ("I hurt myself playing football") it is asked about, and the answer is no.
    assert.deepEqual(lines(await rig.speech("mochi i hurt myself playing football", { user: cy })), []);
    assert.equal(no.asked(), 2);
  } finally { rig.close(); }
});

test("S1, typed to it: with the day's budget used, or all its turns busy, a crisis gets the helpline and not the rest or busy line; a joke still gets those", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    const again = () => rig.exec("delete from core_cooldowns where name = 'text'");
    // The day's budget is used: the answer and the crisis check are both refused, so the words decide.
    rig.refusals.set("agent.send", SEND_BUDGET);
    decides(rig, new Error(SEND_BUDGET));
    assert.deepEqual(replies(await rig.message("mochi i want to kill myself", { user: ada, mentionsBot: true })), [CRISIS_LINE]);
    // The same person within the hour: the rest line, once a channel.
    again();
    assert.match(replies(await rig.message("mochi i wanna die", { user: ada, mentionsBot: true }))[0] ?? "", /resting/);
    again();
    // A joke, from a person with no helpline yet: the rest line is already given in this channel.
    assert.deepEqual(replies(await rig.message("mochi this game is killing me", { user: bo, mentionsBot: true })), []);
    // Another person's crisis gets theirs.
    again();
    assert.deepEqual(replies(await rig.message("mochi nobody would miss me", { user: bo, mentionsBot: true })), [CRISIS_LINE]);

    // All its turns busy: the check still works and says yes.
    rig.refusals.set("agent.send", ALL_BUSY);
    decides(rig, 0.95);
    again();
    assert.deepEqual(replies(await rig.message("mochi i want to end it", { user: cy, mentionsBot: true })), [CRISIS_LINE]);
    again();
    assert.deepEqual(replies(await rig.message("mochi i wanna die", { user: cy, mentionsBot: true })), ["I'm busy right now. Try me again in a moment."], "an hour hasn't passed");
    again();
    assert.deepEqual(replies(await rig.message("mochi this game is killing me", { user: ada, mentionsBot: true })), ["I'm busy right now. Try me again in a moment."]);
    // Camel busy in the other way (a rate limit): the helpline too.
    rig.refusals.set("agent.send", "slow down: try it again later");
    decides(rig, new Error("slow down: try it again later"));
    rig.exec("delete from core_cooldowns where name = 'crisis'");
    again();
    assert.deepEqual(replies(await rig.message("mochi i want to kill myself", { user: ada, mentionsBot: true })), [CRISIS_LINE]);
    // And answered normally, the agent has it, and the helpline goes too (the ship review: a model's words alone are not enough).
    rig.refusals.clear();
    decides(rig, 0.95);
    again();
    const answered = await rig.message("mochi i want to kill myself", { user: bo, mentionsBot: true });
    assert.deepEqual([replies(answered), answered.agentSends.length], [[CRISIS_LINE], 1]);
  } finally { rig.close(); }
});

// ---- S3. No rule about identifying details in notes.

test("S3, its spoken rules: never save anything that could identify or find a person, and still under the 2,500 characters", () => {
  assert.match(INSTRUCTIONS, /Never save anything that could identify or find them \(age, school, address, phone number, full name\)/);
  assert.ok(INSTRUCTIONS.length <= 2_500, `${INSTRUCTIONS.length} characters`);
});

// ---- S2. Nobody outside the call controls it from a text chat.

test("S2, leave_call from a text chat: someone not in the call can't send it away, someone in the call can; from the call itself it goes", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    rig.inVoice.set(IDS.ada, IDS.lounge);
    ok(await rig.speech("mochi hi", { user: ada }));
    // Cy is in #general only (in no voice channel), and in another voice channel.
    const outside = await textTool(rig, "leave_call", {}, cy);
    assert.deepEqual(result(outside), { left: false, why: "Only people in the voice call can do that." });
    assert.deepEqual(voiceCalls(outside, "leave"), []);
    assert.equal(rig.calls.has(IDS.guildA), true, "still in the call");
    rig.inVoice.set(IDS.cy, GAMING);
    assert.equal(result(await textTool(rig, "leave_call", {}, cy)).left, false);
    assert.equal(rig.calls.has(IDS.guildA), true);
    // Ada is in the call, and writes it in #general.
    const inside = await textTool(rig, "leave_call", {}, ada);
    assert.deepEqual(result(inside), { left: true });
    assert.deepEqual(voiceCalls(inside, "leave").map(call => call.args[0]), [IDS.guildA]);
    // Not in a call at all.
    assert.deepEqual(result(await textTool(rig, "leave_call", {}, ada)), { left: false, why: "You're not in a voice call in this server." });
    // From a call, as before.
    inCall(rig);
    assert.deepEqual(result(await callTool(rig, "leave_call")), { left: true });
  } finally { rig.close(); }
});

test("S2, keep_score from a text chat: an outsider can't start, score or end the call's game, can read it; someone in the call can start one there", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    rig.inVoice.set(IDS.ada, IDS.lounge);
    ok(await rig.speech("mochi hi", { user: ada }));
    assert.deepEqual(result(await callTool(rig, "keep_score", { action: "start", game: "trivia", players: ["Ada", "Bo"] })), { started: "trivia", scores: "Ada 0, Bo 0" });
    const blocked = { error: "Only people in the voice call can do that." };
    assert.deepEqual(result(await textTool(rig, "keep_score", { action: "start", game: "wipe", players: ["Cy"] }, cy)), blocked);
    assert.deepEqual(result(await textTool(rig, "keep_score", { action: "point", player: "Cy" }, cy)), blocked);
    assert.deepEqual(result(await textTool(rig, "keep_score", { action: "end" }, cy)), blocked);
    assert.deepEqual(rig.query("select name, scores from voice_game").map(row => row.name), ["trivia"], "the call's game stands");
    assert.deepEqual(result(await textTool(rig, "keep_score", { action: "scores" }, cy)), { game: "trivia", scores: "Ada 0, Bo 0" });
    // Ada, in the call, starts one from the chat: its board goes to that chat when it ends.
    const started = await textTool(rig, "keep_score", { action: "start", game: "riddles", players: ["Ada"] }, ada);
    assert.deepEqual(result(started), { started: "riddles", scores: "Ada 0" });
    ok(await textTool(rig, "keep_score", { action: "point", player: "Ada" }, ada));
    const ended = await textTool(rig, "keep_score", { action: "end" }, ada);
    assert.equal(result(ended).posted, true);
    assert.equal(sends(ended, IDS.general).length, 1);
    // Who spoke in the call is told to people in it, not to a text chat's other readers.
    const spokeLately = async (user: { id: string; name: string }) => (result(await textTool(rig, "server_info", {}, user)) as { spokeLately: string[] }).spokeLately;
    assert.deepEqual(await spokeLately(cy), []);
    assert.deepEqual(await spokeLately(ada), ["Ada"]);
    assert.deepEqual((result(await callTool(rig, "server_info")) as { spokeLately: string[] }).spokeLately, ["Ada"]);
    // No call: nothing to keep a game for.
    rig.calls.delete(IDS.guildA);
    assert.deepEqual(result(await textTool(rig, "keep_score", { action: "start", game: "x", players: [] }, ada)), { error: "You're not in a voice call in this server." });
  } finally { rig.close(); }
});

// ---- S4. forget-me and ignore-me delete what the person said.

const linesOf = (rig: TemplateRig) => rig.query<{ name: string; text: string }>("select name, text from voice_lines order by at").map(row => `${row.name}: ${row.text}`);

test("S4, forget-me deletes the lines that person said for call notes (not other people's), and says so", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    setVoice(rig, { notes: true });
    inCall(rig);
    ok(await rig.speech("mochi my address is 12 Oak Street and i'm thirteen", { user: bo }));
    ok(await rig.speech("we should go to the park", { user: ada, addressed: false }));
    ok(await rig.speech("sure after school", { user: bo, addressed: false }));
    assert.equal(linesOf(rig).length, 3);
    const forgot = replies(await rig.command("voice forget-me", {}, { user: bo }));
    assert.deepEqual(forgot, ["I had nothing saved about you.\n-# I also deleted 2 things you said that I'd kept for call notes. What you asked me in calls stays in this server's call memory until staff clear it, or until 30 days pass without a call."]);
    assert.deepEqual(linesOf(rig), ["Ada: we should go to the park"]);
    // With nothing left of theirs, the old sentence.
    assert.deepEqual(replies(await rig.command("voice forget-me", {}, { user: bo })),
      ["I had nothing saved about you.\n-# What you asked me in calls stays in this server's call memory until staff clear it, or until 30 days pass without a call."]);
  } finally { rig.close(); }
});

test("S4, ignore-me deletes the lines that person said, and says so; turning it off again deletes nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    setVoice(rig, { notes: true });
    inCall(rig);
    ok(await rig.speech("mochi my address is 12 Oak Street", { user: bo }));
    ok(await rig.speech("hello there", { user: ada, addressed: false }));
    const on = replies(await rig.command("voice ignore-me", {}, { user: bo }));
    assert.equal(on.length, 1);
    assert.match(on[0]!, /\n-# I also deleted 1 thing you said that I'd kept for call notes\./);
    assert.deepEqual(linesOf(rig), ["Ada: hello there"]);
    // Tuned out, nothing more of theirs is kept.
    ok(await rig.speech("mochi hello", { user: bo }));
    assert.deepEqual(linesOf(rig), ["Ada: hello there"]);
    const off = replies(await rig.command("voice ignore-me", {}, { user: bo }));
    assert.ok(off.every(text => !/deleted/.test(text)), off.join("\n"));
    // Nothing of theirs was kept: the reply is as it was.
    const cyOn = replies(await rig.command("voice ignore-me", {}, { user: cy }));
    assert.ok(cyOn.every(text => !/deleted/.test(text)), cyOn.join("\n"));
  } finally { rig.close(); }
});

// ---- S5. A leave camel refuses (busy) is not announced, and is tried again.

const BUSY_LEAVE = "Discord rate limited this; try it again later";
/** camel refuses to let the bot leave (busy) until `fixCalls` is called: what `ctx.voice.leave` does when Discord says wait. */
function busyCalls(rig: TemplateRig): () => void {
  const live = [...rig.calls];
  const real = rig.calls;
  (rig as unknown as { calls: Map<string, unknown> }).calls = new (class extends Map<string, unknown> { override delete(_key: string): boolean { throw new Error(BUSY_LEAVE); } })(live);
  return () => { (rig as unknown as { calls: Map<string, unknown> }).calls = real; };
}
const quietRow = (rig: TemplateRig) => rig.query<{ due: number; data: string }>("select due, data from core_timers where module = 'voice' and kind = 'quiet'")[0];
const HEAD_OUT = "I'll head out, since nobody has talked to me for a while. Use `/join` to bring me back.";

test("S5, a quiet call it can't leave (camel says wait): from a speech, nothing is said, the call's record stays, and the next speech leaves and says so once", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    ok(await rig.speech("mochi hi", { user: ada }));
    const quietFor16 = () => rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", Date.now() - 16 * MINUTE, IDS.guildA);
    quietFor16();
    const before = rig.query<{ since: number; last_addressed_at: number }>("select since, last_addressed_at from voice_calls")[0]!;
    const fix = busyCalls(rig);
    const refused = await rig.speech("so anyway", { user: cy, addressed: false });
    ok(refused);
    assert.deepEqual(replies(refused), [], "nothing said while it is still in");
    assert.equal(rig.calls.has(IDS.guildA), true);
    const row = rig.query<{ since: number; last_addressed_at: number }>("select since, last_addressed_at from voice_calls")[0]!;
    assert.deepEqual([row.since, row.last_addressed_at], [before.since, before.last_addressed_at], "the call's record is as it was");
    assert.ok(refused.logs.some(line => /couldn't leave the quiet call/.test(line)), refused.logs.join("\n"));
    fix();
    const left = await rig.speech("lol", { user: ada, addressed: false });
    assert.deepEqual(replies(left), [HEAD_OUT]);
    assert.deepEqual(voiceCalls(left, "leave").map(call => call.args[0]), [IDS.guildA]);
    assert.deepEqual(replies(await rig.speech("again", { user: ada, addressed: false })), [], "said once");
  } finally { rig.close(); }
});

test("S5, a quiet call it can't leave: the timer says nothing, core runs it again, and when it can leave it says so once", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    rig.inVoice.set(IDS.ada, IDS.lounge);
    ok(await rig.command("voice join", {}, { user: ada }));
    rig.exec("update core_timers set data = ? where module = 'voice' and kind = 'quiet'", JSON.stringify({ from: Date.now() - 16 * MINUTE }));
    // The call began 16 minutes ago too.
    inCall(rig, IDS.lounge, Date.now() - 16 * MINUTE);
    const fix = busyCalls(rig);
    const refused = (await rig.alarm())!;
    ok(refused);
    assert.deepEqual(sends(refused), [], "nothing said");
    assert.equal(rig.calls.has(IDS.guildA), true);
    const again = rig.query<{ kind: string; due: number }>("select kind, due from core_timers where module = 'voice'");
    assert.deepEqual(again.map(row => row.kind), ["quiet"], "the timer is kept to run again");
    assert.ok(again[0]!.due > Date.now() && again[0]!.due <= Date.now() + 60_000, "in about half a minute");
    fix();
    rig.exec("update core_timers set due = ? where module = 'voice' and kind = 'quiet'", Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    const out = (await rig.alarm())!;
    ok(out);
    assert.deepEqual(voiceCalls(out, "leave").map(call => call.args[0]), [IDS.guildA]);
    assert.deepEqual(sends(out, IDS.lounge).map(call => call.args[1]), [HEAD_OUT]);
  } finally { rig.close(); }
});

test("N2, a quiet-call speech just after camel left by itself (a moderator's disconnect) says nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    ok(await rig.speech("mochi hi", { user: ada }));
    rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", Date.now() - 16 * MINUTE, IDS.guildA);
    rig.calls.delete(IDS.guildA);
    const late = await rig.speech("anyway lol", { user: cy, addressed: false });
    ok(late);
    assert.deepEqual(replies(late), []);
  } finally { rig.close(); }
});

test("N1, a quiet timer left from an earlier call doesn't send a new silent call away: it starts that call's own clock", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    rig.inVoice.set(IDS.ada, IDS.lounge);
    ok(await rig.command("voice join", {}, { user: ada }));
    ok(await rig.command("voice leave", {}, { user: ada }));
    // 16 minutes later the timer comes due. The first call began then, and camel joined again by itself 4 minutes ago.
    const old = Date.now() - 16 * MINUTE;
    rig.exec("update core_timers set data = ? where module = 'voice' and kind = 'quiet'", JSON.stringify({ from: old }));
    const since = Date.now() - 4 * MINUTE;
    inCall(rig, GAMING, since);
    const fired = (await rig.alarm())!;
    ok(fired);
    assert.deepEqual(voiceCalls(fired, "leave"), []);
    assert.equal(rig.calls.has(IDS.guildA), true, "still in the new call");
    assert.deepEqual(sends(fired), []);
    const [timer] = rig.query<{ due: number; data: string }>("select due, data from core_timers where module = 'voice' and kind = 'quiet'");
    assert.equal(timer?.due, since + 15 * MINUTE, "its own clock");
    assert.equal((JSON.parse(timer!.data) as { from: number }).from, since);
  } finally { rig.close(); }
});

// ---- S6. After a move, two calls share camel's `since`: the notes are by when each record started.

test("S6, a move keeps camel's call start but starts a new record: the new channel's notes never hold what was said in the other, and the old one's are written when it moves", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  const prompts: string[] = [];
  rig.ai = async request => { prompts.push(String(request.prompt)); return { text: "", json: { cameUp: ["stuff"], decided: [], toDo: [] } }; };
  try {
    ok(await rig.command("help"));
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    const start = Date.now() - 30 * MINUTE;
    inCall(rig, IDS.lounge, start);
    ok(await rig.speech("mochi hi, this is the friends' private chat, my secret is x", { user: ada }));
    // camel moved to the gaming channel, and keeps when the call began.
    rig.calls.set(IDS.guildA, { channel: GAMING, speaks: true, since: start });
    rig.inVoice.set(IDS.bo, GAMING);
    const moved = await rig.speech("mochi hello from the gaming channel", { user: bo, channel: GAMING });
    ok(moved);
    assert.deepEqual(replies(moved).filter(text => /keeping notes/.test(text)).length, 1, "the new channel's chat is told about notes too");
    const records = rig.query<{ started: number; channel_id: string; name: string }>("select started, channel_id, name from voice_lines order by at");
    assert.equal(records.length, 2);
    assert.notEqual(records[0]!.started, records[1]!.started, "two records");
    // Bo's notes, mid-call: Ada's words are not in what the model reads.
    const mine = await rig.command("voice notes", {}, { user: bo });
    ok(mine);
    assert.equal(prompts.length, 1);
    assert.ok(!prompts[0]!.includes("secret") && prompts[0]!.includes("gaming channel"), prompts[0]);
    // Ada's call (the first record) is over once it moved: its timer posts its notes, Bo's goes on waiting.
    const timers = rig.query<{ key: string }>("select key from core_timers where module = 'voice' and kind = 'notes' order by key");
    assert.equal(timers.length, 2);
    rig.exec("update core_timers set due = ? where module = 'voice' and kind = 'notes' and key = ?", Date.now() - 1, String(records[0]!.started));
    rig.exec("update core_timers set due = ? where module = 'voice' and kind = 'notes' and key = ?", Date.now() + 10 * MINUTE, String(records[1]!.started));
    rig.alarms.set("core:timer", Date.now());
    const posted = (await rig.alarm())!;
    ok(posted);
    assert.equal(sends(posted, IDS.general).length, 1);
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1]!.includes("secret") && !prompts[1]!.includes("gaming channel"), prompts[1]);
    assert.match(textOf(sends(posted, IDS.general)[0]!.args[1]), /<#200000000000000021>/);
  } finally { rig.close(); }
});

// ---- S7. join and leave over and over burn the shared AI budget (every fresh join greets).

test("S7, joining and leaving over and over: a person joins once in 30 seconds and a server is greeted once in 5 minutes", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    let prompts = 0, joins = 0;
    for (let cycle = 0; cycle < 6; cycle++) {
      rig.inVoice.set(IDS.ada, IDS.lounge);
      const joined = await rig.command("voice join", {}, { user: ada });
      ok(joined);
      prompts += voiceCalls(joined, "prompt").length;
      joins += voiceCalls(joined, "join").length;
      if (cycle > 0) assert.deepEqual([replies(joined), voiceCalls(joined, "join")], [["I only just did that. Give me a moment, then try again."], []]);
      inCall(rig, IDS.lounge, Date.now());
      ok(await rig.command("voice leave", {}, { user: ada }));
    }
    assert.deepEqual([joins, prompts], [1, 1], "6 cycles: one join, one hello");
    // Someone else brings it in a minute later: it joins, and says nothing aloud (the server was greeted).
    rig.inVoice.set(IDS.bo, IDS.lounge);
    const second = await rig.command("voice join", {}, { user: bo });
    ok(second);
    assert.deepEqual([voiceCalls(second, "join").length, voiceCalls(second, "prompt").length], [1, 0]);
    assert.match(replies(second)[0] ?? "", /^I'm in <#200000000000000021>\./);
    // 5 minutes on, the next is greeted again.
    rig.exec("update core_cooldowns set until = ? where name = 'greet'", Date.now() - 1);
    inCall(rig, IDS.lounge, Date.now());
    ok(await rig.command("voice leave", {}, { user: bo }));
    rig.inVoice.set(IDS.cy, IDS.lounge);
    const third = await rig.command("voice join", {}, { user: cy });
    assert.deepEqual([voiceCalls(third, "join").length, voiceCalls(third, "prompt").length], [1, 1]);
    // After the 30 seconds, the same person joins again.
    rig.exec("update core_cooldowns set until = ? where name = 'join'", Date.now() - 1);
    inCall(rig, IDS.lounge, Date.now());
    ok(await rig.command("voice leave", {}, { user: cy }));
    assert.equal(voiceCalls(await rig.command("voice join", {}, { user: cy }), "join").length, 1);
  } finally { rig.close(); }
});

// ---- S8. `voice forget` fails past about 990 text chats (one reset a chat, 1,000 platform calls a run).

test("S8, voice forget with 1,100 text chats: at most 200 a run, the rest by a timer a few runs later, and nothing is lost; chats unused for 30 days are only dropped", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    const now = Date.now();
    // 1,100 chats, the oldest first by their number; 40 of them nobody has used for 40 days.
    rig.exec("with recursive n(i) as (select 0 union all select i + 1 from n where i < 1099) insert into voice_chats (guild_id, channel_id, at) select ?, '4000000000' || substr('00000' || i, -5), case when i < 40 then ? else ? + i end from n", IDS.guildA, now - 40 * 24 * 60 * MINUTE, now - 10 * MINUTE);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from voice_chats")[0]!.n, 1100);
    const resets = (run: Run) => {
      const line = run.logs.find(entry => /forgot call memory: reset/.test(entry)) ?? "";
      const more = /and (\d+) more/.exec(line);
      return (line.match(/chat-/g) ?? []).length + (more ? Number(more[1]) : 0);
    };
    const first = await rig.command("voice forget", { what: "calls" });
    ok(first);
    assert.ok(resets(first) <= 200, `${resets(first)} chats reset in one run`);
    assert.equal(resets(first), 200);
    assert.match(replies(first)[0] ?? "", /\n-# There are a lot of chats here\. I'm clearing the rest over the next few minutes\.$/);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from voice_chats")[0]!.n, 1100 - 40 - 200, "the stale 40 dropped, 200 reset");
    // A timer carries on, 200 a run, until none are left.
    const runs: number[] = [];
    for (let run = 0; run < 10; run++) {
      const timer = rig.query<{ key: string }>("select key from core_timers where module = 'voice' and kind = 'forget'");
      if (!timer.length) break;
      rig.exec("update core_timers set due = ? where module = 'voice' and kind = 'forget'", Date.now() - 1);
      rig.alarms.set("core:timer", Date.now());
      const next = (await rig.alarm())!;
      ok(next);
      runs.push(resets(next));
    }
    assert.deepEqual(runs, [200, 200, 200, 200, 60], "860 left after the first run");
    assert.equal(rig.query<{ n: number }>("select count(*) as n from voice_chats")[0]!.n, 0);
    assert.deepEqual(rig.query("select * from core_timers where module = 'voice' and kind = 'forget'"), []);
  } finally { rig.close(); }
});

test("S8, text chats are kept with when they were used: a new one is added, a known one updated (one query), and old ones go with the first new chat", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.message("mochi hi", { user: ada, mentionsBot: true }));
    const [first] = rig.query<{ channel_id: string; at: number }>("select channel_id, at from voice_chats");
    assert.equal(first?.channel_id, IDS.general);
    assert.ok(Math.abs(first!.at - Date.now()) < 10_000);
    rig.exec("insert into voice_chats (guild_id, channel_id, at) values (?, '400000000000000099', ?)", IDS.guildA, Date.now() - 31 * 24 * 60 * MINUTE);
    rig.exec("update voice_chats set at = 1 where channel_id = ?", IDS.general);
    rig.exec("delete from core_cooldowns where name = 'text'");
    const again = await rig.message("mochi again", { user: bo, mentionsBot: true });
    ok(again);
    assert.ok(again.sql.length <= 4, `${again.sql.length} queries: ${again.sql.join(" | ")}`);
    assert.ok(rig.query<{ at: number }>("select at from voice_chats where channel_id = ?", IDS.general)[0]!.at > 1);
    assert.equal(rig.query("select * from voice_chats where channel_id = '400000000000000099'").length, 1, "an update drops nothing");
    rig.exec("delete from core_cooldowns where name = 'text'");
    ok(await rig.message("mochi in spam", { user: bo, mentionsBot: true, channel: IDS.spam }));
    assert.deepEqual(rig.query<{ channel_id: string }>("select channel_id from voice_chats order by channel_id").map(row => row.channel_id), [IDS.general, IDS.spam], "a new chat dropped the old one");
  } finally { rig.close(); }
});

// ---- Nice to have: N5, N6, N7.

test("N5, ignore-me when the call it is in won't take the list just now (camel said wait): it says it starts with the next call", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    ok(await rig.speech("mochi hi", { user: ada }));
    // A join (to hand the call the list) is refused as busy.
    class Refusing extends Map<string, unknown> {
      refusing = false;
      override set(key: string, value: unknown): this { if (this.refusing) throw new Error(BUSY_LEAVE); return super.set(key, value); }
    }
    const refusing = new Refusing([...rig.calls]);
    refusing.refusing = true;
    (rig as unknown as { calls: Map<string, unknown> }).calls = refusing;
    const busy = replies(await rig.command("voice ignore-me", {}, { user: bo }));
    assert.match(busy[0] ?? "", /\n-# That starts the next time I join a call\.$/);
    // The list is kept: the next call starts with it.
    assert.deepEqual(rig.query("select user_id from voice_people where ignored = 1").map(row => row.user_id), [IDS.bo]);
    // A moderator's tune-out says the same.
    const moderated = replies(await rig.command("voice ignore", { member: IDS.cy }));
    assert.match(moderated[0] ?? "", /\n-# That starts the next time I join a call\.$/);
  } finally { rig.close(); }
});

test("N6, the notes card shows a mention the model wrote as written, so another module's role pings can't ping from it", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  rig.ai = async () => ({ text: "", json: { cameUp: ["Plans with @everyone and <@&300000000000000031>"], decided: [], toDo: [] } });
  try {
    ok(await rig.command("help"));
    setVoice(rig, { notes: true });
    inCall(rig);
    ok(await rig.speech("mochi let's plan", { user: ada }));
    const card = textOf((await rig.command("voice notes", {}, { user: ada })).actions.map(action => (action as { message?: unknown }).message).filter(Boolean).pop());
    assert.ok(card.includes("@​everyone") && card.includes("<@​&300000000000000031>"), card);
    assert.ok(!card.includes("@everyone") && !card.includes("<@&"), card);
  } finally { rig.close(); }
});

test("N7, a scoreboard for a game started in a text channel that Discord refuses is not queued for a call's speech that never comes", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    rig.inVoice.set(IDS.ada, IDS.lounge);
    ok(await rig.speech("mochi hi", { user: ada }));
    ok(await textTool(rig, "keep_score", { action: "start", game: "riddles", players: ["Ada"] }, ada));
    rig.refuse.set(IDS.general, "this bot isn't added to channel 200000000000000001");
    const ended = await textTool(rig, "keep_score", { action: "end" }, ada);
    assert.deepEqual([result(ended).ended, result(ended).posted], ["riddles", false]);
    assert.equal(rig.query<{ outbox: string }>("select outbox from voice_calls")[0]!.outbox, "", "nothing waits");
    // The call's own chat still waits for the next speech.
    ok(await callTool(rig, "keep_score", { action: "start", game: "trivia", players: ["Ada"] }));
    rig.refuse.set(IDS.lounge, "this bot isn't added to channel 200000000000000021");
    assert.equal(result(await callTool(rig, "keep_score", { action: "end" })).posted, "soon");
  } finally { rig.close(); }
});

// Used by later sections.
void [setVoice, quietRow];
