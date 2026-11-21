#!/usr/bin/env -S node --experimental-strip-types
/**
 * Standalone, idempotent backfill script: migrates all bots from CamelRun v1 `draft_volume` + `bot_versions.snapshot`
 * into dedicated CamelRun v2 CamelFS repositories (`app_bots.repo_id` + `bot_versions.commit_sha`).
 *
 * Usage:
 *   DATABASE_URL=... CAMELRUN_URL=... CAMELRUN_API_KEY=... BUILDER_V2_TENANT='{"tenantId":"...","apiKey":"..."}' \
 *     node --experimental-strip-types scripts/backfill-bot-repos.ts [--dry-run] [--limit N] [--concurrency N] [--bot <id>] [--public-url https://bots.camelai.com]
 *
 * Idempotency:
 *   - Bots that already have `app_bots.repo_id` AND have `commit_sha` on every snapshot-bearing `bot_versions` row
 *     are skipped without touching CamelFS or Postgres.
 *   - Bots with a partial backfill (e.g. `repo_id` created, some versions missing `commit_sha`) resume cleanly.
 */

import { Agents } from "@camelai/run";
import { createPool, databaseUrl, type Db } from "../src/db.ts";
import { ENTRY, TEMPLATE, sourceHash } from "../src/api/bots.ts";
import { draftKey } from "../src/api/builder.ts";
import { CamelFsRepoClient, draftOf } from "../src/api/drafts.ts";
import { BUILDER_V2_RUNTIME, builderV2TenantFromEnv } from "../src/app/builder-v2.ts";

export interface BackfillOptions {
  db: Db;
  v1Runtime: ReturnType<Agents["runtime"]["volume"]> extends infer _ ? Agents["runtime"] : never;
  v2Client: CamelFsRepoClient;
  publicUrl: string;
  dryRun?: boolean;
  limit?: number;
  concurrency?: number;
  bot?: string;
  log?: (entry: Record<string, unknown>) => void;
}

export interface BackfillStats {
  total: number;
  migrated: number;
  skipped: number;
  failed: number;
  versionsMigrated: number;
  errors: Array<{ bot: string; error: string }>;
}

interface BotRow {
  bot: string;
  draft_volume: string | null;
  saved_snapshot: string | null;
  repo_id: string | null;
}

interface VersionRow {
  version: number;
  snapshot: string | null;
  commit_sha: string | null;
}

type FileEntry = { path: string; content?: string; base64?: string };

/** Convert a v1 volume readAll result into normalized CamelFS put entries. */
function v1FilesToEntries(files: Array<{ path: string; text?: string; data?: string }>): Map<string, FileEntry> {
  const map = new Map<string, FileEntry>();
  for (const f of files) {
    const path = f.path.replace(/^\/+/, "");
    if (!path || path.includes("..")) continue;
    if (f.text !== undefined) map.set(path, { path, content: f.text });
    else if (f.data !== undefined) map.set(path, { path, base64: f.data });
  }
  return map;
}

function sameFileMaps(a: Map<string, FileEntry>, b: Map<string, FileEntry>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, va] of a) {
    const vb = b.get(k);
    if (!vb || va.content !== vb.content || va.base64 !== vb.base64) return false;
  }
  return true;
}

async function commitTree(
  v2: CamelFsRepoClient,
  repoId: string,
  prevPaths: Set<string>,
  target: Map<string, FileEntry>,
  message: string,
): Promise<{ commit: string; paths: Set<string> }> {
  const puts = [...target.values()];
  const deletes = [...prevPaths].filter(p => !target.has(p));
  const out = await v2.write(repoId, {
    puts,
    ...(deletes.length ? { deletes } : {}),
    message,
  });
  return { commit: out.commit, paths: new Set(target.keys()) };
}

