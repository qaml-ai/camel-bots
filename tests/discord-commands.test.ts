import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { COMMAND_PERMISSIONS, type BotManifest } from "../src/types.ts";
import {
  COMMAND_PERMISSION_BITS, CommandRegistrar, ManifestError, appCommands, botCommand, commandNamed, deniedCommand, fileTypeFits, manifestProblems, readResolved, readSubcommand, readTopLevel,
} from "../src/discord/commands.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { bindBot, releaseBot, removeBot, saveBotProfile, unbindBot } from "../src/discord/admin.ts";
import { BotManifestSchema } from "../src/runtime/bundle.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { FakeRest } from "./discord/fakes.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";

test("check/save retain dms and register own-app commands in bot DMs", () => {
  const manifest = BotManifestSchema.parse({ commands: [
    { name: "hello", description: "Hello", dms: true },
    { name: "server", description: "Server only", dms: false },
    { name: "one", description: "One", group: "all", dms: true },
    { name: "two", description: "Two", group: "all", dms: true },
    { name: "mixedone", description: "One", group: "mixed", dms: true },
    { name: "other", description: "Other", group: "mixed", dms: false },
  ] });
  const commands = appCommands({ id: "b1", name: "test" }, manifest);
  assert.deepEqual(commands.map(command => [command.name, command.contexts, command.integration_types]), [
    ["hello", [0, 1], [0]], ["server", [0], [0]], ["all", [0, 1], [0]], ["mixed", [0], [0]],
  ]);
  for (const dms of ["true", 1, null]) {
    assert.equal(BotManifestSchema.safeParse({ commands: [{ name: "hello", description: "Hello", dms }] }).success, false);
  }
  assert.equal(BotManifestSchema.safeParse({ commands: [{ name: "ban", description: "Ban", dms: true, requires: ["ban"] }] }).success, false);
});

/** A fake that keeps a guild's commands the way Discord does (and returns them with Discord's extra fields). */
const fake = await new FakeRest().start();
after(() => fake.stop());
let registered: Map<string, any>;
beforeEach(() => {
  fake.requests.length = 0;
  registered = new Map();
  fake.handler = (r) => {
    const base = `/applications/${APP}/guilds/${GUILD}/commands`;
    if (r.method === "GET" && r.path === base) return { body: [...registered.values()] };
    if (r.method === "POST" && r.path === base) {
      const command = { default_member_permissions: null, ...r.body, id: fake.nextId(), application_id: APP, version: "1", nsfw: false, contexts: null };
      registered.set(command.id, command);
      return { status: 201, body: command };
    }
    const m = /\/commands\/(\d+)$/.exec(r.path);
    if (m && r.method === "PATCH") {
      registered.set(m[1]!, { ...registered.get(m[1]!), ...r.body });
      return { body: registered.get(m[1]!) };
    }
    if (m && r.method === "DELETE") {
      registered.delete(m[1]!);
      return { status: 204 };
    }
    return { status: 404, body: { code: 10063, message: "Unknown" } };
  };
});

const roll: BotManifest = {
  commands: [
    {
      name: "roll",
      description: "Roll a die",
      options: [
        { name: "label", description: "What for", type: "string" },
        { name: "sides", description: "Sides", type: "integer", required: true, choices: [{ name: "d6", value: 6 }, { name: "d20", value: 20 }] },
      ],
    },
    { name: "count", description: "Count up" },
  ],
};

test("a bot is one top-level command; its commands are subcommands, required options first", () => {
  const def = botCommand({ id: "mochi1", name: "mochi" }, roll)!;
  assert.equal(def.name, "mochi");
  assert.deepEqual(
    def.options.map((o) => [o.type, o.name, o.options?.map((x) => x.name)]),
    [
      [1, "roll", ["sides", "label"]],
      [1, "count", []],
    ],
  );
  assert.deepEqual(def.options[0]!.options![0], { type: 4, name: "sides", description: "Sides", required: true, choices: [{ name: "d6", value: 6 }, { name: "d20", value: 20 }] });
  assert.equal(botCommand({ id: "mochi1", name: "mochi" }, { commands: [] }), null);
});

