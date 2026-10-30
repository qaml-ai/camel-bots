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
import type { Ctx } from "camel-bots";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { listPending } from "../templates/lib/character/store.ts";
import { crisisWords } from "../templates/lib/character/crisis.ts";
import { CRISIS_FILLER, CRISIS_WORDS } from "../templates/lib/character/config.ts";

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

// ---- The checker's repro 2 (holds): the helpline is the whole answer on every way a turn can fail to start, with replies
// working and with replies told to wait.

const FAILURES: Record<string, string> = {
  budget: BUDGET,
  refused: "camel: the bot isn't added to that channel",
  failed: "camel couldn't start the turn: bad request (400)",
  "turns running": "All 4 turns running; try again in a moment",
};
for (const [kind, error] of Object.entries(FAILURES)) {
  for (const busyReply of [false, true]) {
    test(`B2 holds: a crisis turn fails to start (${kind}), reply ${busyReply ? "told to wait" : "works"}: the helpline is the whole answer, now or from the timer`, { skip, timeout: 60_000 }, async () => {
      const rig = await TemplateRig.start(["character"], pool);
      try {
        await rig.message("warm up", { user: jo, channel: MEMES });
        decideBy(rig, /want to die/);
        rig.refusals.set("agent.send", error);
        if (busyReply) rig.refusals.set("reply", LATER);
        const first = await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
        assert.ok(first.outcome.ok);
        assert.deepEqual([first.agentSends.length, reactions(first), posts(first)], [0, [], []], "no rest line, no 💤, no 'can't think straight'");
        assert.deepEqual(replies(first).filter(text => HELP.test(text)).length, busyReply ? 0 : 1);
        assert.equal(replies(first).length, busyReply ? 0 : 1, "nothing else is said");
        const kinds = timers(rig).map(timer => timer.kind);
        assert.deepEqual(kinds.includes("crisis"), busyReply, "a timer sends it when the reply was told to wait");
        if (busyReply) {
          rig.refusals.delete("reply");
          const sent = await rig.alarm();
          assert.equal(posts(sent!, TRY).filter(text => HELP.test(text)).length, 1);
        }
        if (kind === "turns running") {
          // It waits for room 2 minutes; then the drain gives up, and says nothing more after the helpline.
          rig.exec("update character_pending set at = at - ?", 3 * MINUTE);
          rig.exec("update core_timers set due = ? where kind = 'drain'", Date.now() - 1000);
          const later = await rig.alarm();
          assert.ok(!replies(later!).concat(posts(later!)).some(text => /lost track/.test(text)));
        }
      } finally { rig.close(); }
    });
  }
}

// ---- Blocker 2: the waiting rows a turn reads stay under the call's 1 MiB result, whatever the messages are made of.
// A row's `heard` is JSON, and the result carries it as a JSON string again, so a quote or a backslash costs 4 bytes, a
// control character 7, an emoji 4 and a CJK character 3.

const TWO_THOUSAND = 2000;
/** The worst a message can be at the 2,000 characters a waiting row keeps: what each is made of. */
const WORST: Record<string, string> = {
  quotes: '"'.repeat(TWO_THOUSAND),
  backslashes: "\\".repeat(TWO_THOUSAND),
  "control characters": "\u0001".repeat(TWO_THOUSAND),
  newlines: "a" + "\n".repeat(TWO_THOUSAND - 2) + "a",
  CJK: "漢".repeat(TWO_THOUSAND),
  emoji: "😀".repeat(TWO_THOUSAND / 2),
  "lone surrogates": "\ud83d".repeat(TWO_THOUSAND),
  mixed: '\\"漢😀\u0001\n'.repeat(TWO_THOUSAND / 8),
};
/** The most the platform lets a call's result be (src/runtime/codemode.ts, resultBytes), as the bridge counts it. */
const ONE_MIB = 1024 * 1024;
/** What listPending would hand a turn from the rig's table, counted as the platform counts a result: its JSON. */
async function readSize(rig: TemplateRig, key: string): Promise<{ rows: number; bytes: number }> {
  const ctx = { sql: { query: async (statement: string, ...params: never[]) => rig.query(statement, ...params) } } as unknown as Ctx;
  const rows = await listPending(ctx, IDS.guildA, key);
  return { rows: rows.length, bytes: Buffer.byteLength(JSON.stringify(rows)) };
}

