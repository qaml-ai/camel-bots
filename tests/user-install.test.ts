// User-installable commands ("Add to my apps") on an own app: `userInstall` in the manifest registers the command for
// people's accounts too (src/discord/commands.ts appCommands), the app's install settings get a user install
// (apps.ts installLinkUpdate), an interaction run through someone's own install routes with `context: "user"` (only for
// a command that says so; interactions.ts routeApp), and there the host lets the bot only answer (host.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { BotManifest, CommandEvent, InteractionEvent } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter, USER_CONTEXT_ONLY } from "../src/discord/host.ts";
import { NOT_AVAILABLE, byUserInstall, route, routeApp } from "../src/discord/interactions.ts";
import { appCommands, manifestProblems as validateManifest } from "../src/discord/commands.ts";
import { BOT_PERMISSIONS, installLinkUpdate, userInstallUrl } from "../src/discord/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { sharedAppWarnings } from "../src/api/bots.ts";
import { InteractionType, type RawInteraction } from "../src/discord/api.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { BotManifestSchema } from "../src/runtime/bundle.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";

const APP = "700000000000000001";
const GUILD = "100000000000000001";
const ELSEWHERE = "100000000000000777";
const CHANNEL = "200000000000000001";
const USER = { id: "300000000000000001", username: "ana", global_name: "Ana" };

const manifest: BotManifest = {
  commands: [
    { name: "card", description: "Show your card", userInstall: true },
    { name: "roll", description: "Roll a die", dms: true },
    { name: "setup", description: "Set it up" },
    { name: "ban", description: "Ban", group: "mod", userInstall: true },
    { name: "kick", description: "Kick", group: "mod" },
    { name: "stats", description: "Stats", group: "info", userInstall: true },
    { name: "who", description: "Who", group: "info", userInstall: true },
  ],
};

test("userInstall registers a command for people's accounts too, usable in any server, DM or group DM; a group only when all of it is", () => {
  const defs = new Map(appCommands({ id: "mochi", name: "mochi", app: APP }, manifest).map(def => [def.name, [def.integration_types, def.contexts]]));
  assert.deepEqual(defs.get("card"), [[0, 1], [0, 1, 2]]);
  assert.deepEqual(defs.get("roll"), [[0], [0, 1]]);
  assert.deepEqual(defs.get("setup"), [[0], [0]]);
  assert.deepEqual(defs.get("mod"), [[0], [0]], "a group with a command that isn't user-installed stays in servers");
  assert.deepEqual(defs.get("info"), [[0, 1], [0, 1, 2]]);
});

test("userInstall is a boolean and never with requires (no member permissions where it is user-installed)", () => {
  const withRequires: BotManifest = { commands: [{ name: "purge", description: "Purge", userInstall: true, requires: ["manageMessages"] }] };
  assert.match(validateManifest(withRequires).join("\n"), /can't be user-installed/);
  assert.equal(BotManifestSchema.safeParse(withRequires).success, false);
  assert.equal(BotManifestSchema.safeParse({ commands: [{ name: "card", description: "Show your card", userInstall: true }] }).success, true);
  assert.match(validateManifest({ commands: [{ name: "card", description: "x", userInstall: "yes" as never }] }).join("\n"), /userInstall must be a boolean/);
});

test("the app's install settings get a user install with applications.commands when its bot has a userInstall command; never taken away", () => {
  const guild = { oauth2_install_params: { scopes: ["bot", "applications.commands"], permissions: String(BOT_PERMISSIONS) } };
  // Guild install only: the user install is added.
  assert.deepEqual(installLinkUpdate({ integration_types_config: { "0": guild } }, BOT_PERMISSIONS, { userInstall: true }), {
    kind: "update", body: { integration_types_config: { "0": guild, "1": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } } } },
  });
  // There already: current. Without userInstall: the guild install alone decides, and an owner's user install stays.
  const both = { integration_types_config: { "0": guild, "1": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } } } };
  assert.deepEqual(installLinkUpdate(both, BOT_PERMISSIONS, { userInstall: true }), { kind: "current" });
  assert.deepEqual(installLinkUpdate(both, BOT_PERMISSIONS), { kind: "current" });
  assert.deepEqual(installLinkUpdate({ integration_types_config: { "0": guild } }, BOT_PERMISSIONS), { kind: "current" });
  // A user install with no scopes yet gets applications.commands, keeping what else it has.
  const bare = installLinkUpdate({ integration_types_config: { "0": guild, "1": {} } }, BOT_PERMISSIONS, { userInstall: true });
  assert.equal(bare.kind, "update");
  assert.deepEqual((bare as { body: { integration_types_config: Record<string, unknown> } }).body.integration_types_config["1"], { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } });
  // A Custom URL install link is the owner's.
  assert.deepEqual(installLinkUpdate({ custom_install_url: "https://example.com", integration_types_config: {} }, BOT_PERMISSIONS, { userInstall: true }), { kind: "custom" });
});

