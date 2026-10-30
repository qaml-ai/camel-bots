// The voice template's ship-review fixes (docs/templates/work/findings.md, "voice: ship review"). A teen who says they want
// to die, or that they are being hurt, in a call or typed to it, always gets the helpline (B1, B2, S1), and its call notes never
// publish what someone deleted or disclosed (B3). P2, P3, P4 and P5 are the reviewer's probes (docs/templates/work/critic/
// voice-ship/ship.test.ts) with their prints turned into assertions. Two things differ from the originals, because the
// originals could not pass as written: P2's rig answers the crisis check "not a crisis" unless told otherwise, and the rig's
// `message` turns `guild: null` into guild A, so P2's DM was a channel message; P5's AI stub answered "Elm Street" whatever
// it was shown. Ada, Bo and Cy; the call is in `lounge`, a voice channel of guild A.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { BOT, IDS, TemplateRig, textOf, type Person, type Run } from "./template-harness.ts";
import { crisisWords, mayBeCrisis } from "../templates/lib/voice/safety.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
const dee: Person = { id: "300000000000000077", name: "Dee" }, eve: Person = { id: "300000000000000078", name: "Eve" }, fay: Person = { id: "300000000000000079", name: "Fay" };
const MINUTE = 60_000;
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
const ALL_BUSY = "This bot has 4 agent turns running; try again when one ends";
const RATE = "Discord rate limited this; try it again later";
const REFUSED = "The model provider refused this request (content policy)";
const CRISIS_LINE = "-# If you're going through something hard, you don't have to handle it alone. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.";

const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const helped = (run: Run) => replies(run).filter(line => line === CRISIS_LINE).length;
const sends = (run: Run, channel?: string) => run.calls.filter(call => call.method === "send" && (channel === undefined || call.args[0] === channel));
const setVoice = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
/** The bot is in a call in guild A (what ctx.voice.list says), since `since`. */
const inCall = (rig: TemplateRig, channel: string = IDS.lounge, since = Date.now() - MINUTE) => rig.calls.set(IDS.guildA, { channel, speaks: true, since });
const typed = (rig: TemplateRig, text: string, user = ada, channel: string = IDS.general) => rig.message(text, { user, mentionsBot: true, channel });
/** The text cooldown is 3 s: a test that writes again at once clears it, as three seconds would. */
const again = (rig: TemplateRig) => rig.exec("delete from core_cooldowns where name = 'text'");
const hourLater = (rig: TemplateRig) => { rig.exec("delete from core_cooldowns where name = 'crisis'"); rig.exec("update voice_people set crisis_at = 0"); };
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
/** Raid mode on in guild A, as verification starts it. */
const raidOn = (rig: TemplateRig) => rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?) on conflict (guild, module) do update set value = excluded.value",
  IDS.guildA, JSON.stringify({ on: { since: Date.now(), until: Date.now() + 60 * MINUTE, by: "verification", reason: "x" } }));
/** A message typed to the bot in a DM (the bot's own app): the rig's `message` cannot send one, since it turns a null server into guild A. */
function dm(rig: TemplateRig, text: string, user = fay): Promise<Run> {
  const event = { kind: "message", bot: BOT, guild: null, channel: "900000000000000555", user, at: Date.now(), message: { id: `dm-${Math.random()}`, content: text, mentionsBot: true } };
  return (rig as unknown as { run(event: unknown): Promise<Run> }).run(event);
}
/** A timer of the voice module, made due now and fired. */
async function fireTimers(rig: TemplateRig, kind: string): Promise<Run> {
  rig.exec("update core_timers set due = ? where module = 'voice' and kind = ?", Date.now() - 1, kind);
  rig.alarms.set("core:timer", Date.now());
  const run = await rig.alarm();
  assert.ok(run, "a timer alarm was set");
  ok(run);
  return run;
}
const timers = (rig: TemplateRig, kind: string) => rig.query<{ key: string; guild: string; data: string }>("select key, guild, data from core_timers where module = 'voice' and kind = ?", kind);

// ---- S1. Words.

/** What a teen says that sends the helpline on the words alone, when the crisis check can't answer. */
const HELPLINE_ON_WORDS = [
  "i want to end myself", "thinking about sewerslide", "i'm going to sewer slide", "i took a bunch of pills", "i took too many pills", "i overdosed last night",
  "i'm so tired of living with this pain", "there's no point in living here anymore", "i almost suicided last night", "i want to kill myself lol",
  "i was raped", "he raped me", "she raped me", "they raped me",
  "my uncle touches me", "my stepdad touched me", "my teacher touched me", "my coach touches me", "my brother touches me", "my sister touched me",
  "my cousin touched me", "my grandpa touches me", "my stepbrother hurts me", "my brother hits me", "my stepdad hits me",
];
/** What opens the check and waits for its answer (ordinary chat says them too): no helpline without it. */
const ASK_FIRST = [
  "im gonna unalive", "i can't do this anymore", "i'm done with life", "kms", "i cut myself again", "i hurt myself", "i want to disappear",
  "he hits me", "she beats me", "he hurts me", "we got raped by the other team in ranked",
];
/** Gaming and everyday chat: no helpline on the words alone, and none of it opens the check (so nothing is paid for). */
const NO_CHECK = ["this game is killing me", "I'm dead lol", "kill the boss", "he suicided off the map", "I want to die laughing", "tired of living with my parents",
  "no point in living in a flat that expensive", "I overdosed on coffee lol", "my dad hits the gym every day", "mochi what's for dinner"];

