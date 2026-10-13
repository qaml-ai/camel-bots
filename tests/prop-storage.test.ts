import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import fc from "fast-check";
import type pg from "pg";
import { BotStore, LostClaim, MemoryObjectStore, Ownership, SqliteWorkers, type BotDatabase } from "../src/storage/index.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

/**
 * Random interleavings of events (committed, aborted, or cut off by their owner's death), some under a delivery id
 * (read as the event begins, recorded as it commits), bot transactions kept, rolled back or left open at the event's
 * end, schema changes, compactions (between events and while one is open, and by themselves every few commits),
 * crashes, takeovers, releases, and commits by an owner already taken for dead. Each commit says whether the event's own
 * statements wrote rows (bot_events.worked), never counting its delivery's row. After every takeover and at the end, the
 * restored database must equal a reference model that applies exactly the committed events.
 *
 * PROP_RUNS sets the number of runs (default 25); fast-check prints the seed and path to replay a failure.
 */

type Write =
  | { op: "set"; k: string; v: number }
  | { op: "del"; k: string }
  | { op: "add" }
  | { op: "pop" }
  | { op: "table"; n: number }
  | { op: "drop"; n: number };

type Op =
  | { type: "event"; delivery: string | null; writes: Write[]; inner: { writes: Write[]; end: "commit" | "rollback" | "open" } | null; end: "commit" | "abort" | "crash"; compactMidway: boolean }
  | { type: "compact" }
  | { type: "crash" }
  | { type: "release" }
  | { type: "stale" };

interface Model { kv: Map<string, number>; items: Map<number, string>; counter: number; tables: Map<number, number>; deliveries: Set<string> }

const keys = fc.constantFrom("a", "b", "c", "d");
const DELIVERIES = ["d1", "d2", "d3"];
const table = fc.integer({ min: 0, max: 2 });
const write: fc.Arbitrary<Write> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant("set" as const), k: keys, v: fc.integer({ min: 0, max: 99 }) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("del" as const), k: keys }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("add" as const) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("pop" as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("table" as const), n: table }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("drop" as const), n: table }) },
);
const op: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      type: fc.constant("event" as const),
      delivery: fc.option(fc.constantFrom(...DELIVERIES)),
      writes: fc.array(write, { maxLength: 5 }),
      inner: fc.option(fc.record({ writes: fc.array(write, { minLength: 1, maxLength: 3 }), end: fc.constantFrom("commit" as const, "rollback" as const, "open" as const) })),
      end: fc.constantFrom("commit" as const, "commit" as const, "commit" as const, "abort" as const, "crash" as const),
      compactMidway: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ type: "compact" as const }) },
  { weight: 1, arbitrary: fc.constant({ type: "crash" as const }) },
  { weight: 1, arbitrary: fc.constant({ type: "release" as const }) },
  { weight: 1, arbitrary: fc.constant({ type: "stale" as const }) },
);

const clone = (model: Model): Model => ({ kv: new Map(model.kv), items: new Map(model.items), counter: model.counter, tables: new Map(model.tables), deliveries: new Set(model.deliveries) });
/** Whether two models hold the same kv and items rows (the tables' rows can go with a drop, which changes no row). */
const sameRows = (a: Model, b: Model) => isDeepStrictEqual(a.kv, b.kv) && isDeepStrictEqual(a.items, b.items);

async function apply(db: BotDatabase, model: Model, change: Write) {
  switch (change.op) {
    case "set":
      await db.exec("insert into kv (k, v) values (?, ?) on conflict (k) do update set v = excluded.v", [change.k, change.v]);
      model.kv.set(change.k, change.v);
      break;
    case "del":
      await db.exec("delete from kv where k = ?", [change.k]);
      model.kv.delete(change.k);
      break;
    case "add": {
      const { lastInsertRowid } = await db.exec("insert into items (k) values ('x')", []);
      model.counter = Math.max(model.counter, ...model.items.keys()) + 1;
      assert.equal(lastInsertRowid, model.counter);
      model.items.set(model.counter, "x");
      break;
    }
    case "pop":
      await db.exec("delete from items where id = (select max(id) from items)", []);
      if (model.items.size) model.items.delete(Math.max(...model.items.keys()));
      break;
    case "table":
      await db.exec(`create table if not exists x_${change.n} (id integer primary key, v integer)`, []);
      await db.exec(`insert into x_${change.n} (v) values (1)`, []);
      model.tables.set(change.n, (model.tables.get(change.n) ?? 0) + 1);
      break;
    case "drop":
      await db.exec(`drop table if exists x_${change.n}`, []);
      model.tables.delete(change.n);
      break;
  }
}

async function verify(db: BotDatabase, model: Model) {
  await db.beginEvent();
  try {
    assert.deepEqual(await db.query("select k, v from kv order by k", []), [...model.kv].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => ({ k, v })));
    assert.deepEqual(await db.query("select id, k from items order by id", []), [...model.items].sort(([a], [b]) => a - b).map(([id, k]) => ({ id, k })));
    assert.deepEqual(await db.query("select seq from sqlite_sequence where name = 'items'", []), model.counter ? [{ seq: model.counter }] : []);
    const tables = await db.query("select name from sqlite_schema where name like 'x\\_%' escape '\\' order by name", []);
    assert.deepEqual(tables.map(row => row.name), [...model.tables.keys()].sort().map(n => `x_${n}`));
    for (const [n, count] of model.tables) assert.deepEqual(await db.query(`select count(*) as n from x_${n}`, []), [{ n: count }]);
    for (const delivery of DELIVERIES) assert.equal(await db.delivered(delivery), model.deliveries.has(delivery), delivery);
  } finally { db.abortEvent(); }
}

