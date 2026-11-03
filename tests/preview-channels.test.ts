// A preview's threads, channels, history, moderation and roles (src/app/preview.ts): checked as the live host checks
// them, described in the test channel, never done; fetchMessages reads the test channel's own messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { MemberEvent, MessageEvent } from "../src/types.ts";
import { HostError } from "../src/discord/manage.ts";
import { PREVIEW_ROLES, RecordingDiscordHost, plainChannelMentions, copyNames, previewMessages, type PreviewAction } from "../src/app/preview.ts";
import type { PreviewServerState, PreviewServerWrites } from "../src/app/preview-server.ts";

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
  const log = await host.send(LOGS, "log");
  await host.edit(LOGS, log.id, "log, edited");
  await host.react(LOGS, log.id, "👍");
  await host.delete(LOGS, log.id);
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
  await assert.rejects(plain.setPermissions(TRY, { role: PREVIEW_ROLES[1]!.id }, { deny: ["send"] }), refused(/setPermissions takes a channel the bot made .* needs `manageChannels: true`/));
  await assert.rejects(plain.deleteChannel(TRY), refused(/deleteChannel takes a channel the bot made .* needs `manageChannels: true`/));
  const made = await plain.createChannel({ name: "ticket" });
  await assert.rejects(plain.setPermissions(made.id, { role: "100000000000000000" }, { deny: ["send"] }), refused(/@everyone's permissions are the server's/));
  await plain.lockChannel(made.id);
  await plain.editChannel(made.id, { topic: "open" });
  await assert.rejects(host.editChannel(TRY, { slowmode: -1 }), refused(/slowmode must be/));
});

test("a preview deletes anyone's messages in the test channel, describes DMs and nicknames, as the live host checks them", async () => {
  const host = new RecordingDiscordHost(event, { manifest: { messages: true, moderation: true }, labels });
  await host.deleteMessage(TRY, "900000000000000001", { reason: "spam" });
  const fresh = [1n, 2n].map(n => String(((BigInt(Date.now()) - 1420070400000n) << 22n) + n));
  await host.deleteMessages(GENERAL, fresh, {});
  const dm = await host.dm("200000000000000101", { content: "You were warned." });
  await host.setNickname("100000000000000000", "200000000000000101", "calm", { reason: "rude" });
  await host.setNickname("100000000000000000", "200000000000000101", null, {});
  assert.deepEqual(host.actions.map(action => action.type === "discord" ? action.note.replace(" (a preview changes nothing in Discord)", "") : [action.type, "channel" in action ? action.channel : null, "messageId" in action ? action.messageId : null]), [
    ["delete", TRY, "900000000000000001"],
    ["delete", GENERAL, fresh[0]],
    ["delete", GENERAL, fresh[1]],
    "Sent Alex a DM: “You were warned.”",
    "Renamed Alex “calm” (reason: rude)",
    "Reset Alex's nickname",
  ]);
  assert.match(dm.id, /^\d{17,20}$/);
  await assert.rejects(new RecordingDiscordHost(event).deleteMessage(TRY, "900000000000000001", {}), refused(/deleteMessage needs `messages: true`/));
  await assert.rejects(new RecordingDiscordHost(event).dm("200000000000000101", "hi"), refused(/dm needs `messages: true`/));
  await assert.rejects(new RecordingDiscordHost(event, { manifest: { messages: true } }).setNickname("100000000000000000", "200000000000000101", "x", {}), refused(/setNickname needs `moderation: true`/));
  await assert.rejects(host.deleteMessages(TRY, [], {}), refused(/non-empty array/));
  await assert.rejects(host.setNickname("100000000000000000", "200000000000000101", "x".repeat(40), {}), refused(/32 characters/));
  // `messages` changes nothing for ctx.discord.delete: still the bot's own only, while deleteMessage takes the person's.
  await assert.rejects(host.delete(TRY, event.message.id), refused(/^a bot can only delete its own messages$/));
  await host.deleteMessage(TRY, event.message.id, {});
  assert.deepEqual(host.actions.at(-1), { type: "delete", channel: TRY, messageId: event.message.id });
});

