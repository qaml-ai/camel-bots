// Every channel picked by the install, not the owner (a voice bot whose code read no channel: GuildBot.auto,
// src/discord/directory.ts): the directories keep which it is; routing on the shared app and on an own app gives such a
// bot no message, reaction, edit or delete events there (addressed or not, on its own messages or not), while its
// server-wide events go on; picking channels or All channels by hand ends it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { ALL_CHANNELS, MemoryBotDirectory, type BotDirectory } from "../src/discord/directory.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { routeAppMessage, routeMessage } from "../src/discord/messages.ts";
import { routeAppMember, routeAppMessageChange, routeAppReaction, routeMember, routeMessageChange, routeReaction } from "../src/discord/guild-events.ts";
import type { RawMessage } from "../src/discord/api.ts";
import { snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
after(() => pg?.close());

const APP_USER = "999000000000000001";
const OWN_APP = "600000000000000002";
const OWN_USER = "600000000000000008";
const GUILD = "100000000000000001";
const GENERAL = "200000000000000001";
const GAMES = "200000000000000002";
const ANA = { id: "300000000000000001", username: "ana", global_name: "Ana" };

const message = (channel: string, content = "hello all", extra: Partial<RawMessage> = {}): RawMessage =>
  ({ id: snowflake(), channel_id: channel, guild_id: GUILD, author: ANA, content, ...extra });
const reaction = (channel: string, message_id = snowflake()) => ({ user_id: ANA.id, channel_id: channel, message_id, guild_id: GUILD, emoji: { id: null, name: "👍" } });
const edit = (channel: string) => ({ id: snowflake(), channel_id: channel, guild_id: GUILD, content: "edited", author: ANA, edited_timestamp: new Date().toISOString() });

const implementations: Array<[string, () => BotDirectory, string | false]> = [
  ["memory", () => new MemoryBotDirectory(), false],
  ["postgres", () => new PgBotDirectory(pg!.db), pg ? false : "TEST_DATABASE_URL is not set"],
];

let n = 0;
for (const [label, make, skip] of implementations) {
  test(`${label}: every channel by the install is kept as such; by the owner, or channels picked, it isn't`, { skip }, async () => {
    const d = make();
    const k = ++n;
    const [bot, guild] = [`echo${k}${label[0]}`, `1000000000008${String(k).padStart(4, "0")}${label === "memory" ? 1 : 2}`];
    await d.upsertBot({ id: bot, name: bot });
    await d.bind(bot, guild, ALL_CHANNELS, { auto: true });
    assert.deepEqual(await d.binding(bot, guild), { channels: [], all: true, auto: true });
    assert.deepEqual((await d.guildBots(guild)).map((b) => [b.bot.id, b.all, b.auto]), [[bot, true, true]]);
    // Still every channel for what isn't a channel's messages: the host lets it post, its commands are there.
    assert.deepEqual(await d.allChannelGuilds(bot), [guild]);
    // All channels picked by the owner: not the install's anymore.
    await d.bind(bot, guild, ALL_CHANNELS);
    assert.deepEqual(await d.binding(bot, guild), { channels: [], all: true });
    assert.equal((await d.guildBots(guild))[0]!.auto, undefined);
    // `auto` means nothing with channels.
    await d.bind(bot, guild, ALL_CHANNELS, { auto: true });
    await d.bind(bot, guild, [GENERAL], { auto: true });
    assert.deepEqual(await d.binding(bot, guild), { channels: [GENERAL], all: false });
    await d.unbind(bot, guild);
  });
}

test("shared app: a bot in every channel by the install gets no messages, reactions or edits there, addressed or not; its member events go on", async () => {
  const d = new MemoryBotDirectory();
  await d.upsertBot({ id: "echo1", name: "echo" });
  await d.upsertBot({ id: "dice1", name: "dice", prefix: "d!" });
  await d.bind("echo1", GUILD, ALL_CHANNELS, { auto: true });
  await d.bind("dice1", GUILD, [GAMES]);
  await d.setManifest("echo1", { reactions: true, edits: true, members: true, listen: true });
  // A later version with every channel handler.
  d.setHandlers("echo1", ["message", "reaction", "messageEdited", "messageDeleted", "speech", "command", "member"]);
  const bots = async (raw: RawMessage) => (await routeMessage(d, APP_USER, raw)).map((e) => e.bot).sort();
  assert.deepEqual(await bots(message(GENERAL)), []);
  assert.deepEqual(await bots(message(GAMES)), ["dice1"]);
  // Named: still not its. A bare @mention is the other bot's, the only one there that hears messages.
  assert.deepEqual(await bots(message(GENERAL, "echo, hello")), []);
  assert.deepEqual(await bots(message(GENERAL, `<@${APP_USER}> hi`, { mentions: [{ id: APP_USER, username: "camel" }] })), ["dice1"]);
  // Reactions, on anyone's message or its own, and edits: none.
  assert.deepEqual(await routeReaction(d, APP_USER, "add", reaction(GENERAL)), []);
  const own = snowflake();
  await d.recordSent("echo1", GENERAL, own);
  assert.deepEqual(await routeReaction(d, APP_USER, "add", reaction(GENERAL, own)), []);
  assert.deepEqual(await routeMessageChange(d, APP_USER, "MESSAGE_UPDATE", edit(GENERAL)), []);
  // Server-wide: someone joining the server still reaches it.
  assert.deepEqual((await routeMember(d, APP_USER, "join", { guild_id: GUILD, user: { id: "300000000000000002", username: "bo" } })).map((e) => e.bot), ["echo1"]);

  // Its owner picks a channel: that one only. All channels by hand: every one.
  await d.bind("echo1", GUILD, [GENERAL]);
  assert.deepEqual(await bots(message(GENERAL)), ["echo1"]);
  assert.deepEqual(await bots(message(GAMES)), ["dice1"]);
  await d.bind("echo1", GUILD, ALL_CHANNELS);
  assert.deepEqual(await bots(message(GAMES)), ["dice1", "echo1"]);
  assert.deepEqual((await routeReaction(d, APP_USER, "add", reaction(GAMES))).map((e) => e.bot), ["echo1"]);
  assert.deepEqual((await routeMessageChange(d, APP_USER, "MESSAGE_UPDATE", edit(GAMES))).map((e) => e.bot), ["echo1"]);
});

test("own app: its bot in every channel by the install gets no messages (mentions included), reactions or edits; member events go on", async () => {
  const d = new MemoryBotDirectory();
  await d.createBot({ id: "pebble2", name: "pebble", app: OWN_APP });
  await d.bind("pebble2", GUILD, ALL_CHANNELS, { auto: true });
  await d.setManifest("pebble2", { reactions: true, edits: true, members: true, listen: true });
  const bot = (await d.bot("pebble2"))!;
  assert.deepEqual(await routeAppMessage(d, bot, OWN_USER, message(GENERAL)), []);
  assert.deepEqual(await routeAppMessage(d, bot, OWN_USER, message(GENERAL, `<@${OWN_USER}> hi`, { mentions: [{ id: OWN_USER, username: "pebble" }] })), []);
  assert.deepEqual(await routeAppReaction(d, bot, OWN_USER, "add", { ...reaction(GENERAL), message_author_id: OWN_USER }), []);
  assert.deepEqual(await routeAppMessageChange(d, bot, OWN_USER, "MESSAGE_UPDATE", edit(GENERAL)), []);
  assert.equal((await routeAppMember(d, bot, OWN_USER, "join", { guild_id: GUILD, user: { id: "300000000000000002", username: "bo" } })).length, 1);
  // All channels by hand: it hears them.
  await d.bind("pebble2", GUILD, ALL_CHANNELS);
  assert.equal((await routeAppMessage(d, bot, OWN_USER, message(GENERAL))).length, 1);
  assert.equal((await routeAppReaction(d, bot, OWN_USER, "add", reaction(GENERAL))).length, 1);
});
