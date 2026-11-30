// The character module, after its third review: what it tells about the server and people, the drain timer, the
// budget's words and the panel. Helpers are copied from tests/templates-character-round2.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { botAiUsed } from "../src/app/ai-back.ts";
import { HostError } from "../src/discord/manage.ts";
import type { BotEvent } from "../src/types.ts";
import { BOT, IDS, TemplateRig, lastMessage, textOf, type Run } from "./template-harness.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
test.after(() => pool.close());

// ---- Helpers copied from tests/templates-character-round2.test.ts.

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const DM = "500000000000000001";
const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** What camel says when the day's AI budget is used up (src/app/agents.ts, dailyLimit). */
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";

const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const posts = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel)).map(action => textOf((action as { message: unknown }).message));
const did = (run: Run) => ({ replies: replies(run), posts: posts(run), sends: run.agentSends.length });
const resting = (rig: TemplateRig, until = Date.now() + HOUR) =>
  rig.execIn(null, "insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(until));
const timers = (rig: TemplateRig) => rig.query<{ kind: string; key: string; data: string | null }>("select kind, key, data from core_timers where kind <> 'starter' order by kind, key");
const pendingRows = (rig: TemplateRig) => rig.query<{ key: string }>("select key from character_pending").length;
const setSettings = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
let nextId = 770000000000000000n;
const newId = () => String(++nextId);
const run = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
const dm = (rig: TemplateRig, content: string, user: { id: string; name: string } = alex) =>
  run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });

// ---- The AI service's own 429 (core's isBusy) is a reason to try again, not a failure.

test("the AI service's own 429 (core's isBusy): a channel's message waits and goes later, a DM is asked to send again, and none says 'I can't think straight'", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.refusals.set("agent.send", "The AI service is busy; try again in a moment");
    const waits = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(waits), { replies: [], posts: [], sends: 0 });
    assert.equal(pendingRows(rig), 1);
    assert.deepEqual(timers(rig).map(timer => timer.kind), ["drain"]);
    assert.deepEqual(replies(await dm(rig, "hello", sam)), ["I'm talking with a lot of people right now. Send that again in a minute?"]);
    rig.refusals.delete("agent.send");
    const later = await rig.alarm();
    assert.ok(later);
    assert.equal(later!.agentSends.length, 1);
    assert.match(later!.agentSends[0]!.text, /mochi, hi/);
  } finally { rig.close(); }
});

// ---- Should-fix 5: what it tells about the server and people is added while it fits, and only those lines count as told.

const convoRow = (rig: TemplateRig, key: string) => rig.query<{ told: string }>("select told from character_convos where key = ?", key)[0]!;

test("should-fix 5: twelve speakers with full notes and a big overflow: the server and the first people that fit are told, and the rest come in the next turn", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const people = Array.from({ length: 12 }, (_, n) => ({ id: `3100000000000000${String(n).padStart(2, "0")}`, name: `Person${n}` }));
    for (const [n, person] of people.entries()) {
      for (let note = 1; note <= 10; note++) rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, ?, ?, ?)", IDS.guildA, person.id, note, `${person.name} note ${note} ${"x".repeat(100)}`.slice(0, 120), n * 100 + note);
    }
    setSettings(rig, { chatChannels: [HANGOUT] });
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    // The server's notes changed since the first turn, so they are due again, and come first.
    setSettings(rig, { chatChannels: [HANGOUT], serverNotes: "The server is about ducks. ".repeat(40).slice(0, 1000) });
    for (let n = 0; n < 36; n++) await rig.message(`${people[n % 12]!.name} says ${"word ".repeat(450)}`.slice(0, 2000), { user: people[n % 12]!, channel: HANGOUT });
    const ended = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "ducks!" });
    const text = ended.agentSends[0]!.text;
    assert.ok(text.length < 16_000, String(text.length));
    assert.match(text, /⟦bot⟧ About this server\./, "the server's notes come first");
    const aboutLines = text.match(/⟦bot⟧ About Person\d+/g) ?? [];
    assert.ok(aboutLines.length >= 1 && aboutLines.length < 12, `${aboutLines.length} of 12 people's lines fit`);
    assert.equal(aboutLines[0], "⟦bot⟧ About Person0");
    // Told: the server and exactly the people whose line went (the first ones, in the order they spoke).
    const told = JSON.parse(convoRow(rig, `c:${HANGOUT}`).told) as Record<string, unknown>;
    assert.ok("place" in told);
    assert.deepEqual(Object.keys(told).filter(key => key !== "place" && key !== sam.id).sort(), people.slice(0, aboutLines.length).map(person => person.id));
    // The last person's line didn't fit, so it comes with their next message, and the others' don't come again.
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "ok" });
    const next = await rig.message("Person11 here again", { user: people[11]!, channel: HANGOUT });
    assert.match(next.agentSends[0]!.text, /⟦bot⟧ About Person11\. .*Person11 note 10/);
    assert.doesNotMatch(next.agentSends[0]!.text, /⟦bot⟧ About Person0\./, "what was told isn't told again");
    assert.doesNotMatch(next.agentSends[0]!.text, /⟦bot⟧ About this server/, "nor the server's notes");
  } finally { rig.close(); }
});