test("manifests are checked against Discord's limits", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `c${i}`, description: "d" }));
  assert.deepEqual(manifestProblems({ commands: many(25) }), []);
  assert.match(manifestProblems({ commands: many(26) })[0]!, /count 26 at the top, and Discord takes 25: put some commands in a group/);
  const opts = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `o${i}`, description: "d", type: "string" as const }));
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", options: opts(26) }] }).join(), /at most 25 options/);
  assert.match(manifestProblems({ commands: [{ name: "Roll", description: "d" }] }).join(), /lowercase/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "" }] }).join(), /description/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d" }, { name: "c", description: "d" }] }).join(), /used twice/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", options: [{ name: "b", description: "d", type: "boolean", choices: [{ name: "x", value: "y" }] }] }] }).join(), /only string, integer and number/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", options: [{ name: "n", description: "d", type: "integer", choices: [{ name: "x", value: 1.5 }] }] }] }).join(), /must be of type integer/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", options: [{ name: "n", description: "d", type: "string", choices: Array.from({ length: 26 }, (_, i) => ({ name: `${i}`, value: `${i}` })) }] }] }).join(), /1-25 choices/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", options: [{ name: "n", description: "d", type: "emoji" as never }] }] }).join(), /type must be/);
});

test("the 8000-character total is enforced across subcommands, options and choices", () => {
  const big: BotManifest = {
    commands: Array.from({ length: 25 }, (_, i) => ({
      name: `c${i}`,
      description: "d".repeat(100),
      options: Array.from({ length: 3 }, (_, j) => ({ name: `o${j}`, description: "x".repeat(100), type: "string" as const })),
    })),
  };
  assert.deepEqual(manifestProblems(big), []);
  assert.throws(() => botCommand({ id: "a", name: "a" }, big), (e: unknown) => e instanceof ManifestError && /8000/.test(e.message));
});

test("check (the manifest's schema) refuses commands past Discord's 8000 characters, which publishing would; with groups and choices counted", () => {
  const big: BotManifest = {
    commands: Array.from({ length: 25 }, (_, i) => ({
      name: `c${i}`,
      description: "d".repeat(100),
      options: Array.from({ length: 3 }, (_, j) => ({ name: `o${j}`, description: "x".repeat(100), type: "string" as const })),
    })),
  };
  assert.match(BotManifestSchema.safeParse(big).error!.issues.map((i) => i.message).join(), /add up to about \d+ characters.*Discord takes 8000 at most/);
  // Choices count, names and values.
  const choices = (n: number): BotManifest => ({ commands: [{ name: "pick", description: "Pick", options: [{ name: "what", description: "What", type: "string", choices: Array.from({ length: 25 }, (_, k) => ({ name: `${"n".repeat(90)}${k}`, value: `${"v".repeat(90)}${k}` })) }] }, ...Array.from({ length: n }, (_, i) => ({ name: `g${i}`, description: "d".repeat(100), group: "more", options: [{ name: "o", description: "x".repeat(100), type: "string" as const }] }))] });
  assert.equal(BotManifestSchema.safeParse(choices(0)).success, true);
  assert.equal(BotManifestSchema.safeParse(choices(25)).success, false);
  // Whatever passes the check registers, under a bot name and description as long as they get.
  const fits: BotManifest = { commands: big.commands!.slice(0, 18) };
  assert.equal(BotManifestSchema.safeParse(fits).success, true);
  assert.doesNotThrow(() => botCommand({ id: "a", name: "a".repeat(32), description: "b".repeat(100) }, fits));
});

