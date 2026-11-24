import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { Drafts } from "../src/api/drafts.ts";
import { compilePages } from "../src/api/pages.ts";
import { Versions } from "../src/app/versions.ts";
import { Dispatcher } from "../src/app/dispatcher.ts";
import type { BotVersion } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const pages = compilePages({}, {}).pages;

test("routing selects only release metadata, without script or manifest bodies", async () => {
  const versions = new Versions(db);
  const version = await versions.create("routing", "large script", {}, { handlers: ["message"] });
  await versions.release("routing", version.version);
  const queries: string[] = [];
  const queryDb = { query: (sql: string, values: unknown[]) => { queries.push(sql); return db.query(sql, values); } } as pg.Pool;
  const dispatcher = new Dispatcher({
    versions: new Versions(queryDb),
    db: queryDb,
    store: { open: async () => { throw new Error("stopped-after-routing"); } },
    log: { write: async () => {} },
    deliveries: { claim: async () => true },
  } as any);
  assert.deepEqual(await dispatcher.dispatch({ kind: "message", bot: "routing", guild: "guild" } as any),
    { ran: false, reason: "stopped-after-routing", retry: true });
  assert.ok(queries.some(sql => sql.includes("bot_versions")));
  for (const sql of queries) {
    assert.doesNotMatch(sql, /\bscript\b|select\s+\*|\bv\.manifest\s*(?:,|from)/i);
    if (sql.includes("bot_versions")) assert.match(sql, /v\.manifest\s*->>\s*'storage'/);
  }
  assert.deepEqual(await versions.releasedMetadata("routing"), { version: 1, handlers: ["message"] });
  assert.equal(await versions.releasedMetadata("missing"), null);
  const scoped = await versions.create("scoped-routing", "large script", { storage: "server", migrations: ["select 1"] });
  await versions.release("scoped-routing", scoped.version);
  assert.deepEqual(await versions.releasedMetadata("scoped-routing"), { version: 1, storage: "server", hasMigrations: true });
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

test("a version keeps its script's source map beside the script, read back with it and counted in the cache; one made without has none", async () => {
  const map = JSON.stringify({ version: 3, sources: ["bot.ts"], names: [], mappings: "AAAA" });
  const versions = new Versions(db);
  const made = await versions.create("mapped", "the script", {}, { sourceMap: map });
  assert.equal(made.sourceMap, map);
  assert.equal((await versions.get("mapped", made.version))!.sourceMap, map);
  assert.equal((await db.query("select source_map from bot_versions where bot = 'mapped'")).rows[0].source_map, map);
  await versions.release("mapped", made.version);
  assert.equal((await versions.released("mapped"))!.sourceMap, map);
  assert.equal((await versions.shared("mapped", made.version))!.sourceMap, map);
  const plain = await versions.create("mapped", "the script", {});
  assert.equal(plain.sourceMap, undefined);
  assert.equal(Object.hasOwn((await versions.get("mapped", plain.version))!, "sourceMap"), false);
  // The cache counts the map twice with the script (2 bytes a character): its text, and what it is parsed to.
  const tight = new Versions(db, 2 * ("the script".length + "{}".length) + 1);
  assert.equal(await tight.shared("mapped", plain.version), await tight.shared("mapped", plain.version), "the plain one fits and is kept");
  assert.notEqual(await tight.shared("mapped", made.version), await tight.shared("mapped", made.version), "its map makes it too big to keep");
  const textOnly = new Versions(db, 2 * ("the script".length + map.length + "{}".length));
  assert.notEqual(await textOnly.shared("mapped", made.version), await textOnly.shared("mapped", made.version), "room for its text alone is not room for it");
  const room = new Versions(db, 2 * ("the script".length + 2 * map.length + "{}".length));
  assert.equal(await room.shared("mapped", made.version), await room.shared("mapped", made.version), "room for its text and its parsed runs keeps it");
});

test("the released manifest is read without the script or its source map, for readers that need no code", async () => {
  const versions = new Versions(db);
  const made = await versions.create("manifested", "a large script", { agents: { helper: { instructions: "Help." } } }, { handlers: ["message"], sourceMap: "{\"version\":3}" });
  await versions.release("manifested", made.version);
  const queries: string[] = [];
  const watched = new Versions({ query: (sql: string, values: unknown[]) => { queries.push(sql); return db.query(sql, values); } } as pg.Pool);
  assert.deepEqual(await watched.releasedManifest("manifested"), { version: made.version, manifest: { agents: { helper: { instructions: "Help." } } }, handlers: ["message"] });
  assert.equal(await watched.releasedManifest("never-released"), null);
  for (const sql of queries) assert.doesNotMatch(sql, /\bscript\b|source_map|select\s+\*/i);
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
      new Versions(db).create("concurrent", `script ${i}`, {}, i % 2 ? { sourceHash: `hash ${i}`, pages }
        : async version => ({ sourceHash: `hash ${i}`, snapshot: `snapshot-v${version}`, pages }))));
    assert.deepEqual(results.filter(result => result.status === "rejected"), [], "every concurrent publish succeeds");
    const rows = (await db.query("select version, script, source_hash, snapshot, pages from bot_versions where bot = 'concurrent' order by version")).rows;
    assert.deepEqual(rows.map(row => row.version), [1, 2, 3, 4]);
    assert.equal(new Set(rows.map(row => row.script)).size, 4);
    for (const row of rows) {
      assert.equal(row.source_hash, row.script.replace("script", "hash"));
      assert.deepEqual(row.pages, pages);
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


test("a stalled source pin holds neither the version lock nor a pool connection", { timeout: 10_000 }, async () => {
  const single = pool();
  single.options.max = 1;
  let entered!: () => void;
  const pinEntered = new Promise<void>(resolve => { entered = resolve; });
  let resume!: () => void;
  const stalled = new Promise<void>(resolve => { resume = resolve; });
  let firstPin = true;
  const first = new Versions(single).create("slow-pin", "first", {}, async version => {
    if (firstPin) {
      firstPin = false;
      entered();
      await stalled;
    }
    return { snapshot: `first-v${version}` };
  });
  let second: ReturnType<Versions["create"]> | undefined;
  try {
    await pinEntered;
    assert.equal(single.idleCount, 1, "pinning must return the only connection to the pool");
    second = new Versions(single).create("slow-pin", "second", {}, async version => ({ snapshot: `second-v${version}` }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const made = await Promise.race([
      second,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("second publish blocked by first pin")), 2_000); }),
    ]).finally(() => clearTimeout(timer));
    assert.equal(made.version, 1);
    resume();
    assert.equal((await first).version, 2);
    const rows = (await single.query("select version, snapshot from bot_versions where bot = 'slow-pin' order by version")).rows;
    assert.deepEqual(rows, [{ version: 1, snapshot: "second-v1" }, { version: 2, snapshot: "first-v2" }]);
  } finally {
    resume();
    await Promise.allSettled([first, ...(second ? [second] : [])]);
  }
});


function snapshotDrafts(id: string, database = db) {
  const created: string[] = [], relabelled: string[] = [], deleted: string[] = [];
  const volume = {
    snapshot: async (input: { labels: { release: string } }) => { created.push(input.labels.release); return { id }; },
    updateSnapshot: async (_id: string, input: { labels: { release: string } }) => { assert.equal(_id, id); relabelled.push(input.labels.release); },
    deleteSnapshot: async (snapshot: string) => { deleted.push(snapshot); },
  };
  const drafts = new Drafts(database, {} as ConstructorParameters<typeof Drafts>[1], () => "test");
  drafts.volume = async () => volume as unknown as Awaited<ReturnType<Drafts["volume"]>>;
  return { drafts, created, relabelled, deleted };
}

test("an allocation mismatch relabels and reuses the snapshot", async () => {
  const f = snapshotDrafts("reused-snapshot");
  let first = true;
  const made = await f.drafts.withReleaseSnapshot("relabel", { "bot.ts": "code" }, null, pin =>
    new Versions(db).create("relabel", "code", {}, async version => {
      const snapshot = await pin(version);
      if (first) {
        first = false;
        await new Versions(db).create("relabel", "winner", {});
      }
      return { snapshot, pages };
    }));
  assert.equal(made.version, 2);
  assert.deepEqual(made.pages, pages);
  assert.deepEqual((await new Versions(db).get("relabel", 2))?.pages, pages);
  assert.deepEqual(f.created, ["v1"]);
  assert.deepEqual(f.relabelled, ["v2"]);
  assert.deepEqual(f.deleted, []);
  assert.equal((await db.query("select snapshot from bot_versions where bot = 'relabel' and version = 2")).rows[0].snapshot, "reused-snapshot");
});

test("allocation retries are bounded and unused new snapshots are deleted", async () => {
  const f = snapshotDrafts("unused-snapshot");
  let attempts = 0;
  await assert.rejects(f.drafts.withReleaseSnapshot("exhausted", { "bot.ts": "code" }, null, pin =>
    new Versions(db).create("exhausted", "code", {}, async version => {
      attempts++;
      const snapshot = await pin(version);
      await new Versions(db).create("exhausted", "winner", {});
      return { snapshot };
    })), /five publish attempts/);
  assert.equal(attempts, 5);
  assert.deepEqual(f.created, ["v1"]);
  assert.deepEqual(f.relabelled, ["v2", "v3", "v4", "v5"]);
  assert.deepEqual(f.deleted, ["unused-snapshot"]);
});

test("a label conflict fails after the initial pin without relabelling or deleting the saved snapshot", async () => {
  await new Versions(db).create("label-conflict", "winner", {}, { label: "taken" });
  const f = snapshotDrafts("saved-snapshot");
  await assert.rejects(f.drafts.withReleaseSnapshot("label-conflict", {}, "saved-snapshot", pin =>
    new Versions(db).create("label-conflict", "code", {}, async version => ({ snapshot: await pin(version), label: "taken" }))),
  /duplicate key/);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.relabelled, ["v2"], "only the initial pin, with no retry relabels");
  assert.deepEqual(f.deleted, []);
});


