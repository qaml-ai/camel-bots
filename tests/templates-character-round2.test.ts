// The character module, after its second review: the rest only for the day's budget, what a busy ctx.decide does, the
// smaller fixes and the memories. Helpers are copied from tests/templates-character.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { BotEvent, DecisionItem, DecisionRequest } from "../src/types.ts";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

// Existing cross-server conversation contracts remain supported for published legacy bots.
const startLegacy = async () => TemplateRig.start({ ...(await assembleTemplate(["character"])).files, "bot.ts": botTs(["character"], false, "bot") }, pool);

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const DM = "500000000000000001";
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** What camel says when the day's AI budget is used up (src/app/agents.ts, dailyLimit); ctx.decide throws it too. */
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
/** What a turn that reached its own 10-cent limit says: the same error code, `budget`, as the day's budget has. */
const OWN_LIMIT = "This turn used its own budget ($0.1) before answering";
const TURNS = "This bot has 4 agent turns running; try again when one ends";
const midnight = () => Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) + DAY) / 1000);
const REST_LINE = () => `I've used up my energy for today, so I'm resting. I'll be back <t:${midnight()}:R>.`;

const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const posts = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel)).map(action => textOf((action as { message: unknown }).message));
const reactions = (run: Run) => run.actions.filter(action => action.type === "react").map(action => (action as { emoji: string }).emoji);
const did = (run: Run) => ({ replies: replies(run), posts: posts(run), reactions: reactions(run), sends: run.agentSends.length });
const resting = (rig: TemplateRig, until = Date.now() + HOUR) =>
  rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(until));
const setSettings = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
/** Decisions asked, and the answers given: each question's probability from `answers` (else 0.01). */
function decisions(rig: TemplateRig, answers: Record<string, number> = {}) {
  const asked: DecisionRequest[] = [];
  const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: answers[id] ?? 0.01 }])) });
  rig.decide = async request => {
    asked.push(request);
    return "items" in request ? { results: request.items.map(answer) } : answer(request);
  };
  return asked;
}
let nextId = 760000000000000000n;
const newId = () => String(++nextId);
const run = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
const dm = (rig: TemplateRig, content: string, user: { id: string; name: string } = alex) =>
  run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });

// ---- Resting drops what waited, and a person who waited gets the rest line.

test("sendWaiting's drop: what waited while the bot went to rest is dropped, and a person who waited gets the rest line", { skip, timeout: 90_000 }, async () => {
  const rig = await startLegacy();
  try {
    await rig.message("mochi, hello", { user: alex, channel: TRY, mentionsBot: true });
    await rig.message("mochi, what's for dinner", { user: sam, channel: TRY, mentionsBot: true });
    await rig.message("mochi, are you there?", { user: jo, channel: TRY, mentionsBot: true });
    assert.equal(rig.query("select * from character_pending").length, 2);
    // The first turn ends with the day's budget used up: the rest starts, and the two that waited are not sent.
    const ended = await rig.agent({ phase: "error", error: { code: "budget", message: BUDGET } });
    assert.equal(ended.agentSends.length, 0);
    assert.deepEqual(posts(ended, TRY), [REST_LINE()]);
    assert.deepEqual(rig.query("select * from character_pending"), []);

    // A rest already marked when a turn ends well: the same.
    rig.exec("delete from kv where key = 'character:rest'");
    rig.exec("update character_convos set limits_told = '{}'");
    await rig.message("mochi, hello again", { user: alex, channel: TRY, mentionsBot: true });
    await rig.message("mochi, and dinner?", { user: sam, channel: TRY, mentionsBot: true });
    resting(rig);
    const done = await rig.agent({ text: "hi" });
    assert.deepEqual(posts(done, TRY), [REST_LINE()]);
  } finally { rig.close(); }
});

// ---- Blocker 3: it rests only for the day's AI budget. A turn's own 10-cent limit is the same error code, `budget`.

const restRow = (rig: TemplateRig) => rig.query<{ value: string }>("select value from kv where key = 'character:rest'")[0];