test("registration creates, then is a no-op, then patches, then deletes", async () => {
  const d = new MemoryBotDirectory();
  await d.upsertBot({ id: "mochi1", name: "mochi", description: "Mochi the cat" });
  await d.upsertBot({ id: "rex1", name: "rex" });
  await d.bind("mochi1", GUILD, []);
  await d.bind("rex1", GUILD, []);
  await d.setManifest("mochi1", roll);
  await d.setManifest("rex1", { commands: [{ name: "fetch", description: "Fetch the ball" }] });
  const registrar = new CommandRegistrar({ rest: new DiscordRest({ token: "t", baseUrl: fake.url }), applicationId: APP, directory: d });

  const first = await registrar.syncGuild(GUILD);
  assert.deepEqual(first.created.sort(), ["mochi", "rex"]);
  assert.deepEqual([...registered.values()].map((c) => c.name).sort(), ["mochi", "rex"]);

  fake.requests.length = 0;
  const again = await registrar.syncGuild(GUILD);
  assert.deepEqual(again.unchanged.sort(), ["mochi", "rex"]);
  assert.deepEqual(fake.requests.map((r) => r.method), ["GET"], "an unchanged guild only reads");

  await d.setManifest("mochi1", { commands: [{ name: "roll", description: "Roll two dice" }] });
  const changed = await registrar.registerBot("mochi1");
  assert.deepEqual(changed[0]!.updated, ["mochi"]);
  assert.deepEqual(changed[0]!.unchanged, ["rex"]);

  // Requiring a permission (or no longer) is a change Discord must hear of.
  await d.setManifest("mochi1", { commands: [{ name: "roll", description: "Roll two dice", requires: ["manageServer"] }] });
  assert.deepEqual((await registrar.syncGuild(GUILD)).updated, ["mochi"]);
  assert.equal([...registered.values()].find((c) => c.name === "mochi").default_member_permissions, String(1n << 5n));
  assert.deepEqual((await registrar.syncGuild(GUILD)).unchanged.sort(), ["mochi", "rex"]);
  await d.setManifest("mochi1", { commands: [{ name: "roll", description: "Roll two dice" }] });
  assert.deepEqual((await registrar.syncGuild(GUILD)).updated, ["mochi"]);
  assert.equal([...registered.values()].find((c) => c.name === "mochi").default_member_permissions, null);

  await d.unbind("rex1", GUILD);
  const removed = await registrar.syncGuild(GUILD);
  assert.deepEqual(removed.deleted, ["rex"]);
  assert.deepEqual([...registered.values()].map((c) => c.name), ["mochi"]);
});

test("an invalid manifest is reported and its registered command left alone; concurrent syncs serialize", async () => {
  const d = new MemoryBotDirectory();
  await d.upsertBot({ id: "mochi1", name: "mochi" });
  await d.bind("mochi1", GUILD, []);
  await d.setManifest("mochi1", roll);
  const registrar = new CommandRegistrar({ rest: new DiscordRest({ token: "t", baseUrl: fake.url }), applicationId: APP, directory: d });
  const [a, b] = await Promise.all([registrar.syncGuild(GUILD), registrar.syncGuild(GUILD)]);
  assert.deepEqual([a.created, b.unchanged], [["mochi"], ["mochi"]], "the second sync saw the first one's result");

  await d.setManifest("mochi1", { commands: [{ name: "Bad Name", description: "d" }] });
  const result = await registrar.syncGuild(GUILD);
  assert.equal(result.errors[0]!.bot, "mochi1");
  assert.deepEqual(result.deleted, []);
  assert.equal(registered.size, 1);
});

test("a bot without a release or commands has no command", async () => {
  const d = new MemoryBotDirectory();
  await d.upsertBot({ id: "mochi1", name: "mochi" });
  await d.bind("mochi1", GUILD, []);
  const registrar = new CommandRegistrar({ rest: new DiscordRest({ token: "t", baseUrl: fake.url }), applicationId: APP, directory: d });
  const result = await registrar.syncGuild(GUILD);
  assert.deepEqual([result.created, result.errors], [[], []]);
});

