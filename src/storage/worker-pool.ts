import { randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { StorageErrorCode } from "../types.ts";
import { QuotaExceeded, SqlRefused, StatementTimeout, type StorageError } from "./errors.ts";
import type { Request, Response } from "./sqlite-worker.ts";

/** The storage errors a worker throws (ownership is the main thread's: LostClaim never comes from one). */
const REVIVE: Partial<Record<StorageErrorCode, (message: string) => StorageError>> = {
  quota: message => new QuotaExceeded(message),
  timeout: message => new StatementTimeout(message),
  refused: message => new SqlRefused(message),
};

/** An error from a worker, as the main thread throws it: storage errors as their class, others with their name and code. */
function revive(error: { name: string; message: string; code?: string }): Error {
  const make = error.code ? REVIVE[error.code as StorageErrorCode] : undefined;
  if (make) return make(error.message);
  return Object.assign(new Error(error.message), { name: error.name, ...(error.code ? { code: error.code } : {}) });
}

/** One SQLite worker thread, respawned when it dies; operations on it run in the order they were sent. */
class Lane {
  readonly index: number;
  private worker?: Worker;
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  /** The bots pinned here, told when the thread dies (their local databases went with it). */
  readonly bots = new Map<string, () => void>();
  private closed = false;
  private retiring = false;

  constructor(index: number) { this.index = index; }

  private spawn(): Worker {
    const worker = new Worker(new URL("./sqlite-worker.ts", import.meta.url));
    worker.unref();
    worker.on("message", (response: Response) => {
      const waiting = this.pending.get(response.id);
      if (!waiting) return;
      this.pending.delete(response.id);
      if ("error" in response) waiting.reject(revive(response.error));
      else waiting.resolve(response.result);
    });
    const died = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      if (!this.closed && !this.retiring) console.error(JSON.stringify({ type: "sqlite_worker_died", lane: this.index, error: error.message }));
      for (const waiting of this.pending.values()) waiting.reject(new Error(`The SQLite worker stopped: ${error.message}`));
      this.pending.clear();
      for (const lost of this.bots.values()) lost();
    };
    worker.on("error", died);
    worker.on("exit", code => died(new Error(`exited with code ${code}`)));
    return worker;
  }

  call<T>(handle: string, op: string, ...args: unknown[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error("The SQLite workers are closed"));
    const worker = this.worker ??= this.spawn();
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      // A pending call keeps the process alive; an idle worker does not.
      if (this.pending.size === 1) worker.ref();
      worker.postMessage({ id, handle, op, args } satisfies Request);
    }).finally(() => { if (!this.pending.size) this.worker?.unref(); });
  }

  /** Stop the thread (tests use it to kill one, as a crash would); the next call starts a new one. */
  async terminate() { await this.worker?.terminate(); }

  /** Stop the thread of a lane with no bots left, quietly; the next call starts a new one. */
  async retire() {
    this.retiring = true;
    try { await this.terminate(); } finally { this.retiring = false; }
  }

  async close() {
    this.closed = true;
    await this.terminate();
  }
}

/** When a bot counts as noisy: this many statement timeouts within this window. */
export interface NoisyPolicy { timeouts: number; windowMs: number }
export const DEFAULT_NOISY: NoisyPolicy = { timeouts: 3, windowMs: 10 * 60_000 };

/** One bot's place on a SQLite worker: its calls, and a handle naming its local database there. */
export class WorkerSlot {
  private readonly workers: SqliteWorkers;
  readonly bot: string;
  readonly lost: () => void;
  lane: Lane;
  handle = randomUUID();
  /** On a worker of its own. */
  dedicated = false;
  /** When its statements timed out, within the noisy window. */
  timeouts: number[] = [];
  /** Due to move to a worker of its own (`isolate`). */
  noisy = false;

  constructor(workers: SqliteWorkers, bot: string, lane: Lane, lost: () => void) {
    this.workers = workers;
    this.bot = bot;
    this.lane = lane;
    this.lost = lost;
    lane.bots.set(this.handle, lost);
  }

  get index() { return this.lane.index; }

  call<T>(op: string, ...args: unknown[]): Promise<T> {
    return this.lane.call<T>(this.handle, op, ...args).catch(error => {
      if ((error as { code?: string }).code === "timeout") this.workers.timedOut(this);
      throw error;
    });
  }

  /**
   * Move to a worker of its own if the bot turned noisy and one is free. Between events only: the bot's local database is
   * closed on its old worker (awaited, so the two never hold the file at once) and must be restored on the new one.
   * Says whether it moved.
   */
  isolate(): Promise<boolean> { return this.workers.isolate(this); }

