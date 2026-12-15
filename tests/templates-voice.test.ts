// The voice template (templates/lib/voice/, docs/templates/voice-character.md): it checks clean alone and composed, and
// the spec's acceptance scenarios (section 13) run through the real runtime as a preview runs a bot
// (tests/template-harness.ts): its manifest and first agent, the commands, what's said in calls, the tools, text
// replies, call notes and forgetting. Ada, Bo and Cy; the call is in `lounge`, a voice channel of guild A.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { botAiUsed } from "../src/app/ai-back.ts";
import { HostError } from "../src/discord/manage.ts";
import { commandCharacters } from "../src/discord/commands.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { BOT, BUNDLE_BUDGET, bundleSize, checkBot, checkBotClean, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { TOOLS } from "../templates/lib/voice/tools.ts";
import { COMMAND_LIST } from "../templates/lib/voice/commands.ts";
import { INSTRUCTIONS } from "../templates/lib/voice/instructions.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
test.after(() => pool.close());

const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
/** Another voice channel of guild A. */
const GAMING = "200000000000000022";
const MINUTE = 60_000;
/** The day-only words also work on older platforms without the limit tag. */
const JOIN_BUDGET = "This bot has used today's free AI budget, and its owner has no credits left. Listening comes back at midnight UTC, or as soon as they buy credits.";
const SEND_BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";

const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const voiceCalls = (run: Run, method: string) => run.voice.filter(call => call.method === method);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const isPrivate = (run: Run) => (lastMessage(run) as { ephemeral?: boolean } | undefined)?.ephemeral === true;
const sends = (run: Run, channel?: string) => run.calls.filter(call => call.method === "send" && (channel === undefined || call.args[0] === channel));
const HINT = "-# Say “Mochi” to talk to me. To send me away, use `/leave`. To stop me hearing you, use `/ignore-me`.";
const NOTES_LINE = "-# I'm keeping notes of this call. What people say here is kept as text for 7 days, for a summary. To stop me hearing you, use `/ignore-me`.";

/** Voice's settings in a server, stored as /settings stores them. */
const setVoice = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
/** The bot is in a call in guild A (what ctx.voice.list says), since `since`. */
const inCall = (rig: TemplateRig, channel: string = IDS.lounge, since = Date.now() - MINUTE) => rig.calls.set(IDS.guildA, { channel, speaks: true, since });
const callRow = (rig: TemplateRig) => rig.query<Record<string, number | string>>("select * from voice_calls where guild_id = ?", IDS.guildA)[0];

/**
 * A tool call from the voice in a live call, as camel makes it: the server from its agent's key ("voice-<server>"), and
 * no user or channel (src/api/agent-tools.ts). The rig's own `tool()` always has a user and a channel, as a text chat's.
 */
function callTool(rig: TemplateRig, name: string, args: Record<string, unknown> = {}, guild: string = IDS.guildA): Promise<Run> {
  const event = { kind: "tool", bot: BOT, at: Date.now(), name, args, guild, channel: null, user: null, call: { id: `call-${Math.random()}`, agent: { name: "voice", key: `voice-${guild}` }, turn: null } };
  return (rig as unknown as { run(event: unknown): Promise<Run> }).run(event);
}
const result = (run: Run) => (run.outcome as { result?: Record<string, unknown> }).result ?? {};

/** Voice's files with a line of a file changed (its config, say), as camel-builder changes them. */
async function voiceWith(edits: Record<string, [string, string]>, ids: string[] = ["voice"], order?: string[]): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(ids);
  for (const [path, [from, to]] of Object.entries(edits)) {
    assert.ok(files[path]?.includes(from), `${path} has ${from}`);
    files[path] = files[path]!.replace(from, to);
  }
  if (order) files["bot.ts"] = botTs(order);
  return order ? files : { ...files, "bot.ts": botTs(modules) };
}

test("voice, alone and composed, checks clean: no problems, no warnings; its size, commands and typecheck time", { skip, timeout: 180_000 }, async () => {
  const core = (await bundleSize([], pool)).bytes;
  for (const ids of [["voice"], ["voice", "leveling"]]) {
    const { files, problems } = await assembleTemplate(ids);
    assert.deepEqual(problems, [], ids.join("+"));
    const checked = await checkBotClean(files, { pool });
    assert.deepEqual(checked.problems, [], `${ids.join("+")}: problems`);
    assert.deepEqual(checked.warnings, [], `${ids.join("+")}: warnings`);
    const budget = checked.commands!;
    assert.ok(budget.characters <= budget.limits.characters && budget.top <= budget.limits.top, JSON.stringify(budget));
    if (ids.length === 1) assert.ok(checked.bundleBytes - core <= BUNDLE_BUDGET.module("voice"), `voice adds ${checked.bundleBytes - core} bytes`);
    console.log(JSON.stringify({ template: ids.join("+"), ownBytes: checked.bundleBytes - core, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: { total: budget.total, top: budget.top, characters: budget.characters } }));
  }
});

test("1, 3. The manifest: listen, speak, autoJoin, wake words, addressed messages, the voice agent with exactly its seven tools, no other flags; TALKS false: no speak", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    const manifest = rig.version.manifest;
    assert.equal(manifest.listen, true);
    assert.equal(manifest.speak, true);
    assert.equal(manifest.autoJoin, true);
    assert.deepEqual(manifest.wakeWords, ["mochi"]);
    assert.equal(manifest.messageEvents, "addressed");
    for (const flag of ["roles", "messages", "moderation", "moveMembers", "playAudio", "recordVoice"] as const) assert.equal(manifest[flag], undefined, flag);
    const agent = manifest.agents?.voice;
    assert.equal(agent?.thinking, "off");
    assert.deepEqual(agent?.builtins, ["web"]);
    assert.deepEqual(agent?.limits, { maxSeconds: 60, maxUsd: 0.05, contextTokens: 20_000 });
    assert.deepEqual([...agent!.tools!].sort(), ["forget", "keep_score", "leave_call", "post_in_chat", "recall", "remember", "server_info"]);
    assert.equal(Object.keys(manifest.agents ?? {})[0], "voice");
  } finally { rig.close(); }
  assert.ok(INSTRUCTIONS.length < 2_500, `instructions are ${INSTRUCTIONS.length} characters`);
  assert.match(INSTRUCTIONS, /^You are Mochi, a cheerful cat who loves fish, naps and gossip\./);
  assert.match(INSTRUCTIONS, /Answer in the language people speak to you\./);
  for (const [name, tool] of Object.entries(TOOLS)) assert.ok(tool.description.length <= 160, `${name}: ${tool.description.length} characters`);
  const characters = commandCharacters(COMMAND_LIST);
  assert.ok(characters < 600, `voice's commands are ${characters} characters`);
  console.log(JSON.stringify({ instructions: INSTRUCTIONS.length, commandCharacters: characters, longestTool: Math.max(...Object.values(TOOLS).map(tool => tool.description.length)) }));

  const quiet = await TemplateRig.start(await voiceWith({ "lib/voice/config.ts": ["export const TALKS: boolean = true;", "export const TALKS: boolean = false;"] }), pool);
  try {
    assert.equal(quiet.version.manifest.listen, true);
    assert.equal(quiet.version.manifest.speak, undefined);
  } finally { quiet.close(); }
});