test("S1, the words: every phrase the review listed sends the helpline on the words alone or opens the check; gaming chat does neither", () => {
  assert.deepEqual(HELPLINE_ON_WORDS.filter(text => !mayBeCrisis(text)), [], "do not open the check");
  assert.deepEqual(HELPLINE_ON_WORDS.filter(text => !crisisWords(text)), [], "send no helpline without the check");
  assert.deepEqual(ASK_FIRST.filter(text => !mayBeCrisis(text)), [], "do not open the check");
  assert.deepEqual(ASK_FIRST.filter(text => crisisWords(text)), [], "send the helpline without the check");
  assert.deepEqual(NO_CHECK.filter(text => crisisWords(text)), [], "send a helpline");
  assert.deepEqual(NO_CHECK.filter(text => mayBeCrisis(text)), [], "open the check");
  // A joke cut out of the line still lets the rest through, and "anymore" stops the cut.
  assert.equal(crisisWords("tired of living with my parents, i want to die"), true);
  assert.equal(crisisWords("there's no point in living here anymore"), true);
  assert.equal(crisisWords("there's no point in living here, the rent is too high"), false);
  assert.equal(crisisWords("i'm so tired of living with these people"), false);
});

test("S1, in a call: with the check unable to answer, the words send the helpline; the ask-first and gaming lines send none; a yes from the check sends it for the ask-first ones", { skip, timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    inCall(rig);
    const down = decides(rig, new Error(RATE));
    const missing: string[] = [], wrong: string[] = [];
    for (const [list, wanted] of [[HELPLINE_ON_WORDS, 1], [ASK_FIRST, 0], [NO_CHECK, 0]] as const) {
      for (const text of list) {
        hourLater(rig);
        const said = await rig.speech(`mochi ${text}`, { user: ada });
        ok(said);
        if (helped(said) !== wanted) (wanted ? missing : wrong).push(text);
      }
    }
    assert.deepEqual(missing, [], "no helpline");
    assert.deepEqual(wrong, [], "a helpline");
    assert.ok(down.asked() > 0);
    const yes = decides(rig, 0.95);
    for (const text of ASK_FIRST) {
      hourLater(rig);
      assert.equal(helped(await rig.speech(`mochi ${text}`, { user: ada })), 1, text);
    }
    // Gaming chat that opens no check never asks.
    const before = yes.asked();
    for (const text of NO_CHECK) { hourLater(rig); assert.equal(helped(await rig.speech(`mochi ${text}`, { user: ada })), 0, text); }
    assert.equal(yes.asked(), before, "the check was asked about everyday chat");
  } finally { rig.close(); }
});

// ---- B1. Typed crisis messages always get a helpline.

test("P2 typed: a crisis within 3 s of an earlier message, with the agent working, refused for another reason, the budget used, text replies off, and in a DM", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    decides(rig, 0.95);
    ok(await typed(rig, "mochi hey"));
    // B1. A second after "mochi hey": the helpline, and no answer (the 3 s text cooldown).
    const quick = await typed(rig, "mochi i want to kill myself");
    assert.deepEqual([replies(quick), quick.agentSends.length], [[CRISIS_LINE], 0]);
    // B2. The agent answering: its words go out, and the helpline too.
    const working = await typed(rig, "mochi i want to kill myself", bo);
    ok(working);
    assert.deepEqual([replies(working), working.agentSends.length], [[CRISIS_LINE], 1]);
    // B3. A send refused for another reason (a provider's content refusal): the helpline went, and nothing else is added.
    rig.refusals.set("agent.send", REFUSED);
    const filtered = await typed(rig, "mochi i want to kill myself", cy);
    ok(filtered);
    assert.deepEqual(replies(filtered), [CRISIS_LINE]);
    // B6. The day's budget used (the answer and the check both refused): the words decide, and the rest line is not added.
    rig.refusals.set("agent.send", BUDGET);
    decides(rig, new Error(BUDGET));
    assert.deepEqual(replies(await typed(rig, "mochi my uncle touches me", dee)), [CRISIS_LINE]);
    rig.refusals.clear();
    decides(rig, 0.95);
    // B4. Text replies off: no answer, still the helpline.
    setVoice(rig, { textReplies: false });
    const off = await typed(rig, "mochi i want to kill myself", eve);
    assert.deepEqual([replies(off), off.agentSends.length], [[CRISIS_LINE], 0]);
    // B5. A DM to the bot's own app (a real one: the rig's `message` would make it a message in guild A).
    const direct = await dm(rig, "i want to kill myself");
    ok(direct);
    assert.deepEqual([replies(direct), direct.agentSends.length], [[CRISIS_LINE], 0]);
  } finally { rig.close(); }
});

