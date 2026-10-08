import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BotManifest } from "../src/types.ts";
import { CommandRegistrar, ManifestError, botCommand, manifestProblems } from "../src/discord/commands.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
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
