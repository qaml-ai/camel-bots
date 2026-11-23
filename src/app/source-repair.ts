import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db.ts";
import type { BotManifest } from "../types.ts";
import type { BotChangeKind } from "../api/bot-changes.ts";
import { ENTRY, filePath } from "../api/bots.ts";
import { ApiError } from "../api/http.ts";

/**
 * Audited partial-patch operator repair (POST /ops/repair/sources): patches a bot's full live sources server-side
 * against CamelFS (so files truncated by GET /ops/code/<bot> are preserved intact), verifies typecheck + bundle +
 * manifest invariance, publishes a new version via `Bots.releaseSources`, and optionally syncs a clean saved draft
 * without clobbering any unsaved owner edits.
 */

export const MAX_SOURCE_PATCH_FILES = 50;
export const MAX_SOURCE_PATCH_BYTES = 2 * 1024 * 1024;

/** Validate `patch`: non-empty map of safe relative bot file paths to UTF-8 strings or `null` (delete). */
export function validateSourcePatch(value: unknown): Record<string, string | null> | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "patch: a non-empty object mapping relative file paths to UTF-8 source strings or null";
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.length) return "patch: must contain at least one file";
  if (entries.length > MAX_SOURCE_PATCH_FILES) {
    return `patch: at most ${MAX_SOURCE_PATCH_FILES} files per request`;
  }
  let totalBytes = 0;
  const cleaned: Record<string, string | null> = {};
  for (const [rawPath, content] of entries) {
    if (!rawPath || rawPath.startsWith("/") || rawPath.includes("\\") || rawPath.includes("..")) {
      return `patch: invalid relative path ${JSON.stringify(rawPath)}`;
    }
    let validPath: string;
    try {
      validPath = filePath(rawPath);
    } catch (error) {
      return `patch.${rawPath}: ${error instanceof Error ? error.message : "invalid path"}`;
    }
    if (content !== null && typeof content !== "string") {
      return `patch.${validPath}: value must be a UTF-8 string or null`;
    }
    if (typeof content === "string") {
      totalBytes += Buffer.byteLength(content, "utf8");
      if (totalBytes > MAX_SOURCE_PATCH_BYTES) {
        return `patch: total size exceeds ${MAX_SOURCE_PATCH_BYTES} bytes`;
      }
    }
    cleaned[validPath] = content;
  }
  return cleaned;
}

const normal = (manifest: unknown) => JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
/** The top-level fields two manifests differ in. */
const differs = (a: unknown, b: unknown) => {
  const [x, y] = [normal(a), normal(b)];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter(key => !isDeepStrictEqual(x[key], y[key])).sort();
};

export interface SourceRepairDeps {
  db: Db;
  bots: {
    checkDraft(draft: { files: Record<string, string>; problems: []; ignored: [] }, bot: string): Promise<{ ok: boolean; manifest?: BotManifest; problems: Array<{ message: string }> }>;
    releaseSources(bot: string, files: Record<string, string>, options: {
      expectedVersion: number;
      removed?: readonly string[];
      change: { kind: BotChangeKind; detail: Record<string, unknown> };
      checkManifest: (manifest: BotManifest) => void;
    }): Promise<{ version: number; publishWarning?: string }>;
    restoreReleased(bot: string, version: number, clean?: () => Promise<boolean>): Promise<boolean>;
  };
  drafts: {
    version(bot: string, version: number): Promise<Record<string, string> | null>;
    saved(bot: string): Promise<{ files: Record<string, string>; snapshot: string | null; commit?: string | null }>;
    unsaved?(bot: string): Promise<boolean>;
    hasV2?: boolean;
    headCommit?(bot: string): Promise<string | null>;
  };
}

export interface SourceRepairOptions {
  expectedVersion: number;
  patch: Record<string, string | null>;
  reason: string;
  dryRun: boolean;
  syncDraft: boolean;
  by: string;
  via: string;
}

export type SourceRepairBody =
  | { ok: true; status: "applicable"; dryRun: true; bot: string; live: number; patched: string[] }
  | { ok: true; status: "repaired"; bot: string; from: number; version: number; patched: string[]; draftSynced: boolean; publishWarning?: string }
  | { ok: false; status: "refused"; bot: string; live: number; reason: string; problems?: string[]; differs?: string[] }
  | { ok: false; code: "not_live" | "version_mismatch" | "source_unavailable"; error: string; bot: string; live?: number };

export interface SourceRepairResult {
  httpStatus: number;
  body: SourceRepairBody;
}

export class SourceRepair {
  private readonly deps: SourceRepairDeps;

  constructor(deps: SourceRepairDeps) {
    this.deps = deps;
  }

