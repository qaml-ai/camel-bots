// Pure registration tests: no database, server or network.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BotManifest, ServerCommand } from "../src/types.ts";
import { botCommand, CommandRegistrar, commandCharacters, mergeServerCommands, syncAppGuildCommands, canonical } from "../src/discord/commands.ts";
import { MemoryBotDirectory, type BotDirectory } from "../src/discord/directory.ts";
import type { ServerCommands } from "../src/discord/server-commands.ts";
import { syncOwnGuildCommands } from "../src/discord/server-command-sync.ts";
import type { DiscordRest } from "../src/discord/rest.ts";

const profile = { id: "b0000000000000001", name: "mochi" };
const page: ServerCommand[] = [{ name: "rules", description: "Read rules" }, { name: "ip", description: "Address" }];
const app = "300000000000000001", guild = "100000000000000001";

test("manifest wins name and group clashes and trims the last page entries at 25, 100 and 8,000", () => {
  assert.deepEqual(mergeServerCommands({ commands: [{ name: "rules", description: "Fixed", group: "ip" }] }, page), { commands: [], error: "/rules didn't fit; /ip didn't fit" });
  const top = { commands: Array.from({ length: 24 }, (_, i) => ({ name: `c${i}`, description: "Fixed" })) };
  assert.deepEqual(mergeServerCommands(top, page), { commands: [page[0]], error: "/ip didn't fit" });
  assert.equal(botCommand(profile, top, page)?.options.length, 25);
  const full = { commands: Array.from({ length: 100 }, (_, i) => ({ name: `c${i}`, group: `g${Math.floor(i / 25)}`, description: "Fixed" })) };
  assert.deepEqual(mergeServerCommands(full, page), { commands: [], error: "/rules didn't fit; /ip didn't fit" });
  assert.deepEqual(mergeServerCommands({ commands: full.commands.slice(0, 99) }, page), { commands: [page[0]], error: "/ip didn't fit" });
  assert.doesNotThrow(() => botCommand(profile, full, page));
  const sized: BotManifest = { commands: Array.from({ length: 72 }, (_, i) => ({ name: `c${i}`, group: `g${Math.floor(i / 25)}`, description: "x".repeat(100) })) };
  const remaining = 8000 - commandCharacters(sized.commands!);
  assert.ok(remaining > 0);
  // Fill the remaining room using an option and its description, leaving just the first page command's room.
  const target = 8000 - commandCharacters([...sized.commands!, page[0]!]);
  const options = Array.from({ length: Math.floor(target / 101) }, (_, i) => ({ name: `o${i}`, type: "string" as const, description: "x".repeat(99) }));
  sized.commands![0]!.options = options;
  let space = 8000 - commandCharacters([...sized.commands!, page[0]!]);
  while (space > 2) {
    const description = "x".repeat(Math.min(100, space - 1));
    options.push({ name: "z".repeat(1), type: "string", description });
    space = 8000 - commandCharacters([...sized.commands!, page[0]!]);
  }
  assert.ok(commandCharacters(sized.commands!) <= 8000);
  assert.deepEqual(mergeServerCommands(sized, page), { commands: [page[0]], error: "/ip didn't fit" });
  assert.doesNotThrow(() => botCommand(profile, sized, page));
});

test("changing only form or ephemeral settings sends no guild command write and spends no creates", async () => {
  let current: any[] = [];
  let puts = 0, charges = 0;
  const rest = { get: async () => current, put: async (_path: string, { body }: any) => { puts++; current = body; return body; } } as unknown as DiscordRest;
  const charge = async () => { charges++; };
  await syncAppGuildCommands(rest, app, guild, page, "settings-one", charge);
  await syncAppGuildCommands(rest, app, guild, page.map(command => ({ ...command, ephemeral: true, form: "changed" })), "settings-two", charge);
  assert.equal(puts, 1); assert.equal(charges, 1);
});