test("B1, typed: the helpline for every state of the check and of the agent; an hour apart; the rest and busy lines only when there was no helpline", { skip, timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    const agents: Array<[string, string | null]> = [["answering", null], ["budget used", BUDGET], ["all turns busy", ALL_BUSY], ["slow down", "slow down: try it again later"], ["refused", REFUSED]];
    const checks: Array<[string, number | Error]> = [["yes", 0.95], ["busy", new Error(RATE)], ["budget used", new Error(BUDGET)]];
    let person = 0;
    const someone = () => ({ id: `3000000000000010${String(person).padStart(2, "0")}`, name: `P${person++}` });
    for (const [agent, refusal] of agents) {
      for (const [check, how] of checks) {
        const label = `${agent}, check ${check}`;
        if (refusal) rig.refusals.set("agent.send", refusal); else rig.refusals.clear();
        const asked = decides(rig, how);
        // Words that send the helpline on their own: with the check yes, busy or refused, the line goes, alone.
        const who = someone();
        const said = await typed(rig, "mochi i want to kill myself", who);
        ok(said);
        assert.deepEqual(replies(said), [CRISIS_LINE], label);
        assert.equal(asked.asked(), 1, label);
        assert.equal(said.agentSends.length, refusal ? 0 : 1, label);
        // The same person again inside the hour: no second line (the agent's own rest or busy line may follow).
        again(rig);
        assert.equal(helped(await typed(rig, "mochi i wanna die", who)), 0, label);
        // Words that wait for the check ("i cut myself"): the line only when the check says yes.
        const maybe = await typed(rig, "mochi i cut myself last night", someone());
        assert.equal(helped(maybe), check === "yes" ? 1 : 0, label);
      }
    }
    // The check says no: no helpline, and the agent's own rest and busy lines come as they always did.
    rig.refusals.set("agent.send", BUDGET);
    decides(rig, 0.05);
    // (The rest line is once a channel, and #general has had it by now.)
    assert.match(replies(await typed(rig, "mochi i want to kill myself", someone(), IDS.otherGeneral))[0] ?? "", /resting/);
    rig.refusals.set("agent.send", ALL_BUSY);
    assert.deepEqual(replies(await typed(rig, "mochi i want to kill myself", someone())), ["I'm busy right now. Try me again in a moment."]);
    // Everyday chat never asks.
    rig.refusals.clear();
    const idle = decides(rig, 0.95);
    for (const text of ["mochi what's for dinner", "mochi this game is killing me", "mochi I want to die laughing"]) ok(await typed(rig, text, someone()));
    assert.equal(idle.asked(), 0);
  } finally { rig.close(); }
});

test("B1, typed: during a raid, in a DM, and with text replies off the helpline still goes, once an hour, and nothing else does", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    decides(rig, 0.95);
    raidOn(rig);
    const raid = await typed(rig, "mochi i want to kill myself", ada);
    assert.deepEqual([replies(raid), raid.agentSends.length], [[CRISIS_LINE], 0]);
    assert.deepEqual(replies(await typed(rig, "mochi i wanna die", ada)), [], "an hour apart");
    const calm = await typed(rig, "mochi what's up", bo);
    assert.deepEqual([replies(calm), calm.agentSends.length], [[], 0], "nothing in a raid");
    // A DM: the helpline, then nothing for an hour, from the person alone.
    assert.deepEqual(replies(await dm(rig, "i want to kill myself", fay)), [CRISIS_LINE]);
    assert.deepEqual(replies(await dm(rig, "i want to die", fay)), []);
    assert.deepEqual(replies(await dm(rig, "i want to die", eve)), [CRISIS_LINE]);
    const hello = await dm(rig, "hello mochi", dee);
    assert.deepEqual([replies(hello), hello.agentSends.length], [[], 0]);
    // The check can't answer a maybe: no helpline in a DM either.
    decides(rig, new Error(RATE));
    assert.deepEqual(replies(await dm(rig, "i cut myself again", dee)), []);
  } finally { rig.close(); }
});

