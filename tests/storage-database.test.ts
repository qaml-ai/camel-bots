import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { QuotaExceeded, StatementTimeout, type BotDatabase } from "../src/storage/index.ts";
import { dump, event, tempDir, testCluster } from "./storage-helpers.ts";

const file = (dir: string, bot: string) => join(dir, `${bot}.sqlite`);

async function single(options: Parameters<typeof testCluster>[0] = {}) {
  const cluster = await testCluster(options);
  const a = await cluster.node("http://a");
  const b = await cluster.node("http://b");
  /** Move the bot from a to b, as a takeover after a's death would, and return b's copy. */
  const takeover = async (bot: string) => {
    await cluster.kill(a);
    return b.store.open(bot);
  };
  return { ...cluster, a, b, takeover };
}

test("an event's writes are durable once commitEvent resolves, and a new owner sees exactly them", async () => {
  const { a, b, takeover } = await single();
  const db = await a.store.open("counter");
  await event(db, async () => {
    await db.exec("create table counts (name text primary key not null, n integer not null)");
    await db.exec("insert into counts values (?, ?)", ["clicks", 1]);
  });
  await event(db, () => db.exec("update counts set n = n + 1 where name = ?", ["clicks"]));
  // An event in flight when the owner dies: its writes must not survive.
  await db.beginEvent();
  await db.exec("update counts set n = 100 where name = ?", ["clicks"]);
  const copy = await takeover("counter");
  await event(copy, async () => assert.deepEqual(await copy.query("select n from counts", []), [{ n: 2 }]));
  // a's event is still open there; a reader of its file sees what it committed.
  assert.equal(dump(file(b.dir, "counter")), dump(file(a.dir, "counter")));
});

test("a queued UI call expires without taking or releasing another event's turn", async () => {
  const { a } = await single();
  const db = await a.store.open("ui-queue");
  await db.beginEvent();
  const expired = db.beginEvent("barrier", { deadline: Date.now() + 30 });
  assert.equal(db.queued, 2);
  await assert.rejects(expired, /expired while waiting/);
  assert.equal(db.queued, 1);
  let started = false;
  const following = db.beginEvent().then(() => { started = true; });
  await Promise.resolve();
  assert.equal(started, false);
  db.abortEvent();
  await following;
  assert.equal(started, true);
  assert.equal(db.queued, 1);
  db.abortEvent();
  assert.equal(db.queued, 0);
  await assert.rejects(db.beginEvent("barrier", { deadline: Date.now() - 1 }), /expired while waiting/);
  assert.equal(db.queued, 0);
});

test("the UI commit guard and durable append share a transaction, and a refused guard rolls back the event", async () => {
  const { a, admin } = await single();
  await admin.query("create table ui_guard (id integer primary key, checked integer not null)");
  await admin.query("insert into ui_guard values (1, 0)");
  const db = await a.store.open("ui-guard");
  await event(db, async () => {
    await db.exec("create table values_kept (id integer primary key, n integer)");
    await db.exec("insert into values_kept values (1, 1)");
  });
  await db.beginEvent();
  await db.exec("update values_kept set n = 2");
  await assert.rejects(db.commitEvent({ beforeAppend: async sql => {
    await sql.query("update ui_guard set checked = 1 where id = 1");
    throw new Error("preview reset");
  } }), /preview reset/);
  assert.equal((await admin.query("select checked from ui_guard")).rows[0].checked, 0);
  await event(db, async () => assert.deepEqual(await db.query("select n from values_kept"), [{ n: 1 }]));
  const before = Number((await admin.query("select count(*) from bot_log where bot = 'ui-guard'")).rows[0].count);
  await db.beginEvent();
  await db.exec("update values_kept set n = 3");
  await db.commitEvent({ beforeAppend: async sql => {
    await sql.query("update ui_guard set checked = 2 where id = 1");
    assert.equal(Number((await sql.query("select count(*) from bot_log where bot = 'ui-guard'")).rows[0].count), before);
  } });
  assert.equal((await admin.query("select checked from ui_guard")).rows[0].checked, 2);
  assert.equal(Number((await admin.query("select count(*) from bot_log where bot = 'ui-guard'")).rows[0].count), before + 1);
  await event(db, async () => assert.deepEqual(await db.query("select n from values_kept"), [{ n: 3 }]));
});

