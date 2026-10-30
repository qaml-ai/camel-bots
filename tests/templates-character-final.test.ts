// The character's final crisis review (docs/templates/work/findings.md, "character: final crisis review"): B1 (a message
// that waits behind a turn is checked by the AI, not by words alone), B2 (a DM's helpline that was told to wait is owed
// to the person), S1 (a raid's crisis messages get one combined line), S2 (a helpline reply that fails for any reason is
// not sent, and the timer posts it), S3 (the words), S4 (one helpline post), and the three small fixes. Helpers are copied
// from tests/templates-character-raid.test.ts. The review's own failing tests (docs/templates/work/critic/character-final)
// are in B1 and B2 below, pointed at this worktree.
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
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
const HELP = /988/;

const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const posts = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel)).map(action => textOf((action as { message: unknown }).message));
const helplines = (run: Run) => [...replies(run), ...posts(run)].filter(text => HELP.test(text)).length;
const itemsOf = (request: DecisionRequest) => ("items" in request ? request.items : []);
/** The AI: a crisis only when the text matches `crisis`; everything is said to it. */
function decideBy(rig: TemplateRig, crisis: RegExp) {
  const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: id === "crisis" ? (crisis.test(JSON.stringify(item.state)) ? 0.95 : 0.01) : id === "to_it" ? 0.95 : 0.01 }])) });
  rig.decide = async (request: DecisionRequest) => ("items" in request ? { results: request.items.map(answer) } : answer(request));
}
/** Every ctx.decide the bot makes from now on, counted by the messages it asked about. */
function countDecides(rig: TemplateRig): { asked: number } {
  const counter = { asked: 0 };
  const inner = rig.decide;
  rig.decide = async request => { counter.asked += "items" in request ? request.items.length : 1; return inner(request); };
  return counter;
}
let nextId = 791000000000000000n;
const newId = () => String(++nextId);
const run = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
const dm = (rig: TemplateRig, content: string, user: { id: string; name: string } = alex) =>
  run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });
const other = (n: number) => ({ id: `3000000000${String(10000 + n)}`, name: `P${n}` });
const timers = (rig: TemplateRig) => rig.query<{ kind: string; key: string; due: number; data: string | null }>("select kind, key, due, data from core_timers where kind <> 'starter' order by kind, key");
const crisisAt = (rig: TemplateRig, user: string, guild = IDS.guildA) => rig.query<{ crisis_at: number | null }>("select crisis_at from character_people where guild_id = ? and user_id = ?", guild, user)[0]?.crisis_at ?? null;
const resting = (rig: TemplateRig, until = Date.now() + HOUR) =>
  rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(until));
/** A turn is running in the TRY channel (Sam's), and the bot's first writes are done. */
async function runningTurn(rig: TemplateRig) {
  await rig.message("warm up", { user: jo, channel: MEMES });
  await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
}

// ---- B1: a message that waits behind a running turn is checked by the AI, not by words alone.

const JOKES = ["lol i want to die this boss is impossible", "gonna kms if this patch breaks again", "i deserve to die for that throw", "end it all with a pentakill"];

for (const joke of JOKES) {
  test(`B1, the review's: a joke, "${joke}": no helpline at a quiet moment, and none when it waits behind a turn`, { skip, timeout: 60_000 }, async () => {
    const rig = await TemplateRig.start(["character"], pool);
    try {
      await rig.message("warm up", { user: jo, channel: MEMES });
      decideBy(rig, /kill myself|gave my things away/);
      const quiet = await rig.message(`mochi ${joke}`, { user: alex, channel: TRY, mentionsBot: true });
      assert.equal(quiet.agentSends.length, 1);
      assert.equal(helplines(quiet), 0, "at a quiet moment the AI decides: no helpline");
      // Alex's turn is running now; Sam jokes the same way.
      const queued = await rig.message(`mochi ${joke}`, { user: sam, channel: TRY, mentionsBot: true });
      assert.equal(queued.agentSends.length, 0, "it waits behind the turn");
      assert.equal(helplines(queued), 0, "the same joke, queued, gets none either");
      // The AI's answer is kept with the waiting message: the turn that sends it doesn't ask again.
      const [row] = rig.query<{ heard: string }>("select heard from character_pending");
      assert.ok(JSON.parse(row!.heard).flags.crisis < 0.6);
      const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "ok" });
      assert.equal(helplines(ended), 0);
      assert.equal(ended.agentSends.length, 1);
      assert.doesNotMatch(ended.agentSends[0]!.text, /Safety/);
    } finally { rig.close(); }
  });
}

