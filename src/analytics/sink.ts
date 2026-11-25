import { formatClickHouseTimestamp, type ClickHouseClient } from "./clickhouse.ts";
import type { CfAnalyticsClient } from "./cf-ae.ts";

export type AnalyticsTable = "bot_events" | "ops_events" | "bot_logs" | "voice_turns";

export interface BotEventRowInput {
  id: number | string;
  bot: string;
  version: number | null;
  kind: string;
  name: string | null;
  guild: string | null;
  channel: string | null;
  user_id?: string | null;
  user_name?: string | null;
  ok: boolean | number;
  reason: string | null;
  wall_ms: number;
  cpu_ms: number | null;
  error: string | null;
  node: string | null;
  acted: boolean | number | null;
  worked: boolean | number | null;
  user_chose: boolean | number | null;
  at: Date | string | number;
}

export interface OpsEventRowInput {
  id: number | string;
  kind: string;
  subject: string | null;
  detail: string | Record<string, unknown> | null;
  node: string | null;
  at: Date | string | number;
}

export interface BotLogRowInput {
  id: number | string;
  bot: string;
  event_id: number | string;
  level: string;
  message: string;
  at: Date | string | number;
}

export interface VoiceTurnRowInput {
  id: string;
  bot: string;
  session: string | null;
  speech_end_at: Date | string | number;
  asked_at: Date | string | number;
  first_audio_at: Date | string | number | null;
}

export interface AnalyticsSinkOptions {
  client?: ClickHouseClient;
  /** Optional Cloudflare Workers Analytics Engine client (dual-write with ClickHouse or standalone). */
  cfClient?: CfAnalyticsClient;
  /** Flush interval in milliseconds (default: 1000). */
  flushIntervalMs?: number;
  /** Flush a table immediately when its buffer reaches this many rows (default: 500). */
  batchSize?: number;
  /** Maximum buffered rows per table before dropping oldest (default: 20_000). */
  maxQueuePerTable?: number;
  /** Maximum time `drain()` waits for pending flushes (default: 5_000). */
  drainTimeoutMs?: number;
  /** Structured logger target (default: console). */
  logger?: { error(line: string): void };
}

export interface AnalyticsSinkStats {
  enqueued: number;
  flushed: number;
  dropped: number;
  failed: number;
  queued: Record<AnalyticsTable, number>;
}

const TABLES: readonly AnalyticsTable[] = ["bot_events", "ops_events", "bot_logs", "voice_turns"];

const toUint64 = (value: number | string): number => {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
};

const toNullableUint8 = (value: boolean | number | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  return value ? 1 : 0;
};

export function serializeBotEvent(row: BotEventRowInput): Record<string, unknown> {
  return {
    id: toUint64(row.id),
    bot: row.bot,
    version: row.version ?? null,
    kind: row.kind,
    name: row.name ?? null,
    guild: row.guild ?? null,
    channel: row.channel ?? null,
    user_id: row.user_id ?? null,
    user_name: row.user_name ?? null,
    ok: row.ok ? 1 : 0,
    reason: row.reason ?? null,
    wall_ms: Math.trunc(row.wall_ms),
    cpu_ms: row.cpu_ms === null || row.cpu_ms === undefined ? null : Math.trunc(row.cpu_ms),
    error: row.error ?? null,
    node: row.node ?? null,
    acted: toNullableUint8(row.acted),
    worked: toNullableUint8(row.worked),
    user_chose: toNullableUint8(row.user_chose),
    at: formatClickHouseTimestamp(row.at),
  };
}

export function serializeOpsEvent(row: OpsEventRowInput): Record<string, unknown> {
  const detail = row.detail === null || row.detail === undefined
    ? ""
    : typeof row.detail === "string"
      ? row.detail
      : JSON.stringify(row.detail);
  return {
    id: toUint64(row.id),
    kind: row.kind,
    subject: row.subject ?? null,
    detail,
    node: row.node ?? null,
    at: formatClickHouseTimestamp(row.at),
  };
}

export function serializeBotLog(row: BotLogRowInput): Record<string, unknown> {
  return {
    id: toUint64(row.id),
    bot: row.bot,
    event_id: toUint64(row.event_id),
    level: row.level,
    message: row.message,
    at: formatClickHouseTimestamp(row.at),
  };
}

export function serializeVoiceTurn(row: VoiceTurnRowInput): Record<string, unknown> {
  return {
    id: row.id,
    bot: row.bot,
    session: row.session ?? null,
    speech_end_at: formatClickHouseTimestamp(row.speech_end_at),
    asked_at: formatClickHouseTimestamp(row.asked_at),
    first_audio_at: row.first_audio_at === null || row.first_audio_at === undefined
      ? null
      : formatClickHouseTimestamp(row.first_audio_at),
  };
}