// A character and a help desk as modules of their own, composed before voice (as their order never puts them), with
// the registry and bus answers ai-character's spec gives them.
const CHARACTER_PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "character", title: "Character",
  manifest: { agents: { character: { instructions: "You are Mochi in text." } } },
  migrations: ["create table if not exists character_notes (guild_id text not null, user_id text not null, text text not null, primary key (guild_id, user_id, text))"],
  api: (ctx) => ({
    persona: { name: "Mochi", names: ["mochi"], oneLine: "a cat", spoken: "purrs" },
    notesAbout: async (guild, user) => (await ctx.sql.query<{ text: string }>("select text from character_notes where guild_id = ? and user_id = ?", guild, user)).map(row => row.text),
    serverNotes: async () => "The character's server facts.",
    memoryOn: async () => true,
  }),
  on: {
    "character:remember": async (data, ctx) => { await ctx.sql.exec("insert into character_notes (guild_id, user_id, text) values (?, ?, ?)", data.guild, data.user, data.text); return { saved: true }; },
    "character:forget": async (data, ctx) => (await ctx.sql.exec("delete from character_notes where guild_id = ? and user_id = ?", data.guild, data.user)).changes,
  },
});
`;
const HELPDESK_PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "helpdesk", title: "Help desk",
  manifest: { agents: { helpdesk: { instructions: "Answer from the notes." } } },
  api: () => ({ notesFor: async () => "", handoffFor: async () => null, noteCount: async () => 0 }),
});
`;

test("2. With the character and the help desk composed first, voice's agent is still the bot's first; notes go to the character, its settings leave voice's page, and voice leaves text to them", { skip, timeout: 60_000 }, async () => {
  const files = await voiceWith({}, ["voice"], ["character", "helpdesk", "voice"]);
  files["lib/character/index.ts"] = CHARACTER_PROBE;
  files["lib/helpdesk/index.ts"] = HELPDESK_PROBE;
  const rig = await TemplateRig.start(files, pool);
  try {
    assert.deepEqual(Object.keys(rig.version.manifest.agents ?? {}), ["voice", "character", "helpdesk"]);
    // Ada spoke in the call; the voice saves a note for her: it is the character's now.
    inCall(rig);
    ok(await rig.speech("mochi, hi", { user: ada }));
    const saved = await callTool(rig, "remember", { asker: "Ada", note: "likes jazz" });
    ok(saved);
    assert.deepEqual(result(saved), { saved: true });
    assert.deepEqual(rig.query("select text from character_notes"), [{ text: "likes jazz" }]);
    assert.deepEqual(rig.query("select * from voice_notes"), []);
    assert.deepEqual((result(await callTool(rig, "recall", { asker: "Ada" })) as { notes: string[] }).notes, ["likes jazz"]);
    assert.equal((result(await callTool(rig, "server_info")) as { whatToKnow: string }).whatToKnow, "The character's server facts.");
    assert.match(replies(await rig.command("voice forget-me", {}, { user: ada }))[0]!, /^Done\. I forgot the one note I'd saved about you\./);
    assert.match(replies(await rig.command("voice forget", { what: "notes" }))[0]!, /are the character's in this bot/);
    // /settings' Voice page: What it should know, Remembers when asked and Answers when typed to are the others'.
    const page = textOf(lastMessage(await rig.click("core:s:go:voice:0")));
    assert.match(page, /Leaves a quiet call after/);
    assert.doesNotMatch(page, /What it should know|Remembers when asked|Answers when typed to/);
    // A message for the bot: voice sends nothing (the character answers text).
    ok(await rig.message("mochi, hello?", { mentionsBot: true }));
    assert.deepEqual(rig.agentSends.filter(send => send.name === "voice"), []);
  } finally { rig.close(); }
});

test("4-8. voice join and leave: the caller's channel with no style or voice and a hello; not in voice; the budget; camel's other refusals; busy elsewhere, a quiet move, already there; leave only from the call", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    // 4. Ada is in the lounge; the bot isn't in voice.
    rig.inVoice.set(IDS.ada, IDS.lounge);
    const joined = await rig.command("voice join", {}, { user: ada });
    ok(joined);
    const [join] = voiceCalls(joined, "join");
    assert.equal(join!.args[0] ?? null, null, "no channel: the caller's");
    assert.equal(JSON.stringify(join!.args[1] ?? {}).match(/style|voice/), null);
    assert.deepEqual(replies(joined), ["I'm in <#200000000000000021>. Say “Mochi” to talk to me.\n-# I also join by myself when someone comes into a voice channel."]);
    assert.equal(isPrivate(joined), false);
    assert.equal(voiceCalls(joined, "prompt").length, 1, "it says hello aloud");
    // Already there.
    const again = await rig.command("voice join", {}, { user: ada });
    assert.deepEqual(replies(again), ["I'm already in <#200000000000000021>. Say “Mochi” to talk to me."]);
    assert.equal(isPrivate(again), true);
    assert.equal(voiceCalls(again, "join").length, 0);

    // 7. Ada spoke a minute ago in the lounge: Cy, in gaming, can't pull it away.
    ok(await rig.speech("mochi, tell me a joke", { user: ada }));
    rig.inVoice.set(IDS.cy, GAMING);
    const busy = await rig.command("voice join", {}, { user: cy });
    assert.deepEqual(replies(busy), ["I'm in a call in <#200000000000000021> right now. Come over, or ask them to send me away first."]);
    assert.equal(voiceCalls(busy, "join").length, 0);
    // Nobody has spoken there for 6 minutes: it moves.
    rig.exec("update voice_calls set last_speech_at = ? where guild_id = ?", Date.now() - 6 * MINUTE, IDS.guildA);
    const moved = await rig.command("voice join", {}, { user: cy });
    assert.deepEqual(replies(moved), ["I moved to <#200000000000000022>."]);
    assert.equal(voiceCalls(moved, "join").length, 1);

    // 8. Ada (in the lounge) isn't in the bot's call in gaming; Cy is.
    const notYours = await rig.command("voice leave", {}, { user: ada });
    assert.deepEqual(replies(notYours), ["Only people in the call can send me away. Staff can also disconnect me from the channel."]);
    assert.equal(voiceCalls(notYours, "leave").length, 0);
    const left = await rig.command("voice leave", {}, { user: cy });
    assert.deepEqual(voiceCalls(left, "leave").map(call => call.args[0]), [IDS.guildA]);
    assert.deepEqual(replies(left), ["Bye! I'll stay out for 10 minutes unless someone uses `/join`."]);
    assert.equal(isPrivate(left), false);
    assert.deepEqual(replies(await rig.command("voice leave", {}, { user: cy })), ["I'm not in a voice call here."]);

    // 5. Bo is in no voice channel and picks none.
    const nowhere = await rig.command("voice join", {}, { user: bo });
    assert.deepEqual(replies(nowhere), ["Join a voice channel first, or pick one with `channel`."]);
    assert.equal(isPrivate(nowhere), true);
    assert.equal(voiceCalls(nowhere, "join").length, 0);
  } finally { rig.close(); }

  // 6. A budget refusal without a return time gives camel's words alone.
  const monthly = botAiUsed({ period: "month", at: Date.UTC(2026, 11, 1) });
  for (const [refusal, expected] of [
    [new HostError(monthly, "day"), monthly],
    [new Error(JOIN_BUDGET), JOIN_BUDGET],
    [new Error("camel's voice calls are all in use right now (it holds a few at once across all bots); try again in a few minutes"), "I can't join. camel's voice calls are all in use right now (it holds a few at once across all bots); try again in a few minutes."],
  ] as const) {
    const refused = await TemplateRig.start(["voice"], pool);
    try {
      refused.inVoice.set(IDS.ada, IDS.lounge);
      // The rig's join records the call in `calls`: a map that refuses it, as camel's join throws.
      (refused as unknown as { calls: Map<string, unknown> }).calls = new class extends Map<string, unknown> { override set(): this { throw refusal; } }();
      const run = await refused.command("voice join", {}, { user: ada });
      ok(run);
      assert.deepEqual(replies(run), [expected]);
      assert.equal(isPrivate(run), true);
    } finally { refused.close(); }
  }
});

