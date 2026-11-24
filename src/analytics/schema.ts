import { assertClickHouseIdentifier, type ClickHouseClient } from "./clickhouse.ts";

/**
 * ClickHouse USAGE classification expression matching Postgres `USAGE_SQL` (`src/ops/queries.ts`) 1-for-1:
 *  - 'failed'    : ok = 0
 *  - 'ai'        : kind IN ('agent', 'tool')
 *  - 'used'      : kind IN ('command', 'interaction') OR acted = 1
 *  - 'quiet'     : acted = 0 AND worked = 1
 *  - 'untracked' : acted IS NULL
 *  - 'heard'     : everything else
 */
export const CLICKHOUSE_USAGE_EXPR = `multiIf(
  ok = 0, 'failed',
  kind IN ('agent', 'tool'), 'ai',
  kind IN ('command', 'interaction') OR ifNull(acted, 0) = 1, 'used',
  isNotNull(acted) AND ifNull(acted, 0) = 0 AND ifNull(worked, 0) = 1, 'quiet',
  isNull(acted), 'untracked',
  'heard'
)`;

/** Build the ordered, idempotent ClickHouse DDL statements for a given database. */
export function clickhouseSchemaStatements(database = "camel_bots"): {
  createDatabase: string;
  tablesAndViews: string[];
} {
  const db = assertClickHouseIdentifier(database, "database");
  return {
    createDatabase: `CREATE DATABASE IF NOT EXISTS ${db}`,
    tablesAndViews: [
      // Raw bot execution events (maps 1-for-1 to Postgres bot_events).
      `CREATE TABLE IF NOT EXISTS bot_events (
        id UInt64,
        bot String,
        version Nullable(Int32),
        kind LowCardinality(String),
        name Nullable(String),
        guild Nullable(String),
        channel Nullable(String),
        user_id Nullable(String),
        user_name Nullable(String),
        ok UInt8,
        reason LowCardinality(Nullable(String)),
        wall_ms Int32,
        cpu_ms Nullable(Int32),
        error Nullable(String),
        node Nullable(String),
        acted Nullable(UInt8),
        worked Nullable(UInt8),
        user_chose Nullable(UInt8),
        at DateTime64(3, 'UTC')
      )
      ENGINE = ReplacingMergeTree()
      PARTITION BY toYYYYMM(at)
      ORDER BY (bot, at, kind, id)
      TTL toDateTime(at) + INTERVAL 180 DAY`,

      // Operational events (maps 1-for-1 to Postgres ops_events).
      `CREATE TABLE IF NOT EXISTS ops_events (
        id UInt64,
        kind LowCardinality(String),
        subject Nullable(String),
        detail String,
        node Nullable(String),
        at DateTime64(3, 'UTC')
      )
      ENGINE = ReplacingMergeTree()
      PARTITION BY toYYYYMM(at)
      ORDER BY (kind, at, id)
      TTL toDateTime(at) + INTERVAL 180 DAY`,

      // Bot runtime logs (maps 1-for-1 to Postgres bot_logs; kept 30 days in ClickHouse vs 7 days in PG).
      `CREATE TABLE IF NOT EXISTS bot_logs (
        id UInt64,
        bot String,
        event_id UInt64,
        level LowCardinality(String),
        message String,
        at DateTime64(3, 'UTC')
      )
      ENGINE = ReplacingMergeTree()
      PARTITION BY toYYYYMM(at)
      ORDER BY (bot, at, id)
      TTL toDateTime(at) + INTERVAL 30 DAY`,

      // Voice turn latency metrics (maps 1-for-1 to Postgres voice_turns).
      `CREATE TABLE IF NOT EXISTS voice_turns (
        id String,
        bot String,
        session Nullable(String),
        speech_end_at DateTime64(3, 'UTC'),
        asked_at DateTime64(3, 'UTC'),
        first_audio_at Nullable(DateTime64(3, 'UTC'))
      )
      ENGINE = ReplacingMergeTree()
      PARTITION BY toYYYYMM(asked_at)
      ORDER BY (bot, asked_at, id)
      TTL toDateTime(asked_at) + INTERVAL 180 DAY`,

      // Native SummingMergeTree rollup tables + Materialized Views replacing src/ops/event-rollup.ts Postgres grinding.
      `CREATE TABLE IF NOT EXISTS ops_event_hours (
        day Date,
        hour DateTime('UTC'),
        bot String,
        usage LowCardinality(String),
        n UInt64
      )
      ENGINE = SummingMergeTree(n)
      PARTITION BY toYYYYMM(day)
      ORDER BY (day, hour, bot, usage)`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS mv_ops_event_hours TO ops_event_hours AS
      SELECT
        toDate(at, 'UTC') AS day,
        toStartOfHour(at) AS hour,
        bot,
        ${CLICKHOUSE_USAGE_EXPR} AS usage,
        toUInt64(1) AS n
      FROM bot_events`,

      `CREATE TABLE IF NOT EXISTS ops_event_days (
        day Date,
        bot String,
        usage LowCardinality(String),
        n UInt64
      )
      ENGINE = SummingMergeTree(n)
      PARTITION BY toYYYYMM(day)
      ORDER BY (day, bot, usage)`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS mv_ops_event_days TO ops_event_days AS
      SELECT
        toDate(at, 'UTC') AS day,
        bot,
        ${CLICKHOUSE_USAGE_EXPR} AS usage,
        toUInt64(1) AS n
      FROM bot_events`,

      `CREATE TABLE IF NOT EXISTS ops_event_kind_hours (
        day Date,
        hour DateTime('UTC'),
        bot String,
        kind LowCardinality(String),
        usage LowCardinality(String),
        n UInt64
      )
      ENGINE = SummingMergeTree(n)
      PARTITION BY toYYYYMM(day)
      ORDER BY (day, hour, bot, kind, usage)`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS mv_ops_event_kind_hours TO ops_event_kind_hours AS
      SELECT
        toDate(at, 'UTC') AS day,
        toStartOfHour(at) AS hour,
        bot,
        kind,
        ${CLICKHOUSE_USAGE_EXPR} AS usage,
        toUInt64(1) AS n
      FROM bot_events`,

      `CREATE TABLE IF NOT EXISTS ops_event_kind_days (
        day Date,
        bot String,
        kind LowCardinality(String),
        usage LowCardinality(String),
        n UInt64
      )
      ENGINE = SummingMergeTree(n)
      PARTITION BY toYYYYMM(day)
      ORDER BY (day, bot, kind, usage)`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS mv_ops_event_kind_days TO ops_event_kind_days AS
      SELECT
        toDate(at, 'UTC') AS day,
        bot,
        kind,
        ${CLICKHOUSE_USAGE_EXPR} AS usage,
        toUInt64(1) AS n
      FROM bot_events`,
    ],
  };
}

/** Idempotently ensure the ClickHouse database, base analytics tables, and rollup materialized views exist. */
export async function ensureClickHouseSchema(ch: ClickHouseClient): Promise<void> {
  const { createDatabase, tablesAndViews } = clickhouseSchemaStatements(ch.database);
  await ch.exec(createDatabase, undefined, { database: null });
  for (const statement of tablesAndViews) {
    await ch.exec(statement);
  }
}