test("blocker 3: a turn that reached its own limit rests nothing (in any server), and the day's budget rests the bot until the next midnight UTC", { skip, timeout: 90_000 }, async () => {
  const rig = await startLegacy();
  try {
    await rig.message("mochi, search everything about black holes and draw one", { user: alex, channel: TRY, mentionsBot: true });
    // The agent event of a turn stopped by its own limit: code "budget", camel's own-limit words.
    const stopped = await rig.agent({ key: `c:${TRY}`, error: { code: "budget", message: OWN_LIMIT } });
    assert.equal(restRow(rig), undefined);
    assert.deepEqual(did(stopped), { replies: [], posts: [], reactions: [], sends: 0 });
    // Another server's next message is answered; so is the same channel's.
    const other = await rig.message("mochi, hi", { user: sam, channel: IDS.general, guild: IDS.guildB, mentionsBot: true });
    assert.equal(other.agentSends.length, 1);
    await rig.agent({ key: `c:${IDS.general}`, text: "hi" });
    assert.equal((await rig.message("mochi, hi again", { user: alex, channel: TRY, mentionsBot: true })).agentSends.length, 1);
    await rig.agent({ key: `c:${TRY}`, error: { code: "budget", message: OWN_LIMIT } });

    // A send that is refused with the own-limit words (as a failed start) isn't a rest either: the "can't think" line.
    rig.refusals.set("agent.send", OWN_LIMIT);
    const refused = await rig.message("mochi, are you there", { user: jo, channel: MEMES, mentionsBot: true });
    assert.deepEqual(replies(refused), ["I can't think straight right now. Try me again in a few minutes."]);
    assert.equal(restRow(rig), undefined);
    rig.refusals.delete("agent.send");

    // The day's budget, from an agent event: every server rests, until the next midnight UTC.
    await rig.message("mochi, one more", { user: alex, channel: MEMES, mentionsBot: true });
    await rig.agent({ key: `c:${MEMES}`, error: { code: "budget", message: BUDGET } });
    assert.ok(Number(restRow(rig)?.value) > Date.now(), "rests");
    const resting = await rig.message("mochi, hi", { user: sam, channel: IDS.general, guild: IDS.guildB, mentionsBot: true });
    assert.deepEqual(did(resting), { replies: [REST_LINE()], posts: [], reactions: [], sends: 0 });

    // A turn that comes back with an answer but stopped by its own limit is an answer: no rest.
    rig.exec("delete from kv where key = 'character:rest'");
    await rig.message("mochi, tell me a long story", { user: jo, channel: TRY, mentionsBot: true });
    await rig.agent({ key: `c:${TRY}`, text: "once upon a time, and then", stopped: "budget" });
    assert.equal(restRow(rig), undefined);
  } finally { rig.close(); }
});

test("the rest: its line says it is back at midnight UTC and goes once a day; the hourly retry is silent, a failed retry gets 💤, a retry that works just answers", { skip, timeout: 90_000 }, async () => {
  const rig = await startLegacy();
  try {
    rig.refusals.set("agent.send", BUDGET);
    const first = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(first), { replies: [REST_LINE()], posts: [], reactions: [], sends: 0 });
    assert.ok(Number(restRow(rig)?.value) - Date.now() <= HOUR, "it tries again within the hour");
    // The hour passes with the budget still out: the retry costs an attempt and says nothing new, only 💤 once a minute.
    resting(rig, Date.now() - 1);
    const retry = await rig.message("mochi, are you back?", { user: sam, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(retry), { replies: [], posts: [], reactions: ["💤"], sends: 0 });
    assert.ok(Number(restRow(rig)?.value) > Date.now(), "it rests again");
    // Not said to it: a retry that fails says and shows nothing.
    resting(rig, Date.now() - 1);
    rig.exec("update character_convos set last_react_at = null");
    setSettings(rig, { chatChannels: [TRY] });
    const chat = await rig.message("anyone around", { user: jo, channel: TRY });
    assert.deepEqual(replies(chat), []);
    // Tomorrow the line comes again (the day's budget is back, then out again).
    resting(rig, Date.now() - 1);
    rig.exec("update character_convos set limits_told = ?", JSON.stringify({ rest: "2026-10-01" }));
    const next = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(replies(next), [REST_LINE()]);
    // The budget is back at the retry: it answers, with nothing said about resting.
    rig.refusals.delete("agent.send");
    resting(rig, Date.now() - 1);
    const answered = await rig.message("mochi, hello", { user: sam, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(answered), { replies: [], posts: [], reactions: [], sends: 1 });
    assert.equal(restRow(rig)?.value === undefined || Number(restRow(rig)!.value) <= Date.now(), true);
  } finally { rig.close(); }
});

// ---- Smaller fixes.

test("one person past their own limit doesn't use up the server's Replies a day: their stopped messages are given back", { skip, timeout: 90_000 }, async () => {
  const rig = await startLegacy();
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    setSettings(rig, { dailyReplies: 20 });
    await rig.message("mochi hi", { user: alex, channel: MEMES, mentionsBot: true });
    await rig.agent({ key: `c:${MEMES}`, channel: MEMES, text: "hi" });
    rig.exec("update character_people set hour_count = 61, hour_at = ? where user_id = ?", Date.now() - MINUTE, alex.id);
    const serverReplies = () => rig.query<{ replies: number }>("select replies from character_servers where guild_id = ?", IDS.guildA)[0]!.replies;
    const before = serverReplies();
    for (let n = 0; n < 25; n++) await rig.message(`mochi spam ${n}`, { user: alex, channel: MEMES, mentionsBot: true });
    assert.equal(serverReplies(), before);
    // The day's limit of a person, and a person's break line, give back too.
    rig.exec("update character_people set hour_count = 0, day_count = 200 where user_id = ?", alex.id);
    for (let n = 0; n < 5; n++) await rig.message(`mochi still here ${n}`, { user: alex, channel: MEMES, mentionsBot: true });
    assert.equal(serverReplies(), before);
    // Sam, who never talked today, is answered.
    const answered = await rig.message("mochi, hi, first time today", { user: sam, channel: TRY, mentionsBot: true });
    assert.equal(answered.agentSends.length, 1);
    assert.equal(serverReplies(), before + 1);
  } finally { rig.close(); }
});

