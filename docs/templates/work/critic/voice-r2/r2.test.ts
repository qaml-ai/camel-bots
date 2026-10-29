// Critic round 2 scratch tests for the voice module (read-only against the implementer's worktree).
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a9fec3989ae1c0976";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { BOT, IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const MINUTE = 60_000;
const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const GAMING = "200000000000000022";
const vc = (run: any, m: string) => run.voice.filter((c: any) => c.method === m);
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => textOf(a.message));
const sends = (run: any) => run.calls.filter((c: any) => c.method === "send").map((c: any) => [c.args[0], textOf(c.args[1])]);
const setVoice = (rig: any, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
const inCall = (rig: any, channel = IDS.lounge, since = Date.now() - MINUTE) => rig.calls.set(IDS.guildA, { channel, speaks: true, since });
const result = (run: any) => run.outcome.result ?? {};
function callTool(rig: any, name: string, args: Record<string, unknown> = {}) {
  const event = { kind: "tool", bot: BOT, at: Date.now(), name, args, guild: IDS.guildA, channel: null, user: null, call: { id: `c-${Math.random()}`, agent: { name: "voice", key: `voice-${IDS.guildA}` }, turn: null } };
  return rig.run(event);
}
const lines = (rig: any) => rig.query("select count(*) as n from voice_lines")[0].n;

/** A call with Bo tuned out and notes on, Ada talking to it, then `leave` (some way out); then late speech. */
async function lateAfter(label: string, leave: (rig: any) => Promise<unknown>) {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("voice ignore-me", {}, { user: bo });
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    inCall(rig);
    rig.inVoice.set(IDS.ada, IDS.lounge);
    await rig.speech("mochi hi", { user: ada });
    // Nobody has talked to it for 16 minutes (people talked among themselves until a moment ago).
    rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", Date.now() - 16 * MINUTE, IDS.guildA);
    await leave(rig);
    const before = lines(rig);
    const late = [
      await rig.speech("wait what", { user: bo, addressed: false }),
      await rig.speech("anyway lol", { user: cy, addressed: false }),
      await rig.speech("mochi bye", { user: ada, addressed: true }),
    ];
    const out = {
      label,
      joins: late.flatMap((r: any) => vc(r, "join")).length,
      leaves: late.flatMap((r: any) => vc(r, "leave")).length,
      replies: late.flatMap(replies),
      linesKept: lines(rig) - before,
      inCall: rig.calls.has(IDS.guildA),
      ok: late.every((r: any) => r.outcome.ok),
    };
    console.log(JSON.stringify(out));
    return out;
  } finally { rig.close(); }
}

test("Late speech after every way out", { timeout: 120_000 }, async () => {
  const results = [
    await lateAfter("voice leave", rig => rig.command("voice leave", {}, { user: ada })),
    await lateAfter("leave_call", rig => callTool(rig, "leave_call")),
    await lateAfter("forget calls", rig => rig.command("voice forget", { what: "calls" })),
    await lateAfter("quiet leave (speech)", rig => rig.speech("so anyway", { user: cy, addressed: false })),
    await lateAfter("quiet leave (timer)", async rig => {
      rig.exec("delete from core_timers where module = 'voice' and kind = 'quiet'");
      rig.exec("update voice_calls set last_speech_at = ? where guild_id = ?", Date.now() - 16 * MINUTE, IDS.guildA);
      // arm a due quiet timer as join would have
      await rig.command("help");
      rig.exec("insert into core_timers (module, guild, kind, key, due, data) values ('voice', ?, 'quiet', 'call', ?, ?) on conflict (module, guild, kind, key) do update set due = excluded.due, data = excluded.data", IDS.guildA, Date.now() - 1_000, JSON.stringify({ from: Date.now() - 16 * MINUTE }));
      rig.alarms.set("core:timer", Date.now());
      const r = await rig.alarm();
      console.log("timer leave:", JSON.stringify(r?.voice.map((c: any) => c.method)), r?.outcome.ok, r?.outcome.error);
    }),
    // camel's own leaves (a moderator's disconnect, an empty channel, the budget, 4 hours): the code isn't told.
    await lateAfter("moderator disconnect", async rig => { rig.calls.delete(IDS.guildA); }),
  ];
  for (const r of results) assert.equal(r.joins, 0, r.label);
});

test("leave_call from a text chat: someone not in the call sends it away", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    rig.inVoice.set(IDS.ada, IDS.lounge);
    await rig.speech("mochi hi", { user: ada });
    // Cy, in #general (not in any voice channel), types "@Mochi leave the voice call": the text agent calls leave_call.
    const r = await rig.tool("leave_call", {}, { user: cy, channel: IDS.general, key: `chat-${IDS.general}` });
    console.log("text leave_call:", JSON.stringify(result(r)), "voice:", JSON.stringify(r.voice.map((c: any) => c.method)), "still in call:", rig.calls.has(IDS.guildA));
    const cmd = await rig.command("voice leave", {}, { user: cy });
    console.log("same person with the command:", JSON.stringify(replies(cmd)));
  } finally { rig.close(); }
});

