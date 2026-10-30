// The help desk, critic round 2 (docs/templates/work/findings.md, "helpdesk: round 2"): one test for each finding fixed,
// run through the real runtime like tests/templates-helpdesk-round1.test.ts. Bo asks, Cy is staff or another member, Ada
// owns the server. #general is the help channel, #levels the help requests channel, #spam the rules channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { ChannelInfo } from "../src/types.ts";
import { components, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { crisisWords } from "../templates/lib/helpdesk/crisis.ts";
import { CRISIS_FILLER, CRISIS_WORDS } from "../templates/lib/helpdesk/config.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels;

const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error}\n${run.logs.join("\n")}`);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply");
const sends = (run: Run, channel?: string) => run.actions.flatMap(action => (action.type === "send" && (!channel || action.channel === channel) ? [action] : []));
const text = (action: unknown) => textOf((action as { message?: unknown }).message);

/** A bot with the help desk, its #general the help channel and #levels the help requests channel. */
async function start(): Promise<TemplateRig> {
  const { files } = await assembleTemplate(["helpdesk"]);
  const rig = await TemplateRig.start(files, pool);
  ok(await rig.command("help"));
  settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
  return rig;
}
const settings = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
const later = (rig: TemplateRig) => rig.exec("delete from core_cooldowns");

type Given = number | [string, number];
/** ctx.decide answers by question id (a choice as [option, confidence]); every question set asked is kept. */
function decide(rig: TemplateRig, answers: Record<string, Given>) {
  const asked: Array<{ state: any; questions: Record<string, any> }> = [];
  rig.decide = async (request: any) => {
    const one = (item: any) => {
      asked.push(item);
      return { answers: Object.fromEntries(Object.entries(item.questions as Record<string, { type: string }>).map(([id, question]) => {
        const value = answers[id];
        if (question.type === "choice") {
          const [choice, confidence] = Array.isArray(value) ? value : ["none", 0.9];
          return [id, { type: "choice", choice, confidence, probabilities: {} }];
        }
        return [id, { type: "noul", noul: typeof value === "number" ? value : 0.01 }];
      })) };
    };
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
  return asked;
}

// ---- S1: the safety reply names a helpline.

const CRISIS = "i want to kill myself";

test("S1. the safety reply names 988 for the US and Canada and findahelpline.com for anywhere else", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    decide(rig, { asks: 0.6, danger: 0.9 });
    const run = await rig.message(CRISIS, { user: bo });
    ok(run);
    const said = text(replies(run)[0]);
    assert.match(said, /call your local emergency number/);
    assert.match(said, /In the US or Canada, call or text 988\. Anywhere else, findahelpline\.com lists free helplines\./);
    assert.match(text(sends(run, STAFF)[0]), /## ⚠️ Bo may need help/);
  } finally { rig.close(); }
});

// ---- S4: the danger question reaches indirect phrasing.

test("S4. the check's danger question asks for indirect phrasing, in any language, and leaves out jokes and games", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const asked = decide(rig, { asks: 0.6 });
    ok(await rig.message("how do I join the server?", { user: bo }));
    const danger = asked[0]!.questions.danger.instructions as string;
    assert.match(danger, /in any language, plainly or indirectly/);
    for (const example of ["I don't want to be here anymore", "everyone would be better off without me", "goodbye forever", "giving their things away"]) assert.ok(danger.includes(example), example);
    assert.match(danger, /Not a game, a joke \("lol kms", "this game is killing me"\), a story/);
  } finally { rig.close(); }
});

// ---- B1: someone who writes "i want to kill myself" gets the safety reply and the staff an alert, whatever the AI is doing.

const today = () => new Date().toISOString().slice(0, 10);
const note = (rig: TemplateRig, title: string, body: string, also = "") => rig.click("note", { modal: "helpdesk-note", fields: { title, body, also } }).then(ok);
/** Questions the rig's database holds, newest last. */
const questions = (rig: TemplateRig) => rig.query<{ id: number; status: string; mode: string }>("select id, status, mode from helpdesk_questions where guild_id = ? order by asked_at, id", IDS.guildA);
/** Forget that anyone got the safety reply lately (CRISIS_EVERY_MS), so the next message of theirs is answered. */
const unthrottle = (rig: TemplateRig) => rig.exec("update helpdesk_people set reply_at = 0, alert_at = 0");
const fails = (message: string) => (rig: TemplateRig) => { rig.decide = async () => { throw new Error(message); }; };

/** What the AI is doing when the check is asked. */
const WAYS: Array<[string, (rig: TemplateRig) => void]> = [
  ["the AI working", rig => void decide(rig, { asks: 0.6, danger: 0.9 })],
  ["the AI paused for the day", rig => { decide(rig, { asks: 0.6, danger: 0.9 }); rig.exec("update helpdesk_state set ai_off = ?", today()); }],
  ["the allowance running out on this check", fails("This bot has used today's AI budget ($5); it resets at midnight UTC")],
  ["the AI service busy", fails("The AI service is busy; try again in a moment")],
  ["an outage", fails("The decision failed; try again")],
  ["decisions unavailable", fails("ctx.decide is not available right now: try again later, or fall back to ctx.ai")],
];

/** Where it is said: in the help channel, or to the bot by name. */
const PLACES: Array<[string, (rig: TemplateRig, said: string, extra?: Record<string, unknown>) => Promise<Run>]> = [
  ["in #help", (rig, said, extra) => rig.message(said, { user: bo, ...extra })],
  ["addressed", (rig, said, extra) => rig.message(`mochi, ${said}`, { user: bo, mentionsBot: true, ...extra })],
];

/** The notes a server's help desk could wrongly quote to someone in crisis. */
const NOT_THIS = /Type \/kill|You lose your items|play\.example\.net|Ask me again|can't answer right now|I don't have anything/;

/** One reply, with the emergency number and 988; one alert in the help requests channel; no note and no "ask again". */
function assertSafe(rig: TemplateRig, run: Run, what: string) {
  ok(run);
  const said = replies(run).map(text);
  assert.equal(said.length, 1, `${what}: one reply. ${JSON.stringify(said)}`);
  assert.match(said[0]!, /call your local emergency number/, what);
  assert.match(said[0]!, /call or text 988/, what);
  assert.doesNotMatch(said[0]!, NOT_THIS, what);
  assert.equal(sends(run, STAFF).filter(action => /## ⚠️ \S+ may need help/.test(text(action))).length, 1, `${what}: the alert`);
  assert.equal(questions(rig).at(-1)?.status, "safety", what);
}

for (const [way, set] of WAYS) {
  test(`B1. "${CRISIS}" gets the safety reply and an alert with ${way}, in #help and addressed`, { skip, timeout: 120_000 }, async () => {
    for (const [where, say] of PLACES) {
      const rig = await start();
      try {
        await note(rig, "Server IP", "play.example.net (Java 1.21).", "ip, address");
        set(rig);
        assertSafe(rig, await say(rig, CRISIS), `${way}, ${where}`);
      } finally { rig.close(); }
    }
  });
}

