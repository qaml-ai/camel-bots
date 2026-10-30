// A preview's reads of the test server's channels and permissions (src/app/preview.ts listChannels, memberPermissions,
// listRoles' permissions): the test server's own, and what the bot made in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent, ScheduleEvent } from "../src/types.ts";
import { COMMAND_PERMISSIONS } from "../src/types.ts";
import { HostError } from "../src/discord/manage.ts";
import { PREVIEW_EVERYONE, PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";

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
  assert.deepEqual(await host.getRole(GUILD, role.id), { id: role.id, name: role.name, mentionable: role.mentionable });
  assert.deepEqual(await host.getRole(undefined, role.id), await host.getRole(GUILD, role.id));
  assert.deepEqual(await host.getRole(GUILD, GUILD), { id: GUILD, name: "@everyone", mentionable: false });
  assert.equal(await host.getRole(GUILD, "400000000000000099"), null);
  await assert.rejects(host.getRole(GUILD, "bad"), refused(/role must be a Discord id/));
  const withRoles = new RecordingDiscordHost(event, { manifest: { roles: true }, labels, people });
  const made = await withRoles.createRole({ name: "Alerts", mentionable: true });
  assert.deepEqual(await withRoles.getRole(GUILD, made.id), { id: made.id, name: "Alerts", mentionable: true });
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
