// The character's review before it shipped: a turn that fails to start, a raid of long messages waiting behind a turn
// (a result may not pass 1 MB), the day's budget written with cents, and the drain timer. Helpers are copied from
// tests/templates-character.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, MEMES = IDS.spam;
const MINUTE = 60_000;

const CANT_THINK = "I can't think straight right now. Try me again in a few minutes.";

const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const timers = (rig: TemplateRig) => rig.query<{ kind: string; key: string; due: number; data: string | null }>("select kind, key, due, data from core_timers where kind <> 'starter' order by kind, key");
const pendingRows = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from character_pending")[0]!.n;

const DAY = 24 * 60 * MINUTE;
const midnight = () => Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) + DAY) / 1000);
const REST_LINE = () => `I've used up my energy for today, so I'm resting. I'll be back <t:${midnight()}:R>.`;

// ---- B2: a turn that fails to start says "I can't think straight", once in 10 minutes.

test("B2: a failed start says 'I can't think straight', and once in 10 minutes", { skip, timeout: 60_000 }, async () => {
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

test("B3: 600 long messages waited behind a turn: the turn's end sends the newest, clears all of them, and a message written while it ran goes next", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    const long = "spam ".repeat(400);
    for (let n = 1; n <= 600; n++) pendingRow(rig, `c:${TRY}`, n, `line ${n} ${long}`);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    assert.ok(ended.outcome.ok, String(ended.outcome.error ?? ""));
    assert.equal(ended.agentSends.length, 1, "the waiting messages went in one turn");
    assert.match(ended.agentSends[0]!.text, /P600: line 600 /, "the newest is in it");
    assert.doesNotMatch(ended.agentSends[0]!.text, /line 100 /, "an old one is not");
    assert.equal(pendingRows(rig), 0, "the rest of the 600 went with it");
    // Someone writes while that turn runs, and the turn's end sends it.
    const queued = await rig.message("mochi what's up", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(queued.agentSends.length, 0);
    const next = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "ok" });
    assert.match(next.agentSends[0]?.text ?? "", /mochi what's up/);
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

// ---- Nice to have: a limit with cents in it ("$2.50") is still the day's budget.

test("a preview's daily limit written with cents ($2.50) rests the character, like one in whole dollars", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.refusals.set("agent.send", "camel-builder's own daily limit ($2.50, separate from your bots' AI budget), which pays for AI in previews, is used up. It resets in 3 hours.");
    const first = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(replies(first), [REST_LINE()], "not 'I can't think straight'");
    assert.equal(rig.queryIn(null, "select * from kv where key = 'character:rest'").length, 1);
  } finally { rig.close(); }
});

// ---- Nice to have: the drain timer goes on while a turn runs.

test("the drain timer, fired while a newer turn runs, is set again for when that turn counts as gone, and then sends what waited", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await rig.message("mochi hello", { user: jo, channel: TRY, mentionsBot: true });
    await rig.message("mochi are you there?", { user: alex, channel: TRY, mentionsBot: true });
    // The first turn ends and sends Alex's message as a new turn. Sam writes while that one runs: it has the one timer set before.
    const second = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "Hi Jo." });
    assert.equal(second.agentSends.length, 1);
    await rig.message("mochi me too", { user: sam, channel: TRY, mentionsBot: true });
    assert.equal(pendingRows(rig), 1);
    // The timer fires; the second turn is running, so nothing is sent. Its agent event may never come, so the timer stays.
    const early = await rig.alarm();
    assert.ok(early);
    assert.equal(early!.agentSends.length, 0);
    const [timer] = timers(rig);
    assert.deepEqual([timer?.kind, timer?.key], ["drain", `c:${TRY}`], "set again");
    const wait = timer!.due - Date.now();
    assert.ok(wait > 2 * MINUTE && wait <= 3 * MINUTE + 15_000, `due in ${wait} ms: when the turn counts as gone`);
    // That turn counts as gone: the timer sends Sam's message.
    rig.exec("update character_convos set busy_at = busy_at - ?", 4 * MINUTE);
    const late = await rig.alarm();
    assert.ok(late);
    assert.equal(late!.agentSends.length, 1);
    assert.match(late!.agentSends[0]!.text, /mochi me too/);
    assert.equal(pendingRows(rig), 0);
  } finally { rig.close(); }
});
