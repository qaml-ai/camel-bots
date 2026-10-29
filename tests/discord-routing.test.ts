import { test } from "node:test";
import assert from "node:assert/strict";
import { BindingConflict, MemoryBotDirectory, checkCollision } from "../src/discord/directory.ts";
import { BUILDER, CAMEL, dmRoute, routeAppMessage, routeMessage } from "../src/discord/messages.ts";
import type { RawMessage } from "../src/discord/api.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";
import { fetchedMessage } from "../src/discord/manage.ts";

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
  // Two bots in the guild, none bound here, neither has spoken here: the first added to the server.
  assert.deepEqual(bots(await routeMessage(d, APP_USER, mention(OTHER))), ["mochi1*"]);
  await d.unbind("rex1", GUILD);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, mention(OTHER))), ["mochi1*"]);
});

const mentionIn = (channel: string, text = "hi", extra: Partial<RawMessage> = {}) =>
  message(`<@${APP_USER}> ${text}`, { channel_id: channel, mentions: [{ id: APP_USER, username: "camel", bot: true }], ...extra });
/** Each event as `bot`, `bot*` (mentionsBot) or `bot-` (forOtherBot). */
const marks = (events: Array<{ bot: string; message: { mentionsBot: boolean; forOtherBot?: true } }>) =>
  events.map((e) => `${e.bot}${e.message.mentionsBot ? "*" : e.message.forOtherBot ? "-" : ""}`).sort();

test("several bots in one channel: a message is for one of them, the others see it as another bot's", async () => {
  const d = await directory();
  await d.bind("rex1", GUILD, [GENERAL]);
  // Nobody's: both see it, neither marked.
  assert.deepEqual(marks(await routeMessage(d, APP_USER, message("hello all", { channel_id: GENERAL }))), ["mochi1", "rex1"]);
  // Named, with or without the mention first, or by prefix: that bot's.
  assert.deepEqual(marks(await routeMessage(d, APP_USER, message("rex, sit", { channel_id: GENERAL }))), ["mochi1-", "rex1*"]);
  assert.deepEqual(marks(await routeMessage(d, APP_USER, mentionIn(GENERAL, "rex sit"))), ["mochi1-", "rex1*"]);
  assert.deepEqual(marks(await routeMessage(d, APP_USER, message("m!roll", { channel_id: GENERAL }))), ["mochi1*", "rex1-"]);
  // A reply pings the app user too: it stays the replied-to bot's.
  const sent = snowflake();
  await d.recordSent("rex1", GENERAL, sent);
  const reply = mentionIn(GENERAL, "good dog", { message_reference: { message_id: sent } });
  assert.deepEqual(marks(await routeMessage(d, APP_USER, reply)), ["mochi1-", "rex1*"]);
  // A bare mention: the last of them to speak in the channel (rex, just now)...
  assert.deepEqual(marks(await routeMessage(d, APP_USER, mentionIn(GENERAL))), ["mochi1-", "rex1*"]);
  await d.recordSent("mochi1", GENERAL, snowflake());
  assert.deepEqual(marks(await routeMessage(d, APP_USER, mentionIn(GENERAL))), ["mochi1*", "rex1-"]);
  // ...what they said elsewhere doesn't count...
  await d.recordSent("rex1", GAMES, snowflake());
  assert.deepEqual(marks(await routeMessage(d, APP_USER, mentionIn(GENERAL))), ["mochi1*", "rex1-"]);
  // ...and in a channel neither has spoken in, the first added to the server.
  const fresh = new MemoryBotDirectory();
  await fresh.upsertBot({ id: "mochi1", name: "mochi" });
  await fresh.upsertBot({ id: "rex1", name: "rex" });
  await fresh.bind("rex1", GUILD, [GENERAL]);
  await fresh.bind("mochi1", GUILD, [GENERAL]);
  assert.deepEqual(marks(await routeMessage(fresh, APP_USER, mentionIn(GENERAL))), ["mochi1-", "rex1*"]);
});

