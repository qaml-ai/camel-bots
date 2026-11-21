import { Project, type AgentRuntime, type ProjectFile, type VolumeHandle } from "@camelai/run";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db.ts";
import { BUNDLE_LIMITS } from "../runtime/index.ts";
import { ENTRY, filePath, sourceHash, TEMPLATE } from "./bots.ts";
import { ApiError } from "./http.ts";

/**
 * A snapshot made from `files` (camelRun writes them as its own, never touching the live volume), pinned and labelled
 * when asked.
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

/** Where a builder agent sees the draft of the bot it works on (its open bot). */
export const DRAFT_MOUNT = "/bot";
/** camelRun's routes for an agent's mounts: the SDK's runtime, or calls of one's own (Builder's, under its lock). */
export type MountsApi = Pick<AgentRuntime, "mounts" | "setMounts">;
/**
 * Mount a draft volume in a builder agent at /bot, in place of the one there (or, with `replace: false`, only when
 * nothing is), unless it is already: first, so relative paths are the draft's; the agent's other mounts (its own
 * workspace, for the runtime's uploads and scratch) stay. Set apart from the agent's upsert, which refuses mounts that
 * differ from an existing agent's and keeps them when given none. Read, then written: callers keep one agent's mount
 * changes from interleaving (Builder.forOwner).
 */
export async function mountDraft(runtime: MountsApi, agentId: string, volume: { id: string }, { replace = true, mode = "rw" }: { replace?: boolean; mode?: "rw" | "ro" } = {}): Promise<boolean> {
  const mounts = await runtime.mounts(agentId);
  const current = mounts.find(mount => mount.path === DRAFT_MOUNT);
  // The same volume in another mode is mounted again in `mode` (`ro`: a shared bot's draft in a camel-builder, src/api/bot-managers.ts), even with replace false.
  if (current && (current.volumeId === volume.id ? (current.mode ?? "rw") === mode : !replace)) return false;
  await runtime.setMounts(agentId, [{ volumeId: volume.id, path: DRAFT_MOUNT, mode }, ...mounts.filter(mount => mount.path !== DRAFT_MOUNT)]);
  return true;
}

/** Take the draft at /bot out of a builder agent, when it is `volumeId`'s; its other mounts stay. */
export async function unmountDraft(runtime: MountsApi, agentId: string, volumeId: string): Promise<boolean> {
  const mounts = await runtime.mounts(agentId);
  if (!mounts.some(mount => mount.path === DRAFT_MOUNT && mount.volumeId === volumeId)) return false;
  await runtime.setMounts(agentId, mounts.filter(mount => mount.path !== DRAFT_MOUNT));
  return true;
}

/** The volume a builder agent has at /bot, as camelRun has it now; null when it has none. */
export async function mountedDraft(runtime: MountsApi, agentId: string): Promise<string | null> {
  return (await runtime.mounts(agentId)).find(mount => mount.path === DRAFT_MOUNT)?.volumeId ?? null;
}

/** Every file of a volume (its path with a leading /, and its size), page by page. */
async function listAll(volume: VolumeHandle): Promise<Array<{ path: string; size: number }>> {
  const listed: Array<{ path: string; size: number }> = [];
  let after: string | undefined;
  do {
    const page = await volume.list(after ? { after } : {});
    listed.push(...page.files);
    after = page.next;
  } while (after);
  return listed;
}

/** A draft as it was before a version's code was brought back into it (Drafts.bringBack), and how many are kept. */
const BEFORE_RESTORE = "before-restore:";
const RESTORE_KEEP = 5;
/** Files Drafts.write sends to camelRun at once (a template is 20 to 60 files). */
const WRITES_AT_ONCE = 8;
/** Which of Drafts.write's passes a file goes in: 0 module files, 1 a module's index.ts, 2 bot.ts and NOTES.md. */
const WRITE_PASS = (path: string) => path === "bot.ts" || path === "NOTES.md" ? 2 : /^lib\/[^/]+\/index\.ts$/.test(path) ? 1 : 0;

