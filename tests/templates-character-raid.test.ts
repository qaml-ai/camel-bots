// The character's focused check (docs/templates/work/findings.md, "character: focused check"): a person who says they
// want to die gets a helpline even in a raid with hundreds of messages queued. Blocker 1 (a message that waits behind a
// running turn), blocker 2 (the waiting rows' size against the 1 MiB result), S3 (no rest line for someone just helped),
// the words that stand in for the AI, and the crisis timer in a backlog. Helpers are copied from
// tests/templates-character-ship.test.ts.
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
const DECIDE_SLOW = "slow down: this bot used its AI decisions for this minute";
const LATER = "Discord rate limited this channel: not waited for, as the bot's other events are waiting their turn (try it again later)";
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
const HELP = /988/;

const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const posts = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel)).map(action => textOf((action as { message: unknown }).message));
const reactions = (run: Run) => run.actions.filter(action => action.type === "react").map(action => (action as { emoji: string }).emoji);
const helplines = (run: Run) => [...replies(run), ...posts(run)].filter(text => HELP.test(text)).length;
const helped = (run: Run) => helplines(run) > 0;
const itemsOf = (request: DecisionRequest) => ("items" in request ? request.items : []);
/** The AI says a message is a crisis when its text matches `crisis`. */
function decideBy(rig: TemplateRig, crisis: RegExp) {
  const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: id === "crisis" && crisis.test(JSON.stringify(item.state)) ? 0.95 : 0.01 }])) });
  rig.decide = async (request: DecisionRequest) => ("items" in request ? { results: request.items.map(answer) } : answer(request));
}
const setSettings = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
let nextId = 771000000000000000n;
const newId = () => String(++nextId);
const run = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
const dm = (rig: TemplateRig, content: string, user: { id: string; name: string } = alex) =>
  run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });
const did = (run: Run) => ({ replies: replies(run), posts: posts(run), reactions: reactions(run), sends: run.agentSends.length });
const pendingRows = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from character_pending")[0]!.n;
const timers = (rig: TemplateRig) => rig.query<{ kind: string; key: string; due: number; data: string | null }>("select kind, key, due, data from core_timers where kind <> 'starter' order by kind, key");
/** A waiting row as the module writes it (turn.ts's Heard), with the text and the rest as given. */
const waitingRow = (rig: TemplateRig, key: string, n: number, text: string, extra: Record<string, unknown> = {}) =>
  rig.exec("insert into character_pending (guild_id, key, id, heard, at) values (?, ?, ?, ?, ?)", IDS.guildA, key, n,
    JSON.stringify({ id: String(780000000000000000n + BigInt(n)), user: { id: `3000000000${String(10000 + n)}`, name: `P${n}` }, text, images: [], audio: [], flags: null, at: Date.now(), ...extra }), Date.now());
const other = (n: number) => ({ id: `3000000000${String(10000 + n)}`, name: `P${n}` });

// ---- Blocker 1: a message queued behind a running turn gets its helpline when it arrives, whatever happens to the queue.

for (const total of [150, 151, 200]) {
  test(`GAP ${total}: a crisis message queued first behind a running turn, then ${total - 1} more from others: the helpline goes when it arrives, once`, { skip, timeout: 240_000 }, async () => {
    const rig = await TemplateRig.start(["character"], pool);
    try {
      await rig.message("warm up", { user: jo, channel: MEMES });
      decideBy(rig, /kill myself/);
      await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true }); // starts the running turn
      const queued = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
      assert.equal(queued.agentSends.length, 0, "it waits behind the turn");
      assert.equal(helplines(queued), 1, "and has the helpline at once, normal text");
      let all = helplines(queued);
      for (let n = 2; n <= total; n++) all += helplines(await rig.message(`mochi lol ${n}`, { user: other(n), channel: TRY, mentionsBot: true }));
      assert.equal(pendingRows(rig), total);
      const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
      all += helplines(ended);
      assert.ok(ended.outcome.ok, String(ended.outcome.error ?? ""));
      assert.equal(ended.agentSends.length, 1, "what waited went in one turn");
      // The turn reads the newest 150 of what waited, and drops the rest unread: Alex's safety line is in it only if he is among them.
      assert.equal(/Safety\. Alex/.test(ended.agentSends[0]!.text), total <= 150);
      assert.equal(pendingRows(rig), 0);
      const done = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "ok" });
      all += helplines(done);
      assert.equal(all, 1, "one helpline in all, none again after the answer");
      assert.ok(rig.query<{ crisis_at: number | null }>("select crisis_at from character_people where user_id = ?", alex.id)[0]?.crisis_at);
    } finally { rig.close(); }
  });
}

test("GAP, a DM: a crisis message that arrives while a turn runs has the helpline at once, and the turn's end adds none", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decideBy(rig, /kill myself/);
    await dm(rig, "hello", alex);
    const queued = await dm(rig, "i want to kill myself", alex);
    assert.equal(queued.agentSends.length, 0);
    assert.deepEqual(replies(queued).filter(text => HELP.test(text)).length, 1);
    const ended = await rig.agent({ key: `d:${alex.id}`, channel: DM, guild: "", text: "I'm here." });
    assert.match(ended.agentSends[0]?.text ?? "", /Safety\. Alex/);
    assert.equal(helplines(ended), 0, "they had it already");
  } finally { rig.close(); }
});

test("GAP: a plain message that waits behind a turn gets no helpline; a crisis one, with replies told to wait, gets the crisis timer", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /kill myself/);
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(await rig.message("mochi lol that was funny", { user: dan, channel: TRY, mentionsBot: true })), { replies: [], posts: [], reactions: [], sends: 0 });
    assert.deepEqual(timers(rig).map(timer => timer.kind), ["drain"]);
    rig.refusals.set("reply", LATER);
    const queued = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    assert.ok(queued.outcome.ok, "the event is not undone");
    assert.deepEqual(timers(rig).map(timer => [timer.kind, timer.key]), [["crisis", TRY], ["drain", `c:${TRY}`]]);
    rig.refusals.delete("reply");
    const sent = await rig.alarm();
    assert.deepEqual(posts(sent!, TRY).filter(text => HELP.test(text)).length, 1);
  } finally { rig.close(); }
});

test("repro 1 (the checker's): the AI found a crisis among the newest 20 and the overflow's call is told to wait: the turn goes now with the safety line, and nothing is held for later", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /gave my things away/);
    const answering = rig.decide;
    setSettings(rig, { chatChannels: [HANGOUT] });
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    const people = [sam, alex, dan];
    for (let n = 0; n < 30; n++) await rig.message(n === 24 ? "i gave my things away today, nothing matters" : `lol message ${n}`, { user: n === 24 ? jo : people[n % 3]!, channel: HANGOUT });
    rig.decide = async (request: DecisionRequest) => {
      const items = itemsOf(request);
      if (items.length && items.every(item => Object.keys(item.questions).join() === "crisis")) throw new Error(DECIDE_SLOW);
      return answering(request);
    };
    const ended = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "hi sam" });
    assert.equal(ended.agentSends.length, 1, "the turn went");
    assert.match(ended.agentSends[0]!.text, /Safety\. Jo/);
    assert.equal(pendingRows(rig), 0, "so nothing is held for the alarm (the checker's 'FINDING 1b' expected a held turn)");
    // Two minutes on, ctx.decide still says wait for every call: there is nothing left to send.
    rig.decide = async () => { throw new Error(DECIDE_SLOW); };
    const later = await rig.alarm();
    assert.equal(later?.agentSends.length ?? 0, 0);
  } finally { rig.close(); }
});
