import { Project, type AgentRuntime, type ProjectFile, type VolumeHandle } from "@camelai/run";
import type { Db } from "../db.ts";
import { BUNDLE_LIMITS } from "../runtime/index.ts";
import { filePath } from "./bots.ts";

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

/** Make a volume's files exactly `files`: each written, every other file removed. */
async function replaceFiles(volume: VolumeHandle, files: Record<string, string>) {
  const listed = (await listAll(volume)).map(file => file.path.replace(/^\//, ""));
  await Promise.all([
    ...Object.entries(files).map(([path, content]) => volume.write(path, content, { contentType: "text/plain" })),
    ...listed.filter(path => !Object.hasOwn(files, path)).map(path => volume.remove(path).catch((error: { status?: number }) => { if (error.status !== 404) throw error; })),
  ]);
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
 * previews or saves. Saving publishes the project (a snapshot, read and checked) into camel-bots' own bot_files: the
 * web app and releases never read the volume.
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
    const saved = await this.db.query("select path, content from bot_files where bot = $1", [bot]);
    const project = await this.runtime.projects.create({
      key: this.keyOf(bot), name: `camel-bots draft ${bot}`,
      template: Object.fromEntries(saved.rows.map(row => [row.path, row.content])),
    });
    // The saved code is the volume as seeded; the first to record it wins.
    const seq = (await project.volume.info()).seq ?? 0;
    const { rows } = await this.db.query(`
      update app_bots set saved_seq = case when draft_volume is null then $3 else saved_seq end, draft_volume = coalesce(draft_volume, $2)
      where bot = $1 returning draft_volume`, [bot, project.id, seq]);
    if (!rows[0]) throw new Error(`No bot ${bot}`);
    return this.runtime.volume(rows[0].draft_volume);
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
   * Make the draft exactly `files` (a rollback's sources, now the saved code): each written, every other file removed,
   * and the saved code recorded as of the volume's change number after. A bot with no volume yet needs nothing: its
   * volume is seeded from the saved code when it is made.
   */
  async restore(bot: string, files: Record<string, string>) {
    const known = (await this.db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0]?.draft_volume;
    if (!known) return;
    const volume = this.runtime.volume(known);
    await replaceFiles(volume, files);
    await this.db.query("update app_bots set saved_seq = $2 where bot = $1", [bot, (await volume.info()).seq ?? 0]);
  }

  /**
   * Bring a version's sources back into the draft (not the saved code), for the builder to fix one that no longer runs:
   * the draft as it was is kept first, as a `before-restore:` snapshot (the last RESTORE_KEEP of them). The volume is
   * made first when the bot has none yet.
   */
  async bringBack(bot: string, version: number, files: Record<string, string>) {
    const volume = await this.volume(bot);
    await volume.snapshot({ name: `${BEFORE_RESTORE}v${version}:${new Date().toISOString()}` });
    await replaceFiles(volume, files);
    const kept = (await volume.snapshots()).filter(snapshot => snapshot.name.startsWith(BEFORE_RESTORE)).sort((a, b) => a.createdAt - b.createdAt);
    await Promise.all(kept.slice(0, Math.max(0, kept.length - RESTORE_KEEP)).map(snapshot => volume.deleteSnapshot(snapshot.id)));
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
