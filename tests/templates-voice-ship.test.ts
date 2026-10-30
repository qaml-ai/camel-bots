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
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { crisisWords, mayBeCrisis } from "../templates/lib/voice/safety.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const dee = { id: "300000000000000077", name: "Dee" }, eve = { id: "300000000000000078", name: "Eve" }, fay = { id: "300000000000000079", name: "Fay" };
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
const typed = (rig: TemplateRig, text: string, user = ada) => rig.message(text, { user, mentionsBot: true });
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
