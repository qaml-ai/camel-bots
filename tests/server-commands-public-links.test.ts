// Pure lifecycle checks: no database or network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicLinks } from "../src/api/public-links.ts";
import type { Bots } from "../src/api/bots.ts";
import type { Db, Sql } from "../src/db.ts";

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