/** A write into the draft that stopped at a file camelRun refused: what was written, and what was not. */
export class DraftWriteError extends Error {
  readonly path: string;
  readonly written: string[];
  readonly notWritten: string[];
  constructor(path: string, reason: string, written: string[], notWritten: string[]) {
    const some = (paths: string[]) => paths.length <= 6 ? paths.join(", ") : `${paths.slice(0, 6).join(", ")} and ${paths.length - 6} more`;
    // A module whose index.ts is written counts as there: use_template adds nothing to a bot that has it, so a bot.ts or
    // NOTES.md that did not follow it is the builder's to finish by hand when use_template says the modules are there.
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
}

/** A draft as a project's files have it (read at one seq, or a snapshot's): what can be the bot's, and what can't. */
export function draftOf(read: ProjectFile[]): Draft {
  const files: Record<string, string> = {};
  const problems: Draft["problems"] = [];
  const ignored: string[] = [];
  for (const file of read) {
    const path = file.path.replace(/^\//, "");
    try { filePath(path); } catch { ignored.push(path); continue; }
    if (file.size > BUNDLE_LIMITS.fileBytes) problems.push({ file: path, message: `A file is at most ${BUNDLE_LIMITS.fileBytes} bytes` });
    else if (file.text === undefined) problems.push({ file: path, message: "Not UTF-8 text" });
    else files[path] = file.text;
  }
  if (Object.keys(files).length > BUNDLE_LIMITS.files) return { files: {}, problems: [...problems, { message: `A bot has at most ${BUNDLE_LIMITS.files} files` }], ignored };
  return { files, problems, ignored };
}

/** A bot's draft as a camelRun project, with the bot it is, and who saves it (the person camel-builder works for). */
export class DraftProject extends Project {
  readonly bot: { id: string; name: string };
  readonly by: string | undefined;
  constructor(volume: VolumeHandle, bot: { id: string; name: string }, by?: string) { super(volume); this.bot = bot; this.by = by; }
}

/**
 * Each bot's draft: a camelRun project (a volume of its own), which its owner's builder agent works in with camelRun's
 * file tools while the bot is open (mounted at /bot), and camel-bots reads with its API key when the agent checks,
 * previews or saves. Saving publishes the project (a snapshot, read and checked), which is then the bot's saved code; a
 * release pins its own snapshot of what it bundled (docs/source-in-camelrun.md). camel-bots keeps no source, only
 * the bundle each version runs; the web app and releases read snapshots, never the live volume.
 */
export class Drafts {
  private readonly db: Db;
  private readonly runtime: AgentRuntime;
  /** A bot's draft project's key (draftKey). */
  private readonly keyOf: (bot: string) => string;
  constructor(db: Db, runtime: AgentRuntime, keyOf: (bot: string) => string) { this.db = db; this.runtime = runtime; this.keyOf = keyOf; }

  /**
   * The bot's draft volume, made the first time it is needed (its project's key makes it once, whichever node asks)
   * and seeded with the bot's saved code. Bots whose draft was made before projects keep their volume.
   */
  async volume(bot: string): Promise<VolumeHandle> {
    const known = (await this.db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0]?.draft_volume;
    if (known) return this.runtime.volume(known);
    // A bot with no project yet has never been saved: its saved code is the template.
    const project = await reach(() => this.runtime.projects.create({
      key: this.keyOf(bot), name: `camel-bots draft ${bot}`,
      template: { [ENTRY]: TEMPLATE },
    }));
    // The saved code is the volume as seeded; the first to record it wins.
    const seq = (await reach(() => project.volume.info())).seq ?? 0;
    const { rows } = await this.db.query(`
      update app_bots set saved_seq = case when draft_volume is null then $3 else saved_seq end, draft_volume = coalesce(draft_volume, $2)
      where bot = $1 returning draft_volume`, [bot, project.id, seq]);
    if (!rows[0]) throw new Error(`No bot ${bot}`);
    return this.runtime.volume(rows[0].draft_volume);
  }

  /**
   * The bot's saved code (what the web app shows and a release bundles): the snapshot the last save (or a rollback)
   * recorded, read from camelRun; the template while it was never saved.
   */
  async saved(bot: string): Promise<{ files: Record<string, string>; snapshot: string | null }> {
    const { rows: [row] } = await this.db.query("select draft_volume, saved_snapshot from app_bots where bot = $1", [bot]);
    if (!row?.saved_snapshot) return { files: { [ENTRY]: TEMPLATE }, snapshot: null };
    return { files: await this.snapshotFiles(row.draft_volume, row.saved_snapshot), snapshot: row.saved_snapshot };
  }

  /** A version's sources, from its pinned snapshot; null when they were not recorded (or there is no such version). */
  async version(bot: string, version: number): Promise<Record<string, string> | null> {
    const { rows: [row] } = await this.db.query(
      "select b.draft_volume, v.snapshot from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = $2", [bot, version]);
    return row?.snapshot ? this.snapshotFiles(row.draft_volume, row.snapshot) : null;
  }

  /** Saved and released contents, including files draftOf leaves out. Equal copies may have different snapshot ids. */
  async savedMatchesVersion(bot: string, version: number): Promise<boolean> {
    const { rows: [row] } = await this.db.query(`select b.draft_volume, b.saved_snapshot, v.snapshot
      from app_bots b join bot_versions v using (bot) where b.bot = $1 and v.version = $2`, [bot, version]);
    if (!row?.saved_snapshot || !row.snapshot) return false;
    if (row.saved_snapshot === row.snapshot) return true;
    const volume = this.runtime.volume(row.draft_volume);
    const hashes = async (snapshot: string) => Object.fromEntries(
      (await reach(() => volume.readAll({ snapshot }))).files.map(file => [file.path, file.sha256]));
    const [saved, released] = await Promise.all([hashes(row.saved_snapshot), hashes(row.snapshot)]);
    return isDeepStrictEqual(saved, released);
  }

  /** Each version's paths, for the versions given that have a snapshot; a version whose listing failed is left out. */
  async versionPaths(bot: string, versions: number[]): Promise<Map<number, string[]>> {
    const { rows } = await this.db.query(
      "select v.version, v.snapshot, b.draft_volume from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = any($2) and v.snapshot is not null", [bot, versions]);
    const listed = await Promise.all(rows.map(async row => {
      try { return [row.version as number, Object.keys(await this.snapshotFiles(row.draft_volume, row.snapshot)).sort()] as const; }
      catch { return null; }
    }));
    return new Map(listed.filter(entry => entry !== null));
  }

  /**
   * Pin the saved snapshot read for a release. Sending its files again can exceed the SDK's transport limit even
   * within BUNDLE_LIMITS. The immutable snapshot already holds exactly what was checked; the live draft may differ.
   * Without a saved snapshot (the template), make one from the checked files. A base snapshot keeps every file,
   * including scratch files and bytes draftOf leaves out, with the supplied files overriding it.
   */
  async pinRelease(bot: string, version: number, files: Record<string, string>, savedSnapshot?: string | null | { baseSnapshot: string; removed?: readonly string[] }, volume?: VolumeHandle): Promise<string> {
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
        // A text decoder can drop a BOM. Preserve original bytes whenever text cannot round-trip exactly.
        contents[path] = createHash("sha256").update(content).digest("hex") === file.sha256 ? content
          : (await reach(() => volume.read(file.path, { snapshot: savedSnapshot.baseSnapshot }))).data;
        if (overrides[path] === file.text) delete overrides[path];
      }
    }
    // A template update that dropped a file (its fix removed it) takes it out of the copy of the base, too.
    for (const path of savedSnapshot?.removed ?? []) delete contents[path];
    Object.assign(contents, overrides);
    const snapshot = await reach(() => volume.snapshot(withFiles(`release:v${version}`, contents, { pinned: true, labels: { release: `v${version}` } })));
    return snapshot.id;
  }