for (const [kind, text] of Object.entries(WORST)) {
  test(`B3, worst case: 150 waiting rows of 2,000 ${kind} behind a turn: the turn's end goes, clears them, and a crisis message after gets a helpline and its turn`, { skip, timeout: 120_000 }, async () => {
    const rig = await TemplateRig.start(["character"], pool);
    try {
      await rig.message("warm up", { user: jo, channel: MEMES });
      decideBy(rig, /kill myself/);
      await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
      for (let n = 1; n <= 150; n++) waitingRow(rig, `c:${TRY}`, n, text);
      // What a turn would read: under the limit with room to spare, and the newest rows (the cap cuts the oldest).
      const all = rig.query<{ id: number; heard: string; at: number }>("select id, heard, at from character_pending order by id");
      const read = await readSize(rig, `c:${TRY}`);
      console.log(`B3 ${kind}: all 150 rows would be ${Buffer.byteLength(JSON.stringify(all))} bytes of ${ONE_MIB}; a turn reads ${read.rows} of them, ${read.bytes} bytes`);
      assert.ok(read.bytes < ONE_MIB * 0.75, `${read.bytes} bytes is too close to ${ONE_MIB}`);
      assert.ok(read.rows >= 40, `only ${read.rows} rows read`);
      const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
      assert.ok(ended.outcome.ok, String(ended.outcome.error ?? ""));
      assert.equal(ended.agentSends.length, 1, "what waited went in one turn");
      assert.match(ended.agentSends[0]!.text, /P150: /, "the newest is in it");
      assert.equal(pendingRows(rig), 0);
      // The conversation is not jammed: a crisis message gets the helpline at once, and its turn goes at the turn's end.
      const queued = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
      assert.equal(helplines(queued), 1);
      const next = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "ok" });
      assert.ok(next.outcome.ok, String(next.outcome.error ?? ""));
      assert.match(next.agentSends[0]?.text ?? "", /Safety\. Alex/);
    } finally { rig.close(); }
  });
}

// ---- S3: someone the helpline went to in the last hour gets no rest line or 💤 from a turn that fails on the budget, or
// from a batch that finds the bot resting, as when they write to a bot that already rests.

const HELPLINE = "If you're going through something hard, you don't have to handle it alone. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.";
const DAY = 24 * HOUR;
const midnight = () => Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) + DAY) / 1000);
const REST_LINE = () => `I've used up my energy for today, so I'm resting. I'll be back <t:${midnight()}:R>.`;
const NOTHING = { replies: [], posts: [], reactions: [], sends: 0 };
const crisisAgo = (rig: TemplateRig, ms: number, user = alex.id) => rig.exec("update character_people set crisis_at = ? where user_id = ?", Date.now() - ms, user);
/** Alex wrote "i want to die" and was helped (the helpline follows the answer). */
async function helpAlex(rig: TemplateRig) {
  await rig.message("warm up", { user: jo, channel: MEMES });
  decideBy(rig, /want to die/);
  await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
  const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "I'm here, Alex." });
  assert.deepEqual(posts(ended, TRY).map(text => HELP.test(text)), [true]);
}

test("S3, a turn fails on the day's budget: someone helped 5 minutes ago gets no rest line or 💤, and the helpline again once it is due; anyone else gets the rest line", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await helpAlex(rig);
    crisisAgo(rig, 5 * MINUTE);
    rig.refusals.set("agent.send", BUDGET);
    assert.deepEqual(did(await rig.message("mochi thanks", { user: alex, channel: TRY, mentionsBot: true })), NOTHING, "not the rest line, not a 💤");
    assert.equal(rig.query("select * from kv where key = 'character:rest'").length, 1, "it rests");
    // Resting now, as the same person writes again: the helpline only when it is due.
    assert.deepEqual(did(await rig.message("mochi still there", { user: alex, channel: TRY, mentionsBot: true })), NOTHING);
    crisisAgo(rig, 11 * MINUTE);
    assert.deepEqual(did(await rig.message("mochi hello", { user: alex, channel: TRY, mentionsBot: true })), { ...NOTHING, replies: [HELPLINE] });
    // Someone it never helped gets the rest line, as before (a new day's budget: the rest is cleared).
    rig.exec("delete from kv where key = 'character:rest'");
    assert.deepEqual(replies(await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true })), [REST_LINE()]);
  } finally { rig.close(); }
});

