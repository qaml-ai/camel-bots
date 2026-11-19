// Fix round 3b for Welcome's page: a bot role may not hold a permission the caller lacks, a Start here card in a channel
// that is really gone (the live host throws on the permission read) is marked gone, and @everyone leftovers (notes on every
// welcome card, test and name posts by someone without Mention Everyone, a moved channel).
import assert from "node:assert/strict";
import { test } from "node:test";
import { PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";
import type { CommandPermission } from "../src/types.ts";
import { PAGE } from "../templates/lib/welcome/copy.ts";
import { IDS, PAGE_PEOPLE } from "./template-harness.ts";
import { act, card, discord, done, guide, hiddenJoin, ok, open, options, read, refused, setWelcome, settings, state } from "./templates-welcome-page-rig.ts";

const { user, rights } = PAGE_PEOPLE.manager;
const KEY = `${IDS.guildA}:${user.id}:`;
const member = PREVIEW_ROLES[1]!;

/** Bo, who has Manage Server and the Member role, with the given rights per channel. */
function asManager(rig: Awaited<ReturnType<typeof open>>, permissions: Map<string, CommandPermission[]>, rights_: Record<string, CommandPermission[]>, server: CommandPermission[] = ["manageServer", "view", "send"]) {
  permissions.set(KEY, server);
  for (const [channel, held] of Object.entries(rights_)) permissions.set(KEY + channel, held);
  return (short: string, args: Record<string, unknown>) => rig.page("method", `welcome_${short}`, args, { user, rights, guild: IDS.guildA });
}

test("a bot role newly picked may not hold a permission the caller lacks (the owner may)", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const host = RecordingDiscordHost.prototype, list = host.listRoles, fetch = host.fetchMember;
  const mod = { ...member, id: "100000000000000024", name: "Mod", position: 0, permissions: ["ban", "kick"] as CommandPermission[] };
  const plain = { ...member, id: "100000000000000025", name: "Plain", position: 0, permissions: ["view", "send"] as CommandPermission[] };
  t.mock.method(host, "listRoles", async function (this: RecordingDiscordHost, guild: string) { return [...await list.call(this, guild), mod, plain]; });
  t.mock.method(host, "fetchMember", async function (this: RecordingDiscordHost, guild: string, id: string) {
    const found = await fetch.call(this, guild, id);
    return id === user.id ? { ...found, roles: [member.id] } : found;
  });
  const rig = await open(t);
  const save = asManager(rig, permissions, {}, ["manageServer", "manageRoles", "view", "send"]);
  const roles = (bots: string[]) => ({ part: "roles", welcome_roles: [], welcome_bot_roles: bots, welcome_delay: 0 });
  // Bo has Manage Server and Manage Roles but not Ban or Kick: a Moderator role below his own with them is refused.
  refused(await save("save", roles([mod.id])), PAGE.roleCut.yours("Mod"));
  assert.deepEqual(settings(rig), {});
  // A role with nothing he lacks is fine.
  done(await save("save", roles([plain.id])), PAGE.done.roles);
  assert.deepEqual(settings(rig).botRoles, [plain.id]);
  // Once he holds Ban and Kick himself, it is too.
  permissions.set(KEY, ["manageServer", "manageRoles", "view", "send", "ban", "kick"]);
  done(await save("save", roles([plain.id, mod.id])), PAGE.done.roles);
  assert.deepEqual(settings(rig).botRoles, [plain.id, mod.id]);
  // The server's owner may give any role below the bot's.
  permissions.set(KEY, ["manageServer", "view", "send"]);
  setWelcome(rig, { botRoles: [] });
  ok(await act(rig, "save", roles([mod.id])));
  assert.deepEqual(settings(rig).botRoles, [mod.id]);
});

for (const said of ["Discord refused it: 404 (10003) Unknown Channel", `this bot isn't added to channel ${IDS.levels}: it can only use the channels it is added to`]) {
  test(`a save where the Start here channel's permission read fails because it is gone marks the card gone (${said.slice(0, 22)})`, options, async t => {
    const permissions = new Map<string, CommandPermission[]>();
    discord(t, IDS.general, permissions);
    const rig = await open(t);
    done(await act(rig, "send", { what: "start", welcome_post_channel: IDS.levels }));
    const save = asManager(rig, permissions, { [IDS.general]: ["manageServer", "view", "send"] });
    // The live host throws when it reads a channel that is gone; the edit never gets to say so.
    rig.refusals.set(`memberPermissions:${IDS.levels}`, said);
    const run = await save("save", { ...card, welcome_color: 0x111111 });
    done(run, PAGE.done.card);
    assert.equal(settings(rig).accent, 0x111111);
    assert.ok(!run.calls.some(call => call.method === "edit"));
    assert.deepEqual([state(rig).start.ok, state(rig).start.gone], [false, true]);
    assert.equal((await read(rig, "overview")).start_line, PAGE.startGone);
    done(await save("guide", { ...guide, start_text: "More words for {server}." }), PAGE.done.guide);
  });
}

