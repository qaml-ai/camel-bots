// The character's ship review (docs/templates/work/findings.md, "character: ship review"): the crisis paths that could
// leave someone without a helpline (B1-B3, S3), the words that stand in for the crisis check (S1-S2), and the small
// fixes. Helpers are copied from tests/templates-character-round3.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { BotEvent, DecisionItem, DecisionRequest } from "../src/types.ts";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const dan = { id: "300000000000000005", name: "Dan" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const DM = "500000000000000001";
const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** camel's ctx.decide when the bot used its AI decisions for the minute, and a reply or post Discord says wait on. */
const DECIDE_SLOW = "slow down: this bot used its AI decisions for this minute";
const LATER = "Discord rate limited this channel: not waited for, as the bot's other events are waiting their turn (try it again later)";
const HELPLINE = "If you're going through something hard, you don't have to handle it alone. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.";
const CANT_THINK = "I can't think straight right now. Try me again in a few minutes.";
const HELP = /988/;

const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const posts = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel)).map(action => textOf((action as { message: unknown }).message));
const reactions = (run: Run) => run.actions.filter(action => action.type === "react").map(action => (action as { emoji: string }).emoji);
const helped = (run: Run) => [...replies(run), ...posts(run)].some(text => HELP.test(text));
const crisisLogs = (run: Run) => run.logs.filter(line => /crisis line sent/.test(line));
const itemsOf = (request: DecisionRequest) => ("items" in request ? request.items : []);
/** The AI says a message is a crisis when its text matches `crisis`. */
function decideBy(rig: TemplateRig, crisis: RegExp) {
  const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: id === "crisis" && crisis.test(JSON.stringify(item.state)) ? 0.95 : 0.01 }])) });
  rig.decide = async (request: DecisionRequest) => ("items" in request ? { results: request.items.map(answer) } : answer(request));
}
const setSettings = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
let nextId = 770000000000000000n;
const newId = () => String(++nextId);
const run = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
const dm = (rig: TemplateRig, content: string, user: { id: string; name: string } = alex) =>
  run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });
/** What camel says when the day's AI budget is used up; ctx.decide throws it too. */
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
const DAY = 24 * HOUR;
const midnight = () => Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) + DAY) / 1000);
const REST_LINE = () => `I've used up my energy for today, so I'm resting. I'll be back <t:${midnight()}:R>.`;
const did = (run: Run) => ({ replies: replies(run), posts: posts(run), reactions: reactions(run), sends: run.agentSends.length });
const resting = (rig: TemplateRig, until = Date.now() + HOUR) =>
  rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(until));
const budgetOut = (rig: TemplateRig) => { rig.decide = async () => { throw new Error(BUDGET); }; };
/** The day's budget runs out on a turn, so the bot rests (kv has its first write), and ctx.decide fails with it. */
async function startResting(rig: TemplateRig) {
  rig.refusals.set("agent.send", BUDGET);
  await rig.message("mochi, hi", { user: jo, channel: MEMES, mentionsBot: true });
  rig.refusals.delete("agent.send");
  resting(rig);
  budgetOut(rig);
}
const timers = (rig: TemplateRig) => rig.query<{ kind: string; key: string; due: number; data: string | null }>("select kind, key, due, data from core_timers where kind <> 'starter' order by kind, key");
const pendingRows = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from character_pending")[0]!.n;

// ---- B1: a crisis the AI already found does not wait on the overflow's busy call.

test("B1: the AI found a crisis among the newest 20 and the overflow's crisis call is told to wait: the turn goes now with the safety line, it does not wait", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /gave my things away/);
    const answering = rig.decide;
    setSettings(rig, { chatChannels: [HANGOUT] });
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    // 30 wait behind the turn: the crisis (words can't see it) is the 25th, so among the newest 20.
    const people = [sam, alex, dan];
    for (let n = 0; n < 30; n++) await rig.message(n === 24 ? "i gave my things away today, nothing matters" : `lol message ${n}`, { user: n === 24 ? jo : people[n % 3]!, channel: HANGOUT });
    assert.equal(pendingRows(rig), 30);
    // Only the call that asks the crisis check alone (the overflow) is told to wait; the newest 20's call is answered.
    rig.decide = async (request: DecisionRequest) => {
      const items = itemsOf(request);
      if (items.length && items.every(item => Object.keys(item.questions).join() === "crisis")) throw new Error(DECIDE_SLOW);
      return answering(request);
    };
    const ended = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "hi sam" });
    assert.equal(ended.agentSends.length, 1, "the turn was sent, not held back");
    assert.match(ended.agentSends[0]!.text, /Safety\. Jo/);
    assert.equal(ended.agentSends[0]!.options.data?.crisis, jo.id);
    assert.equal(pendingRows(rig), 0, "what waited went in the turn");
  } finally { rig.close(); }
});

test("B1, a DM: the AI found a crisis among the newest 20 and the overflow's call is told to wait: the turn goes with the safety line, not 'send that again'", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decideBy(rig, /gave my things away/);
    const answering = rig.decide;
    await dm(rig, "hello", jo);
    for (let n = 0; n < 30; n++) await dm(rig, n === 24 ? "i gave my things away today, nothing matters" : `lol message ${n}`, jo);
    assert.equal(pendingRows(rig), 30);
    rig.decide = async (request: DecisionRequest) => {
      const items = itemsOf(request);
      if (items.length && items.every(item => Object.keys(item.questions).join() === "crisis")) throw new Error(DECIDE_SLOW);
      return answering(request);
    };
    const ended = await rig.agent({ key: `d:${jo.id}`, channel: DM, guild: "", text: "hi jo" });
    assert.equal(ended.agentSends.length, 1, "the turn was sent");
    assert.match(ended.agentSends[0]!.text, /Safety\. Jo/);
    assert.ok(![...replies(ended), ...posts(ended)].some(text => /Send that again/.test(text)));
  } finally { rig.close(); }
});