test("the new-name budget refuses before the HTTP write and leaves existing commands alone", async () => {
  const { HostError } = await import("../src/discord/manage.ts");
  const { SERVER_COMMAND_DAY_REFUSAL } = await import("../src/discord/server-commands.ts");
  const rest = { get: async () => [{ type: 1, ...page[0], id: "stable" }], put: async () => assert.fail("a refused change must not reach Discord") } as unknown as DiscordRest;
  await assert.rejects(syncAppGuildCommands(rest, app, guild, page, "refused", async names => {
    assert.deepEqual(names, ["ip"]); throw new HostError(SERVER_COMMAND_DAY_REFUSAL);
  }), { name: "HostError", message: SERVER_COMMAND_DAY_REFUSAL });
});

test("own guild sync reads first, keeps ids on unchanged sets, separates app/server scopes and never sends Activity", async () => {
  let registered: any[] = [{ type: 4, name: "launch", description: "Activity" }];
  const puts: any[][] = [], charges: string[][] = [];
  const rest = {
    get: async () => registered,
    put: async (_path: string, options: any) => { assert.equal(options.retries, 0); puts.push(options.body); registered = options.body.map((def: any) => ({ ...def, id: "kept-id" })); return registered; },
  } as unknown as DiscordRest;
  await syncAppGuildCommands(rest, app, guild, page, "1", async names => { charges.push(names); });
  assert.deepEqual(charges, [["rules", "ip"]]);
  assert.ok(puts[0]!.every(def => def.type === 1));
  await syncAppGuildCommands(rest, app, guild, page, "1");
  await syncAppGuildCommands(rest, app, guild, page, "2");
  assert.equal(puts.length, 1);
  assert.equal(registered[0].id, "kept-id");
  await syncAppGuildCommands(rest, app, guild, [], "3");
  assert.deepEqual(puts.at(-1), []);
});

test("guild canonical handles #279/#312, and sent/kept settlements expire with the desired revision", async () => {
  const original = { name: "paint", description: "🖍️ 🐈‍⬛", options: [{ type: 11, name: "file", description: "File", file_types: ["image", ".pdf"] }] };
  const shaped = { ...original, description: "🖍 🐈⬛", options: [{ ...original.options[0]!, file_types: [".pdf", "image"] }] };
  assert.equal(canonical(original), canonical(shaped));
  let registered: any[] = [], puts = 0;
  const rest = { get: async () => registered, put: async (_path: string, { body }: any) => {
    puts++; registered = body.map((def: any) => ({ ...def, description: `${def.description}!` })); return registered;
  } } as unknown as DiscordRest;
  const settled = new Map();
  await syncAppGuildCommands(rest, app, guild, page, "one", undefined, settled);
  await syncAppGuildCommands(rest, app, guild, page, "one", undefined, settled);
  assert.equal(puts, 1);
  await syncAppGuildCommands(rest, app, "other", page, "one", undefined, settled);
  assert.equal(puts, 2);
  await syncAppGuildCommands(rest, "other", guild, page, "one", undefined, settled);
  assert.equal(puts, 3);
  await syncAppGuildCommands(rest, app, guild, page, "two", undefined, settled);
  assert.equal(puts, 4);
});

test("failed own-app writes reuse the charge key for the same desired revision and change it with the set", async () => {
  const charges: Array<{ names: string[]; desired: string }> = [];
  const rest = { get: async () => [], put: async () => { throw new Error("timeout"); } } as unknown as DiscordRest;
  const charge = async (names: string[], desired: string) => { charges.push({ names, desired }); };
  for (let i = 0; i < 2; i++) await assert.rejects(syncAppGuildCommands(rest, app, guild, page, "retry", charge), /timeout/);
  assert.deepEqual(charges[0], charges[1]); assert.deepEqual(charges[0]!.names, ["rules", "ip"]);
  await assert.rejects(syncAppGuildCommands(rest, app, guild, page, "new-revision", charge), /timeout/);
  assert.notEqual(charges[2]!.desired, charges[0]!.desired);
  await assert.rejects(syncAppGuildCommands(rest, app, guild, page.slice(0, 1), "retry", charge), /timeout/);
  assert.notEqual(charges[3]!.desired, charges[0]!.desired);
});

