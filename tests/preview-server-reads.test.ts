// A preview's reads of the test server's channels and permissions (src/app/preview.ts listChannels, memberPermissions,
// listRoles' permissions): the test server's own, and what the bot made in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent, ScheduleEvent } from "../src/types.ts";
import { COMMAND_PERMISSIONS } from "../src/types.ts";
import { HostError } from "../src/discord/manage.ts";
import { PREVIEW_EVERYONE, PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";
import { pageEvent } from "../src/app/page-calls.ts";

const GUILD = "100000000000000000";
const TRY = "100000000000000001";
const GENERAL = "100000000000000002";
const LOUNGE = "100000000000000003";
const ANA = "300000000000000001";
const ALEX = "200000000000000101";
const MODERATOR = PREVIEW_ROLES[0]!.id;
const event: MessageEvent = {
  kind: "message", bot: "b1", guild: GUILD, channel: TRY, user: { id: ANA, name: "Ana" }, at: 0,
  message: { id: "900000000000000001", content: "check", mentionsBot: true },
};
const labels = { [TRY]: "#try", [GENERAL]: "#general", [LOUNGE]: "voice channel Lounge", [ALEX]: "Alex" };
const people = [{ id: ALEX, name: "Alex" }];
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);

test("preview owner DMs accept an explicit timer guild and enforce the ten-minute cooldown per owner", async t => {
  const timer: ScheduleEvent = { kind: "schedule", bot: "b1", guild: null, channel: null, user: null, name: "card", at: 0, scheduledAt: 0, firedAt: 0 };
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const host = new RecordingDiscordHost(timer, { owner: ANA, labels, people });
  await assert.rejects(host.dm(ANA, "Alert"), refused(/dm needs `messages: true`/));
  await assert.rejects(host.dm(ALEX, "Alert", { guild: GUILD }), refused(/dm needs `messages: true`/));
  await host.dm(ANA, "Alert", { guild: GUILD });
  await assert.rejects(host.dm(ANA, "Again", { guild: GUILD }), refused(/already DMed in the last 10 minutes/));
  t.mock.timers.tick(600_001);
  await host.dm(ANA, "Later", { guild: GUILD });
  assert.equal(host.actions.length, 2);
  const ordinary = new RecordingDiscordHost(timer, { manifest: { messages: true }, owner: ANA, labels, people });
  await ordinary.dm(ANA, "One");
  await ordinary.dm(ANA, "Two");
  const implicit = new RecordingDiscordHost(event, { owner: ANA, labels, people });
  await implicit.dm(ANA, "Event's owner");
  await assert.rejects(implicit.dm(ANA, "Again", { guild: GUILD }), refused(/already DMed in the last 10 minutes/));
});

test("getRole in a preview needs no capability and returns public details or null", async () => {
  const host = new RecordingDiscordHost(event, { labels, people });
  const role = PREVIEW_ROLES[0]!;
  assert.deepEqual(await host.getRole(GUILD, role.id), { id: role.id, name: role.name, mentionable: role.mentionable, managed: false });
  assert.deepEqual(await host.getRole(undefined, role.id), await host.getRole(GUILD, role.id));
  assert.deepEqual(await host.getRole(GUILD, GUILD), { id: GUILD, name: "@everyone", mentionable: false, managed: false });
  assert.equal(await host.getRole(GUILD, "400000000000000099"), null);
  await assert.rejects(host.getRole(GUILD, "bad"), refused(/role must be a Discord id/));
  const withRoles = new RecordingDiscordHost(event, { manifest: { roles: true }, labels, people });
  const made = await withRoles.createRole({ name: "Alerts", mentionable: true });
  assert.deepEqual(await withRoles.getRole(GUILD, made.id), { id: made.id, name: "Alerts", mentionable: true, managed: false });
});

test("a preview lists the test server's channels and those the bot made, as live: needs nothing", async () => {
  const host = new RecordingDiscordHost(event, { manifest: { channels: true }, labels, people });
  await host.createChannel({ name: "Tickets", type: "category" });
  await host.createThread(TRY, { name: "help" });
  const listed = await host.listChannels(null);
  // Its threads aren't channels; text before voice, as Discord lists them.
  assert.deepEqual(listed.map(c => [c.name, c.type]), [["try", "text"], ["general", "text"], ["Lounge", "voice"], ["Tickets", "category"]]);
  assert.equal(listed[0]!.guild, GUILD);
  assert.deepEqual((await new RecordingDiscordHost(event, { labels }).listChannels(GUILD)).map(c => c.name), ["try", "general", "Lounge"]);
});

