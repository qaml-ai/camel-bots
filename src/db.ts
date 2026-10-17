/**
 * Postgres: a pool and the migrations in `migrations/` (`NNN_name.sql`, applied in order, once each, recorded in
 * `schema_migrations`). Every part of camel-bots adds its tables as a new numbered file.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export type Db = pg.Pool;
export type Sql = pg.PoolClient;

export const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));

/** A pool of DATABASE_POOL_SIZE connections (10 by default) per process, unless `options.max` says. */
export function createPool(connectionString: string, options: Omit<pg.PoolConfig, "connectionString"> = {}): Db {
  const size = Number(process.env.DATABASE_POOL_SIZE || 10);
  if (!Number.isInteger(size) || size < 1) throw new Error(`DATABASE_POOL_SIZE is a whole number of connections, not ${JSON.stringify(process.env.DATABASE_POOL_SIZE)}`);
  const pool = new pg.Pool({ connectionString, max: size, statement_timeout: 30_000, ...options });
  // An idle client whose connection drops emits 'error' on the pool; unheard, that would crash the process.
  pool.on("error", (error) => console.error("postgres:", error.message));
  return pool;
}

export async function transaction<T>(db: Db, work: (sql: Sql) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Apply the pending migrations, one runner at a time per schema. Returns the files it applied. */
export async function migrate(db: Db, directory = MIGRATIONS): Promise<string[]> {
  const files = readdirSync(directory)
    .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  return transaction(db, async (sql) => {
    await sql.query("select pg_advisory_xact_lock(hashtext('camel-bots-migrations:' || coalesce(current_schema(), '')))");
    await sql.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())");
    const applied = new Set((await sql.query<{ name: string }>("select name from schema_migrations")).rows.map((row) => row.name));
    const pending = files.filter((name) => !applied.has(name));
    for (const name of pending) {
      await sql.query(readFileSync(join(directory, name), "utf8"));
      await sql.query("insert into schema_migrations (name) values ($1)", [name]);
    }
    return pending;
  });
}