test("savepoints: a bot's rollback undoes its rows and schema changes; commit keeps them; nested ones undo only their own", async () => {
  const { a, b, takeover } = await single();
  const db = await a.store.open("bot");
  await event(db, async () => {
    await db.exec("create table t (id integer primary key, v text)");
    await db.exec("insert into t (v) values ('before')");
    await db.begin();
    await db.exec("insert into t (v) values ('rolled back')");
    await db.exec("create table gone (id integer primary key)");
    await db.rollback();
    await db.begin();
    await db.exec("insert into t (v) values ('kept')");
    await db.exec("create table kept (id integer primary key)");
    await db.commit();
    await assert.rejects(db.commit(), /No transaction is open/);
    // Nested: an inner rollback undoes only the inner writes; an outer rollback undoes an inner commit too.
    await db.begin();
    await db.exec("insert into t (v) values ('outer kept')");
    await db.begin();
    await db.exec("insert into t (v) values ('inner rolled back')");
    await db.exec("create table inner_gone (id integer primary key)");
    await db.rollback();
    await db.begin();
    await db.exec("insert into t (v) values ('inner kept')");
    await db.commit();
    await db.exec("insert into t (v) values ('outer after')");
    await db.commit();
    await db.begin();
    await db.begin();
    await db.exec("insert into t (v) values ('inner of rolled back')");
    await db.commit();
    await db.rollback();
    // By depth: rolling back the outer one undoes the one inside it too.
    assert.equal(await db.begin(), 1);
    assert.equal(await db.begin(), 2);
    await db.exec("insert into t (v) values ('inner of outer rolled back')");
    await db.rollback(1);
    for (let depth = 1; depth <= 16; depth++) assert.equal(await db.begin(), depth);
    await assert.rejects(db.begin(), /nest 16 deep at most/);
    // Left open (all sixteen): rolled back at the event's end.
    await db.exec("insert into t (v) values ('left open')");
  });
  const local = dump(file(a.dir, "bot"));
  assert.match(local, /kept/);
  assert.match(local, /outer kept[\s\S]*inner kept[\s\S]*outer after/);
  assert.doesNotMatch(local, /rolled back|left open|"gone"|inner_gone|inner of rolled back|inner of outer/);
  await takeover("bot");
  assert.equal(dump(file(b.dir, "bot")), local);
});

test("transactions ended out of order (by depth: not the innermost, or one already undone) fail the event: it can only abort", async () => {
  const { a } = await single();
  const db = await a.store.open("bot");
  await event(db, async () => {
    await db.exec("create table t (id integer primary key, v text)");
  });
  for (const misuse of [
    async () => { await db.begin(); await db.begin(); await db.commit(1); },
    async () => { await db.begin(); await db.begin(); await db.rollback(1); await db.rollback(2); },
  ]) {
    await assert.rejects(event(db, async () => {
      await db.exec("insert into t (v) values ('lost')");
      await misuse().catch(error => assert.match(String(error), /ended out of order/));
      // Every later statement says so too, and the event can't commit.
      await db.exec("insert into t (v) values ('after')");
    }), /ended out of order/);
  }
  assert.doesNotMatch(dump(file(a.dir, "bot")), /lost|after/);
});

test("schema changes, triggers, foreign key actions and AUTOINCREMENT counters replay exactly", async () => {
  const { a, b, takeover } = await single();
  const db = await a.store.open("bot");
  await event(db, async () => {
    await db.exec("create table parent (id integer primary key autoincrement, name text)");
    await db.exec("create table child (id integer primary key, parent integer references parent(id) on delete cascade)");
    await db.exec("create table audit (id integer primary key, what text)");
    await db.exec("create trigger log_parent after insert on parent begin insert into audit (what) values ('parent ' || new.name); end");
    await db.exec("create index child_parent on child(parent)");
    for (const name of ["a", "b", "c"]) await db.exec("insert into parent (name) values (?)", [name]);
    await db.exec("insert into child (parent) values (1), (2), (2)");
  });
  await event(db, async () => {
    await db.exec("delete from parent where id = 2"); // cascades to two children
    await db.exec("delete from parent where id = 3"); // the AUTOINCREMENT counter stays at 3
    await db.exec("alter table parent add column color text default 'red'");
    await db.exec("update parent set color = 'blue' where id = 1");
    await db.exec("create table doomed (id integer primary key, parent integer references parent(id) on delete cascade)");
    await db.exec("insert into doomed (parent) values (1)");
  });
  await event(db, async () => {
    await db.exec("drop table doomed");
    await db.exec("alter table audit rename to history");
  });
  const local = dump(file(a.dir, "bot"));
  const copy = await takeover("bot");
  assert.equal(dump(file(b.dir, "bot")), local);
  await event(copy, async () => {
    await copy.exec("insert into parent (name) values ('d')");
    assert.deepEqual(await copy.query("select id from parent where name = 'd'", []), [{ id: 4 }]);
    assert.deepEqual((await copy.query("select what from history order by id", [])).map(row => row.what), ["parent a", "parent b", "parent c", "parent d"]);
  });
});

