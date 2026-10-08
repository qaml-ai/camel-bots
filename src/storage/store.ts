import { mkdir } from "node:fs/promises";
import type pg from "pg";
import { BotDatabase, type CompactionPolicy, type StorageLimits } from "./bot-database.ts";
import type { ObjectStore } from "./object-store.ts";
import { NotOwner, type Ownership, type Route } from "./ownership.ts";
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