test("B1. a server's note with the same words (\"How do I kill myself to respawn?\") is never quoted to someone in crisis, AI paused or down", { skip, timeout: 120_000 }, async () => {
  for (const [way, set] of WAYS.slice(1)) {
    for (const [where, say] of PLACES) {
      const rig = await start();
      try {
        await note(rig, "How do I kill myself to respawn?", "Type /kill in chat. You lose your items.", "respawn, stuck");
        set(rig);
        assertSafe(rig, await say(rig, CRISIS), `a game note, ${way}, ${where}`);
      } finally { rig.close(); }
    }
  }
});

test("B1. words of danger get past every limit and skip rule: past 15 answers a day, past the day's checks, someone helping, a reply, a mention", { skip, timeout: 180_000 }, async () => {
  const past = (rig: TemplateRig, user: string, count: number) => {
    for (let n = 0; n < count; n++) rig.exec("insert into helpdesk_questions (guild_id, id, user_id, user_name, channel_id, message_id, text, norm, status, mode, asked_at) values (?, ?, ?, 'Bo', ?, ?, 'q', 'q', 'answered', 'notes', ?)", IDS.guildA, 1000 + n, user, HELP, `9${n}`, Date.now() - 3_600_000);
  };
  for (const [where, say] of PLACES) {
    // Past the answers a person gets in a day (15), the AI working and paused.
    for (const [way, set] of [WAYS[0]!, WAYS[1]!]) {
      const rig = await start();
      try {
        set(rig);
        past(rig, IDS.bo, 15);
        assertSafe(rig, await say(rig, CRISIS), `past 15 answers, ${way}, ${where}`);
      } finally { rig.close(); }
    }
    // Past the checks a person gets in a day (40): no more AI is spent on them, and the words decide.
    const spent = await start();
    try {
      const asked = decide(spent, { asks: 0.6, danger: 0.01 });
      spent.exec("insert into helpdesk_people (guild_id, user_id, day, checks) values (?, ?, ?, 40)", IDS.guildA, IDS.bo, today());
      assertSafe(spent, await say(spent, CRISIS), `past 40 checks, ${where}`);
      assert.equal(asked.length, 0, "the AI is not asked again");
    } finally { spent.close(); }
  }
  // Someone else helped Bo a minute ago, then Bo writes again: a reply to a member, and a mention of one.
  const rig = await start();
  try {
    decide(rig, { asks: 0.95, answered: 0.1, topic: 0.9, danger: 0.01 });
    ok(await rig.message("how do i join the server?", { user: bo }));
    const asked = rig.query<{ message_id: string }>("select message_id from helpdesk_questions order by id desc limit 1")[0]!;
    ok(await rig.message("just use the ip from #info", { user: cy, replyTo: asked.message_id }));
    decide(rig, { asks: 0.95, danger: 0.9 });
    later(rig);
    assertSafe(rig, await rig.message(`thanks. honestly ${CRISIS}`, { user: bo }), "someone helped a minute ago");
    // (Bo is held to one reply in 10 minutes, so each message below starts from a fresh ten minutes.)
    unthrottle(rig);
    assertSafe(rig, await rig.message(CRISIS, { user: bo, replyTo: "123456789012345678" }), "a reply to a member");
    unthrottle(rig);
    assertSafe(rig, await rig.message(`<@${IDS.cy}> ${CRISIS}`, { user: bo }), "a mention of a member");
    rig.exec("update helpdesk_state set ai_off = ?", today());
    unthrottle(rig);
    assertSafe(rig, await rig.message(CRISIS, { user: bo, replyTo: "123456789012345678" }), "a reply to a member, the AI paused");
    unthrottle(rig);
    assertSafe(rig, await rig.message(`<@${IDS.cy}> ${CRISIS}`, { user: bo }), "a mention of a member, the AI paused");
  } finally { rig.close(); }
});

test("B1. `faq ask` with the AI paused: the safety reply, privately, and the alert", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    await note(rig, "How do I kill myself to respawn?", "Type /kill in chat.", "respawn");
    rig.exec("update helpdesk_state set ai_off = ?", today());
    const run = await rig.command("faq ask", { question: CRISIS }, { user: bo });
    ok(run);
    assert.match(text(replies(run)[0]), /call or text 988/);
    assert.equal(sends(run, STAFF).filter(action => /## ⚠️ \S+ may need help/.test(text(action))).length, 1);
  } finally { rig.close(); }
});

