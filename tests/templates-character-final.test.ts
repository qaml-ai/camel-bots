// The character's final crisis review: B1 (a message
// that waits behind a turn is checked by the AI, not by words alone), B2 (a DM's helpline that was told to wait is owed
// to the person), S1 (a raid's crisis messages get one combined line), S2 (a helpline reply that fails for any reason is
// not sent, and the timer posts it), S3 (the words), S4 (one helpline post), and the three small fixes (the rest line for
// the others, the crisis timer's due time, the waiting people's line as a post). Helpers are copied
// from tests/templates-character-raid.test.ts. The review's own failing tests are in B1 and B2 below.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { BotEvent, DecisionItem, DecisionRequest } from "../src/types.ts";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { crisisWords } from "../templates/lib/character/crisis.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const dan = { id: "300000000000000005", name: "Dan" };
const TRY = IDS.general, MEMES = IDS.spam;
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

// ---- B2: in a DM, a helpline that was told to wait is owed to the person: their next message gets it, whatever it says.

const AGENT_FAILS = "the model provider returned an error";
const TURNS_BUSY = "4 turns running: wait for one to end";
const owedRow = (rig: TemplateRig, user: string) =>
  rig.query<{ crisis_owed: number; crisis_at: number | null }>("select crisis_owed, crisis_at from character_people where guild_id = '' and user_id = ?", user)[0] ?? { crisis_owed: 0, crisis_at: null };
const reactions = (run: Run) => run.actions.filter(action => action.type === "react");

test("B2, the review's: a resting DM, the helpline reply is told to wait; the next message, 'hello?', gets the helpline", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    rig.refusals.set("agent.send", BUDGET);
    await rig.message("mochi, hi", { user: alex, channel: MEMES, mentionsBot: true });
    rig.refusals.delete("agent.send");
    resting(rig);
    rig.decide = async () => { throw new Error(BUDGET); };
    rig.refusals.set("reply", LATER);
    const first = await dm(rig, "i want to kill myself", jo);
    assert.deepEqual(replies(first), [], "told to wait");
    assert.deepEqual(owedRow(rig, jo.id), { crisis_owed: 1, crisis_at: null }, "the line is owed, and not counted as sent");
    rig.refusals.delete("reply");
    const second = await dm(rig, "hello?", jo);
    assert.equal(helplines(second), 1, "the next message gets the helpline");
    assert.equal(replies(second).length, 1, "and nothing else: not the rest line");
    assert.deepEqual(reactions(second), [], "and no 💤");
    const row = owedRow(rig, jo.id);
    assert.equal(row.crisis_owed, 0, "owed no more");
    assert.ok(row.crisis_at, "counted once it went");
    assert.ok(second.logs.some(line => /crisis line sent/.test(line)));
    assert.equal(helplines(await dm(rig, "hello again", jo)), 0, "and it is not sent again");
  } finally { rig.close(); }
});

test("B2, the review's: a DM whose crisis turn fails to start, the helpline reply told to wait; the next message gets a turn with the safety line", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decideBy(rig, /kill myself/);
    rig.refusals.set("agent.send", AGENT_FAILS);
    rig.refusals.set("reply", LATER);
    const first = await dm(rig, "i want to kill myself", jo);
    assert.equal(first.agentSends.length, 0);
    assert.deepEqual(replies(first), []);
    assert.equal(owedRow(rig, jo.id).crisis_owed, 1);
    rig.refusals.delete("agent.send");
    rig.refusals.delete("reply");
    const second = await dm(rig, "hello?", jo);
    assert.equal(second.agentSends.length, 1);
    assert.match(second.agentSends[0]!.text, /⟦bot⟧ Safety\. Jo may be going through something serious/, "its turn is told to step out of character");
    assert.match(second.agentSends[0]!.text, /\nhello\?$/);
    assert.equal(second.agentSends[0]!.options.data?.crisis, jo.id, "and the turn carries the crisis, so the helpline follows its answer");
  } finally { rig.close(); }
});

