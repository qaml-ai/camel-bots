import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventStores } from "../src/app/event-stores.ts";
import { workerdAvailable } from "../src/runtime/index.ts";
import { event, testCluster } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const first = "create table items (id integer primary key, value text); insert into items values (1, 'a;b');";
const second = "alter table items add column enabled integer; update items set enabled = 1;";

test("migrations apply once per shard, preserve checksums across release/reopen, and refuse edits", { skip }, async () => {
  const { node } = await testCluster();
  const a = await node("http://a");
  for (const id of ["bot--g123", "bot--g456", "bot"]) {
    const db = await a.store.open(id);
    await db.migrate([first]);
    await db.migrate([first]);
    await db.migrate([first, second]);
    await event(db, async () => {
      assert.deepEqual(await db.query("select * from items"), [{ id: 1, value: "a;b", enabled: 1 }]);
      assert.deepEqual(await db.query("select count(*) as n from _camel_migrations"), [{ n: 2 }]);
      await assert.rejects(db.exec("delete from _camel_migrations"), /Not allowed|authorized/);
    });
  }
  await a.store.release("bot");
  const reopened = await a.store.open("bot--g123");
  await reopened.migrate([first, second]);
  await assert.rejects(reopened.migrate([first + " ", second]), /changed/);
  await assert.rejects(reopened.migrate([first]), /removed/);
});

test("failed migrations roll back all pending scripts and remain retryable", { skip }, async () => {
  const { node } = await testCluster();
  const a = await node("http://a");
  const db = await a.store.open("bot-fail");
  await assert.rejects(db.migrate([first, "insert into missing values (1)"]), /migration failed/i);
  await event(db, async () => assert.deepEqual(await db.query("select name from sqlite_schema where name in ('items', '_camel_migrations')"), []));
  await db.migrate([first]);
  await assert.rejects(db.migrate([first, "attach database ':memory:' as outside"]), /Not allowed|authorized/);
  await event(db, async () => assert.deepEqual(await db.query("select count(*) as n from _camel_migrations"), [{ n: 1 }]));
});

test("migration DML with triggers and semicolons in strings persists across reopen", { skip }, async () => {
  const { node } = await testCluster();
  const a = await node("http://a");
  const db = await a.store.open("clock--g123");
  const script = `
    -- A semicolon in a string and trigger body is not a script boundary.
    create table clock (id integer primary key, at text, nonce integer, note text);
    create table audit (id integer primary key, at text, nonce integer);
    create trigger clock_insert after insert on clock begin
      insert into audit values (new.id, datetime('now'), (random() % 1000000));
      update clock set note = 'one;two' where id = new.id;
    end;
    insert into clock (id, at, nonce) values (1, datetime('now'), (random() % 1000000));
    update clock set nonce = (random() % 1000000) where id = 1;
    /* A trailing comment is not an empty statement to execute. */
  `;
  await db.migrate([script]);
  let original: unknown;
  await event(db, async () => { original = [await db.query("select * from clock"), await db.query("select * from audit")]; });
  await a.store.release("clock");
  const reopened = await a.store.open("clock--g123");
  await event(reopened, async () => assert.deepEqual([await reopened.query("select * from clock"), await reopened.query("select * from audit")], original));
});

// hazbin-bots v52's steps 32–37 remove an old module's rows. The first server already had these template tables;
// a new server never did, and failed in EventStores.prepare before its handler could run.
const coreTables = ["core_settings", "core_timers", "core_queue", "core_cooldowns", "core_failures", "core_problems"];
const removedModuleSteps = coreTables.map(table => `DELETE FROM ${table} WHERE module = 'trivia'`);
const checksum = (sql: string) => createHash("sha256").update(sql).digest("hex");

