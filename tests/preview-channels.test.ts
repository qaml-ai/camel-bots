// A preview's threads, channels, history, moderation and roles (src/app/preview.ts): checked as the live host checks
// them, described in the test channel, never done; fetchMessages reads the test channel's own messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent } from "../src/types.ts";
import { HostError } from "../src/discord/manage.ts";
import { PREVIEW_ROLES, RecordingDiscordHost, previewMessages, type PreviewAction } from "../src/app/preview.ts";

const TRY = "100000000000000001";
const GENERAL = "100000000000000002";
const event: MessageEvent = {
  kind: "message", bot: "b1", guild: "100000000000000000", channel: TRY, user: { id: "300000000000000001", name: "Ana" }, at: 0,
  message: { id: "900000000000000001", content: "ticket", mentionsBot: true },
};
const labels = { [TRY]: "#try", [GENERAL]: "#general", "200000000000000101": "Alex" };
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);

test("a preview makes no threads or channels: it says what the bot did, with ids it can use, as the live host checks it", async () => {
  const host = new RecordingDiscordHost(event, { manifest: { channels: true }, labels });
  const thread = await host.createThread(TRY, { name: "ticket-1", members: ["300000000000000001", "200000000000000101"] });
  const channel = await host.createChannel({ name: "ticket-1", roles: ["400000000000000001"] });
  await host.addMember(thread.id, "200000000000000101");
  await assert.rejects(host.addMember(channel.id, "200000000000000101"), refused(/a channel's members are set when it is made/));
  await assert.rejects(host.removeMember(TRY, "200000000000000101"), refused(/use a private thread/));
  await host.editThread(thread.id, { archived: true, locked: true });
  await host.deleteChannel(channel.id);
  assert.deepEqual(host.actions.map(action => (action as Extract<PreviewAction, { type: "discord" }>).note.replace(" (a preview changes nothing in Discord)", "")), [
    "Made a private thread “ticket-1” in #try for Ana, Alex",
    "Made a private channel #ticket-1 for role 400000000000000001",
    "Added Alex to thread “ticket-1”",
    "thread “ticket-1”: archived it, locked it",
    "Deleted #ticket-1",
  ]);
  assert.ok(host.actions.every(action => action.type === "discord" && action.note.endsWith("(a preview changes nothing in Discord)")));
  assert.match(thread.id, /^\d{17,20}$/);
  // Its arguments and manifest are checked as live.
  await assert.rejects(host.createChannel({ name: "x", members: Array.from({ length: 26 }, (_, i) => String(300000000000000100n + BigInt(i))) }), refused(/at most 25/));
  await assert.rejects(host.addMember(thread.id, "1"), refused(/user must be a Discord id/));
  await assert.rejects(new RecordingDiscordHost(event).createThread(TRY, { name: "t" }), refused(/createThread needs `channels: true`/));
  await assert.rejects(new RecordingDiscordHost(event, { manifest: { channels: true } }).fetchMessages(TRY, {}), refused(/fetchMessages needs `history: true`/));
});

test("a preview bans, times out and gives roles in no server: it says what the bot did, as the live host checks it", async () => {
  const host = new RecordingDiscordHost(event, { manifest: { moderation: true, roles: true, channels: true }, labels });
  const guild = event.guild!;
  await host.kick(guild, "200000000000000101", { reason: "spam" });
  await host.ban(guild, "200000000000000101", { deleteMessageSeconds: 600 });
  await host.timeout(guild, "200000000000000101", null, {});
  const role = await host.createRole({ name: "Verified", permissions: ["view", "send"] });
  await host.addRole(guild, event.user!.id, role.id, { reason: "verified" });
  await host.removeRole(guild, event.user!.id, PREVIEW_ROLES[0]!.id, {});
  // A channel it made takes members once it has roles.
  const channel = await host.createChannel({ name: "staff" });
  await host.createChannel({ name: "ticket-2", members: [event.user!.id], permissions: [{ user: event.user!.id, allow: ["attach"] }, { role: role.id, allow: ["view"], deny: ["send"] }] });
  await host.addMember(channel.id, "200000000000000101");
  await host.setPermissions(channel.id, { role: role.id }, { allow: ["view"] });
  assert.deepEqual(host.actions.map(action => (action as Extract<PreviewAction, { type: "discord" }>).note.replace(" (a preview changes nothing in Discord)", "")), [
    "Kicked Alex from the server (reason: spam)",
    "Banned Alex from the server, deleting their messages from the last 600 s",
    "Lifted Alex's timeout",
    "Made role Verified (view, send)",
    "Gave role Verified to Ana (reason: verified)",
    "Took role Moderator from Ana",
    "Made a private channel #staff",
    "Made a private channel #ticket-2 for Ana; Ana allowed attach; role Verified allowed view, denied send",
    "Added Alex to #staff",
    "Set role Verified's permissions in #staff: allowed view",
  ]);
  assert.deepEqual((await host.listRoles(guild)).map(r => r.name), ["Verified", "Moderator", "Member", "@everyone"]);
  assert.deepEqual((await host.fetchMember(guild, "200000000000000101")).name, "Alex");
  // Its arguments and manifest are checked as live.
  await assert.rejects(host.ban(guild, "200000000000000101", { deleteMessageSeconds: -1 }), refused(/deleteMessageSeconds/));
  await assert.rejects(host.addRole(guild, event.user!.id, guild, {}), refused(/@everyone/));
  await assert.rejects(host.createChannel({ name: "x", permissions: [{ user: event.user!.id, allow: ["administrator" as "view"] }] }), refused(/allow must be a list of view/));
  await assert.rejects(new RecordingDiscordHost(event, { manifest: { roles: true } }).kick(guild, "200000000000000101", {}), refused(/kick needs `moderation: true`/));
  await assert.rejects(new RecordingDiscordHost(event, { manifest: { channels: true } }).listRoles(guild), refused(/`roles: true` or `moderation: true`/));
});

test("a preview's fetchMessages reads the test channel: people's messages and the bot's, in their channel, paged as Discord pages", async () => {
  const owner = { id: "300000000000000001", name: "Ana" };
  const runs = [
    { request: { kind: "message", content: "hi", messageId: "900000000000000010" }, actions: [{ type: "reply", id: "900000000000000011", message: { content: "hello" } }] as PreviewAction[], at: 1, owner },
    { request: { kind: "message", content: "over here", messageId: "900000000000000020", as: "Alex", channel: "general" }, actions: [] as PreviewAction[], at: 2, owner },
    { request: { kind: "command", command: "close" }, actions: [
      { type: "send", id: "900000000000000031", channel: TRY, message: { content: "closing" } },
      { type: "reply", id: "900000000000000032", message: { content: "only you", ephemeral: true } },
      { type: "discord", note: "Made a thread" },
    ] as PreviewAction[], at: 3, owner },
  ];
  const read = (channel: string, options: { limit: number; before?: string; after?: string }) =>
    previewMessages(runs, channel, { try: TRY, general: GENERAL }, { id: "100000000000000009", name: "mochi" }, { alex: { id: "200000000000000101", name: "Alex" } }, options);
  const all = read(TRY, { limit: 50 });
  assert.deepEqual(all.map(m => [m.id, m.author.name, m.author.bot, m.content]), [
    ["900000000000000010", "Ana", false, "hi"], ["900000000000000011", "mochi", true, "hello"], ["900000000000000031", "mochi", true, "closing"],
  ]);
  assert.deepEqual(read(GENERAL, { limit: 50 }).map(m => [m.author.id, m.content]), [["200000000000000101", "over here"]]);
  assert.deepEqual(read(TRY, { limit: 2 }).map(m => m.content), ["hello", "closing"]);
  assert.deepEqual(read(TRY, { limit: 1, after: "900000000000000010" }).map(m => m.content), ["hello"]);
  assert.deepEqual(read(TRY, { limit: 50, before: "900000000000000031" }).map(m => m.content), ["hi", "hello"]);
  assert.deepEqual(read("900000000000000099", { limit: 50 }), []);
});

test("a preview's send, edit or react in a channel the live bot isn't added to carries a warning; its own channels don't", async () => {
  const LIVE = "200000000000000201";
  const LOGS = "200000000000000202";
  const host = new RecordingDiscordHost(event, { manifest: { channels: true }, labels, live: async channel => channel === LIVE });
  await host.send(TRY, "here");
  await host.send(GENERAL, "test channel's other");
  await host.send(LIVE, "bound live");
  const made = await host.createChannel({ name: "made-here" });
  await host.send(made.id, "made in this preview");
  await host.send(LOGS, "log");
  await host.edit(LOGS, "900000000000000002", "log, edited");
  await host.react(LOGS, "900000000000000002", "👍");
  await host.delete(LOGS, "900000000000000002");
  const warned = host.actions.filter(action => "warning" in action && action.warning);
  assert.deepEqual(warned.map(action => action.type), ["send", "edit", "react", "delete"]);
  assert.ok(warned.every(action => "channel" in action && action.channel === LOGS && /live bot isn't added to channel 200000000000000202/.test((action as { warning: string }).warning)));
  // Without the live check (no bot to ask), nothing is warned.
  const plain = new RecordingDiscordHost(event, { labels });
  await plain.send(LOGS, "log");
  assert.equal("warning" in plain.actions[0]!, false);
});

test("a preview reads, edits, locks, hides, copies and deletes any channel with manageChannels: it says what the bot did", async () => {
  const host = new RecordingDiscordHost(event, { manifest: { manageChannels: true }, labels });
  assert.deepEqual(await host.getChannel(TRY), {
    id: TRY, guild: "100000000000000000", name: "try", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [],
  });
  await host.editChannel(TRY, { slowmode: 30, topic: "be nice" }, { reason: "raid" });
  await host.lockChannel(TRY);
  await host.unhideChannel(GENERAL, { reason: "over" });
  await host.setPermissions(GENERAL, { role: "100000000000000000" }, { deny: ["send"] });
  const copy = await host.cloneChannel(TRY, { reason: "nuke" });
  await host.deleteChannel(TRY, { reason: "nuke" });
  await host.editChannel(copy.id, { name: "try" });
  assert.deepEqual(host.actions.map(action => (action as Extract<PreviewAction, { type: "discord" }>).note.replace(" (a preview changes nothing in Discord)", "")), [
    "#try: set its topic “be nice”, slowmode 30 s (reason: raid)",
    "Locked #try for @everyone",
    "Unhid #general for @everyone (reason: over)",
    "Set @everyone's permissions in #general: denied send",
    "Copied #try as #try, with its settings and permissions (not its messages) (reason: nuke)",
    "Deleted #try (reason: nuke)",
    "#try: renamed it #try",
  ]);
  // Without it, only what the bot made here, and never @everyone's.
  const plain = new RecordingDiscordHost(event, { manifest: { channels: true, roles: true }, labels });
  await assert.rejects(plain.editChannel(TRY, { slowmode: 5 }), refused(/editChannel needs `manageChannels: true`/));
  await assert.rejects(plain.cloneChannel(TRY), refused(/cloneChannel needs `manageChannels: true`/));
  await assert.rejects(plain.setPermissions(TRY, { role: "100000000000000000" }, { deny: ["send"] }), refused(/@everyone's permissions are the server's/));
  const made = await plain.createChannel({ name: "ticket" });
  await plain.lockChannel(made.id);
  await plain.editChannel(made.id, { topic: "open" });
  await assert.rejects(host.editChannel(TRY, { slowmode: -1 }), refused(/slowmode must be/));
});
