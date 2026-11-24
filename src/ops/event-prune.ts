import type { Db } from "../db.ts";
import {
  formatClickHouseTimestamp,
  getClickHouseClient,
  getPgBotEventsRetentionDays,
  parseClickHouseTimestamp,
  type ClickHouseClient,
} from "../analytics/index.ts";

export const MIN_PG_BOT_EVENTS_RETENTION_DAYS = 7;
export const DEFAULT_PRUNE_BATCH_SIZE = 5_000;
export const DEFAULT_PRUNE_MAX_ROWS_PER_TICK = 20_000;
export const DEFAULT_CLICKHOUSE_MAX_LAG_MINUTES = 10;

export interface PrunePgBotEventsOptions {
  /** Retention window in days (must be an integer >= 7; undefined or 0 disables pruning). */
  retentionDays?: number;
  /** ClickHouse client used to verify reachability and ingestion freshness before deleting from Postgres. */
  clickhouse?: ClickHouseClient;
  /** Maximum rows deleted per `DELETE` statement (capped at 5,000; default 5,000). */
  batchSize?: number;
  /** Maximum total rows deleted in one watcher tick (default 20,000). */
  maxRowsPerTick?: number;
  /** Maximum acceptable ClickHouse ingestion lag in minutes (default 10). */
  maxLagMinutes?: number;
  /** Optional AbortSignal to stop cleanly between batches on node drain. */
  signal?: AbortSignal;
  /** Optional structured logger (defaults to console). */
  logger?: { log(line: string): void; error(line: string): void };
  /** Optional clock override for deterministic tests. */
  now?: Date;
}

export type PruneSkipReason =
  | "disabled"
  | "retention_below_minimum"
  | "clickhouse_unconfigured"
  | "clickhouse_unreachable"
  | "clickhouse_empty"
  | "clickhouse_lagging"
  | "clickhouse_missing_history"
  | "aborted";

export interface PrunePgBotEventsResult {
  deleted: number;
  batches: number;
  retentionDays: number | null;
  skipped?: boolean;
  reason?: PruneSkipReason;
}

/**
 * Bounded, lock-free Postgres `bot_events` retention pruner (Phase 1B).
 *
 * Safety guards:
 * 1. Opt-in only: disabled unless `PG_BOT_EVENTS_RETENTION_DAYS` (or `options.retentionDays`) is an integer >= 7.
 * 2. ClickHouse MUST be configured (`CLICKHOUSE_URL` / `options.clickhouse`), reachable (`ch.ping()`), non-empty,
 *    fresh (`max(at) >= now - maxLagMinutes`), and already holding historical rows older than the cutoff so we
 *    never prune Postgres if ClickHouse is down, un-backfilled, or fell behind.
 * 3. Deletes in small `ctid`-bounded batches (<= 5,000 rows/query, <= 20,000 rows/5-minute watcher tick) for zero
 *    long locks and zero RDS IOPS spikes.
 */
export async function prunePgBotEvents(
  db: Db,
  options: PrunePgBotEventsOptions = {},
): Promise<PrunePgBotEventsResult> {
  const retentionDays = options.retentionDays !== undefined
    ? options.retentionDays
    : getPgBotEventsRetentionDays(db);

  if (retentionDays === undefined || retentionDays === 0) {
    return { deleted: 0, batches: 0, retentionDays: null, skipped: true, reason: "disabled" };
  }
  if (!Number.isInteger(retentionDays) || retentionDays < MIN_PG_BOT_EVENTS_RETENTION_DAYS) {
    return { deleted: 0, batches: 0, retentionDays, skipped: true, reason: "retention_below_minimum" };
  }

  const ch = options.clickhouse ?? getClickHouseClient(db);
  if (!ch) {
    return { deleted: 0, batches: 0, retentionDays, skipped: true, reason: "clickhouse_unconfigured" };
  }

  const reachable = await ch.ping();
  if (!reachable) {
    return { deleted: 0, batches: 0, retentionDays, skipped: true, reason: "clickhouse_unreachable" };
  }

  const now = options.now ?? new Date();
  const maxLagMinutes = Math.max(1, options.maxLagMinutes ?? DEFAULT_CLICKHOUSE_MAX_LAG_MINUTES);
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
  const freshThresholdMs = now.getTime() - maxLagMinutes * 60_000;

  let stats: { total: string | number; older_than_cutoff: string | number; max_at: string } | undefined;
  try {
    const rows = await ch.query<{ total: string | number; older_than_cutoff: string | number; max_at: string }>(
      `SELECT
         count() AS total,
         countIf(at < toDateTime64({cutoff:String}, 3, 'UTC')) AS older_than_cutoff,
         max(at) AS max_at
       FROM bot_events`,
      { cutoff: formatClickHouseTimestamp(cutoff) },
    );
    stats = rows[0];
  } catch {
    return { deleted: 0, batches: 0, retentionDays, skipped: true, reason: "clickhouse_unreachable" };
  }

  const total = Number(stats?.total ?? 0);
  if (!Number.isFinite(total) || total <= 0) {
    return { deleted: 0, batches: 0, retentionDays, skipped: true, reason: "clickhouse_empty" };
  }

  const maxAt = parseClickHouseTimestamp(stats?.max_at);
  if (!maxAt || maxAt.getTime() < freshThresholdMs) {
    return { deleted: 0, batches: 0, retentionDays, skipped: true, reason: "clickhouse_lagging" };
  }

  const olderThanCutoff = Number(stats?.older_than_cutoff ?? 0);
  if (!Number.isFinite(olderThanCutoff) || olderThanCutoff <= 0) {
    return { deleted: 0, batches: 0, retentionDays, skipped: true, reason: "clickhouse_missing_history" };
  }

  const batchSize = Math.min(Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_PRUNE_BATCH_SIZE)), DEFAULT_PRUNE_BATCH_SIZE);
  const maxRows = Math.max(batchSize, Math.trunc(options.maxRowsPerTick ?? DEFAULT_PRUNE_MAX_ROWS_PER_TICK));
  const logger = options.logger ?? console;

  let deleted = 0;
  let batches = 0;
  while (deleted < maxRows) {
    if (options.signal?.aborted) {
      return { deleted, batches, retentionDays, skipped: deleted === 0, reason: "aborted" };
    }
    const limit = Math.min(batchSize, maxRows - deleted);
    const { rowCount } = await db.query(
      `DELETE FROM bot_events
       WHERE ctid IN (
         SELECT ctid FROM bot_events
         WHERE at < now() - make_interval(days => $1)
         LIMIT $2
       )`,
      [retentionDays, limit],
    );
    const count = rowCount ?? 0;
    batches++;
    deleted += count;
    if (count < limit) break;
  }

  if (deleted > 0) {
    logger.log(JSON.stringify({ type: "pg_bot_events_pruned", deleted, retentionDays, batches }));
  }
  return { deleted, batches, retentionDays };
}
