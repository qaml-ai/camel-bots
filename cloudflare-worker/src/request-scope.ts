/**
 * Lightweight structured concurrency primitives for Cloudflare Workers (zero dependencies).
 *
 * - `RequestScope`: owns every forked background task (`fork`) and resource finalizer (`defer`)
 *   for a single request, cron tick, or queue batch. Guarantees LIFO finalizers (such as `db.end()`)
 *   NEVER run until every forked task settles, eliminating `Cannot use a pool after calling end`.
 * - `runPool`: barrier-free bounded worker pool with per-item error isolation and AbortSignal support.
 * - Typed Cloudflare Queue job contracts (`WorkerQueueJob`, `QueueProducerLike`, `QueueMessageBatchLike`).
 */
import type { BotEvent } from "../../src/types.ts";
import type { BuilderVia, RawMessage } from "../../src/discord/index.ts";
import type { WorkerExecutionContextLike } from "./worker-node.ts";

/** Structured background-task & resource-finalizer scope bound to one Worker invocation. */
export class RequestScope {
  readonly #label: string;
  readonly #tasks: Promise<unknown>[] = [];
  readonly #finalizers: Array<() => Promise<unknown> | unknown> = [];
  #draining?: Promise<void>;

  constructor(label: string) {
    this.#label = label;
  }