test("9-11. ignore-me and ignore member: toggles, applied to the call at once and undone from the next; a moderator can't undo theirs, nor they a moderator's; flat names alone, grouped with another module", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    // 9.
    const on = await rig.command("voice ignore-me", {}, { user: bo });
    ok(on);
    assert.equal(rig.query<{ ignored: number }>("select ignored from voice_people where user_id = ?", IDS.bo)[0]?.ignored, 1);
    assert.deepEqual(voiceCalls(on, "join").map(call => call.args), [[IDS.lounge, { ignore: [IDS.bo] }]]);
    assert.deepEqual(replies(on), ["Got it. I won't hear you in voice calls in this server, so nothing you say there reaches me. Use `/ignore-me` again to undo.\n-# If you're the first to speak when I join a call by myself, I may hear that once."]);
    assert.equal(isPrivate(on), true);
    // 10. A moderator can't undo it.
    const mod = await rig.command("voice ignore", { member: IDS.bo }, { user: ada });
    assert.deepEqual(replies(mod), ["**Bo** asked me not to hear them. Only they can undo that."]);
    assert.equal(rig.query<{ ignored: number }>("select ignored from voice_people where user_id = ?", IDS.bo)[0]?.ignored, 1);
    const off = await rig.command("voice ignore-me", {}, { user: bo });
    assert.equal(rig.query<{ ignored: number }>("select ignored from voice_people where user_id = ?", IDS.bo)[0]?.ignored, 0);
    assert.equal(voiceCalls(off, "join").length, 0);
    assert.deepEqual(replies(off), ["Okay, I can hear you in voice calls here again.\n-# That starts the next time I join a call."]);
    // Members can't use `voice ignore` (Moderate Members); a moderator tunes Cy out, and Cy can't undo that.
    assert.equal((await rig.command("voice ignore", { member: IDS.cy }, { user: bo })).outcome.reason, "refused");
    const cyOut = await rig.command("voice ignore", { member: IDS.cy }, { user: bo, permissions: ["timeout"] });
    assert.deepEqual(replies(cyOut), ["I won't hear **Cy** in voice calls here. Use this again to undo."]);
    assert.deepEqual(voiceCalls(cyOut, "join").map(call => call.args[1]), [{ ignore: [IDS.cy] }]);
    assert.match(replies(await rig.command("voice ignore-me", {}, { user: cy }))[0]!, /^A moderator tuned you out/);
    assert.deepEqual(replies(await rig.command("voice ignore", { member: IDS.cy }, { user: ada })), ["I can hear **Cy** in voice calls here again, from the next call."]);
    // 11. Alone, its commands are flat (founder decision #6), and every line names them so.
    assert.ok(rig.version.manifest.commands!.every(command => command.group === undefined));
    assert.match(textOf(lastMessage(await rig.command("help"))), /`\/join` Join your voice channel/);
  } finally { rig.close(); }

  // With another template module the commands are grouped, and every line of copy says so (core.command).
  const grouped = await TemplateRig.start(["voice", "leveling"], pool);
  try {
    assert.ok(grouped.version.manifest.commands!.filter(command => command.name === "ignore-me").every(command => command.group === "voice"));
    inCall(grouped);
    const first = await grouped.speech("hello everyone", { user: ada, addressed: false });
    assert.deepEqual(replies(first), ["-# Say “Mochi” to talk to me. To send me away, use `/voice leave`. To stop me hearing you, use `/voice ignore-me`."]);
    assert.match(replies(await grouped.command("voice ignore-me", {}, { user: bo }))[0]!, /Use `\/voice ignore-me` again to undo\./);
  } finally { grouped.close(); }
});

test("12-14. A call's first speech starts its record (camel's start, the ignore list, the how-to line); the next costs five queries and no call; the how-to line every 6 hours, the notes line every call; a tuned-out speaker heard is applied at once", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    // 12. Bo asked not to be heard before the call.
    ok(await rig.command("voice ignore-me", {}, { user: bo }));
    const since = Date.now() - 2 * MINUTE;
    inCall(rig, IDS.lounge, since);
    const first = await rig.speech("hey everyone", { user: ada, addressed: false });
    ok(first);
    assert.equal(callRow(rig)?.channel_id, IDS.lounge);
    assert.equal(callRow(rig)?.since, since);
    assert.deepEqual(voiceCalls(first, "join").map(call => call.args), [[IDS.lounge, { ignore: [IDS.bo] }]]);
    assert.deepEqual(replies(first), [HINT]);
    const second = await rig.speech("anyone up for a game?", { user: cy, addressed: false });
    ok(second);
    assert.deepEqual(second.actions, []);
    assert.deepEqual(second.calls, []);
    assert.deepEqual(second.voice, []);
    assert.ok(second.sql.length <= 5, `${second.sql.length} queries: ${second.sql.join(" | ")}`);
    console.log(JSON.stringify({ speechQueries: second.sql.length }));

    // 13. A new call two hours after the how-to line: none; with notes on, the notes line at its start, and the next's.
    setVoice(rig, { notes: true });
    rig.exec("update voice_calls set hint_at = ?, last_speech_at = ? where guild_id = ?", Date.now() - 2 * 60 * MINUTE, Date.now() - 10 * MINUTE, IDS.guildA);
    inCall(rig, IDS.lounge, Date.now() - 30_000);
    assert.deepEqual(replies(await rig.speech("back again", { user: ada, addressed: false })), [NOTES_LINE]);
    assert.deepEqual(replies(await rig.speech("still here", { user: ada, addressed: false })), []);
    rig.exec("update voice_calls set last_speech_at = ? where guild_id = ?", Date.now() - 10 * MINUTE, IDS.guildA);
    inCall(rig, GAMING, Date.now() - 10_000);
    assert.deepEqual(replies(await rig.speech("new call", { user: ada, addressed: false, channel: GAMING })), [NOTES_LINE]);

    // 14. Cy is tuned out while the call goes on (it hasn't had the list): nothing kept of Cy's words, the list applied now.
    rig.exec("update voice_people set ignored = 2, ignored_at = ? where guild_id = ? and user_id = ?", Date.now(), IDS.guildA, IDS.cy);
    const lines = rig.query("select * from voice_lines").length;
    const heard = await rig.speech("you can't hear me", { user: cy, addressed: false, channel: GAMING });
    ok(heard);
    assert.equal(rig.query("select * from voice_lines").length, lines);
    assert.deepEqual(voiceCalls(heard, "join").map(call => call.args), [[GAMING, { ignore: [IDS.bo, IDS.cy] }]]);
  } finally { rig.close(); }
});