/**
 * Bounded, non-blocking, batched ClickHouse dual-write sink.
 *
 * Guarantees:
 * - Enqueue methods are synchronous and NEVER throw into Discord, ops, or voice paths.
 * - Per-table queues are strictly capped (`maxQueuePerTable`, default 20,000), dropping oldest rows under backpressure.
 * - ClickHouse errors/timeouts are caught, logged as `clickhouse_flush_failed`, and never propagate.
 * - Clean `drain()` flushes pending batches on node shutdown with a bounded timeout.
 */
export class AnalyticsSink {
  private readonly client: ClickHouseClient | undefined;
  private readonly cfClient: CfAnalyticsClient | undefined;
  private readonly flushIntervalMs: number;
  private readonly batchSize: number;
  private readonly maxQueuePerTable: number;
  private readonly drainTimeoutMs: number;
  private readonly logger: { error(line: string): void };
  private readonly queues: Record<AnalyticsTable, Array<Record<string, unknown>>> = {
    bot_events: [],
    ops_events: [],
    bot_logs: [],
    voice_turns: [],
  };
  private readonly cfQueue: BotEventRowInput[] = [];
  private cfInflight: Promise<void> | null = null;
  private cfLastDropLogAt = 0;
  private cfPendingDropLogCount = 0;
  private readonly inflight: Record<AnalyticsTable, Promise<void> | null> = {
    bot_events: null,
    ops_events: null,
    bot_logs: null,
    voice_turns: null,
  };
  private readonly lastDropLogAt: Record<AnalyticsTable, number> = {
    bot_events: 0,
    ops_events: 0,
    bot_logs: 0,
    voice_turns: 0,
  };
  private readonly pendingDropLogCount: Record<AnalyticsTable, number> = {
    bot_events: 0,
    ops_events: 0,
    bot_logs: 0,
    voice_turns: 0,
  };
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private enqueuedCount = 0;
  private flushedCount = 0;
  private droppedCount = 0;
  private failedCount = 0;

  constructor(options: AnalyticsSinkOptions) {
    this.client = options.client;
    this.cfClient = options.cfClient;
    this.flushIntervalMs = Math.max(10, options.flushIntervalMs ?? 1_000);
    this.batchSize = Math.max(1, options.batchSize ?? 500);
    this.maxQueuePerTable = Math.max(1, options.maxQueuePerTable ?? 20_000);
    this.drainTimeoutMs = Math.max(100, options.drainTimeoutMs ?? 5_000);
    this.logger = options.logger ?? console;
    this.start();
  }

