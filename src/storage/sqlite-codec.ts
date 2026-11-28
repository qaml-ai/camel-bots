import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  WorkerdClient,
  WorkerdShardSchema,
  WorkerdShardStats,
} from "../runtime/workerd-exec.ts";
import type { SqlRow, SqlValue } from "../types.ts";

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

/** Encode a decoded SQLite value as a standards-compliant SQLite SQL literal. */
function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "NULL";
    return String(value);
  }
  if (typeof value === "boolean") return value ? "1" : "0";
  if (value instanceof Uint8Array) {
    let hex = "";
    for (let i = 0; i < value.byteLength; i++) {
      hex += value[i]!.toString(16).padStart(2, "0");
    }
    return `X'${hex}'`;
  }
  const str = String(value);
  return `'${str.replace(/'/g, "''")}'`;
}

/**
 * Pure-JS logical SQL dump exporter for Cloudflare Workers (no `node:sqlite` / filesystem).
 * Produces a valid SQLite `.sql` script (`sqlite3 bot.sqlite < bot.sql`) from `BotShardDO`'s
 * paginated `/export` endpoint.
 */
export async function exportLogicalSqlDump(
  client: WorkerdClient,
  shardId: string,
): Promise<Uint8Array> {
  const lines: string[] = [
    "-- camel-bots logical SQLite export",
    "PRAGMA foreign_keys = OFF;",
    "BEGIN TRANSACTION;",
  ];
  let schema: WorkerdShardSchema | undefined;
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
        lines.push(`${tbl.sql.trim().replace(/;+$/, "")};`);
      }
      first = false;
    }

    for (const chunk of page.chunks) {
      if (isInternalSchemaName(chunk.table) || chunk.columns.length === 0) continue;
      const colList = chunk.columns.map(quoteIdent).join(", ");
      const tblIdent = quoteIdent(chunk.table);
      for (const row of chunk.rows) {
        const vals = row.map((cell) => sqlLiteral(decodeWorkerdSqlValue(cell))).join(", ");
        lines.push(`INSERT OR REPLACE INTO ${tblIdent} (${colList}) VALUES (${vals});`);
      }
    }

    if (page.done || !page.nextCursor) break;
    cursor = page.nextCursor;
  }

  if (schema) {
    for (const idx of schema.indexes) {
      if (!isInternalSchemaName(idx.name)) lines.push(`${idx.sql.trim().replace(/;+$/, "")};`);
    }
    for (const view of schema.views) {
      if (!isInternalSchemaName(view.name)) lines.push(`${view.sql.trim().replace(/;+$/, "")};`);
    }
    for (const trig of schema.triggers) {
      if (!isInternalSchemaName(trig.name)) lines.push(`${trig.sql.trim().replace(/;+$/, "")};`);
    }
  }

  lines.push("COMMIT;", "PRAGMA foreign_keys = ON;", "");
  return new TextEncoder().encode(lines.join("\n"));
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
 * Load a standalone SQLite file (e.g., from `exportDatabase`) into a `BotShardDO` shard
 * via `/import` (begin -> append -> finalize) with SHA-256 verification.
 */
export async function importLocalSqliteBytes(
  sqliteBytes: Uint8Array,
  scratchPath: string,
  client: WorkerdClient,
  shardId: string,
): Promise<WorkerdShardStats> {
  await writeFile(scratchPath, sqliteBytes);
  const db = new DatabaseSync(scratchPath, { readOnly: true });
  try {
    const schema = readLocalSchema(db);
    const expected = computeLocalShardStats(db, schema, sqliteBytes.byteLength);

    await client.shardImport(shardId, {
      mode: "reset",
      schema: {
        tables: schema.tables,
      },
    });

    for (const tbl of schema.tables) {
      const meta = getLocalTableMeta(db, tbl.name);
      if (meta.columns.length === 0) continue;
      const proj = buildSafeExactProjection(meta.columns);
      const orderCols = (meta.pkColumns.length > 0 ? meta.pkColumns : meta.columns)
        .map((c) => `${quoteIdent(c)} ASC`)
        .join(", ");
      const stmt = db.prepare(
        `SELECT ${proj} FROM ${quoteIdent(meta.name)} ORDER BY ${orderCols} LIMIT ? OFFSET ?`,
      );
      let offset = 0;
      let pendingRows: unknown[][] = [];
      let pendingBytes = 0;

      const flush = async () => {
        if (pendingRows.length === 0) return;
        await client.shardImport(shardId, {
          mode: "append",
          chunks: [{ table: meta.name, columns: meta.columns, rows: pendingRows }],
        });
        pendingRows = [];
        pendingBytes = 0;
      };

      for (;;) {
        const batch = stmt.all(DEFAULT_MAX_ROWS_PER_CHUNK, offset) as Record<string, unknown>[];
        if (batch.length === 0) break;
        for (const rawRow of batch) {
          const encoded = decodeProjectedRow(rawRow, meta.columns.length);
          const rowBytes = JSON.stringify(encoded).length + 2;
          if (
            pendingRows.length >= DEFAULT_MAX_ROWS_PER_CHUNK ||
            (pendingRows.length > 0 && pendingBytes + rowBytes > DEFAULT_MAX_BYTES_PER_CHUNK)
          ) {
            await flush();
          }
          pendingRows.push(encoded);
          pendingBytes += rowBytes;
        }
        offset += batch.length;
        if (batch.length < DEFAULT_MAX_ROWS_PER_CHUNK) break;
      }
      await flush();
    }

    const fin = await client.shardImport(shardId, {
      mode: "finalize",
      schema: {
        indexes: schema.indexes,
        triggers: schema.triggers,
        views: schema.views,
        sequences: schema.sequences,
      },
    });
    const verified = verifyShardStats(expected, fin.stats);
    if (!verified.ok) {
      throw new Error(`Import verification failed for ${shardId}: ${verified.mismatches.join("; ")}`);
    }
    return fin.stats!;
  } finally {
    if (db.isOpen) db.close();
    await rm(scratchPath, { force: true }).catch(() => {});
  }
}
