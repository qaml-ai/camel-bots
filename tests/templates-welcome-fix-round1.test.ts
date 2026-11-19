// Fix round 1 for Welcome's page: bot roles checked as /settings checks them, a deleted Start here card is "not posted"
// and not a refusal, the joins note, and @everyone needing Mention Everyone in the welcome channel.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PREVIEW_ROLES } from "../src/app/preview.ts";
import type { CommandPermission } from "../src/types.ts";
import { PAGE } from "../templates/lib/welcome/copy.ts";
import { IDS, PAGE_PEOPLE } from "./template-harness.ts";
import { act, card, discord, done, ok, open, options, read, refused, settings, state } from "./templates-welcome-page-rig.ts";

test("bot roles are checked as /settings checks them, and changing only the delay never drops one", options, async t => {
  discord(t);
  const rig = await open(t);
  const moderator = PREVIEW_ROLES[0]!.id;
  // A role with staff powers: join roles leave it out, bots' roles keep it (as /settings does).
  const saved = await act(rig, "save", { part: "roles", welcome_roles: [], welcome_bot_roles: [moderator], welcome_delay: 0 });
  done(saved, PAGE.done.roles);
  assert.deepEqual(settings(rig).botRoles, [moderator]);
  done(await act(rig, "save", { part: "roles", welcome_roles: [], welcome_bot_roles: [moderator], welcome_delay: 600_000 }), PAGE.done.roles);
  assert.deepEqual([settings(rig).botRoles, settings(rig).roleDelay], [[moderator], 600_000]);
  // A role that isn't in this server is still refused.
  const before = settings(rig);
  const bad = await act(rig, "save", { part: "roles", welcome_roles: [], welcome_bot_roles: ["200000000000000077"], welcome_delay: 0 });
  assert.equal(bad.outcome.ok, false);
  assert.deepEqual(settings(rig), before);
});

test("a Start here card deleted in Discord is the not-posted state: saves succeed and the overview says to post it again", options, async t => {
  discord(t);
  const rig = await open(t);
  done(await act(rig, "send", { what: "start", welcome_post_channel: IDS.general }));
  assert.equal(state(rig).start.ok, true);
  rig.refusals.set("edit", "Discord refused it: 404 (10008) Unknown Message");
  done(await act(rig, "save", card), PAGE.done.card);
  assert.equal(settings(rig).accent, card.welcome_color, "the save stood");
  assert.deepEqual([state(rig).start.ok, state(rig).start.gone], [false, true]);
  assert.equal((await read(rig, "overview")).start_line, PAGE.startGone);
  // The next save doesn't try to redraw it.
  const again = await act(rig, "save", { ...card, welcome_color: 0x345678 });
  done(again, PAGE.done.card);
  assert.ok(!again.calls.some(call => call.method === "edit"));
  rig.refusals.clear();
  // Posting it again makes it live.
  done(await act(rig, "send", { what: "start", welcome_post_channel: IDS.general }));
  assert.equal(state(rig).start.ok, true);
});

test("a Start here card the bot may not edit is still a refusal", options, async t => {
  discord(t);
  const rig = await open(t);
  done(await act(rig, "send", { what: "start", welcome_post_channel: IDS.general }));
  rig.refusals.set("edit", "Discord refused it: 403 (50001) Missing Access");
  refused(await act(rig, "save", card), PAGE.refuse.startEdit);
});

test("the joins note no longer says a test checks joins", options, async t => {
  discord(t);
  const rig = await open(t);
  const joins = (await read(rig, "overview")).checks.find((row: any) => row.id === "joins");
  assert.match(joins.text, /checked when someone joins/);
  assert.doesNotMatch(joins.text, /send a test/i);
});

test("@everyone and @here in the card words need Mention Everyone in the welcome channel", options, async t => {
  const permissions = new Map<string, CommandPermission[]>();
  discord(t, IDS.general, permissions);
  const rig = await open(t);
  const { user, rights } = PAGE_PEOPLE.manager;
  const key = `${IDS.guildA}:${user.id}:`;
  permissions.set(key, ["manageServer", "view", "send"]);
  permissions.set(key + IDS.general, ["manageServer", "view", "send"]);
  const asManager = (args: Record<string, unknown>) => rig.page("method", "welcome_save", args, { user, rights, guild: IDS.guildA });
  for (const words of [{ message: "Hi @everyone, welcome." }, { title: "Hello @here" }]) {
    const run = await asManager({ ...card, ...words });
    refused(run, PAGE.refuse.everyone);
    assert.deepEqual(settings(rig), {});
  }
  permissions.set(key + IDS.general, ["manageServer", "view", "send", "mentionEveryone"]);
  done(await asManager({ ...card, message: "Hi @everyone, welcome." }), PAGE.done.card);
  assert.equal(settings(rig).message, "Hi @everyone, welcome.");
  // Words already saved stay savable by someone without the permission.
  permissions.set(key + IDS.general, ["manageServer", "view", "send"]);
  done(await asManager({ ...card, message: "Hi @everyone, welcome.", welcome_color: 0x111111 }), PAGE.done.card);
});
