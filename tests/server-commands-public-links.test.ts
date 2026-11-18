// Pure lifecycle checks: no database or network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicLinks } from "../src/api/public-links.ts";
import type { Bots } from "../src/api/bots.ts";
import type { Db, Sql } from "../src/db.ts";
import { CommandRegistrar } from "../src/discord/commands.ts";
import { MemoryBotDirectory, type BotDirectory } from "../src/discord/directory.ts";
import type { DiscordRest } from "../src/discord/rest.ts";
import type { ServerCommands } from "../src/discord/server-commands.ts";

for (const action of ["turnOff", "unblock"] as const) test(`${action} records its audit even when command enqueue fails`, async t => {
  const changes: unknown[][] = [], errors: string[] = [];
  t.mock.method(console, "error", (words: string) => { errors.push(words); });
  const db = { query: async (sql: string, args: unknown[]) => {
    if (sql.startsWith("insert into server_command_syncs")) throw new Error("queue unavailable");
    if (sql.startsWith("insert into bot_changes")) changes.push(args);
    return { rows: sql.startsWith("select guild from bot_public_servers") ? [{ guild: "server" }] : [] };
  } } as unknown as Db;
  const bots = { syncServer: async () => assert.fail("enqueue failed before sync") } as unknown as Bots;
  const links = new PublicLinks({ db, bots, publicUrl: "https://example.test" });
  Object.assign(links, {
    locked: async (_bot: string, work: (sql: Sql) => Promise<unknown>) => work(db as unknown as Sql),
    bot: async () => ({ bot: "bot" }), view: async () => ({ on: false }),
  });
  if (action === "turnOff") await links.turnOff("bot", "user", true, true);
  else await links.unblock("bot", "user");
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0]!.slice(0, 4), ["bot", "user", null, "public_link_off"]);
  assert.ok(errors.some(words => words.includes("public_command_sync_failed") && words.includes("queue unavailable")));
});

test("public-link fan-out uses the bulk lane", async () => {
  const syncs: unknown[][] = [];
  const db = { query: async (sql: string) => ({ rows: sql.startsWith("select guild from bot_public_servers") ? [{ guild: "one" }, { guild: "two" }] : [] }) } as unknown as Db;
  const bots = { syncServer: async (...args: unknown[]) => { syncs.push(args); } } as unknown as Bots;
  const links = new PublicLinks({ db, bots, publicUrl: "https://example.test" });
  Object.assign(links, {
    locked: async (_bot: string, work: (sql: Sql) => Promise<unknown>) => work(db as unknown as Sql),
    bot: async () => ({ bot: "bot" }), view: async () => ({ on: false }),
  });
  await links.unblock("bot", "user");
  assert.deepEqual(syncs, [["bot", "one", "bulk"], ["bot", "two", "bulk"]]);
});

test("a 300-server public-link change bounds queue reads as well as Discord writes", async () => {
  const guilds = Array.from({ length: 300 }, (_, i) => `public-${i}`);
  const db = { query: async (sql: string) => ({ rows: sql.startsWith("select guild from bot_public_servers") ? guilds.map(guild => ({ guild })) : [] }) } as unknown as Db;
  const directory: BotDirectory = new MemoryBotDirectory();
  let active = 0, peak = 0, queries = 0, reads = 0;
  const query = async () => {
    queries++; peak = Math.max(peak, ++active);
    try { await new Promise<void>(resolve => setImmediate(resolve)); } finally { active--; }
  };
  directory.serverCommands = {
    queueRevision: async () => { await query(); return null; },
    deferGuilds: async () => { await query(); return { queued: [], creates_deferred: [] }; },
    requeueChanged: async () => {},
  } as unknown as ServerCommands;
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const occupied = new Promise<void>(resolve => { started = resolve; });
  const rest = { get: async () => {
    peak = Math.max(peak, ++active);
    if (++reads === 3) started();
    try { await gate; return []; } finally { active--; }
  } } as unknown as DiscordRest;
  const registrar = new CommandRegistrar({ directory, rest, applicationId: "app" });
  const pending: Promise<unknown>[] = [];
  const bots = { syncServer: (bot: string, guild: string, lane: "bulk") => {
    const result = registrar.syncGuild(guild, bot, lane); pending.push(result); return result;
  } } as unknown as Bots;
  const links = new PublicLinks({ db, bots, publicUrl: "https://example.test" });
  Object.assign(links, {
    locked: async (_bot: string, work: (sql: Sql) => Promise<unknown>) => work(db as unknown as Sql),
    bot: async () => ({ bot: "bot" }), view: async () => ({ on: false }),
  });
  await links.unblock("bot", "user");
  await occupied;
  try { assert.equal(queries, 6, "other servers wait before either queue read"); }
  finally { release(); }
  await Promise.all(pending);
  assert.equal(queries, 600); assert.equal(reads, 300);
  assert.equal(peak, 3); assert.equal(active, 0);
});