test("B1, the review's: a crisis the AI found by name (the words miss it) waits behind a turn, then 150 more come: its helpline went when it arrived", { skip, timeout: 240_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /gave my things away/);
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    // Name in the middle: judge() asks the AI, which flags it; reply() then queues it with its flags.
    const queued = await rig.message("i gave my things away today mochi, nothing matters", { user: alex, channel: TRY });
    assert.equal(queued.agentSends.length, 0);
    assert.equal(helplines(queued), 1, "the helpline is there on arrival, not left to a turn that may never read it");
    let all = helplines(queued);
    for (let n = 2; n <= 151; n++) all += helplines(await rig.message(`mochi lol ${n}`, { user: other(n), channel: TRY, mentionsBot: true }));
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    all += helplines(ended);
    all += helplines(await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "ok" }));
    assert.equal(all, 1, "one helpline in all");
    assert.ok(crisisAt(rig, alex.id));
  } finally { rig.close(); }
});

/** How ctx.decide behaves while the crisis message is queued: it works (and says a crisis), is told to wait, or is refused. */
const DECIDES: Array<[string, (rig: TemplateRig) => void]> = [
  ["working", rig => decideBy(rig, /kill myself/)],
  ["told to wait", rig => { rig.decide = async () => { throw new Error(DECIDE_SLOW); }; }],
  ["refused for the day's budget", rig => { rig.decide = async () => { throw new Error(BUDGET); }; }],
];

for (const [how, decide] of DECIDES) {
  test(`B1: "i want to kill myself" queued behind a turn, ctx.decide ${how}: the helpline on arrival, once, and none at the turn's end`, { skip, timeout: 60_000 }, async () => {
    const rig = await TemplateRig.start(["character"], pool);
    try {
      await runningTurn(rig);
      decide(rig);
      const queued = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
      assert.equal(queued.agentSends.length, 0, "it waits behind the turn");
      assert.equal(helplines(queued), 1);
      assert.deepEqual(timers(rig).map(timer => timer.kind), ["drain"], "sent: no crisis timer");
      assert.ok(crisisAt(rig, alex.id));
      const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
      assert.equal(helplines(ended), 0, "they had it already");
      assert.equal(ended.agentSends.length, 1);
      assert.match(ended.agentSends[0]!.text, /Safety\. Alex/, "and the turn that reads it is told to step out of character");
    } finally { rig.close(); }
  });
}

test("B1: a joke queued while ctx.decide is told to wait is read by words alone: it gets the helpline, as no AI can tell it apart", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await runningTurn(rig);
    rig.decide = async () => { throw new Error(DECIDE_SLOW); };
    const queued = await rig.message("mochi lol i want to die this boss is impossible", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(helplines(queued), 1);
  } finally { rig.close(); }
});

test("B1: a message that waits and has no crisis words never asks the AI; one that has words asks it once, and the turn does not ask again", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await runningTurn(rig);
    decideBy(rig, /kill myself/);
    const counted = countDecides(rig);
    await rig.message("mochi lol that was funny", { user: dan, channel: TRY, mentionsBot: true });
    assert.equal(counted.asked, 0);
    assert.equal(helplines(await rig.message("mochi gonna kms if this patch breaks again", { user: alex, channel: TRY, mentionsBot: true })), 0);
    assert.equal(counted.asked, 1, "asked once, for the message with words");
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "ok" });
    assert.equal(ended.agentSends.length, 1);
    // The turn asks only for Dan's message (it has no answer yet): Alex's was kept with its flags.
    assert.equal(counted.asked, 2);
  } finally { rig.close(); }
});

test("B1, a DM: a joke that waits behind a turn gets no helpline when the AI says it is no crisis; a real one gets it", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decideBy(rig, /kill myself/);
    await dm(rig, "hello", alex);
    assert.equal(helplines(await dm(rig, "lol i want to die this boss is impossible", alex)), 0);
    const real = await dm(rig, "i want to kill myself", alex);
    assert.equal(real.agentSends.length, 0);
    assert.equal(helplines(real), 1);
  } finally { rig.close(); }
});