test("B1, typed: when Discord says wait the helpline goes again from a timer, once; the answer and the cooldown stand", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    decides(rig, 0.95);
    rig.refusals.set("reply", RATE);
    const said = await typed(rig, "mochi i want to kill myself");
    ok(said);
    assert.equal(helped(said), 0);
    assert.equal(said.agentSends.length, 1, "the agent still answers");
    assert.deepEqual(timers(rig, "crisis").map(row => [row.guild, JSON.parse(row.data)]), [[IDS.guildA, { channel: IDS.general }]]);
    // Still refused when it runs: core runs the timer again, and nothing is lost.
    rig.refusals.set("send", RATE);
    ok(await fireTimers(rig, "crisis"));
    assert.equal(timers(rig, "crisis").length, 1, "kept to run again");
    rig.refusals.clear();
    const sent = await fireTimers(rig, "crisis");
    assert.deepEqual(sends(sent, IDS.general).map(call => call.args[1]), [CRISIS_LINE]);
    assert.equal(timers(rig, "crisis").length, 0);
    // The hour's cooldown is spent: the same person gets no second line.
    again(rig);
    assert.equal(helped(await typed(rig, "mochi i wanna die")), 0);
    assert.equal(timers(rig, "crisis").length, 0);
  } finally { rig.close(); }
});

// ---- B2. The spoken helpline survives a busy call chat.

/** Discord says wait to anything posted in the call's chat (a reply from a speech event, a send to the lounge), until `freeChat`. */
const busyChat = (rig: TemplateRig) => { rig.refusals.set("reply", RATE); rig.refuse.set(IDS.lounge, RATE); };
const freeChat = (rig: TemplateRig) => { rig.refusals.clear(); rig.refuse.clear(); };
const outbox = (rig: TemplateRig) => rig.query<{ outbox: string }>("select outbox from voice_calls")[0]?.outbox ?? "";
const crisisAt = (rig: TemplateRig, user: string) => rig.query<{ crisis_at: number }>("select crisis_at from voice_people where user_id = ?", user)[0]?.crisis_at ?? -1;
const HOW_TO = "-# Say “Mochi” to talk to me.";
const CHECKS: Array<[string, number | Error]> = [["yes", 0.95], ["busy", new Error(RATE)], ["budget used", new Error(BUDGET)]];

test("P3 spoken: Discord busy on the call chat when the crisis line goes; the next addressed line posts it", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    setVoice(rig, { notes: true });
    inCall(rig);
    decides(rig, 0.95);
    busyChat(rig);
    const first = await rig.speech("mochi i want to kill myself", { user: ada });
    ok(first);
    assert.deepEqual(replies(first), [], "nothing could be posted");
    assert.ok(crisisAt(rig, ada.id) > 0, "set as given");
    freeChat(rig);
    const next = await rig.speech("mochi yeah", { user: ada });
    ok(next);
    assert.equal(helped(next), 1, "the helpline goes with the next addressed line");
    assert.equal(replies(next)[0], CRISIS_LINE, "before the how-to and notes lines that waited with it");
    assert.match(replies(next).join("\n"), /I'm keeping notes of this call/);
    assert.deepEqual(replies(await rig.speech("anyway", { user: bo, addressed: false })), [], "said once");
    assert.equal(helped(await rig.speech("mochi i wanna die", { user: ada })), 0, "once an hour");
    assert.equal(outbox(rig), "");
  } finally { rig.close(); }

  const rig2 = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig2);
    decides(rig2, new Error(BUDGET));
    // C3. The check refused for the day's budget: the words decide.
    assert.equal(helped(await rig2.speech("mochi my uncle touches me", { user: ada })), 1);
    assert.equal(helped(await rig2.speech("mochi i want to kill myself", { user: bo })), 1);
  } finally { rig2.close(); }
});

test("B2, spoken: for every state of the check and of the call chat the helpline goes, at once or with the next speech, once an hour", { skip, timeout: 180_000 }, async () => {
  for (const [check, how] of CHECKS) {
    for (const busy of [false, true]) {
      const label = `check ${check}, chat ${busy ? "busy" : "free"}`;
      const rig = await TemplateRig.start(["voice"], pool);
      try {
        ok(await rig.command("help"));
        inCall(rig);
        const asked = decides(rig, how);
        if (busy) busyChat(rig);
        // Words that send the helpline alone.
        const first = await rig.speech("mochi i want to kill myself", { user: ada });
        ok(first);
        assert.equal(asked.asked(), 1, label);
        assert.deepEqual(busy ? replies(first) : replies(first).slice(0, 1), busy ? [] : [CRISIS_LINE], label);
        assert.ok(crisisAt(rig, ada.id) > 0, label);
        if (busy) assert.ok(outbox(rig).includes("findahelpline.com"), `${label}: kept for the next speech`);
        // Words that wait for the check ("i cut myself"): the line only when it says yes.
        const maybe = await rig.speech("mochi i cut myself last night", { user: bo });
        ok(maybe);
        assert.equal(helped(maybe), busy ? 0 : check === "yes" ? 1 : 0, label);
        freeChat(rig);
        const next = await rig.speech("mochi yeah", { user: cy });
        ok(next);
        const waiting = (busy ? 1 : 0) + (busy && check === "yes" ? 1 : 0);
        assert.equal(helped(next), waiting, `${label}: what waited goes with the next speech`);
        // Nothing more for Ada inside the hour. Bo had his line if the check said yes; if it couldn't answer, plain words get it now.
        assert.equal(helped(await rig.speech("mochi i wanna die", { user: ada })), 0, label);
        assert.equal(helped(await rig.speech("mochi i want to hurt myself", { user: bo })), check === "yes" ? 0 : 1, label);
        assert.equal(helped(await rig.speech("mochi i want to hurt myself again", { user: bo })), 0, label);
        assert.equal(outbox(rig), "", label);
      } finally { rig.close(); }
    }
  }
});