  async repair(bot: string, options: SourceRepairOptions): Promise<SourceRepairResult> {
    const { db } = this.deps;
    const patch = validateSourcePatch(options.patch);
    if (typeof patch === "string") throw new ApiError(400, "invalid_patch", patch);

    const { rows: [about] } = await db.query<{
      bot: string;
      live: number | null;
      manifest: BotManifest | null;
      saved_snapshot: string | null;
      saved_hash: string | null;
      saved_seq: string | number | null;
    }>(`select b.bot, r.version as live, v.manifest, b.saved_snapshot, b.saved_hash, b.saved_seq
      from app_bots b
      left join bot_releases r using (bot)
      left join bot_versions v on v.bot = r.bot and v.version = r.version
      where b.bot = $1`, [bot]);
    if (!about) throw new ApiError(404, "not_found", `No bot ${bot}`);

    if (about.live === null || about.live === undefined) {
      return {
        httpStatus: 409,
        body: { ok: false, code: "not_live", error: "The bot has no live version.", bot },
      };
    }
    if (about.live !== options.expectedVersion) {
      return {
        httpStatus: 409,
        body: {
          ok: false,
          code: "version_mismatch",
          error: `Expected live version ${options.expectedVersion}, but v${about.live} is live.`,
          bot,
          live: about.live,
        },
      };
    }

    const liveFiles = await this.deps.drafts.version(bot, options.expectedVersion);
    if (!liveFiles) {
      return {
        httpStatus: 409,
        body: {
          ok: false,
          code: "source_unavailable",
          error: `v${options.expectedVersion}'s source was not recorded or is unavailable.`,
          bot,
          live: about.live,
        },
      };
    }

    const merged: Record<string, string> = { ...liveFiles };
    const removed: string[] = [];
    for (const [path, content] of Object.entries(patch)) {
      if (content === null) {
        delete merged[path];
        removed.push(path);
      } else {
        merged[path] = content;
      }
    }
    const patched = Object.keys(patch).sort();
    if (typeof merged[ENTRY] !== "string") {
      return {
        httpStatus: 422,
        body: {
          ok: false,
          status: "refused",
          bot,
          live: about.live,
          reason: `${ENTRY} must remain present in the bot's sources.`,
          problems: [`${ENTRY} cannot be removed.`],
        },
      };
    }

    const checked = await this.deps.bots.checkDraft({ files: merged, problems: [], ignored: [] }, bot);
    if (!checked.ok) {
      return {
        httpStatus: 422,
        body: {
          ok: false,
          status: "refused",
          bot,
          live: about.live,
          reason: "The patched code failed checks: nothing was released.",
          problems: checked.problems.slice(0, 10).map(problem => problem.message),
        },
      };
    }

    const liveManifest = about.manifest as BotManifest;
    const manifestDiff = (manifest: BotManifest | undefined) => (manifest ? differs(manifest, liveManifest) : ["(none)"]);
    const fields = manifestDiff(checked.manifest);
    if (fields.length) {
      return {
        httpStatus: 422,
        body: {
          ok: false,
          status: "refused",
          bot,
          live: about.live,
          reason: `The patched code changed the manifest (${fields.join(", ")}): nothing was released.`,
          differs: fields,
        },
      };
    }

    if (options.dryRun) {
      return {
        httpStatus: 200,
        body: { ok: true, status: "applicable", dryRun: true, bot, live: about.live, patched },
      };
    }

    let draftWasClean = false;
    let beforeHeadCommit: string | null = null;
    if (options.syncDraft) {
      try {
        const saved = await this.deps.drafts.saved(bot);
        const matchesLive = saved.snapshot === null || isDeepStrictEqual(saved.files, liveFiles);
        const hasLegacyUnsaved = !this.deps.drafts.hasV2 && this.deps.drafts.unsaved
          ? await this.deps.drafts.unsaved(bot)
          : false;
        draftWasClean = matchesLive && !hasLegacyUnsaved;
        beforeHeadCommit = saved.commit ?? null;
      } catch (error) {
        console.error(JSON.stringify({ type: "source_repair_draft_check_failed", bot, error: error instanceof Error ? error.message : String(error) }));
        draftWasClean = false;
      }
    }

    const released = await this.deps.bots.releaseSources(bot, merged, {
      expectedVersion: options.expectedVersion,
      ...(removed.length ? { removed } : {}),
      checkManifest: manifest => {
        const changed = manifestDiff(manifest);
        if (changed.length) {
          throw new ApiError(409, "manifest_unexpected", `The patched code changed the manifest (${changed.join(", ")}).`);
        }
      },
      change: {
        kind: "sources_repaired",
        detail: {
          byTeam: true,
          by: options.by,
          files: patched,
          reason: options.reason,
        },
      },
    });

    let draftSynced = false;
    if (options.syncDraft && draftWasClean) {
      const stillClean = async (): Promise<boolean> => {
        const { rows: [now] } = await db.query<{
          saved_snapshot: string | null;
          saved_hash: string | null;
          saved_seq: string | number | null;
          live: number | null;
          commit_sha: string | null;
        }>(`select b.saved_snapshot, b.saved_hash, b.saved_seq, r.version as live, v.commit_sha
          from app_bots b
          left join bot_releases r using (bot)
          left join bot_versions v on v.bot = r.bot and v.version = r.version
          where b.bot = $1`, [bot]);
        if (!now || now.live !== released.version) return false;
        if (now.saved_snapshot !== about.saved_snapshot
          || now.saved_hash !== about.saved_hash
          || String(now.saved_seq ?? "") !== String(about.saved_seq ?? "")) {
          return false;
        }
        if (this.deps.drafts.hasV2 && this.deps.drafts.headCommit) {
          const head = await this.deps.drafts.headCommit(bot);
          if (head !== now.commit_sha && head !== beforeHeadCommit) return false;
        } else if (!this.deps.drafts.hasV2 && this.deps.drafts.unsaved && await this.deps.drafts.unsaved(bot)) {
          return false;
        }
        return true;
      };
      try {
        draftSynced = await this.deps.bots.restoreReleased(bot, released.version, stillClean);
      } catch (error) {
        console.error(JSON.stringify({ type: "source_repair_draft_sync_failed", bot, version: released.version, error: error instanceof Error ? error.message : String(error) }));
        draftSynced = false;
      }
    }

    return {
      httpStatus: 200,
      body: {
        ok: true,
        status: "repaired",
        bot,
        from: options.expectedVersion,
        version: released.version,
        patched,
        draftSynced,
        ...(released.publishWarning ? { publishWarning: released.publishWarning } : {}),
      },
    };
  }
}