test("a picture is counted when its turn is sent: a failed send gives it back, and a requeued message counts once", { skip, timeout: 90_000 }, async () => {
  const rig = await startLegacy();
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const counts = () => ({
      person: rig.query<{ pictures: number }>("select pictures from character_people where guild_id = ? and user_id = ?", IDS.guildA, alex.id)[0]?.pictures,
      server: rig.query<{ pictures: number }>("select pictures from character_servers where guild_id = ?", IDS.guildA)[0]?.pictures,
    });
    const asked = decisions(rig, { picture: 0.9 });
    // A send that fails to start: nothing counted, and the next ask can still have its picture.
    rig.refusals.set("agent.send", "The agent could not start; try again");
    await rig.message("mochi draw me a cat", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(counts(), { person: 0, server: 0 });
    rig.refusals.delete("agent.send");
    const sent = await rig.message("mochi draw me a dog", { user: alex, channel: TRY, mentionsBot: true });
    assert.match(sent.agentSends[0]!.text, /Pictures are on\./);
    assert.deepEqual(counts(), { person: 1, server: 1 });
    await rig.agent({ key: `c:${TRY}`, text: "here" });

    // All of the bot's turns busy: the message waits, uncounted. When it goes, it counts once, without asking again.
    rig.refusals.set("agent.send", TURNS);
    const waits = await rig.message("mochi draw me a fish", { user: alex, channel: TRY, mentionsBot: true });
    assert.equal(waits.agentSends.length, 0);
    assert.equal(rig.query("select * from character_pending").length, 1);
    assert.deepEqual(counts(), { person: 1, server: 1 });
    rig.refusals.delete("agent.send");
    const asks = asked.length;
    const drained = await rig.alarm();
    assert.equal(drained?.agentSends.length, 1);
    assert.deepEqual(counts(), { person: 2, server: 2 });
    assert.equal(asked.length, asks, "the picture check isn't asked again");
    await rig.agent({ key: `c:${TRY}`, text: "here" });

    // Still busy when the drain tries (it waits again): still counted once when it finally goes.
    rig.refusals.set("agent.send", TURNS);
    await rig.message("mochi draw me a bird", { user: alex, channel: TRY, mentionsBot: true });
    await rig.alarm();
    assert.deepEqual(counts(), { person: 2, server: 2 });
    rig.refusals.delete("agent.send");
    assert.equal((await rig.alarm())?.agentSends.length, 1);
    assert.deepEqual(counts(), { person: 3, server: 3 });
  } finally { rig.close(); }
});

const toolCall = (rig: TemplateRig, name: string, args: Record<string, unknown>, at: { turn: string | null; guild?: string | null; user?: { id: string; name: string }; key?: string }) =>
  run(rig, { kind: "tool", name, args, guild: at.guild === undefined ? IDS.guildA : at.guild, channel: at.guild === null ? DM : TRY, user: at.user ?? alex, call: { id: newId(), agent: { name: "character", key: at.key ?? `c:${TRY}` }, turn: at.turn } });