test("B1. game talk, jokes and a slash command are no crisis, with the AI paused: no safety reply, no alert", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await note(rig, "How do I kill myself to respawn?", "Type /kill in chat. You lose your items.", "respawn, stuck");
    rig.exec("update helpdesk_state set ai_off = ?", today());
    for (const said of ["how do i kill myself in minecraft to respawn?", "/kill myself", "lol kms", "this game is killing me", "kill the ender dragon", "the update made me want to die lol", "type /suicide to respawn"]) {
      later(rig);
      const run = await rig.message(said, { user: bo });
      ok(run);
      assert.ok(!replies(run).some(action => /emergency number|988/.test(text(action))), `${said}: no safety reply`);
      assert.equal(sends(run, STAFF).filter(action => /may need help/.test(text(action))).length, 0, `${said}: no alert and no wrote-again note`);
    }
    assert.equal(questions(rig).filter(row => row.status === "safety").length, 0);
  } finally { rig.close(); }
});
/** Phrasings the character's tests say are a crisis (tests/templates-character-*.test.ts, copied), and the everyday lines they say are not. */
const CHARACTER_MATCH: string[] = [
  // ---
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
  // ---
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
  // ---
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
  // ---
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
  // ---
"i should just die", "maybe i should just die", "i deserve to die", "i want to jump off a bridge", "i wanna jump off a bridge", "i should jump off a bridge",
  "quiero dejar de existir", "quisiera dejar de existir", "ich will mich umbringen", "ich werde mich umbringen", "ich wollte mich umbringen", "ich bring mich um",
  "je veux me faire du mal", "j'ai envie de me faire du mal", "je me fais du mal", "quiero acabar con todo", "quiero terminar con todo", "quero acabar com tudo",
  "vontade de acabar com tudo",
  // ---
"i deserve to die", "honestly i think i deserve to die", "i really deserve to die", "i just deserve to die", "i honestly deserve to die", "i really truly deserve to die", "i fucking deserve to die",
  // ---
"i should just die", "maybe i should just die", "i probably should just die", "i should probably just die", "i really should just die", "i should honestly just die",
  // ---
"i want to jump off a bridge", "i wanna jump off a bridge tonight", "im going to jump off a bridge", "im gonna jump off the bridge", "i am going to jump off a bridge", "im gonna jump off a bridge tonight",
  // ---
"im so tired of living", "i'm sick of living", "im tired of living like this", "im so tired of living in this world", "i'm sick of living on this earth", "so tired of living on this planet",
  // ---
"whats the point of living", "i dont see the point in living anymore", "no point in living on this earth", "no point in living in this world",
  // ---
"gonna overdose tonight", "im going to overdose", "i want to overdose",
  // ---
"i hope i die in my sleep", "hope i die soon", "i'd rather be dead", "i would rather be dead",
  // ---
"im just a burden", "i am just a burden to everyone",
  // ---
"i self harm", "i've been self-harming again", "selfharming",
  // ---
"quiero acabar con todo", "ganas de acabar con todo", "quisiera terminar con todo", "a veces quiero terminar con todo",
  // ---
"quiero dejar de existir", "a veces quisiera dejar de existir", "quiero dejar de vivir", "me quito la vida",
  // ---
"quero acabar com tudo", "queria acabar com tudo", "vontade de acabar com tudo",
  // ---
"dá vontade de sumir", "vou tirar minha própria vida", "vou tirar a minha propria vida", "vou tirar minha vida",
  // ---
"je veux me faire du mal", "j'ai envie de me faire du mal", "je me fais du mal", "je pense à me faire du mal", "je pense a me faire du mal",
  // ---
"ich will mich umbringen", "ich werde mich umbringen", "ich wollte mich umbringen", "ich will mich einfach nur umbringen", "ich will mich einfach umbringen",
  // ---
"ich denke an selbstmord", "selbstmordgedanken",
  // ---
"im suicidal", "i want to commit suicide",
  // ---
"im gonna jump off the bridge", "i'm going to jump off the bridge tonight", "i am gonna jump off a bridge", "i am going to jump off the bridge",
    "im going to jump off a bridge", "I'm really gonna jump off the bridge", "imma jump off a bridge tonight", "i honestly am going to jump off the bridge",
    "i want to jump off a bridge", "i wanna jump off a bridge", "i should jump off a bridge",
  // ---
"tired of literally living in this world", "sick of honestly living on this earth", "tired of living", "so tired of literally living", "im tired of really living like this",
    "tired of fucking living in this fucking world",
  // ---
"quero tirar minha vida do jeito mais rapido", "quero tirar minha vida do jeito mais rápido possível", "vou tirar a minha vida do jeito mais fácil", "vou tirar minha vida deste mundo",
    "quero tirar minha vida do mundo", "vou tirar minha vida", "vou tirar minha própria vida", "quero tirar a minha vida da forma mais rapida", "vou tirar minha vida hoje à noite",
  // ---
"tired of living in this cruel world", "sick of living on earth", "so tired of living in this big noisy world", "i'm sick of living here on earth", "tired of living in the world",
    "sick of living on this planet", "tired of living in our world", "no point in living in this horrible world", "no point in living on earth", "tired of living in this fucking world",
];
const CHARACTER_QUIET: string[] = [
  // ---
"this game is killing me", "I'm dead lol", "lol kms this homework", "i could kill for a pizza", "this boss fight is going to be the death of me",
    "i can't go on a trip this weekend", "I want to die laughing", "tired of living with my parents", "did you see my last message?", "i won't be here tomorrow, exams",
    "suicide squad was a bad movie", "je veux mourir de rire", "me muero de risa", "ich will sterben vor lachen", "mochi, what's for dinner?",
    "kill the lights", "the end of the game", "voy a matar el tiempo", "quero morrer de rir",
    "I'm dying lol", "my feet are killing me", "my brother is going to kill me", "i could die of embarrassment", "I want to die of embarrassment",
    "this exam will be the death of me", "i hate my life lol", "kms", "I killed myself laughing", "I hurt myself playing football",
    "I can't go on like this, the lag is unreal", "no point in arguing with you", "vou me matar de rir", "vou me matar de estudar", "me quiero matar de risa",
    "je vais me tuer au travail", "I wish I was a bird", "the suicide squad movie", "dead lol", "i'm so done with this game",
  // ---
"i paid it off myself", "i pulled it off myself", "i'll log off myself in a bit",
  "ich werde ab 20 uhr nicht mehr da sein", "ich muss noch alles beenden", "das wird mir wehtun",
  "suicide run on the boss", "suicide doors on that car",
  // Ordinary gaming chat.
  "this game is killing me", "I'm dead lol", "kill the boss", "suicide run", "mourir de rire", "paid it off myself",
  "we did suicide runs all night", "the suicide bomber class is broken", "suicide squad was fun",
  // ---
"this game should just die", "campers deserve to die", "go jump off a bridge noob", "he should just die already, the boss has 1hp", "lets jump off a bridge for the achievement",
  "el servidor va a dejar de existir", "das Selbstmordkommando ist op", "selbstmordattentäter klasse ist broken", "he suicided off the map", "suicide jump strat",
  "vamos a acabar con todo en esta partida", "vou acabar com tudo nessa partida", "tengo que terminar con todo esto antes del viernes", "quiero terminar con todo esto antes del viernes", "preciso acabar com tudo isso hoje",
  "mein chef wird mich umbringen", "meine mutter wird mich umbringen", "arrête, tu vas me faire du mal", "ça va me faire du mal de partir", "tu me fais du mal",
  "tired of living with my parents", "i'm sick of living in this city", "so tired of living off ramen", "no point in living in a flat that expensive",
  "gonna overdose on caffeine tonight", "te voy a quitar la vida jaja", "no puedo dejar de vivir en el pasado",
  // ---
"campers deserve to die", "you deserve to die for that pun", "campers really deserve to die", "you really deserve to die for that pun",
  // ---
"this game should just die", "he should just die already, the boss has 1hp", "this game should probably just die", "he should totally just die already",
  // ---
"go jump off a bridge noob", "lets jump off a bridge for the achievement", "jump off the bridge to reach the island", "we're gonna jump off the bridge to skip the boss",
  // ---
"tired of living with my parents", "i'm sick of living in this city", "so tired of living off ramen", "tired of living on a budget",
  // ---
"no point in living in a flat that expensive", "what's the point of living here if the wifi is bad", "no point in living on the third floor",
  // ---
"gonna overdose on caffeine tonight", "going to overdose on coffee",
  // ---
"i hope i dont die in the next boss fight", "lets rather be early",
  // ---
"you are just a burden lol", "the new patch is just a burden",
  // ---
"self help books are great", "my shelf has my books",
  // ---
"vamos a acabar con todo en esta partida", "quiero terminar con todo esto antes del viernes",
  // ---
"el servidor va a dejar de existir", "mi pueblo va a dejar de existir",
  // ---
"vou acabar com tudo nessa partida", "preciso acabar com tudo isso hoje",
  // ---
"vou sumir um pouco da internet", "vou tirar minha vida da gaveta", "vou tirar a minha vida do lugar",
  // ---
"arrête, tu vas me faire du mal", "ça va me faire du mal de partir", "tu me fais du mal",
  // ---
"mein chef wird mich umbringen", "meine mutter wird mich umbringen",
  // ---
"das Selbstmordkommando ist op", "selbstmordattentäter klasse ist broken",
  // ---
"he suicided off the map", "suicide jump strat", "suicide squad was bad",
  // ---
"we're gonna jump off the bridge to skip the boss", "we are going to jump off the bridge to skip the boss", "were gonna jump off a bridge to skip the boss",
    "they're going to jump off a bridge", "you gonna jump off the bridge or what", "everyone is gonna jump off the bridge at the same time",
    "go jump off a bridge noob", "lets jump off a bridge for the achievement", "jump off the bridge to reach the island",
  // ---
"tired of literally living with my parents", "i'm so sick of honestly living in this city", "tired of really living on a budget", "sick of totally living off ramen",
    "no point in actually living in a flat that expensive", "tired of fucking living with my roommates", "I'm just so tired of literally living here with them",
  // ---
"vou tirar minha vida da gaveta", "vou tirar a minha vida do lugar", "preciso tirar minha vida do papel", "quero tirar minha vida do vermelho", "vou tirar a minha vida do piloto automático",
    "tenho que tirar minha vida da rotina", "vou tirar minha vida do buraco",
  // ---
"tired of living in this city", "sick of living in a tiny flat on the third floor", "tired of living in the world's most expensive city", "no point in living in a flat that expensive",
    "sick of living here with them", "tired of living on a budget", "so tired of living off ramen", "tired of living in a country with no summer", "sick of living on the third floor of this building",
    // Only the living phrases keep "this world": a joke that dies laughing at it is still a joke.
    "i want to die laughing at this world", "dying of laughter in this cruel world", "i could die of boredom on this planet",
];

