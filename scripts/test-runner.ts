import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface ShardSpec {
  index: number;
  total: number;
}

export function parseShard(spec: string): ShardSpec {
  const match = /^(\d+)\/(\d+)$/.exec(spec.trim());
  if (!match) {
    throw new Error(`Invalid TEST_SHARD ${JSON.stringify(spec)}; expected "<index>/<total>"`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) {
    throw new Error(`Invalid TEST_SHARD ${JSON.stringify(spec)}; index must be 1..total`);
  }
  return { index, total };
}

export function defaultFallbackWeight(file: string): number {
  const base = basename(file);
  let bytes = 8_000;
  try {
    bytes = statSync(file).size;
  } catch {
    // Allow synthetic paths in unit tests without touching disk.
  }
  return base.startsWith("templates-")
    ? Math.max(10, Math.round(bytes / 1500))
    : Math.max(2, Math.round(bytes / 4000));
}

export function assignShard(
  files: readonly string[],
  shard: ShardSpec,
  weights: Record<string, number>,
  fallbackWeight: (file: string) => number = defaultFallbackWeight,
): string[] {
  if (!Number.isInteger(shard.total) || shard.total < 1 || !Number.isInteger(shard.index) || shard.index < 1 || shard.index > shard.total) {
    throw new Error(`Invalid shard spec ${shard.index}/${shard.total}`);
  }
  const weightOf = (file: string): number => {
    const base = basename(file);
    const known = weights[base] ?? weights[file];
    return typeof known === "number" && Number.isFinite(known) && known > 0 ? known : fallbackWeight(file);
  };

  // Longest processing time first (LPT): sort descending by weight so each shard stays balanced
  // and runs its slowest files first under `--test-concurrency`.
  const sorted = [...files].sort((a, b) => {
    const diff = weightOf(b) - weightOf(a);
    return diff !== 0 ? diff : a < b ? -1 : a > b ? 1 : 0;
  });

  const buckets = Array.from({ length: shard.total }, () => ({ weight: 0, files: [] as string[] }));
  for (const file of sorted) {
    let minIdx = 0;
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i]!.weight < buckets[minIdx]!.weight) minIdx = i;
    }
    buckets[minIdx]!.files.push(file);
    buckets[minIdx]!.weight += weightOf(file);
  }
  return buckets[shard.index - 1]!.files;
}

export function loadWeights(weightsPath = join(dirname(fileURLToPath(import.meta.url)), "ci-test-weights.json")): Record<string, number> {
  if (!existsSync(weightsPath)) return {};
  const parsed = JSON.parse(readFileSync(weightsPath, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object") return {};
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) out[key] = val;
  }
  return out;
}

export function discoverTestFiles(testsDir = "tests"): string[] {
  return readdirSync(testsDir)
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => `${testsDir}/${name}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const flags = args.filter((arg) => arg.startsWith("-"));
  const explicitFiles = args.filter((arg) => !arg.startsWith("-"));

  let targetFiles: string[];
  if (explicitFiles.length > 0) {
    targetFiles = explicitFiles;
  } else {
    const allFiles = discoverTestFiles();
    const shardEnv = process.env.TEST_SHARD;
    targetFiles = shardEnv ? assignShard(allFiles, parseShard(shardEnv), loadWeights()) : allFiles;
  }

  if (targetFiles.length === 0) process.exit(0);

  const concurrency = process.env.TEST_CONCURRENCY || "4";
  const nodeArgs = [
    "--experimental-strip-types",
    "--disable-warning=ExperimentalWarning",
    "--test",
    `--test-concurrency=${concurrency}`,
    ...(process.env.TEST_DATABASE_PER_FILE ? ["--import=./scripts/test-worker-database.ts"] : []),
    ...flags,
    ...targetFiles,
  ];
  const result = spawnSync(process.execPath, nodeArgs, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.signal) {
    process.kill(process.pid, result.signal);
  }
  process.exit(result.status ?? 1);
}