const notesOf = (rig: TemplateRig, guild: string, user = alex.id) => rig.query<{ id: number; text: string }>("select id, text from character_notes where guild_id = ? and user_id = ? order by id", guild, user);

test("forget_note matches in the code, so capitals and accents in any language work, and deletes exactly those notes", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start({ ...(await assembleTemplate(["character"])).files, "bot.ts": botTs(["character"], false, "bot") }, pool);
  try {
    const sent = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const turn = sent.agentSends[0]!.turn;
    rig.exec(`insert into character_notes (guild_id, user_id, id, text, at) values
      (?, ?, 1, 'Loves CAFÉ au lait', 1), (?, ?, 2, 'loves café noir', 2), (?, ?, 3, 'Has a dog named Bean', 3), (?, ?, 4, 'Spielt Fußball in Zürich', 4),
      (?, ?, 1, 'café in the other server', 5)`,
      IDS.guildA, alex.id, IDS.guildA, alex.id, IDS.guildA, alex.id, IDS.guildA, alex.id, IDS.guildB, alex.id);
    // Capitals in the stored note, accents and case in the words.
    assert.deepEqual((await toolCall(rig, "forget_note", { person: "Alex", note: "café" }, { turn })).outcome.result, { forgotten: 2 });
    assert.deepEqual(notesOf(rig, IDS.guildA).map(row => row.id), [3, 4]);
    assert.deepEqual(notesOf(rig, IDS.guildB).map(row => row.id), [1], "another server's note stays");
    assert.deepEqual((await toolCall(rig, "forget_note", { person: "Alex", note: "  ZÜRICH " }, { turn })).outcome.result, { forgotten: 1 });
    assert.deepEqual((await toolCall(rig, "forget_note", { person: "Alex", note: "nothing like this" }, { turn })).outcome.result, { forgotten: 0 });
    assert.deepEqual(notesOf(rig, IDS.guildA).map(row => row.id), [3]);
    // In a DM, every place's notes are searched.
    const inDm = await dm(rig, "hey mochi");
    assert.deepEqual((await toolCall(rig, "forget_note", { person: "Alex", note: "CAFÉ" }, { turn: inDm.agentSends[0]!.turn, guild: null, key: `d:${alex.id}` })).outcome.result, { forgotten: 1 });
    assert.deepEqual(notesOf(rig, IDS.guildB), []);
    assert.deepEqual(notesOf(rig, IDS.guildA).map(row => row.id), [3]);
    // The memories card's select forgets one note, by its place and number.
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 5, 'Likes tea', 6)", IDS.guildA, alex.id);
    const shown = await rig.command("memories", {}, { user: alex, channel: TRY });
    const forgot = await rig.click("character:forget", { messageId: rig.lastMessageId(shown), values: [`${IDS.guildA}:5`], user: alex, channel: TRY });
    assert.equal(forgot.outcome.ok, true, forgot.outcome.error);
    assert.deepEqual(notesOf(rig, IDS.guildA).map(row => row.id), [3]);
  } finally { rig.close(); }
});

test("a turn's text stays under camel's 16,000 characters with the longest server notes, 20 people's notes and 20 long messages; what it left out comes next time", { skip, timeout: 120_000 }, async () => {
  const rig = await startLegacy();
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    const people = Array.from({ length: 20 }, (_, n) => ({ id: `3100000000000000${String(n).padStart(2, "0")}`, name: `Person${n}` }));
    for (const [n, person] of people.entries()) {
      for (let note = 1; note <= 10; note++) rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, ?, ?, ?)", IDS.guildA, person.id, note, `${person.name} note ${note} ${"x".repeat(100)}`.slice(0, 120), n * 100 + note);
    }
    setSettings(rig, { chatChannels: [HANGOUT], serverNotes: "The server is about ducks. ".repeat(40).slice(0, 1000) });
    decisions(rig);
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    for (const person of people) await rig.message(`${person.name} says ${"word ".repeat(450)}`.slice(0, 2000), { user: person, channel: HANGOUT });
    const text = (await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "ducks!" })).agentSends[0]!.text;
    assert.ok(text.length < 16_000, String(text.length));
    assert.ok(text.startsWith("⟦bot⟧ Content here."), "the content line first");
    assert.match(text, /Person19 says word word/, "the newest message");
    assert.match(text, /⟦bot⟧ About Person0\./, "the lines that fit are in");
    assert.doesNotMatch(text, /⟦bot⟧ About Person19\./, "20 people's notes didn't all fit");
    // The ones that didn't fit were told to no one, so the next, short turn carries them.
    await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "ok" });
    const next = await rig.message("Person19 here again", { user: people[19]!, channel: HANGOUT });
    assert.match(next.agentSends[0]!.text, /⟦bot⟧ About Person19\. .*Person19 note 10/);
  } finally { rig.close(); }
});