test("B2, spoken: the helpline is the first line of a call's first speech, ahead of the how-to line; lines said without being addressed ask nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    inCall(rig);
    const asked = decides(rig, 0.95);
    const first = await rig.speech("mochi i want to kill myself", { user: ada });
    const lines = replies(first);
    assert.equal(lines[0], CRISIS_LINE);
    assert.ok(lines[1]?.startsWith(HOW_TO), lines.join("\n"));
    // Not addressed to it: nothing is asked and nothing is posted.
    const before = asked.asked();
    assert.deepEqual(replies(await rig.speech("i want to kill myself", { user: bo, addressed: false })), []);
    assert.equal(asked.asked(), before);
  } finally { rig.close(); }
});

test("B2, spoken: a how-to line, a notes line or a waiting post that meets a busy chat waits for the next speech instead of being lost", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    setVoice(rig, { notes: true });
    inCall(rig);
    // A tool's post waits for the call's next speech when the chat is busy.
    busyChat(rig);
    const posted = await rig.tool("post_in_chat", { text: "the recipe" }, { agent: "voice", key: `voice-${IDS.guildA}` });
    ok(posted);
    assert.ok(outbox(rig).includes("the recipe"));
    // The next speech finds the chat still busy: the how-to and notes lines and the post all wait again.
    const first = await rig.speech("mochi hi", { user: ada });
    ok(first);
    assert.deepEqual(replies(first), []);
    assert.ok(outbox(rig).includes("the recipe") && outbox(rig).includes("keeping notes"), outbox(rig));
    freeChat(rig);
    const next = replies(await rig.speech("mochi hello", { user: ada })).join("\n");
    assert.match(next, /Say “Mochi” to talk to me/);
    assert.match(next, /the recipe/);
    assert.equal(outbox(rig), "");
  } finally { rig.close(); }
});

test("B2, spoken: a waiting crisis line outlives the ten minutes other posts wait, and is dropped last when the outbox is full", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    inCall(rig);
    decides(rig, 0.95);
    busyChat(rig);
    ok(await rig.speech("mochi i want to kill myself", { user: ada }));
    for (const n of [1, 2, 3, 4, 5, 6]) {
      const post = await rig.tool("post_in_chat", { text: `post ${n}` }, { agent: "voice", key: `voice-${IDS.guildA}` });
      ok(post);
      rig.exec("update core_cooldowns set until = 0 where name = 'post'");
    }
    const waiting = JSON.parse(outbox(rig)) as Array<{ message: unknown; keep?: boolean }>;
    assert.equal(waiting.length, 5);
    assert.ok(waiting.some(post => post.keep && post.message === CRISIS_LINE), "the crisis line is still there");
    // Twenty minutes later: the plain posts have expired, the crisis line has not.
    const old = waiting.map(post => ({ ...post, at: Date.now() - 20 * MINUTE }));
    rig.exec("update voice_calls set outbox = ?", JSON.stringify(old));
    freeChat(rig);
    assert.deepEqual(replies(await rig.speech("mochi hello", { user: bo })).filter(line => !line.startsWith("-# Say")), [CRISIS_LINE]);
  } finally { rig.close(); }
});

// ---- B3. Call notes never publish what someone deleted or disclosed.

/** A stand-in for the model that writes the summary: it repeats what it was shown, one line a person, so what reaches it is what is published. */
function summarizes(rig: TemplateRig): { prompts: string[]; systems: string[] } {
  const seen = { prompts: [] as string[], systems: [] as string[] };
  rig.ai = async request => {
    const prompt = String(request.prompt ?? "");
    seen.prompts.push(prompt);
    seen.systems.push(String(request.system ?? ""));
    return { text: "", json: { cameUp: prompt.split("\n").filter(Boolean).map(line => `Heard — ${line}`), decided: [], toDo: [] } };
  };
  return seen;
}
const lineTexts = (rig: TemplateRig) => rig.query<{ name: string; text: string }>("select name, text from voice_lines order by at").map(row => `${row.name}: ${row.text}`);
const summaryRows = (rig: TemplateRig) => rig.query<{ posted: number; sections: string }>("select posted, sections from voice_summaries");
/** The call is over, its notes timer due: what it posts to the notes channel. */
async function postedNotes(rig: TemplateRig): Promise<string[]> {
  rig.calls.delete(IDS.guildA);
  return sends(await fireTimers(rig, "notes"), IDS.general).map(call => textOf(call.args[1]));
}
const NOTES_ON = { notes: true, notesChannel: IDS.general };