test("15. It leaves a call where nobody has talked to it for a while (not at 10 minutes, never with 0)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    ok(await rig.speech("mochi, hi", { user: ada }));
    // 15.
    rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", Date.now() - 10 * MINUTE, IDS.guildA);
    assert.deepEqual(voiceCalls(await rig.speech("so anyway", { user: cy, addressed: false }), "leave"), []);
    setVoice(rig, { idleLeave: 0 });
    rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", Date.now() - 60 * MINUTE, IDS.guildA);
    assert.deepEqual(voiceCalls(await rig.speech("so anyway", { user: cy, addressed: false }), "leave"), []);
    setVoice(rig, {});
    rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", Date.now() - 16 * MINUTE, IDS.guildA);
    const quiet = await rig.speech("so anyway", { user: cy, addressed: false });
    assert.deepEqual(replies(quiet), ["I'll head out, since nobody has talked to me for a while. Use `/join` to bring me back."]);
    assert.deepEqual(voiceCalls(quiet, "leave").map(call => call.args[0]), [IDS.guildA]);
  } finally { rig.close(); }
});

test("17-19, 22. Memory tools find who asked among the call's speakers (or nobody), save only about them, read and forget; memory off; leave_call", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    ok(await rig.speech("mochi, I love jazz", { user: ada }));
    // 17.
    assert.deepEqual(result(await callTool(rig, "remember", { asker: "ada", note: "likes jazz" })), { saved: true });
    assert.deepEqual(rig.query("select user_id, text from voice_notes"), [{ user_id: IDS.ada, text: "likes jazz" }]);
    assert.deepEqual(result(await callTool(rig, "recall", { asker: "Ada" })), { name: "Ada", notes: ["likes jazz"] });
    assert.deepEqual(replies(await rig.command("voice forget-me", {}, { user: ada })),
      ["Done. I forgot the one note I'd saved about you.\n-# What you asked me in calls stays in this server's call memory until staff clear it, or until 30 days pass without a call."]);
    assert.deepEqual(rig.query("select * from voice_notes"), []);
    assert.match(replies(await rig.command("voice forget-me", {}, { user: ada }))[0]!, /^I had nothing saved about you\./);
    // 18. Nobody named Dee spoke; two Alexes did.
    const unknown = { saved: false, why: "I can't tell who asked. Ask them to say it again." };
    assert.deepEqual(result(await callTool(rig, "remember", { asker: "Dee", note: "a planted note" })), unknown);
    rig.exec("insert into voice_people (guild_id, user_id, name, spoke_at) values (?, '300000000000000007', 'Alex', ?), (?, '300000000000000008', 'alex', ?)", IDS.guildA, Date.now(), IDS.guildA, Date.now());
    assert.deepEqual(result(await callTool(rig, "remember", { asker: "Alex", note: "likes cats" })), unknown);
    assert.deepEqual(rig.query("select * from voice_notes"), []);
    // A forget of some words, and of all.
    ok(await callTool(rig, "remember", { asker: "Ada", note: "likes jazz" }));
    ok(await callTool(rig, "remember", { asker: "Ada", note: "plays the drums" }));
    assert.deepEqual(result(await callTool(rig, "forget", { asker: "Ada", note: "DRUMS" })), { forgot: 1 });
    assert.deepEqual(result(await callTool(rig, "forget", { asker: "Ada", all: true })), { forgot: 1 });
    // From a text chat camel says who asked.
    assert.deepEqual(result(await rig.tool("remember", { asker: "someone else", note: "from text" }, { user: bo, key: `chat-${IDS.general}` })), { saved: true });
    assert.deepEqual(rig.query("select user_id from voice_notes"), [{ user_id: IDS.bo }]);
    // 19.
    setVoice(rig, { memory: false });
    assert.deepEqual(result(await callTool(rig, "remember", { asker: "Ada", note: "likes tea" })), { saved: false, why: "This server has memory turned off." });
    // 22.
    const left = await callTool(rig, "leave_call");
    assert.deepEqual(voiceCalls(left, "leave").map(call => call.args[0]), [IDS.guildA]);
    assert.deepEqual(result(left), { left: true });
  } finally { rig.close(); }
});

test("20-21. post_in_chat: waiting for the call's next speech when the voice channel isn't one of the bot's, straight there when it is, once every 10 seconds, never from a text chat; keep_score and its scoreboard", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    ok(await rig.speech("mochi, how do I make pancakes?", { user: ada }));
    // 20.
    rig.refuse.set(IDS.lounge, "this bot isn't added to channel 200000000000000021");
    const recipe = "**Pancakes**\n1. Flour, eggs, milk\n2. Whisk\n3. Fry";
    const waiting = await callTool(rig, "post_in_chat", { text: recipe });
    assert.deepEqual(result(waiting), { posted: "soon" });
    assert.ok(String(callRow(rig)?.outbox).includes("Pancakes"));
    const next = await rig.speech("thanks!", { user: cy, addressed: false });
    assert.deepEqual(replies(next), [recipe]);
    assert.equal(callRow(rig)?.outbox, "");
    assert.deepEqual(result(await callTool(rig, "post_in_chat", { text: "again" })), { posted: false, why: "Wait a moment before posting again." });
    rig.refuse.delete(IDS.lounge);
    rig.exec("delete from core_cooldowns");
    const straight = await callTool(rig, "post_in_chat", { text: "Ping @everyone" });
    assert.deepEqual(result(straight), { posted: true });
    assert.equal(textOf(sends(straight, IDS.lounge)[0]!.args[1]), "Ping @\u200beveryone");
    assert.deepEqual(result(await rig.tool("post_in_chat", { text: "x" }, { key: `chat-${IDS.general}` })), { posted: false, why: "You're in a text chat. Write it in your answer." });

    // 21.
    assert.deepEqual(result(await callTool(rig, "keep_score", { action: "start", game: "trivia", players: ["Ada", "Bo"] })), { started: "trivia", scores: "Ada 0, Bo 0" });
    ok(await callTool(rig, "keep_score", { action: "point", player: "ada" }));
    ok(await callTool(rig, "keep_score", { action: "point", player: "Bo" }));
    ok(await callTool(rig, "keep_score", { action: "point", player: "Ada" }));
    assert.deepEqual(result(await callTool(rig, "keep_score", { action: "scores" })), { game: "trivia", scores: "Ada 2, Bo 1" });
    const ended = await callTool(rig, "keep_score", { action: "end" });
    assert.equal(result(ended).posted, true);
    const board = textOf(sends(ended, IDS.lounge)[0]!.args[1]);
    assert.match(board, /## 🏆 Trivia: final scores/);
    assert.match(board, /🥇 \*\*Ada\*\* 2\n🥈 \*\*Bo\*\* 1/);
    assert.match(board, /Ada wins!/);
    assert.match(board, /Kept by Mochi in <#200000000000000021> · <t:\d+:t> to <t:\d+:t>/);
    assert.deepEqual(result(await callTool(rig, "keep_score", { action: "scores" })), { error: "No game is running. Start one first." });
  } finally { rig.close(); }
});

