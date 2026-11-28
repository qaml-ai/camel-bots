#!/usr/bin/env node
/**
 * Resumable, verified backfill script to offload `bot_versions` inline blobs (`script`, `source_map`, `pages`)
 * from Postgres to S3 (`ObjectStore`).
 *
 * Usage:
 *   node --experimental-strip-types scripts/backfill-version-blobs.ts \
 *     (--dry-run | --upload-only | --clear-inline | --verify) \
 *     [--batch-size=100] [--concurrency=16] [--limit=N]
 *
 * Modes:
 *   - --dry-run:       Count eligible rows and estimate inline bytes without writing S3 or Postgres.
 *   - --upload-only:   Upload rows with `script IS NOT NULL AND blob_key IS NULL` to S3 and set `blob_key`
 *                      WITHOUT clearing inline columns (safe before S3-only cutover).
 *   - --clear-inline:  For rows with `script IS NOT NULL`, upload if needed, verify S3 round-trip
 *                      decompression + exact equality against Postgres, then NULL out `script`, `source_map`, `pages`.
 *   - --verify:        Read rows with `blob_key IS NOT NULL` from S3, verify decompression & structure
 *                      (and exact equality with inline columns if still present).
 *
 * Environment:
 *   DATABASE_URL, DATABASE_HOST (optional, RDS Proxy)
 *   S3_BUCKET (required for --upload-only, --clear-inline, --verify), S3_PREFIX (default "snapshots/")
 */
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { S3Client } from "@aws-sdk/client-s3";
import { createPool, databaseUrl, transaction, type Db } from "../src/db.ts";
import { S3ObjectStore, type ObjectStore } from "../src/storage/object-store.ts";
import {
  decodeVersionBlob,
  encodeVersionBlob,
  versionBlobKey,
} from "../src/app/version-blobs.ts";
import type { BotVersion } from "../src/types.ts";

export type VersionBlobBackfillMode = "dry-run" | "upload-only" | "clear-inline" | "verify";

export interface BackfillVersionBlobsOptions {
  mode: VersionBlobBackfillMode;
  batchSize: number;
  concurrency: number;
  limit?: number;
}

export interface DryRunResult {
  totalRows: number;
  inlineRows: number;
  inlineWithoutBlobKey: number;
  inlineWithBlobKey: number;
  offloadedRows: number;
  inlineBytes: number;
}

export interface BackfillProgress {
  mode: Exclude<VersionBlobBackfillMode, "dry-run">;
  scanned: number;
  uploaded: number;
  cleared: number;
  verified: number;
  skipped: number;
  compressedBytes: number;
  inlineBytes: number;
  lastBot: string;
  lastVersion: number;
}

export interface BackfillVersionBlobsResult {
  mode: Exclude<VersionBlobBackfillMode, "dry-run">;
  scanned: number;
  uploaded: number;
  cleared: number;
  verified: number;
  skipped: number;
  compressedBytes: number;
  inlineBytes: number;
  batches: number;
  failures: Array<{ bot: string; version: number; key: string | null; reason: string }>;
}

interface VersionRow {
  bot: string;
  version: number;
  blob_key: string | null;
  script: string | null;
  source_map: string | null;
  pages: BotVersion["pages"] | null;
}