test("a note saved or forgotten in a server, or Memory flipped there, reaches the DM conversation's About line, which uses notes from every place", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start({ ...(await assembleTemplate(["character"])).files, "bot.ts": botTs(["character"], false, "bot") }, pool);
  try {
    decisions(rig);
    const server = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    const turn = server.agentSends[0]!.turn;
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 1, 'plays the cello', 1)", IDS.guildA, alex.id);
    const first = await dm(rig, "hey mochi");
    assert.match(first.agentSends[0]!.text, /⟦bot⟧ About Alex\. plays the cello\./);
    await rig.agent({ key: `d:${alex.id}`, guild: "", text: "hi alex" });
    // Told, so a second DM carries no About line.
    assert.doesNotMatch((await dm(rig, "how are you")).agentSends[0]!.text, /About Alex/);
    await rig.agent({ key: `d:${alex.id}`, guild: "", text: "good" });
    // A note saved in the server: the next DM turn carries it.
    assert.deepEqual((await toolCall(rig, "remember_note", { person: "Alex", note: "plays chess" }, { turn })).outcome.result, { saved: true });
    const second = await dm(rig, "what's up");
    assert.match(second.agentSends[0]!.text, /⟦bot⟧ About Alex\. .*plays chess/);
    await rig.agent({ key: `d:${alex.id}`, guild: "", text: "not much" });
    // Forgetting it in the server does too.
    assert.deepEqual((await toolCall(rig, "forget_note", { person: "Alex", note: "chess" }, { turn })).outcome.result, { forgotten: 1 });
    const third = await dm(rig, "anything new");
    assert.match(third.agentSends[0]!.text, /⟦bot⟧ About Alex\. plays the cello\./);
    assert.doesNotMatch(third.agentSends[0]!.text, /chess/);
    await rig.agent({ key: `d:${alex.id}`, guild: "", text: "no" });
    // Stop remembering me in the server: its notes leave the DM's.
    const shown = await rig.command("memories", {}, { user: alex, channel: TRY });
    await rig.click("character:off", { messageId: rig.lastMessageId(shown), user: alex, channel: TRY });
    assert.doesNotMatch((await dm(rig, "and now")).agentSends[0]!.text, /plays the cello/);
  } finally { rig.close(); }
});