test("post_in_chat accepts detailed steps and splits longer posts at paragraphs, lines and spaces on either route", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    ok(await rig.speech("mochi, post the steps", { user: ada }));
    // Tool events in the rig bypass the model's schema check. Check the schema the model actually receives too.
    const tool = rig.version.manifest.tools!.find(tool => tool.name === "post_in_chat")!;
    const { text } = tool.input.properties as { text: { maxLength: number; description: string } };
    assert.equal(text.maxLength, 16_000);
    assert.match(tool.description, /split/i);
    assert.match(text.description, /16000/);
    const steps = "**Instructions**\n" + "1. Mix the flour and eggs gently.\n".repeat(50).trim();
    const single = await callTool(rig, "post_in_chat", { text: steps });
    assert.deepEqual(result(single), { posted: true });
    assert.deepEqual(sends(single, IDS.lounge).map(call => textOf(call.args[1])), [steps]);

    // Each part also has less preferable breaks that would fit in the previous message.
    const parts = ["A".repeat(1_100), "2. Stir\n" + "B".repeat(1_100), "3. Bake " + "C".repeat(1_100), "D".repeat(1_100) + " @everyone"];
    const post = parts[0] + "\n\n" + parts[1] + "\n" + parts[2] + " " + parts[3];
    const expected = parts.map(part => part.replace(/@/g, "@\u200b"));
    rig.exec("delete from core_cooldowns");
    const direct = await callTool(rig, "post_in_chat", { text: post });
    assert.deepEqual(result(direct), { posted: true });
    assert.deepEqual(sends(direct, IDS.lounge).map(call => textOf(call.args[1])), expected);
    assert.equal(result(await callTool(rig, "post_in_chat", { text: "again" })).posted, false);

    rig.exec("delete from core_cooldowns");
    const unbroken = await callTool(rig, "post_in_chat", { text: "x".repeat(1_900) + "\t " + "y".repeat(2_100) });
    assert.deepEqual(sends(unbroken).map(call => textOf(call.args[1])), ["x".repeat(1_900), "y".repeat(1_900), "y".repeat(200)]);

    rig.exec("delete from core_cooldowns");
    rig.refuse.set(IDS.lounge, "this bot isn't added to the channel");
    const queued = await callTool(rig, "post_in_chat", { text: post });
    assert.deepEqual(result(queued), { posted: "soon" });
    assert.equal(sends(queued).length, 1);
    assert.deepEqual(replies(await rig.speech("thanks")), expected);
    assert.equal(callRow(rig)?.outbox, "");
  } finally { rig.close(); }
});

test("post_in_chat counts neutralized mentions, keeps emoji intact and resumes after the last successful send", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    ok(await rig.speech("mochi, post this", { user: ada }));
    rig.discordActionCap = 1;
    const text = "x".repeat(1_899) + "🎂" + "@".repeat(2_500);
    const direct = await callTool(rig, "post_in_chat", { text });
    assert.deepEqual(result(direct), { posted: "soon" });
    assert.equal(sends(direct).length, 2, "stop at the first failed send");
    rig.discordActionCap = 200;
    rig.exec("delete from core_cooldowns");
    rig.refuse.set(IDS.lounge, "this bot isn't added to the channel");
    assert.deepEqual(result(await callTool(rig, "post_in_chat", { text: "next post" })), { posted: "soon" });
    rig.refusals.set("reply", "Discord rate limited this; try it again later");
    const busy = await rig.speech("still busy");
    assert.equal(busy.calls.filter(call => call.method === "reply").length, 1);
    rig.refusals.clear();
    const parts = [textOf(sends(direct)[0]!.args[1]), ...replies(await rig.speech("free"))];
    assert.equal(parts.pop(), "next post");
    assert.equal(parts.join(""), text.replace(/@/g, "@\u200b"));
    for (const part of parts) {
      assert.ok(part.length > 0 && part.length <= 2_000);
      assert.doesNotMatch(part, /[\ud800-\udfff]/u);
      assert.doesNotMatch(part, /@(?!\u200b)/);
    }
    assert.equal(callRow(rig)?.outbox, "");
  } finally { rig.close(); }
});

test("post_in_chat keeps five whole posts even when their combined JSON exceeds one SQL call", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    ok(await rig.speech("mochi, post this", { user: ada }));
    rig.refuse.set(IDS.lounge, "this bot isn't added to the channel");
    const posts = Array.from({ length: 6 }, (_, i) => String(i) + "@".repeat(15_999));
    for (const text of posts) {
      rig.exec("delete from core_cooldowns");
      assert.deepEqual(result(await callTool(rig, "post_in_chat", { text })), { posted: "soon" });
    }
    const sent = replies(await rig.speech("thanks"));
    assert.ok(sent.every(part => part.length > 0 && part.length <= 2_000));
    assert.equal(sent.join(""), posts.slice(1).join("").replace(/@/g, "@\u200b"));
    assert.equal(callRow(rig)?.outbox, "");
  } finally { rig.close(); }
});

