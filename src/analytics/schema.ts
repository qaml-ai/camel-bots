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

      // Distinct active end users per (day, bot, user_id) for Q.daily() and Q.dashboardUsers()/dashboardBots() without scanning bot_events.
      `CREATE TABLE IF NOT EXISTS ops_event_people (
        day Date,
        bot String,
        user_id String,
        last_at DateTime64(3, 'UTC')
      )
      ENGINE = ReplacingMergeTree(last_at)
      PARTITION BY toYYYYMM(day)
      ORDER BY (day, bot, user_id)
      TTL day + INTERVAL 45 DAY`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS mv_ops_event_people TO ops_event_people AS
      SELECT
        toDate(at, 'UTC') AS day,
        bot,
        assumeNotNull(bot_events.user_id) AS user_id,
        at AS last_at
      FROM bot_events
      WHERE isNotNull(bot_events.user_id) AND ${CLICKHOUSE_USAGE_EXPR} = 'used'`,

      // Latest event timestamp per bot for Q.dashboardUsers()/dashboardBots() without full bot_events scans.
      `CREATE TABLE IF NOT EXISTS bot_last_event (
        bot String,
        last_at SimpleAggregateFunction(max, DateTime64(3, 'UTC'))
      )
      ENGINE = AggregatingMergeTree()
      ORDER BY (bot)`,

      `CREATE MATERIALIZED VIEW IF NOT EXISTS mv_bot_last_event TO bot_last_event AS
      SELECT
        bot,
        max(at) AS last_at
      FROM bot_events
      GROUP BY bot`,
    ],
  };
}

const MV_SEED_TIMEOUT_MS = 120_000;

/** Idempotently ensure the ClickHouse database, base analytics tables, and rollup materialized views exist. */
export async function ensureClickHouseSchema(ch: ClickHouseClient): Promise<void> {
  const { createDatabase, tablesAndViews } = clickhouseSchemaStatements(ch.database);
  await ch.exec(createDatabase, undefined, { database: null });
  for (const statement of tablesAndViews) {
    await ch.exec(statement);
  }

  // One-time idempotent seed for newly-added materialized views when bot_events already has rows.
  // Safe under concurrent startup across multiple tasks because both engines merge duplicates via max(last_at).
  const lastEventCount = await ch.query<{ n: string | number }>("SELECT count() AS n FROM bot_last_event");
  if (Number(lastEventCount[0]?.n ?? 0) === 0) {
    const hasEvents = await ch.query<{ has_rows: string | number }>("SELECT 1 AS has_rows FROM bot_events LIMIT 1");
    if (hasEvents.length > 0) {
      await ch.exec(
        `INSERT INTO bot_last_event
         SELECT bot, max(at) AS last_at
         FROM bot_events
         GROUP BY bot`,
        undefined,
        { timeoutMs: MV_SEED_TIMEOUT_MS },
      );
    }
  }

  const peopleCount = await ch.query<{ n: string | number }>("SELECT count() AS n FROM ops_event_people");
  if (Number(peopleCount[0]?.n ?? 0) === 0) {
    const hasRecentEvents = await ch.query<{ has_rows: string | number }>(
      "SELECT 1 AS has_rows FROM bot_events WHERE at >= now() - INTERVAL 45 DAY LIMIT 1",
    );
    if (hasRecentEvents.length > 0) {
      await ch.exec(
        `INSERT INTO ops_event_people
         SELECT
           toDate(at, 'UTC') AS day,
           bot,
           assumeNotNull(bot_events.user_id) AS user_id,
           max(at) AS last_at
         FROM bot_events
         WHERE at >= now() - INTERVAL 45 DAY
           AND isNotNull(bot_events.user_id)
           AND ${CLICKHOUSE_USAGE_EXPR} = 'used'
         GROUP BY day, bot, user_id`,
        undefined,
        { timeoutMs: MV_SEED_TIMEOUT_MS },
      );
    }
  }
}
