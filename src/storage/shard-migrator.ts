import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type pg from "pg";
import { transaction } from "../db.ts";
import type {
  WorkerdClient,
  WorkerdExportChunk,
  WorkerdShardSchema,
  WorkerdShardStats,
  WorkerdStorageMode,
} from "../runtime/workerd-exec.ts";
import type { SqlRow, SqlValue } from "../types.ts";
import { LostClaim } from "./errors.ts";
import { NotOwner, type Ownership } from "./ownership.ts";
import type { BotStore } from "./store.ts";

export type ShardBackend = "legacy" | "migrating" | "workerd";

export interface ShardMigrationResult {
  shardId: string;
  status: "migrated" | "already_migrated" | "initialized_empty";
  schemaSha256: string | null;
  rowCount: number;
  byteSize: number;
  tables: number;
  durationMs: number;
}

export interface StorageMigrationStatus {
  mode: WorkerdStorageMode;
  counts: {
    workerd: number;
    migrating: number;
    legacyTracked: number;
    legacyUnmigrated: number;
  };
  recentErrors: Array<{
    shardId: string;
    lastError: string;
    updatedAt: string;
  }>;
}

export interface SweepLegacyOptions {
  limit?: number;
  concurrency?: number;
  dryRun?: boolean;
  includePreviews?: boolean;
}

export interface SweepLegacyResult {
  dryRun: boolean;
  candidates: number;
  migrated: string[];
  alreadyMigrated: string[];
  skippedNotOwner: string[];
  failed: Array<{ shardId: string; error: string }>;
}

export class ShardMigrationError extends Error {
  readonly shardId: string;
  readonly retryable: boolean;
  readonly mismatches?: string[];

  constructor(
    shardId: string,
    message: string,
    options: { retryable?: boolean; mismatches?: string[]; cause?: unknown } = {},
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "ShardMigrationError";
    this.shardId = shardId;
    this.retryable = options.retryable ?? true;
    this.mismatches = options.mismatches;
  }
}

export interface ShardMigratorOptions {
  db: pg.Pool;
  legacy: BotStore;
  ownership: Ownership;
  client: WorkerdClient;
  /** Maximum rows per `/import` append request (default: 500). */
  maxRowsPerChunk?: number;
  /** Maximum approximate JSON bytes per `/import` append request (default: 1.5 MiB). */
  maxBytesPerChunk?: number;
  /** Optional storage cap forwarded to `BotShardDO` `/import`. */
  maxStorageBytes?: number;
}

const DEFAULT_MAX_ROWS_PER_CHUNK = 500;
const DEFAULT_MAX_BYTES_PER_CHUNK = 1_500_000;
const STAT_SCAN_BATCH = 500;

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Matches `BotShardDO.isInternalSchemaName`: excludes `sqlite_*` and `_cf_*`, keeps `_camel_*` host tables. */
export function isInternalSchemaName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("sqlite_") || lower.startsWith("_cf_");
}

/** Encode a JS/SQLite parameter into `BotShardDO`'s wire format (`$bytes`, `$bigint`). */
export function encodeWorkerdSqlValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (value instanceof Uint8Array) {
    return { $bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
  }
  if (value instanceof ArrayBuffer) {
    return { $bytes: Buffer.from(new Uint8Array(value)).toString("base64") };
  }
  if (ArrayBuffer.isView(value)) {
    return { $bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

/** Decode a value returned by `BotShardDO` (`$bytes` -> `Uint8Array`, `$bigint` -> `bigint`). */
export function decodeWorkerdSqlValue(value: unknown): SqlValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
  if (typeof value === "object" && !Array.isArray(value)) {
    const tagged = value as Record<string, unknown>;
    if (typeof tagged.$bigint === "string" && /^-?\d{1,20}$/.test(tagged.$bigint)) {
      return BigInt(tagged.$bigint);
    }
    if (typeof tagged.$bytes === "string") {
      return new Uint8Array(Buffer.from(tagged.$bytes, "base64"));
    }
  }
  throw new TypeError(`Unsupported SQL value from workerd: ${typeof value}`);
}

/** Decode a row returned by `BotShardDO` into a camel-bots `SqlRow`. */
export function decodeWorkerdSqlRow(row: Record<string, unknown>): SqlRow {
  const out: SqlRow = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = decodeWorkerdSqlValue(value);
  }
  return out;
}

interface LocalTableMeta {
  name: string;
  columns: string[];
  pkColumns: string[];
}

/** Read non-internal schema objects & sequences from a local SQLite database, matching `BotShardDO.readShardSchema`. */
export function readLocalSchema(db: DatabaseSync): WorkerdShardSchema {
  const tableRows = db
    .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND sql IS NOT NULL ORDER BY name ASC")
    .all() as Array<{ name: string; sql: string }>;
  const tables = tableRows
    .filter((r) => !isInternalSchemaName(r.name))
    .map((r) => ({ name: r.name, sql: r.sql }));

  const indexRows = db
    .prepare("SELECT name, tbl_name AS tableName, sql FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL ORDER BY name ASC")
    .all() as Array<{ name: string; tableName: string; sql: string }>;
  const indexes = indexRows
    .filter((r) => !isInternalSchemaName(r.name) && !isInternalSchemaName(r.tableName))
    .map((r) => ({ name: r.name, tableName: r.tableName, sql: r.sql }));

  const triggerRows = db
    .prepare("SELECT name, tbl_name AS tableName, sql FROM sqlite_schema WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY name ASC")
    .all() as Array<{ name: string; tableName: string; sql: string }>;
  const triggers = triggerRows
    .filter((r) => !isInternalSchemaName(r.name) && !isInternalSchemaName(r.tableName))
    .map((r) => ({ name: r.name, tableName: r.tableName, sql: r.sql }));

  const viewRows = db
    .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'view' AND sql IS NOT NULL ORDER BY name ASC")
    .all() as Array<{ name: string; sql: string }>;
  const views = viewRows
    .filter((r) => !isInternalSchemaName(r.name))
    .map((r) => ({ name: r.name, sql: r.sql }));

  const hasSeq = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'").get(),
  );
  let sequences: Array<{ name: string; seq: number }> = [];
  if (hasSeq) {
    const seqRows = db
      .prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name ASC")
      .all() as Array<{ name: string; seq: number }>;
    sequences = seqRows
      .filter((r) => !isInternalSchemaName(r.name))
      .map((r) => ({ name: r.name, seq: Number(r.seq) }));
  }

  return { tables, indexes, triggers, views, sequences };
}