test("a version primary-key violation retries the pin after rolling back", async () => {
  // Emulate a writer that bypasses the advisory lock, after the allocation recheck.
  // nextval survives the failed transaction, so only the first insert collides.
  await db.query(`create sequence version_collision_attempt;
    create function collide_version_insert() returns trigger language plpgsql as $$
    begin
      if NEW.bot = 'version-collision' and pg_trigger_depth() = 1 and nextval('version_collision_attempt') = 1 then
        insert into bot_versions (bot, version, script, manifest) values (NEW.bot, NEW.version, 'competing', '{}');
      end if;
      return NEW;
    end $$;
    create trigger collide_version_insert before insert on bot_versions
      for each row execute function collide_version_insert()`);
  const f = snapshotDrafts("collision-snapshot");
  try {
    const made = await f.drafts.withReleaseSnapshot("version-collision", {}, null, pin =>
      new Versions(db).create("version-collision", "winner", {}, async version => ({ snapshot: await pin(version) })));
    assert.equal(made.version, 1);
    assert.deepEqual(f.created, ["v1"]);
    assert.deepEqual(f.relabelled, ["v1"], "one retry after the version-key violation");
    assert.deepEqual(f.deleted, []);
    assert.deepEqual((await db.query("select script, snapshot from bot_versions where bot = 'version-collision'")).rows,
      [{ script: "winner", snapshot: "collision-snapshot" }]);
  } finally {
    await db.query("drop trigger collide_version_insert on bot_versions; drop function collide_version_insert(); drop sequence version_collision_attempt");
  }
});

test("a failed snapshot lookup preserves the original publish error and does not delete the snapshot", async () => {
  const original = new Error("publish failed");
  const failedDb = { query: async () => { throw new Error("database unavailable"); } } as unknown as typeof db;
  const f = snapshotDrafts("uncertain-snapshot", failedDb);
  await assert.rejects(f.drafts.withReleaseSnapshot("uncertain", {}, null, async pin => {
    await pin(1);
    throw original;
  }), error => error === original);
  assert.deepEqual(f.deleted, []);
});
