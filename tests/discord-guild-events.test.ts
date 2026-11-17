// Reactions and members joining and leaving (src/discord/guild-events.ts, gateway.ts): which bots hear them (their
// manifest asks; bound to the channel, or the message is theirs; never a bot's or the app's own reaction), their
// inbox keys (the same on a resumed session's replay), and the intents each gateway asks for.
import { test } from "node:test";
import { choseForDm } from "../src/discord/camel-app-rules.ts";
import assert from "node:assert/strict";
import type { BotEvent, BotManifest } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { Intents } from "../src/discord/api.ts";
import { AppFlags, appIntents, sharedIntents } from "../src/discord/apps.ts";
import { dispatchKey, gatewayHandler } from "../src/discord/gateway.ts";
import { emojiText, routeAppMember, routeAppReaction, routeMember, routeReaction, type RawMemberEvent, type RawReaction } from "../src/discord/guild-events.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { guildMember } from "../src/discord/manage.ts";

const APP_USER = "500000000000000009";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const BOUND = "200000000000000001";
const ELSEWHERE = "200000000000000002";
const THREAD = "200000000000000003";
const ANA = "300000000000000001";
const OWN_APP_USER = "600000000000000009";

const listening: BotManifest = { reactions: true, members: true };
const directory = new MemoryBotDirectory();
for (const [id, name] of [["ticket1", "ticket"], ["rex1", "rex"], ["mochi1", "mochi"]] as const) await directory.upsertBot({ id, name });
await directory.bind("ticket1", GUILD, [BOUND]);
await directory.bind("rex1", GUILD, [ELSEWHERE]);
await directory.bind("mochi1", GUILD, [BOUND]);
await directory.setManifest("ticket1", listening);
await directory.setManifest("rex1", listening);
// mochi asks for neither: it hears nothing of either.
await directory.setManifest("mochi1", {});
const threads = new ThreadMap();
threads.observe("THREAD_CREATE", { id: THREAD, type: 11, guild_id: GUILD, parent_id: BOUND });

const reaction = (fields: Partial<RawReaction> = {}): RawReaction => ({
  user_id: ANA, channel_id: BOUND, message_id: "900000000000000001", guild_id: GUILD, emoji: { id: null, name: "✅" },
  member: { user: { id: ANA, username: "ana", global_name: "Ana" }, nick: null }, ...fields,
});
const member = (fields: Partial<RawMemberEvent> = {}): RawMemberEvent => ({ guild_id: GUILD, user: { id: ANA, username: "ana", global_name: "Ana" }, joined_at: "2026-10-10T12:00:00.000Z", ...fields });

test("a reaction reaches the bots that ask for reactions in its channel (a thread's too), and the bot whose message it is", async t => {
  const events = await routeReaction(directory, APP_USER, "add", reaction(), threads);
  assert.deepEqual(events.map(e => [e.bot, e.action, e.emoji, e.user.name, e.channel, e.message.id]), [["ticket1", "add", "✅", "Ana", BOUND, "900000000000000001"]]);
  assert.deepEqual((await routeReaction(directory, APP_USER, "add", reaction({ channel_id: THREAD }), threads)).map(e => e.bot), ["ticket1"]);
  // rex's message in a channel it isn't bound to (one it made, say): rex hears it, and ticket doesn't.
  await directory.recordSent("rex1", "200000000000000099", "900000000000000002");
  const own = reaction({ channel_id: "200000000000000099", message_id: "900000000000000002", message_author_id: APP_USER });
  assert.deepEqual((await routeReaction(directory, APP_USER, "add", own, threads)).map(e => e.bot), ["rex1"]);
  assert.deepEqual(events.filter(choseForDm), []);
  assert.deepEqual((await routeReaction(directory, APP_USER, "add", own, threads)).filter(choseForDm).map(e => e.bot), ["rex1"]);
  // Even when every listening bot is bound here the ledger identifies whose post it is.
  const all = new MemoryBotDirectory();
  for (const id of ["alpha", "bravo"]) {
    await all.upsertBot({ id, name: id });
    await all.setManifest(id, { reactions: true });
    await all.bind(id, GUILD, [BOUND]);
  }
  const bound = reaction();
  await all.recordSent("bravo", BOUND, bound.message_id);
  assert.deepEqual((await routeReaction(all, APP_USER, "add", bound)).filter(choseForDm).map(e => e.bot), ["bravo"]);
  assert.deepEqual((await routeReaction(all, APP_USER, "remove", bound)).filter(choseForDm), []);
  // A removal doesn't say who by name or who wrote the message: the ledger does.
  const removed = await routeReaction(directory, APP_USER, "remove", { ...own, member: undefined, message_author_id: undefined }, threads);
  assert.deepEqual(removed.map(e => [e.bot, e.action, e.user]), [["rex1", "remove", { id: ANA, name: "" }]]);
  // A supplied non-app author, including a persona webhook, routes by channel without a message lookup.
  const reads = t.mock.method(directory, "sentBy");
  await directory.recordSent("rex1", own.channel_id, "900000000000000003");
  const persona = { ...own, message_id: "900000000000000003", message_author_id: "500000000000000077" };
  assert.deepEqual(await routeReaction(directory, APP_USER, "add", persona, threads), []);
  const other = await routeReaction(directory, APP_USER, "add", reaction({ message_author_id: ANA }), threads);
  assert.deepEqual(other.map(e => e.bot), ["ticket1"]);
  assert.deepEqual(other.filter(choseForDm), []);
  assert.equal(reads.mock.callCount(), 0);
});