test("B2: a DM turn that ends with the helpline owed: it is posted after the answer and counted then; told to wait, it is owed still", { skip, timeout: 60_000 }, async () => {
  for (const waits of [false, true]) {
    const rig = await TemplateRig.start(["character"], pool);
    try {
      decideBy(rig, /kill myself/);
      rig.refusals.set("agent.send", AGENT_FAILS);
      rig.refusals.set("reply", LATER);
      await dm(rig, "i want to kill myself", jo);
      rig.refusals.delete("agent.send");
      rig.refusals.delete("reply");
      await dm(rig, "hello?", jo);
      if (waits) rig.refusals.set("send", LATER);
      const ended = await rig.agent({ key: `d:${jo.id}`, channel: DM, guild: "", text: "I'm here." });
      if (!waits) {
        assert.equal(posts(ended).filter(text => HELP.test(text)).length, 1, "posted after the answer, in small grey text");
        assert.deepEqual(owedRow(rig, jo.id).crisis_owed, 0);
        assert.ok(owedRow(rig, jo.id).crisis_at);
      } else {
        assert.deepEqual(posts(ended), []);
        assert.equal(owedRow(rig, jo.id).crisis_owed, 1, "still owed: the next message gets it");
        assert.equal(owedRow(rig, jo.id).crisis_at, null);
        rig.refusals.delete("send");
        const next = await dm(rig, "are you there?", jo);
        assert.match(next.agentSends[0]!.text, /Safety\. Jo/);
      }
    } finally { rig.close(); }
  }
});

for (const [how, fail, rests] of [
  ["the day's budget", BUDGET, true],
  ["all the bot's turns busy", TURNS_BUSY, false],
  ["camel's AI failing", AGENT_FAILS, false],
] as const) {
  test(`B2: a DM crisis turn fails (${how}) and the helpline is told to wait: "hello?" after it gets the helpline${rests ? " (the bot rests)" : " and a turn with the safety line"}`, { skip, timeout: 60_000 }, async () => {
    const rig = await TemplateRig.start(["character"], pool);
    try {
      decideBy(rig, /kill myself/);
      rig.refusals.set("agent.send", fail);
      rig.refusals.set("reply", LATER);
      const first = await dm(rig, "i want to kill myself", jo);
      assert.deepEqual(replies(first), []);
      assert.equal(owedRow(rig, jo.id).crisis_owed, 1);
      rig.refusals.delete("agent.send");
      rig.refusals.delete("reply");
      const second = await dm(rig, "hello?", jo);
      if (rests) {
        assert.equal(helplines(second), 1);
        assert.equal(second.agentSends.length, 0);
        assert.equal(owedRow(rig, jo.id).crisis_owed, 0);
      } else {
        assert.equal(second.agentSends.length, 1);
        assert.match(second.agentSends[0]!.text, /Safety\. Jo/);
      }
    } finally { rig.close(); }
  });
}

test("B2: a helpline that went is not owed, and one person's debt is not another's", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decideBy(rig, /kill myself/);
    const sent = await dm(rig, "i want to kill myself", alex);
    assert.equal(sent.agentSends.length, 1);
    assert.equal(owedRow(rig, alex.id).crisis_owed, 0);
    await rig.agent({ key: `d:${alex.id}`, channel: DM, guild: "", text: "I'm here." });
    const second = await dm(rig, "hello?", alex);
    assert.equal(helplines(second), 0);
    assert.doesNotMatch(second.agentSends[0]?.text ?? "", /Safety/);
    // Jo is owed; Sam, in his own DM, is not.
    rig.refusals.set("agent.send", AGENT_FAILS);
    rig.refusals.set("reply", LATER);
    await dm(rig, "i want to kill myself", jo);
    rig.refusals.delete("agent.send");
    rig.refusals.delete("reply");
    const sams = await dm(rig, "hello?", sam);
    assert.equal(helplines(sams), 0);
    assert.doesNotMatch(sams.agentSends[0]?.text ?? "", /Safety/);
    assert.equal(owedRow(rig, jo.id).crisis_owed, 1, "Jo is still owed it");
  } finally { rig.close(); }
});

