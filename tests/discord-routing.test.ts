import { test } from "node:test";
import assert from "node:assert/strict";
import { BindingConflict, MemoryBotDirectory, checkCollision } from "../src/discord/directory.ts";
import { routeMessage } from "../src/discord/messages.ts";
import type { RawMessage } from "../src/discord/api.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";

const APP_USER = "999000000000000001";
const GUILD = "100000000000000001";
const GENERAL = "200000000000000001";
const GAMES = "200000000000000002";
const OTHER = "200000000000000003";

async function directory() {
  const d = new MemoryBotDirectory();
  await d.upsertBot({ id: "mochi1", name: "mochi", prefix: "m!" });
  await d.upsertBot({ id: "rex1", name: "rex", prefix: "r!" });
  await d.bind("mochi1", GUILD, [GENERAL]);
  await d.bind("rex1", GUILD, [GAMES]);
  return d;
}

function message(content: string, extra: Partial<RawMessage> = {}): RawMessage {
  return { id: snowflake(), channel_id: OTHER, guild_id: GUILD, author: { id: "300000000000000001", username: "ana", global_name: "Ana" }, content, ...extra };
}

const bots = (events: Array<{ bot: string; message: { mentionsBot: boolean } }>) => events.map((e) => `${e.bot}${e.message.mentionsBot ? "*" : ""}`).sort();

test("collisions: names are unique per guild", async () => {
  const d = await directory();
  await d.upsertBot({ id: "mochi2", name: "mochi" });
  await assert.rejects(d.bind("mochi2", GUILD, []), (e: unknown) => e instanceof BindingConflict && /already called "mochi"/.test(e.message));
  // Another guild is fine.
  await d.bind("mochi2", "100000000000000002", []);
});

test("collisions: prefixes can't overlap, case-insensitively", () => {
  const others = [{ id: "a", name: "a", prefix: "M!" }];
  assert.throws(() => checkCollision(others, { id: "b", name: "b", prefix: "m!" }), /overlaps/);
  assert.throws(() => checkCollision(others, { id: "b", name: "b", prefix: "m!x" }), /overlaps/);
  assert.throws(() => checkCollision(others, { id: "b", name: "b", prefix: "m" }), /overlaps/);
  checkCollision(others, { id: "b", name: "b", prefix: "!m" });
  checkCollision(others, { id: "b", name: "b" });
});

test("collisions: a rename is checked against every guild the bot is in", async () => {
  const d = await directory();
  await assert.rejects(d.upsertBot({ id: "rex1", name: "mochi" }), /already called/);
  await assert.rejects(d.upsertBot({ id: "rex1", name: "rex", prefix: "m!!" }), /overlaps/);
  await d.upsertBot({ id: "rex1", name: "rexy" });
  // Re-binding a bot to the same guild isn't a collision with itself.
  await d.bind("rex1", GUILD, [GAMES, GENERAL]);
});

test("collisions: reserved names, invalid names, and Discord's 100 commands per guild", async () => {
  assert.throws(() => checkCollision([], { id: "x", name: "camel" }), /reserved/);
  assert.throws(() => checkCollision([], { id: "x", name: "Mochi" }), /lowercase/);
  assert.throws(() => checkCollision([], { id: "x:y", name: "mochi" }), /bot id/);
  const d = new MemoryBotDirectory();
  for (let i = 0; i < 100; i++) {
    await d.upsertBot({ id: `bot${i}`, name: `bot${i}` });
    await d.bind(`bot${i}`, GUILD, []);
  }
  await d.upsertBot({ id: "bot100", name: "bot100" });
  await assert.rejects(d.bind("bot100", GUILD, []), /at most 100/);
});

test("a bound channel delivers every message to its bot", async () => {
  const d = await directory();
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hello all", { channel_id: GENERAL }))), ["mochi1"]);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hello all", { channel_id: GAMES }))), ["rex1"]);
  assert.deepEqual(await routeMessage(d, APP_USER, message("hello all")), []);
});

test("two bots bound to one channel both see it", async () => {
  const d = await directory();
  await d.bind("rex1", GUILD, [GAMES, GENERAL]);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hi", { channel_id: GENERAL }))), ["mochi1", "rex1"]);
});