export function parseBackfillVersionBlobsArgs(argv: readonly string[]): BackfillVersionBlobsOptions {
  let mode: VersionBlobBackfillMode | undefined;
  let batchSize = 100;
  let concurrency = 16;
  let limit: number | undefined;

  const setMode = (next: VersionBlobBackfillMode) => {
    if (mode && mode !== next) {
      throw new Error(`Conflicting modes: --${mode} and --${next} (choose exactly one)`);
    }
    mode = next;
  };

  for (const arg of argv) {
    if (arg === "--dry-run") {
      setMode("dry-run");
    } else if (arg === "--upload-only") {
      setMode("upload-only");
    } else if (arg === "--clear-inline") {
      setMode("clear-inline");
    } else if (arg === "--verify") {
      setMode("verify");
    } else if (arg.startsWith("--batch-size=")) {
      const parsed = Number(arg.slice("--batch-size=".length));
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10_000) {
        throw new Error(`--batch-size must be an integer between 1 and 10000, got ${arg}`);
      }
      batchSize = parsed;
    } else if (arg.startsWith("--concurrency=")) {
      const parsed = Number(arg.slice("--concurrency=".length));
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 128) {
        throw new Error(`--concurrency must be an integer between 1 and 128, got ${arg}`);
      }
      concurrency = parsed;
    } else if (arg.startsWith("--limit=")) {
      const parsed = Number(arg.slice("--limit=".length));
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--limit must be a positive integer, got ${arg}`);
      }
      limit = parsed;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node --experimental-strip-types scripts/backfill-version-blobs.ts (--dry-run | --upload-only | --clear-inline | --verify) [--batch-size=100] [--concurrency=16] [--limit=N]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!mode) {
    throw new Error("Specify one mode: --dry-run, --upload-only, --clear-inline, or --verify");
  }

  return { mode, batchSize, concurrency, ...(limit !== undefined ? { limit } : {}) };
}

function rowInlineBytes(row: VersionRow): number {
  let bytes = 0;
  if (row.script != null) bytes += Buffer.byteLength(row.script, "utf8");
  if (row.source_map != null) bytes += Buffer.byteLength(row.source_map, "utf8");
  if (row.pages != null) bytes += Buffer.byteLength(JSON.stringify(row.pages), "utf8");
  return bytes;
}

function matchesRow(decoded: ReturnType<typeof decodeVersionBlob>, row: VersionRow): string | null {
  if (decoded.script !== row.script) return "script mismatch";
  if ((decoded.sourceMap ?? null) !== (row.source_map ?? null)) return "sourceMap mismatch";
  if (!isDeepStrictEqual(decoded.pages ?? null, row.pages ?? null)) return "pages mismatch";
  return null;
}

async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index]!);
    }
  });
  await Promise.all(runners);
}

/** Count rows and estimate inline storage bytes without modifying Postgres or S3. */
export async function dryRunVersionBlobs(db: Db): Promise<DryRunResult> {
  const row = await transaction(db, async sql => {
    await sql.query("set local statement_timeout = '120s'");
    const { rows } = await sql.query<{
      total_rows: string;
      inline_rows: string;
      inline_without_blob_key: string;
      inline_with_blob_key: string;
      offloaded_rows: string;
      inline_bytes: string;
    }>(`
      select
        count(*)::bigint as total_rows,
        count(*) filter (where script is not null)::bigint as inline_rows,
        count(*) filter (where script is not null and blob_key is null)::bigint as inline_without_blob_key,
        count(*) filter (where script is not null and blob_key is not null)::bigint as inline_with_blob_key,
        count(*) filter (where script is null and blob_key is not null)::bigint as offloaded_rows,
        coalesce(sum(
          coalesce(octet_length(script), 0)::bigint
          + coalesce(octet_length(source_map), 0)::bigint
          + coalesce(octet_length(pages::text), 0)::bigint
        ) filter (where script is not null), 0)::bigint as inline_bytes
      from bot_versions`);
    return rows[0]!;
  });
  return {
    totalRows: Number(row.total_rows),
    inlineRows: Number(row.inline_rows),
    inlineWithoutBlobKey: Number(row.inline_without_blob_key),
    inlineWithBlobKey: Number(row.inline_with_blob_key),
    offloadedRows: Number(row.offloaded_rows),
    inlineBytes: Number(row.inline_bytes),
  };
}

async function fetchBatch(
  db: Db,
  mode: Exclude<VersionBlobBackfillMode, "dry-run">,
  after: { bot: string; version: number } | undefined,
  take: number,
): Promise<VersionRow[]> {
  const filter = mode === "upload-only"
    ? "script is not null and blob_key is null"
    : mode === "clear-inline"
      ? "script is not null"
      : "blob_key is not null";
  return transaction(db, async sql => {
    await sql.query("set local statement_timeout = '120s'");
    const { rows } = after
      ? await sql.query<VersionRow>(
        `select bot, version, blob_key, script, source_map, pages
         from bot_versions
         where ${filter} and (bot, version) > ($1, $2)
         order by bot asc, version asc
         limit $3`,
        [after.bot, after.version, take],
      )
      : await sql.query<VersionRow>(
        `select bot, version, blob_key, script, source_map, pages
         from bot_versions
         where ${filter}
         order by bot asc, version asc
         limit $1`,
        [take],
      );
    return rows;
  });
}

/** Run `--upload-only`, `--clear-inline`, or `--verify` using keyset pagination on `(bot, version)`. */
export async function runVersionBlobBackfill(
  db: Db,
  objects: ObjectStore,
  options: {
    mode: Exclude<VersionBlobBackfillMode, "dry-run">;
    batchSize?: number;
    concurrency?: number;
    limit?: number;
    onProgress?: (progress: BackfillProgress) => void;
  },
): Promise<BackfillVersionBlobsResult> {
  const batchSize = options.batchSize ?? 100;
  const concurrency = options.concurrency ?? 16;
  const result: BackfillVersionBlobsResult = {
    mode: options.mode,
    scanned: 0,
    uploaded: 0,
    cleared: 0,
    verified: 0,
    skipped: 0,
    compressedBytes: 0,
    inlineBytes: 0,
    batches: 0,
    failures: [],
  };

  let cursor: { bot: string; version: number } | undefined;
  for (;;) {
    const remaining = options.limit !== undefined ? options.limit - result.scanned : batchSize;
    if (remaining <= 0) break;
    const take = Math.min(batchSize, remaining);
    const rows = await fetchBatch(db, options.mode, cursor, take);
    if (!rows.length) break;
    result.batches++;
    const last = rows[rows.length - 1]!;
    cursor = { bot: last.bot, version: last.version };

    await runPool(rows, concurrency, async row => {
      result.scanned++;
      const bytesInPg = rowInlineBytes(row);
      result.inlineBytes += bytesInPg;
      const key = row.blob_key ?? versionBlobKey(row.bot, row.version);

      if (options.mode === "upload-only") {
        if (row.script == null) {
          result.skipped++;
          return;
        }
        const encoded = encodeVersionBlob({ script: row.script, sourceMap: row.source_map, pages: row.pages });
        await objects.put(key, encoded);
        result.compressedBytes += encoded.byteLength;
        await db.query(
          "update bot_versions set blob_key = $3 where bot = $1 and version = $2 and blob_key is null",
          [row.bot, row.version, key],
        );
        result.uploaded++;
        return;
      }

      if (options.mode === "clear-inline") {
        if (row.script == null) {
          result.skipped++;
          return;
        }
        let existingBytes = row.blob_key ? await objects.get(key) : undefined;
        if (!existingBytes) {
          const encoded = encodeVersionBlob({ script: row.script, sourceMap: row.source_map, pages: row.pages });
          await objects.put(key, encoded);
          result.uploaded++;
          result.compressedBytes += encoded.byteLength;
          existingBytes = await objects.get(key);
        }
        if (!existingBytes) {
          result.failures.push({ bot: row.bot, version: row.version, key, reason: "blob missing after upload" });
          return;
        }
        let decoded: ReturnType<typeof decodeVersionBlob>;
        try {
          decoded = decodeVersionBlob(existingBytes);
        } catch (error) {
          result.failures.push({
            bot: row.bot,
            version: row.version,
            key,
            reason: `decode failed: ${error instanceof Error ? error.message : String(error)}`,
          });
          return;
        }
        const diff = matchesRow(decoded, row);
        if (diff) {
          result.failures.push({ bot: row.bot, version: row.version, key, reason: `round-trip mismatch: ${diff}` });
          return;
        }
        result.verified++;
        await db.query(
          "update bot_versions set blob_key = $3, script = null, source_map = null, pages = null where bot = $1 and version = $2",
          [row.bot, row.version, key],
        );
        result.cleared++;
        return;
      }

      // --verify
      if (!row.blob_key) {
        result.skipped++;
        return;
      }
      const bytes = await objects.get(row.blob_key);
      if (!bytes) {
        result.failures.push({ bot: row.bot, version: row.version, key: row.blob_key, reason: "missing in object store" });
        return;
      }
      result.compressedBytes += bytes.byteLength;
      let decoded: ReturnType<typeof decodeVersionBlob>;
      try {
        decoded = decodeVersionBlob(bytes);
      } catch (error) {
        result.failures.push({
          bot: row.bot,
          version: row.version,
          key: row.blob_key,
          reason: `decode failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        return;
      }
      if (row.script != null) {
        const diff = matchesRow(decoded, row);
        if (diff) {
          result.failures.push({ bot: row.bot, version: row.version, key: row.blob_key, reason: `inline mismatch: ${diff}` });
          return;
        }
      }
      result.verified++;
    });

    options.onProgress?.({
      mode: options.mode,
      scanned: result.scanned,
      uploaded: result.uploaded,
      cleared: result.cleared,
      verified: result.verified,
      skipped: result.skipped,
      compressedBytes: result.compressedBytes,
      inlineBytes: result.inlineBytes,
      lastBot: last.bot,
      lastVersion: last.version,
    });

    if (rows.length < take) break;
  }

  return result;
}