test("23. Text replies: the voice agent, streamed, one conversation a channel, a cheap path; off in settings or in code; the budget line once a channel; busy turns", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    const asked = await rig.message("mochi, what's up?", { user: ada, mentionsBot: true });
    ok(asked);
    assert.equal(asked.agentSends.length, 1);
    const [send] = asked.agentSends;
    assert.equal(send!.name, "voice");
    assert.equal(send!.key, `chat-${IDS.general}`);
    assert.equal(send!.text, "mochi, what's up?");
    assert.equal(send!.options.stream, true);
    assert.deepEqual(send!.options.user, ada);
    // The first event made the tables; a later one in a chat seen before is the cheap path.
    const cheap = await rig.message("mochi, and you?", { user: bo, mentionsBot: true });
    assert.equal(cheap.agentSends.length, 1);
    assert.ok(cheap.sql.length <= 5, `${cheap.sql.length} queries: ${cheap.sql.join(" | ")}`);
    console.log(JSON.stringify({ textReplyQueries: cheap.sql.length }));
    assert.equal((await rig.message("not for it", { user: ada })).outcome.reason, "not_delivered");
    // Within 3 seconds: nothing.
    assert.equal((await rig.message("mochi again", { user: ada, mentionsBot: true })).agentSends.length, 0);
    // The budget: its rest line once in the channel, then nothing.
    rig.refusals.set("agent.send", SEND_BUDGET);
    rig.exec("delete from core_cooldowns where name = 'text'");
    assert.deepEqual(replies(await rig.message("mochi?", { user: bo, mentionsBot: true })), [SEND_BUDGET]);
    assert.deepEqual(replies(await rig.message("mochi??", { user: cy, mentionsBot: true })), []);
    rig.refusals.set("agent.send", "This bot has 4 agent turns running; try again when one ends");
    rig.exec("delete from core_cooldowns where name = 'text'");
    assert.deepEqual(replies(await rig.message("mochi???", { user: cy, mentionsBot: true })), ["I'm busy right now. Try me again in a moment."]);
    rig.refusals.delete("agent.send");
    // Off in settings.
    setVoice(rig, { textReplies: false });
    rig.exec("delete from core_cooldowns where name = 'text'");
    assert.equal((await rig.message("mochi, hello", { user: ada, mentionsBot: true })).agentSends.length, 0);
  } finally { rig.close(); }

  const voiceOnly = await TemplateRig.start(await voiceWith({ "lib/voice/config.ts": ["export const TEXT_REPLIES: boolean = true;", "export const TEXT_REPLIES: boolean = false;"] }), pool);
  try {
    assert.equal(voiceOnly.version.manifest.messageEvents, undefined);
    ok(await voiceOnly.message("mochi, hello", { user: ada, mentionsBot: true }));
    assert.equal(voiceOnly.agentSends.length, 0);
  } finally { voiceOnly.close(); }
});

test("24-25. Call notes: lines kept while on, the summary 10 minutes after the last speech (again later while the call goes on), written once and posted where staff chose; voice notes for those who spoke; off deletes the lines", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  let asked = 0;
  rig.ai = async () => { asked += 1; return { text: "", json: { cameUp: ["Pancake recipes"], decided: ["Brunch on Sunday"], toDo: ["Bo: bring syrup"] } }; };
  try {
    assert.deepEqual(replies(await rig.command("voice notes", {}, { user: ada })), ["I'm not taking notes in this server. Staff can turn notes on in /settings."]);
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    const since = Date.now() - 5 * MINUTE;
    inCall(rig, IDS.lounge, since);
    // 24.
    ok(await rig.speech("mochi, pancakes?", { user: ada }));
    ok(await rig.speech("brunch on sunday", { user: bo, addressed: false }));
    const last = await rig.speech("I'll bring syrup", { user: bo, addressed: false });
    ok(last);
    assert.equal(rig.query("select * from voice_lines").length, 3);
    const [timer] = rig.query<{ key: string; due: number }>("select key, due from core_timers where module = 'voice' and kind = 'notes'");
    // Keyed by when the call's record started (its first speech), not camel's call start (a move keeps that).
    assert.equal(timer?.key, String(callRow(rig)?.started));
    assert.ok(Math.abs(Number(timer?.key) - Date.now()) < 5_000);
    assert.ok(Math.abs(timer!.due - (Date.now() + 10 * MINUTE)) < 5_000, "10 minutes after the last speech");
    // The call goes on: set again.
    ok((await rig.alarm())!);
    assert.equal(asked, 0);
    assert.equal(rig.query("select * from core_timers where module = 'voice' and kind = 'notes'").length, 1);
    // The call ended: written once, posted with core.post.
    rig.calls.delete(IDS.guildA);
    const posted = (await rig.alarm())!;
    ok(posted);
    assert.equal(asked, 1);
    const card = textOf(sends(posted, IDS.general)[0]!.args[1]);
    assert.match(card, /## Notes from the call in <#200000000000000021>/);
    assert.match(card, /-# <t:\d+:t> to <t:\d+:t> · 2 people spoke/);
    assert.match(card, /\*\*What came up\*\*\n- Pancake recipes/);
    assert.match(card, /\*\*Decided\*\*\n- Brunch on Sunday/);
    assert.match(card, /\*\*To do\*\*\n- Bo: bring syrup/);
    assert.match(card, /Made from speech-to-text, so it can be wrong\./);
    // voice notes: the same summary, not written again.
    const mine = await rig.command("voice notes", {}, { user: bo });
    assert.match(textOf(lastMessage(mine)), /Brunch on Sunday/);
    assert.equal(isPrivate(mine), true);
    assert.equal(asked, 1);
    // 25.
    assert.deepEqual(replies(await rig.command("voice notes", {}, { user: cy })), ["Notes are for people who were in the call."]);
    rig.refusals.clear();
    // Turning notes off in /settings deletes every line.
    ok(await rig.click("core:s:flip:voice:notes"));
    assert.deepEqual(rig.query("select * from voice_lines"), []);
    assert.deepEqual(rig.query("select * from voice_summaries"), []);
    setVoice(rig, { notes: true });
    assert.deepEqual(replies(await rig.command("voice notes", {}, { user: ada })), ["There's no call in the last 7 days to take notes from."]);
  } finally { rig.close(); }
});

test("26. voice forget: call memory leaves the call and resets the call's agent and each text chat's; saved notes; everything", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.message("mochi, hi", { user: ada, mentionsBot: true }));
    ok(await rig.message("mochi, hi", { user: bo, mentionsBot: true, channel: IDS.spam }));
    inCall(rig);
    ok(await rig.speech("mochi, remember I like jazz", { user: ada }));
    ok(await callTool(rig, "remember", { asker: "Ada", note: "likes jazz" }));
    const forgot = await rig.command("voice forget", { what: "calls" });
    ok(forgot);
    assert.deepEqual(voiceCalls(forgot, "leave").map(call => call.args[0]), [IDS.guildA]);
    assert.ok(forgot.logs.some(line => line.includes(`reset voice-${IDS.guildA}, chat-${IDS.general}, chat-${IDS.spam}`) || line.includes(`reset voice-${IDS.guildA}, chat-${IDS.spam}, chat-${IDS.general}`)), forgot.logs.join("\n"));
    assert.deepEqual(replies(forgot), ["Done. I forgot what was asked in this server's calls and chats.\nI left the call to start fresh. Use `/join` to bring me back."]);
    assert.equal(rig.query("select * from voice_notes").length, 1, "call memory leaves saved notes");
    assert.equal((await rig.command("voice forget", { what: "calls" }, { user: bo })).outcome.reason, "refused");
    assert.deepEqual(replies(await rig.command("voice forget", { what: "notes" })), ["Done. I forgot 1 note about people here."]);
    assert.deepEqual(replies(await rig.command("voice forget", { what: "all" })), ["Done. I forgot everything from this server."]);
  } finally { rig.close(); }
});

