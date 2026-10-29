// Critic round 2 scratch tests for the character module. Prints what happens; each line starting FINDING is a problem.
import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-aa745ef6f24026dc7";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { BOT, IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const DM = "500000000000000001";
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
const TURNS = "This bot has 4 agent turns running; try again when one ends";
const HELP = /988/;

const say = (label: string, value: unknown) => console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => textOf(a.message));
const posts = (run: any) => run.actions.filter((a: any) => a.type === "send").map((a: any) => `[${a.channel}] ${textOf(a.message)}`);
const reactions = (run: any) => run.actions.filter((a: any) => a.type === "react").map((a: any) => a.emoji);
const all = (run: any) => ({ replies: replies(run), posts: posts(run), reactions: reactions(run), sends: run.agentSends.length, ok: run.outcome.ok, error: run.outcome.error });
const setSettings = (rig: any, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
/** Answers by text: crisis 0.95 for messages matching `crisisText`, else 0.01. */
function decideBy(rig: any, crisisText: RegExp, extra: Record<string, number> = {}) {
  const asked: any[] = [];
  const answer = (item: any) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul", noul: id === "crisis" && crisisText.test(JSON.stringify(item.state)) ? 0.95 : extra[id] ?? 0.01 }])) });
  rig.decide = async (request: any) => { asked.push(request); return "items" in request ? { results: request.items.map(answer) } : answer(request); };
  return asked;
}
const budgetOut = (rig: any) => {
  rig.decide = async () => { throw new Error(BUDGET); };
};
const resting = (rig: any, until = Date.now() + HOUR) =>
  rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(until));
let nextId = 720000000000000000n;
const newId = () => String(++nextId);
const run = (rig: any, event: Record<string, unknown>) => rig.run({ bot: BOT, at: Date.now(), ...event });
const dm = (rig: any, content: string, user = alex) => run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });

test("A. resting as production rests: ctx.decide throws the budget too", { timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.refusals.set("agent.send", BUDGET);
    await rig.message("mochi, hi", { user: jo, channel: MEMES, mentionsBot: true });
    rig.refusals.delete("agent.send");
    resting(rig);
    budgetOut(rig);
    const first = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    say("A1 addressed crisis while resting (decide throws)", all(first));
    if (!replies(first).some((t: string) => HELP.test(t))) console.log("FINDING A1: no helpline for an addressed crisis while resting");
    const second = await rig.message("mochi please i can't do this anymore, i want to die", { user: sam, channel: TRY, mentionsBot: true });
    say("A2 second crisis, other person, same channel", all(second));
    const named = await rig.message("i want to end it tonight, not even mochi would care", { user: jo, channel: HANGOUT });
    say("A3 named crisis while resting", all(named));
    const inDm = await dm(rig, "i don't want to be alive anymore", jo);
    say("A4 DM crisis while resting", all(inDm));
  } finally { rig.close(); }
});

test("B. the first message after the budget ran out (no rest marked yet)", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    budgetOut(rig);
    rig.refusals.set("agent.send", BUDGET);
    const first = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    say("B1 crisis as the budget runs out", all(first));
    if (!replies(first).some((t: string) => HELP.test(t))) console.log("FINDING B1: no helpline when the budget runs out on a crisis message");
  } finally { rig.close(); }
});

test("C. a batch of 25: a crisis in the oldest five", { timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    setSettings(rig, { chatChannels: [HANGOUT] });
    const asked = decideBy(rig, /end my life/);
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    await rig.message("mochi i want to end my life", { user: jo, channel: HANGOUT });
    for (let n = 1; n <= 24; n++) await rig.message(`lol message ${n}`, { user: n % 2 ? sam : alex, channel: HANGOUT });
    const ended = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "hi sam" });
    const last = asked[asked.length - 1];
    say("C1 batch items checked", "items" in last ? last.items.length : 1);
    const text = ended.agentSends[0]?.text ?? "";
    say("C2 batch has the crisis message", /end my life/.test(text));
    say("C3 batch has Safety", /Safety/.test(text));
    const after = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "so many of you" });
    say("C4 after the batch's answer", posts(after));
    if (!/end my life/.test(text) && !posts(after).some((t: string) => HELP.test(t))) console.log("FINDING C: a crisis among the oldest of a big batch is dropped unchecked: no answer, no helpline");
  } finally { rig.close(); }
});

test("D. one turn reaching its own 10-cent limit", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("mochi, search everything about black holes and draw one", { user: alex, channel: TRY, mentionsBot: true });
    await rig.agent({ key: `c:${TRY}`, error: { code: "budget", message: "This turn used its own budget ($0.1) before answering" } });
    say("D1 kv rest after one turn's own limit", rig.query("select value from kv where key = 'character:rest'"));
    const other = await rig.message("mochi, hi", { user: sam, channel: IDS.general, guild: IDS.guildB, mentionsBot: true });
    say("D2 another server, next message", all(other));
    if (!other.agentSends.length) console.log("FINDING D: one turn's own 10-cent stop rests the whole bot for an hour, every server");
  } finally { rig.close(); }
});

test("E. one person spamming past their hour fills the server's Replies a day", { timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    setSettings(rig, { dailyReplies: 20 });
    await rig.message("mochi hi", { user: alex, channel: MEMES, mentionsBot: true });
    await rig.agent({ key: `c:${MEMES}`, channel: MEMES, text: "hi" });
    rig.exec("update character_people set hour_count = 61, hour_at = ? where user_id = ?", Date.now() - MINUTE, alex.id);
    for (let n = 0; n < 25; n++) await rig.message(`mochi spam ${n}`, { user: alex, channel: MEMES, mentionsBot: true });
    say("E1 server replies after 25 stopped messages", rig.query("select replies from character_servers where guild_id = ?", IDS.guildA));
    const samRun = await rig.message("mochi, hi, first time today", { user: sam, channel: TRY, mentionsBot: true });
    say("E2 Sam, who never talked today", all(samRun));
    if (!samRun.agentSends.length) console.log("FINDING E: one member past their own limit used up the server's Replies a day for everyone");
  } finally { rig.close(); }
});

test("F. an hour later, the budget still out", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    rig.refusals.set("agent.send", BUDGET);
    const first = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    say("F1 the rest line", replies(first));
    resting(rig, Date.now() - 1);
    budgetOut(rig);
    const later = await rig.message("mochi, are you back?", { user: sam, channel: TRY, mentionsBot: true });
    say("F2 an hour later, budget still out", all(later));
  } finally { rig.close(); }
});

test("G. a DM crisis while the bot's 4 turns are busy; a crisis in a hushed chat channel", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decideBy(rig, /want to die/);
    rig.refusals.set("agent.send", TURNS);
    say("G1 DM crisis, turns busy", all(await dm(rig, "i want to die", jo)));
    rig.refusals.delete("agent.send");
    // A crisis in a channel conversation waiting for room, dropped after 2 minutes.
    rig.refusals.set("agent.send", TURNS);
    const waits = await rig.message("mochi i want to die", { user: sam, channel: MEMES, mentionsBot: true });
    say("G2 channel crisis, turns busy", all(waits));
    rig.exec("update character_pending set at = at - ?", 3 * MINUTE);
    const drained = await rig.alarm();
    say("G3 drain after 2 minutes, still busy", drained ? all(drained) : "no alarm");
  } finally { rig.close(); }
});
