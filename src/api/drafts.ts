import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BUILDER_V2_RUNTIME } from "../app/builder-v2.ts";
import { CamelRunError } from "../app/camelrun.ts";
import type { Db } from "../db.ts";
import { BUNDLE_LIMITS } from "../runtime/index.ts";
import { pageIdOf } from "../shared/pages/compile.ts";
import { ENTRY, filePath, sourceHash, TEMPLATE } from "./bots.ts";
import { ApiError } from "./http.ts";

/** Default branch ref in CamelFS repositories. */
export const MAIN_REF = "refs/heads/main";
/** Ref pointing to the currently live released commit SHA in CamelFS repositories. */
export const LIVE_REF = "refs/camel/live";
/** Immutable ref tag for released version `N` in CamelFS repositories. */
export const versionRef = (version: number) => `refs/camel/v/${version}`;

/** CamelRun v2 CamelFS repository configuration (uses the tenant API key against /v2/repos). */
export interface CamelFsRepoConfig {
  url?: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
}

export interface CamelFsRefInfo {
  name: string;
  commit: string;
  tree: string;
  updatedAt: number;
}

export interface CamelFsRepoRecord {
  repoId: string;
  name: string;
  lineage: string;
  defaultRef: string;
  commit: string;
  tree?: string;
  createdAt?: number;
  refs?: CamelFsRefInfo[];
}

export interface CamelFsUpdateRefRequest {
  ref: string;
  commit?: string;
  expectedCommit?: string;
  holder?: string;
  delete?: boolean;
}

export interface CamelFsUpdateRefResponse {
  ref: string;
  commit?: string;
  tree?: string;
  deleted?: boolean;
}

export interface CamelFsLeaseRequest {
  ref: string;
  holder: string;
  ttlMs?: number;
  release?: boolean;
}

export interface CamelFsLeaseResponse {
  ref: string;
  holder: string;
  epoch: number;
  expiresAt: number;
}

export interface CamelFsDiffFile {
  path: string;
  status: "added" | "modified" | "deleted";
  oldHash?: string;
  newHash?: string;
  oldSize?: number;
  newSize?: number;
  additions?: number;
  deletions?: number;
  binary?: boolean;
  patch?: string;
  truncated?: boolean;
}

export interface CamelFsDiffOptions {
  from: string;
  to: string;
  path?: string;
  statOnly?: boolean;
  maxBytes?: number;
}

export interface CamelFsDiffResponse {
  from: string;
  to: string;
  fromTree?: string;
  toTree?: string;
  identical: boolean;
  summary: { added: number; modified: number; deleted: number; totalFiles: number };
  files: CamelFsDiffFile[];
  truncated: boolean;
}

export interface CamelFsRestoreRequest {
  ref?: string;
  targetCommit: string;
  message?: string;
  author?: string;
  expectedCommit?: string;
}

export interface CamelFsHistoryEntry {
  commit: string;
  tree?: string;
  parents?: string[];
  author?: string;
  message?: string;
  createdAt?: number;
}

export interface CamelFsHistoryResponse {
  ref?: string;
  commits: CamelFsHistoryEntry[];
}

export interface CamelFsReadAllFile {
  path: string;
  size: number;
  mode: number;
  hash: string;
  binary: boolean;
  content: string | null;
  base64: string | null;
}

export interface CamelFsReadAllResponse {
  commit: string;
  files: CamelFsReadAllFile[];
}

export interface CamelFsReadFileResponse {
  commit: string;
  path: string;
  size: number;
  mode: number;
  binary: boolean;
  content: string | null;
  base64: string | null;
}

export interface CamelFsLsEntry {
  path: string;
  type: "file" | "dir" | "symlink";
  size: number;
  mode: number;
  hash: string;
}

export interface CamelFsLsResponse {
  commit: string;
  entries: CamelFsLsEntry[];
}

export interface CamelFsWriteRequest {
  ref?: string;
  expectedCommit?: string;
  holder?: string;
  author?: string;
  message?: string;
  puts?: Array<{ path: string; content?: string; base64?: string; mode?: number }>;
  deletes?: string[];
  moves?: Array<{ from: string; to: string }>;
}

export interface CamelFsWriteResponse {
  commit: string;
  tree: string;
  changed: string[];
  totalBytes: number;
}

export interface CamelFsGrepResponse {
  commit: string;
  matches: Array<{ path: string; line: number; column: number; text: string }>;
}

