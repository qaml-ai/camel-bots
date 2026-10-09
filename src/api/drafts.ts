import type { AgentRuntime, VolumeHandle } from "@camelai/run";
import { transaction, type Db } from "../db.ts";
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

/** How many times a read starts over because the agent changed the draft while it was being read. */
const READ_ATTEMPTS = 5;

export interface Draft {
  /** The volume's change number the files were read at. */
  seq: number;
  /** Every file that can be part of the bot (sources and notes), by path. */
  files: Record<string, string>;
  /** What stops the files from being the bot's: too many, too large. */
  problems: Array<{ file?: string; message: string }>;
  /** Files that cannot be part of a bot (their path or kind), left out. */
  ignored: string[];
}

/**
 * Each bot's draft: a camelRun volume of its own, which its owner's builder agent works in with camelRun's file tools
 * while the bot is open (mounted at /bot), and camel-bots reads with its API key when the agent checks, previews or
 * saves. The saved code is
 * camel-bots' own (bot_files): the web app and releases never read the volume.
 */
export class Drafts {
  private readonly db: Db;
  private readonly runtime: AgentRuntime;
  constructor(db: Db, runtime: AgentRuntime) { this.db = db; this.runtime = runtime; }

  /**
   * The bot's volume, made the first time it is needed and seeded with the bot's saved code, under the bot's row lock
   * so two nodes never make two.
   */
  async volume(bot: string): Promise<VolumeHandle> {
    const known = (await this.db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0]?.draft_volume;
    if (known) return this.runtime.volume(known);
    return transaction(this.db, async sql => {
      const { rows } = await sql.query("select draft_volume from app_bots where bot = $1 for update", [bot]);
      if (!rows[0]) throw new Error(`No bot ${bot}`);
      if (rows[0].draft_volume) return this.runtime.volume(rows[0].draft_volume);
      const volume = this.runtime.volume((await this.runtime.createVolume({ name: `camel-bots draft ${bot}` })).id);
      const saved = await sql.query("select path, content from bot_files where bot = $1", [bot]);
      await Promise.all(saved.rows.map(row => volume.write(row.path, row.content, { contentType: "text/plain" })));
      // The saved code is the volume as seeded.
      await sql.query("update app_bots set draft_volume = $2, saved_seq = $3 where bot = $1", [bot, volume.id, (await volume.info()).seq]);
      return volume;
    });
  }

  /**
   * The draft as of one change number: listed and read, then read again from the start if the agent changed it
   * meanwhile.
   */
  async read(bot: string): Promise<Draft> {
    const volume = await this.volume(bot);
    for (let attempt = 1; ; attempt++) {
      const seq = (await volume.info()).seq ?? 0;
      const listed = await listAll(volume);
      const problems: Draft["problems"] = [];
      const ignored: string[] = [];
      const wanted: string[] = [];
      for (const { path: absolute, size } of listed) {
        const path = absolute.replace(/^\//, "");
        try { filePath(path); } catch { ignored.push(path); continue; }
        if (size > BUNDLE_LIMITS.fileBytes) problems.push({ file: path, message: `A file is at most ${BUNDLE_LIMITS.fileBytes} bytes` });
        else wanted.push(path);
      }
      if (wanted.length > BUNDLE_LIMITS.files) {
        problems.push({ message: `A bot has at most ${BUNDLE_LIMITS.files} files` });
        wanted.length = 0;
      }
      const contents = await Promise.all(wanted.map(path => volume.readText(path)));
      if (((await volume.info()).seq ?? 0) === seq) {
        return { seq, files: Object.fromEntries(wanted.map((path, index) => [path, contents[index]])), problems, ignored };
      }
      if (attempt === READ_ATTEMPTS) throw new Error("The draft kept changing while it was read; try again");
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
    const listed = (await listAll(volume)).map(file => file.path.replace(/^\//, ""));
    await Promise.all([
      ...Object.entries(files).map(([path, content]) => volume.write(path, content, { contentType: "text/plain" })),
      ...listed.filter(path => !Object.hasOwn(files, path)).map(path => volume.remove(path).catch((error: { status?: number }) => { if (error.status !== 404) throw error; })),
    ]);
    await this.db.query("update app_bots set saved_seq = $2 where bot = $1", [bot, (await volume.info()).seq ?? 0]);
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
