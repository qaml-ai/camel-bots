import pg from "pg";
import { migrate } from "../src/db.ts";

export const TEMPLATE_DB = "camel_bots_template";

const VALID_DB_NAME = /^[a-z_][a-z0-9_]{1,62}$/;
const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const TEMPLATE_LOCK_KEY = "camel_bots_template_db";

export function isLocalDatabaseUrl(urlStr: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(urlStr).hostname);
  } catch {
    return false;
  }
}

function assertLocalUrl(baseUrl: string): void {
  if (!isLocalDatabaseUrl(baseUrl)) {
    throw new Error(`Test template databases must be local, got: ${baseUrl}`);
  }
}

function assertValidDbName(dbName: string): void {
  if (!VALID_DB_NAME.test(dbName)) {
    throw new Error(`Invalid test database name: ${dbName}`);
  }
}

function databaseUrlWithName(baseUrl: string, dbName: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  parsed.searchParams.delete("options");
  return parsed.toString();
}

function adminUrl(baseUrl: string): string {
  return databaseUrlWithName(baseUrl, "postgres");
}

async function withTemplateLock<T>(baseUrl: string, work: (admin: pg.Client) => Promise<T>): Promise<T> {
  assertLocalUrl(baseUrl);
  const admin = new pg.Client({ connectionString: adminUrl(baseUrl), connectionTimeoutMillis: 5_000 });
  await admin.connect();
  try {
    await admin.query("select pg_advisory_lock(hashtext($1))", [TEMPLATE_LOCK_KEY]);
    try {
      return await work(admin);
    } finally {
      await admin.query("select pg_advisory_unlock(hashtext($1))", [TEMPLATE_LOCK_KEY]).catch(() => {});
    }
  } finally {
    await admin.end().catch(() => {});
  }
}

async function createMigratedTemplate(admin: pg.Client, baseUrl: string): Promise<void> {
  const existing = await admin.query("select 1 from pg_database where datname = $1", [TEMPLATE_DB]);
  if (existing.rowCount) return;

  await admin.query(`create database "${TEMPLATE_DB}"`);
  const templatePool = new pg.Pool({ connectionString: databaseUrlWithName(baseUrl, TEMPLATE_DB), max: 1 });
  try {
    await migrate(templatePool);
  } catch (error) {
    await templatePool.end().catch(() => {});
    await admin.query(`drop database if exists "${TEMPLATE_DB}" with (force)`).catch(() => {});
    throw error;
  }
  await templatePool.end();

  // Wait briefly for the migration backend to exit pg_stat_activity so CREATE DATABASE ... TEMPLATE avoids 55006.
  for (let i = 0; i < 20; i++) {
    const { rows } = await admin.query<{ n: number }>(
      "select count(*)::int as n from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()",
      [TEMPLATE_DB],
    );
    if ((rows[0]?.n ?? 0) === 0) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** Ensure `camel_bots_template` exists and has every repo migration applied. */
export async function ensureTemplateDatabase(baseUrl: string): Promise<void> {
  await withTemplateLock(baseUrl, admin => createMigratedTemplate(admin, baseUrl));
}

/** Clone `camel_bots_template` into `dbName` (creating & migrating the template first if missing). */
export async function cloneTemplateDatabase(baseUrl: string, dbName: string): Promise<string> {
  assertValidDbName(dbName);
  await withTemplateLock(baseUrl, async admin => {
    await createMigratedTemplate(admin, baseUrl);
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await admin.query(`create database "${dbName}" template "${TEMPLATE_DB}"`);
        return;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "55006" && attempt < 4) {
          await new Promise(resolve => setTimeout(resolve, 100));
          continue;
        }
        throw error;
      }
    }
  });
  return databaseUrlWithName(baseUrl, dbName);
}

/** Drop a cloned test database forcefully. */
export async function dropClonedDatabase(baseUrl: string, dbName: string): Promise<void> {
  assertValidDbName(dbName);
  assertLocalUrl(baseUrl);
  const admin = new pg.Client({ connectionString: adminUrl(baseUrl), connectionTimeoutMillis: 5_000 });
  await admin.connect();
  try {
    await admin.query(`drop database if exists "${dbName}" with (force)`);
  } finally {
    await admin.end().catch(() => {});
  }
}