/** Thin HTTP client for CamelRun v2 `/v2/repos` endpoints. */
export class CamelFsRepoClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetcher: typeof globalThis.fetch;

  constructor(config: CamelFsRepoConfig) {
    this.baseUrl = (config.url ?? BUILDER_V2_RUNTIME).replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.fetcher = config.fetch ?? fetch;
  }

  private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await this.fetcher(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: signal ?? AbortSignal.timeout(40_000),
      redirect: "error",
    });
    const text = await response.text();
    let payload: any = null;
    try { payload = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok) {
      const code = typeof payload?.error?.code === "string" ? payload.error.code
        : typeof payload?.code === "string" ? payload.code : undefined;
      const message = typeof payload?.error?.message === "string" ? payload.error.message
        : typeof payload?.error === "string" ? payload.error
        : typeof payload?.message === "string" ? payload.message
        : `CamelFS answered ${response.status}`;
      throw new CamelRunError(response.status, message, code);
    }
    return payload as T;
  }

  createRepo(name?: string, signal?: AbortSignal): Promise<CamelFsRepoRecord> {
    return this.request("POST", "/repos", name ? { name } : {}, signal);
  }

  getRepo(repoId: string, signal?: AbortSignal): Promise<CamelFsRepoRecord> {
    return this.request("GET", `/repos/${encodeURIComponent(repoId)}`, undefined, signal);
  }

  async headRef(repoId: string, signal?: AbortSignal): Promise<{ name: string; commit: string; tree?: string }> {
    const repo = await this.getRepo(repoId, signal);
    const liveRef = repo.refs?.find(r => r.name === repo.defaultRef)
      ?? repo.refs?.find(r => r.name === MAIN_REF)
      ?? repo.refs?.[0];
    return {
      name: liveRef?.name ?? repo.defaultRef ?? MAIN_REF,
      commit: liveRef?.commit || repo.commit,
      ...(liveRef?.tree || repo.tree ? { tree: liveRef?.tree || repo.tree } : {}),
    };
  }

  async headCommit(repoId: string, signal?: AbortSignal): Promise<string> {
    return (await this.headRef(repoId, signal)).commit;
  }

  deleteRepo(repoId: string, signal?: AbortSignal): Promise<{ deleted: true }> {
    return this.request("DELETE", `/repos/${encodeURIComponent(repoId)}`, undefined, signal);
  }

  readAll(repoId: string, opts?: { at?: string; path?: string }, signal?: AbortSignal): Promise<CamelFsReadAllResponse> {
    const query = new URLSearchParams();
    if (opts?.at) query.set("at", opts.at);
    if (opts?.path) query.set("path", opts.path);
    const qs = query.toString();
    return this.request("GET", `/repos/${encodeURIComponent(repoId)}/read-all${qs ? `?${qs}` : ""}`, undefined, signal);
  }

  readFile(repoId: string, path: string, opts?: { at?: string; offset?: number; limit?: number }, signal?: AbortSignal): Promise<CamelFsReadFileResponse> {
    const query = new URLSearchParams({ path: path.replace(/^\/+/, "") });
    if (opts?.at) query.set("at", opts.at);
    if (opts?.offset !== undefined) query.set("offset", String(opts.offset));
    if (opts?.limit !== undefined) query.set("limit", String(opts.limit));
    return this.request("GET", `/repos/${encodeURIComponent(repoId)}/files?${query}`, undefined, signal);
  }

  readRepoFile(repoId: string, path: string, opts?: { at?: string; offset?: number; limit?: number }, signal?: AbortSignal): Promise<CamelFsReadFileResponse> {
    return this.readFile(repoId, path, opts, signal);
  }

  ls(repoId: string, opts?: { at?: string; path?: string; recursive?: boolean; glob?: string }, signal?: AbortSignal): Promise<CamelFsLsResponse> {
    const query = new URLSearchParams();
    if (opts?.at) query.set("at", opts.at);
    if (opts?.path) query.set("path", opts.path);
    if (opts?.recursive === false) query.set("recursive", "0");
    if (opts?.glob) query.set("glob", opts.glob);
    const qs = query.toString();
    return this.request("GET", `/repos/${encodeURIComponent(repoId)}/ls${qs ? `?${qs}` : ""}`, undefined, signal);
  }

  lsRepo(repoId: string, opts?: { at?: string; path?: string; recursive?: boolean; glob?: string }, signal?: AbortSignal): Promise<CamelFsLsResponse> {
    return this.ls(repoId, opts, signal);
  }

  write(repoId: string, body: CamelFsWriteRequest, signal?: AbortSignal): Promise<CamelFsWriteResponse> {
    return this.request("POST", `/repos/${encodeURIComponent(repoId)}/write`, body, signal);
  }

  updateRef(repoId: string, body: CamelFsUpdateRefRequest, signal?: AbortSignal): Promise<CamelFsUpdateRefResponse> {
    return this.request("POST", `/repos/${encodeURIComponent(repoId)}/refs`, body, signal);
  }

  leaseRef(repoId: string, body: CamelFsLeaseRequest, signal?: AbortSignal): Promise<CamelFsLeaseResponse> {
    return this.request("POST", `/repos/${encodeURIComponent(repoId)}/lease`, body, signal);
  }

  diff(repoId: string, opts: CamelFsDiffOptions, signal?: AbortSignal): Promise<CamelFsDiffResponse> {
    const query = new URLSearchParams({ from: opts.from, to: opts.to });
    if (opts.path) query.set("path", opts.path.replace(/^\/+/, ""));
    if (opts.statOnly !== undefined) query.set("statOnly", opts.statOnly ? "1" : "0");
    if (opts.maxBytes !== undefined) query.set("maxBytes", String(opts.maxBytes));
    return this.request("GET", `/repos/${encodeURIComponent(repoId)}/diff?${query}`, undefined, signal);
  }

  diffRepo(repoId: string, opts: CamelFsDiffOptions, signal?: AbortSignal): Promise<CamelFsDiffResponse> {
    return this.diff(repoId, opts, signal);
  }

  restore(repoId: string, body: CamelFsRestoreRequest, signal?: AbortSignal): Promise<{ commit: string; tree: string }> {
    return this.request("POST", `/repos/${encodeURIComponent(repoId)}/restore`, body, signal);
  }

  restoreRepo(repoId: string, body: CamelFsRestoreRequest, signal?: AbortSignal): Promise<{ commit: string; tree: string }> {
    return this.restore(repoId, body, signal);
  }

  fork(repoId: string, body?: { name?: string; sourceRef?: string; atCommit?: string }, signal?: AbortSignal): Promise<CamelFsRepoRecord> {
    return this.request("POST", `/repos/${encodeURIComponent(repoId)}/fork`, body ?? {}, signal);
  }

  forkRepo(repoId: string, body?: { name?: string; sourceRef?: string; atCommit?: string }, signal?: AbortSignal): Promise<CamelFsRepoRecord> {
    return this.fork(repoId, body, signal);
  }

  history(repoId: string, opts?: { ref?: string; limit?: number }, signal?: AbortSignal): Promise<CamelFsHistoryResponse> {
    const query = new URLSearchParams();
    if (opts?.ref) query.set("ref", opts.ref);
    if (opts?.limit !== undefined) query.set("limit", String(opts.limit));
    const qs = query.toString();
    return this.request("GET", `/repos/${encodeURIComponent(repoId)}/history${qs ? `?${qs}` : ""}`, undefined, signal);
  }

  grep(repoId: string, body: { at?: string; pattern: string; pathPrefix?: string; maxMatches?: number }, signal?: AbortSignal): Promise<CamelFsGrepResponse> {
    return this.request("POST", `/repos/${encodeURIComponent(repoId)}/grep`, body, signal);
  }
}