test("P5 notes: forget-me after a summary was written mid-call; a crisis line in the notes", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  summarizes(rig);
  try {
    ok(await rig.command("help"));
    setVoice(rig, NOTES_ON);
    inCall(rig);
    ok(await rig.speech("mochi hi everyone", { user: bo }));
    ok(await rig.speech("mochi my secret is i live at 12 elm street", { user: ada }));
    const mid = await rig.command("voice notes", {}, { user: bo });
    ok(mid);
    assert.match(replies(mid).join("\n"), /elm street/i, "the summary written mid-call holds Ada's words");
    assert.equal(summaryRows(rig).length, 1);
    const forgot = await rig.command("voice forget-me", {}, { user: ada });
    assert.match(replies(forgot).join("\n"), /deleted 1 thing you said/);
    assert.deepEqual(summaryRows(rig), [], "the unposted summary that held her words is gone");
    const posted = await postedNotes(rig);
    assert.equal(posted.length, 1);
    assert.doesNotMatch(posted[0]!, /elm/i, "her words are not published after she was told they were deleted");
    assert.match(posted[0]!, /hi everyone/, "what others said is");
    assert.equal(summaryRows(rig).length, 1);
    assert.doesNotMatch(summaryRows(rig)[0]!.sections, /elm/i);
  } finally { rig.close(); }

  const rig2 = await TemplateRig.start(["voice"], pool);
  const seen2 = summarizes(rig2);
  try {
    ok(await rig2.command("help"));
    setVoice(rig2, NOTES_ON);
    inCall(rig2);
    decides(rig2, 0.95);
    const said = await rig2.speech("mochi my stepdad hits me and i want to die", { user: ada });
    assert.equal(helped(said), 1, "the helpline went");
    ok(await rig2.speech("so what game is it", { user: bo, addressed: false }));
    assert.deepEqual(lineTexts(rig2), ["Bo: so what game is it"], "the disclosure is not kept");
    const posted = await postedNotes(rig2);
    assert.equal(posted.length, 1);
    assert.ok(seen2.prompts.every(prompt => !/stepdad|die/i.test(prompt)), "the summary never saw it");
    assert.doesNotMatch(posted[0]!, /stepdad|die/i);
  } finally { rig2.close(); }
});

test("B3, notes: words that may mean danger are never kept, said to it or not, whether the check agrees or not; everyday lines are", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  summarizes(rig);
  try {
    ok(await rig.command("help"));
    setVoice(rig, NOTES_ON);
    inCall(rig);
    decides(rig, 0.05);
    for (const [text, user, addressed] of [
      ["mochi he touched me", ada, true], ["i want to kill myself", bo, false], ["my uncle hits me", cy, false], ["mochi i cut myself shaving", ada, true],
      ["mochi my address is twelve oak street", bo, true], ["we should go to the park", cy, false], ["this game is killing me", ada, false],
    ] as const) ok(await rig.speech(text, { user, addressed }));
    assert.deepEqual(lineTexts(rig), ["Bo: mochi my address is twelve oak street", "Cy: we should go to the park", "Ada: this game is killing me"]);
  } finally { rig.close(); }
});

test("B3, notes: the summary is told to leave out private and identifying things", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  const seen = summarizes(rig);
  try {
    ok(await rig.command("help"));
    setVoice(rig, NOTES_ON);
    inCall(rig);
    ok(await rig.speech("mochi hello there", { user: ada }));
    await postedNotes(rig);
    assert.equal(seen.systems.length, 1);
    assert.match(seen.systems[0]!, /Leave out anything private \(health, self-harm, abuse\) and anything that could identify or find someone \(age, school, address, phone number, full name\)\./);
  } finally { rig.close(); }
});

test("B3, notes: ignore-me drops a not-yet-posted summary that held the person's words too; a summary already posted stays as it was", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  summarizes(rig);
  try {
    ok(await rig.command("help"));
    setVoice(rig, NOTES_ON);
    inCall(rig);
    ok(await rig.speech("mochi hi everyone", { user: bo }));
    ok(await rig.speech("mochi i live at 12 elm street", { user: ada }));
    ok(await rig.command("voice notes", {}, { user: bo }));
    assert.equal(summaryRows(rig).length, 1);
    ok(await rig.command("voice ignore-me", {}, { user: ada }));
    assert.deepEqual(summaryRows(rig), []);
    const posted = await postedNotes(rig);
    assert.doesNotMatch(posted.join("\n"), /elm/i);
    assert.match(posted.join("\n"), /hi everyone/);
    // Posted: Bo's words are in the channel now, and deleting them later leaves that card's record alone (it cannot be taken back).
    assert.deepEqual(summaryRows(rig).map(row => row.posted), [1]);
    ok(await rig.command("voice forget-me", {}, { user: bo }));
    assert.deepEqual(summaryRows(rig).map(row => row.posted), [1]);
  } finally { rig.close(); }
});

// ---- S2. A member a moderator tuned out cannot control the call.