/** A slash command (`name`) of the own app's, run in `guild` (null: a DM) through the given installs. */
function command(name: string, guild: string | null, owners: Record<string, string> | undefined, context: number): RawInteraction {
  return {
    id: snowflake(), application_id: APP, type: InteractionType.APPLICATION_COMMAND, token: "tok", channel_id: CHANNEL, context,
    ...(guild ? { guild_id: guild, member: { user: USER, roles: [], permissions: "0" } as never } : { user: USER }),
    ...(owners ? { authorizing_integration_owners: owners } : {}),
    data: { name, type: 1, options: [] },
  } as RawInteraction;
}

test("an interaction through someone's own install routes with context user, only for a userInstall command", async () => {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", APP);
  await directory.setManifest("mochi", manifest);
  const bot = (await directory.bot("mochi"))!;
  const viaUser = { "1": USER.id };
  // A server the app isn't in, a group DM: context user.
  for (const [guild, context] of [[ELSEWHERE, 0], [null, 2]] as const) {
    const routed = await routeApp(directory, bot, command("card", guild, viaUser, context));
    assert.ok(routed.ok && "event" in routed, JSON.stringify(routed));
    assert.equal((routed.event as CommandEvent).context, "user");
    assert.equal(routed.event.guild, guild);
  }
  // A command that isn't user-installed is refused there, whatever Discord still has registered.
  for (const name of ["setup", "roll"]) assert.deepEqual(await routeApp(directory, bot, command(name, ELSEWHERE, viaUser, 0)), { ok: false, message: NOT_AVAILABLE });
  // Where the app is installed (Discord names the server's install), no context, even with the user's install too.
  for (const owners of [{ "0": GUILD }, { "0": GUILD, "1": USER.id }, undefined] as Array<Record<string, string> | undefined>) {
    const routed = await routeApp(directory, bot, command("setup", GUILD, owners, 0));
    assert.ok(routed.ok && "event" in routed);
    assert.equal((routed.event as CommandEvent).context, undefined);
  }
  // Its DM with the bot: a userInstall command works there as a dms one does.
  const dm = await routeApp(directory, bot, command("card", null, { "0": "0" }, 1));
  assert.ok(dm.ok && "event" in dm && (dm.event as CommandEvent).context === undefined);
  assert.equal(byUserInstall(command("card", null, { "0": "0", "1": USER.id }, 1)), false);
  // There Discord may name only the user's install (a tap on a button the bot sent in its DM, #556): still not context
  // user, so its handler may do all it can, and a `dms` command isn't refused as user-installed.
  assert.equal(byUserInstall(command("roll", null, viaUser, 1)), false);
  const roll = await routeApp(directory, bot, command("roll", null, viaUser, 1));
  assert.ok(roll.ok && "event" in roll && (roll.event as CommandEvent).context === undefined, JSON.stringify(roll));
  const tap = await routeApp(directory, bot, { ...command("card", null, viaUser, 1), type: InteractionType.MESSAGE_COMPONENT, message: { id: snowflake() }, data: { custom_id: "b:mochi:ticket", component_type: 2 } } as RawInteraction);
  assert.ok(tap.ok && "event" in tap && (tap.event as InteractionEvent).context === undefined, JSON.stringify(tap));
  const submit = await routeApp(directory, bot, {
    ...command("card", null, viaUser, 1), type: InteractionType.MODAL_SUBMIT, message: { id: snowflake() },
    data: { custom_id: "f:mochi:ticketform:ticket", components: [] },
  } as RawInteraction);
  assert.ok(submit.ok && "event" in submit && (submit.event as InteractionEvent).context === undefined, JSON.stringify(submit));
  // A shared-app bot's event never says user (its commands are guild commands; camelBot's user install is /camel's).
  await directory.upsertBot({ id: "pip", name: "pip" });
  await directory.setManifest("pip", { commands: [{ name: "roll", description: "Roll" }] });
  await directory.bind("pip", GUILD, [CHANNEL]);
  const shared = await route(directory, { ...command("pip", GUILD, { "1": USER.id }, 0), data: { name: "pip", type: 1, options: [{ name: "roll", type: 1, options: [] }] } } as RawInteraction);
  assert.ok(shared.ok && "event" in shared);
  assert.equal((shared.event as CommandEvent).context, undefined);
});