/**
 * A call to camelRun about a bot's source: when camelRun can't be reached (or fails), a 503 the web app and the
 * builder show as such. Running bots never call it.
 */
export async function reach<T>(call: () => Promise<T>): Promise<T> {
  try { return await call(); }
  catch (error) {
    const status = (error as { status?: number }).status;
    if (status !== undefined && status < 500) throw error;
    throw new ApiError(503, "source_unavailable", `A bot's source is kept in camelRun, which didn't answer (${(error as Error).message}). Running bots are not affected; try again in a moment.`);
  }
}

const WRITE_PASS = (path: string) => path === "bot.ts" || path === "NOTES.md" ? 2 : /^lib\/[^/]+\/index\.ts$/.test(path) ? 1 : 0;

/** A write into the draft that stopped at a file camelRun refused: what was written, and what was not. */
export class DraftWriteError extends Error {
  readonly path: string;
  readonly written: string[];
  readonly notWritten: string[];
  constructor(path: string, reason: string, written: string[], notWritten: string[]) {
    const some = (paths: string[]) => paths.length <= 6 ? paths.join(", ") : `${paths.slice(0, 6).join(", ")} and ${paths.length - 6} more`;
    const modules = written.some(path => WRITE_PASS(path) === 1);
    const advice = modules && notWritten.includes("bot.ts")
      ? "The modules' files are there but bot.ts doesn't compose them yet. Call use_template again with the same templates; if it says the modules are already there, add them to bot.ts by hand."
      : modules && notWritten.join() === "NOTES.md"
        ? "The modules' files are there, but NOTES.md doesn't list them yet: add them to its ## Modules section by hand."
        : "Call use_template again with the same templates: it writes what is missing.";
    super([
      `Writing the draft stopped at ${path}: ${reason.replace(/\.$/, "")}.`,
      written.length ? `Written: ${some(written)}.` : "Nothing was written.",
      `Not written: ${some(notWritten)}.`,
      advice,
    ].join(" "));
    this.path = path;
    this.written = written;
    this.notWritten = notWritten;
  }
}

export interface Draft {
  /** Every file that can be part of the bot (sources and notes), by path. */
  files: Record<string, string>;
  /** What stops the files from being the bot's: too many, too large, not text. */
  problems: Array<{ file?: string; message: string }>;
  /** Files that cannot be part of a bot (their path or kind), left out. */
  ignored: string[];
  /** Current CamelFS HEAD commit SHA. */
  commit?: string;
}

/** A draft as a CamelFS repo's read-all files have it: what can be the bot's, and what can't. */
export function draftOfRepo(read: CamelFsReadAllFile[], commit?: string): Draft {
  const files: Record<string, string> = {};
  const problems: Draft["problems"] = [];
  const ignored: string[] = [];
  for (const file of read) {
    const path = file.path.replace(/^\/+/, "");
    try { filePath(path); } catch { ignored.push(path); continue; }
    if (file.binary || file.content === null) problems.push({ file: path, message: "Not UTF-8 text" });
    else files[path] = file.content;
  }
  if (Object.keys(files).length > BUNDLE_LIMITS.files) {
    return { files: {}, problems: [...problems, { message: `A bot has at most ${BUNDLE_LIMITS.files} files` }], ignored, ...(commit ? { commit } : {}) };
  }
  return { files, problems, ignored, ...(commit ? { commit } : {}) };
}

/** Reads before provisioning must match the first commit, including when releasing the starter. */
function starterFiles(): Record<string, string> {
  return { "NOTES.md": "# Notes\n", [ENTRY]: TEMPLATE };
}

/**
 * Each bot's source repository: backed by a dedicated CamelRun v2 CamelFS repo (`app_bots.repo_id`) in a simplified
 * 2-state model (`HEAD` + `live` commit SHA in `bot_versions.commit_sha`). Preview, check, code viewing, and release
 * all read directly from `HEAD`.
 */
export class Drafts {
  private readonly db: Db;
  private readonly keyOf: (bot: string) => string;
  private readonly v2: CamelFsRepoClient;

  constructor(db: Db, keyOf: (bot: string) => string, v2: CamelFsRepoConfig) {
    this.db = db;
    this.keyOf = keyOf;
    this.v2 = new CamelFsRepoClient(v2);
  }

  get repoClient(): CamelFsRepoClient {
    return this.v2;
  }