test("a name or a prefix at the start addresses a bot anywhere in the guild", async () => {
  const d = await directory();
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("Mochi, roll a die"))), ["mochi1*"]);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("mochi roll"))), ["mochi1*"]);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("  rex!"))), ["rex1*"]);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message(`<@${APP_USER}> mochi roll`))), ["mochi1*"], "after an @mention");
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("m!roll"))), ["mochi1*"]);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("R!help"))), ["rex1*"]);
  // Not at the start, or not the whole name: nobody.
  assert.deepEqual(await routeMessage(d, APP_USER, message("hey mochi")), []);
  assert.deepEqual(await routeMessage(d, APP_USER, message("I asked rex earlier")), []);
  assert.deepEqual(await routeMessage(d, APP_USER, message("mochimochi")), []);
  assert.deepEqual(await routeMessage(d, APP_USER, message("mochiño roll")), [], "a letter of any script continues the word");
  assert.deepEqual(await routeMessage(d, APP_USER, message("say m!roll")), []);
  // Addressed in the other bot's channel: both see it, only one is addressed.
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("mochi?", { channel_id: GAMES }))), ["mochi1*", "rex1"]);
});

test("a thread under a bound channel counts as bound; its parent is looked up once", async () => {
  const d = await directory();
  const fake = await new FakeRest().start();
  try {
    const THREAD = "250000000000000001";
    fake.handler = (r) => (r.path === `/channels/${THREAD}` ? { body: { id: THREAD, type: 11, parent_id: GENERAL } } : r.path.startsWith("/channels/") ? { body: { id: r.path.split("/")[2], type: 0, parent_id: "900000000000000001" } } : undefined);
    const threads = new ThreadMap({ rest: new DiscordRest({ token: "t", baseUrl: fake.url }) });
    const events = await routeMessage(d, APP_USER, message("hi", { channel_id: THREAD }), threads);
    assert.deepEqual(bots(events), ["mochi1"]);
    assert.equal(events[0]!.channel, THREAD, "the event is in the thread, so replies go there");
    await routeMessage(d, APP_USER, message("again", { channel_id: THREAD }), threads);
    // A plain channel's parent is its category: not a thread, and remembered as such.
    assert.deepEqual(await routeMessage(d, APP_USER, message("hi", { channel_id: OTHER }), threads), []);
    await routeMessage(d, APP_USER, message("hi", { channel_id: OTHER }), threads);
    assert.deepEqual(fake.requests.map((r) => r.path), [`/channels/${THREAD}`, `/channels/${OTHER}`]);
    // A directly bound channel needs no lookup.
    await routeMessage(d, APP_USER, message("hi", { channel_id: GENERAL }), threads);
    assert.equal(fake.requests.length, 2);
  } finally {
    await fake.stop();
  }
});

test("a reply to a bot's message goes to that bot", async () => {
  const d = await directory();
  const sent = snowflake();
  await d.recordSent("rex1", OTHER, sent);
  const events = await routeMessage(d, APP_USER, message("thanks", { message_reference: { message_id: sent, channel_id: OTHER } }));
  assert.deepEqual(bots(events), ["rex1*"]);
  assert.equal(events[0]!.message.replyTo, sent);
});

test("a bare @mention of the shared app goes to the channel's only bot, or the guild's only bot", async () => {
  const d = await directory();
  const mention = (channel: string) => message(`<@${APP_USER}> hi`, { channel_id: channel, mentions: [{ id: APP_USER, username: "camel", bot: true }] });
  assert.deepEqual(bots(await routeMessage(d, APP_USER, mention(GENERAL))), ["mochi1*"]);
  // Two bots in the guild, none bound here: ambiguous, so nobody.
  assert.deepEqual(await routeMessage(d, APP_USER, mention(OTHER)), []);
  await d.unbind("rex1", GUILD);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, mention(OTHER))), ["mochi1*"]);
});

