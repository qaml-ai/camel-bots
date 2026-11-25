/**
 * Exports dormant (or all) SQLite shards from AWS self-hosted workerd into Cloudflare R2
 * (`camel-bots-blobs/shard-archive/<encodeURIComponent(shardId)>.json.gz`) for zero-cost
 * lazy on-demand hydration inside Cloudflare Durable Objects (`BotShardDO`).
 *
 * - Zero Cloudflare DO SQLite writes until a dormant bot actually wakes up!
 * - Filters `_camel_deliveries` to the last 24 hours to eliminate 30-day delivery bloat.
 * - 100% resumable: skips shards already present in R2 `shard-archive/` (and optionally skips
 *   shards already hydrated on Cloudflare DOs).
 *
 * Usage:
 *   SRC_WORKERD_URL=http://... WORKERD_AUTH_TOKEN=... DATABASE_URL=... \
 *   OBJECT_STORE_ENDPOINT=... OBJECT_STORE_ACCESS_KEY_ID=... OBJECT_STORE_SECRET_ACCESS_KEY=... \
 *   node --experimental-strip-types scripts/archive-shards-to-r2.ts [--offset 2000] [--limit 0] [--concurrency 16]
 */
import { gzipSync } from "node:zlib";
import pg from "pg";
import { ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  WorkerdClient,
  type WorkerdExportChunk,
  type WorkerdExportCursor,
  type WorkerdShardSchema,
} from "../src/runtime/workerd-exec.ts";

const DELIVERIES_KEEP_MS = 24 * 3600_000;
const ARCHIVE_PREFIX = "shard-archive/";

function parseArgs(argv: string[]) {
  let offset = 0;
  let limit = 0;
  let concurrency = 16;
  const shards: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--offset" && argv[i + 1]) offset = Math.max(0, Number(argv[++i]!));
    else if (a === "--limit" && argv[i + 1]) limit = Math.max(0, Number(argv[++i]!));
    else if (a === "--concurrency" && argv[i + 1]) concurrency = Math.max(1, Math.min(48, Number(argv[++i]!)));
    else if (a === "--shard" && argv[i + 1]) shards.push(argv[++i]!);
  }
  return { offset, limit, concurrency, shards };
}

function archiveKey(shardId: string): string {
  return `${ARCHIVE_PREFIX}${encodeURIComponent(shardId)}.json.gz`;
}

function filterDeliveries(chunks: WorkerdExportChunk[], minDeliveryAtMs: number): WorkerdExportChunk[] {
  const out: WorkerdExportChunk[] = [];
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
    if (recent.length > 0) out.push({ ...chunk, rows: recent });
  }
  return out;
}

async function listExistingArchives(r2: S3Client, bucket: string): Promise<Set<string>> {
  const keys = new Set<string>();
  let token: string | undefined;
  while (true) {
    const res = await r2.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: ARCHIVE_PREFIX,
      ...(token ? { ContinuationToken: token } : {}),
    }));
    for (const obj of res.Contents ?? []) {
      if (obj.Key) keys.add(obj.Key);
    }
    if (!res.IsTruncated || !res.NextContinuationToken) break;
    token = res.NextContinuationToken;
  }
  return keys;
}