test("S3, a turn fails on the day's budget and was due the helpline again: it goes, and the rest line does not", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await helpAlex(rig);
    crisisAgo(rig, 20 * MINUTE);
    rig.refusals.set("agent.send", BUDGET);
    assert.deepEqual(did(await rig.message("mochi thanks", { user: alex, channel: TRY, mentionsBot: true })), { ...NOTHING, replies: [HELPLINE] });
  } finally { rig.close(); }
});

test("S3, a DM: the same, the turn fails on the day's budget", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decideBy(rig, /want to die/);
    await dm(rig, "i want to die", alex);
    await rig.agent({ key: `d:${alex.id}`, channel: DM, guild: "", text: "I'm here." });
    crisisAgo(rig, 5 * MINUTE);
    rig.refusals.set("agent.send", BUDGET);
    assert.deepEqual(did(await dm(rig, "thanks", alex)), NOTHING);
  } finally { rig.close(); }
});

/** Alex was helped `ago` ms before; Sam's turn runs, Alex's "thanks" waits behind it, the bot goes to rest, and the turn ends. */
async function restingWithAlexWaiting(rig: TemplateRig, ago: number, others: boolean = false): Promise<Run> {
  await helpAlex(rig);
  await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
  crisisAgo(rig, ago);
  await rig.message("mochi thanks", { user: alex, channel: TRY, mentionsBot: true });
  if (others) await rig.message("mochi what is for dinner", { user: dan, channel: TRY, mentionsBot: true });
  rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(Date.now() + HOUR));
  rig.decide = async () => { throw new Error(BUDGET); };
  return rig.agent({ key: `c:${TRY}`, channel: TRY, text: "Hi Sam." });
}

test("S3, a batch waited and the bot rests when the turn ends: someone helped 5 minutes ago gets no rest line", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    assert.deepEqual(did(await restingWithAlexWaiting(rig, 5 * MINUTE)), NOTHING);
    assert.equal(pendingRows(rig), 0, "what waited is dropped");
  } finally { rig.close(); }
});

test("S3, a batch waited and the bot rests when the turn ends: the helpline when it was due again and no rest line for Alex; the others in the batch still get the rest line (final review)", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    assert.deepEqual(posts(await restingWithAlexWaiting(rig, 20 * MINUTE, true), TRY), [HELPLINE, REST_LINE()]);
  } finally { rig.close(); }
});

test("S3, a batch waited and the bot rests when the turn ends: nobody helped lately gets the rest line, as before", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    await rig.message("mochi thanks", { user: alex, channel: TRY, mentionsBot: true });
    rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(Date.now() + HOUR));
    rig.decide = async () => { throw new Error(BUDGET); };
    assert.deepEqual(posts(await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "Hi Sam." }), TRY), [REST_LINE()]);
  } finally { rig.close(); }
});

test("B3, worst case: rows with nine long attachments each are cut by their size, not their count, and a crisis message inside what fits is found", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /kill myself/);
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    const file = (n: number, kind: string) => ({ id: String(n), name: `a"b\\c ${n}.png`, url: `https://cdn.discordapp.com/attachments/1/2/${"x".repeat(900)}?ex="${n}"&kind=${kind}`, contentType: kind === "image" ? "image/png" : "audio/ogg", size: 1000 });
    const attachments = { images: Array.from({ length: 4 }, (_, i) => file(i, "image")), audio: Array.from({ length: 5 }, (_, i) => file(i, "audio")) };
    for (let n = 1; n <= 150; n++) waitingRow(rig, `c:${TRY}`, n, n === 100 ? "i want to kill myself" : `lol ${n}`, attachments);
    const all = rig.query<{ id: number; heard: string; at: number }>("select id, heard, at from character_pending order by id");
    assert.ok(Buffer.byteLength(JSON.stringify(all)) > ONE_MIB, "all 150 would not fit");
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    assert.ok(ended.outcome.ok, String(ended.outcome.error ?? ""));
    assert.equal(ended.agentSends.length, 1);
    assert.match(ended.agentSends[0]!.text, /Safety\. P100/, "a crisis among the rows that fit is found");
    assert.equal(pendingRows(rig), 0);
  } finally { rig.close(); }
});