test("what other modules read through notesAbout respects Memory off, the server's and the person's own", { skip, timeout: 90_000 }, async () => {
  const { files, modules } = await assembleTemplate(["character"]);
  const probe = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "reader", title: "Reader",
  manifest: { commands: [{ name: "read", group: "reader", description: "Read notes", options: [{ name: "who", description: "user", type: "string", required: true }] }] },
  async command(event, ctx, core) {
    const guild = event.guild ?? "", who = String(event.options.who);
    const character = core.module("character");
    await ctx.reply({ content: JSON.stringify([await character?.notesAbout(guild, who), await character?.memoryOn(guild, who)]), ephemeral: true });
  },
});`;
  const rig = await TemplateRig.start({ ...files, "lib/reader/index.ts": probe, "bot.ts": botTs([...modules.filter(id => id !== "character"), "reader", "character"]) }, pool);
  try {
    decisions(rig);
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 1, 'plays the cello', 1)", IDS.guildA, alex.id);
    const read = async () => JSON.parse(replies(await rig.command("reader read", { who: alex.id }, { channel: TRY }))[0]!);
    assert.deepEqual(await read(), [["plays the cello"], true]);
    // Their own Stop remembering me.
    const shown = await rig.command("memories", {}, { user: alex, channel: TRY });
    await rig.click("character:off", { messageId: rig.lastMessageId(shown), user: alex, channel: TRY });
    assert.deepEqual(await read(), [[], false]);
    await rig.click("character:on", { messageId: rig.lastMessageId(shown), user: alex, channel: TRY });
    assert.deepEqual(await read(), [["plays the cello"], true]);
    // The server's Memory off.
    setSettings(rig, { memory: false });
    assert.deepEqual(await read(), [[], false]);
  } finally { rig.close(); }
});

test("the daily sweep removes notes saved through the bus for someone who never talked here, a year after they were saved", { skip, timeout: 90_000 }, async () => {
  const rig = await startLegacy();
  try {
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    rig.exec(`insert into character_notes (guild_id, user_id, id, text, at) values
      (?, ?, 1, 'saved by voice a year ago', ?), (?, ?, 1, 'saved by voice last week', ?), (?, ?, 1, 'told to mochi a year ago, seen yesterday', ?)`,
      IDS.guildA, "800000000000000001", Date.now() - 400 * DAY, IDS.guildA, "800000000000000002", Date.now() - 7 * DAY, IDS.guildA, alex.id, Date.now() - 400 * DAY);
    rig.exec("delete from core_state where name = 'sweep_day'");
    const swept = await rig.schedule("core:sweep");
    assert.equal(swept.outcome.ok, true, swept.outcome.error);
    assert.deepEqual(rig.query<{ text: string }>("select text from character_notes order by text").map(row => row.text), ["saved by voice last week", "told to mochi a year ago, seen yesterday"]);
  } finally { rig.close(); }
});

// ---- A busy answer ("slow down", "try it again later") is a reason to try again, never a "no" or "unchecked".

const SLOW = "slow down: this bot used its AI decisions for this minute";

test("ctx.decide told to slow down: a channel's message waits and goes with its checks a moment later; after 2 minutes it goes unchecked; a DM is asked to send again", { skip, timeout: 90_000 }, async () => {
  const rig = await startLegacy();
  try {
    rig.decide = async () => { throw new Error(SLOW); };
    const waits = await rig.message("mochi, draw me a cat", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(waits), { replies: [], posts: [], reactions: [], sends: 0 });
    assert.equal(rig.query("select * from character_pending").length, 1);
    // Asked again when the drain timer comes, now that decide answers: the picture check runs and counts.
    decisions(rig, { picture: 0.9 });
    const later = await rig.alarm();
    assert.equal(later?.agentSends.length, 1);
    assert.match(later!.agentSends[0]!.text, /draw me a cat/);
    assert.equal(rig.query<{ pictures: number }>("select pictures from character_people where user_id = ?", alex.id)[0]!.pictures, 1);
    assert.deepEqual(rig.query("select * from character_pending"), []);
    await rig.agent({ key: `c:${TRY}`, text: "here" });

    // Still told to wait after 2 minutes: it goes without the checks.
    rig.decide = async () => { throw new Error(SLOW); };
    await rig.message("mochi, hello", { user: jo, channel: TRY, mentionsBot: true });
    rig.exec("update character_pending set at = at - ?", 3 * MINUTE);
    const unchecked = await rig.alarm();
    assert.equal(unchecked?.agentSends.length, 1);
    assert.deepEqual(rig.query("select * from character_pending"), []);

    // A DM can't wait for a timer: it is asked to send again.
    const inDm = await dm(rig, "hey mochi", alex);
    assert.deepEqual(did(inDm), { replies: ["I'm talking with a lot of people right now. Send that again in a minute?"], posts: [], reactions: [], sends: 0 });
  } finally { rig.close(); }
});

test("a send told to slow down waits and tries again like a send with all turns busy, instead of 'I can't think straight'", { skip, timeout: 90_000 }, async () => {
  const rig = await startLegacy();
  try {
    rig.refusals.set("agent.send", "slow down: this bot started too many turns this minute");
    const waits = await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    assert.deepEqual(did(waits), { replies: [], posts: [], reactions: [], sends: 0 });
    assert.equal(rig.query("select * from character_pending").length, 1);
    rig.refusals.delete("agent.send");
    assert.equal((await rig.alarm())?.agentSends.length, 1);
    await rig.agent({ key: `c:${TRY}`, text: "hi" });
    // A DM is asked to send again, in the words for a busy bot.
    rig.refusals.set("agent.send", "slow down: this bot started too many turns this minute");
    assert.deepEqual(replies(await dm(rig, "hey mochi", jo)), ["I'm talking with a lot of people right now. Send that again in a minute?"]);
  } finally { rig.close(); }
});

// END OF TESTS
