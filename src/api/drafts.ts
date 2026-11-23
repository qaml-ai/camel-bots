import { Project, type AgentRuntime, type ProjectFile, type VolumeHandle } from "@camelai/run";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BUILDER_V2_RUNTIME } from "../app/builder-v2.ts";
import { CamelRunError } from "../app/camelrun.ts";
import type { Db } from "../db.ts";
import { BUNDLE_LIMITS } from "../runtime/index.ts";
import { pageIdOf } from "../shared/pages/compile.ts";
import { ENTRY, filePath, sourceHash, TEMPLATE } from "./bots.ts";
import { ApiError } from "./http.ts";

/** CamelRun v2 CamelFS repository configuration (uses the tenant API key against /v2/repos). */
export interface CamelFsRepoConfig {
  url?: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
}

export interface CamelFsRepoRecord {
  repoId: string;
  name: string;
  lineage: string;
  defaultRef: string;
  commit: string;
  createdAt?: number;
  refs?: Array<{ name: string; commit: string; tree: string; updatedAt: number }>;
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

  async headCommit(repoId: string, signal?: AbortSignal): Promise<string> {
    const repo = await this.getRepo(repoId, signal);
    const liveRef = repo.refs?.find(r => r.name === repo.defaultRef) ?? repo.refs?.[0];
    return liveRef?.commit || repo.commit;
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

  ls(repoId: string, opts?: { at?: string; path?: string; recursive?: boolean; glob?: string }, signal?: AbortSignal): Promise<CamelFsLsResponse> {
    const query = new URLSearchParams();
    if (opts?.at) query.set("at", opts.at);
    if (opts?.path) query.set("path", opts.path);
    if (opts?.recursive === false) query.set("recursive", "0");
    if (opts?.glob) query.set("glob", opts.glob);
    const qs = query.toString();
    return this.request("GET", `/repos/${encodeURIComponent(repoId)}/ls${qs ? `?${qs}` : ""}`, undefined, signal);
  }

  write(repoId: string, body: CamelFsWriteRequest, signal?: AbortSignal): Promise<CamelFsWriteResponse> {
    return this.request("POST", `/repos/${encodeURIComponent(repoId)}/write`, body, signal);
  }

  restore(repoId: string, body: { ref?: string; targetCommit: string; message?: string }, signal?: AbortSignal): Promise<{ commit: string; tree: string }> {
    return this.request("POST", `/repos/${encodeURIComponent(repoId)}/restore`, body, signal);
  }

  fork(repoId: string, body?: { name?: string; sourceRef?: string; atCommit?: string }, signal?: AbortSignal): Promise<CamelFsRepoRecord> {
    return this.request("POST", `/repos/${encodeURIComponent(repoId)}/fork`, body ?? {}, signal);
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
   *  - Releasing explicit modified sources (e.g. template updates / migration repair) commits them cleanly
   *    against the base tree and restores HEAD if HEAD had diverged from the base.
   */
  async pinRelease(
    bot: string,
    version: number,
    files: Record<string, string>,
    savedSnapshot?: string | null | { baseSnapshot: string; removed?: readonly string[] },
    volume?: VolumeHandle,
  ): Promise<string> {
    if (this.v2) {
      const repoId = await this.ensureRepo(bot);
      if (typeof savedSnapshot === "string" && !savedSnapshot.startsWith("snap_")) {
        // Already an immutable CamelFS commit SHA read from HEAD.
        return savedSnapshot;
      }
      const head = await reach(() => this.v2!.readAll(repoId));
      const headFiles = draftOfRepo(head.files, head.commit).files;
      const baseOpt = typeof savedSnapshot === "object" && savedSnapshot !== null ? savedSnapshot : undefined;
      if (!baseOpt && isDeepStrictEqual(headFiles, files)) {
        return head.commit;
      }
      const baseAt = baseOpt?.baseSnapshot && !baseOpt.baseSnapshot.startsWith("snap_") ? baseOpt.baseSnapshot : undefined;
      const base = baseAt && baseAt !== head.commit ? await reach(() => this.v2!.readAll(repoId, { at: baseAt })) : head;
      const basePaths = new Set(base.files.map(f => f.path.replace(/^\/+/, "")));
      const removed = new Set(baseOpt?.removed ?? []);
      // Compute puts & deletes to transform the current HEAD tree into the exact target release tree.
      const headPaths = new Set(head.files.map(f => f.path.replace(/^\/+/, "")));
      const targetContents = new Map<string, { content?: string; base64?: string }>();
      for (const f of base.files) {
        const p = f.path.replace(/^\/+/, "");
        if (removed.has(p)) continue;
        if (f.binary && f.base64 !== null) targetContents.set(p, { base64: f.base64 });
        else if (f.content !== null) targetContents.set(p, { content: f.content });
      }
      // If not based on an explicit baseSnapshot, remove any previous bot code files not in `files`.
      if (!baseAt) {
        for (const p of basePaths) {
          try { filePath(p); if (!(p in files)) targetContents.delete(p); } catch {}
        }
      }
      for (const [p, content] of Object.entries(files)) {
        targetContents.set(p, { content });
      }
      const puts: Array<{ path: string; content?: string; base64?: string }> = [];
      for (const [path, payload] of targetContents) {
        puts.push({ path, ...payload });
      }
      const deletes = [...headPaths].filter(p => !targetContents.has(p));
      const written = await reach(() => this.v2!.write(repoId, {
        puts,
        ...(deletes.length ? { deletes } : {}),
        message: `Release v${version}`,
      }));
      // If releasing explicit sources against an older base while HEAD had diverged, keep HEAD untouched.
      if (baseAt && baseAt !== head.commit) {
        await reach(() => this.v2!.restore(repoId, { targetCommit: head.commit, message: `Keep draft HEAD after release v${version}` }));
      }
      return written.commit;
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
    savedSnapshot: string | null | { baseSnapshot: string; removed?: readonly string[] } | undefined,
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
   * Make the repo HEAD (or legacy draft) match a version's commit/snapshot (a rollback).
   * Returns `{ seq, commit }`: on CamelFS `commit` is the new HEAD commit SHA (tree equal to targetCommit).
   */
  async restoreRepo(bot: string, targetRef: string): Promise<{ seq: number; commit?: string }> {
    if (this.v2) {
      const repoId = await this.ensureRepo(bot);
      const restored = await reach(() => this.v2!.restore(repoId, { targetCommit: targetRef, message: "Rollback restore" }));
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
   * A scratch copy of `files` for a self-healing attempt (src/ops/healer.ts): a CamelFS repo (or legacy volume)
   * of its own, never the bot's live repo.
   */
  async scratch(bot: string, attempt: string, files: Record<string, string>): Promise<{ id: string; files(): Promise<Record<string, string>>; remove(): Promise<void> }> {
    if (this.v2) {
      const created = await reach(() => this.v2!.createRepo(`heal-${this.keyOf(bot)}-${attempt}`));
      const puts = Object.entries(files).map(([path, content]) => ({ path, content }));
      if (puts.length) {
        await reach(() => this.v2!.write(created.repoId, { puts, message: `Heal scratch ${attempt}` }));
      }
      return {
        id: created.repoId,
        files: async () => draftOfRepo((await reach(() => this.v2!.readAll(created.repoId))).files).files,
        remove: async () => {
          await this.v2!.deleteRepo(created.repoId).catch((error: { status?: number }) => { if (error.status !== 404) throw error; });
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

  /** Read a single file from the bot's CamelFS repo (or null if missing). */
  async readFile(bot: string, path: string): Promise<{ content: string; commit: string; size: number } | null> {
    const clean = filePath(path);
    if (this.v2) {
      const repoId = await this.ensureRepo(bot);
      try {
        const res = await reach(() => this.v2!.readFile(repoId, clean));
        if (res.binary || res.content === null) throw new Error(`${clean} is not UTF-8 text`);
        return { content: res.content, commit: res.commit, size: res.size };
      } catch (error) {
        if ((error as { status?: number }).status === 404) return null;
        throw error;
      }
    }
    const draft = await this.read(bot);
    const content = draft.files[clean];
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
   * Whether HEAD has unreleased changes compared to the live release (or legacy unsaved volume changes).
   * In the 2-state CamelFS model (HEAD + live), returns true iff the repo's HEAD commit differs from the live
   * release's `commit_sha` (false if the bot has no repo yet).
   */
  async unsaved(bot: string): Promise<boolean> {
    if (this.v2) {
      const { rows: [row] } = await this.db.query<{ repo_id: string | null; commit_sha: string | null; saved_snapshot: string | null }>(`
        select b.repo_id, v.commit_sha, b.saved_snapshot
        from app_bots b left join bot_releases r using (bot) left join bot_versions v on v.bot = r.bot and v.version = r.version
        where b.bot = $1`, [bot]);
      if (!row?.repo_id) return false;
      const head = await this.headCommitOfRepo(row.repo_id);
      const baseline = row.commit_sha ?? row.saved_snapshot;
      return baseline !== null ? head !== baseline : false;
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
