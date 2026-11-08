import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { Versions } from "../src/app/versions.ts";
import { Dispatcher } from "../src/app/dispatcher.ts";
import type { BotVersion } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();

test("routing selects only release metadata, without script or manifest bodies", async () => {
  const versions = new Versions(db);
  const version = await versions.create("routing", "large script", {}, { handlers: ["message"] });
  await versions.release("routing", version.version);
  const queries: string[] = [];
  const queryDb = { query: (sql: string, values: unknown[]) => { queries.push(sql); return db.query(sql, values); } } as pg.Pool;
  const dispatcher = new Dispatcher({ versions: new Versions(queryDb), db: queryDb } as any);
  (dispatcher as any).onOwner = async () => ({ ran: false, reason: "forwarded" });
  assert.deepEqual(await dispatcher.dispatch({ kind: "message", bot: "routing", guild: "guild" } as any),
    { ran: false, reason: "forwarded" });
  assert.ok(queries.some(sql => sql.includes("bot_versions")));
  for (const sql of queries) assert.doesNotMatch(sql, /\b(script|manifest)\b|select\s+\*/i);
  assert.deepEqual(await versions.releasedMetadata("routing"), { version: 1, handlers: ["message"] });
  assert.equal(await versions.releasedMetadata("missing"), null);
});

test("bundle sharing deduplicates loads, freezes values and evicts by UTF-16 size and LRU", async () => {
  const versions = new Versions(db, 44);
  const loads: string[] = [];
  versions.get = async (bot, version) => {
    loads.push(`${bot}/${version}`);
    return { bot, version, script: "界".repeat(10), manifest: {}, createdAt: 0 };
  };
  const same = await Promise.all(Array.from({ length: 20 }, () => versions.shared("a", 1)));
  assert.equal(loads.length, 1);
  assert.ok(same.every(value => value === same[0]));
  assert.ok(Object.isFrozen(same[0]));
  assert.ok(Object.isFrozen(same[0]!.manifest));
  await versions.shared("a", 2);
  await versions.shared("a", 1);
  assert.deepEqual(loads, ["a/1", "a/2", "a/1"]);

  const lru = new Versions(db, 48);
  lru.get = async (bot, version) => {
    loads.push(`${bot}/${version}`);
    return { bot, version, script: "界".repeat(10), manifest: {}, createdAt: 0 };
  };
  await lru.shared("b", 1);
  await lru.shared("b", 2);
  await lru.shared("b", 1);
  await lru.shared("b", 3);
  await lru.shared("b", 2);
  assert.deepEqual(loads.slice(3), ["b/1", "b/2", "b/3", "b/2"]);
});

test("failed, missing and oversized bundles do not remain cached", async () => {
  const versions = new Versions(db, 10);
  let calls = 0;
  versions.get = async () => {
    calls++;
    if (calls === 1) throw new Error("load failed");
    if (calls === 2) return null;
    return { bot: "a", version: 1, script: "界".repeat(10), manifest: {}, createdAt: 0 } satisfies BotVersion;
  };
  await assert.rejects(versions.shared("a", 1), /load failed/);
  assert.equal(await versions.shared("a", 1), null);
  const large = await versions.shared("a", 1);
  assert.notEqual(await versions.shared("a", 1), large);
  assert.equal(calls, 4);
});


test("concurrent version creation assigns distinct numbers across instances", async () => {
  // Delay insertion after its statement snapshot is taken so simultaneous publishes overlap.
  await db.query(`create function slow_version_insert() returns trigger language plpgsql as $$
    begin
      if NEW.bot = 'concurrent' then perform pg_sleep(0.15); end if;
      return NEW;
    end $$;
    create trigger slow_version_insert before insert on bot_versions
      for each row execute function slow_version_insert()`);
  try {
    const results = await Promise.allSettled(Array.from({ length: 4 }, (_, i) =>
      new Versions(db).create("concurrent", `script ${i}`, {}, i % 2 ? { sourceHash: `hash ${i}` }
        : async version => ({ sourceHash: `hash ${i}`, snapshot: `snapshot-v${version}` }))));
    assert.deepEqual(results.filter(result => result.status === "rejected"), [], "every concurrent publish succeeds");
    const rows = (await db.query("select version, script, source_hash, snapshot from bot_versions where bot = 'concurrent' order by version")).rows;
    assert.deepEqual(rows.map(row => row.version), [1, 2, 3, 4]);
    assert.equal(new Set(rows.map(row => row.script)).size, 4);
    for (const row of rows) {
      assert.equal(row.source_hash, row.script.replace("script", "hash"));
      if (row.snapshot) assert.equal(row.snapshot, `snapshot-v${row.version}`);
    }
  } finally {
    await db.query("drop trigger slow_version_insert on bot_versions; drop function slow_version_insert()");
  }
});


test("failed version preparation or a duplicate label rolls back and releases the allocation lock", async () => {
  const versions = new Versions(db);
  await assert.rejects(versions.create("retry", "", {}, async () => { throw new Error("pin failed"); }), /pin failed/);
  assert.equal((await versions.create("retry", "first", {}, { label: "stable" })).version, 1);
  await assert.rejects(versions.create("retry", "duplicate", {}, { label: "stable" }), /duplicate key/);
  assert.equal((await new Versions(db).create("retry", "second", {})).version, 2);
});
