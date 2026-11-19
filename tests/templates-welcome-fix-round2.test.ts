// Fix round 2 for Welcome's page: bot roles checked against the caller's own roles, a Start here card whose channel was
// deleted, a save that doesn't redraw the card where the caller can't post, @everyone in the goodbye and Start here
// words, and names that can't ping.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";
import type { CommandPermission } from "../src/types.ts";
import { PAGE } from "../templates/lib/welcome/copy.ts";
import { shownName } from "../templates/lib/welcome/names.ts";
import { IDS, PAGE_PEOPLE } from "./template-harness.ts";
import { act, card, discord, done, guide, hiddenJoin, ok, open, options, read, refused, settings, state } from "./templates-welcome-page-rig.ts";

const { user, rights } = PAGE_PEOPLE.manager;
const KEY = `${IDS.guildA}:${user.id}:`;
const moderator = PREVIEW_ROLES[0]!, member = PREVIEW_ROLES[1]!;

/** Bo, who has Manage Server, Manage Roles (to give roles at all) and the Member role (position 1), with the given rights per channel. */
function asManager(rig: Awaited<ReturnType<typeof open>>, permissions: Map<string, CommandPermission[]>, rights_: Record<string, CommandPermission[]>) {
  permissions.set(KEY, ["manageServer", "manageRoles", "view", "send"]);
  for (const [channel, held] of Object.entries(rights_)) permissions.set(KEY + channel, held);
  return (short: string, args: Record<string, unknown>) => rig.page("method", `welcome_${short}`, args, { user, rights, guild: IDS.guildA });
}

test("a bot role newly picked must be below the caller's highest role and not run the server", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const host = RecordingDiscordHost.prototype, list = host.listRoles, fetch = host.fetchMember;
  const guest = { ...member, id: "100000000000000021", name: "Guest", position: 0 };
  const keys = { ...member, id: "100000000000000022", name: "Keys", position: 0, permissions: ["manageServer"] as CommandPermission[] };
  const managed = { ...member, id: "100000000000000023", name: "Integration", position: 0, managed: true };
  t.mock.method(host, "listRoles", async function (this: RecordingDiscordHost, guild: string) { return [...await list.call(this, guild), guest, keys, managed]; });
  t.mock.method(host, "fetchMember", async function (this: RecordingDiscordHost, guild: string, id: string) {
    const found = await fetch.call(this, guild, id);
    return id === user.id ? { ...found, roles: [member.id] } : found;
  });
  const rig = await open(t);
  const save = asManager(rig, permissions, {});
  const roles = (bots: string[]) => ({ part: "roles", welcome_roles: [], welcome_bot_roles: bots, welcome_delay: 0 });
  // Above their own role: refused, with nothing saved.
  refused(await save("save", roles([moderator.id])), PAGE.roleCut.order("Moderator"));
  // Level with it is still not below it.
  refused(await save("save", roles([member.id])), PAGE.roleCut.order("Member"));
  // Below it, but a role that can change the server.
  refused(await save("save", roles([keys.id])), PAGE.roleCut.powers("Keys"));
  refused(await save("save", roles([managed.id])), PAGE.roleCut.managed("Integration"));
  assert.deepEqual(settings(rig), {});
  done(await save("save", roles([guest.id])), PAGE.done.roles);
  assert.deepEqual(settings(rig).botRoles, [guest.id]);
  // A role already saved stays, whatever it is: only a new pick is checked (here the owner saved Moderator earlier).
  ok(await rig.pageAs("owner", "method", "welcome_save", roles([guest.id, moderator.id])));
  done(await save("save", { ...roles([guest.id, moderator.id]), welcome_delay: 600_000 }), PAGE.done.roles);
  assert.deepEqual([settings(rig).botRoles, settings(rig).roleDelay], [[guest.id, moderator.id], 600_000]);
});

test("a managed role is not a bot role", options, async t => {
  discord(t);
  const host = RecordingDiscordHost.prototype, list = host.listRoles;
  const managed = { ...member, id: "100000000000000023", name: "Integration", managed: true };
  t.mock.method(host, "listRoles", async function (this: RecordingDiscordHost, guild: string) { return [...await list.call(this, guild), managed]; });
  const rig = await open(t);
  refused(await act(rig, "save", { part: "roles", welcome_roles: [], welcome_bot_roles: [managed.id], welcome_delay: 0 }), PAGE.roleCut.managed("Integration"));
  assert.deepEqual(settings(rig), {});
});

for (const said of ["that channel doesn't exist any more", "Discord refused it: 404 (10003) Unknown Channel",
  `this bot isn't added to channel ${IDS.general}: it can only use the channels it is added to`]) {
  test(`a Start here card in a channel that was deleted is the not-posted state: saves succeed (${said.slice(0, 24)})`, options, async t => {
    discord(t);
    const rig = await open(t);
    done(await act(rig, "send", { what: "start", welcome_post_channel: IDS.general }));
    rig.refusals.set("edit", said);
    done(await act(rig, "save", card), PAGE.done.card);
    assert.equal(settings(rig).accent, card.welcome_color);
    assert.deepEqual([state(rig).start.ok, state(rig).start.gone], [false, true]);
    assert.equal((await read(rig, "overview")).start_line, PAGE.startGone);
    done(await act(rig, "guide", guide), PAGE.done.guide);
  });
}