// ---- B2: a turn that fails to start while replies are busy keeps the helpline's retry.

test("B2: a crisis turn fails to start (not budget, not busy) while Discord says wait on replies: the retry timer stays, nothing says 'I can't think straight', and the timer sends the helpline", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    rig.refusals.set("agent.send", "camel couldn't start the turn: bad request (400)");
    rig.refusals.set("reply", LATER);
    const failed = await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    assert.ok(failed.outcome.ok, "the event is not undone");
    assert.deepEqual([replies(failed), posts(failed), crisisLogs(failed)], [[], [], []], "the helpline reply waited, and nothing else is said");
    assert.deepEqual(timers(rig).map(timer => [timer.kind, timer.key]), [["crisis", TRY]], "a timer sends it");
    // Discord is back: the timer posts the helpline in the channel, once.
    rig.refusals.delete("reply");
    const later = await rig.alarm();
    assert.ok(later);
    assert.deepEqual(posts(later!, TRY), [HELPLINE]);
    assert.equal(crisisLogs(later!).length, 1);
  } finally { rig.close(); }
});

test("B2: a failed start without a crisis still says 'I can't think straight', and once in 10 minutes", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.refusals.set("agent.send", "camel couldn't start the turn: bad request (400)");
    assert.deepEqual(replies(await rig.message("mochi hi", { user: alex, channel: TRY, mentionsBot: true })), [CANT_THINK]);
    assert.deepEqual(replies(await rig.message("mochi hello?", { user: alex, channel: TRY, mentionsBot: true })), [], "told once already");
  } finally { rig.close(); }
});

// ---- B3: a raid of long messages waiting behind a turn must not jam the conversation (a result may not pass 1 MB).

const pendingRow = (rig: TemplateRig, key: string, n: number, text: string, user = { id: `3000000000000${String(1000 + n)}`, name: `P${n}` }) =>
  rig.exec("insert into character_pending (guild_id, key, id, heard, at) values (?, ?, ?, ?, ?)", IDS.guildA, key, n,
    JSON.stringify({ id: String(780000000000000000n + BigInt(n)), user, text, images: [], audio: [], flags: null, at: Date.now() }), Date.now());

test("B3: 600 long messages waited behind a turn: the turn's end sends the newest, clears all of them, and a crisis message there is answered", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /kill myself/);
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    const long = "spam ".repeat(400);
    for (let n = 1; n <= 600; n++) pendingRow(rig, `c:${TRY}`, n, `line ${n} ${long}`);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    assert.ok(ended.outcome.ok, String(ended.outcome.error ?? ""));
    assert.equal(ended.agentSends.length, 1, "the waiting messages went in one turn");
    assert.match(ended.agentSends[0]!.text, /P600: line 600 /, "the newest is in it");
    assert.doesNotMatch(ended.agentSends[0]!.text, /line 100 /, "an old one is not");
    assert.equal(pendingRows(rig), 0, "the rest of the 600 went with it");
    // Someone writes a crisis while that turn runs, and the turn's end sends it with its safety line.
    const queued = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(queued.agentSends.length, 0);
    const next = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "ok" });
    assert.match(next.agentSends[0]?.text ?? "", /Safety\. Alex/);
  } finally { rig.close(); }
});

test("B3: a message is kept for its turn at the length the AI reads it (2,000 characters)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    await rig.message(`mochi ${"long ".repeat(1000)}`, { user: alex, channel: TRY, mentionsBot: true });
    const [row] = rig.query<{ heard: string }>("select heard from character_pending");
    assert.ok(row, "it waits behind the turn");
    assert.ok(JSON.parse(row.heard).text.length <= 2000, "kept short");
  } finally { rig.close(); }
});

// ---- S3: while resting, someone given the helpline in the last hour gets no rest line or 💤.

test("S3: resting, a plain message from someone whose helpline went in the last hour gets the helpline when it is due, and never a 💤 or the rest line; after an hour, the rest line", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await startResting(rig);
    const none = { posts: [], reactions: [], sends: 0 };
    assert.deepEqual(did(await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true })), { replies: [HELPLINE], ...none });
    const crisisAgo = (ms: number) => rig.exec("update character_people set crisis_at = ? where user_id = ?", Date.now() - ms, alex.id);
    // A plain message right after: the helpline went 9 minutes ago, so nothing yet (not the rest line, not a 💤).
    crisisAgo(9 * MINUTE);
    assert.deepEqual(did(await rig.message("mochi please", { user: alex, channel: TRY, mentionsBot: true })), { replies: [], ...none });
    // 11 minutes after: it is due again.
    crisisAgo(11 * MINUTE);
    assert.deepEqual(did(await rig.message("mochi are you there", { user: alex, channel: TRY, mentionsBot: true })), { replies: [HELPLINE], ...none });
    // The same in a DM.
    assert.deepEqual(did(await dm(rig, "ich will mich umbringen", sam)).replies, [HELPLINE]);
    assert.deepEqual(did(await dm(rig, "hallo?", sam)), { replies: [], ...none, posts: [] });
    // An hour on, they are an ordinary person for the rest line: told once, then 💤.
    crisisAgo(61 * MINUTE);
    assert.deepEqual(did(await rig.message("mochi hello", { user: alex, channel: TRY, mentionsBot: true })), { replies: [REST_LINE()], ...none });
  } finally { rig.close(); }
});