export async function backfillOneBot(
  row: BotRow,
  opts: Pick<BackfillOptions, "db" | "v1Runtime" | "v2Client" | "publicUrl" | "dryRun" | "log">,
): Promise<{ skipped: boolean; versionsMigrated: number; repoId: string | null }> {
  const { db, v1Runtime, v2Client, publicUrl, dryRun = false, log = entry => console.log(JSON.stringify(entry)) } = opts;
  const { rows: versions } = await db.query<VersionRow>(
    "select version, snapshot, commit_sha from bot_versions where bot = $1 order by version asc",
    [row.bot],
  );
  const needsVersions = versions.filter(v => v.snapshot && !v.commit_sha);
  if (row.repo_id && needsVersions.length === 0) {
    return { skipped: true, versionsMigrated: 0, repoId: row.repo_id };
  }

  if (dryRun) {
    log({
      type: "backfill_dry_run",
      bot: row.bot,
      hasRepo: !!row.repo_id,
      hasDraftVolume: !!row.draft_volume,
      versionsToMigrate: needsVersions.length,
    });
    return { skipped: false, versionsMigrated: needsVersions.length, repoId: row.repo_id };
  }

  let repoId = row.repo_id;
  let currentPaths = new Set<string>();
  let lastTree = new Map<string, FileEntry>();
  let lastCommit: string | null = null;

  if (!repoId) {
    const created = await v2Client.createRepo(draftKey(publicUrl, row.bot));
    repoId = created.repoId;
    lastCommit = created.commit;
  } else {
    const existing = await v2Client.readAll(repoId);
    lastCommit = existing.commit;
    for (const f of existing.files) {
      const p = f.path.replace(/^\/+/, "");
      currentPaths.add(p);
      lastTree.set(p, f.binary && f.base64 !== null ? { path: p, base64: f.base64 } : { path: p, content: f.content ?? "" });
    }
  }

  let versionsMigrated = 0;
  const volume = row.draft_volume ? v1Runtime.volume(row.draft_volume) : null;

  // Replay historical version snapshots in order so each version gets its immutable CamelFS commit_sha.
  const snapshotCommits = new Map<string, string>();
  for (const v of needsVersions) {
    if (!v.snapshot || !volume) continue;
    const cachedCommit = snapshotCommits.get(v.snapshot);
    if (cachedCommit) {
      await db.query("update bot_versions set commit_sha = $3 where bot = $1 and version = $2 and commit_sha is null", [row.bot, v.version, cachedCommit]);
      versionsMigrated++;
      continue;
    }
    const read = await volume.readAll({ snapshot: v.snapshot });
    const tree = v1FilesToEntries(read.files);
    if (tree.size === 0) tree.set(ENTRY, { path: ENTRY, content: TEMPLATE });
    const committed = await commitTree(v2Client, repoId, currentPaths, tree, `Backfill v${v.version} (${v.snapshot})`);
    currentPaths = committed.paths;
    lastTree = tree;
    lastCommit = committed.commit;
    snapshotCommits.set(v.snapshot, committed.commit);
    await db.query("update bot_versions set commit_sha = $3 where bot = $1 and version = $2 and commit_sha is null", [row.bot, v.version, committed.commit]);
    versionsMigrated++;
  }

  // Commit the current live draft HEAD (or TEMPLATE if the bot has never had a draft volume).
  let headTree = new Map<string, FileEntry>();
  let headDraftFiles: Record<string, string> = { [ENTRY]: TEMPLATE };
  if (volume) {
    try {
      const read = await volume.readAll();
      headTree = v1FilesToEntries(read.files);
      headDraftFiles = draftOf(read.files).files;
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
  }
  if (headTree.size === 0) {
    headTree.set(ENTRY, { path: ENTRY, content: TEMPLATE });
    headDraftFiles = { [ENTRY]: TEMPLATE };
  }

  let headCommit = lastCommit;
  if (!row.repo_id || !sameFileMaps(lastTree, headTree)) {
    const committed = await commitTree(v2Client, repoId, currentPaths, headTree, "Backfill draft HEAD");
    headCommit = committed.commit;
  }

  const headHash = Object.keys(headDraftFiles).length ? sourceHash(headDraftFiles) : sourceHash({ [ENTRY]: TEMPLATE });
  await db.query(
    `update app_bots
     set repo_id = coalesce(repo_id, $2),
         saved_snapshot = coalesce(saved_snapshot, $3),
         saved_hash = coalesce(saved_hash, $4)
     where bot = $1`,
    [row.bot, repoId, headCommit, headHash],
  );

  log({
    type: "backfill_bot_done",
    bot: row.bot,
    repoId,
    headCommit,
    versionsMigrated,
  });
  return { skipped: false, versionsMigrated, repoId };
}

export async function backfillBotRepos(opts: BackfillOptions): Promise<BackfillStats> {
  const { db, limit, concurrency = 4, bot, log = entry => console.log(JSON.stringify(entry)) } = opts;
  const { rows } = await db.query<BotRow>(
    `select b.bot, b.draft_volume, b.saved_snapshot, b.repo_id
     from app_bots b
     where ($1::text is null or b.bot = $1)
       and (
         b.repo_id is null
         or exists (select 1 from bot_versions v where v.bot = b.bot and v.snapshot is not null and v.commit_sha is null)
       )
     order by b.created_at asc, b.bot asc
     ${limit ? `limit ${Math.max(1, Math.floor(limit))}` : ""}`,
    [bot ?? null],
  );

  const stats: BackfillStats = {
    total: rows.length,
    migrated: 0,
    skipped: 0,
    failed: 0,
    versionsMigrated: 0,
    errors: [],
  };

  let cursor = 0;
  const worker = async () => {
    while (cursor < rows.length) {
      const row = rows[cursor++]!;
      try {
        const res = await backfillOneBot(row, opts);
        if (res.skipped) stats.skipped++;
        else stats.migrated++;
        stats.versionsMigrated += res.versionsMigrated;
      } catch (error) {
        stats.failed++;
        const msg = error instanceof Error ? error.message : String(error);
        stats.errors.push({ bot: row.bot, error: msg });
        log({ type: "backfill_bot_failed", bot: row.bot, error: msg });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, rows.length)) }, worker));
  log({ type: "backfill_complete", ...stats, errorCount: stats.errors.length });
  return stats;
}