test("compaction and restore are equivalent to never compacting, and restoring twice gives the same file", async () => {
  const { a, b, objects, admin, takeover } = await single();
  const db = await a.store.open("bot");
  await event(db, () => db.exec("create table t (id integer primary key, v blob)"));
  for (let index = 0; index < 20; index++) {
    await event(db, () => db.exec("insert into t (v) values (?)", [new Uint8Array([index, 1, 2])]));
    if (index === 7 || index === 15) assert.ok(await db.compact());
  }
  assert.equal(db.position.snapshotSeq, 17);
  const { rows } = await admin.query("select seq from bot_log order by seq");
  assert.deepEqual(rows.map(row => Number(row.seq)), [18, 19, 20, 21]);
  // The snapshot it replaced stays for the collector (snapshot-gc.ts).
  assert.deepEqual([...objects.objects.keys()].sort(), ["snapshots/bot/17-1.sqlite.gz", "snapshots/bot/9-1.sqlite.gz"]);
  const local = dump(file(a.dir, "bot"));
  const copy = await takeover("bot");
  assert.equal(dump(file(b.dir, "bot")), local);
  await b.store.release("bot", { compact: false });
  const again = await b.store.open("bot");
  assert.equal(dump(file(b.dir, "bot")), local);
  assert.notEqual(again, copy);
});

test("restore refuses a snapshot or log that does not match its checksums", async () => {
  const { a, b, objects, admin, takeover } = await single();
  const db = await a.store.open("bot");
  await event(db, () => db.exec("create table t (id integer primary key, v text)"));
  await event(db, () => db.exec("insert into t (v) values ('x')"));
  await db.compact();
  await event(db, () => db.exec("insert into t (v) values ('y')"));
  await takeover("bot");
  await b.store.release("bot", { compact: false });

  const store = objects;
  const [key] = store.objects.keys();
  const original = store.objects.get(key)!;
  const tampered = gunzipSync(original);
  tampered[tampered.length - 1] ^= 1;
  store.objects.set(key, gzipSync(tampered));
  await assert.rejects(b.store.open("bot"), /does not match its checksum/);
  store.objects.set(key, original);

  await admin.query("update bot_log set changeset = changeset || '\\x00'::bytea where seq = 3");
  await assert.rejects(b.store.open("bot"), /does not continue its hash chain/);
});

test("blocked SQL: attach, pragmas off the allowlist, transaction control, vacuum, temp and virtual tables, load_extension", async () => {
  const { a } = await single();
  const db = await a.store.open("bot");
  await event(db, async () => {
    await db.exec("create table t (id integer primary key)");
    for (const sql of [
      "attach database ':memory:' as other", "detach database main", "pragma journal_mode = delete", "pragma journal_mode",
      "pragma writable_schema = 1", "pragma foreign_keys = off", "pragma max_page_count = 999999999", "pragma user_version = 2",
      "begin", "commit", "savepoint x", "release x", "vacuum", "vacuum into '/tmp/stolen.sqlite'", "create temp table x (id integer primary key)",
      "create virtual table v using fts5(x)", "select load_extension('/tmp/evil')", "analyze",
      "select guard('0000000000000000000000000000000000000000', 'trust', 1)",
    ]) {
      await assert.rejects(db.query(sql, []), Error, sql);
    }
    assert.ok(!existsSync("/tmp/stolen.sqlite"));
    await assert.rejects(db.exec("insert into t values (1); drop table t", []), /one statement per call/);
    await assert.rejects(db.exec("create table copy as select * from t", []), /CREATE TABLE \.\.\. AS SELECT/);
    await assert.rejects(db.exec("create table nokey (v text)", []), /needs a PRIMARY KEY/);
    await assert.rejects(db.exec("create table nullable (name text primary key, v text)", []), /declare it NOT NULL/);
    await assert.rejects(db.exec("create table bad (id integer primary key)", [1]), /take no parameters/);
    // Allowed: read-only pragmas, keyed tables of every kind.
    assert.equal((await db.query("pragma table_info(t)", [])).length, 1);
    assert.equal((await db.query("select * from pragma_index_list('t')", [])).length, 0);
    await db.exec("create table named (name text primary key not null, v text)");
    await db.exec("create table pairs (a text, b text, primary key (a, b)) without rowid");
  });
  const tables = new DatabaseSync(file(a.dir, "bot"), { readOnly: true }).prepare("select name from sqlite_schema where type = 'table' order by name").all().map(row => row.name);
  assert.deepEqual(tables, ["named", "pairs", "t"]);
});

