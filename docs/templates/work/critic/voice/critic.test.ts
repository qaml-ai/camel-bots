// Critic round 1 scratch tests for the voice module (read-only against the implementer's worktree).
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a9fec3989ae1c0976";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate, botTs } = await import(`${W}/src/templates/assemble.ts`);
const { BOT, IDS, TemplateRig, textOf, lastMessage } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const MINUTE = 60_000;
const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const GAMING = "200000000000000022";
const vc = (run: any, m: string) => run.voice.filter((c: any) => c.method === m);
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => textOf(a.message));
const setVoice = (rig: any, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
const inCall = (rig: any, channel = IDS.lounge, since = Date.now() - MINUTE) => rig.calls.set(IDS.guildA, { channel, speaks: true, since });
function callTool(rig: any, name: string, args: Record<string, unknown> = {}) {
  const event = { kind: "tool", bot: BOT, at: Date.now(), name, args, guild: IDS.guildA, channel: null, user: null, call: { id: `c-${Math.random()}`, agent: { name: "voice", key: `voice-${IDS.guildA}` }, turn: null } };
  return rig.run(event);
}

test("A. after `voice leave`, a late speech (in flight) with someone tuned out: does it join again?", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("voice ignore-me", {}, { user: bo }); // Bo tuned out, before any call
    inCall(rig);
    rig.inVoice.set(IDS.ada, IDS.lounge);
    await rig.speech("mochi hi", { user: ada });
    const left = await rig.command("voice leave", {}, { user: ada });
    console.log("leave replies:", replies(left), "in call after leave:", rig.calls.has(IDS.guildA));
    const late = await rig.speech("bye mochi!", { user: cy, addressed: false });
    console.log("late speech voice calls:", JSON.stringify(late.voice), "replies:", replies(late), "in call now:", rig.calls.has(IDS.guildA));
    console.log("call row:", JSON.stringify(rig.query("select channel_id, since, last_addressed_at from voice_calls")));
  } finally { rig.close(); }
});

test("B. the quiet-call leave, then the next speech (people talking among themselves), with someone tuned out and notes on", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("voice ignore-me", {}, { user: bo });
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    inCall(rig);
    await rig.speech("mochi hi", { user: ada });
    rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", Date.now() - 16 * MINUTE, IDS.guildA);
    const quiet = await rig.speech("so anyway", { user: cy, addressed: false });
    console.log("quiet leave:", replies(quiet), JSON.stringify(vc(quiet, "leave")), "in call:", rig.calls.has(IDS.guildA));
    const next = await rig.speech("yeah lol", { user: ada, addressed: false });
    console.log("next speech: voice", JSON.stringify(next.voice.map((c: any) => c.method)), "replies:", replies(next), "in call:", rig.calls.has(IDS.guildA));
    console.log("lines kept:", JSON.stringify(rig.query("select call_since, name, text from voice_lines")));
  } finally { rig.close(); }
});

test("B2. the quiet-call leave, no one tuned out, notes on: lines and a notes line after leaving", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("voice notes", {}, { user: ada });
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    inCall(rig);
    await rig.speech("mochi hi", { user: ada });
    rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", Date.now() - 16 * MINUTE, IDS.guildA);
    await rig.speech("so anyway", { user: cy, addressed: false });
    const next = await rig.speech("yeah lol", { user: ada, addressed: false });
    console.log("B2 next: voice", JSON.stringify(next.voice.map((c: any) => c.method)), "replies:", replies(next), "in call:", rig.calls.has(IDS.guildA));
    console.log("B2 call rows:", JSON.stringify(rig.query("select call_since, name from voice_lines")));
  } finally { rig.close(); }
});

test("C. a failed move (camel refuses) after endCall: the next speech in the old call", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("voice notes", {}, { user: ada });
    setVoice(rig, { notes: true });
    inCall(rig);
    await rig.speech("mochi hi", { user: ada });
    rig.exec("update voice_calls set last_speech_at = ? where guild_id = ?", Date.now() - 6 * MINUTE, IDS.guildA);
    rig.inVoice.set(IDS.cy, GAMING);
    rig.calls = new (class extends Map<string, any> { override set(k: string, v: any): this { if (v.channel === GAMING) throw new Error("This channel may be full"); return super.set(k, v); } })([[IDS.guildA, { channel: IDS.lounge, speaks: true, since: Date.now() - 7 * MINUTE }]]);
    const move = await rig.command("voice join", {}, { user: cy });
    console.log("C move:", replies(move));
    const next = await rig.speech("still here mochi?", { user: ada });
    console.log("C next speech replies (old call):", replies(next));
  } finally { rig.close(); }
});

