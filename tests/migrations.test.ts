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

test("Camel app safety seeds observed choices and starts action counts at deploy", async () => {
  const { pool } = await testDatabase({ upTo: "202611161517_support_reply_requests.sql" });
  const db = pool();
  await db.query("insert into users (id,name) values ('owner','Owner')");
  await db.query("insert into discord_bots (bot,name) values ('shared','shared'), ('own','own')");
  await db.query("insert into app_bots (bot,owner) values ('shared','owner'), ('own','owner')");
  await db.query("insert into discord_apps (application_id,owner,bot_user_id,name,public_key,token,status) values ('own-app','owner','app-user','Own','ab','test','ready')");
  await db.query("update discord_bots set app='own-app' where bot='own'");
  await db.query(`insert into bot_changes (bot,kind,at,detail) values
    ('own','app_moved',now() - interval '2 hours','{"app":{"from":"camel","to":"own-app"}}')`);
  await db.query(`insert into bot_events (bot,version,kind,ok,wall_ms,node,user_id,user_chose,at)
    select bot,1,'message',true,1,'node',person,chosen,now() - age::interval from (values
      ('shared','recent',true,'5 days'), ('shared','recent',true,'1 day'), ('shared','old',true,'8 days'),
      ('shared','heard',false,'1 day'), ('own','recent',true,'1 day')) events(bot,person,chosen,age)`);
  await db.query(`insert into discord_actions (bot,key,guild,action,target,at)
    select bot,key,'guild',action,person,now() - age::interval from (values
      ('shared','a','dm','member','18 hours'), ('shared','b','dm','owner','1 hour'),
      ('shared','c','timeout','member','1 hour'), ('shared','d','kick','member','25 hours'),
      ('own','e','ban','member','3 hours'), ('own','f','ban','member','1 hour')) actions(bot,key,action,person,age)`);
  await db.query(`insert into bot_events (bot,version,kind,ok,wall_ms,node,user_id,user_chose,guild) values
    ('shared',1,'message',true,1,'node','name-or-prefix',true,'guild'),
    ('shared',1,'command',true,1,'node','command',true,'guild'),
    ('shared',1,'interaction',true,1,'node','button',true,'guild')`);
  const migration = readFileSync(join(MIGRATIONS, "202611171856_camel_app_safety.sql"), "utf8").trim();
  assert.ok(migration.startsWith("set local lock_timeout = '5s';"));
  assert.ok(migration.endsWith("alter table dm_held add column ask_refused boolean not null default false;"));
  await migrate(db);
  assert.deepEqual((await db.query("select bot,user_id,last_at > now() - interval '2 days' as recent from bot_choosers order by user_id")).rows,
    [{ bot: "shared", user_id: "button", recent: true }, { bot: "shared", user_id: "command", recent: true }, { bot: "shared", user_id: "recent", recent: true }]);
  assert.deepEqual((await db.query("select key from discord_actions where camel_limited order by key")).rows, []);
});

test("upgrading preserves live Discord stops and does not reopen expired ones", async () => {
  const { pool } = await testDatabase({ upTo: "202611171856_camel_app_safety.sql" });
  const db = pool();
  await db.query(`with stops as (insert into app_dm_stops (app,code,until) values
    ('camel',20026,now() + interval '1 hour'), ('own',340002,now() + interval '30 minutes'), ('expired',40004,now() - interval '1 minute')
    returning app,code)
    insert into ops_events(kind,subject,detail) select 'app_dms_stopped', app, jsonb_build_object('code',code) from stops`);
  const before = (await db.query("select app, until, until - interval '1 hour' as since from app_dm_stops order by app")).rows;
  await migrate(db);
  const after = (await db.query("select app, until, stopped_at as since from app_dm_stops order by app")).rows;
  assert.deepEqual(after, before.map(row => row.app === "camel" ? { ...row, until: new Date("9999-12-31T00:00:00Z") } : row));
  assert.equal((await db.query("select detail->>'alert' as alert from ops_events where subject='camel'")).rows[0].alert, "pending");
  await assert.rejects(db.query("update app_dm_stops set until = null where app = 'camel'"), { code: "23502" });
  // The old node's check and conflict update during a rolling deploy.
  const { rows: [stop] } = await db.query("select until from app_dm_stops where app = 'camel' and until > now()");
  assert.equal(stop.until.getTime(), Date.UTC(9999, 11, 31));
  assert.equal((await db.query(`insert into app_dm_stops (app,code,until) values ('camel',40004,now() + interval '1 hour')
    on conflict (app) do update set code = excluded.code, until = excluded.until where app_dm_stops.until <= now()`)).rowCount, 0);
  assert.deepEqual((await db.query(`select column_name from information_schema.columns where table_schema = current_schema() and
    (table_name, column_name) in (('discord_actions','dm_app'), ('bot_go_lives','hello_dm_recipient'))`)).rows, []);
});

test("upgrading deletes an expired Camel stop and keeps its history", async () => {
  const { pool } = await testDatabase({ upTo: "202611171856_camel_app_safety.sql" });
  const db = pool();
  await db.query(`insert into app_dm_stops values ('camel',20026,now() - interval '1 minute');
    insert into ops_events(kind, subject, detail, at) values ('app_dms_stopped','camel','{"code":20026}',now() - interval '61 minutes')`);
  await migrate(db);
  assert.equal((await db.query("select 1 from app_dm_stops")).rowCount, 0);
  assert.deepEqual((await db.query("select detail from ops_events where subject = 'camel'")).rows, [{ detail: { code: 20026 } }]);
});