test("quotas: statement time, database size, result rows and bytes, event size", async () => {
  const { a } = await single({ limits: { statementMs: 100, maxBytes: 256 * 1024, maxRows: 50, maxResultBytes: 2_000, maxEventBytes: 64 * 1024 } });
  const db: BotDatabase = await a.store.open("bot");
  await event(db, () => db.exec("create table t (id integer primary key, v text)"));

  await db.beginEvent();
  const started = performance.now();
  await assert.rejects(db.query("with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c", []), (error: Error) => error instanceof StatementTimeout && /longer than 100 ms/.test(error.message));
  assert.ok(performance.now() - started < 1_000);
  // A read interrupted leaves the transaction open: the event goes on.
  await db.exec("insert into t (v) values ('after a timeout')");
  await db.commitEvent();

  // A write interrupted inside the event's transaction rolls it all back: the event can only abort.
  await db.beginEvent();
  await db.exec("insert into t (v) values ('lost with the event')");
  await assert.rejects(db.exec("insert into t (v) with recursive c(x) as (select 1 union all select x + 1 from c) select 'x' from c where x = 0", []), StatementTimeout);
  await assert.rejects(db.exec("insert into t (v) values ('more')", []), StatementTimeout);
  await assert.rejects(db.commitEvent(), StatementTimeout);

  await event(db, async () => {
    await assert.rejects(db.query("with recursive c(x) as (select 1 union all select x + 1 from c limit 51) select x from c", []), /more than 50 rows/);
    assert.equal((await db.query("with recursive c(x) as (select 1 union all select x + 1 from c limit 50) select x from c", [])).length, 50);
    await assert.rejects(db.query("select ? as v", ["x".repeat(2_001)]), /more than 2000 bytes/);
  });

  await db.beginEvent();
  await db.exec("insert into t (v) values (?)", ["x".repeat(30 * 1024)]);
  await db.exec("insert into t (v) values (?)", ["x".repeat(30 * 1024)]);
  await db.exec("insert into t (v) values (?)", ["x".repeat(30 * 1024)]);
  await assert.rejects(db.commitEvent(), /more than the 65536 allowed/);

  // Writes past the size cap fail; the database below it keeps working.
  for (let index = 0; index < 2; index++) {
    await event(db, async () => {
      for (let row = 0; row < 2; row++) await db.exec("insert into t (v) values (?)", ["y".repeat(30 * 1024)]);
    });
  }
  await db.beginEvent();
  await assert.rejects(async () => { for (let index = 0; index < 20; index++) await db.exec("insert into t (v) values (?)", ["z".repeat(30 * 1024)]); }, /database is full/);
  db.abortEvent();
  await event(db, async () => assert.deepEqual(await db.query("select count(*) as n from t where v like 'y%'", []), [{ n: 4 }]));
});

test("export is a consistent copy of the committed database", async () => {
  const { a } = await single();
  const db = await a.store.open("bot");
  await event(db, async () => {
    await db.exec("create table t (id integer primary key, v text)");
    await db.exec("insert into t (v) values ('committed')");
  });
  await db.beginEvent();
  await db.exec("insert into t (v) values ('in flight')");
  const path = join(tempDir(), "export.sqlite");
  await db.exportTo(path);
  db.abortEvent();
  assert.ok(readFileSync(path).length > 0);
  const exported = new DatabaseSync(path, { readOnly: true });
  assert.deepEqual(exported.prepare("select v from t").all().map(row => row.v), ["committed"]);
  exported.close();
});

test("events take turns, and SQL outside an event is refused", async () => {
  const { a } = await single();
  const db = await a.store.open("bot");
  await assert.rejects(db.query("select 1", []), /No event is open/);
  await event(db, () => db.exec("create table t (id integer primary key, v integer)"));
  const order: string[] = [];
  await Promise.all([1, 2, 3].map(index => event(db, async () => {
    order.push(`begin ${index}`);
    await db.exec("insert into t (v) values (?)", [index]);
    await new Promise(resolve => setTimeout(resolve, 5));
    order.push(`end ${index}`);
  })));
  assert.deepEqual(order, ["begin 1", "end 1", "begin 2", "end 2", "begin 3", "end 3"]);
  // A read-only event writes no record.
  assert.deepEqual(await event(db, () => db.query("select count(*) as n from t", [])), { result: [{ n: 3 }], seq: null });
});