test("D. day one, small server: every line a member sees", { timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    rig.inVoice.set(IDS.ada, IDS.lounge);
    const j = await rig.command("voice join", {}, { user: ada });
    console.log("D join:", JSON.stringify(replies(j)), "prompt:", JSON.stringify(vc(j, "prompt").map((c: any) => c.args)));
    const s1 = await rig.speech("hi mochi", { user: ada });
    console.log("D first speech:", JSON.stringify(replies(s1)));
    rig.refuse.set(IDS.lounge, "this bot isn't added to channel");
    console.log("D post:", JSON.stringify((await callTool(rig, "post_in_chat", { text: "**Pancakes**\n1. Flour" })).outcome.result));
    console.log("D next speech posts:", JSON.stringify(replies(await rig.speech("cool", { user: bo, addressed: false }))));
    await callTool(rig, "keep_score", { action: "start", game: "would you rather", players: ["Ada", "Bo", "Cy", "Dee"] });
    await callTool(rig, "keep_score", { action: "point", player: "Ada", points: 3 });
    await callTool(rig, "keep_score", { action: "point", player: "Bo", points: 3 });
    const end = await callTool(rig, "keep_score", { action: "end" });
    console.log("D end:", JSON.stringify(end.outcome.result));
    console.log("D board on next speech:", JSON.stringify(replies(await rig.speech("gg", { user: bo, addressed: false }))));
    const info = await callTool(rig, "server_info");
    console.log("D server_info:", JSON.stringify(info.outcome.result), info.outcome.error);
    const panel = await rig.click("core:s:go:voice:0");
    console.log("D settings page:", JSON.stringify(textOf(lastMessage(panel))));
    rig.refusals.set("agent.send", "This bot has used today's AI budget ($5); it resets at midnight UTC");
    const t = await rig.message("mochi what's up", { mentionsBot: true });
    console.log("D text at budget:", JSON.stringify(replies(t)));
    const notes = await rig.command("voice notes", {}, { user: ada });
    console.log("D notes off:", JSON.stringify(replies(notes)));
    const forget = await rig.command("voice forget", { what: "all" });
    console.log("D forget all:", JSON.stringify(replies(forget)));
  } finally { rig.close(); }
});

test("E. a big server: 41 tuned out; Ada asks to be tuned out", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("voice notes", {}, { user: ada });
    for (let i = 0; i < 41; i++) rig.exec("insert into voice_people (guild_id, user_id, name, ignored, ignored_at) values (?, ?, 'x', 1, ?)", IDS.guildA, `3100000000000000${String(i).padStart(2, "0")}`, Date.now() - 1000 + i);
    inCall(rig);
    const r = await rig.command("voice ignore-me", {}, { user: ada });
    console.log("E ignore-me:", JSON.stringify(replies(r)), "joins:", vc(r, "join").length);
    const s = await rig.speech("mochi hi", { user: cy });
    console.log("E first speech join ignore size:", JSON.stringify(vc(s, "join").map((c: any) => c.args[1]?.ignore?.length)));
  } finally { rig.close(); }
});

test("F. a name with an accent: the command words copy shows", { timeout: 60_000 }, async () => {
  const { files, modules } = await assembleTemplate(["voice"]);
  files["lib/voice/persona.ts"] = files["lib/voice/persona.ts"].replace('name: "Mochi"', 'name: "Zoë"').replace('names: ["mochi"]', 'names: ["zoe"]');
  files["bot.ts"] = botTs(modules);
  const rig = await TemplateRig.start(files, pool);
  try {
    inCall(rig);
    console.log("F hint:", JSON.stringify(replies(await rig.speech("zoe hi", { user: ada }))));
  } finally { rig.close(); }
});

test("G. `voice join` moves it from a quiet call to Cy's channel; camel keeps the call's start; Cy's friend says something", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    const start = Date.now() - 30 * MINUTE;
    inCall(rig, IDS.lounge, start);
    await rig.speech("mochi hi", { user: ada });
    rig.exec("update voice_calls set last_speech_at = ?, last_addressed_at = ? where guild_id = ?", Date.now() - 6 * MINUTE, Date.now() - 6 * MINUTE, IDS.guildA);
    rig.inVoice.set(IDS.cy, GAMING);
    const moved = await rig.command("voice join", {}, { user: cy });
    rig.calls.set(IDS.guildA, { channel: GAMING, speaks: true, since: start }); // camel: a move keeps created_at
    console.log("G moved:", JSON.stringify(replies(moved)));
    const s = await rig.speech("oh nice it's here", { user: bo, channel: GAMING, addressed: false });
    console.log("G first speech in gaming:", JSON.stringify(replies(s)), JSON.stringify(vc(s, "leave")));
  } finally { rig.close(); }
});