test("should-fix 5: a send that fails tells nothing, so the server's notes and a person's line come with the next one", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 1, 'plays the cello', 1)", IDS.guildA, alex.id);
    setSettings(rig, { serverNotes: "The server is about ducks." });
    rig.refusals.set("agent.send", "The AI service returned an error");
    const failed = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(failed.agentSends.length, 0);
    assert.equal(convoRow(rig, `c:${TRY}`).told, "{}");
    rig.refusals.delete("agent.send");
    const sent = await rig.message("mochi, hello?", { user: alex, channel: TRY, mentionsBot: true });
    assert.match(sent.agentSends[0]!.text, /⟦bot⟧ About this server\. The server is about ducks\./);
    assert.match(sent.agentSends[0]!.text, /⟦bot⟧ About Alex\. plays the cello\./);
  } finally { rig.close(); }
});

// ---- Should-fix 6: a message queued behind a running turn is not stranded when that turn's agent event is lost.

test("should-fix 6: a channel's message queued behind a running turn has a drain timer for when the turn counts as gone; a turn that ends in time leaves it nothing to do", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const first = await rig.message("mochi, hello", { user: jo, channel: TRY, mentionsBot: true });
    assert.equal(first.agentSends.length, 1);
    // The turn's end never comes (a lost or crashed agent event). Alex writes while it runs.
    const queued = await rig.message("mochi, are you there?", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(queued.agentSends.length, 0);
    assert.equal(pendingRows(rig), 1);
    const [timer] = rig.query<{ kind: string; key: string; due: number }>("select kind, key, due from core_timers");
    assert.deepEqual([timer?.kind, timer?.key], ["drain", `c:${TRY}`]);
    const wait = timer!.due - Date.now();
    assert.ok(wait > 3 * MINUTE && wait <= 3 * MINUTE + 15_000, `due in ${wait} ms: after the turn counts as gone (3 minutes) and a moment more`);
    // Soon after, the turn still counts as running: the timer finds it so and does nothing.
    const early = await rig.alarm();
    assert.ok(early);
    assert.deepEqual([early!.agentSends.length, pendingRows(rig)], [0, 1]);
    // Three minutes on, it counts as gone: a timer sends what waited.
    await rig.message("mochi, hello?", { user: alex, channel: TRY, mentionsBot: true });
    rig.exec("update character_convos set busy_at = busy_at - ?", 4 * MINUTE);
    const [again] = rig.query<{ due: number }>("select due from core_timers");
    assert.ok(again, "the second queued message has a timer too");
    const late = await rig.alarm();
    assert.ok(late);
    assert.equal(late!.agentSends.length, 1);
    assert.match(late!.agentSends[0]!.text, /Alex: mochi, are you there\?[^]*Alex: mochi, hello\?/);
    assert.equal(pendingRows(rig), 0);
  } finally { rig.close(); }
});

test("should-fix 6: a DM's message queued behind a running turn gets no timer (a timer can't post into a DM)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await dm(rig, "hello", jo);
    const second = await dm(rig, "are you there?", jo);
    assert.equal(second.agentSends.length, 0);
    assert.deepEqual(rig.queryIn(null, "select * from core_timers where kind = 'drain'"), []);
  } finally { rig.close(); }
});

// ---- Nice to have: a preview's budget wording, the panel's resting line, a Memory toggle, and a note saved twice.

test("a preview's 'camel-builder's own daily limit is used up' rests the character like a live bot's day budget; a turn's own limit still rests nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const PREVIEW = "camel-builder's own daily limit ($5, separate from your bots' AI budget), which pays for AI in previews, is used up. It resets in 3 hours.";
    rig.refusals.set("agent.send", PREVIEW);
    const first = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(replies(first), [PREVIEW], "not 'I can't think straight'");
    assert.equal(rig.queryIn(null, "select * from kv where key = 'character:rest'").length, 1);
    // A turn that ends with it also rests; one that reached its own limit doesn't.
    rig.execIn(null, "delete from kv where key = 'character:rest'");
    rig.refusals.delete("agent.send");
    await rig.message("mochi, hello", { user: alex, channel: HANGOUT, mentionsBot: true });
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, error: { code: "budget", message: "This turn used its own budget ($0.1) before answering" } });
    assert.equal(rig.queryIn(null, "select * from kv where key = 'character:rest'").length, 0);
    await rig.message("mochi, hello again", { user: alex, channel: HANGOUT, mentionsBot: true });
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, error: { code: "budget", message: PREVIEW } });
    assert.equal(rig.queryIn(null, "select * from kv where key = 'character:rest'").length, 1);
  } finally { rig.close(); }
});