test("server migrations clean an old module from initialized servers and accept its absent tables in a new server", { skip }, async () => {
  const { node } = await testCluster();
  const a = await node("http://a");
  const bot = "removed-module", guildA = "100000000000000001", guildB = "100000000000000002";
  const migrations = [
    "create table rotation (id integer primary key, value text)",
    "insert into rotation values (1, 'ready')",
    ...removedModuleSteps,
  ];
  const manifest = { storage: "server" as const, migrations, sharedMigrations: [] };
  const primary = new EventStores(a.store, bot, manifest, guildA, false);
  const primaryDb = await primary.open();
  await event(primaryDb, async () => {
    for (const table of coreTables) {
      await primaryDb.exec(`create table ${table} (module text primary key, value text)`, []);
      await primaryDb.exec(`insert into ${table} values ('trivia', 'remove'), ('other', 'keep')`, []);
    }
  });
  const shared = await a.store.open(bot);
  await event(shared, async () => {
    await shared.exec("create table shared_only (id integer primary key, value text)");
    await shared.exec("insert into shared_only values (1, 'shared')");
  });

  await primary.prepare(primaryDb);
  const fresh = new EventStores(a.store, bot, manifest, guildB, false);
  const freshDb = await fresh.open();
  await fresh.prepare(freshDb);
  await event(primaryDb, async () => {
    for (const table of coreTables) {
      assert.deepEqual(await primaryDb.query(`select module, value from ${table}`, []), [{ module: "other", value: "keep" }]);
    }
    await primaryDb.exec("update rotation set value = 'primary' where id = 1", []);
  });
  await event(freshDb, async () => {
    assert.deepEqual(await freshDb.query("select * from rotation", []), [{ id: 1, value: "ready" }]);
    assert.deepEqual(await freshDb.query("select name from sqlite_schema where name like 'core_%'", []), [], "no placeholder schema is created");
    assert.deepEqual(await freshDb.query("select id, checksum from _camel_migrations order by id", []),
      migrations.map((sql, id) => ({ id, checksum: checksum(sql) })));
    assert.deepEqual(await freshDb.query("select name from sqlite_schema where name = 'shared_only'", []), []);
    // A later version can reuse the table name. Already-applied cleanup must not run again when a handle reopens.
    await freshDb.exec("create table core_settings (module text primary key, value text)", []);
    await freshDb.exec("insert into core_settings values ('trivia', 'new module')", []);
  });
  await event(shared, async () => {
    assert.deepEqual(await shared.query("select * from shared_only"), [{ id: 1, value: "shared" }]);
    assert.deepEqual(await shared.query("select name from sqlite_schema where name = 'rotation'"), []);
  });

  await a.store.release(bot);
  const reopened = new EventStores(a.store, bot, manifest, guildB, false);
  const reopenedDb = await reopened.open();
  await reopened.prepare(reopenedDb);
  await event(reopenedDb, async () => {
    assert.deepEqual(await reopenedDb.query("select * from core_settings", []), [{ module: "trivia", value: "new module" }]);
    assert.deepEqual(await reopenedDb.query("select id, checksum from _camel_migrations order by id", []),
      migrations.map((sql, id) => ({ id, checksum: checksum(sql) })));
  });
  await assert.rejects(reopenedDb.migrate(migrations.map((sql, i) => i === 2 ? `${sql} ` : sql)), /changed/);
  await assert.rejects(reopenedDb.migrate(migrations.slice(0, -1)), /removed/);
});

test("absent-table migration cleanup accepts simple quoted names and scalar filters, but direct SQL stays strict", { skip }, async () => {
  const { node } = await testCluster();
  const a = await node("http://a");
  const db = await a.store.open("cleanup-names");
  const migrations = [
    `-- A comment before the statement.\nDELETE /* target */ FROM "core_settings" WHERE "module" = 'tri''via'`,
    "DELETE FROM [core_timers] WHERE module = 42",
    "DELETE FROM `core_queue` WHERE module = NULL",
    "DELETE FROM main.core_cooldowns WHERE module = TRUE",
    "DELETE FROM core_failures WHERE module = FALSE",
    "DELETE FROM core_problems",
  ];
  await db.migrate(migrations);
  await event(db, async () => {
    assert.deepEqual(await db.query("select id, checksum from _camel_migrations order by id"),
      migrations.map((sql, id) => ({ id, checksum: checksum(sql) })));
  });
  await assert.rejects(event(db, () => db.exec("DELETE FROM core_settings WHERE module = 'trivia'")), /no such table/i);
});

