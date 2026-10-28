/**
 * Each bot's events in the order they arrived, as far as its turn queue (BotDatabase.beginEvent, first come first
 * served within a lane). Between arriving and queueing an event awaits Postgres and caches (its inbox row, its version,
 * its owner, its database), so one that came later could queue first, and a bot saw a conversation's messages out of
 * order. So each event takes a place in its bot's line as it arrives (Inbox.submit, before its row is written; else
 * Dispatcher.dispatch), and queues only once every place before it has (`ready`), letting the next through as it does
 * (`go`). Only the step into the queue waits: the work before it (routing, loading) still runs side by side.
 *
 * A place never let go (a hung lookup) holds its line at most ORDER_WAIT_MS, then the next goes on, said in the logs:
 * order is kept while the node is well, never at the cost of a bot's events.
 */

export const ORDER_WAIT_MS = 10_000;

export interface Place {
  /** Resolves once every place taken before it in its bot's line has been let go, or after ORDER_WAIT_MS. */
  readonly ready: Promise<void>;
  /** Let the next place through: the event has queued, or won't. Once is enough; more change nothing. */
  go(): void;
}

export class BotOrder {
  /** Each bot's line: resolves once every place in it has been let go. */
  readonly #lines = new Map<string, Promise<void>>();
  /** When each bot's late place was last logged (once a minute per bot at most). */
  readonly #lateLogged = new Map<string, number>();
  readonly #waitMs: number;

  constructor(options: { waitMs?: number } = {}) {
    this.#waitMs = options.waitMs ?? ORDER_WAIT_MS;
  }

  /** A place at the end of `bot`'s line. */
  take(bot: string): Place {
    const before = this.#lines.get(bot);
    let go!: () => void;
    const gone = new Promise<void>(resolve => { go = resolve; });
    const line = before ? Promise.all([before, gone]).then(() => {}) : gone;
    this.#lines.set(bot, line);
    void line.then(() => { if (this.#lines.get(bot) === line) this.#lines.delete(bot); });
    return { ready: before ? this.#within(bot, before) : Promise.resolve(), go };
  }

  /** Bots with a line now: places taken and not all let go. */
  get lines(): number {
    return this.#lines.size;
  }

  #within(bot: string, before: Promise<void>): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        const now = Date.now();
        if (now - (this.#lateLogged.get(bot) ?? 0) >= 60_000) {
          if (this.#lateLogged.size > 10_000) this.#lateLogged.clear();
          this.#lateLogged.set(bot, now);
          console.error(JSON.stringify({ type: "event_order_late", bot, waitMs: this.#waitMs }));
        }
        resolve();
      }, this.#waitMs);
      timer.unref();
      void before.then(() => { clearTimeout(timer); resolve(); });
    });
  }
}
