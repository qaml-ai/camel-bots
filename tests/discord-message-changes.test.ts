// Messages edited and deleted (src/discord/guild-events.ts, gateway.ts): which bots hear them (`edits` in their
// manifest; bound to the channel, or its thread's parent), what they carry (an edit its new text, a delete its ids:
// nothing keeps messages), what never arrives (bots' and webhooks' edits, updates that aren't edits), and their inbox keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { avatarUrl } from "../src/discord/api.ts";
import type { BotEvent, BotManifest, MessageDeletedEvent, MessageEditedEvent } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { gatewayHandler } from "../src/discord/gateway.ts";
import { EDIT_FRESH_MS, routeAppMessageChange, routeMessageChange, type RawMessageUpdate } from "../src/discord/guild-events.ts";
import { ThreadMap } from "../src/discord/threads.ts";

const APP_USER = "500000000000000009";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const BOUND = "200000000000000001";
const ELSEWHERE = "200000000000000002";
const THREAD = "200000000000000003";
const ANA = "300000000000000001";
const OWN_APP_USER = "600000000000000009";

const hearing: BotManifest = { edits: true };
const directory = new MemoryBotDirectory();
for (const [id, name] of [["log1", "log"], ["rex1", "rex"], ["mochi1", "mochi"]] as const) await directory.upsertBot({ id, name });
await directory.bind("log1", GUILD, [BOUND]);
await directory.bind("rex1", GUILD, [ELSEWHERE]);
await directory.bind("mochi1", GUILD, [BOUND]);
await directory.setManifest("log1", hearing);
await directory.setManifest("rex1", hearing);
// mochi doesn't ask: it hears no edits or deletes.
await directory.setManifest("mochi1", { history: true, messages: true });
const threads = new ThreadMap();
threads.observe("THREAD_CREATE", { id: THREAD, type: 11, guild_id: GUILD, parent_id: BOUND });

const edit = (fields: Partial<RawMessageUpdate> = {}): RawMessageUpdate => ({
  id: "900000000000000001", channel_id: BOUND, guild_id: GUILD, content: "fixed typo", edited_timestamp: new Date().toISOString(),
  author: { id: ANA, username: "ana", global_name: "Ana" }, member: { nick: "Ana B" },
  attachments: [{ id: "800000000000000001", filename: "a.png", url: "https://cdn.discordapp.com/a.png", content_type: "image/png", size: 10 }], ...fields,
});

test("an edit reaches the bots with `edits` bound to its channel (a thread's too): its new text, who, when", async () => {
  const [event, ...more] = await routeMessageChange(directory, APP_USER, "MESSAGE_UPDATE", edit(), threads) as MessageEditedEvent[];
  assert.equal(more.length, 0);
  assert.deepEqual([event!.kind, event!.bot, event!.guild, event!.channel, event!.user], ["messageEdited", "log1", GUILD, BOUND, { id: ANA, bot: false, name: "Ana B", avatar: avatarUrl({ id: ANA }) }]);
  assert.equal(event!.message.content, "fixed typo");
  assert.equal(event!.message.attachments?.[0]?.name, "a.png");
  assert.ok(Math.abs(event!.message.editedAt - Date.now()) < 5_000);
  assert.deepEqual((await routeMessageChange(directory, APP_USER, "MESSAGE_UPDATE", edit({ channel_id: THREAD }), threads)).map(e => e.bot), ["log1"]);
  assert.deepEqual((await routeMessageChange(directory, APP_USER, "MESSAGE_UPDATE", edit({ channel_id: ELSEWHERE }), threads)).map(e => e.bot), ["rex1"]);
});

test("bots' and webhooks' edits, the app's own, updates that aren't edits, DMs and other channels reach nobody", async () => {
  const none = async (raw: RawMessageUpdate) => assert.deepEqual(await routeMessageChange(directory, APP_USER, "MESSAGE_UPDATE", raw, threads), []);
  await none(edit({ author: { id: "300000000000000077", username: "other", bot: true } }));
  await none(edit({ author: { id: APP_USER, username: "camel" } }));
  await none(edit({ webhook_id: "700000000000000001" }));
  // An embed unfolding has no edit time; a pin keeps the old one.
  await none(edit({ edited_timestamp: null }));
  await none(edit({ edited_timestamp: new Date(Date.now() - EDIT_FRESH_MS - 60_000).toISOString() }));
  // A partial update without its author.
  await none({ id: "900000000000000001", channel_id: BOUND, guild_id: GUILD });
  await none(edit({ guild_id: undefined }));
  await none(edit({ channel_id: "200000000000000098" }));
});

