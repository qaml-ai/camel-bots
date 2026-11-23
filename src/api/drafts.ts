import { Project, type AgentRuntime, type ProjectFile, type VolumeHandle } from "@camelai/run";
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
 * A snapshot made from `files` (legacy camelRun volumes), pinned and labelled when asked.
 */
function withFiles(name: string, files: Record<string, string | Uint8Array>, options: { pinned?: boolean; labels?: Record<string, string> }) {
  return { name, files: Object.fromEntries(Object.entries(files).map(([path, content]) => [`/${path}`, content])), ...options };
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

/** Where a legacy v1 builder agent sees the draft of the bot it works on (its open bot). */
export const DRAFT_MOUNT = "/bot";
/** camelRun's routes for an agent's mounts: the SDK's runtime, or calls of one's own (Builder's, under its lock). */
export type MountsApi = Pick<AgentRuntime, "mounts" | "setMounts">;

export async function mountDraft(runtime: MountsApi, agentId: string, volume: { id: string }, { replace = true, mode = "rw" }: { replace?: boolean; mode?: "rw" | "ro" } = {}): Promise<boolean> {
  const mounts = await runtime.mounts(agentId);
  const current = mounts.find(mount => mount.path === DRAFT_MOUNT);
  if (current && (current.volumeId === volume.id ? (current.mode ?? "rw") === mode : !replace)) return false;
  await runtime.setMounts(agentId, [{ volumeId: volume.id, path: DRAFT_MOUNT, mode }, ...mounts.filter(mount => mount.path !== DRAFT_MOUNT)]);
  return true;
}

export async function unmountDraft(runtime: MountsApi, agentId: string, volumeId: string): Promise<boolean> {
  const mounts = await runtime.mounts(agentId);
  if (!mounts.some(mount => mount.path === DRAFT_MOUNT && mount.volumeId === volumeId)) return false;
  await runtime.setMounts(agentId, mounts.filter(mount => mount.path !== DRAFT_MOUNT));
  return true;
}

export async function mountedDraft(runtime: MountsApi, agentId: string): Promise<string | null> {
  return (await runtime.mounts(agentId)).find(mount => mount.path === DRAFT_MOUNT)?.volumeId ?? null;
}

async function listAll(volume: VolumeHandle, prefix?: string): Promise<Array<{ path: string; size: number }>> {
  const listed: Array<{ path: string; size: number }> = [];
  let after: string | undefined;
  do {
    const page = await volume.list({ prefix, after });
    listed.push(...page.files);
    after = page.next;
  } while (after);
  return listed;
}

const BEFORE_RESTORE = "before-restore:";
const RESTORE_KEEP = 5;
const WRITES_AT_ONCE = 8;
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
  /** Current CamelFS HEAD commit SHA when backed by a v2 repo. */
  commit?: string;
}