test("a bot whose released code has no message handler gets no messages; one whose handlers aren't known gets them as before", async () => {
  const d = await directory();
  await d.bind("rex1", GUILD, [GAMES, GENERAL]);
  const commands = { commands: [{ name: "fetch", description: "Fetch" }] };
  await d.setManifest("rex1", commands, ["command"]);
  await d.setManifest("mochi1", {}, ["message", "command"]);
  // Bound, named, replied to: none of it reaches rex, while mochi hears its channel as ever.
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hello all", { channel_id: GENERAL }))), ["mochi1"]);
  assert.deepEqual(await routeMessage(d, APP_USER, message("rex, fetch", { channel_id: GAMES })), []);
  const sent = snowflake();
  await d.recordSent("rex1", GAMES, sent);
  assert.deepEqual(await routeMessage(d, APP_USER, message("good dog", { channel_id: GAMES, message_reference: { message_id: sent } })), []);
  // Still counted for who a bare mention is for: two bots bound in #general, so nobody (as before).
  const mention = message(`<@${APP_USER}> hi`, { channel_id: GENERAL, mentions: [{ id: APP_USER, username: "camel", bot: true }] });
  assert.deepEqual(bots(await routeMessage(d, APP_USER, mention)), ["mochi1"]);
  // A version made before handlers were kept: every message, as before.
  await d.setManifest("rex1", commands, null);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hello all", { channel_id: GAMES }))), ["rex1"]);
  // A DM's bot isn't checked here (its handlers aren't at hand): the dispatcher skips it.
  await d.setManifest("rex1", commands, ["command"]);
  await d.setDmBot("300000000000000001", "rex1");
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hi", { guild_id: undefined, channel_id: "400000000000000001" }))), ["rex1*"]);
});

test("messages from bots and webhooks are ignored (no bot loops)", async () => {
  const d = await directory();
  assert.deepEqual(await routeMessage(d, APP_USER, message("mochi", { channel_id: GENERAL, author: { id: APP_USER, username: "camel", bot: true } })), []);
  assert.deepEqual(await routeMessage(d, APP_USER, message("mochi", { channel_id: GENERAL, webhook_id: "1" })), []);
});

test("DMs go to the bot the user last used, or the one they reply to", async () => {
  const d = await directory();
  const dm = (content: string, extra: Partial<RawMessage> = {}) => message(content, { guild_id: undefined, channel_id: "400000000000000001", ...extra });
  assert.deepEqual(await routeMessage(d, APP_USER, dm("hi")), []);
  await d.setDmBot("300000000000000001", "mochi1");
  const events = await routeMessage(d, APP_USER, dm("hi"));
  assert.deepEqual(bots(events), ["mochi1*"]);
  assert.equal(events[0]!.guild, null);
  assert.equal(events[0]!.user.name, "Ana");
  const sent = snowflake();
  await d.recordSent("rex1", "400000000000000001", sent);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, dm("hi", { message_reference: { message_id: sent } }))), ["rex1*"]);
});

test("the message ledger is bounded", async () => {
  const d = new MemoryBotDirectory({ maxSent: 2 });
  await d.recordSent("a", "1", "1");
  await d.recordSent("a", "1", "2");
  await d.recordSent("a", "1", "3");
  assert.equal(await d.sentBy("1", "1"), null);
  assert.equal(await d.sentBy("1", "3"), "a");
});

test("attachments: a message's files reach its bots, a voice message's recording with its length", async () => {
  const d = await directory();
  const file = (id: string, filename: string, content_type?: string, duration_secs?: number) => ({
    id, filename, url: `https://cdn.discordapp.com/attachments/${GENERAL}/${id}/${filename}?ex=1`, size: 1000, ...(content_type ? { content_type } : {}), ...(duration_secs !== undefined ? { duration_secs } : {}),
  });
  const [voice] = await routeMessage(d, APP_USER, message("", { channel_id: GENERAL, flags: 8192, attachments: [file("1", "voice-message.ogg", "audio/ogg", 4.5)] }));
  assert.deepEqual(voice.message.attachments, [
    { id: "1", name: "voice-message.ogg", url: `https://cdn.discordapp.com/attachments/${GENERAL}/1/voice-message.ogg?ex=1`, contentType: "audio/ogg", size: 1000, voice: { seconds: 4.5 } },
  ]);
  // An ordinary file is no voice message, even audio; a message with none has no attachments.
  const [plain] = await routeMessage(d, APP_USER, message("look", { channel_id: GENERAL, attachments: [file("2", "song.mp3", "audio/mpeg", 200), file("3", "notes")] }));
  assert.deepEqual(plain.message.attachments!.map(a => [a.name, a.contentType, a.voice]), [["song.mp3", "audio/mpeg", undefined], ["notes", null, undefined]]);
  const [none] = await routeMessage(d, APP_USER, message("hi", { channel_id: GENERAL, attachments: [] }));
  assert.equal("attachments" in none.message, false);
});