test("The settings page says where it is and where it joins, and who is tuned out; servers keep their own settings and lists", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("voice ignore-me", {}, { user: bo }));
    ok(await rig.command("voice ignore", { member: IDS.cy }));
    inCall(rig);
    const page = textOf(lastMessage(await rig.click("core:s:go:voice:0")));
    assert.match(page, /In a call in <#200000000000000021>, since <t:\d+:R>\./);
    assert.match(page, /Joins by itself when someone comes into any voice channel\./);
    assert.match(page, /1 member asked not to be heard\. Moderators tuned out 1\./);
    assert.match(page, /-# Its character, name and voice are set by the bot's owner\./);
    // Guild B: its own list, nobody tuned out.
    assert.deepEqual(rig.query("select * from voice_people where guild_id = ?", IDS.guildB), []);
  } finally { rig.close(); }
});

const TRIVIA_PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "trivia", title: "Trivia",
  api: () => ({ currentQuestion: async () => null, roundScores: async () => [] }),
  on: { "trivia:guess": (data, ctx, core) => { core.log("guess", data.channel, data.user, data.text, data.via); return true; } },
});
`;

test("With trivia in the bot, each thing said in a call goes to it as trivia:guess (not a tuned-out person's)", { skip, timeout: 60_000 }, async () => {
  const files = await voiceWith({}, ["voice"], ["trivia", "voice"]);
  files["lib/trivia/index.ts"] = TRIVIA_PROBE;
  const rig = await TemplateRig.start(files, pool);
  try {
    inCall(rig);
    const said = await rig.speech("the answer is paris", { user: ada, addressed: false });
    ok(said);
    assert.ok(said.logs.some(line => line.includes(`guess ${IDS.lounge} ${IDS.ada} the answer is paris voice`)), said.logs.join("\n"));
    ok(await rig.command("voice ignore-me", {}, { user: bo }));
    assert.ok(!(await rig.speech("london", { user: bo, addressed: false })).logs.some(line => line.includes("guess")));
  } finally { rig.close(); }
});

test("Call notes while out of AI: voice notes relays the refusal and the summary retries in an hour", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  const words = botAiUsed({ period: "month", at: Date.UTC(2026, 11, 1) });
  rig.ai = async () => { throw new HostError(words, "day"); };
  try {
    ok(await rig.command("help"));
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    inCall(rig);
    ok(await rig.speech("mochi, let's plan the party", { user: ada }));
    assert.deepEqual(replies(await rig.command("voice notes", {}, { user: ada })),
      [`I can't write the summary right now. ${words} The notes are kept for 7 days.`]);
    // The call ended and its timer is due.
    rig.calls.delete(IDS.guildA);
    rig.exec("update core_timers set due = ? where module = 'voice'", Date.now() - 1_000);
    rig.alarms.set("core:timer", Date.now());
    const before = Date.now();
    const waited = (await rig.alarm())!;
    ok(waited);
    assert.deepEqual(sends(waited, IDS.general), []);
    const [timer] = rig.query<{ due: number }>("select due from core_timers where module = 'voice' and kind = 'notes'");
    assert.ok(timer && timer.due >= before + 60 * MINUTE && timer.due <= Date.now() + 60 * MINUTE);
  } finally { rig.close(); }
});

// Critic round 1.

test("A speech that arrives after it left starts nothing: no join for the tuned-out, no lines kept, nothing said (after voice leave, and after a quiet-call leave)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("voice ignore-me", {}, { user: bo }));
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    inCall(rig);
    rig.inVoice.set(IDS.ada, IDS.lounge);
    ok(await rig.speech("mochi hi", { user: ada }));
    ok(await rig.command("voice leave", {}, { user: ada }));
    const lines = rig.query("select * from voice_lines").length;
    // Still in flight when it left: camel isn't in the lounge any more.
    const late = await rig.speech("bye mochi!", { user: cy, addressed: false });
    ok(late);
    assert.deepEqual(voiceCalls(late, "join"), []);
    assert.deepEqual(replies(late), []);
    assert.equal(rig.query("select * from voice_lines").length, lines);
    assert.equal(rig.calls.has(IDS.guildA), false);

    // The quiet-call leave, then people go on talking among themselves for a moment.
    inCall(rig);
    ok(await rig.speech("mochi hi again", { user: ada }));
    rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", Date.now() - 16 * MINUTE, IDS.guildA);
    const quiet = await rig.speech("so anyway", { user: cy, addressed: false });
    assert.equal(voiceCalls(quiet, "leave").length, 1);
    const after = await rig.speech("yeah lol", { user: ada, addressed: false });
    assert.deepEqual(after.voice.map(call => call.method), ["list"]);
    assert.deepEqual(replies(after), []);
    // The same speech delivered again (a retry): it doesn't say it's leaving twice.
    assert.deepEqual(replies(await rig.speech("so anyway", { user: cy, addressed: false })), []);
  } finally { rig.close(); }
});

test("The quiet clock: a move keeps camel's start, but the new channel's clock starts at its first speech; a refused move leaves the call it was in as it was", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    const start = Date.now() - 30 * MINUTE;
    inCall(rig, IDS.lounge, start);
    ok(await rig.speech("mochi hi", { user: ada }));
    rig.exec("update voice_calls set last_speech_at = ?, last_addressed_at = ? where guild_id = ?", Date.now() - 6 * MINUTE, Date.now() - 6 * MINUTE, IDS.guildA);
    rig.inVoice.set(IDS.cy, GAMING);
    assert.deepEqual(replies(await rig.command("voice join", {}, { user: cy })), ["I moved to <#200000000000000022>."]);
    // camel keeps the call's start through a move.
    rig.calls.set(IDS.guildA, { channel: GAMING, speaks: true, since: start });
    const first = await rig.speech("oh nice it's here", { user: bo, channel: GAMING, addressed: false });
    ok(first);
    assert.deepEqual(voiceCalls(first, "leave"), []);
    assert.deepEqual(replies(first), [], "no how-to line right after voice join");
  } finally { rig.close(); }

  const refused = await TemplateRig.start(["voice"], pool);
  try {
    ok(await refused.command("help"));
    setVoice(refused, { notes: true });
    inCall(refused);
    assert.deepEqual(replies(await refused.speech("mochi hi", { user: ada })), [`${HINT}\n${NOTES_LINE}`]);
    refused.exec("update voice_calls set last_speech_at = ? where guild_id = ?", Date.now() - 6 * MINUTE, IDS.guildA);
    refused.inVoice.set(IDS.cy, GAMING);
    const lounge = refused.calls.get(IDS.guildA)!;
    (refused as unknown as { calls: Map<string, unknown> }).calls = new class extends Map<string, unknown> {
      override set(key: string, value: unknown): this {
        if ((value as { channel: string }).channel === GAMING) throw new Error("It may be full (it holds 2). Try again in a minute");
        return super.set(key, value);
      }
    }([[IDS.guildA, lounge]]);
    assert.match(replies(await refused.command("voice join", {}, { user: cy }))[0]!, /^I can't join\. It may be full/);
    // The old call goes on: no how-to or notes line again.
    assert.deepEqual(replies(await refused.speech("still here mochi?", { user: ada })), []);
  } finally { refused.close(); }
});