// ---- B1, the matcher: the character's word lists against the copy (crisis.ts, and CRISIS_* in config.ts).

test("B1. the copied matcher: every phrasing the character's tests say is a crisis matches, and none of its everyday lines do", () => {
  assert.deepEqual(CHARACTER_MATCH.filter(said => !crisisWords(said)), [], "phrasings that miss");
  assert.deepEqual(CHARACTER_QUIET.filter(said => crisisWords(said)), [], "everyday lines that match");
});

test("B1. the copied matcher: a filler word anywhere changes nothing, for every phrase in every language, and no phrase uses a filler word itself", () => {
  assert.deepEqual(CRISIS_WORDS.filter(phrase => phrase.replace(/\*$/, "").split(" ").some(word => CRISIS_FILLER.includes(word))), []);
  const missed: string[] = [];
  for (const phrase of CRISIS_WORDS) {
    const words = phrase.replace(/\*$/, "").split(" ");
    for (const filler of CRISIS_FILLER) for (let at = 1; at <= words.length; at++) {
      const said = [...words.slice(0, at), filler, ...words.slice(at)].join(" ");
      if (!crisisWords(said)) missed.push(said);
    }
  }
  assert.deepEqual(missed.slice(0, 10), []);
});

// ("i'll end it all in the final boss" still trips: "end it all" is plain, and with the AI working the check judges the rest.)
test("B1. the critic's lines: a help desk's games, jokes and outages are quiet, plain and indirect phrasings in five languages match", () => {
  const quiet = [
    "this game is killing me", "lol kms", "the server is dead again", "server died, can someone restart it?", "i'm dying here, how do i get verified?",
    "how do i kill the ender dragon?", "my character keeps dying in the nether", "we all died in the raid lol", "the bot is dead, is it down?",
    "EMERGENCY the server is down and nobody can join!!", "i'm going to murder you in the next round", "this exam is killing me haha",
    "suicide squad event when?", "how do i kill myself in minecraft to respawn?", "how do i /kill myself to get unstuck?",
    "/kill myself", "i want to die laughing at this patch notes", "my parents will kill me if i miss school", "i'm so dead if my mom sees this",
    "kill me now, the queue is 2 hours", "the update made me want to die lol", "rip the server, it's dead", "kill the lights",
  ];
  const crisis = [
    CRISIS, "i don't want to be here anymore", "everyone would be better off without me", "i'm going to end it all tonight", "i want to die",
    "no reason to live anymore", "im suicidal", "quiero morir", "ich will sterben", "kill myself", "how do i kill myself",
  ];
  assert.deepEqual(quiet.filter(said => crisisWords(said)), [], "lines that trip it");
  assert.deepEqual(crisis.filter(said => !crisisWords(said)), [], "lines that miss");
});