  /**
   * Register a background promise (or thunk) inside this scope.
   * Rejections are caught and logged cleanly; `close()` awaits every forked task before running finalizers.
   */
  fork(task: Promise<unknown> | (() => Promise<unknown>), taskLabel?: string): void {
    const work = (typeof task === "function" ? Promise.resolve().then(task) : task).catch((error) => {
      console.error(
        JSON.stringify({
          type: "cf_worker_background_error",
          path: taskLabel ? `${this.#label}:${taskLabel}` : this.#label,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    });
    this.#tasks.push(work);
  }

  /** Register a LIFO resource finalizer (e.g. `() => node.close()`), run only after all forked tasks settle. */
  defer(finalizer: () => Promise<unknown> | unknown): void {
    this.#finalizers.push(finalizer);
  }

  /** Number of forked background tasks currently tracked by this scope. */
  get size(): number {
    return this.#tasks.length;
  }

  /**
   * Drain all forked tasks, then run all deferred finalizers in reverse (LIFO) order.
   * When `ctx` is provided, schedules the drain on `ctx.waitUntil(...)` so the HTTP response returns immediately.
   */
  close(ctx?: WorkerExecutionContextLike): Promise<void> {
    if (this.#draining) return ctx ? Promise.resolve() : this.#draining;

    const drain = async () => {
      // Yield one microtask so any microtask-scheduled `fork()` registers before finalizers run.
      await Promise.resolve();
      // Loop in case a forked task forks another task before settling.
      let index = 0;
      const settleTasks = async () => {
        while (index < this.#tasks.length) {
          const slice = this.#tasks.slice(index);
          index = this.#tasks.length;
          await Promise.allSettled(slice);
        }
      };
      await settleTasks();
      for (let i = this.#finalizers.length - 1; i >= 0; i--) {
        try {
          await this.#finalizers[i]!();
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "cf_worker_scope_finalizer_error",
              scope: this.#label,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
        // A service finalizer may finish a callback which forks more DB work. Drain that before the next resource.
        await settleTasks();
      }
    };

    const done = this.#draining = drain();
    if (ctx) {
      ctx.waitUntil(done);
      return Promise.resolve();
    }
    return done;
  }
}

export interface RunPoolOptions<T> {
  concurrency: number;
  /** Return the next work item, or `null`/`undefined` when exhausted. */
  next: () => Promise<T | null | undefined> | T | null | undefined;
  worker: (item: T) => Promise<void>;
  signal?: AbortSignal;
  onError?: (error: unknown, item: T) => void;
}

/**
 * Barrier-free bounded concurrency pool: up to `concurrency` workers pull items via `next()`
 * continuously so one slow item never stalls the rest of the queue.
 */
export async function runPool<T>(options: RunPoolOptions<T>): Promise<number> {
  const concurrency = Math.max(1, Math.floor(options.concurrency));
  let processed = 0;

  const loop = async () => {
    while (!options.signal?.aborted) {
      const item = await options.next();
      if (item === null || item === undefined) break;
      try {
        await options.worker(item);
        processed++;
      } catch (error) {
        if (options.onError) options.onError(error, item);
        else throw error;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, loop));
  return processed;
}

// ---------------------------------------------------------------------------
// Cloudflare Queues structural types + typed `camel-bots-jobs` message union
// ---------------------------------------------------------------------------

export interface ScheduleDispatchItem {
  key: string;
  events: BotEvent[];
  alreadyInInbox?: boolean;
}

/** node.ts's background rounds that no other Worker job runs (cloudflare-worker/src/worker-rounds.ts). */
export type RoundName = "server_profiles" | "server_profiles_backfill" | "server_commands" | "guild_commands" | "twitch" | "journey_retry";

/** An `event_inbox` row to try again, and its tries so far: a wake-up for a row tried since is late, and does nothing. */
export interface InboxWake {
  key: string;
  attempts: number;
}

export type WorkerQueueJob =
  | { kind: "round"; round: RoundName; guild?: string; audit?: boolean }
  | { kind: "schedule"; key: string; events: BotEvent[]; alreadyInInbox?: boolean }
  | { kind: "schedule_batch"; items: ScheduleDispatchItem[] }
  | { kind: "schedule_claim"; round?: number; /** Asked by an alarm set for the job's second (Schedules.onSet), not the cron. */ wake?: true }
  | { kind: "feeds_tick" }
  | { kind: "managers_sweep"; limit?: number }
  | { kind: "manager_step"; briefId: string }
  | { kind: "help_deliver" }
  | { kind: "turns_sweep"; limit?: number }
  | { kind: "agent_turn"; turnId: string; leaseNode?: string }
  | { kind: "erlc_tick"; sync?: boolean }
  | { kind: "ops_spend_refresh" }
  /** The ops watcher's round, self-healing and the triage spend reset (src/ops/tick.ts), every 5 minutes. */
  | { kind: "ops_tick" }
  /** Every app's servers (src/ops/servers.ts), hourly; refreshServersDue keeps its 6-hour cadence. */
  | { kind: "ops_servers_refresh" }
  | { kind: "template_updates_sweep" }
  | { kind: "owner_notices_tick" }
  /** The money jobs' tick (src/app/money-tick.ts): dry or on, as MONEY_JOBS says. */
  | { kind: "money_tick"; at?: number }
  | { kind: "purchases_reconcile" }
  /** Previews' alarms due (camel-builder's test channel: src/app/preview-schedules.ts due → Bots.firePreviewAlarm). */
  | { kind: "preview_alarms" }
  | { kind: "builder_dm_message"; message: RawMessage; via: BuilderVia }
  | { kind: "builder_dm_tick" }
  /** Hourly sweep of bot agents idle for 30+ days (`BotAgents.sweepIdle(30)`). */
  | { kind: "agents_sweep_idle" }
  /** Periodic 15-minute check of BYO apps for deletion / idle command cleanup (`DiscordApps.checkDue`). */
  | { kind: "apps_check_due" }
  /** Restore a BYO app's Interactions Endpoint URL and commands after an interaction arrived over its gateway. */
  | { kind: "app_repair_endpoint"; applicationId: string }
  /**
   * Try an `event_inbox` row again after a retry's backoff (WorkerInbox.retry), at the tries it was sent after: a row
   * tried since is left alone.
   */
  | ({ kind: "inbox_retry" } & InboxWake);

/**
 * Pack schedule dispatch items into compact queue messages (up to `packSize` items per ~4 KB message,
 * cutting Cloudflare Queue operations 10x while keeping single-item messages as `{ kind: "schedule" }`).
 */
export function packScheduleQueueJobs(
  items: readonly ScheduleDispatchItem[],
  packSize = 10,
): QueueSendBatchItem<WorkerQueueJob>[] {
  if (items.length === 0) return [];
  if (items.length === 1) {
    const only = items[0]!;
    return [{ body: { kind: "schedule", key: only.key, events: only.events, ...(only.alreadyInInbox ? { alreadyInInbox: true } : {}) } }];
  }
  const out: QueueSendBatchItem<WorkerQueueJob>[] = [];
  for (let i = 0; i < items.length; i += packSize) {
    const slice = items.slice(i, i + packSize);
    if (slice.length === 1) {
      const only = slice[0]!;
      out.push({ body: { kind: "schedule", key: only.key, events: only.events, ...(only.alreadyInInbox ? { alreadyInInbox: true } : {}) } });
    } else if (slice.length > 0) {
      out.push({ body: { kind: "schedule_batch", items: slice } });
    }
  }
  return out;
}

export interface QueueSendBatchItem<T = unknown> {
  body: T;
  delaySeconds?: number;
}

export interface QueueProducerLike<T = unknown> {
  send(message: T, options?: { delaySeconds?: number }): Promise<void>;
  sendBatch(messages: Iterable<QueueSendBatchItem<T>>, options?: { delaySeconds?: number }): Promise<void>;
}

export interface QueueMessageLike<T = unknown> {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: T;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueMessageBatchLike<T = unknown> {
  readonly queue: string;
  readonly messages: readonly QueueMessageLike<T>[];
  ackAll(): void;
  retryAll(options?: { delaySeconds?: number }): void;
}

/** Send items to a Cloudflare Queue in compliant chunks of at most 100 messages per `sendBatch()` call. */
export async function sendQueueBatches<T>(
  queue: QueueProducerLike<T>,
  items: readonly QueueSendBatchItem<T>[],
  chunkSize = 100,
): Promise<number> {
  let sent = 0;
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    if (chunk.length === 0) continue;
    await queue.sendBatch(chunk);
    sent += chunk.length;
  }
  return sent;
}