test("a preview keeps layout attachments when editing its own message", async () => {
  const host = new RecordingDiscordHost(event, { labels });
  const { id } = await host.send(TRY, { layout: [{ type: "gallery", items: [{ url: "attachment://cat.png" }] }], files: [{ name: "cat.png", data: new Uint8Array([137, 80, 78, 71]) }] });
  const layout = [{ type: "gallery" as const, items: [{ url: "attachment://cat.png", description: "Kept" }] }];
  await host.edit(TRY, id, { layout });
  assert.deepEqual((host.actions.at(-1) as Extract<PreviewAction, { type: "edit" }>).message.layout, layout);
  await assert.rejects(host.send(TRY, { layout }), refused(/names no file/));
});

test("a preview edits and deletes only the bot's own messages, refusing anyone else's with the live host's error", async () => {
  const earlier = "900000000000000050";
  const host = new RecordingDiscordHost(event, { labels, sent: async id => id === earlier });
  // The person's message (the event's), and one the preview never saw: live, neither is in the bot's ledger.
  await assert.rejects(host.delete(TRY, event.message.id), refused(/^a bot can only delete its own messages$/));
  await assert.rejects(host.delete(TRY, "900000000000000099"), refused(/^a bot can only delete its own messages$/));
  await assert.rejects(host.edit(TRY, event.message.id, "x"), refused(/^a bot can only edit its own messages$/));
  // Its own: this event's reply and send (in their channel), and an earlier run's.
  const reply = await host.reply(event, "hi");
  const sent = await host.send(GENERAL, "there");
  await host.edit(TRY, reply.id!, "hi, edited");
  await assert.rejects(host.delete(TRY, sent.id), refused(/only delete its own messages/));
  await host.delete(GENERAL, sent.id);
  await host.delete(TRY, earlier);
  assert.deepEqual(host.actions.map(action => action.type), ["reply", "send", "edit", "delete", "delete"]);
  // A component's message is the bot's, as live.
  const click = new RecordingDiscordHost({ ...event, kind: "interaction", customId: "close", interaction: { id: "1", token: "preview" }, message: { id: "900000000000000060" } } as never, { labels });
  await click.delete(TRY, "900000000000000060");
  await assert.rejects(click.delete(GENERAL, "900000000000000060"), refused(/only delete its own messages/));
});

test("a preview refuses what live refuses of channels and roles the bot didn't make: the test channels and server roles", async () => {
  const host = new RecordingDiscordHost(event, { manifest: { channels: true, roles: true }, labels });
  await assert.rejects(host.deleteChannel(TRY), refused(/deleteChannel takes a channel the bot made/));
  await assert.rejects(host.setPermissions(GENERAL, { role: PREVIEW_ROLES[1]!.id }, { deny: ["send"] }), refused(/setPermissions takes a channel the bot made/));
  await assert.rejects(host.editThread(TRY, { archived: true }), refused(/editThread takes a thread/));
  await assert.rejects(host.editRole(PREVIEW_ROLES[0]!.id, { name: "Mods" }), refused(/editRole takes a role the bot made/));
  await assert.rejects(host.deleteRole(PREVIEW_ROLES[1]!.id), refused(/deleteRole takes a role the bot made/));
  // Its own, made here (or an id the preview doesn't know, which an earlier run may have made), are as before.
  const made = await host.createChannel({ name: "made" });
  const role = await host.createRole({ name: "Verified" });
  await host.setPermissions(made.id, { role: role.id }, { allow: ["view"] });
  await host.editRole(role.id, { name: "Checked" });
  // Ordered among the roles it made (#302): the one made later moved below; the test server's stay under them.
  const top = await host.createRole({ name: "Gold" });
  await host.editRole(top.id, { position: 1 });
  assert.deepEqual((await host.listRoles(event.guild!)).map(r => r.name), ["Checked", "Gold", "Moderator", "Member", "@everyone"]);
  await host.deleteRole(top.id);
  await host.deleteRole(role.id);
  await host.deleteChannel(made.id);
  await host.deleteChannel("200000000000000301");
  assert.equal(host.actions.length, 10);
  assert.match((host.actions[5] as Extract<PreviewAction, { type: "discord" }>).note, /^Edited role Gold: position 1/);
});