test("a save that would redraw the Start here card where the caller can't post saves and skips the redraw", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const rig = await open(t);
  done(await act(rig, "send", { what: "start", welcome_post_channel: IDS.levels }));
  const save = asManager(rig, permissions, { [IDS.general]: ["manageServer", "view", "send"], [IDS.levels]: ["manageServer", "view"] });
  const later = "Saved. The Start here card shows the new words after someone who can post in its channel saves or posts it.";
  assert.equal(PAGE.done.startLater, later);
  const colour = await save("save", { ...card, welcome_color: 0x111111 });
  done(colour, later);
  assert.equal(settings(rig).accent, 0x111111, "the setting was saved");
  assert.ok(!colour.calls.some(call => call.method === "edit"), "the card was not redrawn");
  assert.equal(state(rig).start.ok, true);
  const guided = await save("guide", { ...guide, start_text: "New words for {server}." });
  done(guided, later);
  assert.equal(settings(rig).startText, "New words for {server}.");
  assert.ok(!guided.calls.some(call => call.method === "edit"));
  // A change that doesn't touch the card says the usual words, and someone who can post redraws it.
  done(await save("save", { part: "sayHi", on: false }), PAGE.done.sayHi(false));
  permissions.set(KEY + IDS.levels, ["manageServer", "view", "send"]);
  const redrawn = await save("save", { ...card, welcome_color: 0x222222 });
  done(redrawn, PAGE.done.card);
  assert.equal(redrawn.calls.filter(call => call.method === "edit").length, 1);
});

test("@everyone and @here in the goodbye message and the Start here words need Mention Everyone", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const rig = await open(t);
  done(await act(rig, "send", { what: "start", welcome_post_channel: IDS.levels }));
  const save = asManager(rig, permissions, { [IDS.general]: ["manageServer", "view", "send"], [IDS.levels]: ["manageServer", "view", "send"] });
  const bye = { part: "goodbye", goodbye_message: "Bye {name}, @everyone." };
  refused(await save("save", bye), PAGE.refuse.everyoneGoodbye);
  assert.deepEqual(settings(rig), {});
  // The Start here card's words, its rules and its channel notes: the card is posted in a channel the caller lacks it in.
  for (const words of [{ start_text: "Hi @everyone" }, { welcome_rules: [{ text: "No spam @here" }] }, { welcome_guide: [{ channel: IDS.general, note: "@everyone read" }] }]) {
    refused(await save("guide", { ...guide, ...words }), PAGE.refuse.everyoneStart);
  }
  assert.deepEqual(settings(rig), {});
  permissions.set(KEY + IDS.general, ["manageServer", "view", "send", "mentionEveryone"]);
  permissions.set(KEY + IDS.levels, ["manageServer", "view", "send", "mentionEveryone"]);
  done(await save("save", bye), PAGE.done.goodbye);
  done(await save("guide", { ...guide, welcome_rules: [{ text: "No spam @here" }] }), PAGE.done.guide);
  // Words already saved stay savable, and so does posting the card again with them, for someone who has the permission only.
  permissions.set(KEY + IDS.general, ["manageServer", "view", "send"]);
  permissions.set(KEY + IDS.levels, ["manageServer", "view", "send"]);
  done(await save("save", bye), PAGE.done.goodbye);
  done(await save("guide", { ...guide, welcome_rules: [{ text: "No spam @here" }], start_text: guide.start_text }), PAGE.done.guide);
  refused(await save("send", { what: "start", welcome_post_channel: IDS.levels }), PAGE.refuse.everyoneStart);
  permissions.set(KEY + IDS.levels, ["manageServer", "view", "send", "mentionEveryone"]);
  done(await save("send", { what: "start", welcome_post_channel: IDS.levels }), PAGE.done.replaced);
});

test("a member named @everyone or @here can't ping when welcomed by name", options, async t => {
  for (const name of ["@everyone", "@here", "Zed @everyone"]) {
    assert.doesNotMatch(shownName(name), /@(?:everyone|here)/, name);
    assert.ok(shownName(name).includes("@‍"), name);
  }
  discord(t);
  const rig = await open(t);
  // The card: a preview made by someone with that name.
  for (const kind of ["welcome", "goodbye"]) {
    const run = await rig.page("data", "welcome_preview", { kind }, { user: { id: IDS.ada, name: "@everyone" }, rights: "owner", guild: IDS.guildA });
    ok(run);
    assert.doesNotMatch(JSON.stringify(run.outcome.result), /@(?:everyone|here)/, kind);
  }
  // The page's list of people.
  hiddenJoin(rig);
  rig.execIn(IDS.guildA, "update welcome_joins set name = '@here' where guild_id = ?", IDS.guildA);
  const rows = (await read(rig, "people")).rows;
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /@(?:everyone|here)/);
});
