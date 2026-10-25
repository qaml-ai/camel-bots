/**
 * Events from outside, at least once from here and once into the bot (docs/operations/deploy-safety.md): gateway
 * messages, interactions and repeating schedules. Each is written to `event_inbox` (migrations/030_event_inbox.sql)
 * under its key before its bots run; a key already there is a duplicate (overlapping gateway sessions, a RESUME replay)
 * and is skipped. The node that wrote it dispatches it at once and marks it done. When its owner could not be reached (a
 * draining node, a forwarding error), the row is let go and retried after a backoff; when the node running it dies (its
 * heartbeat in `nodes` expires), another node's sweep runs it again. Every event carries its key as `delivery`, which the
 * owner records in the bot's database with the handler's writes (Dispatcher), so a retry of an event that committed
 * does nothing. Rows no live session holds are given up on when out of attempts or past `maxAgeMs` (14 minutes).
 *
 * Message content is kept no longer than delivery needs (docs/operations/data-handling.md): once its events ran, a row
 * keeps only each event's bot and kind (`events` then names who it went to, nothing it said), its key for de-duplication
 * for a day. A row given up on keeps its events for that day, to be looked into, and no longer.
 */
import type pg from "pg";
import type { BotEvent } from "../types.ts";
import type { Dispatched } from "./dispatcher.ts";

export const INBOX_LIMITS = Object.freeze({ attempts: 20, maxAgeMs: 14 * 60_000, backoffMs: 1_000, maxBackoffMs: 15_000, batch: 50 });

export interface InboxOptions {
  db: pg.Pool;
  /** This node, and its heartbeat's session (Ownership.sessionId): rows name both while this node runs them. */
  node: string;
  session: () => string;
  /** Run an event on its bot's owner (Dispatcher.dispatch). */
  dispatch: (event: BotEvent) => Promise<Dispatched>;
  /** An event given up on: tell whoever waits for it (an interaction's "thinking…"). */
  onGiveUp?: (event: BotEvent) => Promise<void>;
  /** How often this node looks for rows to retry (1 s). */
  tickMs?: number;
  limits?: Partial<typeof INBOX_LIMITS>;
}

/** A done row's events: who each went to and what kind, never what it said (message content, options, attachments). */
const STRIPPED_EVENTS = "(select coalesce(jsonb_agg(jsonb_build_object('bot', e->'bot', 'kind', e->'kind')), '[]'::jsonb) from jsonb_array_elements(events) e)";

interface Row { key: string; events: BotEvent[]; attempts: number; expired: boolean }

export class Inbox {
  /** Submissions and retries under way here, for drain. */
  readonly running = new Set<Promise<unknown>>();
  readonly #options: InboxOptions;
  readonly #limits: typeof INBOX_LIMITS;
  #timer?: ReturnType<typeof setInterval>;
  #sweeping?: Promise<void>;

  constructor(options: InboxOptions) {
    this.#options = options;
    this.#limits = { ...INBOX_LIMITS, ...options.limits };
  }

