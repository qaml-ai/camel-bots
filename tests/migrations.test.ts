import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS, compareMigrations, migrate } from "../src/db.ts";
import { createMigration } from "../scripts/migration-new.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

test("numbered migrations run numerically before timestamps, including late numbered files", async () => {
  const { pool } = await testDatabase({ upTo: "000" });
  const db = pool();
  const dir = tempDir();
  const files = ["001_init.sql", "019_first.sql", "019_second.sql", "147_late.sql", "999_last.sql",
    "202610291200_first.sql", "202610291201_second.sql"];
  writeFileSync(join(dir, files[0]), "create table migration_order (id serial, name text)");
  for (const name of files.slice(1).reverse()) {
    writeFileSync(join(dir, name), `insert into migration_order (name) values ('${name}')`);
  }
  assert.deepEqual(await migrate(db, dir), files);
  assert.deepEqual((await db.query("select name from migration_order order by id")).rows.map(row => row.name), files.slice(1));
  assert.deepEqual(await migrate(db, dir), []);
});

test("a database through 146 keeps every existing filename and applies only missing files", async () => {
  const { pool } = await testDatabase({ upTo: "146_feeds.sql" });
  const db = pool();
  const before = (await db.query("select name, applied_at from schema_migrations order by name")).rows;
  const dir = tempDir();
  for (const name of readdirSync(MIGRATIONS)) copyFileSync(join(MIGRATIONS, name), join(dir, name));
  const added = "202610291200_upgrade.sql";
  writeFileSync(join(dir, added), "create table timestamp_upgrade (id integer)");
  const existing = new Set(before.map(row => row.name));
  const pending = [...readdirSync(MIGRATIONS).filter(name => !existing.has(name)), added].sort(compareMigrations);
  assert.deepEqual(await migrate(db, dir), pending);
  assert.deepEqual((await db.query("select name, applied_at from schema_migrations where name = any($1) order by name",
    [[...existing]])).rows, before);
  assert.deepEqual(await migrate(db, dir), []);
});

for (const reverse of [false, true]) {
  test(`timestamp branches both run when merged ${reverse ? "newer" : "older"} first`, async () => {
    const { pool } = await testDatabase({ upTo: "000" });
    const db = pool();
    await db.query("create table branches (name text primary key)");
    const dir = tempDir();
    const files = ["202610291200_older.sql", "202610291201_newer.sql"];
    if (reverse) files.reverse();
    for (const name of files) {
      writeFileSync(join(dir, name), `insert into branches values ('${name}')`);
      assert.deepEqual(await migrate(db, dir), [name]);
      assert.deepEqual(await migrate(db, dir), []);
    }
    assert.equal((await db.query("select count(*)::int as count from branches")).rows[0].count, 2);
  });
}

test("same-minute migrations with different names both run once", async () => {
  const { pool } = await testDatabase({ upTo: "000" });
  const db = pool();
  const dir = tempDir();
  for (const name of ["second", "first"]) {
    writeFileSync(join(dir, `202610291200_${name}.sql`), `create table ${name} (id integer)`);
  }
  assert.deepEqual(await migrate(db, dir), ["202610291200_first.sql", "202610291200_second.sql"]);
  assert.deepEqual(await migrate(db, dir), []);
});

test("migration cutoffs put every legacy number before timestamps", () => {
  assert.ok(compareMigrations("999_last.sql", "202610291200_new.sql") < 0);
  assert.ok(compareMigrations("202610291200_new.sql", "999_last.sql") > 0);
  assert.ok(compareMigrations("111_dm_chat.sql", "111") > 0);
  assert.ok(compareMigrations("110_previous.sql", "111") < 0);
});

test("migration:new uses the UTC minute and rejects duplicate timestamp+name without overwriting", () => {
  const dir = tempDir();
  const now = new Date("2026-10-29T23:04:59-05:00");
  const path = createMigration("add_bot_labels", dir, now);
  assert.equal(path, join(dir, "202610300404_add_bot_labels.sql"));
  writeFileSync(path, "select 1;");
  assert.throws(() => createMigration("add_bot_labels", dir, now), { code: "EEXIST" });
  assert.equal(readFileSync(path, "utf8"), "select 1;");
  assert.equal(createMigration("another_change", dir, now), join(dir, "202610300404_another_change.sql"));
  for (const name of ["", "../outside", "has-dashes", "UPPER", "has spaces", "file.sql"]) {
    assert.throws(() => createMigration(name, dir, now), /Migration name must/);
  }
});

test("a misnamed migration stops the run instead of being skipped", async () => {
  const { pool } = await testDatabase({ upTo: "000" });
  const dir = tempDir();
  writeFileSync(join(dir, "202610291200_fine.sql"), "create table fine (id integer)");
  for (const name of ["1000_four_digits.sql", "20261029120000_seconds.sql", "202610291200-dashes.sql", "202610291200_Upper.sql"]) {
    writeFileSync(join(dir, name), "select 1");
    await assert.rejects(migrate(pool(), dir), new RegExp(name));
    rmSync(join(dir, name));
  }
  assert.deepEqual(await migrate(pool(), dir), ["202610291200_fine.sql"]);
});

test("new migrations use timestamps: no numbered file after 147", () => {
  const late = readdirSync(MIGRATIONS).filter(name => /^\d{3}_/.test(name) && Number(name.slice(0, 3)) > 147);
  assert.deepEqual(late, [], "create migrations with npm run migration:new -- name");
});