  /** Pin once, relabel on allocation retries, and remove a newly made snapshot if no version kept it. */
  async withReleaseSnapshot<T>(bot: string, files: Record<string, string>,
    savedSnapshot: string | null | { baseSnapshot: string; removed?: readonly string[] } | undefined,
    work: (pin: (version: number) => Promise<string>) => Promise<T>): Promise<T> {
    const volume = await this.volume(bot);
    let snapshot: string | undefined;
    try {
      return await work(async version => {
        snapshot = await this.pinRelease(bot, version, files, snapshot ?? savedSnapshot, volume);
        return snapshot;
      });
    } catch (error) {
      if (snapshot && typeof savedSnapshot !== "string") {
        // A lost commit response can still have stored this snapshot. Never delete sources a version uses.
        try {
          const kept = (await this.db.query("select 1 from bot_versions where bot = $1 and snapshot = $2", [bot, snapshot])).rowCount;
          if (!kept) await reach(() => volume.deleteSnapshot(snapshot!));
        } catch {
          // Cleanup must not hide the publish error. If the lookup failed, leave the snapshot alone.
        }
      }
      throw error;
    }
  }

  /**
   * Make the draft a version's code (a rollback): camelRun restores the snapshot in place. Its seq after, which is then
   * the saved code's.
   */
  async restore(bot: string, snapshot: string): Promise<number> {
    const volume = await this.volume(bot);
    return (await reach(() => volume.restore(snapshot))).seq;
  }