function getLocalTableMeta(db: DatabaseSync, tableName: string): LocalTableMeta {
  const info = db
    .prepare(`PRAGMA table_info(${quoteIdent(tableName)})`)
    .all() as Array<{ cid: number; name: string; pk: number }>;
  info.sort((a, b) => Number(a.cid) - Number(b.cid));
  const columns = info.map((c) => c.name);
  const pkColumns = info
    .filter((c) => Number(c.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((c) => c.name);
  return { name: tableName, columns, pkColumns };
}

/**
 * Projection that avoids Node `node:sqlite`'s safe-integer RangeError on 64-bit integers
 * while matching `BotShardDO.buildExactSelectProjection` bit-for-bit.
 */
function buildSafeExactProjection(columns: string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < columns.length; i++) {
    const q = quoteIdent(columns[i]!);
    parts.push(
      `CASE WHEN typeof(${q}) = 'integer' AND (${q} > 9007199254740991 OR ${q} < -9007199254740991) THEN NULL ELSE ${q} END AS "__c${i}"`,
    );
    parts.push(
      `CASE WHEN typeof(${q}) = 'integer' AND (${q} > 9007199254740991 OR ${q} < -9007199254740991) THEN CAST(${q} AS TEXT) ELSE NULL END AS "__b${i}"`,
    );
  }
  return parts.join(", ");
}

function decodeProjectedRow(raw: Record<string, unknown>, colCount: number): unknown[] {
  const out = new Array<unknown>(colCount);
  for (let i = 0; i < colCount; i++) {
    const bigText = raw[`__b${i}`];
    if (typeof bigText === "string") {
      out[i] = { $bigint: bigText };
    } else {
      out[i] = encodeWorkerdSqlValue(raw[`__c${i}`]);
    }
  }
  return out;
}

/** Compute the exact canonical schema SHA-256 matching `BotShardDO.computeShardStats`. */
export function computeSchemaSha256(schema: WorkerdShardSchema): string {
  const canonicalSchema = {
    tables: schema.tables.map((t) => ({ name: t.name, sql: t.sql.trim() })),
    indexes: schema.indexes.map((i) => ({ name: i.name, tableName: i.tableName, sql: i.sql.trim() })),
    triggers: schema.triggers.map((t) => ({ name: t.name, tableName: t.tableName, sql: t.sql.trim() })),
    views: schema.views.map((v) => ({ name: v.name, sql: v.sql.trim() })),
    sequences: schema.sequences,
  };
  return createHash("sha256").update(JSON.stringify(canonicalSchema)).digest("hex");
}

/** Compute deterministic stats & SHA-256 hashes for a local SQLite database matching `BotShardDO.computeShardStats`. */
export function computeLocalShardStats(
  db: DatabaseSync,
  preloadedSchema?: WorkerdShardSchema,
  databaseSizeBytes = 0,
): WorkerdShardStats {
  const schema = preloadedSchema ?? readLocalSchema(db);
  const tablesStats: Record<string, { rowCount: number; sha256: string }> = {};
  let totalRows = 0;

  for (const tbl of schema.tables) {
    const meta = getLocalTableMeta(db, tbl.name);
    const hasher = createHash("sha256");
    let rowCount = 0;

    if (meta.columns.length > 0) {
      const proj = buildSafeExactProjection(meta.columns);
      const orderCols = (meta.pkColumns.length > 0 ? meta.pkColumns : meta.columns)
        .map((c) => `${quoteIdent(c)} ASC`)
        .join(", ");
      const stmt = db.prepare(
        `SELECT ${proj} FROM ${quoteIdent(meta.name)} ORDER BY ${orderCols} LIMIT ? OFFSET ?`,
      );
      let offset = 0;
      for (;;) {
        const batch = stmt.all(STAT_SCAN_BATCH, offset) as Record<string, unknown>[];
        if (batch.length === 0) break;
        for (const rawRow of batch) {
          const encoded = decodeProjectedRow(rawRow, meta.columns.length);
          hasher.update(JSON.stringify(encoded));
          hasher.update("\n");
          rowCount++;
        }
        offset += batch.length;
        if (batch.length < STAT_SCAN_BATCH) break;
      }
    }

    tablesStats[tbl.name] = { rowCount, sha256: hasher.digest("hex") };
    totalRows += rowCount;
  }

  return {
    tables: tablesStats,
    totalRows,
    schemaSha256: computeSchemaSha256(schema),
    databaseSizeBytes,
  };
}

/** Strictly verify that target `BotShardDO` stats match source local SQLite stats 100%. */
export function verifyShardStats(
  expected: WorkerdShardStats,
  actual: WorkerdShardStats | undefined,
): { ok: true } | { ok: false; mismatches: string[] } {
  if (!actual) {
    return { ok: false, mismatches: ["BotShardDO finalize response omitted stats"] };
  }
  const mismatches: string[] = [];
  if (actual.schemaSha256 !== expected.schemaSha256) {
    mismatches.push(
      `schemaSha256 mismatch: expected ${expected.schemaSha256}, got ${actual.schemaSha256}`,
    );
  }
  if (actual.totalRows !== expected.totalRows) {
    mismatches.push(`totalRows mismatch: expected ${expected.totalRows}, got ${actual.totalRows}`);
  }
  const expectedNames = Object.keys(expected.tables).sort();
  const actualNames = Object.keys(actual.tables ?? {}).sort();
  const expectedSet = new Set(expectedNames);
  const actualSet = new Set(actualNames);
  for (const name of expectedNames) {
    if (!actualSet.has(name)) mismatches.push(`missing table in target: ${name}`);
  }
  for (const name of actualNames) {
    if (!expectedSet.has(name)) mismatches.push(`unexpected table in target: ${name}`);
  }
  for (const name of expectedNames) {
    const exp = expected.tables[name]!;
    const act = actual.tables?.[name];
    if (!act) continue;
    if (act.rowCount !== exp.rowCount) {
      mismatches.push(`table ${name} rowCount mismatch: expected ${exp.rowCount}, got ${act.rowCount}`);
    }
    if (act.sha256 !== exp.sha256) {
      mismatches.push(`table ${name} sha256 mismatch: expected ${exp.sha256}, got ${act.sha256}`);
    }
  }
  return mismatches.length === 0 ? { ok: true } : { ok: false, mismatches };
}

/**
 * Reconstruct a consistent standalone SQLite file at `targetPath` from a `BotShardDO` shard via
 * paginated `/export`, verifying 100% SHA-256 + row-count parity on the reconstructed file.
 */
export async function reconstructLocalSqlite(
  targetPath: string,
  client: WorkerdClient,
  shardId: string,
): Promise<WorkerdShardStats> {
  await rm(targetPath, { force: true });
  const db = new DatabaseSync(targetPath);
  let schema: WorkerdShardSchema | undefined;
  let remoteStats: WorkerdShardStats | undefined;

  try {
    db.exec("PRAGMA journal_mode = delete; PRAGMA synchronous = off; PRAGMA foreign_keys = off");
    let cursor = null;
    let first = true;
    for (;;) {
      const page = await client.shardExport(shardId, {
        cursor,
        includeSchema: first,
        includeChecksums: false,
      });
      if (!page.ok) {
        throw new Error(`BotShardDO export failed for ${shardId}`);
      }
      if (first) {
        schema = page.schema;
        if (!schema) throw new Error(`BotShardDO export for ${shardId} returned no schema`);
        for (const tbl of schema.tables) {
          if (isInternalSchemaName(tbl.name)) continue;
          db.exec(tbl.sql);
        }
        first = false;
      }

      if (page.chunks.length > 0) {
        db.exec("BEGIN");
        try {
          for (const chunk of page.chunks) {
            if (isInternalSchemaName(chunk.table) || chunk.columns.length === 0) continue;
            const colList = chunk.columns.map(quoteIdent).join(", ");
            const placeholders = chunk.columns.map(() => "?").join(", ");
            const insert = db.prepare(
              `INSERT OR REPLACE INTO ${quoteIdent(chunk.table)} (${colList}) VALUES (${placeholders})`,
            );
            for (const row of chunk.rows) {
              const decoded = row.map((cell) => decodeWorkerdSqlValue(cell) as SQLInputValue);
              insert.run(...decoded);
            }
          }
          db.exec("COMMIT");
        } catch (err) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw err;
        }
      }

      if (page.done || !page.nextCursor) {
        const statsPage = await client.shardExport(shardId, { statsOnly: true });
        remoteStats = statsPage.stats;
        break;
      }
      cursor = page.nextCursor;
    }

    if (schema) {
      for (const idx of schema.indexes) {
        if (!isInternalSchemaName(idx.name)) db.exec(idx.sql);
      }
      for (const view of schema.views) {
        if (!isInternalSchemaName(view.name)) db.exec(view.sql);
      }
      for (const trig of schema.triggers) {
        if (!isInternalSchemaName(trig.name)) db.exec(trig.sql);
      }
      if (schema.sequences.length > 0) {
        const hasSeq = Boolean(
          db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'").get(),
        );
        if (hasSeq) {
          db.exec("DELETE FROM sqlite_sequence WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'");
          const ins = db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)");
          for (const seq of schema.sequences) {
            if (!isInternalSchemaName(seq.name)) ins.run(seq.name, seq.seq);
          }
        }
      }
    }

    db.exec("PRAGMA foreign_keys = on");
    const localStats = computeLocalShardStats(db);
    if (remoteStats) {
      const check = verifyShardStats(remoteStats, localStats);
      if (!check.ok) {
        throw new Error(`Export verification failed for ${shardId}: ${check.mismatches.join("; ")}`);
      }
    }
    return localStats;
  } catch (err) {
    try { db.close(); } catch {}
    await rm(targetPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    if (db.isOpen) db.close();
  }
}