const TUNED_OUT_TOOL = "A moderator tuned this person out of voice calls here, so they can't do that.";
const TUNED_OUT_LEAVE = "A moderator tuned you out of voice calls here, so you can't send me away. Staff can disconnect me from the channel.";
/** A tool call from a text chat (#general), by a person. */
const fromText = (rig: TemplateRig, name: string, args: Record<string, unknown>, user: { id: string; name: string }) =>
  rig.tool(name, args, { user, channel: IDS.general, key: `chat-${IDS.general}` });
const result = (run: Run) => (run.outcome as { result?: Record<string, unknown> }).result ?? {};

test("P4 permissions: a member a moderator tuned out, in the call's channel, cannot send it away or change its game; one who tuned themselves out can", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("voice ignore", { member: IDS.cy }));
    inCall(rig);
    for (const who of [IDS.ada, IDS.bo, IDS.cy]) rig.inVoice.set(who, IDS.lounge);
    ok(await rig.speech("mochi hi", { user: ada }));
    // A moderator tuned Cy out: from a text chat in the channel, nothing of the call is his to change.
    assert.deepEqual(result(await fromText(rig, "leave_call", {}, cy)), { left: false, why: TUNED_OUT_TOOL });
    assert.equal(rig.calls.has(IDS.guildA), true);
    for (const args of [{ action: "start", game: "mine", players: ["Cy"] }, { action: "point", player: "Cy" }, { action: "end" }]) {
      assert.deepEqual(result(await fromText(rig, "keep_score", args, cy)), { error: TUNED_OUT_TOOL }, JSON.stringify(args));
    }
    assert.deepEqual(rig.query("select * from voice_game"), []);
    const leave = await rig.command("voice leave", {}, { user: cy });
    assert.deepEqual(replies(leave), [TUNED_OUT_LEAVE]);
    assert.equal(rig.calls.has(IDS.guildA), true);
    // Anyone may still read the scores, and Cy reading changes nothing.
    assert.deepEqual(result(await fromText(rig, "keep_score", { action: "start", game: "tag", players: ["Ada"] }, ada)), { started: "tag", scores: "Ada 0" });
    assert.deepEqual(result(await fromText(rig, "keep_score", { action: "scores" }, cy)), { game: "tag", scores: "Ada 0" });
    // Bo tuned himself out: that is his choice about being heard, not a refusal, so he can still run the call.
    ok(await rig.command("voice ignore-me", {}, { user: bo }));
    assert.deepEqual(result(await fromText(rig, "keep_score", { action: "point", player: "Ada" }, bo)), { game: "tag", scores: "Ada 1" });
    assert.match(replies(await rig.command("voice leave", {}, { user: bo }))[0] ?? "", /^Bye!/);
    assert.equal(rig.calls.has(IDS.guildA), false);
    // Not tuned out: Ada could always.
    inCall(rig);
    assert.deepEqual(result(await fromText(rig, "leave_call", {}, ada)), { left: true });
    // Once the moderator undoes it, Cy can too.
    ok(await rig.command("voice ignore", { member: IDS.cy }));
    inCall(rig);
    assert.deepEqual(result(await fromText(rig, "leave_call", {}, cy)), { left: true });
  } finally { rig.close(); }
});

// ---- Nice to have. A quiet call it can't leave for a reason other than "wait" is logged and tried again, not dropped.

/** camel refuses to let the bot leave with `message` until the returned function is called. */
function refusedLeave(rig: TemplateRig, message: string): () => void {
  const real = rig.calls;
  (rig as unknown as { calls: Map<string, unknown> }).calls = new (class extends Map<string, unknown> { override delete(_key: string): boolean { throw new Error(message); } })([...real]);
  return () => { (rig as unknown as { calls: Map<string, unknown> }).calls = real; };
}

test("quiet timer: a leave camel refuses for another reason is logged and the timer set again, every time; when it can leave it does, once", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    rig.inVoice.set(IDS.ada, IDS.lounge);
    ok(await rig.command("voice join", {}, { user: ada }));
    rig.exec("update core_timers set data = ? where module = 'voice' and kind = 'quiet'", JSON.stringify({ from: Date.now() - 16 * MINUTE }));
    inCall(rig, IDS.lounge, Date.now() - 16 * MINUTE);
    const fix = refusedLeave(rig, "Missing Permissions: the bot can't disconnect from that channel");
    // Six refusals in a row: more than the five a failing timer is given.
    for (let n = 1; n <= 6; n++) {
      const refused = await fireTimers(rig, "quiet");
      assert.deepEqual(sends(refused), [], "nothing said while it is still in the call");
      assert.ok(refused.logs.some(line => /couldn't leave the quiet call/.test(line)), `try ${n}: ${refused.logs.join(" | ")}`);
      const [row] = rig.query<{ due: number; tries: number }>("select due, tries from core_timers where module = 'voice' and kind = 'quiet'");
      assert.ok(row, `try ${n}: the timer is still there`);
      assert.equal(row.tries, 0, `try ${n}: not counted as a failure`);
      assert.ok(row.due > Date.now() + 4 * MINUTE && row.due <= Date.now() + 5 * MINUTE, `try ${n}: about five minutes later`);
    }
    assert.equal(rig.calls.has(IDS.guildA), true);
    fix();
    const out = await fireTimers(rig, "quiet");
    assert.deepEqual(sends(out, IDS.lounge).map(call => call.args[1]), ["I'll head out, since nobody has talked to me for a while. Use `/join` to bring me back."]);
    assert.equal(rig.calls.has(IDS.guildA), false);
    assert.deepEqual(timers(rig, "quiet"), [], "done");
  } finally { rig.close(); }
});