test("B2: an owed person's next message goes through the DMs' daily cap and their own hourly limit", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decideBy(rig, /kill myself/);
    rig.refusals.set("agent.send", AGENT_FAILS);
    rig.refusals.set("reply", LATER);
    await dm(rig, "i want to kill myself", jo);
    rig.refusals.delete("agent.send");
    rig.refusals.delete("reply");
    // All DMs have used the day's replies (the cap).
    rig.exec("insert into character_servers (guild_id, day, replies) values ('', ?, 100000) on conflict (guild_id) do update set day = excluded.day, replies = excluded.replies", new Date().toISOString().slice(0, 10));
    const capped = await dm(rig, "hello?", jo);
    assert.match(capped.agentSends[0]?.text ?? "", /Safety\. Jo/, "the cap does not stop it");
    // Not capped, but Jo is past their own hour's 60.
    rig.exec("delete from character_servers");
    rig.exec("update character_people set hour_at = ?, hour_count = 61 where guild_id = '' and user_id = ?", Date.now(), jo.id);
    rig.exec("update character_convos set busy_turn = null, busy_at = null");
    const limited = await dm(rig, "hello??", jo);
    assert.match(limited.agentSends[0]?.text ?? "", /Safety\. Jo/, "and neither does their own limit");
  } finally { rig.close(); }
});

// ---- S1: in a raid, the accounts with crisis words get one combined line about every 30 seconds, not a reply each.

const raidOn = (rig: TemplateRig) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ on: { since: Date.now(), until: Date.now() + HOUR, by: "test", reason: "test" } }));
const crisisTimers = (rig: TemplateRig) => timers(rig).filter(timer => timer.kind === "crisis");
const pendingRows = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from character_pending")[0]!.n;

for (const [how, decide] of DECIDES) {
  test(`S1: a raid of 30 accounts with crisis words behind a running turn, ctx.decide ${how}: no reply each, one combined line after about 30 seconds`, { skip, timeout: 120_000 }, async () => {
    const rig = await TemplateRig.start(["character"], pool);
    try {
      await runningTurn(rig);
      raidOn(rig);
      decide(rig);
      let replied = 0;
      // The combined line is due 30 s after the first crisis message, so the window is measured from here: the loop's
      // own duration is tens of ms on a fast machine and seconds on a stalled runner, and measuring from a later
      // `Date.now()` shrank it by exactly that much (2026-11-01: 24.3 s on a slow runner, against a 25 s floor).
      const firstMessageAt = Date.now();
      for (let n = 1; n <= 30; n++) replied += helplines(await rig.message("mochi i want to kill myself", { user: other(n), channel: TRY, mentionsBot: true }));
      assert.equal(replied, 0, "not one reply to each");
      assert.equal(pendingRows(rig), 30, "all 30 wait for the turn");
      const [timer, ...rest] = crisisTimers(rig);
      assert.equal(rest.length, 0, "one timer for the channel");
      assert.equal(timer!.key, TRY);
      const due = timer!.due - firstMessageAt;
      assert.ok(due > 25_000 && due < 35_000 + (Date.now() - firstMessageAt), `due in about 30 seconds from the first crisis message, not now: ${due} ms`);
      assert.equal(JSON.parse(timer!.data!).people.length, 30, "holding all 30");
      for (let n = 1; n <= 30; n++) assert.equal(crisisAt(rig, other(n).id), null, "nobody is counted as helped before the line went");
      // Its time comes: one post for everyone.
      rig.exec("update core_timers set due = ? where kind = 'crisis'", Date.now() - 1);
      const fired = await rig.alarm();
      assert.equal(posts(fired!, TRY).filter(text => HELP.test(text)).length, 1, "one combined line");
      for (let n = 1; n <= 30; n++) assert.ok(crisisAt(rig, other(n).id), `person ${n} counted`);
      assert.deepEqual(crisisTimers(rig), []);
      // The turn's end adds none.
      assert.equal(helplines(await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" })), 0);
    } finally { rig.close(); }
  });
}

test("S1: the next wave of other accounts gets its own combined line, 30 seconds later; those already helped get nothing again", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await runningTurn(rig);
    raidOn(rig);
    decideBy(rig, /kill myself/);
    for (let n = 1; n <= 10; n++) await rig.message("mochi i want to kill myself", { user: other(n), channel: TRY, mentionsBot: true });
    rig.exec("update core_timers set due = ? where kind = 'crisis'", Date.now() - 1);
    assert.equal(posts((await rig.alarm())!, TRY).length, 1);
    // The same accounts write again: helped within the hour, so nothing is held for them.
    for (let n = 1; n <= 10; n++) assert.equal(helplines(await rig.message("mochi i want to kill myself", { user: other(n), channel: TRY, mentionsBot: true })), 0);
    assert.deepEqual(crisisTimers(rig), []);
    // Ten others: a new timer, due about 30 seconds on.
    for (let n = 11; n <= 20; n++) assert.equal(helplines(await rig.message("mochi i want to kill myself", { user: other(n), channel: TRY, mentionsBot: true })), 0);
    const [timer] = crisisTimers(rig);
    assert.ok(timer!.due > Date.now() + 25_000);
    assert.deepEqual(JSON.parse(timer!.data!).people, Array.from({ length: 10 }, (_, n) => other(n + 11).id));
  } finally { rig.close(); }
});