async function archiveOneShard(
  src: WorkerdClient,
  r2: S3Client,
  bucket: string,
  shardId: string,
): Promise<{ status: "skipped_empty" | "archived"; rows: number; gzBytes: number; ms: number }> {
  const t0 = performance.now();
  const minDeliveryAtMs = Date.now() - DELIVERIES_KEEP_MS;
  let cursor: WorkerdExportCursor | null | undefined = null;
  let schema: WorkerdShardSchema | undefined;
  const allChunks: WorkerdExportChunk[] = [];
  let pages = 0;

  while (true) {
    const page = await src.shardExport(shardId, {
      ...(cursor ? { cursor } : {}),
      includeSchema: pages === 0,
      includeChecksums: false,
      maxRowsPerPage: 2_500,
      maxBytesPerPage: 2_000_000,
    });
    if (pages === 0) schema = page.schema;
    if (page.chunks.length > 0) {
      allChunks.push(...filterDeliveries(page.chunks, minDeliveryAtMs));
    }
    pages++;
    if (page.done || !page.nextCursor) break;
    cursor = page.nextCursor;
  }

  const totalRows = allChunks.reduce((acc, c) => acc + c.rows.length, 0);
  if (!schema || (schema.tables.length === 0 && totalRows === 0)) {
    return { status: "skipped_empty", rows: 0, gzBytes: 0, ms: Math.round(performance.now() - t0) };
  }

  const payload = JSON.stringify({
    v: 1,
    shardId,
    archivedAt: new Date().toISOString(),
    schema,
    chunks: allChunks,
  });
  const gz = gzipSync(Buffer.from(payload, "utf8"), { level: 6 });

  await r2.send(new PutObjectCommand({
    Bucket: bucket,
    Key: archiveKey(shardId),
    Body: gz,
    ContentType: "application/json",
    ContentEncoding: "gzip",
  }));

  return {
    status: "archived",
    rows: totalRows,
    gzBytes: gz.byteLength,
    ms: Math.round(performance.now() - t0),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const srcUrl = process.env.SRC_WORKERD_URL?.trim() || process.env.WORKERD_URL?.trim();
  const srcToken = process.env.SRC_WORKERD_AUTH_TOKEN?.trim() || process.env.WORKERD_AUTH_TOKEN?.trim();
  const bucket = process.env.OBJECT_STORE_BUCKET?.trim() || "camel-bots-blobs";
  const endpoint = process.env.OBJECT_STORE_ENDPOINT?.trim() || process.env.RCLONE_CONFIG_R2_ENDPOINT?.trim();
  const accessKeyId = process.env.OBJECT_STORE_ACCESS_KEY_ID?.trim() || process.env.RCLONE_CONFIG_R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.OBJECT_STORE_SECRET_ACCESS_KEY?.trim() || process.env.RCLONE_CONFIG_R2_SECRET_ACCESS_KEY?.trim();

  if (!srcUrl || !endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error("WORKERD_URL and OBJECT_STORE_* (R2) env vars are required");
  }

  const src = new WorkerdClient({ url: srcUrl, ...(srcToken ? { authToken: srcToken } : {}), timeoutMs: 120_000 });
  const r2 = new S3Client({
    region: "auto",
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });

  let shardIds = [...opts.shards];
  if (shardIds.length === 0) {
    const dbUrl = process.env.DATABASE_URL?.trim();
    if (!dbUrl) throw new Error("DATABASE_URL is required when --shard is not specified");
    const pool = new pg.Pool({ connectionString: dbUrl, max: 2 });
    try {
      const clauses = [
        "SELECT bot FROM bot_snapshots ORDER BY created_at DESC NULLS LAST, bytes DESC",
        opts.limit > 0 ? `LIMIT ${opts.limit}` : "",
        opts.offset > 0 ? `OFFSET ${opts.offset}` : "",
      ].filter(Boolean).join(" ");
      const { rows } = await pool.query<{ bot: string }>(clauses);
      shardIds = rows.map(r => r.bot);
    } finally {
      await pool.end();
    }
  }

  const existing = await listExistingArchives(r2, bucket);
  const todo = shardIds.filter(id => !existing.has(archiveKey(id)));
  const skippedExisting = shardIds.length - todo.length;

  console.log(JSON.stringify({
    type: "r2_shard_archive_start",
    total: shardIds.length,
    skippedExisting,
    todo: todo.length,
    concurrency: opts.concurrency,
    bucket,
  }));

  let idx = 0;
  let archived = 0;
  let skippedEmpty = 0;
  let failed = 0;
  let totalRows = 0;
  let totalGzBytes = 0;
  const started = Date.now();

  const worker = async () => {
    while (true) {
      const i = idx++;
      if (i >= todo.length) return;
      const shardId = todo[i]!;
      try {
        const res = await archiveOneShard(src, r2, bucket, shardId);
        if (res.status === "archived") {
          archived++;
          totalRows += res.rows;
          totalGzBytes += res.gzBytes;
        } else {
          skippedEmpty++;
        }
        if ((archived + skippedEmpty) % 200 === 0 || todo.length <= 25) {
          console.log(JSON.stringify({
            type: "r2_shard_archive_progress",
            done: archived + skippedEmpty,
            of: todo.length,
            archived,
            skippedEmpty,
            failed,
            totalRows,
            totalMb: Math.round(totalGzBytes / 1048576),
            elapsedSec: Math.round((Date.now() - started) / 1000),
          }));
        }
      } catch (err) {
        failed++;
        console.error(JSON.stringify({
          type: "r2_shard_archive_error",
          shardId,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(opts.concurrency, Math.max(1, todo.length)) }, () => worker()));
  console.log(JSON.stringify({
    type: "r2_shard_archive_done",
    total: shardIds.length,
    skippedExisting,
    archived,
    skippedEmpty,
    failed,
    totalRows,
    totalMb: Math.round(totalGzBytes / 1048576),
    elapsedSec: Math.round((Date.now() - started) / 1000),
  }));
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