test("a call that arrives while the event commits is refused, and never reaches the log", async () => {
  const { a, b, takeover } = await single();
  const db = await a.store.open("bot");
  await event(db, () => db.exec("create table kv (key text primary key not null, value text not null)"));
  await db.beginEvent();
  await db.exec("insert into kv values ('a', '1')");
  const committing = db.commitEvent();
  await assert.rejects(db.exec("insert into kv values ('late', '1')"), /still running \(the event is committing\)/);
  await assert.rejects(db.begin(), /still running/);
  await assert.rejects(db.commitEvent(), /already committing/);
  assert.deepEqual(await committing, { seq: 2, wrote: true });
  await takeover("bot");
  assert.equal(dump(file(b.dir, "bot")), dump(file(a.dir, "bot")));
  assert.doesNotMatch(dump(file(b.dir, "bot")), /late/);
});

test("a commit while a statement runs is refused and ends the event: the statement's writes are not kept", async () => {
  const { a } = await single({ limits: { statementMs: 200 } });
  const db = await a.store.open("bot");
  await event(db, () => db.exec("create table t (id integer primary key, v text)"));
  await db.beginEvent();
  await db.exec("insert into t (v) values ('before')");
  const slow = db.exec("insert into t (v) select 'slow' where (with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c) > 0");
  await assert.rejects(db.commitEvent(), /cannot commit while a statement runs/);
  await assert.rejects(slow, StatementTimeout);
  // The next event begins (it would wait forever on one left open).
  assert.deepEqual((await event(db, () => db.query("select v from t", []))).result, []);
});

test("a delivery is recorded as its event commits, after a transaction the bot left open is rolled back, and a new owner reads it", async () => {
  const { a, b, takeover } = await single();
  const db = await a.store.open("bot");
  await db.beginEvent();
  assert.equal(await db.delivered("inbox:1"), false);
  await db.exec("create table t (id integer primary key, v text)");
  await db.exec("insert into t (v) values ('kept')");
  await db.begin();
  await db.exec("insert into t (v) values ('left open')");
  assert.notEqual((await db.commitEvent({ delivery: "inbox:1" })).seq, null);
  // Recorded alone, by an event that wrote nothing else; and again, which changes nothing and writes no record.
  await db.beginEvent();
  assert.notEqual((await db.commitEvent({ delivery: "turn:1" })).seq, null);
  await db.beginEvent();
  assert.equal((await db.commitEvent({ delivery: "inbox:1" })).seq, null);

  const copy = await takeover("bot");
  await event(copy, async () => {
    assert.deepEqual([await copy.delivered("inbox:1"), await copy.delivered("turn:1"), await copy.delivered("inbox:2")], [true, true, false]);
    assert.deepEqual(await copy.query("select v from t", []), [{ v: "kept" }]);
  });
  assert.equal(dump(file(b.dir, "bot")), dump(file(a.dir, "bot")));
});

test("storage errors carry their code; the bot's own SQL errors carry none of them", async () => {
  const { a, takeover } = await single({ limits: { statementMs: 50, maxRows: 1 } });
  const db = await a.store.open("bot");
  const code = async (call: Promise<unknown>) => { try { await call; } catch (error) { return (error as { code?: string }).code; } return "none"; };
  await db.beginEvent();
  assert.equal(await code(db.exec("create table t (v text)")), "refused");
  assert.equal(await code(db.query("pragma journal_mode")), "refused");
  assert.equal(await code(db.query("attach ':memory:' as x")), "refused");
  assert.equal(await code(db.query("select 1 union all select 2")), "quota");
  assert.equal(await code(db.query("with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c")), "timeout");
  assert.equal(await code(db.query("select * from missing")), "ERR_SQLITE_ERROR");
  await db.exec("create table t (id integer primary key)");
  await takeover("bot");
  assert.equal(await code(db.commitEvent()), "lost_claim");
});