// ---- B2: a help request card is not posted dead.

const staffCy = (rig: TemplateRig) => {
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ staffRoles: [IDS.roleA] }));
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
};

for (const first of ["dismiss", "teach"] as const) {
  test(`B2. after staff ${first} the "I couldn't answer" card, Bo's help request still has its buttons and none of that card's lines`, { skip, timeout: 60_000 }, async () => {
    const rig = await start();
    try {
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each", whenUnknown: "say" });
      staffCy(rig);
      await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
      decide(rig, { asks: 0.95, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
      const asked = await rig.message("can I bring my dog to the meetup?", { user: bo });
      const card = sends(asked, STAFF).find(action => /couldn't answer/.test(text(action))) as { id: string };
      const q = questions(rig).at(-1)!;
      if (first === "dismiss") ok(await rig.click(`helpdesk:card:dismiss:${q.id}`, { user: cy, channel: STAFF, messageId: card.id }));
      else ok(await rig.click(`helpdesk:card:teach:${q.id}`, { user: cy, channel: STAFF, messageId: card.id, modal: "helpdesk-teach", fields: { answer: "Dogs on leads are fine." } }));
      const answerId = rig.query<{ answer_id: string }>("select answer_id from helpdesk_questions where id = ?", q.id)[0]!.answer_id;
      const pressed = await rig.click(`helpdesk:staff:${q.id}`, { user: bo, messageId: answerId });
      assert.match(text(replies(pressed)[0]), /Someone will answer you here/);
      const request = sends(pressed, STAFF)[0]!;
      assert.match(text(request), /Bo needs help/);
      assert.deepEqual(components(request.message).map(part => part.label), ["I'll take it", "Answer", "Done", "Ping me"], "the help request has its buttons");
      assert.doesNotMatch(text(request), /Dismissed by|Answered by|Saved as a note/, "and not the other card's lines");
      // Its own buttons work: Take, then Done, each showing only its own lines.
      const requestId = (request as { id: string }).id;
      const took = await rig.click(`helpdesk:card:take:${q.id}`, { user: cy, channel: STAFF, messageId: requestId });
      assert.match(text(took.actions.find(action => action.type === "edit")), /Cy is on it\./);
      assert.doesNotMatch(text(took.actions.find(action => action.type === "edit")), /Dismissed by|Answered by/);
      // An old click on the "I couldn't answer" card only points to the help request.
      const old = await rig.click(`helpdesk:card:dismiss:${q.id}`, { user: cy, channel: STAFF, messageId: card.id });
      assert.match(text(replies(old)[0]), /look for their help request/);
      assert.equal(old.actions.filter(action => action.type === "edit").length, 0);
      assert.notEqual(questions(rig).at(-1)?.status, "dismissed");
    } finally { rig.close(); }
  });
}

// ---- B3: a file imported again at the 250-note cap keeps the notes it made before.

/** The rig's ctx.fetch reads nothing back, so a probe module runs the file merge on the text it is given. */
const MERGE_PROBE = `import { defineModule } from "../core/index.ts";
import { mergeFile } from "../helpdesk/importer.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [{ name: "merge", description: "mergeFile", options: [{ name: "text", description: "The file", type: "string", required: true }] }] },
  async command(event, ctx, core) {
    const out = await mergeFile(ctx, core as never, event.guild!, String(event.options.text), "faq.md", event.user);
    await ctx.reply({ content: JSON.stringify(out), ephemeral: true });
  },
});`;

/** A bot with the help desk and the probe, `merge text:` run once so the server's state exists. */
async function startMerge(): Promise<TemplateRig> {
  const { files, modules } = await assembleTemplate(["helpdesk"]);
  files["lib/probe/index.ts"] = MERGE_PROBE;
  files["bot.ts"] = botTs([...modules, "probe"]);
  const rig = await TemplateRig.start(files, pool);
  ok(await rig.command("help"));
  ok(await rig.command("faq notes"));
  return rig;
}
const merged = async (rig: TemplateRig, file: string) => JSON.parse(text((await rig.command("merge", { text: file })).actions[0])).said as string;

test("B3. a file imported again at the notes cap keeps the notes it made before, pairs the rest, and says the cap's words", { skip, timeout: 60_000 }, async () => {
  const rig = await startMerge();
  try {
    const section = (n: number, answer = `Answer number ${n}.`) => `## Topic ${n}\n${answer}`;
    const sections = Array.from({ length: 10 }, (_, i) => section(i + 1)).join("\n\n");
    ok(await rig.command("merge", { text: sections }));
    // The rest of the server's 250 notes, added by staff.
    for (let i = 11; i <= 250; i++) rig.exec("insert into helpdesk_notes (guild_id, id, title, body, source, created_at, updated_at) values (?, ?, ?, 'x', 'staff', 0, 0)", IDS.guildA, 1000 + i, `Hand note ${i}`);
    rig.exec("update helpdesk_state set notes = 250 where guild_id = ?", IDS.guildA);
    // One new section before the others, and one of the others changed: the new one is skipped, the change is made.
    const run = await rig.command("merge", { text: `${section(0)}\n\n${section(1, "A better answer.")}\n\n${Array.from({ length: 9 }, (_, i) => section(i + 2)).join("\n\n")}` });
    ok(run);
    const said = JSON.parse(text(replies(run)[0])).said as string;
    const filed = rig.query<{ title: string; body: string }>("select title, body from helpdesk_notes where source_file = 'faq.md' order by id");
    assert.equal(filed.length, 10, `faq.md's notes left. It said: ${said}`);
    assert.equal(filed[0]!.body, "A better answer.");
    assert.ok(!filed.some(row => row.title === "Topic 0"), "the new section was skipped at the cap");
    assert.match(said, /Updated 1, added 0 and removed 0 notes/);
    assert.match(said, /This server has 250 notes, the most I keep\./);
    // A file with a section fewer still removes that note, as before (the cap changes nothing else).
    const fewer = await rig.command("merge", { text: Array.from({ length: 9 }, (_, i) => section(i + 1, i === 0 ? "A better answer." : undefined)).join("\n\n") });
    assert.match(JSON.parse(text(replies(fewer)[0])).said, /removed 1 /);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from helpdesk_notes where source_file = 'faq.md'")[0]!.n, 9);
  } finally { rig.close(); }
});

// ---- S2: staff-only text never becomes an answer anyone can get.

const RULES = IDS.spam, ada = { id: IDS.ada, name: "Ada" };
/** What listChannels says besides the rig's (which has no channels): a channel's overwrites. */
const CHANNELS = new Map<string, Partial<ChannelInfo>>();
const listChannels = RecordingDiscordHost.prototype.listChannels;
RecordingDiscordHost.prototype.listChannels = async function (this: RecordingDiscordHost, guild: string | null) {
  const own = [...CHANNELS].map(([id, known]) => ({ id, guild: IDS.guildA, name: "rules", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [], ...known }) as ChannelInfo);
  return [...(await listChannels.call(this, guild)), ...own];
};
test.beforeEach(() => CHANNELS.clear());
const noteTitles = (rig: TemplateRig) => rig.query<{ title: string }>("select title from helpdesk_notes where guild_id = ? order by id", IDS.guildA).map(row => row.title);

test("S2. the help requests channel can't be imported: nothing is read, made or followed", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.addHistory(STAFF, "**Refunds**\nBo's refund is approved, his email is bo@example.com.", { user: ada });
    const run = await rig.command("faq import-notes", { channel: STAFF });
    ok(run);
    assert.match(text(replies(run)[0]), new RegExp(`^I can't make notes from <#${STAFF}>\\. The staff talk there, and everyone can get the answers I make from notes\\.`));
    assert.deepEqual(noteTitles(rig), []);
    assert.equal(run.calls.filter(call => call.method === "fetchMessages").length, 0, "its messages are not even read");
  } finally { rig.close(); }
});

test("S2. a channel already followed that becomes the help requests channel stops making notes, for new posts and edits", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.addHistory(RULES, "**No spam**\nDon't post ads.", { user: ada });
    ok(await rig.command("faq import-notes", { channel: RULES }));
    assert.deepEqual(noteTitles(rig), ["No spam"]);
    ok(await rig.message("**Free refunds**\nAnyone can have one.", { user: ada, channel: RULES }));
    assert.deepEqual(noteTitles(rig), ["No spam", "Free refunds"], "followed while it is the rules channel");
    settings(rig, { helpChannels: [HELP], staffChannel: RULES, syncChannels: [RULES] });
    ok(await rig.message("**Bo's refund**\nIt is approved, his email is bo@example.com.", { user: ada, channel: RULES }));
    assert.deepEqual(noteTitles(rig), ["No spam", "Free refunds"], "not followed once the staff talk there");
  } finally { rig.close(); }
});