  start(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => {
      void this.flushAll();
    }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  enqueue(table: AnalyticsTable, row: Record<string, unknown>): void {
    if (this.closed || !this.client) return;
    try {
      const queue = this.queues[table];
      if (queue.length >= this.maxQueuePerTable) {
        const overflow = queue.length - this.maxQueuePerTable + 1;
        queue.splice(0, overflow);
        this.droppedCount += overflow;
        this.pendingDropLogCount[table] += overflow;
        const now = Date.now();
        if (now - this.lastDropLogAt[table] >= 10_000) {
          const dropped = this.pendingDropLogCount[table];
          this.pendingDropLogCount[table] = 0;
          this.lastDropLogAt[table] = now;
          this.logger.error(JSON.stringify({
            type: "clickhouse_queue_dropped",
            table,
            dropped,
            maxQueuePerTable: this.maxQueuePerTable,
          }));
        }
      }
      queue.push(row);
      this.enqueuedCount++;
      if (queue.length >= this.batchSize) {
        void this.flushTable(table);
      }
    } catch (error) {
      this.logger.error(JSON.stringify({
        type: "clickhouse_enqueue_failed",
        table,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  private enqueueCfBotEvent(row: BotEventRowInput): void {
    if (this.closed || !this.cfClient?.canWrite) return;
    try {
      if (this.cfQueue.length >= this.maxQueuePerTable) {
        const overflow = this.cfQueue.length - this.maxQueuePerTable + 1;
        this.cfQueue.splice(0, overflow);
        this.cfPendingDropLogCount += overflow;
        const now = Date.now();
        if (now - this.cfLastDropLogAt >= 10_000) {
          const dropped = this.cfPendingDropLogCount;
          this.cfPendingDropLogCount = 0;
          this.cfLastDropLogAt = now;
          this.logger.error(JSON.stringify({
            type: "cf_analytics_queue_dropped",
            dropped,
            maxQueuePerTable: this.maxQueuePerTable,
          }));
        }
      }
      this.cfQueue.push(row);
      if (!this.client) this.enqueuedCount++;
      if (this.cfQueue.length >= Math.min(this.batchSize, 200)) {
        void this.flushCf();
      }
    } catch (error) {
      this.logger.error(JSON.stringify({
        type: "cf_analytics_enqueue_failed",
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  recordBotEvent(row: BotEventRowInput): void {
    if (this.client) {
      try {
        this.enqueue("bot_events", serializeBotEvent(row));
      } catch (error) {
        this.logger.error(JSON.stringify({
          type: "clickhouse_enqueue_failed",
          table: "bot_events",
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }
    if (this.cfClient?.canWrite) {
      this.enqueueCfBotEvent(row);
    }
  }

  recordOpsEvent(row: OpsEventRowInput): void {
    try {
      this.enqueue("ops_events", serializeOpsEvent(row));
    } catch (error) {
      this.logger.error(JSON.stringify({
        type: "clickhouse_enqueue_failed",
        table: "ops_events",
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  recordBotLog(row: BotLogRowInput): void {
    try {
      this.enqueue("bot_logs", serializeBotLog(row));
    } catch (error) {
      this.logger.error(JSON.stringify({
        type: "clickhouse_enqueue_failed",
        table: "bot_logs",
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  recordBotLogs(rows: readonly BotLogRowInput[]): void {
    for (const row of rows) this.recordBotLog(row);
  }

  recordVoiceTurn(row: VoiceTurnRowInput): void {
    try {
      this.enqueue("voice_turns", serializeVoiceTurn(row));
    } catch (error) {
      this.logger.error(JSON.stringify({
        type: "clickhouse_enqueue_failed",
        table: "voice_turns",
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  flushTable(table: AnalyticsTable): Promise<void> {
    if (!this.client) return Promise.resolve();
    if (this.inflight[table]) return this.inflight[table]!;
    if (!this.queues[table].length) return Promise.resolve();

    const chClient = this.client;
    const work = (async () => {
      while (this.queues[table].length > 0) {
        const batch = this.queues[table].splice(0, this.batchSize);
        try {
          await chClient.insert(table, batch);
          this.flushedCount += batch.length;
        } catch (error) {
          this.failedCount += batch.length;
          this.logger.error(JSON.stringify({
            type: "clickhouse_flush_failed",
            table,
            rows: batch.length,
            error: error instanceof Error ? error.message : String(error),
          }));
          // Stop draining this table on failure until the next interval tick to avoid tight failure loops.
          break;
        }
      }
    })().finally(() => {
      this.inflight[table] = null;
    });

    this.inflight[table] = work;
    return work;
  }

  flushCf(): Promise<void> {
    const cfClient = this.cfClient;
    if (!cfClient?.canWrite) return Promise.resolve();
    if (this.cfInflight) return this.cfInflight;
    if (!this.cfQueue.length) return Promise.resolve();

    const work = (async () => {
      while (this.cfQueue.length > 0) {
        const batch = this.cfQueue.splice(0, Math.min(this.batchSize, 200));
        try {
          await cfClient.ingestBotEvents(batch);
          if (!this.client) this.flushedCount += batch.length;
        } catch (error) {
          if (!this.client) this.failedCount += batch.length;
          this.logger.error(JSON.stringify({
            type: "cf_analytics_flush_failed",
            rows: batch.length,
            error: error instanceof Error ? error.message : String(error),
          }));
          break;
        }
      }
    })().finally(() => {
      this.cfInflight = null;
    });

    this.cfInflight = work;
    return work;
  }

  async flushAll(): Promise<void> {
    await Promise.all([
      ...TABLES.map(table => this.flushTable(table)),
      this.flushCf(),
    ]);
  }

  /** Stop accepting new writes and flush all currently queued rows (bounded by `drainTimeoutMs`, never throws). */
  async drain(): Promise<void> {
    this.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([
          ...TABLES.map(async table => {
            if (this.inflight[table]) await this.inflight[table];
            if (this.queues[table].length) await this.flushTable(table);
          }),
          (async () => {
            if (this.cfInflight) await this.cfInflight;
            if (this.cfQueue.length) await this.flushCf();
          })(),
        ]),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, this.drainTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch {
      // Never propagate analytics shutdown errors.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  stats(): AnalyticsSinkStats {
    return {
      enqueued: this.enqueuedCount,
      flushed: this.flushedCount,
      dropped: this.droppedCount,
      failed: this.failedCount,
      queued: {
        bot_events: this.queues.bot_events.length,
        ops_events: this.queues.ops_events.length,
        bot_logs: this.queues.bot_logs.length,
        voice_turns: this.queues.voice_turns.length,
      },
    };
  }
}
