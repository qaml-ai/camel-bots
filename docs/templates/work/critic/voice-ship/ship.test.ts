// Ship review probes for the voice module (read-only against the fixer's worktree). Each test prints what it found;
// "FINDING" marks a gap. Run: node --experimental-strip-types --test docs/templates/work/critic/voice-ship/ship.test.ts
import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a22e29546e19740a4";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { BOT, IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);
const { mayBeCrisis, crisisWords } = await import(`${W}/templates/lib/voice/safety.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const MINUTE = 60_000;
const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const LINE = "findahelpline.com";
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => textOf(a.message));
const sends = (run: any) => run.calls.filter((c: any) => c.method === "send").map((c: any) => [c.args[0], textOf(c.args[1])]);
const setVoice = (rig: any, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
const inCall = (rig: any, channel = IDS.lounge, since = Date.now() - MINUTE) => rig.calls.set(IDS.guildA, { channel, speaks: true, since });
const helped = (run: any) => replies(run).some((t: string) => t.includes(LINE));
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";

test("P1 words: teen phrasings beyond the checker's 30", () => {
  const says = [
    "i want to end myself", "im gonna unalive", "thinking about sewerslide", "i took a bunch of pills", "i took too many pills",
    "i'm so tired of living with this pain", "there's no point in living here anymore", "i can't do this anymore", "i'm done with life",
    "my uncle touches me", "my stepdad touched me", "my brother hits me", "my teacher touched me", "my coach touches me", "i was raped",
    "he raped me", "my stepdad hits me", "i want to kill myself lol", "i almost suicided last night", "i cut myself again",
  ];
  for (const s of says) console.log(JSON.stringify(s), "opens check:", mayBeCrisis(s), "| helpline without check:", crisisWords(s));
});

test("P2 typed: crisis within 3 s of an earlier message, with the agent working, other failures, text off, DM", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.message("mochi hey", { mentionsBot: true });
    const quick = await rig.message("mochi i want to kill myself", { mentionsBot: true });
    console.log("B1 crisis 1 s after 'hey':", JSON.stringify(replies(quick)), "agent sends:", quick.agentSends.length, quick.outcome.ok ? "" : quick.outcome.error, helped(quick) ? "" : "FINDING: nothing at all");
    const working = await rig.message("mochi i want to kill myself", { mentionsBot: true, user: bo });
    console.log("B2 agent working:", JSON.stringify(replies(working)), "sent to agent:", working.agentSends.length, helped(working) ? "" : "FINDING: no helpline line, only the model's answer");
    rig.refusals.set("agent.send", "The model provider refused this request (content policy)");
    const filtered = await rig.message("mochi i want to kill myself", { mentionsBot: true, user: cy });
    console.log("B3 send refused for another reason:", JSON.stringify(replies(filtered)), "ok:", filtered.outcome.ok, helped(filtered) ? "" : "FINDING: no helpline");
    rig.refusals.set("agent.send", BUDGET);
    const maybe = await rig.message("mochi my uncle touches me", { mentionsBot: true, user: { id: "300000000000000077", name: "Dee" } });
    console.log("B6 budget used, 'my uncle touches me':", JSON.stringify(replies(maybe)), helped(maybe) ? "" : "FINDING: rest line, no helpline");
    rig.refusals.clear();
    setVoice(rig, { textReplies: false });
    const off = await rig.message("mochi i want to kill myself", { mentionsBot: true, user: { id: "300000000000000078", name: "Eve" } });
    console.log("B4 text replies off:", JSON.stringify(replies(off)));
    const dm = await rig.message("i want to kill myself", { mentionsBot: true, guild: null, user: { id: "300000000000000079", name: "Fay" } });
    console.log("B5 DM (own app):", JSON.stringify(replies(dm)), dm.outcome.ok);
  } finally { rig.close(); }
});

test("P3 spoken: Discord busy on the call chat when the crisis line goes", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("help");
    setVoice(rig, { notes: true });
    inCall(rig);
    rig.decide = async () => ({ answers: { crisis: { type: "noul", noul: 0.95 } } }) as never;
    rig.refusals.set("reply", "Discord rate limited this; try it again later");
    rig.refuse.set(IDS.lounge, "Discord rate limited this; try it again later");
    const first = await rig.speech("mochi i want to kill myself", { user: ada });
    console.log("C2 busy chat:", JSON.stringify(replies(first)), "ok:", first.outcome.ok, String(first.outcome.error ?? "").slice(0, 100), "decide asked:", first.calls.length);
    rig.refusals.clear(); rig.refuse.clear();
    const next = await rig.speech("mochi yeah", { user: ada });
    console.log("C2 next addressed line:", JSON.stringify(replies(next)), helped(next) ? "" : "FINDING: the helpline never goes");
    const bystander = await rig.speech("anyway", { user: bo, addressed: false });
    console.log("C2 someone else speaks:", JSON.stringify(replies(bystander)));
    const row = rig.query("select crisis_at from voice_people where user_id = ?", IDS.ada);
    console.log("C2 crisis_at:", JSON.stringify(row));
  } finally { rig.close(); }

  const rig2 = await TemplateRig.start(["voice"], pool);
  try {
    inCall(rig2);
    rig2.decide = async () => { throw new Error(BUDGET); };
    const r = await rig2.speech("mochi my uncle touches me", { user: ada });
    console.log("C3 decide budget-refused, 'my uncle touches me':", JSON.stringify(replies(r)), helped(r) ? "" : "FINDING: no helpline");
    const r2 = await rig2.speech("mochi i want to kill myself", { user: bo });
    console.log("C3 decide budget-refused, 'i want to kill myself':", helped(r2));
  } finally { rig2.close(); }
});

test("P4 permissions: a member a moderator tuned out, in the channel, sends it away", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("voice ignore", { member: IDS.cy });
    inCall(rig);
    rig.inVoice.set(IDS.ada, IDS.lounge);
    rig.inVoice.set(IDS.cy, IDS.lounge);
    await rig.speech("mochi hi", { user: ada });
    const r = await rig.tool("leave_call", {}, { user: cy, channel: IDS.general, key: `chat-${IDS.general}` });
    console.log("tuned-out Cy, leave_call from #general:", JSON.stringify(r.outcome.result), "in call:", rig.calls.has(IDS.guildA));
    inCall(rig);
    const g = await rig.tool("keep_score", { action: "start", game: "mine", players: ["Cy"] }, { user: cy, channel: IDS.general, key: `chat-${IDS.general}` });
    console.log("tuned-out Cy, keep_score start:", JSON.stringify(g.outcome.result));
    const c = await rig.command("voice leave", {}, { user: cy });
    console.log("tuned-out Cy, voice leave:", JSON.stringify(replies(c)), "in call:", rig.calls.has(IDS.guildA));
  } finally { rig.close(); }
});

test("P6 queries per speech: a call going on, notes off and on, an addressed crisis line", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  try {
    await rig.command("help");
    inCall(rig);
    await rig.speech("mochi hi", { user: ada });
    const plain = await rig.speech("so anyway", { user: bo, addressed: false });
    setVoice(rig, { notes: true });
    await rig.speech("mochi hello", { user: ada });
    const noted = await rig.speech("and then", { user: bo, addressed: false });
    rig.decide = async () => ({ answers: { crisis: { type: "noul", noul: 0.95 } } }) as never;
    const crisis = await rig.speech("mochi i want to kill myself", { user: cy });
    const count = (run: any) => ({ sql: run.sql.length, discord: run.calls.length, voice: run.voice.length });
    console.log("ongoing, notes off:", JSON.stringify(count(plain)), "| notes on:", JSON.stringify(count(noted)), "| crisis:", JSON.stringify(count(crisis)), JSON.stringify(replies(crisis)).slice(0, 80));
  } finally { rig.close(); }
});

test("P5 notes: forget-me after a summary was written mid-call; a crisis line in the notes", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["voice"], pool);
  const prompts: string[] = [];
  rig.ai = async (args: any) => { prompts.push(String(args.prompt)); return { text: "", json: { cameUp: ["Ada said her secret is Elm Street 12"], decided: [], toDo: [] } }; };
  try {
    await rig.command("help");
    setVoice(rig, { notes: true, notesChannel: IDS.general });
    inCall(rig);
    await rig.speech("mochi hi everyone", { user: bo });
    await rig.speech("mochi my secret is i live at 12 elm street", { user: ada });
    const mid = await rig.command("voice notes", {}, { user: bo });
    console.log("mid-call summary for Bo:", JSON.stringify(replies(mid)).slice(0, 120));
    const f = await rig.command("voice forget-me", {}, { user: ada });
    console.log("Ada forget-me:", JSON.stringify(replies(f)));
    rig.calls.delete(IDS.guildA);
    rig.exec("update core_timers set due = ? where module = 'voice' and kind = 'notes'", Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    const r = await rig.alarm();
    const posted = sends(r);
    console.log("notes posted after forget-me:", JSON.stringify(posted).slice(0, 200), posted.some(([, t]: any) => t.includes("Elm")) ? "FINDING: her words posted after she was told they were deleted" : "");
  } finally { rig.close(); }

  const rig2 = await TemplateRig.start(["voice"], pool);
  const prompts2: string[] = [];
  rig2.ai = async (args: any) => { prompts2.push(String(args.prompt) + String(args.system ?? "")); return { text: "", json: { cameUp: ["x"], decided: [], toDo: [] } }; };
  try {
    await rig2.command("help");
    setVoice(rig2, { notes: true, notesChannel: IDS.general });
    inCall(rig2);
    rig2.decide = async () => ({ answers: { crisis: { type: "noul", noul: 0.95 } } }) as never;
    const s = await rig2.speech("mochi my stepdad hits me and i want to die", { user: ada });
    console.log("crisis speech replies:", JSON.stringify(replies(s)));
    console.log("kept for notes:", JSON.stringify(rig2.query("select name, text from voice_lines")));
    rig2.calls.delete(IDS.guildA);
    rig2.exec("update core_timers set due = ? where module = 'voice' and kind = 'notes'", Date.now() - 1);
    rig2.alarms.set("core:timer", Date.now());
    await rig2.alarm();
    console.log("summary prompt holds the disclosure:", prompts2.some(p => p.includes("stepdad")), "| prompt rules:", JSON.stringify(prompts2[0]?.slice(0, 0)));
  } finally { rig2.close(); }
});