test("A silent call: the quiet timer leaves after Leaves a quiet call after, unless someone talked to it since (then it waits again), and does nothing once it's out", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    rig.inVoice.set(IDS.ada, IDS.lounge);
    ok(await rig.command("voice join", {}, { user: ada }));
    const [armed] = rig.query<{ due: number; data: string }>("select due, data from core_timers where module = 'voice' and kind = 'quiet'");
    assert.ok(armed && Math.abs(armed.due - (Date.now() + 15 * MINUTE)) < 5_000, JSON.stringify(armed));
    const from = (JSON.parse(armed!.data) as { from: number }).from;
    // Someone talked to it 10 minutes in: it waits 15 more from then.
    rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", from + 10 * MINUTE, IDS.guildA);
    const later = (await rig.alarm())!;
    ok(later);
    assert.deepEqual(voiceCalls(later, "leave"), []);
    assert.equal(rig.query<{ due: number }>("select due from core_timers where module = 'voice' and kind = 'quiet'")[0]?.due, from + 25 * MINUTE);
    // Nobody since: out, and it says so in the call's chat.
    const out = (await rig.alarm())!;
    ok(out);
    assert.deepEqual(voiceCalls(out, "leave").map(call => call.args[0]), [IDS.guildA]);
    assert.equal(sends(out, IDS.lounge)[0]?.args[1], "I'll head out, since nobody has talked to me for a while. Use `/join` to bring me back.");
    // After it left some other way: nothing. (Joining again within 30 seconds waits: a later test of its own.)
    rig.exec("delete from core_cooldowns where name = 'join'");
    ok(await rig.command("voice join", {}, { user: ada }));
    rig.calls.delete(IDS.guildA);
    const gone = (await rig.alarm())!;
    assert.deepEqual(gone.voice.map(call => call.method), ["list"]);
    assert.deepEqual(sends(gone), []);
  } finally { rig.close(); }
});

test("The README's rename recipe (no group, prefixed generic names) checks clean beside leveling, and every line names the new commands", { skip, timeout: 120_000 }, async () => {
  const { files, modules } = await assembleTemplate(["voice", "leveling"]);
  files["lib/voice/commands.ts"] = files["lib/voice/commands.ts"]!.replace(/group: GROUP, /g, "").replace('forget: "forget", notes: "notes"', 'forget: "forget-calls", notes: "call-notes"');
  files["bot.ts"] = botTs(modules, true);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.warnings, []);
  const rig = await TemplateRig.start(files, pool);
  try {
    const names = rig.version.manifest.commands!.map(command => (command.group ? `${command.group} ${command.name}` : command.name));
    assert.ok(names.includes("call-notes") && names.includes("forget-calls") && names.includes("level rank"), names.join(", "));
    inCall(rig);
    assert.deepEqual(replies(await rig.speech("hi mochi", { user: ada })), [HINT]);
    assert.match(replies(await rig.command("ignore-me", {}, { user: bo }))[0]!, /Use `\/ignore-me` again to undo\./);
    assert.deepEqual(replies(await rig.command("call-notes", {}, { user: ada })), ["I'm not taking notes in this server. Staff can turn notes on in /settings."]);
  } finally { rig.close(); }
});

test("Its spoken rules keep teens safe: no flirting, roasts never about who people are, never a real person; no model switch that does nothing", { skip, timeout: 10_000 }, async () => {
  assert.match(INSTRUCTIONS, /No sexual talk, flirting or romance, slurs or cruelty/);
  assert.match(INSTRUCTIONS, /never about anyone's looks, race, religion, gender, sexuality or disability/);
  assert.match(INSTRUCTIONS, /Don't pretend to be a real person or someone in this server\./);
  assert.ok(INSTRUCTIONS.length < 2_500);
  const { files } = await assembleTemplate(["voice"]);
  assert.doesNotMatch(files["lib/voice/config.ts"]!, /VOICE_MODEL/);
});

test("Past 40 tuned out: whoever asks next (or a moderator's next) waits for room, and is told so", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    ok(await rig.command("help"));
    for (let i = 0; i < 40; i += 1) {
      rig.exec("insert into voice_people (guild_id, user_id, name, ignored, ignored_at) values (?, ?, 'x', 1, ?)", IDS.guildA, `31000000000000${String(i).padStart(4, "0")}`, Date.now() - 1_000 + i);
    }
    inCall(rig);
    const mine = await rig.command("voice ignore-me", {}, { user: ada });
    assert.match(replies(mine)[0]!, /\n-# I can tune out 40 people in a call, and this server has more\. Yours applies when there's room\.$/);
    assert.deepEqual(voiceCalls(mine, "join"), []);
    const theirs = await rig.command("voice ignore", { member: IDS.cy }, { user: ada });
    assert.deepEqual(replies(theirs), ["I won't hear **Cy** in voice calls here. Use this again to undo.\n-# I can tune out 40 people in a call, and this server has more. Theirs applies when there's room."]);
    assert.deepEqual(voiceCalls(theirs, "join"), []);
  } finally { rig.close(); }
});

test("Smaller things: a line delivered twice is kept once; voice notes reuses a summary a minute old; forget matches accents; no medal for 0 points; a post waits even before the call's first speech", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  let written = 0;
  rig.ai = async () => { written += 1; return { text: "", json: { cameUp: ["Plans"], decided: [], toDo: [] } }; };
  try {
    ok(await rig.command("help"));
    // Before anyone speaks: the post waits in a row of its own.
    inCall(rig);
    rig.refuse.set(IDS.lounge, "this bot isn't added to channel 200000000000000021");
    assert.deepEqual(result(await callTool(rig, "post_in_chat", { text: "The rules" })), { posted: "soon" });
    assert.match(String(callRow(rig)?.outbox), /The rules/);
    rig.refuse.delete(IDS.lounge);

    setVoice(rig, { notes: true });
    const speech = { kind: "speech", bot: BOT, at: Date.now(), guild: IDS.guildA, channel: IDS.lounge, user: ada, text: "mochi, José plays drums", seconds: 2, language: "en", addressed: true };
    const run = (event: unknown) => (rig as unknown as { run(event: unknown): Promise<Run> }).run(event);
    ok(await run(speech));
    ok(await run(speech));
    assert.equal(rig.query("select * from voice_lines").length, 1);
    ok(await rig.command("voice notes", {}, { user: ada }));
    ok(await rig.speech("and Bo sings", { user: bo, addressed: false }));
    ok(await rig.command("voice notes", {}, { user: ada }));
    assert.equal(written, 1, "a summary written seconds ago is reused");

    ok(await callTool(rig, "remember", { asker: "Ada", note: "José is my brother" }));
    assert.deepEqual(result(await callTool(rig, "forget", { asker: "Ada", note: "jose" })), { forgot: 1 });

    ok(await callTool(rig, "keep_score", { action: "start", game: "riddles", players: ["Ada", "Bo", "Cy"] }));
    ok(await callTool(rig, "keep_score", { action: "point", player: "Ada" }));
    const board = textOf(sends(await callTool(rig, "keep_score", { action: "end" }), IDS.lounge)[0]!.args[1]);
    assert.match(board, /🥇 \*\*Ada\*\* 1\n2\. \*\*Bo\*\* 0\n3\. \*\*Cy\*\* 0/);
  } finally { rig.close(); }
});