test("a delete carries its ids only: one, or a bulk delete's in one event", async () => {
  const [one] = await routeMessageChange(directory, APP_USER, "MESSAGE_DELETE", { id: "900000000000000002", channel_id: BOUND, guild_id: GUILD }, threads) as MessageDeletedEvent[];
  assert.deepEqual(one, { kind: "messageDeleted", bot: "log1", guild: GUILD, channel: BOUND, user: null, at: one!.at, messages: ["900000000000000002"] });
  const bulk = await routeMessageChange(directory, APP_USER, "MESSAGE_DELETE_BULK", { ids: ["900000000000000003", "900000000000000004"], channel_id: THREAD, guild_id: GUILD }, threads) as MessageDeletedEvent[];
  assert.deepEqual(bulk.map(e => [e.bot, e.messages]), [["log1", ["900000000000000003", "900000000000000004"]]]);
  assert.deepEqual(await routeMessageChange(directory, APP_USER, "MESSAGE_DELETE", { id: "900000000000000002", channel_id: BOUND }, threads), [], "a DM's");
});

test("an own app's bot hears edits and deletes where it is bound, when its manifest asks", async () => {
  const own = new MemoryBotDirectory();
  await own.createBot({ id: "pebble1", name: "pebble", app: "600000000000000001" });
  await own.bind("pebble1", GUILD, [BOUND]);
  const bot = (await own.bot("pebble1"))!;
  assert.deepEqual(await routeAppMessageChange(own, bot, OWN_APP_USER, "MESSAGE_UPDATE", edit()), [], "no manifest yet");
  await own.setManifest("pebble1", hearing);
  assert.deepEqual((await routeAppMessageChange(own, bot, OWN_APP_USER, "MESSAGE_UPDATE", edit())).map(e => e.kind), ["messageEdited"]);
  assert.deepEqual((await routeAppMessageChange(own, bot, OWN_APP_USER, "MESSAGE_DELETE", { id: "900000000000000002", channel_id: THREAD, guild_id: GUILD }, threads)).map(e => e.kind), ["messageDeleted"]);
  assert.deepEqual(await routeAppMessageChange(own, bot, OWN_APP_USER, "MESSAGE_UPDATE", edit({ author: { id: OWN_APP_USER, username: "pebble", bot: true } })), [], "its own edit");
  assert.deepEqual(await routeAppMessageChange(own, bot, OWN_APP_USER, "MESSAGE_UPDATE", edit({ channel_id: ELSEWHERE })), []);
  assert.deepEqual(await routeAppMessageChange(own, bot, OWN_APP_USER, "MESSAGE_DELETE", { id: "900000000000000002", channel_id: BOUND, guild_id: OTHER_GUILD }), []);
});

test("the gateway handler puts edits and deletes in the inbox under their session and sequence", async () => {
  const submitted: Array<[string, BotEvent[]]> = [];
  const handle = gatewayHandler({ directory, threads, self: async () => APP_USER, dispatch: () => {}, inbox: async (key, events) => { submitted.push([key, events]); } });
  await handle("MESSAGE_UPDATE", edit(), 0, { session: "s1", seq: 7 });
  await handle("MESSAGE_DELETE", { id: "900000000000000002", channel_id: BOUND, guild_id: GUILD }, 0, { session: "s1", seq: 8 });
  await handle("MESSAGE_DELETE_BULK", { ids: ["900000000000000003"], channel_id: ELSEWHERE, guild_id: GUILD }, 0, { session: "s1", seq: 9 });
  // An embed unfolding: nothing written.
  await handle("MESSAGE_UPDATE", edit({ edited_timestamp: null }), 0, { session: "s1", seq: 10 });
  assert.deepEqual(submitted.map(([key, events]) => [key, events.map(e => `${e.bot} ${e.kind}`)]), [
    ["MESSAGE_UPDATE:s1:7", ["log1 messageEdited"]],
    ["MESSAGE_DELETE:s1:8", ["log1 messageDeleted"]],
    ["MESSAGE_DELETE_BULK:s1:9", ["rex1 messageDeleted"]],
  ]);
});