test("a message naming another bot isn't the channel's bot's, even with an @mention", async () => {
  const d = await directory();
  // mochi alone is bound to #general; rex is named there: rex's, and mochi sees it as another bot's.
  assert.deepEqual(marks(await routeMessage(d, APP_USER, mentionIn(GENERAL, "rex sit"))), ["mochi1-", "rex1*"]);
  // Replying to rex's message in #general (which pings the app): rex's, not mochi's too.
  const sent = snowflake();
  await d.recordSent("rex1", GENERAL, sent);
  assert.deepEqual(marks(await routeMessage(d, APP_USER, mentionIn(GENERAL, "thanks", { message_reference: { message_id: sent } }))), ["mochi1-", "rex1*"]);
});

test("a bare mention in a thread: the last to speak in it or its parent channel", async () => {
  const fake = await new FakeRest().start();
  const THREAD = "250000000000000009";
  try {
    const threads = new ThreadMap({ rest: new DiscordRest({ token: "t", baseUrl: fake.url }) });
    fake.handler = (r) => (r.path === `/channels/${THREAD}` ? { body: { id: THREAD, type: 11, parent_id: GAMES } } : undefined);
    const d = await directory();
    await d.bind("mochi1", GUILD, [GAMES]);
    // Both bound to #games; rex spoke there last.
    await d.recordSent("mochi1", GAMES, snowflake());
    await d.recordSent("rex1", GAMES, snowflake());
    assert.deepEqual(marks(await routeMessage(d, APP_USER, mentionIn(THREAD), threads)), ["mochi1-", "rex1*"]);
    await d.recordSent("mochi1", THREAD, snowflake());
    assert.deepEqual(marks(await routeMessage(d, APP_USER, mentionIn(THREAD), threads)), ["mochi1*", "rex1-"]);
  } finally {
    await fake.stop();
  }
});

test("one bot in a server: its events are as they were (no forOtherBot)", async () => {
  const d = new MemoryBotDirectory();
  await d.upsertBot({ id: "mochi1", name: "mochi", prefix: "m!" });
  await d.bind("mochi1", GUILD, [GENERAL]);
  for (const [msg, want] of [
    [message("hello all", { channel_id: GENERAL }), ["mochi1"]],
    [mentionIn(GENERAL), ["mochi1*"]],
    [mentionIn(OTHER), ["mochi1*"]],
    [message("mochi, hi"), ["mochi1*"]],
    [message("hello all"), []],
  ] as const) {
    const events = await routeMessage(d, APP_USER, msg);
    assert.deepEqual(marks(events), want);
    for (const e of events) assert.equal("forOtherBot" in e.message, false);
  }
});

test("a bot whose released code has no message handler gets no messages; one whose handlers aren't known gets them as before", async () => {
  const d = await directory();
  await d.bind("rex1", GUILD, [GAMES, GENERAL]);
  // (Postgres reads them from the version each runs.)
  d.setHandlers("rex1", ["command"]);
  d.setHandlers("mochi1", ["message", "command"]);
  // Bound, named, replied to: none of it reaches rex, while mochi hears its channel as ever.
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hello all", { channel_id: GENERAL }))), ["mochi1"]);
  assert.deepEqual(await routeMessage(d, APP_USER, message("rex, fetch", { channel_id: GAMES })), []);
  const sent = snowflake();
  await d.recordSent("rex1", GAMES, sent);
  assert.deepEqual(await routeMessage(d, APP_USER, message("good dog", { channel_id: GAMES, message_reference: { message_id: sent } })), []);
  // Nor is a bare mention its: rex can't answer one, so in #general it is mochi's.
  const mention = message(`<@${APP_USER}> hi`, { channel_id: GENERAL, mentions: [{ id: APP_USER, username: "camel", bot: true }] });
  assert.deepEqual(bots(await routeMessage(d, APP_USER, mention)), ["mochi1*"]);
  // A version made before handlers were kept: every message, as before.
  d.setHandlers("rex1", null);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hello all", { channel_id: GAMES }))), ["rex1"]);
  // Nor do DMs: one that chats in DMs has a message handler (dmChats), so rex, talked to, gets none, and it goes to
  // camel-builder.
  d.setHandlers("rex1", ["command"]);
  await d.setManifest("rex1", { dmChat: true });
  await d.switchDm("300000000000000001", "rex1");
  assert.deepEqual(await routeMessage(d, APP_USER, message("hi", { guild_id: undefined, channel_id: "400000000000000001" })), []);
  assert.deepEqual(await dmRoute(d, message("hi", { guild_id: undefined, channel_id: "400000000000000001" })), { to: BUILDER, via: "fallback", from: "rex1" });
});