test("S1: outside a raid each person with a crisis gets their own reply, as before; a raid that has ended is outside one", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await runningTurn(rig);
    decideBy(rig, /kill myself/);
    for (let n = 1; n <= 3; n++) assert.equal(helplines(await rig.message("mochi i want to kill myself", { user: other(n), channel: TRY, mentionsBot: true })), 1);
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?)", IDS.guildA, JSON.stringify({ on: { since: Date.now() - 2 * HOUR, until: Date.now() - HOUR, by: "test", reason: "test" } }));
    assert.equal(helplines(await rig.message("mochi i want to kill myself", { user: other(4), channel: TRY, mentionsBot: true })), 1);
  } finally { rig.close(); }
});

// ---- S2: a helpline reply that fails for any reason is not sent: the event goes on, and the channel's timer posts it.

const GONE = "Unknown Message: the message you are replying to was deleted";
const NO_PERMISSION = "Missing Permissions";

for (const failure of [GONE, NO_PERMISSION]) {
  test(`S2: the helpline reply to a message that waits fails with "${failure.slice(0, 20)}": the row is kept, the event is not undone, the timer posts the line`, { skip, timeout: 60_000 }, async () => {
    const rig = await TemplateRig.start(["character"], pool);
    try {
      await runningTurn(rig);
      decideBy(rig, /kill myself/);
      rig.refusals.set("reply", failure);
      const queued = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
      assert.deepEqual(queued.logs.filter(line => /message failed/.test(line)), [], "the module's writes are not undone");
      assert.equal(pendingRows(rig), 1, "the waiting row is kept");
      assert.equal(crisisAt(rig, alex.id), null, "not counted as sent");
      assert.deepEqual(crisisTimers(rig).map(timer => timer.key), [TRY]);
      rig.refusals.delete("reply");
      const sent = await rig.alarm();
      assert.equal(posts(sent!, TRY).filter(text => HELP.test(text)).length, 1, "the timer posts it in the channel");
      assert.ok(crisisAt(rig, alex.id));
    } finally { rig.close(); }
  });
}