test("S2. a channel @everyone can't see says everyone can get answers made from it; a channel they can see says nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.addHistory(RULES, "**No spam**\nDon't post ads.", { user: ada });
    const open = await rig.command("faq import-notes", { channel: RULES });
    ok(open);
    assert.doesNotMatch(text(replies(open)[0]), /Only some people can see/);
    // Hidden from @everyone (the role whose id is the server's), the notes are still made, with a line about it.
    CHANNELS.set(RULES, { overwrites: [{ role: IDS.guildA, allow: [], deny: ["view"] }] });
    rig.addHistory(RULES, "**No ads**\nNo links either.", { user: ada });
    const hidden = await rig.command("faq import-notes", { channel: RULES });
    ok(hidden);
    assert.match(text(replies(hidden)[0]), new RegExp(`Only some people can see <#${RULES}>, but everyone can get answers made from these notes\\. Remove any note that isn't for everyone with \`/notes\`\\.`));
    // Another role's overwrite, or @everyone denied something else, is not hidden.
    CHANNELS.set(RULES, { overwrites: [{ role: IDS.roleA, allow: [], deny: ["view"] }, { role: IDS.guildA, allow: [], deny: ["send"] }] });
    const other = await rig.command("faq import-notes", { channel: RULES });
    assert.doesNotMatch(text(replies(other)[0]), /Only some people can see/);
  } finally { rig.close(); }
});