  /**
   * Bring a version's code back into the draft (not the saved code), for the builder to fix one that no longer runs:
   * the draft as it was is kept first, as a `before-restore:` snapshot (the last RESTORE_KEEP of them).
   */
  async bringBack(bot: string, version: number, snapshot: string) {
    const volume = await this.volume(bot);
    await reach(() => volume.snapshot({ name: `${BEFORE_RESTORE}v${version}:${new Date().toISOString()}` }));
    await reach(() => volume.restore(snapshot));
    const kept = (await reach(() => volume.snapshots())).filter(entry => entry.name.startsWith(BEFORE_RESTORE)).sort((a, b) => a.createdAt - b.createdAt);
    await Promise.all(kept.slice(0, Math.max(0, kept.length - RESTORE_KEEP)).map(entry => volume.deleteSnapshot(entry.id)));
  }

  /** A snapshot's files that are the bot's, as text by path: a save's snapshot is the whole draft, scratch files too. */
  private async snapshotFiles(volume: string, snapshot: string): Promise<Record<string, string>> {
    return draftOf((await reach(() => this.runtime.volume(volume).readAll({ snapshot }))).files).files;
  }


  /**
   * A scratch copy of `files` for a self-healing attempt (src/ops/healer.ts): a camelRun project of its own, keyed by
   * the bot and the attempt, never the bot's draft. Its files as they are now (what can be the bot's), and its removal.
   */
  async scratch(bot: string, attempt: string, files: Record<string, string>): Promise<{ id: string; files(): Promise<Record<string, string>>; remove(): Promise<void> }> {
    const project = await reach(() => this.runtime.projects.create({ key: `heal-${this.keyOf(bot)}-${attempt}`, name: `camel-bots heal ${bot} ${attempt}`, template: files }));
    const volume = this.runtime.volume(project.id);
    return {
      id: project.id,
      files: async () => draftOf((await reach(() => volume.readAll())).files).files,
      remove: () => volume.delete().catch((error: { status?: number }) => { if (error.status !== 404) throw error; }),
    };
  }