interface Node { name: string; db: pg.Pool; ownership: Ownership; store: BotStore }

test("storage: restored databases equal the reference model over random events, crashes, takeovers and compactions", async () => {
  const { pool, schema } = await testDatabase();
  const admin = pool();
  const workers = new SqliteWorkers({ size: 2 });
  let run = 0;
  const errors = console.error;
  console.error = () => {};
  try {
    await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 25 }), async ops => {
      const bot = `bot_${++run}`;
      const objects = new MemoryObjectStore();
      const nodes: Node[] = [];
      let made = 0;
      const node = async (): Promise<Node> => {
        const db = pool();
        const created = { name: `http://${schema}-${run}-${++made}`, db, ownership: new Ownership(db, { node: `http://${schema}-${run}-${made}` }), store: undefined as unknown as BotStore };
        await created.ownership.start();
        created.store = new BotStore({ db, objects, ownership: created.ownership, dir: tempDir(), workers, compaction: { records: 4 } });
        nodes.push(created);
        return created;
      };
      let model: Model = { kv: new Map(), items: new Map(), counter: 0, tables: new Map(), deliveries: new Set() };
      let owner: { node: Node; db: BotDatabase } | undefined;
      let ready = false;
      /** The last owner that died with its process still running, whether it has an event open, and in it a transaction. */
      let dead: { node: Node; db: BotDatabase; open: boolean; transaction: boolean } | undefined;

      const current = async () => {
        if (owner) return owner.db;
        const next = await node();
        const db = await next.store.open(bot);
        if (ready) await verify(db, model);
        owner = { node: next, db };
        return db;
      };
      const crash = async (open: boolean, transaction = false) => {
        if (!owner) return;
        owner.node.ownership.stop();
        await admin.query("update nodes set expires_at = now() - interval '1 millisecond' where node = $1", [owner.node.name]);
        if (dead) await dead.node.db.end().catch(() => {});
        dead = { ...owner, open, transaction };
        owner = undefined;
      };

      try {
        const setup = await current();
        await setup.beginEvent();
        await setup.exec("create table kv (k text primary key not null, v integer)", []);
        await setup.exec("create table items (id integer primary key autoincrement, k text)", []);
        await setup.commitEvent();
        ready = true;

        for (const step of ops) {
          if (step.type === "event") {
            const db = await current();
            const next = clone(model);
            await db.beginEvent();
            if (step.delivery) assert.equal(await db.delivered(step.delivery), model.deliveries.has(step.delivery));
            for (const change of step.writes) await apply(db, next, change);
            if (step.compactMidway) await db.compact();
            if (step.inner) {
              await db.begin();
              const inside = clone(next);
              for (const change of step.inner.writes) await apply(db, inside, change);
              if (step.inner.end === "commit") { await db.commit(); Object.assign(next, inside); }
              else if (step.inner.end === "rollback") await db.rollback();
              // Left open: the event's end rolls it back.
            }
            if (step.end === "commit") {
              const { wrote } = await db.commitEvent(step.delivery ? { delivery: step.delivery } : {});
              // Kept rows that differ from the event's start: it wrote. Nothing kept written (no writes, or only in a
              // transaction rolled back or left open): it didn't, whatever its delivery's row.
              if (!sameRows(model, next)) assert.equal(wrote, true);
              if (!step.writes.length && step.inner?.end !== "commit") assert.equal(wrote, false);
              if (step.delivery) next.deliveries.add(step.delivery);
              model = next;
            }
            else if (step.end === "abort") db.abortEvent();
            else await crash(true, step.inner?.end === "open");
          } else if (step.type === "compact") {
            await (await current()).compact();
          } else if (step.type === "crash") {
            await current();
            await crash(false);
          } else if (step.type === "release") {
            if (!owner) continue;
            await owner.node.store.release(bot);
            await owner.node.ownership.close();
            owner = undefined;
          } else if (dead) {
            // Once a successor has taken the bot, a commit by the owner taken for dead never lands. (Before that, it may:
            // its epoch is still the latest, so nothing else has written.)
            await current();
            const stale = dead.db;
            if (!dead.open) await stale.beginEvent();
            // In a transaction its event left open, its insert is rolled back with it at the commit, which then has
            // nothing to write: nothing lands, refused or not.
            const left = dead.open && dead.transaction;
            dead.open = false;
            await stale.exec("insert into kv (k, v) values ('stale', 1) on conflict (k) do update set v = v + 1", []);
            if (left) await stale.commitEvent().then(result => assert.equal(result.seq, null), error => assert.ok(error instanceof LostClaim, String(error)));
            else await assert.rejects(stale.commitEvent(), LostClaim);
          }
        }
        await crash(false);
        await verify(await current(), model);
      } finally {
        for (const created of nodes) {
          created.ownership.stop();
          await created.db.end().catch(() => {});
        }
      }
    }), { numRuns: Number(process.env.PROP_RUNS ?? 25), includeErrorInReport: true });
  } finally {
    console.error = errors;
    await workers.close();
  }
});
