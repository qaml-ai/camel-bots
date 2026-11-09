import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import { BOT_ID, BotDatabase, type CompactionPolicy, type ReopenState, type StorageLimits } from "./bot-database.ts";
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
  /** Close unused server SQLite handles after this many milliseconds (default five minutes). */
  idleMs?: number;
}

/**
 * The bots one node serves. `open` acquires a bot and rebuilds its database (or throws NotOwner, naming the node that
 * has it); when the node fences itself every database is closed, and the next `open` acquires again.
 */
export class BotStore {
  private readonly options: BotStoreOptions & { workers: SqliteWorkers };
  private readonly ownWorkers: boolean;
  private readonly bots = new Map<string, Promise<BotDatabase>>();
  private readonly idle = new Map<string, Promise<ReopenState | undefined>>();
  private readonly claims = new Map<string, Promise<Claim>>();
  private readonly idleTimer: ReturnType<typeof setInterval>;

  constructor(options: BotStoreOptions) {
    this.ownWorkers = !options.workers;
    this.options = { ...options, workers: options.workers ?? new SqliteWorkers() };
    options.ownership.onFence(() => { this.claims.clear(); this.idle.clear(); this.dropAll(); });
    this.idleTimer = setInterval(() => { void this.evictIdle().catch(error => console.error(JSON.stringify({ type: "store_eviction_failed", error: (error as Error).message }))); }, Math.max(1, Math.min(options.idleMs ?? 300_000, 60_000)));
    this.idleTimer.unref();
  }

  /** Where `bot`'s events go: "self" (then `open` it here) or the node that serves it. */
  route(bot: string): Promise<Route> { return this.options.ownership.route(storeGroup(bot)); }

  /** The database of a bot this node serves, acquiring and restoring it when it does not yet. */
  async open(bot: string): Promise<BotDatabase> {
    const group = storeGroup(bot);
    if (group !== bot) await this.claim(group);
    const cached = this.bots.get(bot);
    if (cached) {
      const database = await cached.catch(() => undefined);
      // Idle eviction may have removed and closed it while this await yielded.
      if (this.bots.get(bot) !== cached) return this.open(bot);
      if (database && this.options.ownership.holds(database.claim)) { database.touch(); return database; }
      if (this.bots.get(bot) === cached) this.drop(bot, database);
    }
    const opening = (async () => {
      const claim = await this.claim(bot);
      try {
        await mkdir(this.options.dir, { recursive: true });
        const idle = this.idle.get(bot);
        this.idle.delete(bot);
        const reopen = await idle;
        return await BotDatabase.open({ ...this.options, bot, claim }, reopen);
      } catch (error) {
        this.claims.delete(bot);
        await this.options.ownership.release(claim).catch(() => {});
        throw error;
      }
    })();
    this.bots.set(bot, opening);
    opening.catch(() => { if (this.bots.get(bot) === opening) this.bots.delete(bot); });
    return opening;
  }

  /** Stop serving a bot and let any node take it at once (a snapshot first, so the next owner replays little). */
  async release(bot: string, options: { compact?: boolean } = {}) {
    const children = storeGroup(bot) === bot
      ? [...this.claims.keys()].filter(child => child !== bot && storeGroup(child) === bot) : [];
    // Snapshot stores in parallel, while keeping the group's routing claim until every store has closed.
    await Promise.all([...children.map(child => this.releaseOne(child, options)), this.releaseHandle(bot, options)]);
    await this.releaseClaim(bot);
  }

  private async releaseHandle(bot: string, options: { compact?: boolean }) {
    const opening = this.bots.get(bot);
    this.bots.delete(bot);
    const idle = this.idle.get(bot);
    this.idle.delete(bot);
    await idle;
    const database = await opening?.catch(() => undefined);
    if (database) {
      if (options.compact !== false) await database.compact().catch(error => console.error(JSON.stringify({ type: "bot_compaction_failed", bot, error: (error as Error).message })));
      await database.close();
    }
  }

  private async releaseClaim(bot: string) {
    const claim = await this.claims.get(bot)?.catch(() => undefined);
    this.claims.delete(bot);
    if (claim) await this.options.ownership.release(claim);
  }

  private async releaseOne(bot: string, options: { compact?: boolean }) {
    await this.releaseHandle(bot, options);
    await this.releaseClaim(bot);
  }

  private claim(bot: string): Promise<Claim> {
    const prior = this.claims.get(bot);
    if (prior) return prior.then(claim => {
      if (this.options.ownership.holds(claim)) return claim;
      if (this.claims.get(bot) === prior) this.claims.delete(bot);
      return this.claim(bot);
    });
    const pending = this.options.ownership.acquire(bot).then(taken => {
      if ("owner" in taken) throw new NotOwner(bot, taken.owner);
      return taken.claim;
    });
    this.claims.set(bot, pending);
    pending.catch(() => { if (this.claims.get(bot) === pending) this.claims.delete(bot); });
    return pending;
  }

  /** Close idle server handles with no event, export or compaction in progress. Bot and preview roots stay open. */
  async evictIdle(now = Date.now()): Promise<void> {
    await Promise.all([...this.bots].filter(([bot]) => storeGroup(bot) !== bot).map(async ([bot, opening]) => {
      const database = await opening.catch(() => undefined);
      if (database && database.idleSince !== undefined && now - database.idleSince >= (this.options.idleMs ?? 300_000) && this.bots.get(bot) === opening) {
        this.bots.delete(bot);
        const closing = database.closeIdle().catch(error => {
          console.error(JSON.stringify({ type: "store_eviction_failed", bot, error: (error as Error).message }));
          return undefined;
        });
        this.idle.set(bot, closing);
        await closing;
      }
    }));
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
    // Own the routing group before deleting any member. A base store owns its guild stores.
    await this.claim(storeGroup(bot));
    const { rows } = await this.options.db.query<{ bot: string }>(
      "select bot from bot_owners where bot = $1 or starts_with(bot, $1 || '--g')", [bot]);
    for (const child of rows) if (child.bot !== bot) await this.destroyOne(child.bot);
    await this.destroyOne(bot);
  }

  private async destroyOne(bot: string): Promise<void> {
    const { ownership, db, objects, dir } = this.options;
    const opening = this.bots.get(bot);
    this.bots.delete(bot);
    const idle = this.idle.get(bot);
    this.idle.delete(bot);
    await idle;
    const database = await opening?.catch(() => undefined);
    const claim = await this.claim(bot);
    await database?.close();
    for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(join(dir, `${bot}.sqlite${suffix}`), { force: true });
    await destroyLog(db, claim);
    // Its row is gone: this forgets the claim.
    this.claims.delete(bot);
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
    clearInterval(this.idleTimer);
    const groups = [...new Set([...this.claims.keys()].map(storeGroup))];
    await Promise.all(groups.map(bot => this.release(bot)));
    if (this.ownWorkers) await this.options.workers.close();
  }
}

/** Preview generations route independently; all server stores of a generation stay on its owner. */
export function storeGroup(store: string): string { return store.replace(/--g[0-9]+$/, ""); }