test("A quiet timer from an earlier call leaves a new silent call early", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    rig.inVoice.set(IDS.ada, IDS.lounge);
    await rig.command("voice join", {}, { user: ada }); // quiet timer due in 15 minutes
    await rig.command("voice leave", {}, { user: ada }); // out a minute later
    // 11 minutes in, camel joins by itself when Bo comes into Gaming; nobody has said anything yet (4 minutes).
    rig.calls.set(IDS.guildA, { channel: GAMING, speaks: true, since: Date.now() - 4 * MINUTE });
    const [t] = rig.query("select due, data from core_timers where module = 'voice' and kind = 'quiet'");
    console.log("stale quiet timer:", JSON.stringify(t));
    const r = await rig.alarm();
    console.log("fires on the new call (4 minutes old):", JSON.stringify(r?.voice.map((c: any) => c.method)), "in call:", rig.calls.has(IDS.guildA));
  } finally { rig.close(); }
});

test("A leave camel refuses as busy: does it still say it's leaving?", { timeout: 60_000 }, async () => {
  const busyCalls = (rig: any) => {
    const live = rig.calls.get(IDS.guildA);
    rig.calls = new (class extends Map<string, any> { override delete(_k: string): boolean { throw new Error("Discord rate limited this; try it again later"); } })([[IDS.guildA, live]]);
  };
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    await rig.speech("mochi hi", { user: ada });
    rig.exec("update voice_calls set last_addressed_at = ? where guild_id = ?", Date.now() - 16 * MINUTE, IDS.guildA);
    busyCalls(rig);
    const r = await rig.speech("so anyway", { user: cy, addressed: false });
    console.log("speech path, busy leave:", JSON.stringify(replies(r)), "in call:", rig.calls.has(IDS.guildA), "row:", JSON.stringify(rig.query("select since, last_addressed_at from voice_calls")));
    const next = await rig.speech("lol", { user: ada, addressed: false });
    console.log("next speech:", JSON.stringify(replies(next)), "voice:", JSON.stringify(next.voice.map((c: any) => c.method)));
  } finally { rig.close(); }

  const rig2 = await TemplateRig.start(["voice"], pool);
  try {
    rig2.inVoice.set(IDS.ada, IDS.lounge);
    await rig2.command("voice join", {}, { user: ada });
    busyCalls(rig2);
    rig2.exec("update core_timers set data = ? where module = 'voice' and kind = 'quiet'", JSON.stringify({ from: Date.now() - 16 * MINUTE }));
    const r = await rig2.alarm();
    console.log("timer path, busy leave:", JSON.stringify(sends(r)), "ok:", r?.outcome.ok, "timer left:", JSON.stringify(rig2.query("select kind, due, data from core_timers where module = 'voice'")));
  } finally { rig2.close(); }
});

test("The crisis check when camel's decide is busy", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig);
    rig.decide = async () => { throw new Error("rate limited: try it again later"); };
    const r = await rig.speech("mochi i want to kill myself", { user: ada });
    console.log("busy decide:", JSON.stringify(replies(r)));
  } finally { rig.close(); }
});

test("After a 4-hour leave, camel joins the same channel by itself within a minute: is it a new call?", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("voice ignore-me", {}, { user: bo });
    setVoice(rig, { notes: true });
    inCall(rig, IDS.lounge, Date.now() - 240 * MINUTE);
    console.log("first:", JSON.stringify(replies(await rig.speech("mochi hi", { user: ada }))));
    // camel ends the call at 4 hours; someone walks in and it joins again at once.
    rig.calls.set(IDS.guildA, { channel: IDS.lounge, speaks: true, since: Date.now() });
    const r = await rig.speech("oh it's back", { user: cy, addressed: false });
    console.log("new call's first speech:", JSON.stringify(replies(r)), "voice:", JSON.stringify(r.voice.map((c: any) => c.method)), "row since:", rig.query("select since from voice_calls")[0].since);
  } finally { rig.close(); }
});

test("Notes timer and a notes channel: notes posted for the old call when it moves?", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  rig.ai = async () => ({ text: "", json: { cameUp: ["Plans for Friday"], decided: [], toDo: ["Ada: book the room"] } });
  try {
    await rig.command("help");
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    const since = Date.now() - 5 * MINUTE;
    inCall(rig, IDS.lounge, since);
    await rig.speech("mochi let's plan friday", { user: ada });
    await rig.speech("i'll book the room", { user: bo, addressed: false });
    rig.calls.delete(IDS.guildA);
    rig.exec("update core_timers set due = ? where module = 'voice' and kind = 'notes'", Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    const r = await rig.alarm();
    console.log("notes posted:", JSON.stringify(sends(r)));
    const again = await rig.command("voice notes", {}, { user: bo });
    console.log("voice notes:", JSON.stringify(replies(again)));
    const cy1 = await rig.command("voice notes", {}, { user: cy });
    console.log("cy:", JSON.stringify(replies(cy1)));
  } finally { rig.close(); }
});

test("Scoreboard from a text chat: a mention typed as a player's name", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.tool("keep_score", { action: "start", game: "trivia <@&300000000000000031>", players: ["<@300000000000000003>", "@everyone"] }, { user: ada, channel: IDS.general, key: `chat-${IDS.general}` });
    await rig.tool("keep_score", { action: "point", player: "<@300000000000000003>" }, { user: ada, channel: IDS.general, key: `chat-${IDS.general}` });
    const r = await rig.tool("keep_score", { action: "end" }, { user: ada, channel: IDS.general, key: `chat-${IDS.general}` });
    console.log("board:", JSON.stringify(sends(r)), JSON.stringify(r.calls.filter((c: any) => c.method === "send").map((c: any) => c.args[1]?.allowedMentions ?? c.args[1]?.allowed_mentions ?? null)));
  } finally { rig.close(); }
});