test("manifest modals and ephemeral flags are checked against Discord's limits", () => {
  const withModal = (modal: unknown, extra: object = {}) => manifestProblems({ commands: [{ name: "c", description: "d", modal: modal as never, ...extra }] }).join("; ");
  assert.equal(withModal({ title: "Form", fields: [{ id: "a", label: "A" }] }), "");
  assert.equal(withModal({ title: "Form", fields: [{ id: "a", label: "A", style: "paragraph", required: false, placeholder: "p", min: 0, max: 4000 }] }), "");
  assert.match(withModal({ title: "x".repeat(46), fields: [{ id: "a", label: "A" }] }), /title is 46 characters; the limit is 45/);
  assert.match(withModal({ title: "F", fields: [] }), /fields needs 1 to 5/);
  assert.match(withModal({ title: "F", fields: Array.from({ length: 6 }, (_, i) => ({ id: `f${i}`, label: "L" })) }), /fields has 6 items; the limit is 5/);
  assert.match(withModal({ title: "F", fields: [{ id: "a", label: "A" }, { id: "a", label: "B" }] }), /used twice/);
  assert.match(withModal({ title: "F", fields: [{ id: "a b", label: "A" }] }), /id must be 1-40 letters/);
  assert.match(withModal({ title: "F", fields: [{ id: "a", label: "x".repeat(46) }] }), /label is 46 characters; the limit is 45/);
  assert.match(withModal({ title: "F", fields: [{ id: "a", label: "A", style: "long" }] }), /style must be "short" or "paragraph"/);
  assert.match(withModal({ title: "F", fields: [{ id: "a", label: "A", min: 10, max: 5 }] }), /max must be/);
  assert.match(withModal({ title: "F", fields: [{ id: "a", label: "A", max: 4001 }] }), /max must be/);
  assert.match(withModal({ title: "F", fields: [{ id: "a", label: "A" }] }, { options: [{ name: "o", description: "d", type: "string" }] }), /a command with a modal has no options/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", ephemeral: "yes" as never }] }).join(), /ephemeral must be a boolean/);
  assert.deepEqual(manifestProblems({ commands: [{ name: "würfeln", description: "d" }] }), [], "lowercase letters of any script, as Discord and the runtime allow");
});

test("an attachment option registers as Discord's type 11, without choices, in the manifest schema and the check alike", () => {
  const upload: BotManifest = { commands: [{ name: "upload", description: "d", options: [{ name: "file", description: "The file", type: "attachment", required: true }] }] };
  assert.deepEqual(manifestProblems(upload), []);
  assert.equal(BotManifestSchema.safeParse(upload).success, true);
  assert.deepEqual(botCommand({ id: "mochi1", name: "mochi" }, upload)!.options[0]!.options, [{ type: 11, name: "file", description: "The file", required: true }]);
  const choosy = { commands: [{ name: "c", description: "d", options: [{ name: "f", description: "d", type: "attachment" as const, choices: [{ name: "x", value: "y" }] }] }] };
  assert.match(manifestProblems(choosy).join(), /only string, integer and number options have choices/);
  // A bring-your-own app's top-level command reads it the same way.
  const file = { id: "700000000000000001", filename: "a.txt", url: "https://cdn.discordapp.com/a.txt", size: 2 };
  assert.deepEqual(readTopLevel("upload", [{ name: "file", type: 11, value: file.id }], { attachments: { [file.id]: file } }), {
    name: "upload", options: { file: { id: file.id, name: "a.txt", url: file.url, contentType: null, size: 2 } },
  });
});

test("groups: /<bot> <group> <command> on the shared app and /<group> <command> on an own app, read back to the command; 100 commands, 25 at the top and in a group", () => {
  const many = (n: number, group?: string, from = 0) => Array.from({ length: n }, (_, i) => ({ name: `c${from + i}`, description: "d", ...(group ? { group } : {}) }));
  // 100: 21 at the top, three groups of 25 and a group of 4 (25 at the top).
  const full: BotManifest = { commands: [...many(21), ...many(25, "a", 100), ...many(25, "b", 200), ...many(25, "c", 300), ...many(4, "d", 400)] };
  assert.equal(full.commands!.length, 100);
  assert.deepEqual(manifestProblems(full), []);
  assert.equal(BotManifestSchema.safeParse(full).success, true);
  assert.match(manifestProblems({ commands: [...full.commands!, { name: "extra", description: "d", group: "d" }] }).join(), /at most 100 commands/);
  assert.match(manifestProblems({ commands: many(26, "a") }).join(), /group a has 26 commands; a group takes 25/);
  assert.match(manifestProblems({ commands: [{ name: "mod", description: "d" }, { name: "ban", description: "d", group: "mod" }] }).join(), /mod is both a command and a group/);
  assert.match(manifestProblems({ commands: [{ name: "ban", description: "d", group: "Mod" }] }).join(), /the group must be/);
  assert.match(BotManifestSchema.safeParse({ commands: [{ name: "x", description: "d", group: "g" }, { name: "x", description: "d", group: "g" }] }).error!.issues[0]!.message, /unique within its group/);
  assert.match(BotManifestSchema.safeParse({ commands: many(26) }).error!.issues.map((i) => i.message).join(), /put some commands in a group/);

  const mod: BotManifest = { commands: [
    { name: "roll", description: "Roll" },
    { name: "ban", description: "Ban someone", group: "mod", requires: ["ban"], options: [{ name: "who", description: "Who", type: "user", required: true }] },
    { name: "help", description: "Help" },
    { name: "kick", description: "Kick someone", group: "mod", requires: ["ban", "kick"] },
  ] };
  const shared = botCommand({ id: "mochi1", name: "mochi" }, mod)!;
  // In the manifest's order: a group where its first command is.
  assert.deepEqual(shared.options.map((o) => [o.type, o.name, o.options?.map((x) => x.name)]), [[1, "roll", []], [2, "mod", ["ban", "kick"]], [1, "help", []]]);
  assert.equal(shared.options[1]!.description, "mod: ban, kick");
  assert.equal(shared.default_member_permissions, null, "roll needs nothing, so everyone sees /mochi");
  const own = appCommands({ id: "mochi1", name: "mochi" }, mod);
  assert.deepEqual(own.map((c) => [c.name, c.options.map((o) => [o.type, o.name])]), [["roll", []], ["mod", [[1, "ban"], [1, "kick"]]], ["help", []]]);
  assert.equal(own[1]!.default_member_permissions, String(COMMAND_PERMISSION_BITS.ban), "a group is hidden from those who lack what all its commands need");

  // Read back: the subcommand's name and its group.
  const sub = readSubcommand([{ name: "mod", type: 2, options: [{ name: "ban", type: 1, options: [{ name: "who", type: 6, value: "300000000000000002" }] }] }]);
  assert.deepEqual(sub, { name: "ban", group: "mod", options: { who: "300000000000000002" } });
  assert.deepEqual(readTopLevel("mod", [{ name: "kick", type: 1, options: [] }]), { name: "kick", group: "mod", options: {} });
  assert.deepEqual(readTopLevel("roll", [{ name: "sides", type: 4, value: 6 }]), { name: "roll", options: { sides: 6 } });
  assert.equal(readSubcommand([{ name: "mod", type: 2, options: [{ name: "x", type: 2, options: [] }] }]), null, "no group in a group");
});

test("two groups may each have a command of one name (mod setup, verify setup): registered under each, read back with its group; a form needs a name of its own", () => {
  const manifest: BotManifest = { commands: [
    { name: "setup", description: "Set up moderation", group: "mod" },
    { name: "setup", description: "Set up verification", group: "verify" },
    { name: "setup", description: "Set up the bot" },
  ] };
  assert.deepEqual(manifestProblems(manifest), []);
  assert.equal(BotManifestSchema.safeParse(manifest).success, true);
  const shared = botCommand({ id: "mochi1", name: "mochi" }, manifest)!;
  assert.deepEqual(shared.options.map((o) => [o.name, o.options?.map((x) => x.name)]), [["mod", ["setup"]], ["verify", ["setup"]], ["setup", []]]);
  assert.deepEqual(appCommands({ id: "mochi1", name: "mochi" }, manifest).map((c) => [c.name, c.options.map((o) => o.name)]), [["mod", ["setup"]], ["verify", ["setup"]], ["setup", []]]);
  assert.deepEqual(readSubcommand([{ name: "verify", type: 2, options: [{ name: "setup", type: 1, options: [] }] }]), { name: "setup", group: "verify", options: {} });
  // Twice in one group, or a form on a shared name (its submit carries the name alone), is refused.
  assert.match(manifestProblems({ commands: [{ name: "setup", description: "d", group: "mod" }, { name: "setup", description: "d", group: "mod" }] }).join(), /the name is used twice in group mod/);
  const form: BotManifest = { commands: [{ name: "setup", description: "d", group: "mod", modal: { title: "Setup", fields: [{ id: "x", label: "X" }] } }, { name: "setup", description: "d", group: "verify" }] };
  assert.match(manifestProblems(form).join(), /opens a form, whose submit carries only its name, and another command has that name too/);
  assert.match(BotManifestSchema.safeParse(form).error!.issues.map((i) => i.message).join(), /needs a name no other command has/);
  // How a preview names one: by name when it is the only one, else with its group first.
  assert.equal(commandNamed(manifest.commands!, "verify setup"), manifest.commands![1]);
  assert.match(String(commandNamed(manifest.commands!, "setup")), /3 commands are named setup: say which with its group first \("mod setup", "verify setup", "setup"\)/);
  assert.equal(commandNamed(manifest.commands!, "nope"), undefined);
  const roll = { name: "roll", group: "dice" };
  assert.equal(commandNamed([roll], "roll"), roll, "a name only one command has needs no group");
});

test("role and mentionable options register as Discord's types 8 and 9, without choices; their ids resolve to names", () => {
  const give: BotManifest = { commands: [{ name: "give", description: "d", options: [
    { name: "role", description: "Which role", type: "role", required: true }, { name: "who", description: "Whom to ping", type: "mentionable" },
  ] }] };
  assert.deepEqual(manifestProblems(give), []);
  assert.equal(BotManifestSchema.safeParse(give).success, true);
  assert.deepEqual(botCommand({ id: "mochi1", name: "mochi" }, give)!.options[0]!.options!.map((o) => o.type), [8, 9]);
  const choosy = { commands: [{ name: "c", description: "d", options: [{ name: "r", description: "d", type: "role" as const, choices: [{ name: "x", value: "y" }] }] }] };
  assert.match(manifestProblems(choosy).join(), /only string, integer and number options have choices/);

  // Values stay ids; `resolved` names them: a member's display name and avatar, a role's and a channel's name, nothing more.
  const raw = {
    users: { "300000000000000002": { id: "300000000000000002", username: "bo", global_name: "Bo", avatar: "abc" }, "300000000000000003": { id: "300000000000000003", username: "helper", bot: true } },
    members: { "300000000000000002": { nick: "Bobby", permissions: "8" } },
    roles: { "400000000000000001": { id: "400000000000000001", name: "Moderator", color: 1, permissions: "8" } },
    channels: { "200000000000000009": { id: "200000000000000009", name: "logs", type: 0, permissions: "1" } },
  };
  assert.deepEqual(readSubcommand([{ name: "give", type: 1, options: [{ name: "role", type: 8, value: "400000000000000001" }, { name: "who", type: 9, value: "300000000000000002" }] }], raw)!.options,
    { role: "400000000000000001", who: "300000000000000002" });
  assert.deepEqual(readResolved(raw), {
    users: {
      "300000000000000002": { id: "300000000000000002", name: "Bobby", avatar: "https://cdn.discordapp.com/avatars/300000000000000002/abc.png?size=256" },
      "300000000000000003": { id: "300000000000000003", name: "helper", avatar: "https://cdn.discordapp.com/embed/avatars/0.png", bot: true },
    },
    roles: { "400000000000000001": { id: "400000000000000001", name: "Moderator" } },
    channels: { "200000000000000009": { id: "200000000000000009", name: "logs" } },
  });
  assert.equal(readResolved({}), undefined);
  assert.equal(readResolved(undefined), undefined);
});

test("requires: checked, set on Discord's commands (the shared app's only for what all its subcommands need), and enforced", () => {
  assert.deepEqual([...COMMAND_PERMISSIONS].sort(), Object.keys(COMMAND_PERMISSION_BITS).sort(), "the schema's names are the bits'");
  const mod: BotManifest = { commands: [
    { name: "purge", description: "d", requires: ["manageMessages"] },
    { name: "ban", description: "d", requires: ["manageMessages", "ban"] },
  ] };
  assert.deepEqual(manifestProblems(mod), []);
  assert.equal(BotManifestSchema.safeParse(mod).success, true);
  for (const requires of [[], ["owner"], ["ban", "ban"]] as never[]) {
    const bad = { commands: [{ name: "x", description: "d", requires }] };
    assert.match(manifestProblems(bad).join(), /requires/, JSON.stringify(requires));
    assert.equal(BotManifestSchema.safeParse(bad).success, false, JSON.stringify(requires));
  }
  // Own app: each command its own. Shared app: the top-level command needs what every subcommand needs (Manage
  // Messages, 1 << 13), and nothing when one subcommand needs nothing.
  assert.deepEqual(appCommands({ id: "m", name: "m" }, mod).map((c) => c.default_member_permissions), [String(1n << 13n), String((1n << 13n) | (1n << 2n))]);
  assert.equal(botCommand({ id: "m", name: "m" }, mod)!.default_member_permissions, String(1n << 13n));
  assert.equal(botCommand({ id: "m", name: "m" }, { commands: [...mod.commands!, { name: "help", description: "d" }] })!.default_member_permissions, null);
  assert.equal(botCommand({ id: "m", name: "m" }, { commands: [{ name: "a", description: "d", requires: ["kick"] }, { name: "b", description: "d", requires: ["ban"] }] })!.default_member_permissions, null, "never \"0\" (admins only) when they share nothing");

  const ban = mod.commands![1]!;
  assert.equal(deniedCommand(ban, { permissions: String((1n << 13n) | (1n << 2n)) }), null);
  assert.equal(deniedCommand(ban, { permissions: "8" }), null, "Administrator has every permission");
  assert.equal(deniedCommand(ban, { permissions: String(1n << 13n) }), "You need Ban Members to use this command.");
  assert.equal(deniedCommand(ban, undefined), "You need Manage Messages and Ban Members to use this command.");
  assert.equal(deniedCommand({ name: "help", description: "d" } as never, undefined), null);
});

test("an attachment option's fileTypes: Discord's groups or extensions, 10 at most, registered as file_types in lowercase", () => {
  const doc = (fileTypes: unknown, type = "attachment") => ({ commands: [{ name: "doc", description: "d", options: [{ name: "f", description: "d", type, fileTypes }] }] }) as BotManifest;
  assert.deepEqual(manifestProblems(doc(["image", ".PDF", ".pdf"])), []);
  assert.equal(BotManifestSchema.safeParse(doc(["image", ".PDF"])).success, true);
  assert.deepEqual(botCommand({ id: "m", name: "m" }, doc(["image", ".PDF", ".pdf"]))!.options[0]!.options![0]!.file_types, ["image", ".pdf"]);
  for (const bad of [[], ["pdf"], ["images"], ["application/pdf"], Array.from({ length: 11 }, (_, i) => `.x${i}`)]) {
    assert.match(manifestProblems(doc(bad)).join(), /fileTypes must be/, JSON.stringify(bad));
    assert.equal(BotManifestSchema.safeParse(doc(bad)).success, false, JSON.stringify(bad));
  }
  assert.match(manifestProblems(doc(["image"], "string")).join(), /only attachment options have fileTypes/);
  assert.equal(BotManifestSchema.safeParse(doc(["image"], "string")).success, false);
  // The picker decides by extension; a group by the file's type.
  assert.equal(fileTypeFits(undefined, { name: "a.exe", contentType: null }), true);
  assert.equal(fileTypeFits([".pdf"], { name: "A.PDF", contentType: null }), true);
  assert.equal(fileTypeFits(["image"], { name: "cat.png", contentType: "image/png" }), true);
  assert.equal(fileTypeFits(["image", ".pdf"], { name: "song.mp3", contentType: "audio/mpeg" }), false);
});

test("a channel option's channelTypes: the picker's kinds, registered as Discord's channel_types (a /join's voice channels)", () => {
  const join = (channelTypes: unknown, type = "channel") => ({ commands: [{ name: "join", description: "d", options: [{ name: "channel", description: "d", type, channelTypes }] }] }) as BotManifest;
  assert.deepEqual(manifestProblems(join(["voice"])), []);
  assert.equal(BotManifestSchema.safeParse(join(["voice", "stage"])).success, true);
  assert.deepEqual(botCommand({ id: "m", name: "m" }, join(["voice"]))!.options[0]!.options![0]!.channel_types, [2]);
  assert.deepEqual(botCommand({ id: "m", name: "m" }, join(["thread", "text", "text"]))!.options[0]!.options![0]!.channel_types, [0, 10, 11, 12]);
  // An own app's command has them too.
  assert.deepEqual(appCommands({ id: "m", name: "m" }, join(["voice", "stage"]))[0]!.options[0]!.channel_types, [2, 13]);
  // None: every channel, as before (and nothing new to register for bots without them).
  assert.equal("channel_types" in botCommand({ id: "m", name: "m" }, join(undefined))!.options[0]!.options![0]!, false);
  for (const bad of [[], ["vc"], [2]]) {
    assert.match(manifestProblems(join(bad)).join(), /channelTypes must list some of text, voice/, JSON.stringify(bad));
    assert.equal(BotManifestSchema.safeParse(join(bad)).success, false, JSON.stringify(bad));
  }
  assert.match(manifestProblems(join(["voice"], "string")).join(), /only channel options have channelTypes/);
  assert.equal(BotManifestSchema.safeParse(join(["voice"], "string")).success, false);
});

test("the runtime's manifest schema takes the same ephemeral and modal shapes", () => {
  const ok = { commands: [{ name: "feedback", description: "d", ephemeral: true, modal: { title: "F", fields: [{ id: "text", label: "Text", style: "paragraph" as const }] } }] };
  assert.equal(BotManifestSchema.safeParse(ok).success, true);
  assert.equal(BotManifestSchema.safeParse({ commands: [{ ...ok.commands[0], options: [{ name: "o", description: "d", type: "string" }] }] }).success, false);
  assert.equal(BotManifestSchema.safeParse({ commands: [{ ...ok.commands[0], modal: { title: "F", fields: [] } }] }).success, false);
  assert.equal(BotManifestSchema.safeParse({ commands: [{ ...ok.commands[0], modal: { title: "F", fields: [{ id: "a", label: "A", extra: 1 }] } }] }).success, false);
});

test("admin: bind, release, rename, rollback, unbind and remove keep Discord's commands in step", async () => {
  const directory = new MemoryBotDirectory();
  const admin = { directory, registrar: new CommandRegistrar({ rest: new DiscordRest({ token: "t", baseUrl: fake.url }), applicationId: APP, directory }) };
  const names = () => [...registered.values()].map((c) => c.name).sort();

  await saveBotProfile(admin, { id: "mochi1", name: "mochi" });
  assert.deepEqual((await bindBot(admin, "mochi1", GUILD, []))!.created, [], "no release, no command");
  await releaseBot(admin, "mochi1", roll);
  assert.deepEqual(names(), ["mochi"]);

  await saveBotProfile(admin, { id: "mochi1", name: "mochiko" });
  assert.deepEqual(names(), ["mochiko"], "a rename renames the command");

  await releaseBot(admin, "mochi1", { commands: [{ name: "count", description: "Count" }] });
  const command = [...registered.values()][0];
  assert.deepEqual(command.options.map((o: { name: string }) => o.name), ["count"]);

  // A manifest Discord can't take is refused before it is saved.
  const huge: BotManifest = { commands: Array.from({ length: 25 }, (_, i) => ({ name: `c${i}`, description: "d".repeat(100), options: Array.from({ length: 3 }, (_, j) => ({ name: `o${j}`, description: "x".repeat(100), type: "string" as const })) })) };
  await assert.rejects(releaseBot(admin, "mochi1", huge), ManifestError);
  assert.deepEqual((await directory.manifest("mochi1"))!.commands!.map((c) => c.name), ["count"]);

  await releaseBot(admin, "mochi1", null);
  assert.deepEqual(names(), [], "rolled back to no release");
  await releaseBot(admin, "mochi1", roll);
  assert.deepEqual((await unbindBot(admin, "mochi1", GUILD))!.deleted, ["mochiko"]);
  await bindBot(admin, "mochi1", GUILD, []);
  assert.deepEqual(names(), ["mochiko"]);
  assert.deepEqual((await removeBot(admin, "mochi1")).map((r) => r.deleted), [["mochiko"]]);
  assert.deepEqual(names(), []);
  await assert.rejects(releaseBot(admin, "mochi1", roll), /unknown bot/);
});
