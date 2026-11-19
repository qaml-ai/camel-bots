// Fix round 5 for Welcome's page: goodbyes that follow the welcome channel are checked when it moves, a bot role holding
// a permission the caller lacks is refused in words of its own, and the roles save reads the server's roles once.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommandPermission } from "../src/types.ts";
import { PAGE } from "../templates/lib/welcome/copy.ts";
import { IDS, PAGE_PEOPLE } from "./template-harness.ts";
import { act, card, discord, done, guide, ok, open, options, refused, setWelcome, settings } from "./templates-welcome-page-rig.ts";

const { user, rights } = PAGE_PEOPLE.manager;
const KEY = `${IDS.guildA}:${user.id}:`;

test("a role left out for a permission the caller lacks says so, not that it runs the server", () => {
  assert.equal(PAGE.roleCut.yours("Mod"), "Left out Mod: it has permissions you don't have.");
  assert.equal(PAGE.roleCut.powers("Mod"), "Left out Mod: it can moderate or change the server.");
});

test("moving the welcome channel checks the goodbye message too, when goodbyes are on and go there", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const rig = await open(t);
  // Bo may mention everyone in #general, not in #levels.
  permissions.set(KEY, ["manageServer", "view", "send"]);
  permissions.set(KEY + IDS.general, ["manageServer", "view", "send", "mentionEveryone"]);
  permissions.set(KEY + IDS.levels, ["manageServer", "view", "send"]);
  const save = (args: Record<string, unknown>) => rig.page("method", "welcome_save", args, { user, rights, guild: IDS.guildA });
  const move = { ...card, welcome_channel: IDS.levels };
  setWelcome(rig, { channel: IDS.general, goodbye: true, goodbyeChannel: null, goodbyeMessage: "Bye {name} @here" });
  // Only the goodbye message pings: the refusal says goodbyes follow the welcome channel (fix round 6), not the card's words.
  refused(await save(move), PAGE.refuse.everyoneMoved);
  assert.equal(settings(rig).channel, IDS.general);
  // The card's own words ping too: they are named first.
  refused(await save({ ...move, title: "Hello @everyone" }), PAGE.refuse.everyone);
  // With a goodbye channel of its own, or with goodbyes off, the goodbye stays where it was.
  setWelcome(rig, { goodbyeChannel: IDS.general });
  done(await save(move), PAGE.done.card);
  setWelcome(rig, { channel: IDS.general, goodbye: false, goodbyeChannel: null });
  done(await save(move), PAGE.done.card);
  assert.equal(settings(rig).channel, IDS.levels);
});

test("the roles save reads the server's roles once for its own checks", options, async t => {
  discord(t, IDS.general);
  const rig = await open(t);
  const run = await act(rig, "save", { part: "roles", welcome_roles: [], welcome_bot_roles: [], welcome_delay: 0 });
  done(run, PAGE.done.roles);
  // One read for the page's checks, and one in setup's checkPicks (shared with /welcome setup in Discord).
  assert.equal(run.calls.filter(call => call.method === "listRoles").length, 2);
});

test("moving the welcome channel when only a guide note pings names the notes", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const rig = await open(t);
  setWelcome(rig, { channel: IDS.general });
  // The owner saved a note with @everyone; Bo may not mention everyone in #levels.
  ok(await act(rig, "guide", { ...guide, welcome_guide: [{ channel: IDS.levels, note: "Read @everyone" }] }));
  permissions.set(KEY, ["manageServer", "view", "send"]);
  permissions.set(KEY + IDS.general, ["manageServer", "view", "send"]);
  permissions.set(KEY + IDS.levels, ["manageServer", "view", "send"]);
  const save = (args: Record<string, unknown>) => rig.page("method", "welcome_save", args, { user, rights, guild: IDS.guildA });
  refused(await save({ ...card, welcome_channel: IDS.levels }), PAGE.refuse.everyoneNotes);
  assert.equal(settings(rig).channel, IDS.general);
});