test("reactions by the app (a bot's own react) or by other bots, in DMs, or where no bot asks, reach nobody", async () => {
  assert.deepEqual(await routeReaction(directory, APP_USER, "add", reaction({ user_id: APP_USER })), []);
  assert.deepEqual(await routeReaction(directory, APP_USER, "add", reaction({ member: { user: { id: "300000000000000077", username: "bot", bot: true } }, user_id: "300000000000000077" })), []);
  assert.deepEqual(await routeReaction(directory, APP_USER, "add", reaction({ guild_id: undefined })), []);
  assert.deepEqual(await routeReaction(directory, APP_USER, "add", reaction({ guild_id: OTHER_GUILD })), []);
});

test("a custom emoji reads as ctx.discord.react takes it", () => {
  assert.equal(emojiText({ id: null, name: "👍" }), "👍");
  assert.equal(emojiText({ id: "800000000000000001", name: "party" }), "<:party:800000000000000001>");
  assert.equal(emojiText({ id: "800000000000000001", name: "party", animated: true }), "<a:party:800000000000000001>");
  assert.equal(emojiText({ id: "800000000000000001", name: null }), "<:emoji:800000000000000001>");
});

test("a member joining or leaving reaches the bots in that server that ask for members; never the app itself", async () => {
  const joined = await routeMember(directory, APP_USER, "join", member());
  assert.deepEqual(joined.map(e => [e.bot, e.action, e.guild, e.channel, e.user, e.member]), [
    ["ticket1", "join", GUILD, null, { id: ANA, bot: false, name: "Ana", avatar: "https://cdn.discordapp.com/embed/avatars/0.png" }, { bot: false, joinedAt: Date.parse("2026-10-10T12:00:00.000Z") }],
    ["rex1", "join", GUILD, null, { id: ANA, bot: false, name: "Ana", avatar: "https://cdn.discordapp.com/embed/avatars/0.png" }, { bot: false, joinedAt: Date.parse("2026-10-10T12:00:00.000Z") }],
  ]);
  const left = await routeMember(directory, APP_USER, "leave", { guild_id: GUILD, user: { id: "300000000000000002", username: "bo", bot: true } });
  assert.deepEqual(left.map(e => [e.action, e.member]).at(0), ["leave", { bot: true }]);
  assert.deepEqual(await routeMember(directory, APP_USER, "join", member({ user: { id: APP_USER, username: "camel", bot: true } })), []);
  assert.deepEqual(await routeMember(directory, APP_USER, "join", member({ guild_id: OTHER_GUILD })), []);
});

test("a member's server tag (Discord's primary guild) is on event.user while their profile shows it, with its badge", async () => {
  const tagged = { id: ANA, username: "ana", global_name: "Ana", primary_guild: { identity_guild_id: OTHER_GUILD, identity_enabled: true, tag: "CAML", badge: "abc123" } };
  const [joined] = await routeMember(directory, APP_USER, "join", member({ user: tagged }));
  assert.deepEqual(joined!.user.serverTag, { text: "CAML", guild: OTHER_GUILD, badge: `https://cdn.discordapp.com/guild-tag-badges/${OTHER_GUILD}/abc123.png?size=64` });
  // And on a member fetchMember and listMembers give.
  assert.equal(guildMember({ user: tagged, roles: [] }, GUILD).serverTag?.text, "CAML");
  // Hidden (identity_enabled false or null), cleared, or absent: none.
  for (const primary_guild of [{ ...tagged.primary_guild, identity_enabled: false }, { ...tagged.primary_guild, identity_enabled: null }, { identity_guild_id: null, identity_enabled: null, tag: null, badge: null }, null]) {
    const [event] = await routeMember(directory, APP_USER, "join", member({ user: { ...tagged, primary_guild } }));
    assert.equal("serverTag" in event!.user, false);
  }
});