function parseCliArgs(argv: string[]) {
  let dryRun = false;
  let limit: number | undefined;
  let concurrency = 4;
  let bot: string | undefined;
  let publicUrl = process.env.PUBLIC_URL || "https://bots.camelai.com";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--limit") limit = Number(argv[++i]);
    else if (arg === "--concurrency") concurrency = Number(argv[++i]);
    else if (arg === "--bot") bot = argv[++i];
    else if (arg === "--public-url") publicUrl = argv[++i]!;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { dryRun, limit, concurrency, bot, publicUrl };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseCliArgs(process.argv.slice(2));
  const dbUrl = process.env.DATABASE_URL;
  const v1Url = process.env.CAMELRUN_URL;
  const v1Key = process.env.CAMELRUN_API_KEY;
  const v2Tenant = builderV2TenantFromEnv(process.env.BUILDER_V2_TENANT);
  if (!dbUrl) throw new Error("DATABASE_URL is required");
  if (!v1Url || !v1Key) throw new Error("CAMELRUN_URL and CAMELRUN_API_KEY are required");
  if (!v2Tenant) throw new Error("BUILDER_V2_TENANT is required");

  const db = createPool(databaseUrl(dbUrl, process.env.DATABASE_HOST));
  const v1Runtime = new Agents({ url: v1Url, apiKey: v1Key }).runtime;
  const v2Client = new CamelFsRepoClient({ url: process.env.CAMELRUN_V2_URL || BUILDER_V2_RUNTIME, apiKey: v2Tenant.apiKey });

  try {
    const stats = await backfillBotRepos({
      db,
      v1Runtime,
      v2Client,
      publicUrl: args.publicUrl,
      dryRun: args.dryRun,
      limit: args.limit,
      concurrency: args.concurrency,
      bot: args.bot,
    });
    if (stats.failed > 0) process.exitCode = 1;
  } finally {
    await db.end();
  }
}
