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
      if (!this.closed) console.error(JSON.stringify({ type: "sqlite_worker_died", lane: this.index, error: error.message }));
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

  async close() {
    this.closed = true;
    await this.terminate();
  }
}

/** One bot's place on a SQLite worker: its calls, and a handle naming its local database there. */
export interface WorkerSlot {
  call<T>(op: string, ...args: unknown[]): Promise<T>;
  /** Leave the worker (closing the local database there). */
  release(): void;
}

/**
 * The SQLite worker threads of a node. Each bot's local database lives on one worker, pinned at open (to the one with
 * the fewest bots); every SQLite operation of the bot (statements, commits, restores, snapshots, exports) runs there, so
 * a slow statement stalls only the bots on its worker and never the main thread, where Postgres, Discord and the node's
 * timers run. Workers start on first use.
 */
export class SqliteWorkers {
  private readonly lanes: Lane[];

  constructor(options: { size?: number } = {}) {
    const size = options.size ?? Math.max(2, Math.min(availableParallelism(), 8));
    this.lanes = Array.from({ length: size }, (_, index) => new Lane(index));
  }

  get size() { return this.lanes.length; }

  /** Pin a bot to a worker; `lost` is called if that worker dies while it is pinned. */
  pin(lost: () => void): WorkerSlot & { lane: number } {
    const lane = this.lanes.reduce((best, candidate) => candidate.bots.size < best.bots.size ? candidate : best);
    const handle = randomUUID();
    lane.bots.set(handle, lost);
    return {
      lane: lane.index,
      call: (op, ...args) => lane.call(handle, op, ...args),
      release: () => {
        if (!lane.bots.delete(handle)) return;
        void lane.call(handle, "close").catch(() => {});
      },
    };
  }

  /** Kill worker `index`, as a crash would (tests). */
  terminate(index: number) { return this.lanes[index].terminate(); }

  async close() { await Promise.all(this.lanes.map(lane => lane.close())); }
}