/**
 * Atomic, checksum-verified per-bot SQLite migrator from legacy `BotStore` (SQLite + Postgres
 * `bot_log` + S3 snapshots) into `workerd` `BotShardDO`.
 *
 * Guarantees ZERO DATA LOSS:
 * 1. Acquires the legacy Postgres `bot_owners` lease + an exclusive barrier turn so no concurrent
 *    write can land in legacy SQLite during export/import.
 * 2. Exports a consistent WAL-checkpointed snapshot and streams every non-internal table, host
 *    table (`_camel_deliveries`, `_camel_page_calls`, `_camel_migrations`, `_camel_do_alarms`),
 *    index, trigger, view, and `sqlite_sequence` to `BotShardDO`.
 * 3. Strictly verifies 100% of table row counts, per-table SHA-256 hashes, `schemaSha256`, and
 *    `shardInfo` before atomically flipping `bot_shard_storage.storage_backend = 'workerd'` under
 *    a `FOR UPDATE` check on the held `bot_owners` `(session, epoch)`.
 * 4. Leaves the legacy S3 snapshot untouched as an immutable read-only backup.
 * 5. On ANY failure, wipes the partial `BotShardDO` shard, restores `storage_backend = 'legacy'`,
 *    and releases the lease with zero changes to legacy data.
 */