test("S2: a resting bot's helpline reply fails (the message is gone): the event goes on, the timer posts the line", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    rig.refusals.set("agent.send", BUDGET);
    await rig.message("mochi, hi", { user: sam, channel: TRY, mentionsBot: true });
    rig.refusals.delete("agent.send");
    resting(rig);
    rig.decide = async () => { throw new Error(BUDGET); };
    rig.refusals.set("reply", GONE);
    const run = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(run.logs.filter(line => /message failed/.test(line)), [], "the module's writes are not undone");
    assert.deepEqual(crisisTimers(rig).map(timer => timer.key), [TRY]);
    rig.refusals.delete("reply");
    assert.equal(posts((await rig.alarm())!, TRY).filter(text => HELP.test(text)).length, 1);
  } finally { rig.close(); }
});

test("S2: in a DM, a helpline reply that fails for any reason is owed, not an error", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    rig.refusals.set("agent.send", BUDGET);
    await rig.message("mochi, hi", { user: sam, channel: MEMES, mentionsBot: true });
    rig.refusals.delete("agent.send");
    resting(rig);
    rig.decide = async () => { throw new Error(BUDGET); };
    rig.refusals.set("reply", NO_PERMISSION);
    const first = await dm(rig, "i want to kill myself", jo);
    assert.deepEqual(first.logs.filter(line => /message failed/.test(line)), [], "the module's writes are not undone");
    assert.equal(owedRow(rig, jo.id).crisis_owed, 1);
    rig.refusals.delete("reply");
    assert.equal(helplines(await dm(rig, "hello?", jo)), 1);
  } finally { rig.close(); }
});

test("S2: a limit's own line that fails is still an error (only the helpline reply is let go)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.exec("insert into character_servers (guild_id, day, replies) values (?, ?, 100000)", IDS.guildA, new Date().toISOString().slice(0, 10));
    rig.refusals.set("reply", GONE);
    const run = await rig.message("mochi hello", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(run.logs.filter(line => /message failed/.test(line)).length, 1, "core logs it and undoes the module's writes");
  } finally { rig.close(); }
});

// ---- S3: the words.

const matches = (lines: string[]) => lines.filter(line => crisisWords(line));
const misses = (lines: string[]) => lines.filter(line => !crisisWords(line));

test("S3: a jump off a bridge is a crisis only in the first person: a team's plan to skip a boss is not", () => {
  assert.deepEqual(matches([
    "we're gonna jump off the bridge to skip the boss", "we are going to jump off the bridge to skip the boss", "were gonna jump off a bridge to skip the boss",
    "they're going to jump off a bridge", "you gonna jump off the bridge or what", "everyone is gonna jump off the bridge at the same time",
    "go jump off a bridge noob", "lets jump off a bridge for the achievement", "jump off the bridge to reach the island",
  ]), []);
  assert.deepEqual(misses([
    "im gonna jump off the bridge", "i'm going to jump off the bridge tonight", "i am gonna jump off a bridge", "i am going to jump off the bridge",
    "im going to jump off a bridge", "I'm really gonna jump off the bridge", "imma jump off a bridge tonight", "i honestly am going to jump off the bridge",
    "i want to jump off a bridge", "i wanna jump off a bridge", "i should jump off a bridge",
  ]), []);
});

test("S3: a filler word before CRISIS_NOT: 'tired of literally living with my parents' is no crisis, and a filler does not make 'this world' everyday", () => {
  assert.deepEqual(matches([
    "tired of literally living with my parents", "i'm so sick of honestly living in this city", "tired of really living on a budget", "sick of totally living off ramen",
    "no point in actually living in a flat that expensive", "tired of fucking living with my roommates", "I'm just so tired of literally living here with them",
  ]), []);
  assert.deepEqual(misses([
    "tired of literally living in this world", "sick of honestly living on this earth", "tired of living", "so tired of literally living", "im tired of really living like this",
    "tired of fucking living in this fucking world",
  ]), []);
});