  /** Leave the worker (closing the local database there). */
  release(): Promise<void> { return this.workers.release(this); }
}

/**
 * The SQLite worker threads of a node. Each bot's local database lives on one worker, pinned at open (to the shared one
 * with the fewest bots); every SQLite operation of the bot (statements, commits, restores, snapshots, exports) runs
 * there, so a slow statement stalls only the bots on its worker and never the main thread, where Postgres, Discord and
 * the node's timers run. Workers start on first use.
 *
 * A bot whose statements hit their deadline `noisy.timeouts` times within `noisy.windowMs` (default 3 in 10 minutes)
 * moves, at its next event, to a worker of its own, so it stalls only itself; there are at most `dedicated` such workers
 * (default 2), started when needed and stopped when their bot leaves.
 */
export class SqliteWorkers {
  private readonly shared: Lane[];
  private readonly dedicated: Lane[] = [];
  private readonly maxDedicated: number;
  private readonly policy: NoisyPolicy;
  private readonly slots = new Set<WorkerSlot>();

  constructor(options: { size?: number; dedicated?: number; noisy?: Partial<NoisyPolicy> } = {}) {
    const size = options.size ?? Math.max(2, Math.min(availableParallelism(), 8));
    this.shared = Array.from({ length: size }, (_, index) => new Lane(index));
    this.maxDedicated = options.dedicated ?? 2;
    this.policy = { ...DEFAULT_NOISY, ...options.noisy };
  }

  get size() { return this.shared.length; }

  /** Pin a bot to a shared worker; `lost` is called if that worker dies while it is pinned. */
  pin(bot: string, lost: () => void): WorkerSlot {
    const group = workerGroup(bot);
    const sibling = [...this.slots].find(slot => workerGroup(slot.bot) === group);
    const lane = sibling?.lane ?? this.shared.reduce((best, candidate) => candidate.bots.size < best.bots.size ? candidate : best);
    const slot = new WorkerSlot(this, bot, lane, lost);
    slot.dedicated = sibling?.dedicated ?? false;
    this.slots.add(slot);
    return slot;
  }

  /** A statement of the slot's bot hit its deadline. */
  timedOut(slot: WorkerSlot) {
    if (slot.dedicated) return;
    const now = Date.now();
    const siblings = [...this.slots].filter(other => workerGroup(other.bot) === workerGroup(slot.bot));
    const timeouts = slot.timeouts.filter(at => now - at < this.policy.windowMs);
    timeouts.push(now);
    for (const sibling of siblings) {
      sibling.timeouts = timeouts;
      if (timeouts.length >= this.policy.timeouts) sibling.noisy = true;
    }
  }

  async isolate(slot: WorkerSlot): Promise<boolean> {
    if (slot.dedicated) return false;
    const sibling = [...this.slots].find(other => other !== slot && workerGroup(other.bot) === workerGroup(slot.bot) && other.dedicated);
    if (!slot.noisy && !sibling) return false;
    let lane = sibling?.lane ?? this.dedicated.find(candidate => !candidate.bots.size);
    if (!lane && this.dedicated.length < this.maxDedicated) this.dedicated.push(lane = new Lane(this.shared.length + this.dedicated.length));
    const timeouts = slot.timeouts.length;
    // Counted afresh either way: full, it is noted once per noisy streak, not at every event.
    slot.noisy = false;
    slot.timeouts = [];
    if (!lane) {
      console.log(JSON.stringify({ type: "metric", name: "bot_isolation_full", bot: slot.bot, worker: slot.index, timeouts, dedicated: this.maxDedicated }));
      return false;
    }
    const from = slot.index;
    await this.leave(slot);
    slot.lane = lane;
    slot.handle = randomUUID();
    slot.dedicated = true;
    lane.bots.set(slot.handle, slot.lost);
    console.log(JSON.stringify({ type: "metric", name: "bot_isolated", bot: slot.bot, from, to: lane.index, timeouts }));
    return true;
  }

  async release(slot: WorkerSlot) {
    this.slots.delete(slot);
    await this.leave(slot);
    // A worker of its own goes with its bot.
    if (slot.dedicated && !slot.lane.bots.size) await slot.lane.retire();
  }

  private async leave(slot: WorkerSlot) {
    if (!slot.lane.bots.delete(slot.handle)) return;
    await slot.lane.call(slot.handle, "close").catch(() => {});
  }

  /** Kill worker `index`, as a crash would (tests). */
  terminate(index: number) { return [...this.shared, ...this.dedicated][index].terminate(); }

  async close() { await Promise.all([...this.shared, ...this.dedicated].map(lane => lane.close())); }
}

function workerGroup(bot: string): string { return bot.replace(/--g[0-9]+$/, ""); }
