// Fix round 4 for Welcome's page: a role newly picked (for new members, the bot or agreeing to the rules) needs the caller
// to hold Manage Roles, as Discord asks of anyone giving a role. The host lists only some of a role's permissions (no
// Manage Webhooks, Move Members and others), so comparing them alone let a manager give a role holding more than they do.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";
import type { CommandPermission } from "../src/types.ts";
import { PAGE } from "../templates/lib/welcome/copy.ts";
import { IDS, PAGE_PEOPLE } from "./template-harness.ts";
import { act, discord, done, open, options, refused, setWelcome, settings } from "./templates-welcome-page-rig.ts";

const { user, rights } = PAGE_PEOPLE.manager;
const KEY = `${IDS.guildA}:${user.id}:`;
const member = PREVIEW_ROLES[1]!;
// A role with nothing the host names but View Channel: in Discord it may also hold Manage Webhooks or Move Members.
const quiet = { ...member, id: "100000000000000026", name: "Helpers", position: 0, permissions: ["view"] as CommandPermission[] };

async function rigged(t: TestContext) {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const host = RecordingDiscordHost.prototype, list = host.listRoles, fetch = host.fetchMember;
  t.mock.method(host, "listRoles", async function (this: RecordingDiscordHost, guild: string) { return [...await list.call(this, guild), quiet]; });
  t.mock.method(host, "fetchMember", async function (this: RecordingDiscordHost, guild: string, id: string) {
    const found = await fetch.call(this, guild, id);
    return id === user.id ? { ...found, roles: [member.id] } : found;
  });
  const rig = await open(t);
  /** Bo, who has the Member role and `held` server-wide and in both of the server's channels. */
  const asBo = (held: CommandPermission[]) => {
    for (const channel of ["", IDS.general, IDS.levels]) permissions.set(KEY + channel, held);
    return (args: Record<string, unknown>) => rig.page("method", "welcome_save", args, { user, rights, guild: IDS.guildA });
  };
  return { rig, asBo };
}

const roles = (join: string[], bots: string[] = [], delay = 0) => ({ part: "roles", welcome_roles: join, welcome_bot_roles: bots, welcome_delay: delay });

test("a role newly picked for new members or the bot needs Manage Roles (an Administrator or the owner passes)", options, async t => {
  const { rig, asBo } = await rigged(t);
  const manager = asBo(["manageServer", "view", "send"]);
  refused(await manager(roles([quiet.id])), PAGE.refuse.manageRoles);
  refused(await manager(roles([], [quiet.id])), PAGE.refuse.manageRoles);
  assert.deepEqual(settings(rig), {});
  // With Manage Roles, both save.
  const roleManager = asBo(["manageServer", "manageRoles", "view", "send"]);
  done(await roleManager(roles([quiet.id], [quiet.id])), PAGE.done.roles);
  assert.deepEqual([settings(rig).autoRoles, settings(rig).botRoles], [[quiet.id], [quiet.id]]);
  // An Administrator passes too.
  setWelcome(rig, { autoRoles: [], botRoles: [] });
  done(await asBo(["administrator", "manageServer", "view", "send"])(roles([quiet.id])), PAGE.done.roles);
  assert.deepEqual(settings(rig).autoRoles, [quiet.id]);
  // And the server's owner, whatever they hold.
  setWelcome(rig, { autoRoles: [], botRoles: [] });
  done(await act(rig, "save", roles([quiet.id], [quiet.id])), PAGE.done.roles);
  assert.deepEqual([settings(rig).autoRoles, settings(rig).botRoles], [[quiet.id], [quiet.id]]);
});

test("roles already saved need nothing more: a manager without Manage Roles changes the delay and takes roles off", options, async t => {
  const { rig, asBo } = await rigged(t);
  setWelcome(rig, { autoRoles: [quiet.id], botRoles: [quiet.id] });
  const manager = asBo(["manageServer", "view", "send"]);
  done(await manager(roles([quiet.id], [quiet.id], 10)), PAGE.done.roles);
  assert.deepEqual([settings(rig).autoRoles, settings(rig).botRoles, settings(rig).roleDelay], [[quiet.id], [quiet.id], 10]);
  done(await manager(roles([], [])), PAGE.done.roles);
  assert.deepEqual([settings(rig).autoRoles, settings(rig).botRoles], [[], []]);
});

test("a new role for agreeing to the rules needs Manage Roles; the saved one or none needs nothing", options, async t => {
  const { rig, asBo } = await rigged(t);
  const manager = asBo(["manageServer", "view", "send"]);
  refused(await manager({ part: "agree", welcome_agree_role: quiet.id }), PAGE.refuse.manageRoles);
  assert.equal(settings(rig).agreeRole, undefined);
  done(await asBo(["manageServer", "manageRoles", "view", "send"])({ part: "agree", welcome_agree_role: quiet.id }), PAGE.done.agree);
  assert.equal(settings(rig).agreeRole, quiet.id);
  // Saving the same role again, or none, works without it.
  done(await manager({ part: "agree", welcome_agree_role: quiet.id }), PAGE.done.agree);
  done(await manager({ part: "agree", welcome_agree_role: "" }), PAGE.done.noAgree);
});

test("turning goodbyes on checks the presser can post in the goodbye channel, and mention everyone if the words do", options, async t => {
  const { rig, asBo } = await rigged(t);
  setWelcome(rig, { goodbye: false, goodbyeChannel: IDS.levels, goodbyeMessage: "Bye {name}." });
  const turnOn = { part: "goodbyeOn", on: true };
  // Bo can't send in the goodbye channel: refused, and goodbyes stay off.
  refused(await asBo(["manageServer", "view"])(turnOn), PAGE.refuse.channelSend);
  assert.equal(settings(rig).goodbye, false);
  // Saved words with @everyone need Mention Everyone there.
  setWelcome(rig, { goodbye: false, goodbyeChannel: IDS.levels, goodbyeMessage: "@everyone {name} left." });
  refused(await asBo(["manageServer", "view", "send"])(turnOn), PAGE.refuse.everyoneGoodbye);
  assert.equal(settings(rig).goodbye, false);
  done(await asBo(["manageServer", "view", "send", "mentionEveryone"])(turnOn), PAGE.done.goodbyeOn(true));
  assert.equal(settings(rig).goodbye, true);
  // Turning them off needs nothing there.
  done(await asBo(["manageServer"])({ part: "goodbyeOn", on: false }), PAGE.done.goodbyeOn(false));
  assert.equal(settings(rig).goodbye, false);
});