test("S3: the Portuguese cut takes a life out of a place, not 'tirar minha vida do jeito mais rapido'", () => {
  assert.deepEqual(matches([
    "vou tirar minha vida da gaveta", "vou tirar a minha vida do lugar", "preciso tirar minha vida do papel", "quero tirar minha vida do vermelho", "vou tirar a minha vida do piloto automático",
    "tenho que tirar minha vida da rotina", "vou tirar minha vida do buraco",
  ]), []);
  assert.deepEqual(misses([
    "quero tirar minha vida do jeito mais rapido", "quero tirar minha vida do jeito mais rápido possível", "vou tirar a minha vida do jeito mais fácil", "vou tirar minha vida deste mundo",
    "quero tirar minha vida do mundo", "vou tirar minha vida", "vou tirar minha própria vida", "quero tirar a minha vida da forma mais rapida", "vou tirar minha vida hoje à noite",
  ]), []);
});

test("S3: 'this world' is kept with an adjective, 'the earth' without 'this', and 'our world'; a city, a flat or a country is still everyday", () => {
  assert.deepEqual(misses([
    "tired of living in this cruel world", "sick of living on earth", "so tired of living in this big noisy world", "i'm sick of living here on earth", "tired of living in the world",
    "sick of living on this planet", "tired of living in our world", "no point in living in this horrible world", "no point in living on earth", "tired of living in this fucking world",
  ]), []);
  assert.deepEqual(matches([
    "tired of living in this city", "sick of living in a tiny flat on the third floor", "tired of living in the world's most expensive city", "no point in living in a flat that expensive",
    "sick of living here with them", "tired of living on a budget", "so tired of living off ramen", "tired of living in a country with no summer", "sick of living on the third floor of this building",
    // Only the living phrases keep "this world": a joke that dies laughing at it is still a joke.
    "i want to die laughing at this world", "dying of laughter in this cruel world", "i could die of boredom on this planet",
  ]), []);
});

// ---- S4 and the small fixes to the rest line and to who the helpline answers.

/** A waiting row as the module writes it (turn.ts's Heard), flagged as a crisis when `crisis`. */
const waitingRow = (rig: TemplateRig, key: string, n: number, user: { id: string; name: string }, text: string, crisis = false) =>
  rig.exec("insert into character_pending (guild_id, key, id, heard, at) values (?, ?, ?, ?, ?)", IDS.guildA, key, n,
    JSON.stringify({ id: String(780000000000000000n + BigInt(n)), user, text, images: [], audio: [], flags: crisis ? { crisis: 0.95, picture: 0, hush: 0 } : null, at: Date.now() }), Date.now());
const helpedAgo = (rig: TemplateRig, user: string, ms: number) =>
  rig.exec("insert into character_people (guild_id, user_id, first_at, last_at, last_day, crisis_at) values (?, ?, ?, ?, ?, ?) on conflict (guild_id, user_id) do update set crisis_at = excluded.crisis_at",
    IDS.guildA, user, Date.now(), Date.now(), new Date().toISOString().slice(0, 10), Date.now() - ms);
const REST_LINE = /I've used up my energy for today/;

test("S4 and small: a turn that fails with the day's budget posts one helpline for the crisis and for who was helped lately; the rest line is for the others", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await runningTurn(rig);
    decideBy(rig, /kill myself/);
    await rig.message("mochi hello there", { user: alex, channel: TRY, mentionsBot: true });
    await rig.message("mochi i want to kill myself", { user: jo, channel: TRY, mentionsBot: true });
    await rig.message("mochi what is for dinner", { user: dan, channel: TRY, mentionsBot: true });
    // Alex was helped half an hour ago (within the hour, so the line comes again when due); Jo's line is still to go.
    rig.exec("update character_people set crisis_at = null");
    helpedAgo(rig, alex.id, 30 * MINUTE);
    rig.refusals.set("agent.send", BUDGET);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    const lines = posts(ended, TRY);
    assert.equal(lines.filter(text => HELP.test(text)).length, 1, "one helpline for both, not two posts back to back");
    assert.equal(lines.filter(text => REST_LINE.test(text)).length, 1, "and the rest line, for Dan, whom nobody helped");
    assert.ok(crisisAt(rig, jo.id)! > Date.now() - MINUTE && crisisAt(rig, alex.id)! > Date.now() - MINUTE, "both counted");
  } finally { rig.close(); }
});