const fake = await new FakeRest().start();
after(() => fake.stop());

function host(event: CommandEvent | InteractionEvent) {
  const directory = new MemoryBotDirectory();
  const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
  return new DiscordBotHost({
    rest, applicationId: APP, ownApp: true, directory, limiter: new SendLimiter({ limit: 1000 }), maxActionsPerEvent: 100,
    capabilities: { moderation: true, roles: true, channels: true, messages: true, history: true }, event,
  });
}

const commandEvent = (context?: "user"): CommandEvent => ({
  kind: "command", bot: "mochi", guild: ELSEWHERE, channel: CHANNEL, user: { id: USER.id, name: "Ana", avatar: "" }, at: Date.now(),
  interaction: { id: snowflake(), token: "tok" }, name: "card", options: {}, ...(context ? { context } : {}),
});

test("through someone's own install the bot can only answer: every other Discord call is refused before it reaches Discord", async () => {
  const event = commandEvent("user");
  const h = host(event);
  const before = fake.requests.length;
  const refused = async (call: string, run: () => Promise<unknown>) =>
    assert.rejects(run(), (e: unknown) => e instanceof HostError && e.message.includes(USER_CONTEXT_ONLY) && e.message.startsWith(call), call);
  await refused("send", () => h.send(CHANNEL, "hi"));
  await refused("dm", () => h.dm(USER.id, "hi"));
  await refused("react", () => h.react(CHANNEL, "200000000000000009", "👍"));
  await refused("kick", () => h.kick(ELSEWHERE, "300000000000000002", { reason: "x" }));
  await refused("ban", () => h.ban(ELSEWHERE, "300000000000000002", { reason: "x" }));
  await refused("addRole", () => h.addRole(ELSEWHERE, USER.id, "400000000000000001", {}));
  await refused("createChannel", () => h.createChannel({ name: "x" } as never));
  await refused("createThread", () => h.createThread(CHANNEL, { name: "x" } as never));
  await refused("deleteMessage", () => h.deleteMessage(CHANNEL, "200000000000000009", {}));
  await refused("fetchMessages", () => h.fetchMessages(CHANNEL, {}));
  await refused("fetchMember", () => h.fetchMember(ELSEWHERE, USER.id));
  await refused("getServer", () => h.getServer(ELSEWHERE));
  await refused("listMembers", () => h.listMembers(ELSEWHERE, {}));
  await refused("getChannel", () => h.getChannel(CHANNEL));
  await refused("edit", () => h.edit(CHANNEL, "200000000000000009", "changed"));
  await refused("delete", () => h.delete(CHANNEL, "200000000000000009"));
  assert.equal(fake.requests.length, before, "nothing reached Discord");
  // Answering works: through the interaction's webhook, never the bot's token in a channel.
  await h.reply(event, "your card");
  assert.equal(fake.find("PATCH", `/webhooks/${APP}/tok/messages/@original`).length, 1);
  assert.equal(fake.find("POST", `/channels/${CHANNEL}/messages`).length, 0);
  assert.equal(h.acted, true);
});

test("a click on a button of its answer there: it may edit or delete that message, nothing else", async () => {
  const event: InteractionEvent = {
    kind: "interaction", bot: "mochi", guild: ELSEWHERE, channel: CHANNEL, user: { id: USER.id, name: "Ana", avatar: "" }, at: Date.now(),
    interaction: { id: snowflake(), token: "tok2" }, customId: "next", message: { id: "200000000000000042" }, context: "user",
  };
  const h = host(event);
  await h.edit(CHANNEL, "200000000000000042", "page 2");
  assert.equal(fake.find("PATCH", `/webhooks/${APP}/tok2/messages/@original`).length, 1);
  await assert.rejects(h.edit(CHANNEL, "200000000000000043", "other"), (e: unknown) => e instanceof HostError && e.message.includes(USER_CONTEXT_ONLY));
  await assert.rejects(h.send(CHANNEL, "more"), (e: unknown) => e instanceof HostError && e.message.includes(USER_CONTEXT_ONLY));
  await h.delete(CHANNEL, "200000000000000042");
  assert.equal(fake.find("DELETE", `/webhooks/${APP}/tok2/messages/@original`).length, 1);
});