async function main() {
  const options = parseBackfillVersionBlobsArgs(process.argv.slice(2));
  const rawDbUrl = process.env.DATABASE_URL;
  if (!rawDbUrl) throw new Error("DATABASE_URL must be set");

  const db = createPool(databaseUrl(rawDbUrl, process.env.DATABASE_HOST), {
    max: Math.min(Math.max(4, options.concurrency), 20),
    statement_timeout: 120_000,
    query_timeout: 130_000,
  });

  try {
    if (options.mode === "dry-run") {
      const summary = await dryRunVersionBlobs(db);
      console.log(JSON.stringify({ type: "version_blobs_dry_run", ...summary }));
      return;
    }

    const bucket = process.env.S3_BUCKET;
    if (!bucket) throw new Error("S3_BUCKET must be set");
    const prefix = process.env.S3_PREFIX ?? "snapshots/";
    const s3 = new S3Client({});
    const objects = new S3ObjectStore(s3, { bucket, prefix });

    try {
      console.log(JSON.stringify({
        type: "version_blobs_backfill_start",
        mode: options.mode,
        bucket,
        prefix,
        batchSize: options.batchSize,
        concurrency: options.concurrency,
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      }));
      const result = await runVersionBlobBackfill(db, objects, {
        mode: options.mode,
        batchSize: options.batchSize,
        concurrency: options.concurrency,
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        onProgress: progress => console.log(JSON.stringify({ type: "version_blobs_backfill_progress", ...progress })),
      });
      console.log(JSON.stringify({
        type: "version_blobs_backfill_done",
        ...result,
        failureCount: result.failures.length,
        failures: result.failures.slice(0, 50),
      }));
      if (result.failures.length > 0) process.exitCode = 1;
    } finally {
      s3.destroy();
    }
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(JSON.stringify({ type: "version_blobs_backfill_failed", error: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  });
}