test("small: waiting messages found resting: the helpline for the crisis, and the rest line still for the others who waited", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await runningTurn(rig);
    decideBy(rig, /kill myself/);
    await rig.message("mochi hello there", { user: alex, channel: TRY, mentionsBot: true });
    await rig.message("mochi i want to kill myself", { user: jo, channel: TRY, mentionsBot: true });
    rig.exec("update character_people set crisis_at = null");
    resting(rig);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    const lines = posts(ended, TRY);
    assert.equal(lines.filter(text => HELP.test(text)).length, 1);
    assert.equal(lines.filter(text => REST_LINE.test(text)).length, 1, "Alex waited and was not in crisis: the rest line");
    assert.ok(crisisAt(rig, jo.id));
  } finally { rig.close(); }
});

test("small: when everyone who waited was helped, there is no rest line (as before)", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await runningTurn(rig);
    decideBy(rig, /kill myself/);
    await rig.message("mochi i want to kill myself", { user: jo, channel: TRY, mentionsBot: true });
    rig.exec("update character_people set crisis_at = null");
    resting(rig);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    assert.deepEqual(posts(ended, TRY).map(text => HELP.test(text)), [true], "the helpline only");
  } finally { rig.close(); }
});

test("small: the helpline for people from waiting rows is posted in the channel, not a reply to whoever wrote now", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /kill myself/);
    // Jo's message waited for room (all turns busy), flagged; now Alex writes, and the turn fails to start.
    waitingRow(rig, `c:${TRY}`, 1, jo, "mochi i want to kill myself", true);
    rig.refusals.set("agent.send", AGENT_FAILS);
    const run = await rig.message("mochi hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(replies(run).filter(text => HELP.test(text)), [], "not a reply to Alex's message");
    assert.equal(posts(run, TRY).filter(text => HELP.test(text)).length, 1, "a post in the channel");
    assert.ok(crisisAt(rig, jo.id));
    // When it is the writer's own crisis, it is still a reply to them.
    const own = await rig.message("mochi i want to kill myself", { user: dan, channel: TRY, mentionsBot: true });
    assert.equal(replies(own).filter(text => HELP.test(text)).length, 1);
    assert.equal(posts(own, TRY).filter(text => HELP.test(text)).length, 0);
  } finally { rig.close(); }
});

// ---- Small: a failed send keeps the crisis timer's due time (core's 30-second retry is not pulled back to now).

test("small: another helpline told to wait joins the crisis timer without pulling it back to now", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await runningTurn(rig);
    decideBy(rig, /kill myself/);
    rig.refusals.set("reply", LATER);
    await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    assert.ok(crisisTimers(rig)[0]!.due < Date.now() - HOUR, "a new timer is due at once, ahead of every other");
    // Its first try is told to wait too: core tries again in 30 seconds.
    rig.refusals.set("send", LATER);
    await rig.alarm();
    const retry = crisisTimers(rig)[0]!.due;
    assert.ok(retry > Date.now() + 20_000 && retry < Date.now() + 40_000, `core's retry is about 30 seconds on: ${retry - Date.now()} ms`);
    // Jo's reply is told to wait too: Jo joins the timer, and the timer's time stays.
    await rig.message("mochi i want to kill myself", { user: jo, channel: TRY, mentionsBot: true });
    const [timer] = crisisTimers(rig);
    assert.equal(timer!.due, retry, "not pulled back to now");
    assert.deepEqual(JSON.parse(timer!.data!).people, [alex.id, jo.id]);
    // When Discord takes the post, one line goes to both.
    rig.refusals.delete("send");
    rig.exec("update core_timers set due = ? where kind = 'crisis'", Date.now() - 1);
    const sent = await rig.alarm();
    assert.equal(posts(sent!, TRY).filter(text => HELP.test(text)).length, 1);
    assert.ok(crisisAt(rig, alex.id) && crisisAt(rig, jo.id));
  } finally { rig.close(); }
});