test("migration cleanup preserves other SQL failures and rolls back the whole pending batch", { skip }, async t => {
  const { node } = await testCluster();
  const a = await node("http://a");
  const cases: Array<{ name: string; sql: string; setup?: string; error?: RegExp }> = [
    { name: "missing INSERT target", sql: "INSERT INTO missing_target VALUES (1)" },
    { name: "missing UPDATE target", sql: "UPDATE missing_target SET value = 'changed'" },
    { name: "missing ALTER target", sql: "ALTER TABLE missing_target ADD COLUMN extra text" },
    { name: "missing SELECT source", sql: "SELECT * FROM missing_target" },
    { name: "missing DELETE subquery source", sql: "DELETE FROM keeper WHERE id IN (SELECT id FROM missing_target)" },
    { name: "absent DELETE target with subquery", sql: "DELETE FROM missing_target WHERE id IN (SELECT id FROM keeper)" },
    { name: "absent DELETE target and subquery source", sql: "DELETE FROM missing_target WHERE id IN (SELECT id FROM missing_source)" },
    { name: "absent DELETE target with complex predicate", sql: "DELETE FROM missing_target WHERE module = 'trivia' OR module = 'other'" },
    { name: "absent DELETE target with unknown function", sql: "DELETE FROM missing_target WHERE module = unknown_function()" },
    { name: "absent DELETE target with RETURNING", sql: "DELETE FROM missing_target WHERE module = 'trivia' RETURNING module" },
    { name: "absent DELETE target with CTE", sql: "WITH ids AS (SELECT id FROM keeper) DELETE FROM missing_target WHERE id IN (SELECT id FROM ids)" },
    { name: "cleanup and failure in one script", sql: "DELETE FROM other_absent WHERE module = 'trivia'; INSERT INTO missing_target VALUES (1)" },
    { name: "missing trigger dependency", sql: "DELETE FROM keeper WHERE id = 1", setup: "create trigger keeper_delete before delete on keeper begin insert into missing_audit values (old.id); end" },
    { name: "unknown DELETE column", sql: "DELETE FROM keeper WHERE missing_column = 'trivia'", error: /no such column/i },
    { name: "malformed DELETE", sql: "DELETE FROM missing_target WHERE module =", error: /syntax|incomplete/i },
    { name: "unknown schema", sql: "DELETE FROM absent_schema.missing_target WHERE module = 'trivia'" },
    { name: "host table", sql: "DELETE FROM _camel_migrations WHERE id = 0", error: /Not allowed|authorized/ },
  ];
  for (const [index, entry] of cases.entries()) {
    await t.test(entry.name, async () => {
      const db = await a.store.open(`cleanup-error-${index}`);
      const initial = ["create table keeper (id integer primary key, value text); insert into keeper values (1, 'original')", ...(entry.setup ? [entry.setup] : [])];
      await db.migrate(initial);
      const pending = [
        "create table pending (id integer primary key); insert into pending values (1)",
        "update keeper set value = 'changed' where id = 1",
        "DELETE FROM retired_module WHERE module = 'trivia'",
        entry.sql,
      ];
      await assert.rejects(db.migrate([...initial, ...pending]), entry.error ?? /no such table/i);
      await event(db, async () => {
        assert.deepEqual(await db.query("select * from keeper"), [{ id: 1, value: "original" }]);
        assert.deepEqual(await db.query("select name from sqlite_schema where name = 'pending'"), []);
        assert.deepEqual(await db.query("select id, checksum from _camel_migrations order by id"),
          initial.map((sql, id) => ({ id, checksum: checksum(sql) })));
      });
      await db.migrate([...initial, "update keeper set value = 'fixed' where id = 1"]);
      await event(db, async () => assert.deepEqual(await db.query("select value from keeper"), [{ value: "fixed" }]));
    });
  }
});