test("messages from bots and webhooks reach no bot without hearBots (hear-bots.test.ts has the rest)", async () => {
  const d = await directory();
  assert.deepEqual(await routeMessage(d, APP_USER, message("mochi", { channel_id: GENERAL, author: { id: APP_USER, username: "camel", bot: true } })), []);
  assert.deepEqual(await routeMessage(d, APP_USER, message("mochi", { channel_id: GENERAL, webhook_id: "1" })), []);
});

test("DMs go to who the person talks to (camel-builder unless they switched), or once to the bot they reply to when it chats in DMs", async () => {
  const d = await directory();
  const ANA = "300000000000000001";
  const DM = "400000000000000001";
  const dm = (content: string, extra: Partial<RawMessage> = {}) => message(content, { guild_id: undefined, channel_id: DM, ...extra });
  const replyTo = async (sender: string) => {
    const sent = snowflake();
    await d.recordSent(sender, DM, sent);
    return dm("about that", { message_reference: { message_id: sent } });
  };
  // mochi chats in DMs; rex doesn't (no dmChat, not carried over).
  await d.setManifest("mochi1", { dmChat: true });
  await d.setManifest("rex1", {});
  // Nobody's row yet: camel-builder's, no bot's event.
  assert.deepEqual(await dmRoute(d, dm("hi")), { to: BUILDER, via: "target" });
  assert.deepEqual(await routeMessage(d, APP_USER, dm("hi")), []);
  // Switched to mochi: all they type is mochi's, addressed to it.
  await d.switchDm(ANA, "mochi1");
  const events = await routeMessage(d, APP_USER, dm("hi"));
  assert.deepEqual(bots(events), ["mochi1*"]);
  assert.deepEqual([events[0]!.guild, events[0]!.user.name], [null, "Ana"]);
  // A reply to rex isn't sent (rex can't read replies); to camel-builder's message, camel-builder's, once; to one of
  // camelBot's own notes, as typed: mochi's. Who they talk to stays mochi.
  assert.deepEqual(await dmRoute(d, await replyTo("rex1")), { to: null, via: "refused", bot: "rex1" });
  assert.deepEqual(await routeMessage(d, APP_USER, await replyTo("rex1")), []);
  assert.deepEqual(await dmRoute(d, await replyTo(BUILDER)), { to: BUILDER, via: "reply" });
  const note = await replyTo(CAMEL);
  assert.deepEqual([await dmRoute(d, note), bots(await routeMessage(d, APP_USER, note))], [{ to: "mochi1", via: "target" }, ["mochi1*"]]);
  // A forward of rex's message (Discord's reference type 1) is no reply: as typed, mochi's, with no replyTo.
  const forward = { ...(await replyTo("rex1")), content: "look at this" };
  forward.message_reference = { ...forward.message_reference, type: 1 };
  const forwarded = await routeMessage(d, APP_USER, forward);
  assert.deepEqual([await dmRoute(d, forward), bots(forwarded), forwarded[0]!.message.replyTo], [{ to: "mochi1", via: "target" }, ["mochi1*"], undefined]);
  // Carried over (it answered in a DM before dmChat), rex reads replies, once: still talking to mochi.
  d.dmChatCarried.add("rex1");
  const toRex = await replyTo("rex1");
  assert.deepEqual([await dmRoute(d, toRex), bots(await routeMessage(d, APP_USER, toRex))], [{ to: "rex1", via: "reply" }, ["rex1*"]]);
  assert.equal((await d.dmTalk(ANA))?.to, "mochi1");
  // Its manifest's dmChat, when set, wins over the carry-over.
  await d.setManifest("rex1", { dmChat: false });
  assert.equal(await d.dmChats("rex1"), false);
  // mochi stops chatting in DMs: what they type goes to camel-builder, switching them there (the gateway does).
  const fallback = { to: BUILDER, via: "fallback", from: "mochi1" };
  for (const [why, stop, again] of [
    ["paused", () => d.paused.add("mochi1"), () => d.paused.delete("mochi1")],
    ["turned off", () => d.setManifest("mochi1", {}), () => d.setManifest("mochi1", { dmChat: true })],
    ["unpublished", () => d.setManifest("mochi1", null), () => d.setManifest("mochi1", { dmChat: true })],
    ["no message handler", () => d.setHandlers("mochi1", ["command"]), () => d.setHandlers("mochi1", ["message"])],
    ["moved to its own app", () => d.setApp("mochi1", "600000000000000001"), () => d.setApp("mochi1", null)],
  ] as const) {
    await stop();
    assert.deepEqual([await dmRoute(d, dm("hi")), await routeMessage(d, APP_USER, dm("hi"))], [fallback, []], why);
    await again();
  }
  assert.deepEqual(bots(await routeMessage(d, APP_USER, dm("hi"))), ["mochi1*"]);
  await d.removeBot("mochi1");
  assert.deepEqual(await dmRoute(d, dm("hi")), fallback, "deleted");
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

test("embeds: a message's embeds reach its bots in a sent embed's shape, with author and time; empty parts left out", async () => {
  const d = await directory();
  const embeds = [
    {
      type: "rich", title: "Giveaway", description: "Win a prize", url: "https://example.com/g", color: 0x5865f2, timestamp: "2026-10-25T10:00:00.000Z",
      fields: [{ name: "Prize", value: "Nitro", inline: true }, { name: "Ends", value: "Friday", inline: false }], footer: { text: "Good luck", icon_url: "https://x/i.png" },
      image: { url: "https://cdn.example.com/a.png", proxy_url: "https://media/a.png", width: 10, height: 10 }, thumbnail: { url: "https://cdn.example.com/t.png" },
      author: { name: "Host", url: "https://example.com/host", icon_url: "https://x/a.png" },
    },
    { type: "link", url: "https://example.com/page", title: "A page", provider: { name: "Example" } },
    { type: "rich", footer: { text: "" }, fields: [] },
  ];
  const [event] = await routeMessage(d, APP_USER, message("look", { channel_id: GENERAL, embeds }));
  assert.deepEqual(event.message.embeds, [
    {
      title: "Giveaway", description: "Win a prize", url: "https://example.com/g", color: 0x5865f2, fields: [{ name: "Prize", value: "Nitro", inline: true }, { name: "Ends", value: "Friday" }],
      footer: { text: "Good luck" }, image: { url: "https://cdn.example.com/a.png" }, thumbnail: { url: "https://cdn.example.com/t.png" },
      author: { name: "Host", url: "https://example.com/host" }, timestamp: "2026-10-25T10:00:00.000Z",
    },
    { url: "https://example.com/page", title: "A page" },
  ]);
  const [none] = await routeMessage(d, APP_USER, message("hi", { channel_id: GENERAL }));
  assert.equal("embeds" in none.message, false);
  // Read back, the same (fetchMessages).
  assert.deepEqual(fetchedMessage({ ...message("look", { channel_id: GENERAL, embeds: embeds.slice(1) }), timestamp: "2026-10-25T10:00:00.000Z" }).embeds, [{ url: "https://example.com/page", title: "A page" }]);
});

test("a channel a bot made is its own: every message there (and in its threads) reaches it, and only it; addressing another bot still works", async () => {
  const d = await directory();
  const TICKET = "200000000000000009";
  const TICKET_THREAD = "200000000000000010";
  await d.startCreate("mochi1", "k1", { guild: GUILD, parent: null, kind: "channel", name: "ticket-1" });
  await d.finishCreate("mochi1", "k1", TICKET);
  const threads = new ThreadMap();
  threads.observe("THREAD_CREATE", { id: TICKET_THREAD, type: 12, guild_id: GUILD, parent_id: TICKET });
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("my order never came", { channel_id: TICKET }), threads)), ["mochi1"]);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("still waiting", { channel_id: TICKET_THREAD }), threads)), ["mochi1"]);
  const forRex = await routeMessage(d, APP_USER, message("r!roll", { channel_id: TICKET }), threads);
  assert.deepEqual(forRex.map((e) => [e.bot, e.message.mentionsBot, e.message.forOtherBot ?? false]).sort(), [["mochi1", false, true], ["rex1", true, false]]);
  // Deleted: no longer its own.
  await d.forgetCreated("mochi1", TICKET);
  assert.deepEqual(await routeMessage(d, APP_USER, message("hello?", { channel_id: TICKET }), threads), []);
  // Elsewhere, as before: nobody's channel, nobody hears.
  assert.deepEqual(await routeMessage(d, APP_USER, message("hi")), []);
});