test("where its app is installed (no context) the same command's host is unrestricted", async () => {
  const h = host(commandEvent());
  await h.send(CHANNEL, "hi");
  assert.equal(fake.find("POST", `/channels/${CHANNEL}/messages`).length, 1);
});

test("the \"Add to my apps\" link installs the app to the person: integration type 1, its commands only", () => {
  const link = new URL(userInstallUrl(APP));
  assert.deepEqual([link.origin + link.pathname, link.searchParams.get("client_id"), link.searchParams.get("integration_type"), link.searchParams.get("scope"), link.searchParams.get("permissions")],
    ["https://discord.com/oauth2/authorize", APP, "1", "applications.commands", null]);
});

test("on the camel app, userInstall and dms do nothing: check and save warn and point to the bot's own app", () => {
  const [user, dms] = sharedAppWarnings(manifest, false);
  assert.match(user!, /^\/card, \/mod ban, \/info stats, \/info who: userInstall \("Add to my apps"\) does nothing on the camel app.*request_bot_token, then switch_app/);
  assert.match(dms!, /^\/roll: dms does nothing on the camel app/);
  assert.deepEqual(sharedAppWarnings(manifest, true), [], "its own app registers them");
  assert.deepEqual(sharedAppWarnings({ commands: [{ name: "setup", description: "Set it up" }] }, false), []);
});

test("a preview through someone's own install: the recording host lets the bot only answer, as live", async () => {
  const command = commandEvent("user");
  const recorded = new RecordingDiscordHost(command, { ownApp: true });
  await recorded.reply(command, "your card");
  for (const [call, run] of [["send", () => recorded.send(CHANNEL, "hi")], ["dm", () => recorded.dm(USER.id, "hi")], ["react", () => recorded.react(CHANNEL, "200000000000000009", "👍")],
    ["kick", () => recorded.kick(ELSEWHERE, "300000000000000002", { reason: "x" })], ["fetchMessages", () => recorded.fetchMessages(CHANNEL, {})], ["getServer", () => recorded.getServer(ELSEWHERE)]] as const) {
    await assert.rejects((run as () => Promise<unknown>)(), (e: unknown) => e instanceof HostError && e.message.startsWith(`${call}: `) && e.message.includes(USER_CONTEXT_ONLY), call);
  }
  // Its own reply is still not the button's message: live it can't edit that one either.
  const replied = recorded.actions[0] as { id: string };
  await assert.rejects(recorded.edit(CHANNEL, replied.id, "changed"), (e: unknown) => e instanceof HostError && e.message.includes(USER_CONTEXT_ONLY));
  assert.deepEqual(recorded.actions.map(action => action.type), ["reply"]);
  await recorded.keep(async () => "https://files.example/x");

  const click: InteractionEvent = {
    kind: "interaction", bot: "mochi", guild: ELSEWHERE, channel: CHANNEL, user: command.user, at: Date.now(),
    interaction: { id: snowflake(), token: "tok3" }, customId: "next", message: { id: "200000000000000042" }, context: "user",
  };
  const clicked = new RecordingDiscordHost(click, { ownApp: true });
  await clicked.edit(CHANNEL, "200000000000000042", "page 2");
  await assert.rejects(clicked.delete(CHANNEL, "200000000000000043"), (e: unknown) => e instanceof HostError && e.message.includes(USER_CONTEXT_ONLY));
  await clicked.delete(CHANNEL, "200000000000000042");
  assert.deepEqual(clicked.actions.map(action => action.type), ["edit", "delete"]);

  // Where its app is installed (no context), the preview is as before.
  const there = new RecordingDiscordHost(commandEvent(), { ownApp: true });
  await there.send(CHANNEL, "hi");
  assert.equal(there.actions[0]!.type, "send");
});
