/**
 * Resumable, SHA-256-verified shard migrator: copies SQLite shards from self-hosted AWS workerd
 * to Cloudflare Durable Objects (`camel-bots-workerd` on Workers) via `/export` -> `/import`.
 *
 * Usage (from inside VPC / ECS task that can reach SRC_WORKERD_URL):
 *   SRC_WORKERD_URL=http://... DST_WORKERD_URL=https://camel-bots-workerd.<account-subdomain>.workers.dev \
 *   WORKERD_AUTH_TOKEN=... DATABASE_URL=... \
 *   node scripts/migrate-shards-to-cf.ts [--shard <id>] [--limit 50] [--concurrency 8] [--dry-run]
 */
import pg from "pg";
import { WorkerdClient, type WorkerdShardSchema, type WorkerdShardStats } from "../src/runtime/workerd-exec.ts";

interface CliOpts {
  shards: string[];
  limit: number;
  offset: number;
  concurrency: number;
  dryRun: boolean;
  excludeHostTables: boolean;
}

function parseArgs(argv: string[]): CliOpts {
  const shards: string[] = [];
  let limit = 0;
  let offset = 0;
  let concurrency = 8;
  let dryRun = false;
  let excludeHostTables = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--shard" && argv[i + 1]) shards.push(argv[++i]!);
    else if (arg === "--limit" && argv[i + 1]) limit = Math.max(0, Number(argv[++i]!));
    else if (arg === "--offset" && argv[i + 1]) offset = Math.max(0, Number(argv[++i]!));
    else if (arg === "--concurrency" && argv[i + 1]) concurrency = Math.max(1, Math.min(32, Number(argv[++i]!)));
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--exclude-host-tables") excludeHostTables = true;
  }
  return { shards, limit, offset, concurrency, dryRun, excludeHostTables };
}

function statsMatch(a: WorkerdShardStats, b: WorkerdShardStats, ignoreDeliveries = true): boolean {
  if (a.schemaSha256 !== b.schemaSha256) return false;
  const aKeys = Object.keys(a.tables).filter(k => !(ignoreDeliveries && k === "_camel_deliveries")).sort();
  const bKeys = Object.keys(b.tables).filter(k => !(ignoreDeliveries && k === "_camel_deliveries")).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i]!;
    if (k !== bKeys[i]) return false;
    if (a.tables[k]!.rowCount !== b.tables[k]!.rowCount) return false;
    if (a.tables[k]!.sha256 !== b.tables[k]!.sha256) return false;
  }
  return true;
}

const DELIVERIES_KEEP_MS = 24 * 3600_000;

function filterChunksForMigration(
  chunks: import("../src/runtime/workerd-exec.ts").WorkerdExportChunk[],
  minDeliveryAtMs: number,
): import("../src/runtime/workerd-exec.ts").WorkerdExportChunk[] {
  const out: import("../src/runtime/workerd-exec.ts").WorkerdExportChunk[] = [];
  for (const chunk of chunks) {
    if (chunk.table !== "_camel_deliveries") {
      out.push(chunk);
      continue;
    }
    const atIdx = chunk.columns.indexOf("at");
    if (atIdx < 0) continue;
    const recent = chunk.rows.filter(row => {
      const val = Number(row[atIdx]);
      return Number.isFinite(val) && val >= minDeliveryAtMs;
    });
    if (recent.length > 0) {
      out.push({ ...chunk, rows: recent });
    }
  }
  return out;
}