  /** Write `events` under `key` and run them; false (nothing run) when `key` was submitted before. */
  submit(key: string, events: BotEvent[]): Promise<boolean> {
    return this.#track((async () => {
      const { db, node, session } = this.#options;
      const { rowCount } = await db.query("insert into event_inbox (key, events, node, session) values ($1, $2, $3, $4) on conflict do nothing",
        [key, JSON.stringify(events), node, session()]);
      if (!rowCount) return false;
      await this.#run(key, events, 1);
      return true;
    })());
  }

  /**
   * As `submit`, but resolves once `events` are written (false: `key` was submitted before) and runs them after: for a
   * caller that must answer soon, as a webhook must. A node lost before they run leaves the row for another to retry.
   */
  async accept(key: string, events: BotEvent[]): Promise<boolean> {
    const { db, node, session } = this.#options;
    const { rowCount } = await db.query("insert into event_inbox (key, events, node, session) values ($1, $2, $3, $4) on conflict do nothing",
      [key, JSON.stringify(events), node, session()]);
    if (!rowCount) return false;
    void this.#track(this.#run(key, events, 1));
    return true;
  }

  start() {
    this.#timer ??= setInterval(() => { this.#sweeping ??= this.sweep().finally(() => { this.#sweeping = undefined; }); }, this.#options.tickMs ?? 1_000);
    this.#timer.unref();
  }

  /** Stop retrying here (what this node let go, other nodes retry). */
  stop() {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Take rows that are due again, or whose node died running them, and run them (or give them up). */
  async sweep(): Promise<void> {
    const { db, node, session } = this.#options;
    const limits = this.#limits;
    let rows: Row[];
    try {
      ({ rows } = await db.query<Row>(`
        update event_inbox i set node = $1, session = $2, attempts = i.attempts + 1
        from (
          select key from event_inbox e where done_at is null and (
            (session is null and (created_at < now() - $4 * interval '1 millisecond' or due_at <= now()))
            -- A backstop: a row a live session has held four times maxAgeMs is one it lost.
            or created_at < now() - 4 * $4 * interval '1 millisecond'
            or (session is not null and not exists (select 1 from nodes n where n.node = e.node and n.session = e.session and n.expires_at > now())))
          order by due_at limit $3 for update skip locked
        ) due
        where i.key = due.key
        returning i.key, i.events, i.attempts, i.created_at < now() - $4 * interval '1 millisecond' as expired`,
      [node, session(), limits.batch, limits.maxAgeMs]));
    } catch (error) {
      console.error(JSON.stringify({ type: "inbox_sweep_failed", error: (error as Error).message }));
      return;
    }
    for (const row of rows) {
      if (row.expired || row.attempts > limits.attempts) void this.#track(this.#giveUp(row, row.expired ? "expired" : "out of attempts"));
      else void this.#track(this.#run(row.key, row.events, row.attempts));
    }
  }

  /** Forget done rows (keys and given-up events) older than `ms`. */
  async prune(ms: number): Promise<void> {
    await this.#options.db.query("delete from event_inbox where done_at < now() - make_interval(secs => $1)", [ms / 1000]);
  }

  #track<T>(promise: Promise<T>): Promise<T> {
    this.running.add(promise);
    void promise.finally(() => this.running.delete(promise)).catch(() => {});
    return promise;
  }

  /** Dispatch each event (with its delivery id); then done, or let go to be retried when an owner could not be reached. */
  async #run(key: string, events: BotEvent[], attempts: number): Promise<void> {
    const { db, dispatch } = this.#options;
    let retry: string | undefined;
    for (const event of events) {
      let result: Dispatched;
      try { result = await dispatch({ ...event, delivery: key } as BotEvent); }
      catch (error) { result = { ran: false, reason: (error as Error).message, retry: true }; }
      if (result.ran) continue;
      if (result.retry) retry ??= result.reason;
      else if (!result.skipped && !result.recorded) console.error(JSON.stringify({ type: "event_dropped", bot: event.bot, kind: event.kind, reason: result.reason }));
    }
    try {
      if (retry === undefined) {
        await db.query(`update event_inbox set done_at = now(), node = null, session = null, events = ${STRIPPED_EVENTS} where key = $1`, [key]);
        return;
      }
      const delayMs = Math.min(this.#limits.maxBackoffMs, this.#limits.backoffMs * 2 ** (attempts - 1));
      console.error(JSON.stringify({ type: "event_retry", key, attempts, delayMs, reason: retry }));
      await db.query("update event_inbox set node = null, session = null, due_at = now() + $2 * interval '1 millisecond' where key = $1 and done_at is null", [key, delayMs]);
    } catch (error) {
      // The row stays this node's until its session dies; a sweep then retries it or gives it up if expired.
      console.error(JSON.stringify({ type: "inbox_update_failed", key, error: (error as Error).message }));
    }
  }

  async #giveUp(row: Row, reason: string): Promise<void> {
    await this.#options.db.query("update event_inbox set done_at = now(), node = null, session = null, dropped = $2 where key = $1", [row.key, reason]);
    console.error(JSON.stringify({ type: "event_given_up", key: row.key, attempts: row.attempts - 1, reason }));
    for (const event of row.events) await this.#options.onGiveUp?.(event).catch(() => {});
  }
}
