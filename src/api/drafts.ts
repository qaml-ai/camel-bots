import { createHash } from "node:crypto";
import { Project, type AgentRuntime, type ProjectFile, type VolumeHandle } from "@camelai/run";
import type { Db } from "../db.ts";
import { BUNDLE_LIMITS } from "../runtime/index.ts";
import { ENTRY, filePath, sourceHash, TEMPLATE } from "./bots.ts";
import { ApiError } from "./http.ts";

/** What migrate-source does (or did) for one bot. */
export interface MigrationPlan { bot: string; project: "existing" | "new"; versions: number[]; saved: "none" | "own" | `version ${number}` }

/**
 * A snapshot made from `files` (camelRun writes them as its own, never touching the live volume), pinned and labelled
 * when asked. The SDK's snapshot options name these once camelRun's pinned snapshots ship in it.
 */
function withFiles(name: string, files: Record<string, string>, options: { pinned?: boolean; labels?: Record<string, string> }) {
  return { name, files: Object.fromEntries(Object.entries(files).map(([path, content]) => [`/${path}`, content])), ...options } as { name: string };
}

/**
 * A call to camelRun about a bot's source: when camelRun can't be reached (or fails), a 503 the web app and the
 * builder show as such. Running bots never call it.
 */
async function reach<T>(call: () => Promise<T>): Promise<T> {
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
export async function mountDraft(runtime: MountsApi, agentId: string, volume: { id: string }, { replace = true }: { replace?: boolean } = {}): Promise<boolean> {
  const mounts = await runtime.mounts(agentId);
  const current = mounts.find(mount => mount.path === DRAFT_MOUNT);
  if (current && (!replace || (current.volumeId === volume.id && current.mode === "rw"))) return false;
  await runtime.setMounts(agentId, [{ volumeId: volume.id, path: DRAFT_MOUNT, mode: "rw" }, ...mounts.filter(mount => mount.path !== DRAFT_MOUNT)]);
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

/** A bot's draft as a camelRun project, with the bot it is. */
export class DraftProject extends Project {
  readonly bot: { id: string; name: string };
  constructor(volume: VolumeHandle, bot: { id: string; name: string }) { super(volume); this.bot = bot; }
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
    // A bot with no project yet has never been saved: its saved code is the template, or (before migrate-source) the
    // legacy table's.
    const legacy = await this.db.query("select path, content from bot_files where bot = $1", [bot]);
    const project = await reach(() => this.runtime.projects.create({
      key: this.keyOf(bot), name: `camel-bots draft ${bot}`,
      template: legacy.rows.length ? Object.fromEntries(legacy.rows.map(row => [row.path, row.content])) : { [ENTRY]: TEMPLATE },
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
    await this.migrate(bot);
    const { rows: [row] } = await this.db.query("select draft_volume, saved_snapshot from app_bots where bot = $1", [bot]);
    if (!row?.saved_snapshot) return { files: { [ENTRY]: TEMPLATE }, snapshot: null };
    return { files: await this.snapshotFiles(row.draft_volume, row.saved_snapshot), snapshot: row.saved_snapshot };
  }

  /** A version's sources, from its pinned snapshot; null when they were not recorded (or there is no such version). */
  async version(bot: string, version: number): Promise<Record<string, string> | null> {
    await this.migrate(bot);
    const { rows: [row] } = await this.db.query(
      "select b.draft_volume, v.snapshot from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = $2", [bot, version]);
    return row?.snapshot ? this.snapshotFiles(row.draft_volume, row.snapshot) : null;
  }

  /** Each version's paths, for the versions given that have a snapshot; a version whose listing failed is left out. */
  async versionPaths(bot: string, versions: number[]): Promise<Map<number, string[]>> {
    await this.migrate(bot);
    const { rows } = await this.db.query(
      "select v.version, v.snapshot, b.draft_volume from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = any($2) and v.snapshot is not null", [bot, versions]);
    const listed = await Promise.all(rows.map(async row => {
      try { return [row.version as number, Object.keys(await this.snapshotFiles(row.draft_volume, row.snapshot)).sort()] as const; }
      catch { return null; }
    }));
    return new Map(listed.filter(entry => entry !== null));
  }

  /**
   * Keep `files` (checked and bundled for a release) as a pinned snapshot of the bot's project, labelled with the
   * version it is for: publish's pruning never deletes it.
   */
  async pinRelease(bot: string, version: number, files: Record<string, string>): Promise<string> {
    const volume = await this.volume(bot);
    const snapshot = await reach(() => volume.snapshot(withFiles(`release:v${version}`, files, { pinned: true, labels: { release: `v${version}` } })));
    return snapshot.id;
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
   * Move a bot's source from the legacy tables (bot_files, bot_version_files) into camelRun: each recorded version a
   * pinned snapshot of exactly its files, and the saved code the matching version's snapshot or one of its own. Every
   * snapshot is read back and checked (paths and sha256) before its id is recorded; a mismatch records nothing and
   * throws. The legacy rows stay (phase 2 drops the tables). Without `apply`, only what it would do.
   */
  async migrate(bot: string, { apply = true }: { apply?: boolean } = {}): Promise<MigrationPlan> {
    const [{ rows: versions }, { rows: saved }, { rows: [row] }] = await Promise.all([
      this.db.query(`
        select f.version, f.path, f.content from bot_version_files f join bot_versions v using (bot, version)
        where f.bot = $1 and v.snapshot is null order by f.version`, [bot]),
      this.db.query("select f.path, f.content from bot_files f join app_bots b using (bot) where f.bot = $1 and b.saved_snapshot is null", [bot]),
      this.db.query("select draft_volume from app_bots where bot = $1", [bot]),
    ]);
    const byVersion = new Map<number, Record<string, string>>();
    for (const entry of versions) byVersion.set(entry.version, { ...byVersion.get(entry.version), [entry.path]: entry.content });
    const savedFiles = saved.length ? Object.fromEntries(saved.map(entry => [entry.path, entry.content])) : null;
    const same = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([path, content]) => b[path] === content);
    const reuse = savedFiles ? [...byVersion].findLast(([, files]) => same(files, savedFiles))?.[0] ?? null : null;
    const plan: MigrationPlan = { bot, project: row?.draft_volume ? "existing" : "new", versions: [...byVersion.keys()], saved: !savedFiles ? "none" : reuse !== null ? `version ${reuse}` : "own" };
    if (!apply || (!byVersion.size && !savedFiles)) return plan;
    const volume = await this.volume(bot);
    const record = async (name: string, files: Record<string, string>, options: { pinned?: boolean; labels?: Record<string, string> }) => {
      const snapshot = await reach(() => volume.snapshot(withFiles(name, files, options)));
      const read = (await reach(() => volume.readAll({ snapshot: snapshot.id }))).files;
      const expected = Object.entries(files).map(([path, content]) => [`/${path}`, createHash("sha256").update(content).digest("hex")]).sort();
      const got = read.map(file => [file.path, file.sha256]).sort();
      if (JSON.stringify(got) !== JSON.stringify(expected)) {
        await volume.deleteSnapshot(snapshot.id).catch(() => {});
        throw new Error(`Bot ${bot}: snapshot ${name} does not read back as written`);
      }
      return snapshot.id;
    };
    const made = new Map<number, string>();
    for (const [version, files] of byVersion) {
      const id = await record(`release:v${version}`, files, { pinned: true, labels: { release: `v${version}`, migrated: "1" } });
      await this.db.query("update bot_versions set snapshot = $3 where bot = $1 and version = $2 and snapshot is null", [bot, version, id]);
      made.set(version, id);
    }
    if (savedFiles) {
      const id = reuse !== null ? made.get(reuse)! : await record("published:migrated", savedFiles, { labels: { migrated: "1" } });
      await this.db.query("update app_bots set saved_snapshot = $2, saved_hash = $3 where bot = $1 and saved_snapshot is null", [bot, id, sourceHash(savedFiles)]);
    }
    return plan;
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
   * What is wrong with a bot's migrated source (migrate-source --verify): every version with legacy rows must have a
   * snapshot holding exactly those files (paths and sha256), and a bot with legacy saved code must have a saved
   * snapshot (the migrated one, or a later save's). An empty list when nothing is.
   */
  async verify(bot: string): Promise<string[]> {
    const [{ rows: legacy }, { rows: [row] }] = await Promise.all([
      this.db.query(`
        select v.version, v.snapshot, f.path, f.content from bot_version_files f join bot_versions v using (bot, version)
        where f.bot = $1 order by v.version`, [bot]),
      this.db.query("select draft_volume, saved_snapshot, exists (select 1 from bot_files f where f.bot = b.bot) as legacy_saved from app_bots b where bot = $1", [bot]),
    ]);
    const problems: string[] = [];
    if (row?.legacy_saved && !row.saved_snapshot) problems.push("saved code not migrated");
    const byVersion = new Map<number, { snapshot: string | null; files: Record<string, string> }>();
    for (const entry of legacy) {
      const known: { snapshot: string | null; files: Record<string, string> } = byVersion.get(entry.version) ?? { snapshot: entry.snapshot, files: {} };
      known.files[entry.path] = entry.content;
      byVersion.set(entry.version, known);
    }
    for (const [version, { snapshot, files }] of byVersion) {
      if (!snapshot) { problems.push(`v${version}: no snapshot`); continue; }
      const read = (await reach(() => this.runtime.volume(row.draft_volume).readAll({ snapshot }))).files;
      const expected = Object.entries(files).map(([path, content]) => [`/${path}`, createHash("sha256").update(content).digest("hex")]).sort();
      if (JSON.stringify(read.map(file => [file.path, file.sha256]).sort()) !== JSON.stringify(expected)) problems.push(`v${version}: snapshot ${snapshot} differs from bot_version_files`);
    }
    return problems;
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

  /** Delete the bot's volume, when it has one. */
  async remove(bot: string) {
    const { rows } = await this.db.query("select draft_volume from app_bots where bot = $1", [bot]);
    if (!rows[0]?.draft_volume) return;
    await this.runtime.volume(rows[0].draft_volume).delete().catch((error: { status?: number }) => { if (error.status !== 404) throw error; });
  }
}
