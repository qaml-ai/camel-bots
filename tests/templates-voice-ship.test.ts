// The voice template's fixes from its review before it shipped: a busy call chat doesn't lose what it posts (B2), its
// call notes never publish what someone deleted or disclosed (B3), and a member a moderator tuned out cannot control
// the call (S2). P4 and P5 are the reviewer's probes with their prints turned into assertions. One thing differed from
// the probe as first written, because it could not pass as written: P5's AI stub answered "Elm Street" whatever it was
// shown. Ada, Bo and Cy; the call is in `lounge`, a voice channel of guild A.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { IDS, TemplateRig, textOf, type Person, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
const dee: Person = { id: "300000000000000077", name: "Dee" };
const MINUTE = 60_000;
const RATE = "Discord rate limited this; try it again later";

const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const sends = (run: Run, channel?: string) => run.calls.filter(call => call.method === "send" && (channel === undefined || call.args[0] === channel));
const setVoice = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
/** The bot is in a call in guild A (what ctx.voice.list says), since `since`. */
const inCall = (rig: TemplateRig, channel: string = IDS.lounge, since = Date.now() - MINUTE) => rig.calls.set(IDS.guildA, { channel, speaks: true, since });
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

// ---- B2. A busy call chat: lines wait for the next speech instead of being lost.

/** Discord says wait to anything posted in the call's chat (a reply from a speech event, a send to the lounge), until `freeChat`. */
const busyChat = (rig: TemplateRig) => { rig.refusals.set("reply", RATE); rig.refuse.set(IDS.lounge, RATE); };
const freeChat = (rig: TemplateRig) => { rig.refusals.clear(); rig.refuse.clear(); };
const outbox = (rig: TemplateRig) => rig.query<{ outbox: string }>("select outbox from voice_calls")[0]?.outbox ?? "";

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
const summaryRows = (rig: TemplateRig) => rig.query<{ posted: number; sections: string }>("select posted, sections from voice_summaries");
/** The call is over, its notes timer due: what it posts to the notes channel. */
async function postedNotes(rig: TemplateRig): Promise<string[]> {
  rig.calls.delete(IDS.guildA);
  return sends(await fireTimers(rig, "notes"), IDS.general).map(call => textOf(call.args[1]));
}
const NOTES_ON = { notes: true, notesChannel: IDS.general };

test("P5 notes: forget-me after a summary was written mid-call", { skip, timeout: 120_000 }, async () => {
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
