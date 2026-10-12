import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BotManifest } from "../src/types.ts";
import { CommandRegistrar, ManifestError, botCommand, manifestProblems, readTopLevel } from "../src/discord/commands.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { bindBot, releaseBot, removeBot, saveBotProfile, unbindBot } from "../src/discord/admin.ts";
import { BotManifestSchema } from "../src/runtime/bundle.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { FakeRest } from "./discord/fakes.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";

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
      const command = { ...r.body, id: fake.nextId(), application_id: APP, version: "1", default_member_permissions: null, nsfw: false, contexts: null };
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
  assert.match(manifestProblems({ commands: many(26) })[0]!, /at most 25 commands/);
  const opts = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `o${i}`, description: "d", type: "string" as const }));
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", options: opts(26) }] }).join(), /at most 25 options/);
  assert.match(manifestProblems({ commands: [{ name: "Roll", description: "d" }] }).join(), /lowercase/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "" }] }).join(), /description/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d" }, { name: "c", description: "d" }] }).join(), /used twice/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", options: [{ name: "b", description: "d", type: "boolean", choices: [{ name: "x", value: "y" }] }] }] }).join(), /only string, integer and number/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", options: [{ name: "n", description: "d", type: "integer", choices: [{ name: "x", value: 1.5 }] }] }] }).join(), /must be of type integer/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", options: [{ name: "n", description: "d", type: "string", choices: Array.from({ length: 26 }, (_, i) => ({ name: `${i}`, value: `${i}` })) }] }] }).join(), /1-25 choices/);
  assert.match(manifestProblems({ commands: [{ name: "c", description: "d", options: [{ name: "n", description: "d", type: "role" as never }] }] }).join(), /type must be/);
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
  assert.match(withModal({ title: "x".repeat(46), fields: [{ id: "a", label: "A" }] }), /title must be 1-45/);
  assert.match(withModal({ title: "F", fields: [] }), /1-5 fields/);
  assert.match(withModal({ title: "F", fields: Array.from({ length: 6 }, (_, i) => ({ id: `f${i}`, label: "L" })) }), /1-5 fields/);
  assert.match(withModal({ title: "F", fields: [{ id: "a", label: "A" }, { id: "a", label: "B" }] }), /used twice/);
  assert.match(withModal({ title: "F", fields: [{ id: "a b", label: "A" }] }), /the id must be/);
  assert.match(withModal({ title: "F", fields: [{ id: "a", label: "x".repeat(46) }] }), /label must be 1-45/);
  assert.match(withModal({ title: "F", fields: [{ id: "a", label: "A", style: "long" }] }), /short or paragraph/);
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