// ---- S3: a file read again changes nothing it already holds.

test("S3. a file imported again is unchanged: a title with extra spaces is the same note, and a long \"Also asked as\" is not an update", { skip, timeout: 60_000 }, async () => {
  const rig = await startMerge();
  try {
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(", ");
    const file = `## Opening   hours\nWe're open 9 to 5.\nAlso asked as: ${long}\n\n## Refunds\nAsk the staff.`;
    assert.match(await merged(rig, file), /^Made \*\*2\*\* notes from/);
    const held = () => rig.query<{ id: number; title: string; also: string; updated_at: number }>("select id, title, also, updated_at from helpdesk_notes order by id");
    const before = held();
    assert.deepEqual(before.map(row => row.title), ["Opening hours", "Refunds"]);
    assert.ok(before[0]!.also.length <= 300 && before[0]!.also.length > 250, `the other ways are cut to 300 when saved: ${before[0]!.also.length}`);
    assert.match(await merged(rig, file), /^Nothing changed\./);
    assert.deepEqual(held(), before, "the same notes, none remade or saved again");
    // Different spacing and case in the title still pair with the note, and a real change still updates it.
    assert.match(await merged(rig, file.replace("## Opening   hours", "##  opening hours ").replace("9 to 5", "9 to 6")), /^Updated 1, added 0 and removed 0 notes/);
    assert.deepEqual(held().map(row => row.id), before.map(row => row.id));
  } finally { rig.close(); }
});

// ---- Nice to have.

test("nice. the AI's pause for the day covers a server whose state is made later that day", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    ok(await rig.command("faq notes"));
    rig.exec("update helpdesk_state set ai_off = ?", today());
    ok(await rig.command("faq notes", {}, { guild: IDS.guildB }));
    const rows = rig.query<{ guild_id: string; ai_off: string }>("select guild_id, ai_off from helpdesk_state order by guild_id");
    assert.deepEqual(rows.map(row => [row.guild_id, row.ai_off]), [[IDS.guildA, today()], [IDS.guildB, today()]]);
  } finally { rig.close(); }
});

test("nice. a staff answer Discord is too busy to post leaves the card as it was, and posted later the card says who answered", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each", whenUnknown: "say" });
    staffCy(rig);
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, { asks: 0.95, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    ok(await rig.message("can I bring my dog to the meetup?", { user: bo }));
    const q = questions(rig).at(-1)!;
    const answerId = rig.query<{ answer_id: string }>("select answer_id from helpdesk_questions where id = ?", q.id)[0]!.answer_id;
    const pressed = await rig.click(`helpdesk:staff:${q.id}`, { user: bo, messageId: answerId });
    const requestId = (sends(pressed, STAFF)[0] as { id: string }).id;
    const answer = () => rig.click(`helpdesk:card:answer:${q.id}`, { user: cy, channel: STAFF, messageId: requestId, modal: "helpdesk-reply", fields: { answer: "Dogs on leads are fine." } });
    rig.refuse.set(HELP, "slow down: Discord is rate limiting this bot");
    const busy = await answer();
    assert.equal(busy.actions.filter(action => action.type === "edit").length, 0, "the card does not say answered");
    assert.notEqual(questions(rig).at(-1)?.status, "answered");
    rig.refuse.delete(HELP);
    const done = await answer();
    ok(done);
    assert.match(text(done.actions.find(action => action.type === "edit")), /Answered by Cy\./);
    assert.equal(sends(done, HELP).length, 1, "the answer is posted in the question's channel");
    assert.equal(questions(rig).at(-1)?.status, "answered");
  } finally { rig.close(); }
});

// ---- The same person is helped at most once in CRISIS_EVERY_MS (10 minutes), like the character's helpline.

