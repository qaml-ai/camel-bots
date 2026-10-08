import type pg from "pg";
import type { ObjectStore } from "./object-store.ts";
import type { Claim, Ownership } from "./ownership.ts";

/** The lease one node holds to collect snapshots (bot ids cannot contain ":"). */
export const SNAPSHOT_GC_ACTOR = "gc:snapshots";

const KEY = /^snapshots\/([A-Za-z0-9_-]+)\/(\d+)-(\d+)\.sqlite\.gz$/;

export interface SnapshotGcOptions {
  db: pg.Pool;
  objects: ObjectStore;
  /** Objects written more recently than this are never deleted (an upload whose record is still to come). Default 24 h. */
  graceMs?: number;
  /** How many of each bot's newest snapshots stay, referenced or not, while the bot exists. Default 2. */
  keep?: number;
}

/**
 * Delete snapshot objects nothing needs: those `bot_snapshots` does not name (superseded by a newer snapshot, or uploaded
 * by an owner that was fenced before recording it), once older than the grace period, keeping each bot's newest `keep`
 * (by log position, then epoch) while the bot exists (it has a `bot_owners` row; a destroyed bot keeps none). The one
 * `bot_snapshots` names is never deleted. Keys it does not recognize are left.
 * `holds` is checked before each deletion, so a collector that lost its lease stops.
 */
export async function collectSnapshots(options: SnapshotGcOptions & { now?: number; holds?: () => boolean }): Promise<{ deleted: string[]; kept: number }> {
  const graceMs = options.graceMs ?? 24 * 60 * 60_000, keep = options.keep ?? 2, now = options.now ?? Date.now();
  // Read first: a snapshot recorded after this is newer than the grace period, so nothing here can delete it.
  const referenced = new Set((await options.db.query<{ key: string }>("select key from bot_snapshots")).rows.map(row => row.key));
  // A bot with no ownership row was destroyed (or never opened, so it has no snapshots): none of its objects stay.
  const bots = new Set((await options.db.query<{ bot: string }>("select bot from bot_owners")).rows.map(row => row.bot));
  const byBot = new Map<string, Array<{ key: string; seq: number; epoch: number; modified: Date }>>();
  for await (const object of options.objects.list("snapshots/")) {
    const match = KEY.exec(object.key);
    if (!match) continue;
    const [, bot, seq, epoch] = match;
    const objects = byBot.get(bot) ?? [];
    objects.push({ key: object.key, seq: Number(seq), epoch: Number(epoch), modified: object.modified });
    byBot.set(bot, objects);
  }
  const deleted: string[] = [];
  let kept = 0;
  for (const [bot, objects] of byBot) {
    objects.sort((a, b) => b.seq - a.seq || b.epoch - a.epoch);
    const keeping = bots.has(bot) ? keep : 0;
    for (const [index, object] of objects.entries()) {
      if (index < keeping || referenced.has(object.key) || now - object.modified.getTime() < graceMs) { kept++; continue; }
      if (options.holds && !options.holds()) return { deleted, kept };
      await options.objects.delete(object.key);
      deleted.push(object.key);
    }
  }
  return { deleted, kept };
}

/**
 * Collects snapshots every `intervalMs` (default an hour) on whichever node holds the `gc:snapshots` lease; every node
 * runs one, and the others skip their turn.
 */
export class SnapshotGc {
  private readonly options: SnapshotGcOptions & { ownership: Ownership; intervalMs: number };
  private claim?: Claim;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<unknown>;

  constructor(options: SnapshotGcOptions & { ownership: Ownership; intervalMs?: number }) {
    this.options = { ...options, intervalMs: options.intervalMs ?? 60 * 60_000 };
  }

  start() {
    this.timer ??= setInterval(() => void this.run(), this.options.intervalMs);
    this.timer.unref();
  }

  /** One collection, if this node holds (or can take) the lease; undefined when another node does. */
  run(now?: number): Promise<{ deleted: string[]; kept: number } | undefined> {
    const run = (this.running ??= this.collect(now).catch(error => {
      console.error(JSON.stringify({ type: "snapshot_gc_failed", error: (error as Error).message }));
      return undefined;
    }).finally(() => { this.running = undefined; })) as Promise<{ deleted: string[]; kept: number } | undefined>;
    return run;
  }

  private async collect(now?: number) {
    const { ownership } = this.options;
    if (!this.claim || !ownership.holds(this.claim)) {
      const taken = await ownership.acquire(SNAPSHOT_GC_ACTOR);
      if (!("claim" in taken)) return undefined;
      this.claim = taken.claim;
    }
    const claim = this.claim;
    const result = await collectSnapshots({ ...this.options, now, holds: () => ownership.holds(claim) });
    console.log(JSON.stringify({ type: "metric", name: "snapshot_gc", deleted: result.deleted.length, kept: result.kept }));
    return result;
  }

  stop() { clearInterval(this.timer); }
}