test("a schema statement that changes nothing (create table if not exists) writes no log record", async () => {
  const { a, takeover } = await single();
  const db = await a.store.open("noop");
  const create = "create table if not exists kv (key text primary key not null, value text not null)";
  assert.notEqual((await event(db, () => db.exec(create))).seq, null);
  assert.equal((await event(db, () => db.exec(create))).seq, null);
  const { seq } = await event(db, async () => { await db.exec(create); await db.exec("insert into kv values (?, ?)", ["a", "1"]); });
  assert.equal(seq, 2);
  const copy = await takeover("noop");
  await event(copy, async () => assert.deepEqual(await copy.query("select key, value from kv", []), [{ key: "a", value: "1" }]));
});

test("wrote: whether the event's own statements changed rows its commit kept (bot_events.worked), told by the commit; never its delivery's row, a schema change alone, a rolled-back or still-open transaction's rows, nor rows changed back", async () => {
  const { a, takeover } = await single();
  const db = await a.store.open("worker");
  // Every event with a delivery, as the dispatcher's are: its row is camel's, and never makes the event one that wrote.
  let delivered = 0;
  const wrote = async (work: () => Promise<unknown>) => {
    await db.beginEvent();
    try { await work(); }
    catch (error) { db.abortEvent(); throw error; }
    return (await db.commitEvent({ delivery: `inbox:${++delivered}` })).wrote;
  };
  assert.equal(await wrote(async () => {}), false, "nothing but the delivery (its table made, its first row)");
  assert.equal(await wrote(() => db.exec("create table xp (user text primary key not null, n integer not null)")), false, "a table made");
  assert.equal(await wrote(() => db.query("select * from xp", [])), false, "a read");
  assert.equal(await wrote(() => db.exec("insert into xp values (?, 1) on conflict (user) do update set n = n + 1", ["ana"])), true, "a row saved");
  assert.equal(await wrote(() => db.exec("update xp set n = n where user = ?", ["ana"])), false, "a row set to what it was");
  assert.equal(await wrote(async () => { await db.exec("insert into xp values ('bo', 1)"); await db.exec("delete from xp where user = 'bo'"); }), false, "a row made and gone again");
  assert.equal(await wrote(async () => { await db.begin(); await db.exec("update xp set n = 50"); await db.rollback(); }), false, "a transaction rolled back");
  assert.equal(await wrote(async () => { await db.begin(); await db.exec("update xp set n = 60"); }), false, "a transaction still open, which the commit rolls back");
  assert.equal(await wrote(async () => { await db.begin(); await db.exec("update xp set n = 2"); await db.commit(); }), true, "a transaction committed");
  // Rows before a schema change are a step of their own: they count too.
  assert.equal(await wrote(async () => { await db.exec("update xp set n = 3"); await db.exec("create table other (id integer primary key)"); }), true, "rows, then a table");
  assert.equal(await wrote(async () => { await db.exec("update xp set n = 4"); await db.begin(); await db.exec("update xp set n = 70"); }), true, "rows, then a transaction left open");
  // Without a delivery too; and an event that wrote nothing at all has no record.
  await db.beginEvent();
  await db.exec("update xp set n = 5", []);
  assert.deepEqual((await db.commitEvent()).wrote, true);
  await db.beginEvent();
  assert.deepEqual(await db.commitEvent(), { seq: null, wrote: false });
  // What each kept is what replays: the rows and every delivery, on a new owner.
  const copy = await takeover("worker");
  await event(copy, async () => {
    assert.deepEqual(await copy.query("select user, n from xp", []), [{ user: "ana", n: 5 }]);
    assert.equal((await copy.query("select count(*) as n from _camel_deliveries", []))[0].n, delivered);
  });
});

test("interactive events pass background work FIFO without passing default callers", async () => {
  const { a } = await single();
  const db = await a.store.open("priority");
  await db.beginEvent();
  const order: string[] = [];
  const queue = (name: string, lane: "interactive" | "background" | "barrier") => (async () => {
    await db.beginEvent(lane);
    order.push(name);
    await db.commitEvent();
  })();
  const waiting = [queue("message1", "background"), queue("message2", "background"),
    queue("click1", "interactive"), queue("click2", "interactive"), queue("tool", "barrier"),
    queue("message3", "background"), queue("click3", "interactive"), queue("agent", "barrier")];
  assert.equal(db.backlog, 8);
  await db.commitEvent();
  await Promise.all(waiting);
  assert.deepEqual(order, ["click1", "click2", "message1", "message2", "tool", "click3", "message3", "agent"]);
  assert.equal(db.queued, 0);
  assert.equal(db.backlog, 0);
});