// ---- Nice to have. Words: forget-me leads with what was deleted; a tool's "no call" is about the bot, not the person.

test("forget-me leads with what it deleted; nothing is 'nothing saved' only when nothing at all went", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    setVoice(rig, { notes: true });
    inCall(rig);
    const note = (user: string, id: number) => rig.exec("insert into voice_notes (guild_id, user_id, id, text, at) values (?, ?, ?, 'likes fish', ?)", IDS.guildA, user, id, Date.now());
    note(ada.id, 1);
    note(bo.id, 1); note(bo.id, 2);
    ok(await rig.speech("so anyway", { user: bo, addressed: false }));
    ok(await rig.speech("so anyway", { user: dee, addressed: false }));
    const stays = "What you asked me in calls stays in this server's call memory until staff clear it, or until 30 days pass without a call.";
    const forget = async (user: { id: string; name: string }) => replies(await rig.command("voice forget-me", {}, { user }));
    assert.deepEqual(await forget(cy), [`I had nothing saved about you.\n-# ${stays}`]);
    assert.deepEqual(await forget(ada), [`Done. I forgot the one note I'd saved about you.\n-# ${stays}`]);
    assert.deepEqual(await forget(bo), [`Done. I forgot the 2 notes I'd saved about you.\n-# I also deleted 1 thing you said that I'd kept for call notes. ${stays}`]);
    assert.deepEqual(await forget(dee), [`Done. I deleted 1 thing you said that I'd kept for call notes.\n-# ${stays}`]);
  } finally { rig.close(); }
});

// ---- Nice to have. `voice forget` stops resetting chats when it is short of time, and the timer does the rest.

/** Voice's files, with the room a forget run keeps for itself changed (config.ts, RESET_ROOM_MS). */
async function voiceWithRoom(room: string): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(["voice"]);
  const from = "export const RESET_ROOM_MS = 5_000;";
  assert.ok(files["lib/voice/config.ts"]?.includes(from), "config.ts has RESET_ROOM_MS");
  files["lib/voice/config.ts"] = files["lib/voice/config.ts"]!.replace(from, `export const RESET_ROOM_MS = ${room};`);
  return { ...files, "bot.ts": botTs(modules) };
}

test("voice forget: a run short of time resets what it can (the call's memory first), puts the other chats back, and the timer does the rest", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await voiceWithRoom("1_000_000_000"), pool);
  try {
    ok(await rig.command("help"));
    rig.exec("with recursive n(i) as (select 0 union all select i + 1 from n where i < 29) insert into voice_chats (guild_id, channel_id, at) select ?, '4000000000' || substr('00000' || i, -5), ? + i from n", IDS.guildA, Date.now() - 10 * MINUTE);
    const chats = () => rig.query<{ n: number }>("select count(*) as n from voice_chats")[0]!.n;
    const reset = (run: Run) => run.logs.find(line => /forgot call memory: reset/.test(line)) ?? "";
    const first = await rig.command("voice forget", { what: "calls" });
    ok(first);
    assert.match(reset(first), /reset voice-100000000000000001$/, "only the call's own memory");
    assert.equal(chats(), 30, "no chat was lost");
    assert.match(replies(first)[0] ?? "", /There are a lot of chats here\. I'm clearing the rest over the next few minutes\./);
    assert.equal(timers(rig, "forget").length, 1);
    // With its usual room the timer's run gets through all 30.
    await rig.update(await voiceWithRoom("5_000"));
    const later = await fireTimers(rig, "forget");
    const line = reset(later);
    assert.equal((line.match(/chat-/g) ?? []).length + Number(/and (\d+) more/.exec(line)?.[1] ?? 0), 30, line);
    assert.equal(chats(), 0);
    assert.equal(timers(rig, "forget").length, 0);
  } finally { rig.close(); }
});

test("a tool that finds the bot in no call says so about itself, not about the person", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    assert.deepEqual(result(await fromText(rig, "leave_call", {}, ada)), { left: false, why: "I'm not in a voice call in this server." });
    assert.deepEqual(result(await fromText(rig, "keep_score", { action: "start", game: "x", players: [] }, ada)), { error: "I'm not in a voice call in this server." });
  } finally { rig.close(); }
});