test("a preview edits and deletes the test server's roles with manageRoles, as live; never @everyone", async () => {
  const host = new RecordingDiscordHost(event, { manifest: { manageRoles: true }, labels });
  await host.editRole(PREVIEW_ROLES[0]!.id, { name: "Mods" });
  await host.deleteRole(PREVIEW_ROLES[1]!.id);
  await assert.rejects(host.deleteRole(event.guild!), refused(/@everyone can't be edited or deleted by a bot/));
  assert.deepEqual(host.actions.map(action => (action as Extract<PreviewAction, { type: "discord" }>).note), [
    `Edited role ${PREVIEW_ROLES[0]!.name}: name (a preview changes nothing in Discord)`, `Deleted role ${PREVIEW_ROLES[1]!.name} (a preview changes nothing in Discord)`,
  ]);
  const plain = new RecordingDiscordHost(event, { manifest: { roles: true }, labels });
  await assert.rejects(plain.deleteRole(PREVIEW_ROLES[1]!.id), refused(/any role in its servers needs `manageRoles: true`/));
});

test("a preview's ephemeral reply to a message is a DM to its author, as live, with the warning; never in the channel", async () => {
  const warnings: string[] = [];
  const host = new RecordingDiscordHost(event, { labels, warn: message => warnings.push(message) });
  const { id } = await host.reply(event, { content: "only you", ephemeral: true });
  await host.send(TRY, { content: "psst", ephemeral: true });
  await assert.rejects(host.send(GENERAL, { content: "x", ephemeral: true }), refused(/ephemeral is only/));
  // A button's emoji Discord wouldn't take is left out, as live.
  await host.send(TRY, { content: "pick", components: [{ type: "row", components: [{ type: "button", customId: "a", label: "A", emoji: ":fire:" }] }] });
  assert.match(id!, /^\d{17,20}$/);
  assert.deepEqual(host.actions.map(action => action.type === "discord" ? action.note.replace(" (a preview changes nothing in Discord)", "") : action.type), [
    "Sent Ana a DM instead: ephemeral is only for replies to commands and components: “only you”",
    "Sent Ana a DM instead: ephemeral is only for replies to commands and components: “psst”",
    "send",
  ]);
  assert.deepEqual(warnings, [
    "ctx.reply: ephemeral is only for replies to commands and interactions, so this message went to Ana as a DM instead of the channel",
    "ctx.discord.send: ephemeral is only for replies to commands and interactions, so this message went to Ana as a DM instead of the channel",
    `components[0].components[0].emoji ":fire:" isn't an emoji Discord takes (a unicode emoji or <:name:id>): the button was sent without it`,
  ]);
});

test("a shared-app bot's DMs in a preview keep room for its name line, as live: clipped at 2,000, shortened with the warning; a layout over refused", async () => {
  const warnings: string[] = [];
  const host = new RecordingDiscordHost(event, { manifest: { messages: true }, labels, warn: message => warnings.push(message), dmLine: "-# b1" });
  await host.dm("200000000000000101", "d".repeat(1995));
  await host.reply(event, { content: "e".repeat(1995), ephemeral: true });
  const shortened = 'the DM was shortened to 1994 characters, ending with "…", to fit the line with the bot\'s name ("-# b1") that starts its messages in DMs';
  assert.deepEqual(warnings.filter(warning => warning.startsWith("the DM was")), [shortened, shortened]);
  const texts = Array.from({ length: 40 }, (_, i) => ({ type: "text" as const, content: `${i}` }));
  await assert.rejects(host.dm("200000000000000101", { layout: texts }), refused(/the limit is 39 in a DM/));
  // In the test channel, Discord's own room; and an own app's bot (no line) DMs as written.
  await host.send(TRY, "x".repeat(2000));
  const own: string[] = [];
  await new RecordingDiscordHost(event, { manifest: { messages: true }, labels, warn: message => own.push(message) }).dm("200000000000000101", "d".repeat(2000));
  assert.deepEqual([warnings.length, own], [3, []]);
});

test("a preview reads the test server: its counts, its people (with members), an invite (with invites), its own audit entry (with audit); categories and voice channels are described", async () => {
  const people = [{ id: "200000000000000101", name: "Alex" }, { id: "200000000000000102", name: "Sam" }];
  const host = new RecordingDiscordHost(event, { manifest: { channels: true, members: true, invites: true, audit: true }, labels, people });
  const server = await host.getServer(null);
  assert.deepEqual([server.members, server.owner, server.boosts, server.systemChannel], [3, "300000000000000001", 0, TRY]);
  // Its system channel is the same in an event from #general, and in a member event, which has no channel (#308).
  assert.equal((await new RecordingDiscordHost({ ...event, channel: GENERAL }, { labels, people }).getServer(null)).systemChannel, TRY);
  const joined: MemberEvent = { kind: "member", bot: "b1", guild: event.guild!, channel: null, user: event.user, at: 0, action: "join", member: { bot: false } };
  assert.equal((await new RecordingDiscordHost(joined, { labels, people }).getServer(null)).systemChannel, TRY);
  // In Alex's own event the person still owns it (a bot letting its owner be must not let Alex be), and counts.
  const byAlex: MessageEvent = { ...event, user: { id: "200000000000000101", name: "Alex" } };
  const theirs = await new RecordingDiscordHost(byAlex, { labels, people, owner: event.user.id }).getServer(null);
  assert.deepEqual([theirs.owner, theirs.members], ["300000000000000001", 3]);
  assert.deepEqual((await host.listMembers(null, { limit: 2 })).map(m => m.name), ["Alex", "Sam"]);
  assert.deepEqual((await host.listMembers(null, { after: "200000000000000102" })).map(m => m.name), ["Ana"]);
  assert.equal((await host.listInvites(null))[0]!.inviter, "300000000000000001");
  assert.deepEqual(await host.fetchAuditLog(null, {}), []);
  const none = new RecordingDiscordHost(event, { labels, people });
  await assert.rejects(none.listMembers(null, {}), refused(/listMembers needs `members: true`/));
  await assert.rejects(none.listInvites(null), refused(/listInvites needs `invites: true`/));
  await assert.rejects(none.fetchAuditLog(null, {}), refused(/fetchAuditLog needs `audit: true`/));
  await host.createChannel({ name: "Voice Rooms", type: "category", private: false });
  await host.createChannel({ name: "Chill", type: "voice" });
  assert.deepEqual(host.actions.map(action => (action as Extract<PreviewAction, { type: "discord" }>).note.replace(" (a preview changes nothing in Discord)", "")), [
    "Made a public category Voice Rooms",
    "Made a private voice channel Chill",
  ]);
});

test("a preview's host starts from what earlier runs made (#225) and records what it changes: roles, channels, threads, people's roles", async () => {
  const state: PreviewServerState = { roles: [], channels: [], members: {} };
  const writes: PreviewServerWrites = {
    role: async role => { state.roles = [...state.roles.filter(r => r.id !== role.id), { ...role }]; },
    roleGone: async id => { state.roles = state.roles.filter(r => r.id !== id); },
    channel: async channel => { state.channels.push(channel); },
    channelGone: async id => { state.channels = state.channels.filter(c => c.id !== id); },
    member: async (user, role, has) => { state.members[user] = has ? [...state.members[user] ?? [], role] : (state.members[user] ?? []).filter(r => r !== role); },
  };
  const manifest = { roles: true, channels: true } as const;
  const first = new RecordingDiscordHost(event, { manifest, labels, live: async () => false, server: { state: structuredClone(state), writes } });
  const role = await first.createRole({ name: "Verified" });
  const room = await first.createChannel({ name: "tickets" });
  const thread = await first.createThread(TRY, { name: "Ticket 1" });
  await first.addRole(event.guild!, "200000000000000101", role.id, {});
  await first.addRole(event.guild!, "200000000000000101", PREVIEW_ROLES[0]!.id, {});

  const second = new RecordingDiscordHost(event, { manifest, labels, live: async () => false, server: { state: structuredClone(state), writes } });
  assert.deepEqual((await second.listRoles(event.guild!)).map(r => r.name), ["Verified", "Moderator", "Member", "@everyone"]);
  assert.deepEqual((await second.fetchMember(event.guild!, "200000000000000101")).roles, [role.id, PREVIEW_ROLES[0]!.id]);
  await second.send(room.id, "in the channel it made");
  await second.send(thread.id, "in its thread");
  assert.ok(second.actions.every(action => !("warning" in action)), "no 'isn't added' warning for what it made");
  await second.addMember(thread.id, "200000000000000101");
  assert.match((second.actions.at(-1) as { note: string }).note, /Added Alex to thread “Ticket 1”/);
  await second.editRole(role.id, { name: "Checked" });
  await second.deleteChannel(room.id);

  const third = new RecordingDiscordHost(event, { manifest, labels, server: { state: structuredClone(state), writes } });
  assert.deepEqual((await third.listRoles(event.guild!)).map(r => r.name), ["Checked", "Moderator", "Member", "@everyone"]);
  await assert.rejects(third.deleteChannel(TRY), refused(/deleteChannel takes a channel the bot made/));
  await third.deleteRole(role.id);
  assert.deepEqual((await third.fetchMember(event.guild!, "200000000000000101")).roles, [PREVIEW_ROLES[0]!.id], "a deleted role is no one's");
  assert.deepEqual([state.roles, state.channels.map(c => c.label)], [[], ["thread “Ticket 1”"]]);
});

test("getChannel: the test server's channels as they are (voice ones too), the ones made here, and no invented ones", async () => {
  const LOUNGE = "100000000000000003";
  const voiceLabels = { ...labels, [LOUNGE]: "voice channel Lounge" };
  const host = new RecordingDiscordHost(event, { manifest: { channels: true }, labels: voiceLabels });
  assert.deepEqual(await host.getChannel(LOUNGE), {
    id: LOUNGE, guild: "100000000000000000", name: "Lounge", type: "voice", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [],
  });
  assert.equal((await host.getChannel(GENERAL)).name, "general");
  const stage = await host.createChannel({ name: "Stage", type: "stage" });
  const thread = await host.createThread(TRY, { name: "ticket-1" });
  assert.deepEqual([await host.getChannel(stage.id), await host.getChannel(thread.id)].map(({ name, type }) => ({ name, type })), [
    { name: "Stage", type: "stage" }, { name: "ticket-1", type: "thread" },
  ]);
  // An id that is no channel here (a person's, or made up) is refused as live refuses it.
  await assert.rejects(host.getChannel("200000000000000101"), refused(/that channel doesn't exist/));
  await assert.rejects(host.getChannel("100000000000000999"), refused(/that channel doesn't exist/));
  // A real channel the live bot is added to: a stand-in, with a warning.
  const warnings: string[] = [];
  const live = new RecordingDiscordHost(event, { manifest: { channels: true }, labels, live: async channel => channel === "200000000000000202", warn: message => { warnings.push(message); } });
  assert.equal((await live.getChannel("200000000000000202")).type, "text");
  assert.match(warnings[0]!, /a real channel the live bot is added to/);
  await assert.rejects(live.getChannel("200000000000000203"), refused(/that channel doesn't exist/));
});

test("getChannel: a channel made in an earlier run keeps its kind", async () => {
  const writes: unknown[] = [];
  const sink: PreviewServerWrites = { role: async () => {}, roleGone: async () => {}, channel: async channel => { writes.push(channel); }, channelGone: async () => {}, member: async () => {} };
  const first = new RecordingDiscordHost(event, { manifest: { channels: true }, labels, server: { state: { roles: [], channels: [], members: {} }, writes: sink } });
  const made = await first.createChannel({ name: "Hangout", type: "voice" });
  assert.deepEqual(writes, [{ id: made.id, label: "Hangout", channel: true, type: "voice" }]);
  const state: PreviewServerState = { roles: [], channels: writes as PreviewServerState["channels"], members: {} };
  const later = new RecordingDiscordHost(event, { manifest: { channels: true }, labels, server: { state, writes: sink } });
  assert.deepEqual((({ name, type }) => ({ name, type }))(await later.getChannel(made.id)), { name: "Hangout", type: "voice" });
});

const copiedGuild = "600000000000000000";
const welcome = "600000000000000001";
const music = "600000000000000002";
const copiedRole = "600000000000000011";
const copiedServer: import("../src/app/server-copy.ts").ServerCopy = {
  guild: copiedGuild, readAt: 0, ownerRoles: [], botRole: null,
  server: { id: copiedGuild, name: "Cozy Corner", icon: null, owner: event.user.id, members: 5, online: 3, boosts: 0, level: 0, systemChannel: welcome, createdAt: 0 },
  channels: [
    { id: welcome, guild: copiedGuild, name: "Welcome", type: "text", topic: "Hello", category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [] },
    { id: music, guild: copiedGuild, name: "Music", type: "stage", topic: null, category: null, slowmode: 0, nsfw: false, position: 1, overwrites: [] },
  ],
  roles: [{ id: copiedRole, name: "Helper", color: 0, position: 1, hoist: false, mentionable: true, managed: false, permissions: [] }],
};

test("copied channels keep the live access warning and the refusals for channels the bot did not make", async () => {
  const host = new RecordingDiscordHost({ ...event, guild: copiedGuild }, { copy: copiedServer, labels: { [TRY]: "#try" }, manifest: { channels: true, roles: true }, live: async () => false });
  await host.send(welcome, "hello");
  const sent = host.actions[0];
  assert.ok(sent?.type === "send" && sent.warning?.includes("the live bot isn't added to #Welcome"));
  await host.send(TRY, "a test");
  assert.ok(!("warning" in host.actions[1]!));
  await assert.rejects(host.deleteChannel(welcome), refused(/takes a channel the bot made/));
  await assert.rejects(host.setPermissions(welcome, { user: event.user.id }, { allow: ["view"] }), refused(/takes a channel the bot made/));
  await assert.rejects(host.addMember(welcome, event.user.id), refused(/takes a thread, or a channel the bot made/));
  await assert.rejects(host.removeMember(welcome, event.user.id), refused(/takes a thread, or a channel the bot made/));
  await assert.rejects(host.editThread(welcome, { archived: true }), refused(/takes a thread/));
  const inCopy = new RecordingDiscordHost({ ...event, guild: copiedGuild, channel: welcome }, { copy: copiedServer, live: async () => false });
  await inCopy.send(welcome, "still checked in the event's channel");
  assert.ok(inCopy.actions[0]?.type === "send" && inCopy.actions[0].warning?.includes("isn't added"));
});

test("plainChannelMentions finds names once in order, excluding code, URLs, Discord mentions and colours", () => {
  assert.deepEqual(plainChannelMentions("#roles #welcome #ROLES #café #日本語 #go-live #under_score"), ["roles", "welcome", "café", "日本語", "go-live", "under_score"]);
  assert.deepEqual(plainChannelMentions("`#inline` ```txt\n#fenced\n``` ``#double ` #inside`` #outside"), ["outside"]);
  assert.deepEqual(plainChannelMentions("https://example.com/#url www.example.com/#other <#123> <:emoji:123> <@&123> <@123> #real"), ["real"]);
  assert.deepEqual(plainChannelMentions("C# issue#12 ##x <#word &amp; &#thing @#other /#path x#name #123 #ff0000 #123abc #0f0 #123a #ff0000ff #abc #abcdef"), ["abc", "abcdef"]);
  assert.deepEqual(plainChannelMentions("#first, (#second) and #first. `#unfinished"), ["first", "second"]);
});

test("copied-server #name warnings scan message text, embeds and layouts once per event", async () => {
  const warnings: string[] = [];
  const host = new RecordingDiscordHost(event, { copy: copiedServer, warn: warning => { warnings.push(warning); } });
  await host.send(TRY, "Go to #roles, then #welcome. `#code` https://example.com/#ignored");
  await host.send(TRY, { embeds: [{ title: "#title", description: "#description", fields: [{ name: "#field", value: "#value" }], footer: { text: "#footer" }, ...{ author: { name: "#author" } } }] });
  await host.send(TRY, { layout: [{ type: "container", components: [{ type: "text", content: "#layout" }, { type: "section", text: ["#section", "#WELCOME"], accessory: { type: "thumbnail", url: "https://example.com/p.png" } }] }] });
  await host.send(TRY, "#Roles #welcome #Music");
  assert.deepEqual(warnings, [
    "Says #roles, but Cozy Corner has no #roles channel.",
    `Says #Welcome as plain text: write <#${welcome}> so it links.`,
    "embeds[0].author left out: an embed sets title, description, url, color, fields, footer, image, thumbnail",
    ...["title", "description", "footer", "field", "value", "layout", "section"].map(name => `Says #${name}, but Cozy Corner has no #${name} channel.`),
    `Says #Music as plain text: write <#${music}> so it links.`,
  ]);
  const oldWarnings: string[] = [];
  await new RecordingDiscordHost(event, { warn: warning => { oldWarnings.push(warning); } }).send(TRY, "#roles #welcome");
  assert.deepEqual(oldWarnings, []);
});

test("copyNames gives referenced channels and roles their pills in first appearance order", () => {
  const actions: PreviewAction[] = [
    { type: "send", id: "1", channel: welcome, message: { content: `<@&${copiedRole}> <#${music}> <#${welcome}> <@&${copiedGuild}>` } },
    { type: "edit", channel: music, messageId: "1", message: { embeds: [{ description: `<@&${copiedRole}>` }] } },
    { type: "delete", channel: welcome, messageId: "1" },
    { type: "react", channel: music, messageId: "1", emoji: "✅" },
    { type: "reply", id: "2", channel: music, message: { layout: [{ type: "text", content: `<#${welcome}>` }] } },
    { type: "discord", id: TRY, name: "#try", note: "" },
  ];
  assert.deepEqual(copyNames(copiedServer, actions), [
    { type: "discord", id: welcome, name: "#Welcome", note: "" },
    { type: "discord", id: copiedRole, name: "@Helper", note: "" },
    { type: "discord", id: music, name: "#Music", note: "" },
  ]);
  for (const action of actions.slice(1, 5)) {
    const name = copyNames(copiedServer, [action])[0];
    assert.ok(name?.type === "discord" && "channel" in action && name.id === action.channel);
  }
  assert.deepEqual(copyNames(copiedServer, [{ type: "send", id: "1", channel: TRY, message: { content: "No mentions" } }]), []);
});
