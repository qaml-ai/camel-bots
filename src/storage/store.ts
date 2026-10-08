import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import { BOT_ID, BotDatabase, type CompactionPolicy, type StorageLimits } from "./bot-database.ts";
import { destroyLog } from "./log.ts";
import type { ObjectStore } from "./object-store.ts";
import { NotOwner, type Claim, type Ownership, type Route } from "./ownership.ts";
import { SqliteWorkers } from "./worker-pool.ts";

export interface BotStoreOptions {
  db: pg.Pool;
  objects: ObjectStore;
  ownership: Ownership;
  /** Where this node keeps its bots' local files. */
  dir: string;
  /** The SQLite worker threads its bots' databases run on (default: a pool of its own, closed with the store). */
  workers?: SqliteWorkers;
  limits?: Partial<StorageLimits>;
  compaction?: Partial<CompactionPolicy>;
}

/**
 * The bots one node serves. `open` acquires a bot and rebuilds its database (or throws NotOwner, naming the node that
 * has it); when the node fences itself every database is closed, and the next `open` acquires again.
 */
export class BotStore {
  private readonly options: BotStoreOptions & { workers: SqliteWorkers };
  private readonly ownWorkers: boolean;
  private readonly bots = new Map<string, Promise<BotDatabase>>();

  constructor(options: BotStoreOptions) {
    this.ownWorkers = !options.workers;
    this.options = { ...options, workers: options.workers ?? new SqliteWorkers() };
    options.ownership.onFence(() => this.dropAll());
  }

  /** Where `bot`'s events go: "self" (then `open` it here) or the node that serves it. */
  route(bot: string): Promise<Route> { return this.options.ownership.route(bot); }

  /** The database of a bot this node serves, acquiring and restoring it when it does not yet. */
  async open(bot: string): Promise<BotDatabase> {
    const cached = this.bots.get(bot);
    if (cached) {
      const database = await cached.catch(() => undefined);
      if (database && this.options.ownership.holds(database.claim)) return database;
      if (this.bots.get(bot) === cached) this.drop(bot, database);
    }
    const opening = (async () => {
      const { ownership } = this.options;
      const taken = await ownership.acquire(bot);
      if ("owner" in taken) throw new NotOwner(bot, taken.owner);
      await mkdir(this.options.dir, { recursive: true });
      try {
        return await BotDatabase.open({ ...this.options, bot, claim: taken.claim });
      } catch (error) {
        await ownership.release(taken.claim).catch(() => {});
        throw error;
      }
    })();
    this.bots.set(bot, opening);
    opening.catch(() => { if (this.bots.get(bot) === opening) this.bots.delete(bot); });
    return opening;
  }

  /** Stop serving a bot and let any node take it at once (a snapshot first, so the next owner replays little). */
  async release(bot: string, options: { compact?: boolean } = {}) {
    const opening = this.bots.get(bot);
    if (!opening) return;
    this.bots.delete(bot);
    const database = await opening.catch(() => undefined);
    if (!database) return;
    if (options.compact !== false) await database.compact().catch(error => console.error(JSON.stringify({ type: "bot_compaction_failed", bot, error: (error as Error).message })));
    database.close();
    await this.options.ownership.release(database.claim);
  }

  /**
   * Delete a bot's storage for good: close it here, delete its local file, its log, its snapshot record and ownership
   * row (one transaction under its claim), then its snapshot objects. It runs on the bot's owner: it takes the bot when
   * this node does not hold it and no live node does, and throws NotOwner (naming the owner, to forward to) when another
   * live node does. Idempotent: destroying a bot that has nothing left succeeds. Opening it afterwards starts it empty.
   *
   * Snapshot objects whose deletion fails, or that a fenced owner uploads afterwards, belong to no bot in `bot_owners`,
   * so snapshot GC deletes them after its grace period.
   */
  async destroy(bot: string): Promise<void> {
    if (!BOT_ID.test(bot)) throw new Error(`Bad bot id: ${bot}`);
    const { ownership, db, objects, dir } = this.options;
    const opening = this.bots.get(bot);
    this.bots.delete(bot);
    const database = await opening?.catch(() => undefined);
    let claim: Claim | undefined = database && ownership.holds(database.claim) ? database.claim : undefined;
    await database?.close();
    if (!claim) {
      const taken = await ownership.acquire(bot);
      if ("owner" in taken) throw new NotOwner(bot, taken.owner);
      claim = taken.claim;
    }
    for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(join(dir, `${bot}.sqlite${suffix}`), { force: true });
    await destroyLog(db, claim);
    // Its row is gone: this forgets the claim.
    await ownership.release(claim);
    const keys: string[] = [];
    for await (const object of objects.list(`snapshots/${bot}/`)) keys.push(object.key);
    for (const key of keys) await objects.delete(key);
  }

  private drop(bot: string, database: BotDatabase | undefined) {
    this.bots.delete(bot);
    database?.close();
  }

  private dropAll() {
    for (const [bot, opening] of this.bots) {
      this.bots.delete(bot);
      void opening.then(database => database.close(), () => {});
    }
  }

  /** Release every bot (with a snapshot each) and close. */
  async close() {
    await Promise.all([...this.bots.keys()].map(bot => this.release(bot)));
    if (this.ownWorkers) await this.options.workers.close();
  }
}