export class ShardMigrator {
  private readonly db: pg.Pool;
  private readonly legacy: BotStore;
  private readonly ownership: Ownership;
  private readonly client: WorkerdClient;
  private readonly maxRowsPerChunk: number;
  private readonly maxBytesPerChunk: number;
  private readonly maxStorageBytes?: number;
  private readonly inFlight = new Map<string, Promise<ShardMigrationResult>>();

  constructor(options: ShardMigratorOptions) {
    this.db = options.db;
    this.legacy = options.legacy;
    this.ownership = options.ownership;
    this.client = options.client;
    this.maxRowsPerChunk = options.maxRowsPerChunk ?? DEFAULT_MAX_ROWS_PER_CHUNK;
    this.maxBytesPerChunk = options.maxBytesPerChunk ?? DEFAULT_MAX_BYTES_PER_CHUNK;
    this.maxStorageBytes = options.maxStorageBytes;
  }

  /** Read the current recorded storage backend for `shardId` (`"legacy"` when absent). */
  async backendOf(shardId: string): Promise<ShardBackend> {
    const { rows } = await this.db.query<{ storage_backend: ShardBackend }>(
      "select storage_backend from bot_shard_storage where shard_id = $1",
      [shardId],
    );
    return rows[0]?.storage_backend ?? "legacy";
  }