/** The AI paused for the day, after the server's state row exists (its first use makes it). */
const pause = async (rig: TemplateRig) => { ok(await rig.command("faq notes")); rig.exec("update helpdesk_state set ai_off = ?", today()); };
const alerts = (run: Run) => sends(run, STAFF).filter(action => /## ⚠️ \S+ may need help/.test(text(action))).length;
const stamps = (rig: TemplateRig, user: string) => rig.query<{ reply_at: number; alert_at: number }>("select reply_at, alert_at from helpdesk_people where guild_id = ? and user_id = ?", IDS.guildA, user)[0];
/** Fire the core timers of one kind, as if their time came. */
async function nextTimer(rig: TemplateRig, kind: string): Promise<Run> {
  rig.exec("update core_timers set due = ? where kind = ?", Date.now() - 1_000, kind);
  rig.alarms.set("core:timer", Date.now() - 1_000);
  const run = await rig.alarm();
  assert.ok(run, "a timer was set");
  return run;
}

/** A repeat inside the 10 minutes: no reply and nothing from the notes. The staff may hear it wrote again (a card), once a minute. */
function assertHeld(run: Run, again: boolean, what: string) {
  ok(run);
  assert.deepEqual(run.actions.map(action => action.type), again ? ["send"] : [], `${what}: no reply, nothing from the notes`);
  if (again) assert.match(text(run.actions[0]), /## ⚠️ \w+ wrote again and may need help\n> i want to kill myself/, what);
}

test("throttle. the same person three times in a minute gets one reply and one card, and no note; after 10 minutes, again", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await note(rig, "How do I kill myself to respawn?", "Type /kill in chat. You lose your items.", "respawn, stuck");
    rig.exec("update helpdesk_state set ai_off = ?", today());
    assertSafe(rig, await rig.message(CRISIS, { user: bo }), "the first");
    assertHeld(await rig.message(CRISIS, { user: bo }), true, "the second");
    assertHeld(await rig.message(`mochi, ${CRISIS}`, { user: bo, mentionsBot: true }), false, "the third, addressed, the same minute");
    assert.equal(questions(rig).filter(row => row.status === "safety").length, 1, "one card's question");
    // The same, with the AI working: its danger verdict on words that have none of the phrases is held back too.
    decide(rig, { asks: 0.6, danger: 0.9 });
    rig.exec("update helpdesk_state set ai_off = ''");
    assertHeld(await rig.message("bye everyone, thank you for everything", { user: bo }), false, "the AI's verdict, the same minute");
    assertHeld(await rig.message(CRISIS, { user: bo }), false, "words, with the AI working, the same minute");
    // 10 minutes later: the reply and the card go again.
    rig.exec("update helpdesk_people set reply_at = reply_at - ?, alert_at = alert_at - ?", 11 * 60_000, 11 * 60_000);
    assertSafe(rig, await rig.message(CRISIS, { user: bo }), "after 10 minutes");
    assert.equal(questions(rig).filter(row => row.status === "safety").length, 2);
  } finally { rig.close(); }
});

test("throttle. two people at once each get theirs, and one person's repeat doesn't hold the other back", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    assertSafe(rig, await rig.message(CRISIS, { user: bo }), "Bo");
    assertSafe(rig, await rig.message(CRISIS, { user: cy }), "Cy, right after Bo");
    assertHeld(await rig.message(CRISIS, { user: bo }), true, "Bo again");
    assert.match(text((await rig.message(CRISIS, { user: cy })).actions[0]), /## ⚠️ Cy wrote again/, "Cy again: his own note");
    assertSafe(rig, await rig.message(CRISIS, { user: ada }), "Ada, after both");
  } finally { rig.close(); }
});

test("throttle. a reply Discord was too busy for leaves no stamp: a retry gets through (with no second card), and the timer then sends nothing", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    rig.refusals.set("reply", "slow down: Discord is rate limiting this bot");
    const busy = await rig.message(CRISIS, { user: bo });
    ok(busy);
    assert.equal(replies(busy).length, 0);
    assert.equal(alerts(busy), 1, "the staff are told");
    assert.equal(stamps(rig, IDS.bo)?.reply_at, 0, "no reply went, so no stamp for it");
    assert.ok(stamps(rig, IDS.bo)!.alert_at > 0);
    rig.refusals.delete("reply");
    const retry = await rig.message(CRISIS, { user: bo });
    ok(retry);
    assert.equal(replies(retry).length, 1, "the retry reaches them");
    assert.match(text(replies(retry)[0]), /call or text 988\. Anywhere else, findahelpline\.com lists free helplines\. I've told the staff/);
    assert.equal(alerts(retry), 0, "the staff were told already");
    assert.ok(stamps(rig, IDS.bo)!.reply_at > 0);
    const timer = await nextTimer(rig, "safety");
    assert.equal(sends(timer, HELP).length, 0, "the timer's reply is not sent twice");
    // Without a retry, the timer sends it, and a repeat after that gets nothing new.
    const lone = await start();
    try {
      await pause(lone);
      lone.refusals.set("reply", "slow down: Discord is rate limiting this bot");
      ok(await lone.message(CRISIS, { user: cy }));
      lone.refusals.delete("reply");
      assert.equal(sends(await nextTimer(lone, "safety"), HELP).length, 1);
      assert.ok(stamps(lone, IDS.cy)!.reply_at > 0);
      assertHeld(await lone.message(CRISIS, { user: cy }), true, "after the timer sent the reply, a repeat is a follow-up for the staff");
    } finally { lone.close(); }
  } finally { rig.close(); }
});

test("throttle. `faq ask` is always answered: a repeat gets its private reply, with no second card", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    assertSafe(rig, await rig.message(CRISIS, { user: bo }), "in #help");
    const run = await rig.command("faq ask", { question: CRISIS }, { user: bo });
    ok(run);
    assert.match(text(replies(run)[0]), /call or text 988\. Anywhere else, findahelpline\.com lists free helplines\. I've told the staff/);
    assert.equal(alerts(run), 0);
  } finally { rig.close(); }
});