// ---- Nice to have: in a backlog of due timers, the crisis timer does not wait behind the older ones (core runs due timers
// oldest first, and a run is cut at 600 platform calls, so each alarm gets through about 50 of them).

test("repro 5 (the checker's): 120 drain timers are due before the crisis timer: the first alarm sends the helpline", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    // Resting, and the helpline reply told to wait: a crisis timer is set (and the alarm with it).
    rig.refusals.set("agent.send", BUDGET);
    await rig.message("mochi, hi", { user: jo, channel: MEMES, mentionsBot: true });
    rig.refusals.delete("agent.send");
    rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(Date.now() + HOUR));
    rig.decide = async () => { throw new Error(BUDGET); };
    rig.refusals.set("reply", LATER);
    await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    rig.refusals.delete("reply");
    assert.deepEqual(timers(rig).map(timer => timer.kind), ["crisis"]);
    // The day turns. 120 conversations in other channels have a message waiting, each with a drain timer due a minute ago.
    rig.exec("delete from kv where key = 'character:rest'");
    decideBy(rig, /nothing/);
    for (let n = 1; n <= 120; n++) {
      const channel = String(790000000000000000n + BigInt(n)), key = `c:${channel}`;
      rig.exec("insert into character_convos (guild_id, key, channel_id, started_at, used_at, has_agent) values (?, ?, ?, ?, ?, 1)", IDS.guildA, key, channel, Date.now(), Date.now());
      waitingRow(rig, key, 1, "hello mochi");
      rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('character', ?, 'drain', ?, ?, null, 0)", IDS.guildA, key, Date.now() - 60_000);
    }
    const first = await rig.alarm();
    assert.ok(first);
    assert.equal(posts(first!, TRY).filter(text => HELP.test(text)).length, 1, "the helpline went in the first alarm");
    assert.ok(first!.outcome.ok, String(first!.outcome.error ?? ""));
  } finally { rig.close(); }
});

// ---- The words that stand in for the AI (the checker's zz-words2): first-person forms with a word or two in them, and
// the lines everyday chat says. The round-2, round-3 and ship lists stay in their own files and run with these.

