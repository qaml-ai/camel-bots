/**
 * Postgres: a pool and the migrations in `migrations/`, recorded by full filename in `schema_migrations`.
 * Legacy NNN_name.sql files run first; new YYYYMMDDHHMM_name.sql files follow in UTC timestamp order.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export type Db = pg.Pool;
export type Sql = pg.PoolClient;

export const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));

/**
 * DATABASE_URL with DATABASE_HOST, when set, as its host: production's RDS Proxy (infra/terraform/rds-proxy.tf), with
 * the URL's login, database and TLS settings.
 */
export function databaseUrl(url: string, host?: string): string {
  if (!host) return url;
  const parsed = new URL(url);
  parsed.hostname = host;
  return parsed.toString();
}

/** An RDS Proxy endpoint (`<name>.proxy-<id>.<region>.rds.amazonaws.com`). */
const RDS_PROXY = /\.proxy-[a-z0-9]+\.[a-z0-9-]+\.rds\.amazonaws\.com$/i;

/**
 * A pool of DATABASE_POOL_SIZE connections (10 by default) per process, unless `options.max` says, built to abandon a
 * dead database in seconds (a Multi-AZ failover, a reboot) rather than wait on it:
 * - a connection that isn't ready in 5 s fails (the kernel's own connect timeout is about 2 minutes);
 * - TCP keepalive notices a peer that went away while a connection sat idle;
 * - the server stops a statement at 30 s (a startup parameter, except through RDS Proxy, which does not recognize it
 *   there and whose init query sets it instead: infra/terraform/rds-proxy.tf), and the client stops waiting at 35 s,
 *   for when the server can't answer;
 * - a client whose connection failed is dropped, not handed out again (`withClient`), and its error is logged
 *   rather than crashing the process.
 */
export function createPool(connectionString: string, options: Omit<pg.PoolConfig, "connectionString"> = {}): Db {
  const size = Number(process.env.DATABASE_POOL_SIZE || 10);
  if (!Number.isInteger(size) || size < 1) throw new Error(`DATABASE_POOL_SIZE is a whole number of connections, not ${JSON.stringify(process.env.DATABASE_POOL_SIZE)}`);
  const proxied = RDS_PROXY.test(new URL(connectionString).hostname);
  const pool = new pg.Pool({
    connectionString, max: size, ...(proxied ? {} : { statement_timeout: 30_000 }), query_timeout: 35_000,
    connectionTimeoutMillis: 5_000, keepAlive: true, keepAliveInitialDelayMillis: 10_000, ...options,
  });
  // An idle client whose connection drops emits 'error' on the pool; unheard, that would crash the process.
  // On Workers/Hyperdrive, idle sockets are routinely closed by Hyperdrive between queries and during `pool.end()`;
  // `pg.Pool` automatically discards dead idle clients, so suppress benign idle-socket close noise while keeping
  // real errors loud.
  pool.on("error", (error: Error) => {
    if (error.message === "This socket has been closed.") return;
    console.error("postgres:", error.message);
  });
  // So does one that is checked out (the pool listens only while it is idle): the query it is in, or the next one,
  // fails, and `withClient` drops it. Hyperdrive also routinely closes sockets with "This socket has been closed."
  // when recycling connections; suppress that noise here (any active query still receives the rejection directly).
  pool.on("connect", (client) => client.on("error", (error: Error) => {
    if (error.message === "This socket has been closed.") return;
    console.error("postgres:", error.message);
  }));
  return pool;
}

/** Network errors (on connecting, or on a connection that was up). */
const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"]);
/** The server is going away or not taking connections: admin_shutdown, crash_shutdown, cannot_connect_now. */
const SERVER_CODES = new Set(["57P01", "57P02", "57P03"]);
/** What pg says when a connection could not be made in time, dropped, or stopped answering. */
const LOST_MESSAGES = /^(Connection terminated|timeout exceeded when trying to connect|Query read timeout|Client has encountered a connection error|terminating connection)/;

/**
 * Whether an error says the database could not be reached or the connection broke, rather than that the statement
 * was wrong: the client is no good any more, and asking again (on another one) may work.
 */
export function connectionLost(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && (NETWORK_CODES.has(code) || SERVER_CODES.has(code) || code.startsWith("08"))) return true;
  if (error instanceof AggregateError && error.errors.some(connectionLost)) return true;
  return LOST_MESSAGES.test(error.message);
}

/**
 * Whether an error is Postgres refusing a statement for a reason of ours (pg's DatabaseError: a five-character
 * SQLSTATE and a severity): a constraint an upsert names that is gone, a deadlock, a full disk, a missing column. Not
 * the two classes a value can cause, which a bot's input reaches through a host call: 22 (data exception: a NUL in
 * text or jsonb, a number out of range) and 23 (integrity: a check or key its value breaks). Those are the caller's.
 */
export function postgresError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, severity } = error as { code?: unknown; severity?: unknown };
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) && typeof severity === "string" && !code.startsWith("22") && !code.startsWith("23");
}

/**
 * `work`, asked again when the database connection failed (`connectionLost`): up to `delaysMs.length` more times,
 * each after its delay, from half to all of it (jittered, so nodes don't come back in step). Only for work that is
 * safe to do twice: reads, and writes that set what they set again.
 */
export async function retrying<T>(work: () => Promise<T>, delaysMs: readonly number[] = [200, 800]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= delaysMs.length || !connectionLost(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]! * (0.5 + Math.random() / 2)));
    }
  }
}

/** `work` on a client of its own, returned to the pool after; one whose connection failed is closed instead. */
export async function withClient<T>(db: Db, work: (sql: Sql) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let failure: unknown;
  try {
    return await work(client);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    client.release(connectionLost(failure) ? (failure as Error) : undefined);
  }
}

/** `work` in a transaction (`begin` says which kind): committed when it returns, rolled back when it throws. */
export async function transaction<T>(db: Db, work: (sql: Sql) => Promise<T>, begin = "begin"): Promise<T> {
  return withClient(db, async (client) => {
    try {
      await client.query(begin);
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      if (!connectionLost(error)) await client.query("rollback").catch(() => undefined);
      throw error;
    }
  });
}

/** Legacy numbers first, then timestamps; names break ties. Also accepts bare prefixes for test cutoffs. */
export function compareMigrations(a: string, b: string): number {
  const legacy = (name: string) => /^\d{3}(?:_|$)/.test(name);
  return Number(legacy(b)) - Number(legacy(a))
    || Number(a.split("_", 1)[0]) - Number(b.split("_", 1)[0])
    || (a < b ? -1 : a > b ? 1 : 0);
}

/** Apply every missing filename, even older timestamps, one runner at a time per schema. */
export async function migrate(db: Db, directory = MIGRATIONS): Promise<string[]> {
  const files = readdirSync(directory).filter((name) => name.endsWith(".sql")).sort(compareMigrations);
  // A misnamed file would otherwise be skipped without a word, and its tables never made.
  const misnamed = files.filter((name) => !/^(?:\d{3}|\d{12})_[a-z0-9_]+\.sql$/.test(name));
  if (misnamed.length) throw new Error(`Migration file names must be NNN_name.sql or YYYYMMDDHHMM_name.sql: ${misnamed.join(", ")}`);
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