test("the character relays a monthly refusal across chat and dashboard, and a turn limit never rests the bot", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const words = botAiUsed({ period: "month", at: Date.UTC(2026, 11, 1) });
    rig.refusals.set("agent.send", new HostError(words, "day"));
    const refused = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(replies(refused), [words]);
    const stored = rig.queryIn<{ value: string }>(null, "select value from kv where key = 'character:rest-said'")[0]!;
    assert.deepEqual(JSON.parse(stored.value), { said: words, back: null });
    const page = await rig.pageAs("owner", "data", "character_overview");
    assert.equal(page.outcome.ok, true, page.outcome.error);
    const overview = page.outcome.result as Record<string, unknown>;
    assert.equal(overview.state, "Out of AI");
    assert.equal(overview.state_line, `It isn't answering in any server. ${words} It tries again every hour.`);
    assert.ok(!("back_at" in overview));
    assert.equal(rig.queryIn(null, "select * from kv where key = 'character:rest'").length, 1);
    rig.execIn(null, "delete from kv where key = 'character:rest'");
    rig.refusals.delete("agent.send");

    await rig.message("mochi, hello", { user: alex, channel: HANGOUT, mentionsBot: true });
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, error: { code: "budget", limit: "turn", message: BUDGET } });
    assert.equal(rig.queryIn(null, "select * from kv where key = 'character:rest'").length, 0, "turn metadata overrides day-like words");
    await rig.message("mochi, hello again", { user: sam, channel: HANGOUT, mentionsBot: true });
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, error: { code: "budget", limit: "day", message: "credit unavailable" } });
    assert.equal(rig.queryIn(null, "select * from kv where key = 'character:rest'").length, 1, "day metadata does not require old words");
    assert.deepEqual(replies(await rig.message("mochi, hi again", { user: jo, channel: MEMES, mentionsBot: true })), ["credit unavailable"]);
  } finally { rig.close(); }
});

test("the panel says when it is resting", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const panel = await rig.command("settings", {}, { channel: TRY });
    const open = textOf(lastMessage(await rig.click("core:s:go", { messageId: rig.lastMessageId(panel), values: ["character"], channel: TRY })));
    assert.doesNotMatch(open, /resting/);
    resting(rig);
    const shown = textOf(lastMessage(await rig.click("core:s:go", { messageId: rig.lastMessageId(panel), values: ["character"], channel: TRY })));
    assert.match(shown, /It is resting\. This bot is out of AI for now\. It tries again every hour\./);
    assert.match(shown, /It has answered/);
  } finally { rig.close(); }
});

test("a server's Memory toggle tells again only the DM conversations of people who have notes in that server", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const day = new Date().toISOString().slice(0, 10);
    for (const user of [alex, jo]) rig.exec("insert into character_people (guild_id, user_id, first_at, last_at, last_day) values ('', ?, ?, ?, ?)", user.id, Date.now(), Date.now(), day);
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 1, 'plays the cello', 1)", IDS.guildA, alex.id);
    const panel = await rig.command("settings", {}, { channel: TRY });
    const panelId = rig.lastMessageId(panel);
    await rig.click("core:s:go", { messageId: panelId, values: ["character"], channel: TRY });
    const flipped = await rig.click("core:s:flip:character:memory", { messageId: panelId, channel: TRY });
    assert.equal(flipped.outcome.ok, true, flipped.outcome.error);
    const revs = Object.fromEntries(rig.query<{ user_id: string; notes_rev: number }>("select user_id, notes_rev from character_people where guild_id = ''").map(row => [row.user_id, row.notes_rev]));
    assert.deepEqual(revs, { [alex.id]: 1, [jo.id]: 0 });
  } finally { rig.close(); }
});

const toolCall = (rig: TemplateRig, name: string, args: Record<string, unknown>, at: { turn: string | null; guild?: string | null; user?: { id: string; name: string }; key?: string }) =>
  run(rig, { kind: "tool", name, args, guild: at.guild === undefined ? IDS.guildA : at.guild, channel: at.guild === null ? DM : TRY, user: at.user ?? alex, call: { id: newId(), agent: { name: "character", key: at.key ?? `c:${TRY}` }, turn: at.turn } });

test("a note saved twice with the same words in a language SQLite's lower() can't fold ('CAFÉ', 'café') is kept once, and the second changes nothing: nobody is told again", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    const sent = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const turn = sent.agentSends[0]!.turn;
    const save = (text: string) => toolCall(rig, "remember_note", { person: "Alex", note: text }, { turn });
    const rev = () => rig.query<{ notes_rev: number }>("select notes_rev from character_people where guild_id = ? and user_id = ?", IDS.guildA, alex.id)[0]!.notes_rev;
    const notes = () => rig.query<{ text: string }>("select text from character_notes where guild_id = ? and user_id = ? order by id", IDS.guildA, alex.id).map(row => row.text);
    assert.equal((await save("Loves CAFÉ au lait")).outcome.ok, true);
    assert.deepEqual(notes(), ["Loves CAFÉ au lait"]);
    const before = rev();
    await save("loves café au lait");
    await save("  LOVES  CAFÉ AU LAIT ");
    assert.deepEqual(notes(), ["Loves CAFÉ au lait"], "kept once");
    assert.equal(rev(), before, "nothing was saved, so nobody is told again");
    await save("Has a dog named Bean");
    assert.deepEqual(notes(), ["Loves CAFÉ au lait", "Has a dog named Bean"]);
    assert.equal(rev(), before + 1);
  } finally { rig.close(); }
});