test("an own app's bot: its reactions where it is bound and on its own messages, and its servers' members, when its manifest asks", async () => {
  const own = new MemoryBotDirectory();
  await own.createBot({ id: "pebble1", name: "pebble", app: "600000000000000001" });
  await own.bind("pebble1", GUILD, [BOUND]);
  const bot = (await own.bot("pebble1"))!;
  assert.deepEqual(await routeAppReaction(own, bot, OWN_APP_USER, "add", reaction()), [], "no manifest yet");
  await own.setManifest("pebble1", listening);
  assert.equal((await routeAppReaction(own, bot, OWN_APP_USER, "add", reaction())).length, 1);
  assert.equal((await routeAppReaction(own, bot, OWN_APP_USER, "add", reaction({ channel_id: ELSEWHERE, message_author_id: OWN_APP_USER }))).length, 1, "its own message");
  assert.equal((await routeAppReaction(own, bot, OWN_APP_USER, "add", reaction({ channel_id: ELSEWHERE, message_author_id: ANA }))).length, 0);
  assert.equal((await routeAppReaction(own, bot, OWN_APP_USER, "add", reaction({ user_id: OWN_APP_USER }))).length, 0, "its own reaction");
  assert.equal((await routeAppReaction(own, bot, OWN_APP_USER, "add", reaction({ guild_id: OTHER_GUILD }))).length, 0, "a server it isn't in");
  assert.deepEqual((await routeAppMember(own, bot, OWN_APP_USER, "join", member())).map(e => [e.bot, e.action]), [["pebble1", "join"]]);
  assert.deepEqual(await routeAppMember(own, bot, OWN_APP_USER, "join", member({ guild_id: OTHER_GUILD })), []);
});

test("the gateway handler puts reactions and members in the inbox under their session and sequence: a replay is the same key", async () => {
  const submitted: Array<[string, BotEvent[]]> = [];
  const handle = gatewayHandler({ directory, threads, self: async () => APP_USER, dispatch: () => {}, inbox: async (key, events) => { submitted.push([key, events]); } });
  await handle("MESSAGE_REACTION_ADD", reaction(), 0, { session: "s1", seq: 41 });
  await handle("MESSAGE_REACTION_ADD", reaction(), 0, { session: "s1", seq: 41 });
  await handle("GUILD_MEMBER_ADD", member(), 0, { session: "s1", seq: 42 });
  await handle("GUILD_MEMBER_REMOVE", member({ guild_id: OTHER_GUILD }), 0, { session: "s1", seq: 43 });
  assert.deepEqual(submitted.map(([key, events]) => [key, events.map(e => `${e.bot} ${e.kind}`)]), [
    ["MESSAGE_REACTION_ADD:s1:41", ["ticket1 reaction"]],
    ["MESSAGE_REACTION_ADD:s1:41", ["ticket1 reaction"]],
    ["GUILD_MEMBER_ADD:s1:42", ["ticket1 member", "rex1 member"]],
  ]);
  assert.match(dispatchKey("GUILD_MEMBER_ADD"), /^GUILD_MEMBER_ADD:[0-9a-f-]{36}$/);
});

test("intents: reactions, voice states and audit log entries always (none privileged); Server Members only when the app's flags say Discord allows it", () => {
  const base = Intents.GUILDS | Intents.GUILD_MESSAGES | Intents.DIRECT_MESSAGES | Intents.GUILD_MESSAGE_REACTIONS | Intents.GUILD_VOICE_STATES | Intents.GUILD_MODERATION;
  // The privileged intents (Server Members, Presence, Message Content) are no more than before: Message Content as it was, Server Members by the flags.
  const PRIVILEGED = Intents.GUILD_MEMBERS | (1 << 8) | Intents.MESSAGE_CONTENT;
  assert.equal(sharedIntents(AppFlags.GATEWAY_MESSAGE_CONTENT) & PRIVILEGED, Intents.MESSAGE_CONTENT);
  assert.equal(sharedIntents(AppFlags.GATEWAY_MESSAGE_CONTENT) & (Intents.GUILD_VOICE_STATES | Intents.GUILD_MODERATION), Intents.GUILD_VOICE_STATES | Intents.GUILD_MODERATION);
  assert.equal(appIntents(0) & PRIVILEGED, 0);
  assert.equal(appIntents(0), base);
  assert.equal(appIntents(AppFlags.GATEWAY_GUILD_MEMBERS_LIMITED), base | Intents.GUILD_MEMBERS);
  assert.equal(appIntents(AppFlags.GATEWAY_GUILD_MEMBERS | AppFlags.GATEWAY_MESSAGE_CONTENT), base | Intents.GUILD_MEMBERS | Intents.MESSAGE_CONTENT);
  assert.equal(sharedIntents(0) & Intents.GUILD_MEMBERS, 0);
  assert.ok(sharedIntents(0) & Intents.GUILD_MESSAGE_REACTIONS);
  assert.ok(sharedIntents(AppFlags.GATEWAY_GUILD_MEMBERS) & Intents.GUILD_MEMBERS);
});