  /** The draft as `read` has it, and each of its files' versions: what `write` takes to change only files left as read. */
  async readVersions(bot: string): Promise<{ draft: Draft; versions: Record<string, number> }> {
    const volume = await this.volume(bot);
    const read = await reach(() => volume.readAll());
    return { draft: draftOf(read.files), versions: Object.fromEntries(read.files.map(file => [file.path.replace(/^\//, ""), file.version])) };
  }

  /**
   * Write files into the draft (camel-bots' own writes, as use_template's), each only while it is as read: `version` the
   * version `readVersions` gave, 0 for a file that must not be there yet. A few at a time, in three passes so that a
   * stop leaves a draft a retry can finish: the files of the modules, then each module's index.ts (a module is there
   * once its index.ts is), then bot.ts and NOTES.md, which say what the bot is made of. The paths written, and those
   * changed meanwhile (by the agent's file tools, say), which are left as they are. Past that, a file camelRun
   * refuses stops the write: no file is taken after it, and a DraftWriteError says what was and wasn't written.
   */
  async write(bot: string, files: ReadonlyArray<{ path: string; content: string; version: number }>): Promise<{ written: string[]; changed: string[] }> {
    for (const file of files) filePath(file.path);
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

  /** The draft as of one change number, read at once. */
  async read(bot: string): Promise<Draft> {
    const volume = await this.volume(bot);
    try { return draftOf((await volume.readAll()).files); }
    catch (error) {
      if ((error as { status?: number }).status !== 413) throw error;
      return { files: {}, problems: [{ message: `The draft is too large to read (${(error as Error).message}): keep only the bot's files in /bot` }], ignored: [] };
    }
  }


  /**
   * What a builder sees as it opens the bot: the first `limits.files` of the draft's files (their paths in the bot, as
   * under /bot) and how many more there are, and the start of its NOTES.md (`limits.notesBytes` of it at most, read
   * as no more). The volume is made first when the bot has none yet.
   */
  async glance(bot: string, limits: { files: number; notesBytes: number }): Promise<{ files: string[]; moreFiles?: number; notes: string | null }> {
    const volume = await this.volume(bot);
    const listed = await listAll(volume);
    const files = listed.map(file => file.path.replace(/^\//, ""));
    const notesFile = listed.find(file => file.path === "/NOTES.md");
    let notes: string | null = null;
    if (notesFile) {
      const cut = notesFile.size > limits.notesBytes;
      const { data } = await volume.read("NOTES.md", cut ? { range: [0, limits.notesBytes] } : {});
      // A character the cut split in two is left out.
      notes = new TextDecoder().decode(data).replace(/�+$/, "");
      if (cut) notes += "\n… (cut here: read /bot/NOTES.md for the rest)";
    }
    return { files: files.slice(0, limits.files), ...(files.length > limits.files ? { moreFiles: files.length - limits.files } : {}), notes };
  }

  /** Whether the draft has changes its saved code doesn't (it changed since it was last saved); false with no draft. */
  async unsaved(bot: string): Promise<boolean> {
    const { rows } = await this.db.query("select draft_volume, saved_seq from app_bots where bot = $1", [bot]);
    if (!rows[0]?.draft_volume) return false;
    return ((await this.runtime.volume(rows[0].draft_volume).info()).seq ?? 0) !== Number(rows[0].saved_seq ?? -1);
  }

  /** Remove one file from the draft if it is still at `version`; returns false on 412 version conflict. */
  async removeFile(bot: string, path: string, version: number): Promise<boolean> {
    filePath(path);
    const volume = await this.volume(bot);
    try {
      await reach(() => volume.remove(path, { version }));
      return true;
    } catch (error) {
      if ((error as { status?: number }).status === 412) return false;
      throw error;
    }
  }

  /** Delete the bot's volume, when it has one. */
  async remove(bot: string) {
    const { rows } = await this.db.query("select draft_volume from app_bots where bot = $1", [bot]);
    if (!rows[0]?.draft_volume) return;
    await this.runtime.volume(rows[0].draft_volume).delete().catch((error: { status?: number }) => { if (error.status !== 404) throw error; });
  }
}