test("any other failed permission read in the Start here channel only skips the redraw", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const rig = await open(t);
  done(await act(rig, "send", { what: "start", welcome_post_channel: IDS.levels }));
  const save = asManager(rig, permissions, { [IDS.general]: ["manageServer", "view", "send"] });
  rig.refusals.set(`memberPermissions:${IDS.levels}`, "Discord is having a problem: 500");
  const run = await save("save", { ...card, welcome_color: 0x222222 });
  done(run, PAGE.done.startLater);
  assert.equal(state(rig).start.ok, true);
  assert.notEqual(state(rig).start.gone, true);
});

test("the Start here done words say what is true", () => {
  assert.equal(PAGE.done.startLater, "Saved. The Start here card shows the new words after someone who can post in its channel saves or posts it.");
});

test("@everyone in a guide note needs Mention Everyone in the welcome channel too, even with no Start here card", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const rig = await open(t);
  const save = asManager(rig, permissions, { [IDS.general]: ["manageServer", "view", "send"] });
  const noted = { ...guide, welcome_guide: [{ channel: IDS.levels, note: "Read @everyone" }] };
  refused(await save("guide", noted), PAGE.refuse.everyoneNotes);
  assert.deepEqual(settings(rig).guide ?? [], []);
  permissions.set(KEY + IDS.general, ["manageServer", "view", "send", "mentionEveryone"]);
  permissions.set(KEY + IDS.levels, ["manageServer", "view", "send", "mentionEveryone"]);
  done(await save("guide", noted), PAGE.done.guide);
  // The saved note stays savable by someone without the permission.
  permissions.set(KEY + IDS.general, ["manageServer", "view", "send"]);
  done(await save("guide", noted), PAGE.done.guide);
});

test("Send a test and Welcome them by name need Mention Everyone in the welcome channel when the saved words ping", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const rig = await open(t);
  setWelcome(rig, { title: "Hello @everyone", message: "Welcome {name}." });
  const save = asManager(rig, permissions, { [IDS.general]: ["manageServer", "view", "send"] });
  refused(await save("send", { what: "test" }), PAGE.refuse.everyone);
  hiddenJoin(rig);
  refused(await save("send", { what: "name", member: IDS.cy }), PAGE.refuse.everyone);
  permissions.set(KEY + IDS.general, ["manageServer", "view", "send", "mentionEveryone"]);
  ok(await save("send", { what: "test" }));
});

test("moving the welcome or goodbye channel checks the saved words again in the new one", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const rig = await open(t);
  setWelcome(rig, { channel: IDS.general, title: "Hello @everyone", message: "Welcome {name}.", goodbyeChannel: IDS.general, goodbyeMessage: "Bye {name} @here." });
  const both: CommandPermission[] = ["manageServer", "view", "send", "mentionEveryone"];
  const save = asManager(rig, permissions, { [IDS.general]: both, [IDS.levels]: ["manageServer", "view", "send"] });
  // Staying where the words already are is fine; moving to a channel without the permission is not.
  done(await save("save", { ...card, welcome_channel: IDS.general, title: "Hello @everyone", message: "Welcome {name}." }), PAGE.done.card);
  refused(await save("save", { ...card, welcome_channel: IDS.levels, title: "Hello @everyone", message: "Welcome {name}." }), PAGE.refuse.everyone);
  assert.equal(settings(rig).channel, IDS.general);
  done(await save("save", { part: "goodbye", welcome_goodbye_channel: IDS.general, goodbye_message: "Bye {name} @here." }), PAGE.done.goodbye);
  refused(await save("save", { part: "goodbye", welcome_goodbye_channel: IDS.levels, goodbye_message: "Bye {name} @here." }), PAGE.refuse.everyoneGoodbye);
  assert.equal(settings(rig).goodbyeChannel, IDS.general);
});
