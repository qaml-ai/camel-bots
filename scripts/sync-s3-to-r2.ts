/**
 * Fast, resumable, concurrent S3 -> Cloudflare R2 object sync for camel-bots active blobs.
 *
 * Syncs `snapshots/bot-versions/`, `snapshots/preview-files/`, and `snapshots/web-assets/`
 * from AWS S3 (`SRC_BUCKET`) to Cloudflare R2 (`DST_BUCKET`), skipping keys already present
 * in R2 with matching ContentLength.
 *
 * Usage:
 *   SRC_BUCKET=camel-bots-snapshots-904534089871 DST_BUCKET=camel-bots-blobs \
 *   node --experimental-strip-types scripts/sync-s3-to-r2.ts [--concurrency 48] [--prefix snapshots/bot-versions/]
 */
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const DEFAULT_PREFIXES = [
  "snapshots/bot-versions/",
  "snapshots/preview-files/",
  "snapshots/web-assets/",
];

function parseArgs(argv: string[]) {
  const prefixes: string[] = [];
  let concurrency = 48;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--prefix" && argv[i + 1]) prefixes.push(argv[++i]!);
    else if (a === "--concurrency" && argv[i + 1]) concurrency = Math.max(1, Math.min(128, Number(argv[++i]!)));
  }
  return { prefixes: prefixes.length ? prefixes : DEFAULT_PREFIXES, concurrency };
}

async function listAll(client: S3Client, bucket: string, prefix: string): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  let token: string | undefined;
  while (true) {
    const res = await client.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ...(token ? { ContinuationToken: token } : {}),
    }));
    for (const obj of res.Contents ?? []) {
      if (obj.Key) map.set(obj.Key, obj.Size ?? 0);
    }
    if (!res.IsTruncated || !res.NextContinuationToken) break;
    token = res.NextContinuationToken;
  }
  return map;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const srcBucket = process.env.SRC_BUCKET?.trim() || "camel-bots-snapshots-904534089871";
  const dstBucket = process.env.DST_BUCKET?.trim() || "camel-bots-blobs";
  const r2Endpoint = process.env.R2_ENDPOINT?.trim() || process.env.RCLONE_CONFIG_R2_ENDPOINT?.trim();
  const r2AccessKey = process.env.R2_ACCESS_KEY_ID?.trim() || process.env.RCLONE_CONFIG_R2_ACCESS_KEY_ID?.trim();
  const r2SecretKey = process.env.R2_SECRET_ACCESS_KEY?.trim() || process.env.RCLONE_CONFIG_R2_SECRET_ACCESS_KEY?.trim();

  if (!r2Endpoint || !r2AccessKey || !r2SecretKey) {
    throw new Error("R2 endpoint and access keys are required (R2_* or RCLONE_CONFIG_R2_*)");
  }

  const src = new S3Client({ region: process.env.AWS_REGION || "us-west-2" });
  const dst = new S3Client({
    region: "auto",
    endpoint: r2Endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: r2AccessKey, secretAccessKey: r2SecretKey },
  });

  let totalCopied = 0;
  let totalSkipped = 0;
  let totalFailed = 0;
  let totalBytes = 0;
  const started = Date.now();

  for (const prefix of opts.prefixes) {
    const [srcObjs, dstObjs] = await Promise.all([
      listAll(src, srcBucket, prefix),
      listAll(dst, dstBucket, prefix),
    ]);
    const todo: Array<{ key: string; size: number }> = [];
    let skipped = 0;
    for (const [key, size] of srcObjs) {
      if (dstObjs.get(key) === size) {
        skipped++;
      } else {
        todo.push({ key, size });
      }
    }
    totalSkipped += skipped;
    console.log(JSON.stringify({ type: "r2_sync_prefix", prefix, srcCount: srcObjs.size, dstCount: dstObjs.size, skipped, todo: todo.length }));

    let idx = 0;
    let copied = 0;
    const worker = async () => {
      while (true) {
        const i = idx++;
        if (i >= todo.length) return;
        const item = todo[i]!;
        let ok = false;
        for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
          try {
            const getRes = await src.send(new GetObjectCommand({ Bucket: srcBucket, Key: item.key }));
            const body = getRes.Body ? await getRes.Body.transformToByteArray() : new Uint8Array();
            await dst.send(new PutObjectCommand({
              Bucket: dstBucket,
              Key: item.key,
              Body: body,
              ...(getRes.ContentType ? { ContentType: getRes.ContentType } : {}),
              ...(getRes.ContentEncoding ? { ContentEncoding: getRes.ContentEncoding } : {}),
            }));
            copied++;
            totalCopied++;
            totalBytes += body.byteLength;
            ok = true;
            if (copied % 2000 === 0) {
              console.log(JSON.stringify({
                type: "r2_sync_progress",
                prefix,
                copied,
                of: todo.length,
                mb: Math.round(totalBytes / 1048576),
                elapsedSec: Math.round((Date.now() - started) / 1000),
              }));
            }
          } catch (err) {
            if (attempt === 3) {
              totalFailed++;
              console.error(JSON.stringify({
                type: "r2_sync_error",
                key: item.key,
                error: err instanceof Error ? err.message : String(err),
              }));
            } else {
              await new Promise(r => setTimeout(r, 250 * attempt));
            }
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(opts.concurrency, Math.max(1, todo.length)) }, () => worker()));
  }

  console.log(JSON.stringify({
    type: "r2_sync_done",
    totalCopied,
    totalSkipped,
    totalFailed,
    totalMb: Math.round(totalBytes / 1048576),
    elapsedSec: Math.round((Date.now() - started) / 1000),
  }));
  if (totalFailed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