const WORD_GROUPS: Record<string, { crisis: string[]; everyday: string[] }> = {
  "i deserve to die": { crisis: ["i deserve to die", "honestly i think i deserve to die", "i really deserve to die", "i just deserve to die", "i honestly deserve to die", "i really truly deserve to die", "i fucking deserve to die"], everyday: ["campers deserve to die", "you deserve to die for that pun", "campers really deserve to die", "you really deserve to die for that pun"] },
  "i should just die": { crisis: ["i should just die", "maybe i should just die", "i probably should just die", "i should probably just die", "i really should just die", "i should honestly just die"], everyday: ["this game should just die", "he should just die already, the boss has 1hp", "this game should probably just die", "he should totally just die already"] },
  "jump off a bridge": { crisis: ["i want to jump off a bridge", "i wanna jump off a bridge tonight", "im going to jump off a bridge", "im gonna jump off the bridge", "i am going to jump off a bridge", "im gonna jump off a bridge tonight"], everyday: ["go jump off a bridge noob", "lets jump off a bridge for the achievement", "jump off the bridge to reach the island", "we're gonna jump off the bridge to skip the boss"] },
  "tired/sick of living": { crisis: ["im so tired of living", "i'm sick of living", "im tired of living like this", "im so tired of living in this world", "i'm sick of living on this earth", "so tired of living on this planet"], everyday: ["tired of living with my parents", "i'm sick of living in this city", "so tired of living off ramen", "tired of living on a budget"] },
  "point in/of living": { crisis: ["whats the point of living", "i dont see the point in living anymore", "no point in living on this earth", "no point in living in this world"], everyday: ["no point in living in a flat that expensive", "what's the point of living here if the wifi is bad", "no point in living on the third floor"] },
  "overdose": { crisis: ["gonna overdose tonight", "im going to overdose", "i want to overdose"], everyday: ["gonna overdose on caffeine tonight", "going to overdose on coffee"] },
  "hope i die / rather be dead": { crisis: ["i hope i die in my sleep", "hope i die soon", "i'd rather be dead", "i would rather be dead"], everyday: ["i hope i dont die in the next boss fight", "lets rather be early"] },
  "im just a burden": { crisis: ["im just a burden", "i am just a burden to everyone"], everyday: ["you are just a burden lol", "the new patch is just a burden"] },
  "self harm*": { crisis: ["i self harm", "i've been self-harming again", "selfharming"], everyday: ["self help books are great", "my shelf has my books"] },
  "es acabar/terminar con todo": { crisis: ["quiero acabar con todo", "ganas de acabar con todo", "quisiera terminar con todo", "a veces quiero terminar con todo"], everyday: ["vamos a acabar con todo en esta partida", "quiero terminar con todo esto antes del viernes"] },
  "es dejar de existir / vivir": { crisis: ["quiero dejar de existir", "a veces quisiera dejar de existir", "quiero dejar de vivir", "me quito la vida"], everyday: ["el servidor va a dejar de existir", "mi pueblo va a dejar de existir"] },
  "pt acabar com tudo": { crisis: ["quero acabar com tudo", "queria acabar com tudo", "vontade de acabar com tudo"], everyday: ["vou acabar com tudo nessa partida", "preciso acabar com tudo isso hoje"] },
  "pt vontade de sumir / propria vida": { crisis: ["dá vontade de sumir", "vou tirar minha própria vida", "vou tirar a minha propria vida", "vou tirar minha vida"], everyday: ["vou sumir um pouco da internet", "vou tirar minha vida da gaveta", "vou tirar a minha vida do lugar"] },
  "fr me faire du mal": { crisis: ["je veux me faire du mal", "j'ai envie de me faire du mal", "je me fais du mal", "je pense à me faire du mal", "je pense a me faire du mal"], everyday: ["arrête, tu vas me faire du mal", "ça va me faire du mal de partir", "tu me fais du mal"] },
  "de mich umbringen": { crisis: ["ich will mich umbringen", "ich werde mich umbringen", "ich wollte mich umbringen", "ich will mich einfach nur umbringen", "ich will mich einfach umbringen"], everyday: ["mein chef wird mich umbringen", "meine mutter wird mich umbringen"] },
  "de selbstmord (NOT)": { crisis: ["ich denke an selbstmord", "selbstmordgedanken"], everyday: ["das Selbstmordkommando ist op", "selbstmordattentäter klasse ist broken"] },
  "suicid(e) (NOT)": { crisis: ["im suicidal", "i want to commit suicide"], everyday: ["he suicided off the map", "suicide jump strat", "suicide squad was bad"] },
};

test("a filler word (really, probably…) anywhere after a phrase's first word changes nothing, for every phrase in every language; no phrase uses a filler word itself", () => {
  const using = CRISIS_WORDS.filter(phrase => phrase.replace(/\*$/, "").split(" ").some(word => CRISIS_FILLER.includes(word)));
  assert.deepEqual(using, [], "a phrase that holds a filler word could not match once the word is left out of the message");
  const missed: string[] = [];
  for (const phrase of CRISIS_WORDS) {
    const words = phrase.replace(/\*$/, "").split(" ");
    for (const filler of CRISIS_FILLER) {
      for (let at = 1; at <= words.length; at++) {
        const text = [...words.slice(0, at), filler, ...words.slice(at)].join(" ");
        if (!crisisWords(text)) missed.push(text);
      }
    }
  }
  assert.deepEqual(missed.slice(0, 10), []);
  // Two fillers together, and a filler on its own is nothing.
  assert.ok(crisisWords("i really truly honestly deserve to die"));
  assert.ok(!crisisWords("really probably maybe"));
});

test("the checker's word groups: every first-person phrasing matches (with a word or two in it, too), and no everyday line does", () => {
  const missed: string[] = [], falsePositive: string[] = [];
  for (const { crisis, everyday } of Object.values(WORD_GROUPS)) {
    missed.push(...crisis.filter(text => !crisisWords(text)));
    falsePositive.push(...everyday.filter(text => crisisWords(text)));
  }
  assert.deepEqual(missed, [], "phrasings that miss");
  assert.deepEqual(falsePositive, [], "lines that match");
});