test("shared registration PATCHes page commands and reads the desired set only after acquiring the lock", async () => {
  const directory: BotDirectory = new MemoryBotDirectory();
  await directory.createBot(profile); await directory.bind(profile.id, guild, []);
  await directory.setManifest(profile.id, { commands: [{ name: "fixed", description: "Fixed" }] });
  let inside = false, revision = 1;
  const synced: unknown[] = [];
  directory.serverCommands = {
    get: async () => { assert.ok(inside); return { commands: page, revision }; },
    synced: async (...args: unknown[]) => { synced.push(args); },
  } as unknown as ServerCommands;
  directory.withCommandLock = async (_app, _guild, work) => { inside = true; try { return await work(directory); } finally { inside = false; } };
  let current: any = { ...botCommand(profile, (await directory.manifest(profile.id))!), id: "existing" };
  let patches = 0;
  const rest = { get: async () => [current], patch: async (_path: string, { body }: any) => { patches++; current = { ...body, id: "existing", description: "Discord reshaped it" }; return current; }, post: async () => assert.fail("must PATCH") } as unknown as DiscordRest;
  const registrar = new CommandRegistrar({ rest, applicationId: app, directory });
  await registrar.syncPageCommands(guild); await registrar.syncPageCommands(guild);
  assert.equal(patches, 1); assert.equal(synced.length, 2);
  revision++;
  await registrar.syncPageCommands(guild);
  assert.equal(patches, 2);
  assert.deepEqual(current.options.map((entry: any) => entry.name), ["fixed", "rules", "ip"]);
});

test("an old app cleanup reads its current owner under the lock; moves remove only the old scope", async () => {
  const directory: BotDirectory = new MemoryBotDirectory();
  await directory.createBot({ ...profile, app }); await directory.bind(profile.id, guild, []); await directory.setManifest(profile.id, {});
  directory.serverCommands = { get: async () => ({ commands: page, revision: 1 }), synced: async () => {}, charge: async () => {} } as unknown as ServerCommands;
  const writes: any[] = [];
  let existing: any[] = [];
  const rest = { get: async () => existing, put: async (_path: string, { body }: any) => { writes.push(body); existing = body; return body; } } as unknown as DiscordRest;
  await syncOwnGuildCommands(rest, app, guild, directory);
  await directory.setApp(profile.id, null);
  await syncOwnGuildCommands(rest, app, guild, directory);
  assert.deepEqual(writes.map(set => set.map((c: any) => c.name)), [["rules", "ip"], []]);
  directory.withCommandLock = async (_app, _guild, work) => { await directory.setApp(profile.id, app); return work(directory); };
  await syncOwnGuildCommands(rest, app, guild, directory);
  assert.deepEqual(writes.at(-1).map((c: any) => c.name), ["rules", "ip"]);
});

test("guild GET normalization (#279 and #312) avoids a shared PATCH and an own-app PUT", async () => {
  const directory: BotDirectory = new MemoryBotDirectory();
  const manifest: BotManifest = { commands: [{ name: "upload", description: "🖍️ 🐈‍⬛", options: [{ name: "file", description: "A file", type: "attachment", fileTypes: ["image", ".pdf"] }] }] };
  await directory.createBot(profile); await directory.bind(profile.id, guild, []); await directory.setManifest(profile.id, manifest);
  const current = structuredClone(botCommand(profile, manifest)!);
  current.options[0]!.description = "🖍 🐈⬛";
  current.options[0]!.options![0]!.file_types = [".pdf", "image"];
  const rest = { get: async () => [{ ...current, id: "existing" }], patch: async () => assert.fail("canonical guild command is unchanged") } as unknown as DiscordRest;
  assert.deepEqual((await new CommandRegistrar({ directory, applicationId: app, rest }).syncGuild(guild)).unchanged, ["mochi"]);
  const ownRest = { get: async () => [{ type: 1, name: "paint", description: "🖍 🐈⬛" }], put: async () => assert.fail("canonical guild command is unchanged") } as unknown as DiscordRest;
  assert.deepEqual(await syncAppGuildCommands(ownRest, app, guild, [{ name: "paint", description: "🖍️ 🐈‍⬛" }], "normalized"), { changed: false });
});
