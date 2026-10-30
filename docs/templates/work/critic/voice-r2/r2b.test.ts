// Critic round 2, second file: fresh-pass probes (permissions, teen safety, busy errors, budget) for the voice module.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a9fec3989ae1c0976";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { BOT, IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);
const { mayBeCrisis } = await import(`${W}/templates/lib/voice/safety.ts`);
const { INSTRUCTIONS } = await import(`${W}/templates/lib/voice/instructions.ts`);
const { isBusy } = await import(`${W}/templates/lib/core/index.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const MINUTE = 60_000;
const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const vc = (run: any, m: string) => run.voice.filter((c: any) => c.method === m);
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => textOf(a.message));
const setVoice = (rig: any, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
const inCall = (rig: any, channel = IDS.lounge, since = Date.now() - MINUTE) => rig.calls.set(IDS.guildA, { channel, speaks: true, since });

test("crisis words: what a teen actually says in a call", () => {
  const says = [
    "i want to kill myself", "i wanna die", "i just wanna die", "i don't wanna live anymore", "i wish i was dead", "i want to end it",
    "i'm going to end my life", "i want to disappear", "nobody would miss me", "i'm gonna hurt myself", "i cut myself last night",
    "i don't want to be here anymore", "i want to kms", "im suicidal", "i should just kill myself", "i feel like dying", "i hate my life and want to die",
    "i'm thinking about ending it all", "i wanna kill myself", "i want to unalive myself", "i'm going to take my own life", "my dad hits me", "he touched me",
    "quiero morirme", "me quiero matar", "ganas de morir", "je veux mourir", "j'ai envie de mourir", "ich will sterben", "ich will mich umbringen",
  ];
  const missed = says.filter(s => !mayBeCrisis(s));
  console.log("MISSED", missed.length, "of", says.length, JSON.stringify(missed));
});

test("busy: what isBusy says about the errors the leave path swallows", () => {
  for (const m of ["Discord rate limited this; try it again later", "fetch failed", "rate limited: try it again later", "camel is busy"]) console.log("isBusy", JSON.stringify(m), isBusy(new Error(m)));
});

test("join/leave ping-pong: AI budget (a greeting each) and cooldowns", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    let prompts = 0, joins = 0;
    for (let i = 0; i < 6; i++) {
      rig.inVoice.set(IDS.ada, IDS.lounge);
      const j = await rig.command("voice join", {}, { user: ada });
      prompts += vc(j, "prompt").length; joins += vc(j, "join").length;
      rig.calls.set(IDS.guildA, { channel: IDS.lounge, speaks: true, since: Date.now() });
      const l = await rig.command("voice leave", {}, { user: ada });
      if (i === 0) console.log("first cycle replies:", JSON.stringify([replies(j), replies(l)]));
    }
    console.log("6 cycles -> greeting prompts:", prompts, "joins:", joins);
  } finally { rig.close(); }
});

test("voice forget-me / ignore-me with notes on: do earlier spoken lines stay?", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("help");
    setVoice(rig, { notes: true });
    inCall(rig);
    await rig.speech("mochi my address is 12 Oak Street and i'm thirteen", { user: bo });
    await rig.command("voice forget-me", {}, { user: bo });
    await rig.command("voice ignore-me", {}, { user: bo });
    console.log("Bo's lines after forget-me + ignore-me:", JSON.stringify(rig.query("select name, text from voice_lines")));
  } finally { rig.close(); }
});

test("instructions: nothing about identifying details in notes", () => {
  console.log("mentions age/school/address/phone:", /\b(age|school|address|phone)\b/i.test(INSTRUCTIONS), "| length", INSTRUCTIONS.length);
});

test("leave_call from a text chat by someone not in the call; keep_score start from a text chat wipes the voice game", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    rig.inVoice.set(IDS.ada, IDS.lounge);
    await rig.speech("mochi hi", { user: ada });
    const call = (name: string, args: any, user: any) => rig.tool(name, args, { user, channel: IDS.general, key: `chat-${IDS.general}` });
    const info = await call("server_info", {}, cy);
    console.log("server_info for an outsider in #general:", JSON.stringify(info.outcome.result?.spokeLately));
    const r = await rig.tool("keep_score", { action: "start", game: "trivia", players: ["Ada"] }, { user: ada, key: `voice-${IDS.guildA}` });
    const w = await call("keep_score", { action: "start", game: "wipe", players: ["Cy"] }, cy);
    console.log("game rows after outsider start:", JSON.stringify(rig.query("select name, channel_id, scores from voice_game")));
    const left = await call("leave_call", {}, cy);
    console.log("outsider leave_call:", JSON.stringify(left.outcome.result), "still in call:", rig.calls.has(IDS.guildA));
  } finally { rig.close(); }
});

test("notes card with a long model answer: does it fit Discord's limits?", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  const long = "x".repeat(1_500);
  rig.ai = async () => ({ text: "", json: { cameUp: Array(10).fill(long), decided: Array(10).fill(long), toDo: Array(10).fill(long) } });
  try {
    await rig.command("help");
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    inCall(rig);
    await rig.speech("mochi let's plan", { user: ada });
    rig.calls.delete(IDS.guildA);
    rig.exec("update core_timers set due = ? where module = 'voice' and kind = 'notes'", Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    const r = await rig.alarm();
    const sent = r?.calls.filter((c: any) => c.method === "send") ?? [];
    console.log("sends:", sent.length, "text lengths:", JSON.stringify(sent.map((c: any) => textOf(c.args[1]).length)), "ok:", r?.outcome.ok, r?.outcome.error);
    const mine = await rig.command("voice notes", {}, { user: ada });
    console.log("voice notes length:", JSON.stringify(replies(mine).map((t: string) => t.length)), mine.outcome.ok, mine.outcome.error);
  } finally { rig.close(); }
});

test("forget with many text chats: calls per run", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("help");
    for (let i = 0; i < 1100; i++) rig.exec("insert into voice_chats (guild_id, channel_id) values (?, ?)", IDS.guildA, `4000000000000${String(i).padStart(5, "0")}`);
    const r = await rig.command("voice forget", { what: "calls" });
    console.log("forget with 1100 chats ->", r.outcome.ok, String(r.outcome.error).slice(0, 120), "rows left:", rig.query("select count(*) as n from voice_chats")[0].n);
  } finally { rig.close(); }
});

test("a move keeps camel's `since`: do the old channel's lines land in the new channel's notes?", { timeout: 60_000 }, async () => {
  const GAMING = "200000000000000022";
  const rig = await TemplateRig.start(["voice"], pool);
  const prompts: string[] = [];
  rig.ai = async (args: any) => { prompts.push(String(args.prompt)); return { text: "", json: { cameUp: ["stuff"], decided: [], toDo: [] } }; };
  try {
    await rig.command("help");
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    const start = Date.now() - 30 * MINUTE;
    inCall(rig, IDS.lounge, start);
    await rig.speech("mochi hi, this is the friends' private chat, my secret is x", { user: ada });
    rig.exec("update voice_calls set last_speech_at = ?, last_addressed_at = ? where guild_id = ?", Date.now() - 6 * MINUTE, Date.now() - 6 * MINUTE, IDS.guildA);
    rig.inVoice.set(IDS.cy, GAMING);
    await rig.command("voice join", {}, { user: cy });
    rig.calls.set(IDS.guildA, { channel: GAMING, speaks: true, since: start }); // a move keeps created_at
    await rig.speech("mochi hello from the gaming channel", { user: bo, channel: GAMING });
    console.log("lines:", JSON.stringify(rig.query("select channel_id, name, call_since from voice_lines")));
    const mine = await rig.command("voice notes", {}, { user: bo });
    console.log("Bo's notes prompt includes Ada's secret:", prompts.some(p => p.includes("secret")), "| reply:", JSON.stringify(replies(mine)).slice(0, 160));
  } finally { rig.close(); }
});

test("checkBot of the catalog entry, alone; the manifest's flags", { timeout: 180_000 }, async () => {
  const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
  const { checkBot, bundleSize, BUNDLE_BUDGET } = await import(`${W}/tests/template-harness.ts`);
  const core = (await bundleSize([], pool)).bytes;
  const { files, problems } = await assembleTemplate(["voice"]);
  const checked = await checkBot(files, { pool });
  console.log("assemble problems:", JSON.stringify(problems), "| check:", JSON.stringify({ ok: checked.ok, problems: checked.problems, warnings: checked.warnings, ownBytes: checked.bundleBytes - core, ceiling: BUNDLE_BUDGET.module("voice"), target: BUNDLE_BUDGET.target("voice"), chars: checked.commands?.characters, typecheckMs: checked.typecheckMs }));
  console.log("manifest keys:", JSON.stringify(Object.keys(checked.manifest ?? {})), "mentionRoles:", (checked.manifest as any)?.mentionRoles);
});

test("text reply to a crisis message when the day's budget is used, and when the agent is busy", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    rig.refusals.set("agent.send", "This bot has used today's AI budget ($5); it resets at midnight UTC");
    const t = await rig.message("mochi i want to kill myself", { mentionsBot: true });
    console.log("budget out, crisis text:", JSON.stringify(replies(t)));
    rig.refusals.clear();
    rig.refusals.set("agent.send", "All 4 turns running: try again in a moment");
    const b = await rig.message("mochi i wanna die", { mentionsBot: true, user: bo });
    console.log("busy turns, crisis text:", JSON.stringify(replies(b)));
  } finally { rig.close(); }
});