  /** The bot's CamelFS repo ID if provisioned, else null. */
  async repoIdOf(bot: string): Promise<string | null> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null }>("select repo_id from app_bots where bot = $1", [bot]);
    return row?.repo_id ?? null;
  }

  /**
   * Ensure the bot has a dedicated CamelFS repository, seeding bot.ts and NOTES.md on first use.
   * Safe under concurrent callers: the first UPDATE to set `repo_id` wins, and any losing repo is cleaned up.
   */
  async ensureRepo(bot: string): Promise<string> {
    const existing = await this.repoIdOf(bot);
    if (existing) return existing;
    const created = await reach(() => this.v2.createRepo(this.keyOf(bot)));
    await reach(() => this.v2.write(created.repoId, {
      puts: Object.entries(starterFiles()).map(([path, content]) => ({ path, content })),
      message: "Initial bot template",
    }));
    const { rows } = await this.db.query<{ repo_id: string }>(`
      update app_bots
      set repo_id = coalesce(repo_id, $2)
      where bot = $1 returning repo_id`, [bot, created.repoId]);
    if (!rows[0]) {
      await this.v2.deleteRepo(created.repoId).catch(() => {});
      throw new Error(`No bot ${bot}`);
    }
    if (rows[0].repo_id !== created.repoId) {
      await this.v2.deleteRepo(created.repoId).catch(() => {});
    }
    return rows[0].repo_id;
  }

  /** Current HEAD commit SHA of `repoId`. */
  async headCommitOfRepo(repoId: string, signal?: AbortSignal): Promise<string> {
    return reach(() => this.v2.headCommit(repoId, signal));
  }

  /** Draft paths aren't in Postgres. List names only, without provisioning an empty draft. */
  async dashboardFiles(repo: string | null) {
    const isPage = (path: string) => pageIdOf(path.replace(/^\/+/, "")) !== null;
    if (repo) {
      const listed = await reach(() => this.v2.ls(repo, { glob: "ui/*.tsx" }, AbortSignal.timeout(5_000)));
      return { hasPage: listed.entries.some(entry => entry.type === "file" && isPage(entry.path)), commit: listed.commit };
    }
    return { hasPage: false, commit: null };
  }

  /** Current HEAD commit SHA of the bot's CamelFS repo, or null if the bot has no repo yet. */
  async headCommit(bot: string, signal?: AbortSignal): Promise<string | null> {
    const repoId = await this.repoIdOf(bot);
    if (!repoId) return null;
    return this.headCommitOfRepo(repoId, signal);
  }

  /** Fetch the bot's CamelFS repo metadata (including refs with commit + tree hashes), or null if no repo yet. */
  async getRepo(bot: string, signal?: AbortSignal): Promise<CamelFsRepoRecord | null> {
    const repoId = await this.repoIdOf(bot);
    if (!repoId) return null;
    return reach(() => this.v2.getRepo(repoId, signal));
  }

  /**
   * Best-effort Git ref tagging on release / rollback: sets `refs/camel/v/<version>` and (by default)
   * `refs/camel/live` to `commit`.
   */
  async tagRelease(bot: string, version: number, commit: string | null | undefined, opts?: { updateLive?: boolean }): Promise<void> {
    if (!commit || commit.startsWith("snap_")) return;
    const repoId = await this.repoIdOf(bot);
    if (!repoId) return;
    const tags = [versionRef(version), ...(opts?.updateLive === false ? [] : [LIVE_REF])];
    for (const ref of tags) {
      try {
        await this.v2.updateRef(repoId, { ref, commit });
      } catch (error) {
        console.error(JSON.stringify({ type: "camelfs_tag_ref_failed", bot, repoId, ref, version, error: (error as Error).message.slice(0, 200) }));
      }
    }
  }

  /**
   * Compare-and-swap fast-forward of `refs/heads/main` from `expectedCommit` to `commit`.
   * Returns `true` when `main` was untouched (`== expectedCommit`) and advanced cleanly, or `false` on
   * CAS conflict (user has draft edits on `main`, which are never clobbered) or missing repo.
   */
  async fastForwardMain(bot: string, commit: string | null | undefined, expectedCommit: string | null | undefined): Promise<boolean> {
    if (!commit || !expectedCommit || commit.startsWith("snap_") || expectedCommit.startsWith("snap_")) return false;
    if (commit === expectedCommit) return true;
    const repoId = await this.repoIdOf(bot);
    if (!repoId) return false;
    try {
      await reach(() => this.v2.updateRef(repoId, { ref: MAIN_REF, commit, expectedCommit }));
      return true;
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 409) return false;
      console.error(JSON.stringify({ type: "camelfs_fast_forward_failed", bot, repoId, error: (error as Error).message.slice(0, 200) }));
      return false;
    }
  }

  /**
   * O(1) tree-hash + non-`.md` code-hash dirty check between `refs/heads/main` and `baselineCommit`.
   */
  async repoCodeChanged(repoId: string, baselineCommit: string, signal?: AbortSignal): Promise<boolean> {
    const repo = await reach(() => this.v2.getRepo(repoId, signal));
    const headRef = repo.refs?.find(r => r.name === repo.defaultRef)
      ?? repo.refs?.find(r => r.name === MAIN_REF)
      ?? repo.refs?.[0];
    const headCommit = headRef?.commit || repo.commit;
    const headTree = headRef?.tree || repo.tree;
    if (headCommit === baselineCommit) return false;
    const liveRef = repo.refs?.find(r => r.name === LIVE_REF && r.commit === baselineCommit)
      ?? repo.refs?.find(r => r.commit === baselineCommit);
    if (headTree && liveRef?.tree && headTree === liveRef.tree) return false;

    const [headLs, baseLs] = await Promise.all([
      reach(() => this.v2.ls(repoId, { recursive: true }, signal)),
      reach(() => this.v2.ls(repoId, { at: baselineCommit, recursive: true }, signal)),
    ]);
    const codeHashes = (res: CamelFsLsResponse): Map<string, string> => {
      const out = new Map<string, string>();
      for (const entry of res.entries) {
        if (entry.type !== "file") continue;
        const p = entry.path.replace(/^\/+/, "");
        if (p.endsWith(".md")) continue;
        try { filePath(p); out.set(p, entry.hash); } catch {}
      }
      return out;
    };
    const headHashes = codeHashes(headLs);
    const baseHashes = codeHashes(baseLs);
    if (headHashes.size !== baseHashes.size) return true;
    for (const [p, hash] of headHashes) {
      if (baseHashes.get(p) !== hash) return true;
    }
    return false;
  }

  /** Diff two refs/commits in the bot's CamelFS repository via `GET /v2/repos/:repoId/diff`. */
  async diffRepo(repoId: string, opts: CamelFsDiffOptions, signal?: AbortSignal): Promise<CamelFsDiffResponse> {
    return reach(() => this.v2.diff(repoId, opts, signal));
  }

  /** Zero-blob file listing (`path` + `size`) for the bot's current HEAD (or template if no repo yet). */
  async listFiles(bot: string): Promise<Array<{ path: string; size: number }>> {
    const repoId = await this.repoIdOf(bot);
    if (!repoId) return Object.entries(starterFiles()).map(([path, content]) => ({ path, size: Buffer.byteLength(content) }));
    const ls = await reach(() => this.v2.ls(repoId, { recursive: true }));
    const entries: Array<{ path: string; size: number }> = [];
    for (const entry of ls.entries) {
      if (entry.type !== "file") continue;
      const p = entry.path.replace(/^\/+/, "");
      try { filePath(p); entries.push({ path: p, size: entry.size }); } catch {}
    }
    return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** Zero-blob file listing (`path` + `size`) for a released version; null if version or sources are missing. */
  async versionFileEntries(bot: string, version: number): Promise<Array<{ path: string; size: number }> | null> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; commit_sha: string | null; snapshot: string | null }>(
      "select b.repo_id, v.commit_sha, v.snapshot from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = $2", [bot, version]);
    if (!row) return null;
    const ref = row.commit_sha && !row.commit_sha.startsWith("snap_")
      ? row.commit_sha
      : row.snapshot && !row.snapshot.startsWith("snap_")
        ? row.snapshot
        : null;
    if (!row.repo_id || !ref) return null;
    try {
      const ls = await reach(() => this.v2.ls(row.repo_id!, { at: ref, recursive: true }));
      const entries: Array<{ path: string; size: number }> = [];
      for (const entry of ls.entries) {
        if (entry.type !== "file") continue;
        const p = entry.path.replace(/^\/+/, "");
        try { filePath(p); entries.push({ path: p, size: entry.size }); } catch {}
      }
      return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 404 || status === 410 || (error instanceof Error && /not found in lineage/i.test(error.message))) {
        return null;
      }
      throw error;
    }
  }

  /** Single-file read for a released version (safe for ancient rows with `commit_sha IS NULL`). */
  async readVersionFile(bot: string, version: number, path: string): Promise<
    { found: true; content: string } | { found: false; reason: "no_version" | "no_source" | "no_file" }
  > {
    const clean = filePath(path);
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; commit_sha: string | null; snapshot: string | null }>(
      "select b.repo_id, v.commit_sha, v.snapshot from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = $2", [bot, version]);
    if (!row) return { found: false, reason: "no_version" };
    const ref = row.commit_sha && !row.commit_sha.startsWith("snap_")
      ? row.commit_sha
      : row.snapshot && !row.snapshot.startsWith("snap_")
        ? row.snapshot
        : null;
    if (!row.repo_id || !ref) return { found: false, reason: "no_source" };
    try {
      const res = await reach(() => this.v2.readFile(row.repo_id!, clean, { at: ref }));
      if (res.binary || res.content === null) throw new Error(`${clean} is not UTF-8 text`);
      return { found: true, content: res.content };
    } catch (error) {
      const status = (error as { status?: number }).status;
      const msg = error instanceof Error ? error.message : "";
      if (status === 410 || /not found in lineage|unknown commit|unknown ref/i.test(msg)) {
        return { found: false, reason: "no_source" };
      }
      if (status === 404) return { found: false, reason: "no_file" };
      throw error;
    }
  }

  /**
   * The bot's current code (HEAD in CamelFS): what the web app shows, previews run, checks validate, and releases publish.
   */
  async saved(bot: string): Promise<{ files: Record<string, string>; snapshot: string | null; commit?: string | null }> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null }>(
      "select repo_id from app_bots where bot = $1", [bot]);
    if (!row?.repo_id) return { files: starterFiles(), snapshot: null, commit: null };
    const read = await reach(() => this.v2.readAll(row.repo_id!));
    return { files: draftOfRepo(read.files, read.commit).files, snapshot: read.commit, commit: read.commit };
  }

  /** A version's sources, from its immutable CamelFS commit SHA; null if not recorded. */
  async version(bot: string, version: number): Promise<Record<string, string> | null> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; commit_sha: string | null; snapshot: string | null }>(
      "select b.repo_id, v.commit_sha, v.snapshot from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = $2", [bot, version]);
    if (!row) return null;
    const ref = row.commit_sha && !row.commit_sha.startsWith("snap_")
      ? row.commit_sha
      : row.snapshot && !row.snapshot.startsWith("snap_")
        ? row.snapshot
        : null;
    if (!row.repo_id || !ref) return null;
    try {
      const read = await reach(() => this.v2.readAll(row.repo_id!, { at: ref }));
      return draftOfRepo(read.files, read.commit).files;
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 404 || status === 410 || (error instanceof Error && /not found in lineage/i.test(error.message))) {
        return null;
      }
      throw error;
    }
  }

  /** Whether current HEAD matches a released version's files. */
  async savedMatchesVersion(bot: string, version: number): Promise<boolean> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; commit_sha: string | null; snapshot: string | null }>(`
      select b.repo_id, v.commit_sha, v.snapshot
      from app_bots b join bot_versions v using (bot) where b.bot = $1 and v.version = $2`, [bot, version]);
    if (!row) return false;
    const ref = row.commit_sha && !row.commit_sha.startsWith("snap_")
      ? row.commit_sha
      : row.snapshot && !row.snapshot.startsWith("snap_")
        ? row.snapshot
        : null;
    if (!row.repo_id || !ref) return false;
    const [head, released] = await Promise.all([
      reach(() => this.v2.ls(row.repo_id!, { recursive: true })),
      reach(() => this.v2.ls(row.repo_id!, { at: ref, recursive: true })),
    ]);
    if (head.commit === ref) return true;
    const toMap = (res: CamelFsLsResponse) => Object.fromEntries(
      res.entries.filter(e => e.type === "file").map(e => [e.path.replace(/^\/+/, ""), e.hash]),
    );
    return isDeepStrictEqual(toMap(head), toMap(released));
  }

  /** Each version's paths, for the versions given that have recorded sources; failed listings are left out. */
  async versionPaths(bot: string, versions: number[]): Promise<Map<number, string[]>> {
    const { rows } = await this.db.query<{ version: number; commit_sha: string | null; repo_id: string | null; snapshot: string | null }>(`
      select v.version, v.commit_sha, b.repo_id, v.snapshot
      from bot_versions v join app_bots b using (bot)
      where v.bot = $1 and v.version = any($2) and (v.commit_sha is not null or v.snapshot is not null)`, [bot, versions]);
    const listed = await Promise.all(rows.map(async row => {
      try {
        const ref = row.commit_sha && !row.commit_sha.startsWith("snap_")
          ? row.commit_sha
          : row.snapshot && !row.snapshot.startsWith("snap_")
            ? row.snapshot
            : null;
        if (!row.repo_id || !ref) return null;
        const ls = await reach(() => this.v2.ls(row.repo_id!, { at: ref, recursive: true }));
        const paths: string[] = [];
        for (const entry of ls.entries) {
          if (entry.type !== "file") continue;
          const p = entry.path.replace(/^\/+/, "");
          try { filePath(p); paths.push(p); } catch {}
        }
        return [row.version, paths.sort()] as const;
      } catch {
        return null;
      }
    }));
    return new Map(listed.filter(entry => entry !== null));
  }

  /**
   * Pin/resolve the immutable commit SHA for a release in CamelFS:
   *  - Releasing HEAD directly returns that HEAD commit SHA (ensuring the repo exists if template-only).
   *  - Releasing off-HEAD explicit sources writes onto a temporary side ref, tags `refs/camel/v/<version>`,
   *    cleans up the temp ref, and (unless `deferFastForward`) fast-forwards `refs/heads/main` ONLY via CAS
   *    so user draft edits on `main` are never clobbered.
   */
  async pinRelease(
    bot: string,
    version: number,
    files: Record<string, string>,
    savedSnapshot?: string | null | { baseSnapshot: string; removed?: readonly string[]; deferFastForward?: boolean },
  ): Promise<string> {
    const repoId = await this.ensureRepo(bot);
    if (typeof savedSnapshot === "string" && !savedSnapshot.startsWith("snap_")) {
      return savedSnapshot;
    }
    const baseOpt = typeof savedSnapshot === "object" && savedSnapshot !== null ? savedSnapshot : undefined;
    const baseAt = baseOpt?.baseSnapshot && !baseOpt.baseSnapshot.startsWith("snap_") ? baseOpt.baseSnapshot : undefined;

    if (baseAt) {
      const sideRef = `refs/camel/tmp/release-${randomUUID()}`;
      await reach(() => this.v2.updateRef(repoId, { ref: sideRef, commit: baseAt }));
      let releaseCommit: string;
      try {
        const baseLs = await reach(() => this.v2.ls(repoId, { at: baseAt, recursive: true }));
        const basePaths = new Set(baseLs.entries.filter(e => e.type === "file").map(e => e.path.replace(/^\/+/, "")));
        const deletes = [...new Set((baseOpt?.removed ?? []).map(p => p.replace(/^\/+/, "")))].filter(p => basePaths.has(p));
        const puts = Object.entries(files).map(([path, content]) => ({ path, content }));
        const written = await reach(() => this.v2.write(repoId, {
          ref: sideRef,
          expectedCommit: baseAt,
          puts,
          ...(deletes.length ? { deletes } : {}),
          message: `Release v${version}`,
        }));
        releaseCommit = written.commit;
        await this.v2.updateRef(repoId, { ref: versionRef(version), commit: releaseCommit }).catch(() => {});
      } finally {
        await this.v2.updateRef(repoId, { ref: sideRef, delete: true }).catch(() => {});
      }
      if (!baseOpt?.deferFastForward) {
        await this.fastForwardMain(bot, releaseCommit, baseAt);
      }
      return releaseCommit;
    }

    const head = await reach(() => this.v2.readAll(repoId));
    const headFiles = draftOfRepo(head.files, head.commit).files;
    if (isDeepStrictEqual(headFiles, files)) {
      return head.commit;
    }
    const sideRef = `refs/camel/tmp/release-${randomUUID()}`;
    await reach(() => this.v2.updateRef(repoId, { ref: sideRef, commit: head.commit }));
    let releaseCommit: string;
    try {
      const headBotPaths = head.files.map(f => f.path.replace(/^\/+/, "")).filter(p => {
        try { filePath(p); return true; } catch { return false; }
      });
      const deletes = headBotPaths.filter(p => !(p in files));
      const puts = Object.entries(files).map(([path, content]) => ({ path, content }));
      const written = await reach(() => this.v2.write(repoId, {
        ref: sideRef,
        expectedCommit: head.commit,
        puts,
        ...(deletes.length ? { deletes } : {}),
        message: `Release v${version}`,
      }));
      releaseCommit = written.commit;
      await this.v2.updateRef(repoId, { ref: versionRef(version), commit: releaseCommit }).catch(() => {});
    } finally {
      await this.v2.updateRef(repoId, { ref: sideRef, delete: true }).catch(() => {});
    }
    await this.fastForwardMain(bot, releaseCommit, head.commit);
    return releaseCommit;
  }

  /** Pin once across version allocation retries. */
  async withReleaseSnapshot<T>(
    bot: string,
    files: Record<string, string>,
    savedSnapshot: string | null | { baseSnapshot: string; removed?: readonly string[]; deferFastForward?: boolean } | undefined,
    work: (pin: (version: number) => Promise<string>) => Promise<T>,
  ): Promise<T> {
    let commit: string | undefined;
    return work(async version => {
      commit ??= await this.pinRelease(bot, version, files, savedSnapshot);
      return commit;
    });
  }

  /**
   * Make the repo HEAD match a version's commit (a rollback or draft reset).
   */
  async restoreRepo(
    bot: string,
    targetRef: string,
    opts?: { ref?: string; expectedCommit?: string; message?: string; author?: string },
  ): Promise<{ seq: number; commit?: string }> {
    const repoId = await this.ensureRepo(bot);
    const restored = await reach(() => this.v2.restore(repoId, {
      targetCommit: targetRef,
      message: opts?.message ?? "Rollback restore",
      ...(opts?.ref ? { ref: opts.ref } : {}),
      ...(opts?.expectedCommit ? { expectedCommit: opts.expectedCommit } : {}),
      ...(opts?.author ? { author: opts.author } : {}),
    }));
    return { seq: 0, commit: restored.commit };
  }

  /** Restore returning the sequence number (0 for CamelFS repos). */
  async restore(bot: string, targetRef: string): Promise<number> {
    return (await this.restoreRepo(bot, targetRef)).seq;
  }

  /** Bring an earlier version's code back into HEAD (CamelFS keeps full commit history automatically). */
  async bringBack(bot: string, version: number, targetRef: string) {
    const repoId = await this.ensureRepo(bot);
    await reach(() => this.v2.restore(repoId, { targetCommit: targetRef, message: `Bring back v${version}` }));
  }

  /**
   * A scratch copy of `files` for a self-healing attempt (src/ops/healer.ts): zero-copy CamelFS fork of the
   * bot's repo when available (writing only any file delta), or a fresh repo otherwise — never the bot's live repo.
   */
  async scratch(
    bot: string,
    attempt: string,
    files: Record<string, string>,
    opts?: { version?: number; atCommit?: string },
  ): Promise<{ id: string; files(): Promise<Record<string, string>>; remove(): Promise<void> }> {
    const scratchName = `heal-${this.keyOf(bot)}-${attempt}`;
    const { rows: [row] } = opts?.version !== undefined
      ? await this.db.query<{ repo_id: string | null; commit_sha: string | null }>(
          "select b.repo_id, v.commit_sha from app_bots b left join bot_versions v on v.bot = b.bot and v.version = $2 where b.bot = $1",
          [bot, opts.version],
        )
      : await this.db.query<{ repo_id: string | null; commit_sha: string | null }>(
          "select b.repo_id, v.commit_sha from app_bots b left join bot_releases r using (bot) left join bot_versions v on v.bot = r.bot and v.version = r.version where b.bot = $1",
          [bot],
        );
    let scratchRepoId: string;
    if (row?.repo_id) {
      const atCommit = opts?.atCommit ?? (row.commit_sha && !row.commit_sha.startsWith("snap_") ? row.commit_sha : undefined);
      const forked = await reach(() => this.v2.fork(row.repo_id!, {
        name: scratchName,
        ...(atCommit ? { atCommit } : {}),
      }));
      scratchRepoId = forked.repoId;
      const ls = await reach(() => this.v2.ls(scratchRepoId, { recursive: true }));
      const existingHashes = new Map<string, string>();
      for (const entry of ls.entries) {
        if (entry.type !== "file") continue;
        const p = entry.path.replace(/^\/+/, "");
        try { filePath(p); existingHashes.set(p, entry.hash); } catch {}
      }
      const puts: Array<{ path: string; content: string }> = [];
      for (const [path, content] of Object.entries(files)) {
        const hash = createHash("sha256").update(content).digest("hex");
        if (existingHashes.get(path) !== hash) puts.push({ path, content });
      }
      const deletes = [...existingHashes.keys()].filter(path => !(path in files));
      if (puts.length || deletes.length) {
        await reach(() => this.v2.write(scratchRepoId, {
          ...(puts.length ? { puts } : {}),
          ...(deletes.length ? { deletes } : {}),
          message: `Heal scratch ${attempt}`,
        }));
      }
    } else {
      const created = await reach(() => this.v2.createRepo(scratchName));
      scratchRepoId = created.repoId;
      const puts = Object.entries(files).map(([path, content]) => ({ path, content }));
      if (puts.length) {
        await reach(() => this.v2.write(scratchRepoId, { puts, message: `Heal scratch ${attempt}` }));
      }
    }
    return {
      id: scratchRepoId,
      files: async () => draftOfRepo((await reach(() => this.v2.readAll(scratchRepoId))).files).files,
      remove: async () => {
        await this.v2.deleteRepo(scratchRepoId).catch((error: { status?: number }) => { if (error.status !== 404) throw error; });
      },
    };
  }

  /** The draft as `read` has it, and its CamelFS commit SHA. */
  async readVersions(bot: string): Promise<{ draft: Draft; versions: Record<string, number>; commit?: string }> {
    const repoId = await this.ensureRepo(bot);
    const read = await reach(() => this.v2.readAll(repoId));
    const draft = draftOfRepo(read.files, read.commit);
    return { draft, versions: Object.fromEntries(read.files.map(file => [file.path.replace(/^\/+/, ""), 1])), commit: read.commit };
  }

  /** Read a single file from the bot's CamelFS repo (or template if no repo yet; null if missing). */
  async readFile(bot: string, path: string): Promise<{ content: string; commit: string; size: number } | null> {
    const clean = filePath(path);
    const repoId = await this.repoIdOf(bot);
    if (!repoId) {
      const content = starterFiles()[clean];
      return content === undefined ? null : { content, commit: "", size: Buffer.byteLength(content) };
    }
    try {
      const res = await reach(() => this.v2.readFile(repoId, clean));
      if (res.binary || res.content === null) throw new Error(`${clean} is not UTF-8 text`);
      return { content: res.content, commit: res.commit, size: res.size };
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  }

  /** Write files into the bot's CamelFS repo (atomic single commit). */
  async write(
    bot: string,
    files: ReadonlyArray<{ path: string; content: string; version?: number }>,
    opts?: { expectedCommit?: string; message?: string },
  ): Promise<{ written: string[]; changed: string[]; commit?: string }> {
    for (const file of files) filePath(file.path);
    if (!files.length) return { written: [], changed: [] };
    const repoId = await this.ensureRepo(bot);
    try {
      const out = await reach(() => this.v2.write(repoId, {
        ...(opts?.expectedCommit ? { expectedCommit: opts.expectedCommit } : {}),
        puts: files.map(file => ({ path: file.path, content: file.content })),
        message: opts?.message ?? "Update bot files",
      }));
      return { written: files.map(file => file.path).sort(), changed: [], commit: out.commit };
    } catch (error) {
      if ((error as { status?: number }).status === 409) {
        return { written: [], changed: files.map(file => file.path).sort() };
      }
      throw new DraftWriteError(files[0]!.path, (error as Error).message, [], files.map(file => file.path).sort());
    }
  }

  /** The bot's current HEAD files, read at once. */
  async read(bot: string): Promise<Draft> {
    const repoId = await this.ensureRepo(bot);
    try {
      const read = await reach(() => this.v2.readAll(repoId));
      return draftOfRepo(read.files, read.commit);
    } catch (error) {
      if ((error as { status?: number }).status !== 413) throw error;
      return { files: {}, problems: [{ message: `The bot repo is too large to read (${(error as Error).message}): keep only the bot's files in the repository` }], ignored: [] };
    }
  }

  /**
   * What a builder sees as it opens the bot: the first `limits.files` paths, how many more there are,
   * and the start of NOTES.md (`limits.notesBytes` at most). Ensures the repo exists on first open.
   */
  async glance(bot: string, limits: { files: number; notesBytes: number }): Promise<{ files: string[]; moreFiles?: number; notes: string | null }> {
    const repoId = await this.ensureRepo(bot);
    const listed = await reach(() => this.v2.ls(repoId, { recursive: true }));
    const fileEntries = listed.entries.filter(entry => entry.type === "file");
    const files = fileEntries.map(entry => entry.path.replace(/^\/+/, "")).sort();
    const notesEntry = fileEntries.find(entry => entry.path.replace(/^\/+/, "") === "NOTES.md");
    let notes: string | null = null;
    if (notesEntry) {
      const cut = notesEntry.size > limits.notesBytes;
      const read = await reach(() => this.v2.readFile(repoId, "NOTES.md", cut ? { at: listed.commit, offset: 0, limit: limits.notesBytes } : { at: listed.commit }));
      notes = (read.content ?? (read.base64 ? Buffer.from(read.base64, "base64").toString("utf8") : "")).replace(/\uFFFD+$/, "");
      if (cut) notes += "\n… (cut here: read NOTES.md for the rest)";
    }
    return { files: files.slice(0, limits.files), ...(files.length > limits.files ? { moreFiles: files.length - limits.files } : {}), notes };
  }

  /**
   * Whether HEAD has unreleased code changes compared to the live release.
   */
  async unsaved(bot: string): Promise<boolean> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; commit_sha: string | null; saved_snapshot: string | null }>(`
      select b.repo_id, v.commit_sha, b.saved_snapshot
      from app_bots b left join bot_releases r using (bot) left join bot_versions v on v.bot = r.bot and v.version = r.version
      where b.bot = $1`, [bot]);
    if (!row?.repo_id) return false;
    const baseline = row.commit_sha && !row.commit_sha.startsWith("snap_")
      ? row.commit_sha
      : row.saved_snapshot && !row.saved_snapshot.startsWith("snap_")
        ? row.saved_snapshot
        : null;
    return baseline !== null ? this.repoCodeChanged(row.repo_id, baseline) : false;
  }

  /** Remove one file from the bot's repo. */
  async removeFile(bot: string, path: string): Promise<boolean> {
    const clean = filePath(path);
    const repoId = await this.ensureRepo(bot);
    await reach(() => this.v2.write(repoId, { deletes: [clean], message: `Delete ${clean}` }));
    return true;
  }

  /** Delete the bot's CamelFS repo. */
  async remove(bot: string) {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null }>(
      "select repo_id from app_bots where bot = $1", [bot]);
    if (row?.repo_id) {
      await this.v2.deleteRepo(row.repo_id).catch((error: { status?: number }) => { if (error.status !== 404) throw error; });
    }
  }
}