/** A draft as a project's files have it (read at one seq, or a snapshot's): what can be the bot's, and what can't. */
export function draftOf(read: ProjectFile[]): Draft {
  const files: Record<string, string> = {};
  const problems: Draft["problems"] = [];
  const ignored: string[] = [];
  for (const file of read) {
    const path = file.path.replace(/^\//, "");
    try { filePath(path); } catch { ignored.push(path); continue; }
    if (file.text === undefined) problems.push({ file: path, message: "Not UTF-8 text" });
    else files[path] = file.text;
  }
  if (Object.keys(files).length > BUNDLE_LIMITS.files) return { files: {}, problems: [...problems, { message: `A bot has at most ${BUNDLE_LIMITS.files} files` }], ignored };
  return { files, problems, ignored };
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

/** A bot's draft as a legacy camelRun project, with the bot it is, and who saves it. */
export class DraftProject extends Project {
  readonly bot: { id: string; name: string };
  readonly by: string | undefined;
  constructor(volume: VolumeHandle, bot: { id: string; name: string }, by?: string) { super(volume); this.bot = bot; this.by = by; }
}

/**
 * Each bot's source repository: backed by a dedicated CamelRun v2 CamelFS repo (`app_bots.repo_id`) in a simplified
 * 2-state model (`HEAD` + `live` commit SHA in `bot_versions.commit_sha`), eliminating the intermediate `saved` staging
 * layer. Preview, check, code viewing, and release all read directly from `HEAD`.
 *
 * When `v2` is not configured (or a legacy row has `draft_volume` without `repo_id` yet), legacy volume operations
 * remain available so un-backfilled data and legacy tests keep working cleanly.
 */
export class Drafts {
  private readonly db: Db;
  private readonly runtime: AgentRuntime;
  private readonly keyOf: (bot: string) => string;
  private readonly v2?: CamelFsRepoClient;

  constructor(db: Db, runtime: AgentRuntime, keyOf: (bot: string) => string, v2?: CamelFsRepoConfig) {
    this.db = db;
    this.runtime = runtime;
    this.keyOf = keyOf;
    if (v2) this.v2 = new CamelFsRepoClient(v2);
  }

  get hasV2(): boolean {
    return !!this.v2;
  }

  get repoClient(): CamelFsRepoClient | undefined {
    return this.v2;
  }

  /** The bot's CamelFS repo ID if provisioned, else null. */
  async repoIdOf(bot: string): Promise<string | null> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null }>("select repo_id from app_bots where bot = $1", [bot]);
    return row?.repo_id ?? null;
  }

  /**
   * Ensure the bot has a dedicated CamelFS repository, creating and seeding it with `TEMPLATE` on first use.
   * Safe under concurrent callers: the first UPDATE to set `repo_id` wins, and any losing repo is cleaned up.
   */
  async ensureRepo(bot: string): Promise<string> {
    if (!this.v2) throw new ApiError(503, "source_unavailable", "CamelFS repository backend is not configured.");
    const existing = await this.repoIdOf(bot);
    if (existing) return existing;
    const created = await reach(() => this.v2!.createRepo(this.keyOf(bot)));
    const seeded = await reach(() => this.v2!.write(created.repoId, {
      puts: [{ path: ENTRY, content: TEMPLATE }],
      message: "Initial bot template",
    }));
    const hash = sourceHash({ [ENTRY]: TEMPLATE });
    const { rows } = await this.db.query<{ repo_id: string }>(`
      update app_bots
      set repo_id = coalesce(repo_id, $2),
          saved_snapshot = coalesce(saved_snapshot, $3),
          saved_hash = coalesce(saved_hash, $4)
      where bot = $1 returning repo_id`, [bot, created.repoId, seeded.commit, hash]);
    if (!rows[0]) {
      await this.v2.deleteRepo(created.repoId).catch(() => {});
      throw new Error(`No bot ${bot}`);
    }
    if (rows[0].repo_id !== created.repoId) {
      await this.v2.deleteRepo(created.repoId).catch(() => {});
    }
    return rows[0].repo_id;
  }

  /** Current HEAD commit SHA of `repoId`, or null if unavailable. */
  async headCommitOfRepo(repoId: string, signal?: AbortSignal): Promise<string> {
    if (!this.v2) throw new ApiError(503, "source_unavailable", "CamelFS repository backend is not configured.");
    return reach(() => this.v2!.headCommit(repoId, signal));
  }

  /** Draft paths aren't in Postgres. List names only, without provisioning an empty draft. */
  async dashboardFiles(repo: string | null, volume: string | null) {
    const isPage = (path: string) => pageIdOf(path.replace(/^\/+/, "")) !== null;
    if (this.v2 && repo) {
      const listed = await reach(() => this.v2!.ls(repo, { glob: "ui/*.tsx" }, AbortSignal.timeout(5_000)));
      return { hasPage: listed.entries.some(entry => entry.type === "file" && isPage(entry.path)), commit: listed.commit };
    }
    const files = volume && !this.v2 ? await reach(() => listAll(this.runtime.volume(volume), "/ui")) : [];
    return { hasPage: files.some(file => isPage(file.path)), commit: null };
  }

  /** Current HEAD commit SHA of the bot's CamelFS repo, or null if the bot has no repo yet. */
  async headCommit(bot: string, signal?: AbortSignal): Promise<string | null> {
    if (!this.v2) return null;
    const repoId = await this.repoIdOf(bot);
    if (!repoId) return null;
    return this.headCommitOfRepo(repoId, signal);
  }

  /** Fetch the bot's CamelFS repo metadata (including refs with commit + tree hashes), or null if no repo yet. */
  async getRepo(bot: string, signal?: AbortSignal): Promise<CamelFsRepoRecord | null> {
    if (!this.v2) return null;
    const repoId = await this.repoIdOf(bot);
    if (!repoId) return null;
    return reach(() => this.v2!.getRepo(repoId, signal));
  }

  /**
   * Best-effort Git ref tagging on release / rollback: sets `refs/camel/v/<version>` and (by default)
   * `refs/camel/live` to `commit`. Non-fatal for legacy snapshot-only bots or older CamelFS endpoints.
   */
  async tagRelease(bot: string, version: number, commit: string | null | undefined, opts?: { updateLive?: boolean }): Promise<void> {
    if (!this.v2 || !commit || commit.startsWith("snap_")) return;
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
    if (!this.v2 || !commit || !expectedCommit || commit.startsWith("snap_") || expectedCommit.startsWith("snap_")) return false;
    if (commit === expectedCommit) return true;
    const repoId = await this.repoIdOf(bot);
    if (!repoId) return false;
    try {
      await reach(() => this.v2!.updateRef(repoId, { ref: MAIN_REF, commit, expectedCommit }));
      return true;
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 409) return false;
      console.error(JSON.stringify({ type: "camelfs_fast_forward_failed", bot, repoId, error: (error as Error).message.slice(0, 200) }));
      return false;
    }
  }

  /**
   * O(1) tree-hash + non-`.md` code-hash dirty check between `refs/heads/main` and `baselineCommit`:
   *  1. Single `GET /v2/repos/:repoId`: if HEAD commit == baselineCommit OR HEAD tree == matching ref's tree
   *     (e.g. `refs/camel/live` or `refs/camel/v/<N>`), immediately returns `false` with zero extra calls.
   *  2. Otherwise compares non-`.md` bot code file SHA-256 hashes via zero-blob `ls`, so editing `NOTES.md`
   *     or reverting a code edit never reports a false-positive dirty draft.
   */
  async repoCodeChanged(repoId: string, baselineCommit: string, signal?: AbortSignal): Promise<boolean> {
    if (!this.v2) return false;
    const repo = await reach(() => this.v2!.getRepo(repoId, signal));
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
      reach(() => this.v2!.ls(repoId, { recursive: true }, signal)),
      reach(() => this.v2!.ls(repoId, { at: baselineCommit, recursive: true }, signal)),
    ]);
    const codeHashes = (res: CamelFsLsResponse) => {
      const out: Record<string, string> = Object.create(null);
      for (const entry of res.entries) {
        if (entry.type !== "file") continue;
        const p = entry.path.replace(/^\/+/, "");
        if (p.endsWith(".md")) continue;
        try { filePath(p); out[p] = entry.hash; } catch {}
      }
      return out;
    };
    return !isDeepStrictEqual(codeHashes(headLs), codeHashes(baseLs));
  }

  /** Diff two refs/commits in the bot's CamelFS repository via `GET /v2/repos/:repoId/diff`. */
  async diffRepo(repoId: string, opts: CamelFsDiffOptions, signal?: AbortSignal): Promise<CamelFsDiffResponse> {
    if (!this.v2) throw new ApiError(503, "source_unavailable", "CamelFS repository backend is not configured.");
    return reach(() => this.v2!.diff(repoId, opts, signal));
  }

  /** Zero-blob file listing (`path` + `size`) for the bot's current HEAD (or template if no repo yet). */
  async listFiles(bot: string): Promise<Array<{ path: string; size: number }>> {
    if (this.v2) {
      const repoId = await this.repoIdOf(bot);
      if (!repoId) return [{ path: ENTRY, size: Buffer.byteLength(TEMPLATE) }];
      const ls = await reach(() => this.v2!.ls(repoId, { recursive: true }));
      const entries: Array<{ path: string; size: number }> = [];
      for (const entry of ls.entries) {
        if (entry.type !== "file") continue;
        const p = entry.path.replace(/^\/+/, "");
        try { filePath(p); entries.push({ path: p, size: entry.size }); } catch {}
      }
      return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }
    const files = (await this.saved(bot)).files;
    return Object.keys(files).sort().map(path => ({ path, size: Buffer.byteLength(files[path]!) }));
  }

  /** Zero-blob file listing (`path` + `size`) for a released version; null if version or sources are missing. */
  async versionFileEntries(bot: string, version: number): Promise<Array<{ path: string; size: number }> | null> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; commit_sha: string | null; draft_volume: string | null; snapshot: string | null }>(
      "select b.repo_id, v.commit_sha, b.draft_volume, v.snapshot from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = $2", [bot, version]);
    if (!row) return null;
    if (this.v2) {
      const ref = row.commit_sha && !row.commit_sha.startsWith("snap_")
        ? row.commit_sha
        : row.snapshot && !row.snapshot.startsWith("snap_")
          ? row.snapshot
          : null;
      if (row.repo_id && ref) {
        try {
          const ls = await reach(() => this.v2!.ls(row.repo_id!, { at: ref, recursive: true }));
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
      if (!row.draft_volume || !row.snapshot || typeof this.runtime?.volume !== "function") return null;
    }
    if (!row.draft_volume || !row.snapshot) return null;
    try {
      const files = await this.snapshotFiles(row.draft_volume, row.snapshot);
      return Object.keys(files).sort().map(path => ({ path, size: Buffer.byteLength(files[path]!) }));
    } catch (error) {
      if ((error as { status?: number }).status === 410) return null;
      throw error;
    }
  }

  /** Single-file read for a released version (zero full-tree `readAll` on CamelFS; legacy snapshot fallback). */
  async readVersionFile(bot: string, version: number, path: string): Promise<
    { found: true; content: string } | { found: false; reason: "no_version" | "no_source" | "no_file" }
  > {
    const clean = filePath(path);
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; commit_sha: string | null; draft_volume: string | null; snapshot: string | null }>(
      "select b.repo_id, v.commit_sha, b.draft_volume, v.snapshot from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = $2", [bot, version]);
    if (!row) return { found: false, reason: "no_version" };
    if (this.v2) {
      const ref = row.commit_sha && !row.commit_sha.startsWith("snap_")
        ? row.commit_sha
        : row.snapshot && !row.snapshot.startsWith("snap_")
          ? row.snapshot
          : null;
      if (row.repo_id && ref) {
        try {
          const res = await reach(() => this.v2!.readFile(row.repo_id!, clean, { at: ref }));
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
      if (!row.draft_volume || !row.snapshot || typeof this.runtime?.volume !== "function") {
        return { found: false, reason: "no_source" };
      }
    }
    if (!row.draft_volume || !row.snapshot) return { found: false, reason: "no_source" };
    try {
      const files = await this.snapshotFiles(row.draft_volume, row.snapshot);
      return clean in files ? { found: true, content: files[clean]! } : { found: false, reason: "no_file" };
    } catch (error) {
      if ((error as { status?: number }).status === 410) return { found: false, reason: "no_source" };
      throw error;
    }
  }

  /**
   * The bot's legacy draft volume (only used when CamelFS v2 is not configured).
   */
  async volume(bot: string): Promise<VolumeHandle> {
    const known = (await this.db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0]?.draft_volume;
    if (known) return this.runtime.volume(known);
    const project = await reach(() => this.runtime.projects.create({
      key: this.keyOf(bot), name: `camel-bots draft ${bot}`,
      template: { [ENTRY]: TEMPLATE },
    }));
    const seq = (await reach(() => project.volume.info())).seq ?? 0;
    const { rows } = await this.db.query(`
      update app_bots set saved_seq = case when draft_volume is null then $3 else saved_seq end, draft_volume = coalesce(draft_volume, $2)
      where bot = $1 returning draft_volume`, [bot, project.id, seq]);
    if (!rows[0]) throw new Error(`No bot ${bot}`);
    return this.runtime.volume(rows[0].draft_volume);
  }

  /**
   * The bot's current code (HEAD in the 2-state CamelFS model, or saved snapshot on legacy volumes).
   * What the web app shows, previews run, checks validate, and releases publish.
   */
  async saved(bot: string): Promise<{ files: Record<string, string>; snapshot: string | null; commit?: string | null }> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; draft_volume: string | null; saved_snapshot: string | null }>(
      "select repo_id, draft_volume, saved_snapshot from app_bots where bot = $1", [bot]);
    if (this.v2) {
      if (!row?.repo_id) return { files: { [ENTRY]: TEMPLATE }, snapshot: null, commit: null };
      const read = await reach(() => this.v2!.readAll(row.repo_id!));
      return { files: draftOfRepo(read.files, read.commit).files, snapshot: read.commit, commit: read.commit };
    }
    if (!row?.saved_snapshot || !row.draft_volume) return { files: { [ENTRY]: TEMPLATE }, snapshot: null };
    try {
      return { files: await this.snapshotFiles(row.draft_volume, row.saved_snapshot), snapshot: row.saved_snapshot };
    } catch (error) {
      if ((error as { status?: number }).status === 410) return { files: { [ENTRY]: TEMPLATE }, snapshot: null };
      throw error;
    }
  }

  /** A version's sources, from its immutable CamelFS commit SHA (or legacy pinned snapshot); null if not recorded. */
  async version(bot: string, version: number): Promise<Record<string, string> | null> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; commit_sha: string | null; draft_volume: string | null; snapshot: string | null }>(
      "select b.repo_id, v.commit_sha, b.draft_volume, v.snapshot from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = $2", [bot, version]);
    if (!row) return null;
    if (this.v2) {
      const ref = row.commit_sha && !row.commit_sha.startsWith("snap_")
        ? row.commit_sha
        : row.snapshot && !row.snapshot.startsWith("snap_")
          ? row.snapshot
          : null;
      if (!row.repo_id || !ref) return null;
      try {
        const read = await reach(() => this.v2!.readAll(row.repo_id!, { at: ref }));
        return draftOfRepo(read.files, read.commit).files;
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 404 || status === 410 || (error instanceof Error && /not found in lineage/i.test(error.message))) {
          return null;
        }
        throw error;
      }
    }
    if (!row.draft_volume || !row.snapshot) return null;
    try {
      return await this.snapshotFiles(row.draft_volume, row.snapshot);
    } catch (error) {
      if ((error as { status?: number }).status === 410) return null;
      throw error;
    }
  }

  /** Whether current HEAD (or saved snapshot) matches a released version's files. */
  async savedMatchesVersion(bot: string, version: number): Promise<boolean> {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; commit_sha: string | null; draft_volume: string | null; saved_snapshot: string | null; snapshot: string | null }>(`
      select b.repo_id, v.commit_sha, b.draft_volume, b.saved_snapshot, v.snapshot
      from app_bots b join bot_versions v using (bot) where b.bot = $1 and v.version = $2`, [bot, version]);
    if (!row) return false;
    if (this.v2) {
      const ref = row.commit_sha && !row.commit_sha.startsWith("snap_")
        ? row.commit_sha
        : row.snapshot && !row.snapshot.startsWith("snap_")
          ? row.snapshot
          : null;
      if (!row.repo_id || !ref) return false;
      const [head, released] = await Promise.all([
        reach(() => this.v2!.ls(row.repo_id!, { recursive: true })),
        reach(() => this.v2!.ls(row.repo_id!, { at: ref, recursive: true })),
      ]);
      if (head.commit === ref) return true;
      const toMap = (res: CamelFsLsResponse) => Object.fromEntries(
        res.entries.filter(e => e.type === "file").map(e => [e.path.replace(/^\/+/, ""), e.hash]),
      );
      return isDeepStrictEqual(toMap(head), toMap(released));
    }
    if (!row.saved_snapshot || !row.snapshot || !row.draft_volume) return false;
    if (row.saved_snapshot === row.snapshot) return true;
    const volume = this.runtime.volume(row.draft_volume);
    const hashes = async (snapshot: string) => Object.fromEntries(
      (await reach(() => volume.readAll({ snapshot }))).files.map(file => [file.path, file.sha256]));
    const [saved, released] = await Promise.all([hashes(row.saved_snapshot), hashes(row.snapshot)]);
    return isDeepStrictEqual(saved, released);
  }

  /** Each version's paths, for the versions given that have recorded sources; failed listings are left out. */
  async versionPaths(bot: string, versions: number[]): Promise<Map<number, string[]>> {
    const { rows } = await this.db.query<{ version: number; commit_sha: string | null; repo_id: string | null; snapshot: string | null; draft_volume: string | null }>(`
      select v.version, v.commit_sha, b.repo_id, v.snapshot, b.draft_volume
      from bot_versions v join app_bots b using (bot)
      where v.bot = $1 and v.version = any($2) and (v.commit_sha is not null or v.snapshot is not null)`, [bot, versions]);
    const listed = await Promise.all(rows.map(async row => {
      try {
        if (this.v2) {
          const ref = row.commit_sha && !row.commit_sha.startsWith("snap_")
            ? row.commit_sha
            : row.snapshot && !row.snapshot.startsWith("snap_")
              ? row.snapshot
              : null;
          if (!row.repo_id || !ref) return null;
          const ls = await reach(() => this.v2!.ls(row.repo_id!, { at: ref, recursive: true }));
          const paths: string[] = [];
          for (const entry of ls.entries) {
            if (entry.type !== "file") continue;
            const p = entry.path.replace(/^\/+/, "");
            try { filePath(p); paths.push(p); } catch {}
          }
          return [row.version, paths.sort()] as const;
        }
        if (row.draft_volume && row.snapshot) {
          return [row.version, Object.keys(await this.snapshotFiles(row.draft_volume, row.snapshot)).sort()] as const;
        }
        return null;
      } catch {
        return null;
      }
    }));
    return new Map(listed.filter(entry => entry !== null));
  }

  /**
   * Pin/resolve the immutable commit SHA (or legacy snapshot ID) for a release.
   * In CamelFS mode, every commit SHA is already immutable:
   *  - Releasing HEAD directly returns that HEAD commit SHA (ensuring the repo exists if template-only).
   *  - Releasing off-HEAD explicit sources (e.g. template updates / migration repair / source repair) writes
   *    onto a dedicated temporary side ref (`refs/camel/tmp/release-<uuid>`), tags `refs/camel/v/<version>`,
   *    cleans up the temp ref, and (unless `deferFastForward`) fast-forwards `refs/heads/main` ONLY via CAS
   *    (`expectedCommit: previousLiveCommit`) so user draft edits on `main` are never touched or clobbered.
   */
  async pinRelease(
    bot: string,
    version: number,
    files: Record<string, string>,
    savedSnapshot?: string | null | { baseSnapshot: string; removed?: readonly string[]; deferFastForward?: boolean },
    volume?: VolumeHandle,
  ): Promise<string> {
    if (this.v2) {
      const repoId = await this.ensureRepo(bot);
      if (typeof savedSnapshot === "string" && !savedSnapshot.startsWith("snap_")) {
        // Already an immutable CamelFS commit SHA read from HEAD.
        return savedSnapshot;
      }
      const baseOpt = typeof savedSnapshot === "object" && savedSnapshot !== null ? savedSnapshot : undefined;
      const baseAt = baseOpt?.baseSnapshot && !baseOpt.baseSnapshot.startsWith("snap_") ? baseOpt.baseSnapshot : undefined;

      if (baseAt) {
        const sideRef = `refs/camel/tmp/release-${randomUUID()}`;
        await reach(() => this.v2!.updateRef(repoId, { ref: sideRef, commit: baseAt }));
        let releaseCommit: string;
        try {
          const baseLs = await reach(() => this.v2!.ls(repoId, { at: baseAt, recursive: true }));
          const basePaths = new Set(baseLs.entries.filter(e => e.type === "file").map(e => e.path.replace(/^\/+/, "")));
          const deletes = [...new Set((baseOpt?.removed ?? []).map(p => p.replace(/^\/+/, "")))].filter(p => basePaths.has(p));
          const puts = Object.entries(files).map(([path, content]) => ({ path, content }));
          const written = await reach(() => this.v2!.write(repoId, {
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

      const head = await reach(() => this.v2!.readAll(repoId));
      const headFiles = draftOfRepo(head.files, head.commit).files;
      if (isDeepStrictEqual(headFiles, files)) {
        return head.commit;
      }
      const sideRef = `refs/camel/tmp/release-${randomUUID()}`;
      await reach(() => this.v2!.updateRef(repoId, { ref: sideRef, commit: head.commit }));
      let releaseCommit: string;
      try {
        const headBotPaths = head.files.map(f => f.path.replace(/^\/+/, "")).filter(p => {
          try { filePath(p); return true; } catch { return false; }
        });
        const deletes = headBotPaths.filter(p => !(p in files));
        const puts = Object.entries(files).map(([path, content]) => ({ path, content }));
        const written = await reach(() => this.v2!.write(repoId, {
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

    volume ??= await this.volume(bot);
    if (typeof savedSnapshot === "string") {
      await reach(() => volume.updateSnapshot(savedSnapshot, { pinned: true, labels: { release: `v${version}` } }));
      return savedSnapshot;
    }
    const contents: Record<string, string | Uint8Array> = Object.create(null);
    const overrides = { ...files };
    if (savedSnapshot?.baseSnapshot) {
      const base = await reach(() => volume.readAll({ snapshot: savedSnapshot.baseSnapshot }));
      for (const file of base.files) {
        if (file.text === undefined && file.data === undefined) throw new Error(`Snapshot file ${file.path} has no contents`);
        const path = file.path.replace(/^\//, "");
        const content = file.text ?? Buffer.from(file.data!, "base64");
        contents[path] = createHash("sha256").update(content).digest("hex") === file.sha256 ? content
          : (await reach(() => volume.read(file.path, { snapshot: savedSnapshot.baseSnapshot }))).data;
        if (overrides[path] === file.text) delete overrides[path];
      }
    }
    for (const path of savedSnapshot?.removed ?? []) delete contents[path];
    Object.assign(contents, overrides);
    const snapshot = await reach(() => volume.snapshot(withFiles(`release:v${version}`, contents, { pinned: true, labels: { release: `v${version}` } })));
    return snapshot.id;
  }

  /** Pin once, relabel on allocation retries, and remove a newly made legacy snapshot if no version kept it. */
  async withReleaseSnapshot<T>(
    bot: string,
    files: Record<string, string>,
    savedSnapshot: string | null | { baseSnapshot: string; removed?: readonly string[]; deferFastForward?: boolean } | undefined,
    work: (pin: (version: number) => Promise<string>) => Promise<T>,
  ): Promise<T> {
    if (this.v2) {
      let commit: string | undefined;
      return work(async version => {
        commit ??= await this.pinRelease(bot, version, files, savedSnapshot);
        return commit;
      });
    }
    const volume = await this.volume(bot);
    let snapshot: string | undefined;
    try {
      return await work(async version => {
        snapshot = await this.pinRelease(bot, version, files, snapshot ?? savedSnapshot, volume);
        return snapshot;
      });
    } catch (error) {
      if (snapshot && typeof savedSnapshot !== "string") {
        try {
          const kept = (await this.db.query("select 1 from bot_versions where bot = $1 and snapshot = $2", [bot, snapshot])).rowCount;
          if (!kept) await reach(() => volume.deleteSnapshot(snapshot!));
        } catch {}
      }
      throw error;
    }
  }

  /**
   * Make the repo HEAD (or legacy draft) match a version's commit/snapshot (a rollback or draft reset).
   * Returns `{ seq, commit }`: on CamelFS `commit` is the new HEAD commit SHA (tree equal to targetCommit).
   */
  async restoreRepo(
    bot: string,
    targetRef: string,
    opts?: { ref?: string; expectedCommit?: string; message?: string; author?: string },
  ): Promise<{ seq: number; commit?: string }> {
    if (this.v2) {
      const repoId = await this.ensureRepo(bot);
      const restored = await reach(() => this.v2!.restore(repoId, {
        targetCommit: targetRef,
        message: opts?.message ?? "Rollback restore",
        ...(opts?.ref ? { ref: opts.ref } : {}),
        ...(opts?.expectedCommit ? { expectedCommit: opts.expectedCommit } : {}),
        ...(opts?.author ? { author: opts.author } : {}),
      }));
      return { seq: 0, commit: restored.commit };
    }
    const volume = await this.volume(bot);
    return { seq: (await reach(() => volume.restore(targetRef))).seq };
  }

  /** Legacy-compatible restore returning the sequence number (0 for CamelFS repos). */
  async restore(bot: string, targetRef: string): Promise<number> {
    return (await this.restoreRepo(bot, targetRef)).seq;
  }

  /**
   * Bring an earlier version's code back into HEAD (e.g. for an incompatible rollback so the manager can fix it).
   * CamelFS keeps full commit history automatically; legacy volumes take a `before-restore:` snapshot first.
   */
  async bringBack(bot: string, version: number, targetRef: string) {
    if (this.v2) {
      const repoId = await this.ensureRepo(bot);
      await reach(() => this.v2!.restore(repoId, { targetCommit: targetRef, message: `Bring back v${version}` }));
      return;
    }
    const volume = await this.volume(bot);
    await reach(() => volume.snapshot({ name: `${BEFORE_RESTORE}v${version}:${new Date().toISOString()}` }));
    await reach(() => volume.restore(targetRef));
    const kept = (await reach(() => volume.snapshots())).filter(entry => entry.name.startsWith(BEFORE_RESTORE)).sort((a, b) => a.createdAt - b.createdAt);
    await Promise.all(kept.slice(0, Math.max(0, kept.length - RESTORE_KEEP)).map(entry => volume.deleteSnapshot(entry.id)));
  }

  private async snapshotFiles(volume: string, snapshot: string): Promise<Record<string, string>> {
    return draftOf((await reach(() => this.runtime.volume(volume).readAll({ snapshot }))).files).files;
  }

  /**
   * A scratch copy of `files` for a self-healing attempt (src/ops/healer.ts): zero-copy CamelFS fork of the
   * bot's repo when available (writing only any file delta, or zero writes when matching), or a fresh repo/legacy
   * volume otherwise — never the bot's live repo.
   */
  async scratch(
    bot: string,
    attempt: string,
    files: Record<string, string>,
    opts?: { version?: number; atCommit?: string },
  ): Promise<{ id: string; files(): Promise<Record<string, string>>; remove(): Promise<void> }> {
    if (this.v2) {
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
        const forked = await reach(() => this.v2!.fork(row.repo_id!, {
          name: scratchName,
          ...(atCommit ? { atCommit } : {}),
        }));
        scratchRepoId = forked.repoId;
        // Zero-upload fast path: only write a delta if `files` differs from the forked commit's tree.
        const ls = await reach(() => this.v2!.ls(scratchRepoId, { recursive: true }));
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
          await reach(() => this.v2!.write(scratchRepoId, {
            ...(puts.length ? { puts } : {}),
            ...(deletes.length ? { deletes } : {}),
            message: `Heal scratch ${attempt}`,
          }));
        }
      } else {
        const created = await reach(() => this.v2!.createRepo(scratchName));
        scratchRepoId = created.repoId;
        const puts = Object.entries(files).map(([path, content]) => ({ path, content }));
        if (puts.length) {
          await reach(() => this.v2!.write(scratchRepoId, { puts, message: `Heal scratch ${attempt}` }));
        }
      }
      return {
        id: scratchRepoId,
        files: async () => draftOfRepo((await reach(() => this.v2!.readAll(scratchRepoId))).files).files,
        remove: async () => {
          await this.v2!.deleteRepo(scratchRepoId).catch((error: { status?: number }) => { if (error.status !== 404) throw error; });
        },
      };
    }
    const project = await reach(() => this.runtime.projects.create({ key: `heal-${this.keyOf(bot)}-${attempt}`, name: `camel-bots heal ${bot} ${attempt}`, template: files }));
    const volume = this.runtime.volume(project.id);
    return {
      id: project.id,
      files: async () => draftOf((await reach(() => volume.readAll())).files).files,
      remove: () => volume.delete().catch((error: { status?: number }) => { if (error.status !== 404) throw error; }),
    };
  }

  /** The draft as `read` has it, and each of its files' versions (or commit SHA on CamelFS). */
  async readVersions(bot: string): Promise<{ draft: Draft; versions: Record<string, number>; commit?: string }> {
    if (this.v2) {
      const repoId = await this.ensureRepo(bot);
      const read = await reach(() => this.v2!.readAll(repoId));
      const draft = draftOfRepo(read.files, read.commit);
      return { draft, versions: Object.fromEntries(read.files.map(file => [file.path.replace(/^\/+/, ""), 1])), commit: read.commit };
    }
    const volume = await this.volume(bot);
    const read = await reach(() => volume.readAll());
    return { draft: draftOf(read.files), versions: Object.fromEntries(read.files.map(file => [file.path.replace(/^\//, ""), file.version])) };
  }

  /** Read a single file from the bot's CamelFS repo (or template if no repo yet; null if missing). */
  async readFile(bot: string, path: string): Promise<{ content: string; commit: string; size: number } | null> {
    const clean = filePath(path);
    if (this.v2) {
      const repoId = await this.repoIdOf(bot);
      if (!repoId) {
        return clean === ENTRY ? { content: TEMPLATE, commit: "", size: Buffer.byteLength(TEMPLATE) } : null;
      }
      try {
        const res = await reach(() => this.v2!.readFile(repoId, clean));
        if (res.binary || res.content === null) throw new Error(`${clean} is not UTF-8 text`);
        return { content: res.content, commit: res.commit, size: res.size };
      } catch (error) {
        if ((error as { status?: number }).status === 404) return null;
        throw error;
      }
    }
    const files = (await this.saved(bot)).files;
    const content = files[clean];
    return content === undefined ? null : { content, commit: "", size: Buffer.byteLength(content) };
  }

  /**
   * Write files into the bot's CamelFS repo (atomic single commit) or legacy volume.
   */
  async write(
    bot: string,
    files: ReadonlyArray<{ path: string; content: string; version: number }>,
    opts?: { expectedCommit?: string; message?: string },
  ): Promise<{ written: string[]; changed: string[]; commit?: string }> {
    for (const file of files) filePath(file.path);
    if (this.v2) {
      if (!files.length) return { written: [], changed: [] };
      const repoId = await this.ensureRepo(bot);
      try {
        const out = await reach(() => this.v2!.write(repoId, {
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
    const volume = await this.volume(bot);
    const written: string[] = [], changed: string[] = [];
    let failure: { path: string; error: unknown } | undefined;
    for (const pass of [0, 1, 2]) {
      const queue = files.filter(file => WRITE_PASS(file.path) === pass);
      const writeNext = async (): Promise<void> => {
        for (let file = queue.shift(); file && !failure; file = queue.shift()) {
          try {
            await reach(() => volume.write(file!.path, file!.content, { version: file!.version, contentType: "text/plain; charset=utf-8" }));
            written.push(file.path);
          } catch (error) {
            if ((error as { status?: number }).status === 412) changed.push(file.path);
            else failure ??= { path: file.path, error };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(WRITES_AT_ONCE, queue.length) }, writeNext));
      if (failure) break;
    }
    if (failure) {
      const done = new Set([...written, ...changed]);
      throw new DraftWriteError(failure.path, (failure.error as Error).message, written.sort(), files.map(file => file.path).filter(path => !done.has(path)).sort());
    }
    return { written: written.sort(), changed: changed.sort() };
  }

  /** The bot's current HEAD files, read at once. */
  async read(bot: string): Promise<Draft> {
    if (this.v2) {
      const repoId = await this.ensureRepo(bot);
      try {
        const read = await reach(() => this.v2!.readAll(repoId));
        return draftOfRepo(read.files, read.commit);
      } catch (error) {
        if ((error as { status?: number }).status !== 413) throw error;
        return { files: {}, problems: [{ message: `The bot repo is too large to read (${(error as Error).message}): keep only the bot's files in the repository` }], ignored: [] };
      }
    }
    const volume = await this.volume(bot);
    try { return draftOf((await volume.readAll()).files); }
    catch (error) {
      if ((error as { status?: number }).status !== 413) throw error;
      return { files: {}, problems: [{ message: `The draft is too large to read (${(error as Error).message}): keep only the bot's files in /bot` }], ignored: [] };
    }
  }

  /**
   * What a builder sees as it opens the bot: the first `limits.files` paths, how many more there are,
   * and the start of NOTES.md (`limits.notesBytes` at most). Ensures the repo exists on first open.
   */
  async glance(bot: string, limits: { files: number; notesBytes: number }): Promise<{ files: string[]; moreFiles?: number; notes: string | null }> {
    if (this.v2) {
      const repoId = await this.ensureRepo(bot);
      const listed = await reach(() => this.v2!.ls(repoId, { recursive: true }));
      const fileEntries = listed.entries.filter(entry => entry.type === "file");
      const files = fileEntries.map(entry => entry.path.replace(/^\/+/, "")).sort();
      const notesEntry = fileEntries.find(entry => entry.path.replace(/^\/+/, "") === "NOTES.md");
      let notes: string | null = null;
      if (notesEntry) {
        const cut = notesEntry.size > limits.notesBytes;
        const read = await reach(() => this.v2!.readFile(repoId, "NOTES.md", cut ? { at: listed.commit, offset: 0, limit: limits.notesBytes } : { at: listed.commit }));
        notes = (read.content ?? (read.base64 ? Buffer.from(read.base64, "base64").toString("utf8") : "")).replace(/\uFFFD+$/, "");
        if (cut) notes += "\n… (cut here: read NOTES.md for the rest)";
      }
      return { files: files.slice(0, limits.files), ...(files.length > limits.files ? { moreFiles: files.length - limits.files } : {}), notes };
    }
    const volume = await this.volume(bot);
    const listed = await listAll(volume);
    const files = listed.map(file => file.path.replace(/^\//, ""));
    const notesFile = listed.find(file => file.path === "/NOTES.md");
    let notes: string | null = null;
    if (notesFile) {
      const cut = notesFile.size > limits.notesBytes;
      const { data } = await volume.read("NOTES.md", cut ? { range: [0, limits.notesBytes] } : {});
      notes = new TextDecoder().decode(data).replace(/\uFFFD+$/, "");
      if (cut) notes += "\n… (cut here: read /bot/NOTES.md for the rest)";
    }
    return { files: files.slice(0, limits.files), ...(files.length > limits.files ? { moreFiles: files.length - limits.files } : {}), notes };
  }

  /**
   * Whether HEAD has unreleased code changes compared to the live release (or legacy unsaved volume changes).
   * In CamelFS mode, uses O(1) tree-hash equality first (`headRef.tree === liveRef.tree`) and falls back to
   * comparing non-`.md` file hashes via `ls`, so editing `NOTES.md` or reverting an edit returns `false`.
   */
  async unsaved(bot: string): Promise<boolean> {
    if (this.v2) {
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
    const { rows } = await this.db.query("select draft_volume, saved_seq from app_bots where bot = $1", [bot]);
    if (!rows[0]?.draft_volume) return false;
    return ((await this.runtime.volume(rows[0].draft_volume).info()).seq ?? 0) !== Number(rows[0].saved_seq ?? -1);
  }

  /** Remove one file from the bot's repo (or legacy volume if still at `version`). */
  async removeFile(bot: string, path: string, version: number): Promise<boolean> {
    const clean = filePath(path);
    if (this.v2) {
      const repoId = await this.ensureRepo(bot);
      await reach(() => this.v2!.write(repoId, { deletes: [clean], message: `Delete ${clean}` }));
      return true;
    }
    const volume = await this.volume(bot);
    try {
      await reach(() => volume.remove(clean, { version }));
      return true;
    } catch (error) {
      if ((error as { status?: number }).status === 412) return false;
      throw error;
    }
  }

  /** Delete the bot's CamelFS repo (and legacy volume if present). */
  async remove(bot: string) {
    const { rows: [row] } = await this.db.query<{ repo_id: string | null; draft_volume: string | null }>(
      "select repo_id, draft_volume from app_bots where bot = $1", [bot]);
    if (row?.repo_id && this.v2) {
      await this.v2.deleteRepo(row.repo_id).catch((error: { status?: number }) => { if (error.status !== 404) throw error; });
    }
    if (row?.draft_volume && !row.repo_id) {
      await this.runtime.volume(row.draft_volume).delete().catch((error: { status?: number }) => { if (error.status !== 404 && error.status !== 410) throw error; });
    }
  }
}
