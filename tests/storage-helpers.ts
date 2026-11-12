import { randomBytes } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { MIGRATIONS, compareMigrations, migrate } from "../src/db.ts";
import { BotStore, MemoryObjectStore, Ownership, SqliteWorkers, type CompactionPolicy, type StorageLimits } from "../src/storage/index.ts";

/** CI's Postgres service; locally, camelRun's agent-runtime-pg container works. */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55432/postgres";

const cleanups: Array<() => Promise<void> | void> = [];
after(async () => {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.reverse()) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Storage test cleanup failed");
});

/**
 * A fresh schema with every migration applied (or those up to `upTo`), so test files running in parallel never share rows.
 *
 * `now`: the schema's clock, stopped there. Its own now() comes before Postgres's (pg_catalog is named last in the
 * search path, so the schema's names win), and is made before the migrations, so the tables' defaults use it too: the
 * rows, the code under test and the dashboard queries all read that moment, as the test does. (current_date and
 * current_timestamp still read Postgres's clock; the ops code doesn't use them.)
 */
export async function testDatabase(options: { upTo?: string; now?: Date } = {}) {
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL, connectionTimeoutMillis: 5_000 });
  const schema = `test_${randomBytes(6).toString("hex")}`;
  try {
    try { await admin.connect(); }
    catch (error) { throw new Error(`The storage tests need Postgres at ${TEST_DATABASE_URL} (set TEST_DATABASE_URL): ${(error as Error).message}`); }
    await admin.query(`create schema ${schema}`);
    if (options.now) {
      await admin.query(`create function ${schema}.now() returns timestamptz language sql stable as $$ select '${options.now.toISOString()}'::timestamptz $$`);
    }
  } finally { await admin.end(); }
  const url = new URL(TEST_DATABASE_URL);
  url.searchParams.set("options", options.now ? `-c search_path=${schema},pg_catalog` : `-c search_path=${schema}`);
  const pools: pg.Pool[] = [];
  const pool = () => { const created = new pg.Pool({ connectionString: url.toString(), max: 4 }); pools.push(created); return created; };
  // Register before migration: failed setup must still drop its schema. Neither setup-only connection stays open
  // between worlds; concurrent test files otherwise exhaust Postgres before their file-level after hooks run.
  cleanups.push(async () => {
    for (const created of pools) await created.end().catch(() => {});
    const cleanup = new pg.Client({ connectionString: TEST_DATABASE_URL, connectionTimeoutMillis: 5_000 });
    try {
      await cleanup.connect();
      await cleanup.query(`drop schema ${schema} cascade`);
    } finally { await cleanup.end(); }
  });
  const migration = new pg.Pool({ connectionString: url.toString(), max: 1 });
  try {
    if (options.upTo) {
      // Only the migrations up to `upTo` (a file name), so a test can lay out the rows a later one changes.
      const dir = tempDir();
      for (const name of readdirSync(MIGRATIONS).filter(name => compareMigrations(name, options.upTo!) <= 0)) copyFileSync(join(MIGRATIONS, name), join(dir, name));
      await migrate(migration, dir);
    } else {
      await migrate(migration);
    }
  } finally { await migration.end(); }
  return { pool, schema };
}

/** 23:59:59.9 UTC yesterday: the last tenth of a second of a day, when a day worked out twice moves on to the next. */
export const lastTenth = () => new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 - 100);

export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "camel-bots-storage-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface TestNode { name: string; db: pg.Pool; ownership: Ownership; store: BotStore; dir: string }

/** A cluster of nodes over one schema and one object store, each with its own pool, files and ownership. */
export async function testCluster(options: { ttlMs?: number; workers?: number | ConstructorParameters<typeof SqliteWorkers>[0]; limits?: Partial<StorageLimits>; compaction?: Partial<CompactionPolicy> } = {}) {
  const { pool } = await testDatabase();
  const objects = new MemoryObjectStore();
  // The nodes share the SQLite workers, as nodes in one process may (each bot's database there has a handle of its own).
  const workers = new SqliteWorkers(typeof options.workers === "object" ? options.workers : { size: options.workers ?? 2 });
  cleanups.push(() => workers.close());
  const admin = pool();
  const nodes: TestNode[] = [];
  const node = async (name: string): Promise<TestNode> => {
    const db = pool();
    const ownership = new Ownership(db, { node: name, ttlMs: options.ttlMs ?? 60_000 });
    await ownership.start();
    const dir = tempDir();
    const store = new BotStore({ db, objects, ownership, dir, workers, limits: options.limits, compaction: options.compaction });
    const created = { name, db, ownership, store, dir };
    nodes.push(created);
    return created;
  };
  cleanups.push(() => { for (const { ownership } of nodes) ownership.stop(); });
  /** Kill a node: it stops renewing and its heartbeat is made to expire now (as it would after its TTL). */
  const kill = async (killed: TestNode) => {
    killed.ownership.stop();
    await admin.query("update nodes set expires_at = now() - interval '1 millisecond' where node = $1", [killed.name]);
  };
  return { admin, objects, workers, node, kill };
}

type Value = string | number | bigint | null | Uint8Array;
/** Everything a database holds, as comparable text: its schema, every table's rows in key order, and its counters. */
export function dump(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const schema = db.prepare("select type, name, sql from sqlite_schema where name not like 'sqlite_autoindex%' order by type, name").all();
    const tables = db.prepare("select name from sqlite_schema where type = 'table' order by name").all() as Array<{ name: string }>;
    const rows: Record<string, unknown[]> = {};
    for (const { name } of tables) {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      const keys = (db.prepare(`select name from pragma_table_info(?) where pk > 0 order by pk`).all(name) as Array<{ name: string }>).map(key => `"${key.name}"`);
      rows[name] = db.prepare(`select * from ${quoted} order by ${keys.length ? keys.join(", ") : "1, 2"}`).all()
        .map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, encode(value as Value)])));
    }
    return JSON.stringify({ schema, rows });
  } finally { db.close(); }
}

function encode(value: Value): unknown {
  if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString("hex") };
  if (typeof value === "bigint") return { bigint: value.toString() };
  return value;
}

/** Run one event: begin, `work`, commit (or abort when `work` throws). */
export async function event<T>(database: { beginEvent(): Promise<void>; commitEvent(): Promise<{ seq: number | null }>; abortEvent(): void }, work: () => Promise<T>) {
  await database.beginEvent();
  let result: T;
  try { result = await work(); }
  catch (error) { database.abortEvent(); throw error; }
  const { seq } = await database.commitEvent();
  return { result, seq };
}