async function migrateOneShard(
  src: WorkerdClient,
  dst: WorkerdClient,
  shardId: string,
  dryRun: boolean,
): Promise<{ status: "skipped_empty" | "skipped_synced" | "migrated" | "dry_run"; rows: number; pages: number; ms: number }> {
  const t0 = performance.now();
  const srcProbe = await src.shardExport(shardId, { statsOnly: true, includeChecksums: true });
  const srcStats = srcProbe.stats;
  if (!srcStats || (Object.keys(srcStats.tables).length === 0 && srcStats.totalRows === 0)) {
    return { status: "skipped_empty", rows: 0, pages: 0, ms: Math.round(performance.now() - t0) };
  }

  const dstProbe = await dst.shardExport(shardId, { statsOnly: true, includeChecksums: true }).catch(() => null);
  if (dstProbe?.stats && statsMatch(srcStats, dstProbe.stats)) {
    return { status: "skipped_synced", rows: srcStats.totalRows, pages: 0, ms: Math.round(performance.now() - t0) };
  }

  if (dryRun) {
    return { status: "dry_run", rows: srcStats.totalRows, pages: 0, ms: Math.round(performance.now() - t0) };
  }

  let cursor: import("../src/runtime/workerd-exec.ts").WorkerdExportCursor | null | undefined = null;
  let schema: WorkerdShardSchema | undefined;
  let pages = 0;
  let importedRows = 0;
  let finalSrcStats: WorkerdShardStats | undefined;
  const minDeliveryAtMs = Date.now() - DELIVERIES_KEEP_MS;

  while (true) {
    const page = await src.shardExport(shardId, {
      ...(cursor ? { cursor } : {}),
      includeSchema: pages === 0,
      // Omit includeChecksums so bot-shard-do only computes SHA-256 checksums ONCE on the final page!
      maxRowsPerPage: 1_000,
      maxBytesPerPage: 1_000_000,
    });
    if (pages === 0) {
      schema = page.schema;
      if (!schema) throw new Error(`Source shard ${shardId} returned no schema on page 0`);
      await dst.shardImport(shardId, {
        mode: "reset",
        schema: { tables: schema.tables },
      });
    }
    const filteredChunks = filterChunksForMigration(page.chunks, minDeliveryAtMs);
    if (filteredChunks.length > 0) {
      for (const c of filteredChunks) importedRows += c.rows.length;
      await dst.shardImport(shardId, {
        mode: "append",
        chunks: filteredChunks,
      });
    }
    pages++;
    if (page.done || !page.nextCursor) {
      finalSrcStats = page.stats;
      break;
    }
    cursor = page.nextCursor;
  }

  const finalized = await dst.shardImport(shardId, {
    mode: "finalize",
    schema: schema
      ? {
          indexes: schema.indexes,
          triggers: schema.triggers,
          views: schema.views,
          sequences: schema.sequences,
        }
      : {},
  });

  const dstStats = finalized.stats;
  if (finalSrcStats && dstStats && !statsMatch(finalSrcStats, dstStats, true)) {
    throw new Error(
      `SHA-256 checksum mismatch after migrating ${shardId}: src=${finalSrcStats.totalRows} rows (${finalSrcStats.schemaSha256.slice(0, 12)}), dst=${dstStats.totalRows} rows (${dstStats.schemaSha256.slice(0, 12)})`,
    );
  }

  return {
    status: "migrated",
    rows: importedRows,
    pages,
    ms: Math.round(performance.now() - t0),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const srcUrl = process.env.SRC_WORKERD_URL?.trim() || process.env.WORKERD_URL?.trim();
  const dstUrl = process.env.DST_WORKERD_URL?.trim();
  const srcToken = process.env.SRC_WORKERD_AUTH_TOKEN?.trim() || process.env.WORKERD_AUTH_TOKEN?.trim();
  const dstToken = process.env.DST_WORKERD_AUTH_TOKEN?.trim() || process.env.WORKERD_AUTH_TOKEN?.trim();

  if (!srcUrl || !dstUrl) {
    throw new Error("SRC_WORKERD_URL (or WORKERD_URL) and DST_WORKERD_URL are required");
  }

  const src = new WorkerdClient({ url: srcUrl, ...(srcToken ? { authToken: srcToken } : {}), timeoutMs: 120_000 });
  const dst = new WorkerdClient({ url: dstUrl, ...(dstToken ? { authToken: dstToken } : {}), timeoutMs: 120_000 });

  let shardIds = [...opts.shards];
  if (shardIds.length === 0) {
    const dbUrl = process.env.DATABASE_URL?.trim();
    if (!dbUrl) throw new Error("DATABASE_URL is required when --shard is not specified");
    const pool = new pg.Pool({ connectionString: dbUrl, max: 2 });
    try {
      const { rows } = await pool.query<{ bot: string }>(
        `SELECT bot FROM bot_snapshots ORDER BY created_at DESC NULLS LAST, bytes DESC ${opts.limit > 0 ? `LIMIT ${opts.limit}` : ""} ${opts.offset > 0 ? `OFFSET ${opts.offset}` : ""}`,
      );
      shardIds = rows.map(r => r.bot);
    } finally {
      await pool.end();
    }
  } else if (opts.limit > 0) {
    shardIds = shardIds.slice(0, opts.limit);
  }

  console.log(JSON.stringify({ type: "cf_shard_migrate_start", total: shardIds.length, concurrency: opts.concurrency, dryRun: opts.dryRun }));

  let idx = 0;
  let migrated = 0;
  let skippedSynced = 0;
  let skippedEmpty = 0;
  let failed = 0;
  let totalRows = 0;

  const worker = async () => {
    while (true) {
      const i = idx++;
      if (i >= shardIds.length) return;
      const shardId = shardIds[i]!;
      try {
        const res = await migrateOneShard(src, dst, shardId, opts.dryRun);
        totalRows += res.rows;
        if (res.status === "migrated") migrated++;
        else if (res.status === "skipped_synced") skippedSynced++;
        else if (res.status === "skipped_empty") skippedEmpty++;
        if (res.status === "migrated" || res.status === "dry_run" || (i + 1) % 100 === 0) {
          console.log(JSON.stringify({ type: "cf_shard_migrate_item", idx: i + 1, total: shardIds.length, shardId, ...res }));
        }
      } catch (err) {
        failed++;
        console.error(JSON.stringify({
          type: "cf_shard_migrate_error",
          idx: i + 1,
          shardId,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(opts.concurrency, Math.max(1, shardIds.length)) }, () => worker()));
  console.log(JSON.stringify({
    type: "cf_shard_migrate_done",
    total: shardIds.length,
    migrated,
    skippedSynced,
    skippedEmpty,
    failed,
    totalRows,
  }));
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