  /** Whether `shardId` has any existing legacy rows in `bot_owners`, `bot_snapshots`, or `bot_log`. */
  async hasLegacyState(shardId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ exists: boolean }>(
      `select (
        exists (select 1 from bot_owners where bot = $1)
        or exists (select 1 from bot_snapshots where bot = $1)
        or exists (select 1 from bot_log where bot = $1)
      ) as exists`,
      [shardId],
    );
    return rows[0]?.exists === true;
  }

  /**
   * Lazily and atomically migrate `shardId` from legacy `BotStore` to `BotShardDO`.
   * Concurrent calls for the same `shardId` coalesce on the single in-flight promise.
   */
  migrateShard(
    shardId: string,
    options: { force?: boolean; allowEmptyInit?: boolean } = {},
  ): Promise<ShardMigrationResult> {
    const pending = this.inFlight.get(shardId);
    if (pending) return pending;
    const run = this.runMigration(shardId, options).finally(() => {
      if (this.inFlight.get(shardId) === run) this.inFlight.delete(shardId);
    });
    this.inFlight.set(shardId, run);
    return run;
  }

  private async runMigration(
    shardId: string,
    options: { force?: boolean; allowEmptyInit?: boolean },
  ): Promise<ShardMigrationResult> {
    const started = performance.now();

    // 1. Fast path: already migrated?
    if (!options.force) {
      const current = await this.readShardRow(shardId);
      if (current?.storage_backend === "workerd") {
        return {
          shardId,
          status: "already_migrated",
          schemaSha256: current.schema_sha256,
          rowCount: Number(current.row_count ?? 0),
          byteSize: Number(current.byte_size ?? 0),
          tables: 0,
          durationMs: Math.round(performance.now() - started),
        };
      }
      // Fast path for brand-new shards with zero legacy rows when allowed: initialize directly on workerd.
      if (options.allowEmptyInit && !(await this.hasLegacyState(shardId))) {
        const initialized = await this.initializeEmptyOnWorkerd(shardId);
        if (initialized) {
          return {
            shardId,
            status: "initialized_empty",
            schemaSha256: null,
            rowCount: 0,
            byteSize: 0,
            tables: 0,
            durationMs: Math.round(performance.now() - started),
          };
        }
      }
    }

    // 2. Acquire legacy Postgres `bot_owners` lease & restore consistent local SQLite DB.
    // Throws `NotOwner` if another live node currently holds this bot (caller forwards or retries).
    const legacyDb = await this.legacy.open(shardId);
    let barrierOpen = false;
    let exportDir: string | undefined;
    let localSqlite: DatabaseSync | undefined;

    try {
      // 3. Hold an exclusive barrier turn on `legacyDb` so no write event can run on this node
      //    between snapshot export and atomic cutover.
      await legacyDb.beginEvent("barrier", { readOnly: true });
      barrierOpen = true;

      if (!this.ownership.holds(legacyDb.claim)) {
        throw new LostClaim(shardId);
      }

      // 4. Mark `storage_backend = 'migrating'` unless already `'workerd'`.
      if (!options.force) {
        const { rows } = await this.db.query<{ storage_backend: ShardBackend; schema_sha256: string | null; row_count: string | null; byte_size: string | null }>(
          `insert into bot_shard_storage (shard_id, storage_backend, last_error, updated_at)
           values ($1, 'migrating', null, now())
           on conflict (shard_id) do update
             set storage_backend = case when bot_shard_storage.storage_backend = 'workerd' then 'workerd' else 'migrating' end,
                 last_error = case when bot_shard_storage.storage_backend = 'workerd' then bot_shard_storage.last_error else null end,
                 updated_at = now()
           returning storage_backend, schema_sha256, row_count, byte_size`,
          [shardId],
        );
        if (rows[0]?.storage_backend === "workerd") {
          legacyDb.abortEvent();
          barrierOpen = false;
          await this.legacy.release(shardId, { compact: false }).catch(() => {});
          return {
            shardId,
            status: "already_migrated",
            schemaSha256: rows[0].schema_sha256,
            rowCount: Number(rows[0].row_count ?? 0),
            byteSize: Number(rows[0].byte_size ?? 0),
            tables: 0,
            durationMs: Math.round(performance.now() - started),
          };
        }
      } else {
        await this.db.query(
          `insert into bot_shard_storage (shard_id, storage_backend, last_error, updated_at)
           values ($1, 'migrating', null, now())
           on conflict (shard_id) do update
             set storage_backend = 'migrating', last_error = null, updated_at = now()`,
          [shardId],
        );
      }

      // 5. Export consistent WAL-checkpointed copy (`VACUUM INTO`) to temp file.
      exportDir = await mkdtemp(join(tmpdir(), "camel-shard-migrate-"));
      const exportPath = join(exportDir, "shard.sqlite");
      await legacyDb.exportTo(exportPath);
      const fileSize = (await stat(exportPath)).size;

      // 6. Read schema and stream chunks to BotShardDO while computing exact SHA-256 stats.
      localSqlite = new DatabaseSync(exportPath, { readOnly: true });
      const schema = readLocalSchema(localSqlite);

      const resetResp = await this.client.shardImport(shardId, {
        mode: "reset",
        schema: { tables: schema.tables },
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
      });
      if (!resetResp.ok) {
        throw new ShardMigrationError(shardId, `BotShardDO reset failed for ${shardId}`);
      }

      const expectedTables: Record<string, { rowCount: number; sha256: string }> = {};
      let expectedTotalRows = 0;

      for (const tbl of schema.tables) {
        const meta = getLocalTableMeta(localSqlite, tbl.name);
        const hasher = createHash("sha256");
        let rowCount = 0;

        if (meta.columns.length > 0) {
          const proj = buildSafeExactProjection(meta.columns);
          const orderCols = (meta.pkColumns.length > 0 ? meta.pkColumns : meta.columns)
            .map((c) => `${quoteIdent(c)} ASC`)
            .join(", ");
          const stmt = localSqlite.prepare(
            `SELECT ${proj} FROM ${quoteIdent(meta.name)} ORDER BY ${orderCols} LIMIT ? OFFSET ?`,
          );

          let chunkRows: unknown[][] = [];
          let chunkBytes = 0;
          const flushChunk = async () => {
            if (chunkRows.length === 0) return;
            const chunks: WorkerdExportChunk[] = [
              { table: meta.name, columns: meta.columns, rows: chunkRows },
            ];
            const appendResp = await this.client.shardImport(shardId, {
              mode: "append",
              chunks,
              replace: true,
              ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
            });
            if (!appendResp.ok) {
              throw new ShardMigrationError(
                shardId,
                `BotShardDO append failed for ${shardId} table ${meta.name}`,
              );
            }
            chunkRows = [];
            chunkBytes = 0;
          };

          let offset = 0;
          for (;;) {
            const batch = stmt.all(this.maxRowsPerChunk, offset) as Record<string, unknown>[];
            if (batch.length === 0) break;
            for (const rawRow of batch) {
              const encoded = decodeProjectedRow(rawRow, meta.columns.length);
              const json = JSON.stringify(encoded);
              hasher.update(json);
              hasher.update("\n");
              rowCount++;

              if (
                chunkRows.length > 0 &&
                (chunkRows.length >= this.maxRowsPerChunk || chunkBytes + json.length > this.maxBytesPerChunk)
              ) {
                await flushChunk();
              }
              chunkRows.push(encoded);
              chunkBytes += json.length;
            }
            offset += batch.length;
            if (batch.length < this.maxRowsPerChunk) break;
          }
          await flushChunk();
        }

        expectedTables[tbl.name] = { rowCount, sha256: hasher.digest("hex") };
        expectedTotalRows += rowCount;
      }

      const expectedStats: WorkerdShardStats = {
        tables: expectedTables,
        totalRows: expectedTotalRows,
        schemaSha256: computeSchemaSha256(schema),
        databaseSizeBytes: fileSize,
      };

      // 7. Finalize indexes, views, triggers, and sqlite_sequence, receiving target stats.
      const finalizeResp = await this.client.shardImport(shardId, {
        mode: "finalize",
        schema: {
          indexes: schema.indexes,
          triggers: schema.triggers,
          views: schema.views,
          sequences: schema.sequences,
        },
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
      });
      if (!finalizeResp.ok) {
        throw new ShardMigrationError(shardId, `BotShardDO finalize failed for ${shardId}`);
      }

      // 8. STRICT 100% SHA-256 + row-count verification!
      const verification = verifyShardStats(expectedStats, finalizeResp.stats);
      if (!verification.ok) {
        throw new ShardMigrationError(
          shardId,
          `Checksum verification failed for ${shardId}: ${verification.mismatches.join("; ")}`,
          { retryable: true, mismatches: verification.mismatches },
        );
      }

      // 9. Spot-check `shardInfo` to confirm DO is live and readable.
      const info = await this.client.shardInfo(shardId);
      if (info.shardId !== shardId) {
        throw new ShardMigrationError(
          shardId,
          `shardInfo returned mismatched shardId ${JSON.stringify(info.shardId)} for ${shardId}`,
        );
      }

      // 10. Verify lease is still held and atomically commit `storage_backend = 'workerd'`
      //     under a `FOR UPDATE` check on `bot_owners (session, epoch)`.
      if (!this.ownership.holds(legacyDb.claim)) {
        throw new LostClaim(shardId);
      }
      const byteSize = finalizeResp.stats?.databaseSizeBytes ?? info.databaseSizeBytes ?? fileSize;
      await transaction(this.db, async (client) => {
        const { rowCount } = await client.query(
          "select 1 from bot_owners where bot = $1 and session = $2 and epoch = $3 for update",
          [legacyDb.claim.bot, legacyDb.claim.session, legacyDb.claim.epoch],
        );
        if (!rowCount) throw new LostClaim(shardId);
        await client.query(
          `insert into bot_shard_storage (shard_id, storage_backend, migrated_at, schema_sha256, row_count, byte_size, last_error, updated_at)
           values ($1, 'workerd', now(), $2, $3, $4, null, now())
           on conflict (shard_id) do update
             set storage_backend = 'workerd',
                 migrated_at = now(),
                 schema_sha256 = excluded.schema_sha256,
                 row_count = excluded.row_count,
                 byte_size = excluded.byte_size,
                 last_error = null,
                 updated_at = now()`,
          [shardId, expectedStats.schemaSha256, expectedStats.totalRows, byteSize],
        );
      });

      // 11. End barrier turn and release legacy handle/lease (keeping S3 snapshots untouched as backup).
      legacyDb.abortEvent();
      barrierOpen = false;
      await this.legacy.release(shardId, { compact: false }).catch((err) => {
        console.error(
          JSON.stringify({
            type: "workerd_migration_legacy_release_failed",
            shardId,
            error: (err as Error).message,
          }),
        );
      });

      const durationMs = Math.round(performance.now() - started);
      console.log(
        JSON.stringify({
          type: "workerd_shard_migrated",
          shardId,
          tables: schema.tables.length,
          rowCount: expectedStats.totalRows,
          byteSize,
          schemaSha256: expectedStats.schemaSha256,
          durationMs,
        }),
      );

      return {
        shardId,
        status: "migrated",
        schemaSha256: expectedStats.schemaSha256,
        rowCount: expectedStats.totalRows,
        byteSize,
        tables: schema.tables.length,
        durationMs,
      };
    } catch (error) {
      // ZERO DATA LOSS rollback: wipe partial BotShardDO shard, revert marker to 'legacy',
      // preserve legacy SQLite + S3 snapshots completely untouched, and release the lease.
      const message = error instanceof Error ? error.message : String(error);
      await this.client.wipeShard(shardId).catch((wipeErr) => {
        console.error(
          JSON.stringify({
            type: "workerd_migration_rollback_wipe_failed",
            shardId,
            error: (wipeErr as Error).message,
          }),
        );
      });
      await this.db
        .query(
          `update bot_shard_storage
           set storage_backend = 'legacy', last_error = $2, updated_at = now()
           where shard_id = $1 and storage_backend <> 'workerd'`,
          [shardId, message.slice(0, 1000)],
        )
        .catch(() => {});

      if (barrierOpen) {
        legacyDb.abortEvent();
        barrierOpen = false;
      }
      await this.legacy.release(shardId, { compact: false }).catch(() => {});

      console.error(
        JSON.stringify({
          type: "workerd_shard_migration_failed",
          shardId,
          durationMs: Math.round(performance.now() - started),
          error: message.slice(0, 400),
        }),
      );

      if (error instanceof NotOwner || error instanceof LostClaim || error instanceof ShardMigrationError) {
        throw error;
      }
      throw new ShardMigrationError(shardId, `Failed to migrate shard ${shardId}: ${message}`, {
        retryable: true,
        cause: error,
      });
    } finally {
      if (localSqlite?.isOpen) localSqlite.close();
      if (exportDir) await rm(exportDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async initializeEmptyOnWorkerd(shardId: string): Promise<boolean> {
    return transaction(this.db, async (client) => {
      const { rows: [hasLegacy] } = await client.query<{ exists: boolean }>(
        `select (
          exists (select 1 from bot_owners where bot = $1)
          or exists (select 1 from bot_snapshots where bot = $1)
          or exists (select 1 from bot_log where bot = $1)
        ) as exists`,
        [shardId],
      );
      if (hasLegacy?.exists) return false;
      const { rows } = await client.query<{ storage_backend: ShardBackend }>(
        `insert into bot_shard_storage (shard_id, storage_backend, migrated_at, row_count, byte_size, updated_at)
         values ($1, 'workerd', now(), 0, 0, now())
         on conflict (shard_id) do update
           set storage_backend = case when bot_shard_storage.storage_backend = 'legacy' then 'workerd' else bot_shard_storage.storage_backend end,
               migrated_at = coalesce(bot_shard_storage.migrated_at, now()),
               updated_at = now()
         returning storage_backend`,
        [shardId],
      );
      return rows[0]?.storage_backend === "workerd";
    });
  }

  private async readShardRow(shardId: string): Promise<{
    storage_backend: ShardBackend;
    schema_sha256: string | null;
    row_count: string | null;
    byte_size: string | null;
  } | undefined> {
    const { rows } = await this.db.query<{
      storage_backend: ShardBackend;
      schema_sha256: string | null;
      row_count: string | null;
      byte_size: string | null;
    }>(
      "select storage_backend, schema_sha256, row_count, byte_size from bot_shard_storage where shard_id = $1",
      [shardId],
    );
    return rows[0];
  }

  /** Summary counts & recent failures for ops dashboards and rollout monitoring. */
  async migrationStatus(mode: WorkerdStorageMode): Promise<StorageMigrationStatus> {
    const [grouped, unmigrated, errors] = await Promise.all([
      this.db.query<{ storage_backend: ShardBackend; count: number }>(
        "select storage_backend, count(*)::int as count from bot_shard_storage group by storage_backend",
      ),
      this.db.query<{ count: number }>(
        `select count(*)::int as count from (
          select bot as shard_id from bot_owners
          union select bot as shard_id from bot_snapshots
        ) legacy
        left join bot_shard_storage s on s.shard_id = legacy.shard_id
        where coalesce(s.storage_backend, 'legacy') <> 'workerd'
          and legacy.shard_id not like '%--preview-%'
          and legacy.shard_id not like 'preview:%'
          and legacy.shard_id not like '%:%'`,
      ),
      this.db.query<{ shard_id: string; last_error: string; updated_at: Date }>(
        `select shard_id, last_error, updated_at from bot_shard_storage
         where last_error is not null
         order by updated_at desc limit 20`,
      ),
    ]);

    const counts = { workerd: 0, migrating: 0, legacyTracked: 0, legacyUnmigrated: unmigrated.rows[0]?.count ?? 0 };
    for (const row of grouped.rows) {
      if (row.storage_backend === "workerd") counts.workerd = row.count;
      else if (row.storage_backend === "migrating") counts.migrating = row.count;
      else counts.legacyTracked = row.count;
    }

    return {
      mode,
      counts,
      recentErrors: errors.rows.map((r) => ({
        shardId: r.shard_id,
        lastError: r.last_error,
        updatedAt: r.updated_at.toISOString(),
      })),
    };
  }

  /** List live shards that still reside on legacy storage (for controlled production sweeps). */
  async listLegacyShards(options: { limit?: number; includePreviews?: boolean } = {}): Promise<string[]> {
    const limit = Math.max(1, Math.min(5_000, Math.floor(options.limit ?? 100)));
    const previewFilter = options.includePreviews
      ? ""
      : "and legacy.shard_id not like '%--preview-%' and legacy.shard_id not like 'preview:%'";
    const { rows } = await this.db.query<{ shard_id: string }>(
      `select legacy.shard_id from (
        select bot as shard_id from bot_owners
        union select bot as shard_id from bot_snapshots
      ) legacy
      left join bot_shard_storage s on s.shard_id = legacy.shard_id
      left join bot_owners o on o.bot = legacy.shard_id
      left join nodes n on n.session = o.session
      where (
          s.storage_backend is null
          or s.storage_backend = 'legacy'
          or (s.storage_backend = 'migrating' and s.updated_at < now() - interval '2 minutes')
        )
        and (o.session is null or n.session is null or n.expires_at <= now() or o.session = $2)
        and legacy.shard_id not like '%:%'
        ${previewFilter}
      order by legacy.shard_id asc
      limit $1`,
      [limit, this.ownership.sessionId],
    );
    return rows.map((r) => r.shard_id);
  }

  /** Controlled batch migration sweep across unmigrated live shards. */
  async sweepLegacyShards(options: SweepLegacyOptions = {}): Promise<SweepLegacyResult> {
    const dryRun = options.dryRun === true;
    const concurrency = Math.max(1, Math.min(16, Math.floor(options.concurrency ?? 4)));
    const candidates = await this.listLegacyShards({
      limit: options.limit ?? 50,
      includePreviews: options.includePreviews,
    });

    const result: SweepLegacyResult = {
      dryRun,
      candidates: candidates.length,
      migrated: [],
      alreadyMigrated: [],
      skippedNotOwner: [],
      failed: [],
    };
    if (dryRun || candidates.length === 0) return result;

    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const idx = cursor++;
        if (idx >= candidates.length) return;
        const shardId = candidates[idx]!;
        try {
          const res = await this.migrateShard(shardId);
          if (res.status === "already_migrated") result.alreadyMigrated.push(shardId);
          else result.migrated.push(shardId);
        } catch (err) {
          if (err instanceof NotOwner || err instanceof LostClaim) {
            result.skippedNotOwner.push(shardId);
          } else {
            result.failed.push({
              shardId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()));
    return result;
  }
}