test("an own app's bot hears every message in a channel it made, as in a bound one", async () => {
  const d = new MemoryBotDirectory();
  await d.createBot({ id: "pebble1", name: "pebble", app: "600000000000000001" });
  await d.bind("pebble1", GUILD, [GENERAL]);
  const TICKET = "200000000000000009";
  await d.startCreate("pebble1", "k1", { guild: GUILD, parent: null, kind: "channel", name: "ticket-1" });
  await d.finishCreate("pebble1", "k1", TICKET);
  const bot = (await d.bot("pebble1"))!;
  assert.equal((await routeAppMessage(d, bot, "600000000000000009", message("my order", { channel_id: TICKET }))).length, 1);
  assert.equal((await routeAppMessage(d, bot, "600000000000000009", message("elsewhere"))).length, 0);
});

test("a bot whose manifest takes only messages addressed to it gets those, and nothing else its channels say", async () => {
  const d = await directory();
  await d.bind("rex1", GUILD, [GENERAL]);
  await d.setManifest("rex1", { messageEvents: "addressed" });
  // Nobody's, or another bot's: mochi hears its channel as ever; rex gets nothing, not even as another bot's.
  assert.deepEqual(marks(await routeMessage(d, APP_USER, message("hello all", { channel_id: GENERAL }))), ["mochi1"]);
  assert.deepEqual(marks(await routeMessage(d, APP_USER, message("m!roll", { channel_id: GENERAL }))), ["mochi1*"]);
  // Its own, by name, prefix or reply, in its channel or out of it: as before.
  assert.deepEqual(marks(await routeMessage(d, APP_USER, message("rex, sit", { channel_id: GENERAL }))), ["mochi1-", "rex1*"]);
  assert.deepEqual(marks(await routeMessage(d, APP_USER, message("r!sit", { channel_id: OTHER }))), ["rex1*"]);
  const sent = snowflake();
  await d.recordSent("rex1", GENERAL, sent);
  assert.deepEqual(marks(await routeMessage(d, APP_USER, message("good dog", { channel_id: GENERAL, message_reference: { message_id: sent } }))), ["mochi1-", "rex1*"]);
  // A DM is addressed to the bot it goes to.
  await d.setManifest("rex1", { messageEvents: "addressed", dmChat: true });
  await d.switchDm("300000000000000001", "rex1");
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hi", { guild_id: undefined, channel_id: "400000000000000001" }))), ["rex1*"]);
  // "all", the default: every message it sees.
  await d.setManifest("rex1", { messageEvents: "all" });
  assert.deepEqual(marks(await routeMessage(d, APP_USER, message("hello all", { channel_id: GENERAL }))), ["mochi1", "rex1"]);
});