test("a preview's roles say their permissions; memberPermissions: all for the person (the owner), @everyone's and their roles' for the others", async () => {
  const host = new RecordingDiscordHost(event, { manifest: { roles: true }, labels, people });
  const made = await host.createRole({ name: "Helper", permissions: ["manageMessages"] });
  await host.addRole(GUILD, ALEX, made.id, {});
  const roles = await host.listRoles(GUILD);
  assert.deepEqual(roles.map(r => [r.name, r.permissions]), [
    ["Helper", ["manageMessages"]], ["Moderator", ["manageMessages", "manageNicknames", "kick", "ban", "timeout"]], ["Member", []], ["@everyone", [...PREVIEW_EVERYONE]],
  ]);
  assert.deepEqual(await host.memberPermissions(GUILD, ANA, null), [...COMMAND_PERMISSIONS]);
  assert.deepEqual(await host.memberPermissions(GUILD, ALEX, GENERAL), [...PREVIEW_EVERYONE.slice(0, -1), "manageMessages", "changeNickname"]);
  await host.addRole(GUILD, ALEX, MODERATOR, {});
  assert.ok((await host.memberPermissions(GUILD, ALEX, null)).includes("ban"));
  assert.ok(!(await host.memberPermissions(GUILD, ALEX, null)).includes("administrator"));
  await assert.rejects(host.memberPermissions(GUILD, ALEX, "100000000000000099"), refused(/isn't a channel of the test server/));
  await assert.rejects(new RecordingDiscordHost(event, { labels }).memberPermissions(GUILD, ALEX, null), refused(/memberPermissions needs `roles: true` or `moderation: true`/));
});

test("memberPermissions in a preview's page call: its own caller in its own server with no flag; anyone else, another server or another event as before", async () => {
  const page = (user: { id: string; name: string }, guild = GUILD) => pageEvent(
    { bot: "b1", op: "data", name: "probe_list", args: {}, callId: "preview-page-call-1" },
    { user, rights: "member", guild: { id: guild, name: "Test server" }, surface: "web", preview: true },
  );
  assert.deepEqual(await new RecordingDiscordHost(page({ id: ANA, name: "Ana" }), { labels, people, owner: ANA }).memberPermissions(GUILD, ANA, null), [...COMMAND_PERMISSIONS]);
  const alex = new RecordingDiscordHost(page({ id: ALEX, name: "Alex" }), { labels, people, owner: ANA });
  assert.deepEqual(await alex.memberPermissions(GUILD, ALEX, GENERAL), [...PREVIEW_EVERYONE]);
  const flag = refused(/memberPermissions needs `roles: true` or `moderation: true`/);
  await assert.rejects(alex.memberPermissions(GUILD, ANA, null), flag, "someone else");
  await assert.rejects(alex.memberPermissions("100000000000000009", ALEX, null), flag, "another server");
  await assert.rejects(new RecordingDiscordHost(page({ id: ALEX, name: "Alex" }, "100000000000000009"), { labels, people }).memberPermissions(GUILD, ALEX, null), flag, "a page call for another server");
  await assert.rejects(new RecordingDiscordHost({ ...event, user: { id: ALEX, name: "Alex" } }, { labels, people }).memberPermissions(GUILD, ALEX, null), flag, "a message from the same person");
});

test("memberPermissions, a preview page call's own caller with a channel: none, the call's own (an Activity's) or another, with no flag, as live in a server with no public link", async () => {
  const page = (channel: string | null) => pageEvent(
    { bot: "b1", op: "data", name: "probe_list", args: {}, callId: "preview-page-call-2" },
    { user: { id: ALEX, name: "Alex" }, rights: "member", guild: { id: GUILD, name: "Test server" }, surface: channel ? "activity" : "web", channel, instance: channel ? "activity-1" : null, preview: true },
  );
  for (const call of [null, GENERAL]) {
    const alex = new RecordingDiscordHost(page(call), { labels, people, owner: ANA });
    for (const channel of [null, GENERAL, TRY]) assert.deepEqual(await alex.memberPermissions(GUILD, ALEX, channel), [...PREVIEW_EVERYONE], `call in ${call}, read in ${channel}`);
    await assert.rejects(alex.memberPermissions(GUILD, ANA, GENERAL), refused(/memberPermissions needs `roles: true` or `moderation: true`/), "someone else, in a channel");
  }
});

test("memberPermissions in Alex's and Sam's events: the person still owns the server, Alex and Sam are ordinary members", async () => {
  // As the dispatcher builds a preview host for a request `as: "alex"` (request.owner: the person; people: Alex and Sam), the
  // event's user is Alex, so the people's first is Alex: a bot that skips staff (moderation's scam check) must not find him an admin.
  const SAM = "200000000000000102";
  const everyone = [{ id: ALEX, name: "Alex" }, { id: SAM, name: "Sam" }];
  for (const as of [{ id: ALEX, name: "Alex" }, { id: SAM, name: "Sam" }]) {
    const host = new RecordingDiscordHost({ ...event, user: as }, { manifest: { moderation: true }, labels, people: everyone, owner: ANA });
    assert.deepEqual(await host.memberPermissions(GUILD, ANA, null), [...COMMAND_PERMISSIONS], `the person owns the server in ${as.name}'s event`);
    for (const user of [ALEX, SAM]) assert.deepEqual(await host.memberPermissions(GUILD, user, GENERAL), [...PREVIEW_EVERYONE], `${user} has @everyone's permissions in ${as.name}'s event`);
    assert.equal((await host.getServer(GUILD)).owner, ANA);
  }
});

test("a preview's leaveServer is described, never done: the bot's app leaves live, or on the camel app the bot alone goes", async () => {
  const shared = new RecordingDiscordHost(event, { labels });
  assert.deepEqual(await shared.leaveServer(GUILD), { left: true });
  const own = new RecordingDiscordHost(event, { labels, ownApp: true });
  await own.leaveServer(GUILD);
  assert.deepEqual([...shared.actions, ...own.actions].map(a => a.type === "discord" && a.note.replace(" (a preview changes nothing in Discord)", "")), [
    "Left the server (live, this bot is removed from it; the camel app stays for the server's other bots)",
    "Left the server (live, the bot's app leaves it)",
  ]);
});

test("a preview's moveMember (moveMembers) is described: into the test server's voice channels, or a disconnect", async () => {
  const host = new RecordingDiscordHost(event, { manifest: { moveMembers: true }, labels, people });
  await host.moveMember(GUILD, ALEX, LOUNGE, { reason: "afk" });
  await host.moveMember(GUILD, ALEX, null, {});
  assert.deepEqual(host.actions.map(a => a.type === "discord" && a.note.replace(" (a preview changes nothing in Discord)", "")), [
    "Moved Alex to voice channel Lounge (reason: afk)", "Disconnected Alex from voice",
  ]);
  await assert.rejects(host.moveMember(GUILD, ALEX, GENERAL, {}), refused(/takes a voice or stage channel/));
  await assert.rejects(new RecordingDiscordHost(event, { labels }).moveMember(GUILD, ALEX, null, {}), refused(/moveMember needs `moveMembers: true`/));
});

const COPY_GUILD = "600000000000000000";
const WELCOME = "600000000000000001";
const COPY_CATEGORY = "600000000000000002";
const COPY_VOICE = "600000000000000003";
const HELPER = "600000000000000011";
const HIGH = "600000000000000012";
const MANAGED = "600000000000000013";
const BOT_ROLE = "600000000000000014";
const GAMES = "100000000000000004";
const copy: import("../src/app/server-copy.ts").ServerCopy = {
  guild: COPY_GUILD, readAt: 0,
  server: { id: COPY_GUILD, name: "Cozy Corner", icon: "https://example.com/icon.png", owner: "300000000000000099", members: 42, online: 7, boosts: 3, level: 1, systemChannel: WELCOME, createdAt: 100 },
  channels: [
    { id: WELCOME, guild: COPY_GUILD, name: "welcome", type: "text", topic: "Say hello", category: null, slowmode: 5, nsfw: false, position: 2, overwrites: [{ role: COPY_GUILD, allow: ["view"], deny: [] }] },
    { id: COPY_CATEGORY, guild: COPY_GUILD, name: "Hangouts", type: "category", topic: null, category: null, slowmode: 0, nsfw: false, position: 3, overwrites: [] },
    { id: COPY_VOICE, guild: COPY_GUILD, name: "Music", type: "voice", topic: null, category: COPY_CATEGORY, slowmode: 0, nsfw: false, position: 4, overwrites: [] },
  ],
  roles: [
    { id: HIGH, name: "Staff", color: 5, position: 12, hoist: true, mentionable: true, managed: false, permissions: ["administrator"] },
    { id: BOT_ROLE, name: "camelBot", color: 0, position: 10, hoist: false, mentionable: false, managed: true, permissions: ["manageRoles"] },
    { id: MANAGED, name: "Integration", color: 0, position: 5, hoist: false, mentionable: false, managed: true, permissions: [] },
    { id: HELPER, name: "Helper", color: 12, position: 2, hoist: false, mentionable: true, managed: false, permissions: ["manageMessages"] },
    { id: COPY_GUILD, name: "@everyone", color: 0, position: 0, hoist: false, mentionable: false, managed: false, permissions: ["view", "useCommands"] },
  ],
  botRole: { id: BOT_ROLE, name: "camelBot", position: 10 }, ownerRoles: [HELPER],
};
const copyLabels = { [TRY]: "#try", [LOUNGE]: "voice channel Lounge", [GAMES]: "voice channel Games", [ALEX]: "Alex" };

const copyHost = (changed: Partial<typeof copy> = {}) => new RecordingDiscordHost({ ...event, guild: COPY_GUILD }, {
  copy: { ...copy, ...changed }, manifest: { channels: true, roles: true, members: true }, labels: copyLabels, people, owner: ANA,
});

test("a copied server keeps real channel fields, roles and server details alongside the pretend channels", async () => {
  const host = copyHost();
  const made = await host.createChannel({ name: "tickets" });
  await host.createThread(TRY, { name: "help" });
  const channels = await host.listChannels(COPY_GUILD);
  assert.deepEqual(channels.filter(channel => copy.channels.some(real => real.id === channel.id)), copy.channels);
  assert.deepEqual(channels.map(channel => channel.name), ["welcome", "try", "tickets", "Lounge", "Games", "Hangouts", "Music"]);
  assert.ok(channels.every(channel => channel.guild === COPY_GUILD));
  assert.ok(channels.filter(channel => [TRY, LOUNGE, GAMES, made.id].includes(channel.id)).every(channel => channel.position > 4));
  assert.deepEqual(await host.getChannel(WELCOME), copy.channels[0]);
  assert.deepEqual(await host.getChannel(COPY_VOICE), copy.channels[2]);
  await assert.rejects(new RecordingDiscordHost(event, { copy }).getChannel(WELCOME), refused(/getChannel needs/));
  assert.deepEqual(await host.listRoles(COPY_GUILD), copy.roles);
  assert.deepEqual(await host.getRole(COPY_GUILD, HELPER), { id: HELPER, name: "Helper", mentionable: true, managed: false });
  assert.deepEqual(await host.getRole(COPY_GUILD, MANAGED), { id: MANAGED, name: "Integration", mentionable: false, managed: true }, "managed, as the copied server's role is");
  assert.equal(await host.getRole(COPY_GUILD, MODERATOR), null);
  assert.deepEqual(await host.getRole(COPY_GUILD, COPY_GUILD), { id: COPY_GUILD, name: "@everyone", mentionable: false, managed: false });
  assert.deepEqual(await host.botRole(COPY_GUILD), copy.botRole);
  assert.equal(await copyHost({ botRole: null }).botRole(COPY_GUILD), null);
  assert.deepEqual(await host.getServer(COPY_GUILD), copy.server);
  const timer: ScheduleEvent = { kind: "schedule", bot: "b1", guild: null, channel: null, user: null, name: "card", at: 0, scheduledAt: 0, firedAt: 0 };
  assert.deepEqual(await new RecordingDiscordHost(timer, { copy }).getServer(null), copy.server);
  const timed = new RecordingDiscordHost(timer, { copy, manifest: { manageRoles: true } });
  assert.deepEqual(await timed.getRole(undefined, COPY_GUILD), { id: COPY_GUILD, name: "@everyone", mentionable: false, managed: false });
  await assert.rejects(timed.editRole(COPY_GUILD, { name: "Other" }), refused(/@everyone can't be edited/));
  await assert.rejects(timed.deleteRole(COPY_GUILD), refused(/@everyone can't be edited/));
});

test("copied roles give people their real permissions without making the person an owner", async () => {
  const host = copyHost();
  assert.deepEqual((await host.fetchMember(COPY_GUILD, ANA)).roles, [HELPER]);
  assert.deepEqual((await host.fetchMember(COPY_GUILD, ALEX)).roles, []);
  assert.deepEqual(await host.memberPermissions(COPY_GUILD, ANA, WELCOME), ["view", "useCommands", "manageMessages"]);
  assert.deepEqual(await host.memberPermissions(COPY_GUILD, ALEX, COPY_CATEGORY), ["view", "useCommands"]);
  await host.addRole(COPY_GUILD, ALEX, HELPER, {});
  const made = await host.createRole({ name: "Ban team", permissions: ["ban"] });
  await host.addRole(COPY_GUILD, ALEX, made.id, {});
  assert.deepEqual((await host.fetchMember(COPY_GUILD, ALEX)).roles, [HELPER, made.id]);
  assert.ok((await host.memberPermissions(COPY_GUILD, ALEX, null)).includes("ban"));
  assert.deepEqual(await copyHost({ ownerRoles: [HIGH] }).memberPermissions(COPY_GUILD, ANA, null), [...COMMAND_PERMISSIONS]);
  assert.deepEqual(await copyHost({ server: { ...copy.server, owner: ANA } }).memberPermissions(COPY_GUILD, ANA, null), [...COMMAND_PERMISSIONS]);
  assert.deepEqual(await copyHost({ ownerRoles: null }).memberPermissions(COPY_GUILD, ANA, null), ["view", "useCommands"]);
  await assert.rejects(host.memberPermissions(COPY_GUILD, ANA, GENERAL), refused(/that channel doesn't exist/));
});

test("copy role hierarchy refuses managed and high roles, and keeps made roles below the bot", async () => {
  const host = copyHost();
  for (const role of [HIGH, MANAGED, BOT_ROLE]) {
    await assert.rejects(host.addRole(COPY_GUILD, ANA, role, {}), refused(/highest role must be above/));
    await assert.rejects(host.removeRole(COPY_GUILD, ANA, role, {}), refused(/highest role must be above/));
  }
  await assert.rejects(host.addRole(COPY_GUILD, ANA, COPY_GUILD, {}), refused(/everyone has @everyone/));
  await assert.rejects(host.removeRole(COPY_GUILD, ANA, COPY_GUILD, {}), refused(/everyone has @everyone/));
  await assert.rejects(host.editRole(HELPER, { name: "Other" }), refused(/takes a role the bot made/));
  await assert.rejects(host.deleteRole(HELPER), refused(/takes a role the bot made/));
  const manager = new RecordingDiscordHost({ ...event, guild: COPY_GUILD }, { copy, manifest: { manageRoles: true }, grant: "https://example.com/grant" });
  for (const role of [HIGH, MANAGED, BOT_ROLE]) {
    await assert.rejects(manager.editRole(role, { name: "Other" }), refused(/highest role must be above/));
    await assert.rejects(manager.deleteRole(role), refused(/highest role must be above/));
  }
  await manager.editRole(HELPER, { name: "Other" });
  await manager.deleteRole(HELPER);
  await host.addRole(COPY_GUILD, ANA, HELPER, {});
  await host.removeRole(COPY_GUILD, ANA, HELPER, {});
  const first = await host.createRole({ name: "First" });
  const second = await host.createRole({ name: "Second" });
  const positions = async () => (await host.listRoles(COPY_GUILD)).filter(role => [first.id, second.id].includes(role.id)).map(role => role.position);
  assert.deepEqual(await positions(), [9, 9]);
  await host.editRole(first.id, { position: 99 });
  assert.deepEqual(await positions(), [9, 9]);
  await host.editRole(first.id, { position: 1 });
  assert.deepEqual(await positions(), [9, 1]);
  assert.ok((await host.listRoles(COPY_GUILD)).findIndex(role => role.id === first.id) < (await host.listRoles(COPY_GUILD)).findIndex(role => role.id === COPY_GUILD));
  const tied = copyHost({ botRole: { ...copy.botRole!, position: 3 } });
  const tiedRole = await tied.createRole({ name: "Tied" });
  const order = (await tied.listRoles(COPY_GUILD)).map(role => role.id);
  assert.ok(order.indexOf(tiedRole.id) < order.indexOf(HELPER));
  const lowBot = copyHost({ botRole: null });
  const lowRole = await lowBot.createRole({ name: "Low" });
  await lowBot.editRole(lowRole.id, { position: 1 });
  assert.equal((await lowBot.listRoles(COPY_GUILD)).find(role => role.id === lowRole.id)?.position, 0);
  await host.addRole(COPY_GUILD, ANA, first.id, {});
  await host.removeRole(COPY_GUILD, ANA, first.id, {});
  await assert.rejects(copyHost({ botRole: null }).addRole(COPY_GUILD, ANA, HELPER, {}), refused(/highest role must be above/));
});

test("a copied member's taken roles and given roles survive later runs", async () => {
  const state: import("../src/app/preview-server.ts").PreviewServerState = { roles: [], channels: [], members: {}, taken: {} };
  const writes: import("../src/app/preview-server.ts").PreviewServerWrites = {
    role: async role => { state.roles.push(role); }, roleGone: async () => {}, channel: async () => {}, channelGone: async () => {},
    member: async (user, role, has) => {
      state.members[user] = [...new Set([...(state.members[user] ?? []).filter(id => id !== role), ...(has ? [role] : [])])];
      if (has) state.taken![user] = (state.taken![user] ?? []).filter(id => id !== role);
    },
    taken: async (user, role, taken) => {
      state.taken![user] = taken ? [...new Set([...(state.taken![user] ?? []), role])] : (state.taken![user] ?? []).filter(id => id !== role);
      state.members[user] = (state.members[user] ?? []).filter(id => id !== role);
    },
  };
  const run = () => new RecordingDiscordHost({ ...event, guild: COPY_GUILD }, { copy, owner: ANA, manifest: { roles: true }, server: { state: structuredClone(state), writes } });
  await run().removeRole(COPY_GUILD, ANA, HELPER, {});
  assert.deepEqual(state.taken![ANA], [HELPER]);
  assert.deepEqual((await run().fetchMember(COPY_GUILD, ANA)).roles, []);
  assert.deepEqual(await run().memberPermissions(COPY_GUILD, ANA, null), ["view", "useCommands"]);
  await run().addRole(COPY_GUILD, ANA, HELPER, {});
  assert.deepEqual(state.taken![ANA], []);
  assert.deepEqual((await run().fetchMember(COPY_GUILD, ANA)).roles, [HELPER]);
  await run().addRole(COPY_GUILD, ALEX, HELPER, {});
  assert.deepEqual((await run().fetchMember(COPY_GUILD, ALEX)).roles, [HELPER]);
  await run().removeRole(COPY_GUILD, ALEX, HELPER, {});
  assert.deepEqual((await run().fetchMember(COPY_GUILD, ALEX)).roles, []);
  assert.equal(state.taken![ALEX]?.length ?? 0, 0);
  await run().removeRole(COPY_GUILD, ANA, HELPER, {});
  assert.deepEqual(state.members[ANA], []);
  assert.deepEqual((await run().fetchMember(COPY_GUILD, ANA)).roles, []);
});

test("PreviewServer reads taken member rows separately and writes them under the same member key", async () => {
  const { PreviewServer, EMPTY_SERVER } = await import("../src/app/preview-server.ts");
  const rows = [
    { kind: "member", id: `${ANA}:${HELPER}`, value: { taken: true } },
    { kind: "member", id: `${ALEX}:${HELPER}`, value: {} },
    { kind: "member", id: `${ALEX}:${MANAGED}`, value: { taken: false } },
    { kind: "member", id: `${ANA}:900000000000000099`, value: { taken: true } },
    { kind: "member", id: `${ALEX}:900000000000000099`, value: {} },
  ];
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const db = { query: async (sql: string, values: unknown[]) => { queries.push({ sql, values }); return { rows }; } };
  const server = new PreviewServer(db as unknown as import("pg").Pool);
  assert.deepEqual(await server.read("b1", 2, copy.roles), { roles: [], channels: [], members: { [ALEX]: [HELPER, MANAGED] }, taken: { [ANA]: [HELPER] } });
  assert.deepEqual(EMPTY_SERVER.taken, {});
  const writes = server.writes("b1", 2);
  await writes.taken!(ANA, HELPER, true);
  await writes.member(ANA, HELPER, true);
  await writes.taken!(ANA, HELPER, false);
  assert.deepEqual(queries.slice(1).map(query => query.values.slice(0, 5)), [
    ["b1", 2, "member", `${ANA}:${HELPER}`, '{"taken":true}'],
    ["b1", 2, "member", `${ANA}:${HELPER}`, '{}'],
    ["b1", 2, "member", `${ANA}:${HELPER}`],
  ]);
  assert.match(queries[1]!.sql, /on conflict.*do update set value = excluded.value/);
  assert.match(queries[3]!.sql, /delete from preview_server/);
});
