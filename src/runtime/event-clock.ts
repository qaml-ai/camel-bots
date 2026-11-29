/**
 * An event's time limit. It counts from when the handler starts, and doesn't run while the event is waiting on something
 * slow that isn't the bot's own work (`slow`: ctx.ai, an image), up to `maxMs` in all. What keeps a handler from
 * spinning is its CPU limit; this keeps one that waits from holding its bot's turn for good. An optional absolute
 * deadline caps both running and slow-call time, including any wait before start().
 */
export class EventClock {
  readonly wallMs: number;
  readonly maxMs: number;
  readonly #deadline: number;
  /** Whether a slow call starting now stops the clock: not for a background event while its bot's others wait. */
  readonly #mayWait: () => boolean;
  #started = Date.now();
  #waited = 0;
  /** True while queued waiting for BotShardDO's per-bot execution lock before user code starts. */
  #queued = false;
  /** Slow calls running that stop the clock, and since when the first has. */
  #waiting = 0;
  #since = 0;
  #finished = false;

  constructor(options: { wallMs: number; maxMs?: number; mayWait?: () => boolean; deadline?: number }) {
    this.wallMs = options.wallMs;
    this.#deadline = options.deadline ?? Infinity;
    this.maxMs = Math.max(options.wallMs, options.maxMs ?? options.wallMs);
    this.#mayWait = options.mayWait ?? (() => true);
  }

  /** The handler starts now; an absolute deadline still includes its wait for the bot's turn. */
  start(now = Date.now()) {
    this.#started = now;
    this.#waited = 0;
    this.#queued = false;
  }

  /**
   * The execution is queued waiting for BotShardDO's per-bot turn lock before user code runs: hold at the outer
   * `maxMs` ceiling (and any absolute `deadline`) so lock wait never burns the handler's `wallMs` execution budget.
   */
  beginQueueWait() {
    this.#queued = true;
  }

  /** BotShardDO acquired the turn lock and user code begins now: grant the handler its full `wallMs` budget. */
  endQueueWait(now = Date.now()) {
    this.#queued = false;
    this.#started = now;
    this.#waited = 0;
  }

  /** The handler has ended: what the host does for it now (its last answer) has no deadline of the event's. */
  finish() {
    this.#finished = true;
  }

  /** When the event's time is up, as it stands now (epoch ms). */
  end(now = Date.now()): number {
    if (this.#queued) return Math.min(this.#started + this.maxMs, this.#deadline);
    const waited = this.#waited + (this.#waiting ? now - this.#since : 0);
    return Math.min(this.#started + this.wallMs + waited, this.#started + this.maxMs, this.#deadline);
  }

  /** The event's time as it stands now, in ms. */
  allowedMs(now = Date.now()): number {
    return this.end(now) - this.#started;
  }

  /** The latest a slow call starting now can end and the event still be running (epoch ms). */
  callEnd(now = Date.now()): number {
    if (this.#finished) return Infinity;
    return this.#mayWait() ? Math.min(this.#started + this.maxMs, this.#deadline) : this.end(now);
  }

  /** Run `call` with the clock stopped while it runs, when the event may wait. */
  async slow<T>(call: () => Promise<T>): Promise<T> {
    if (!this.#mayWait()) return call();
    if (!this.#waiting++) this.#since = Date.now();
    try { return await call(); }
    finally {
      if (!--this.#waiting) this.#waited += Date.now() - this.#since;
    }
  }
}
