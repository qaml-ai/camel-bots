#!/usr/bin/env node
/**
 * Resumable, throttled Postgres -> ClickHouse backfill and verification script.
 *
 * Usage:
 *   node --experimental-strip-types scripts/backfill-clickhouse.ts \
 *     --tables=bot_events,ops_events,bot_logs,voice_turns \
 *     [--mode=resume|gap|from-start] [--from-start] [--after-id=0] [--until-id=1000000] \
 *     [--batch=5000] [--delay-ms=100] [--since=2026-01-01] [--verify]
 *
 * Modes:
 *   - resume (default): resume forward from ClickHouse max(id) (or latest voice_turns asked_at).
 *   - gap: fill historical rows BEFORE ClickHouse's earliest row (id < min(id), or earlier asked_at),
 *     for backfilling historical data after live dual-write is already inserting at the head.
 *   - from-start (--from-start): scan from id > 0 (or --after-id) up to current PG head (or --until-id),
 *     relying on ClickHouse ReplacingMergeTree deduplication for any overlap with live dual-write.
 *
 * Environment:
 *   DATABASE_URL, DATABASE_HOST (optional, RDS Proxy)
 *   CLICKHOUSE_URL, CLICKHOUSE_DATABASE (default camel_bots), CLICKHOUSE_USER (default camel_bots), CLICKHOUSE_PASSWORD
 */
import { pathToFileURL } from "node:url";
import { createPool, databaseUrl, transaction, type Db } from "../src/db.ts";
import {
  ClickHouseClient,
  clickhouseConfigFromEnv,
  ensureClickHouseSchema,
  formatClickHouseTimestamp,
  safeClickHouseUrl,
  serializeBotEvent,
  serializeBotLog,
  serializeOpsEvent,
  serializeVoiceTurn,
  type AnalyticsTable,
} from "../src/analytics/index.ts";

const ALL_TABLES: readonly AnalyticsTable[] = ["bot_events", "ops_events", "bot_logs", "voice_turns"];
const ALL_MODES = ["resume", "gap", "from-start"] as const;
export type BackfillMode = (typeof ALL_MODES)[number];

export interface BackfillOptions {
  tables: AnalyticsTable[];
  batch: number;
  delayMs: number;
  since?: Date;
  verify: boolean;
  days: number;
  mode: BackfillMode;
  fromStart: boolean;
  afterId?: bigint;
  untilId?: bigint;
}

export interface TableBackfillResult {
  table: AnalyticsTable;
  copied: number;
  batches: number;
  resumeWatermark: string | number | null;
  untilWatermark?: string | number | null;
  mode: BackfillMode;
}

export interface DayVerificationRow {
  day: string;
  pgCount: number;
  chCount: number;
  pgMinAt: string | null;
  chMinAt: string | null;
  pgMaxAt: string | null;
  chMaxAt: string | null;
  match: boolean;
}

export interface TableVerificationResult {
  table: AnalyticsTable;
  pgTotal: number;
  chTotal: number;
  days: DayVerificationRow[];
  ok: boolean;
}

export function parseBackfillArgs(argv: readonly string[]): BackfillOptions {
  let tables: AnalyticsTable[] = [...ALL_TABLES];
  let batch = 5_000;
  let delayMs = 100;
  let since: Date | undefined;
  let verify = false;
  let days = 30;
  let mode: BackfillMode = "resume";
  let afterId: bigint | undefined;
  let untilId: bigint | undefined;

  for (const arg of argv) {
    if (arg === "--verify") {
      verify = true;
    } else if (arg.startsWith("--days=")) {
      const parsed = Number(arg.slice("--days=".length));
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
        throw new Error(`--days must be an integer between 1 and 365, got ${arg}`);
      }
      days = parsed;
    } else if (arg === "--from-start") {
      mode = "from-start";
    } else if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length).trim();
      if (!ALL_MODES.includes(value as BackfillMode)) {
        throw new Error(`Invalid --mode ${JSON.stringify(value)}; expected one of: ${ALL_MODES.join(", ")}`);
      }
      mode = value as BackfillMode;
    } else if (arg.startsWith("--after-id=")) {
      const raw = arg.slice("--after-id=".length).trim();
      if (!/^\d+$/.test(raw)) throw new Error(`--after-id must be a non-negative integer, got ${arg}`);
      afterId = BigInt(raw);
    } else if (arg.startsWith("--until-id=")) {
      const raw = arg.slice("--until-id=".length).trim();
      if (!/^\d+$/.test(raw) || BigInt(raw) < 1n) throw new Error(`--until-id must be a positive integer, got ${arg}`);
      untilId = BigInt(raw);
    } else if (arg.startsWith("--tables=")) {
      const requested = arg.slice("--tables=".length).split(",").map(s => s.trim()).filter(Boolean);
      if (!requested.length) throw new Error("--tables must list at least one table");
      for (const name of requested) {
        if (!ALL_TABLES.includes(name as AnalyticsTable)) {
          throw new Error(`Unknown table ${JSON.stringify(name)}; expected one of: ${ALL_TABLES.join(", ")}`);
        }
      }
      tables = requested as AnalyticsTable[];
    } else if (arg.startsWith("--batch=")) {
      const parsed = Number(arg.slice("--batch=".length));
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100_000) {
        throw new Error(`--batch must be an integer between 1 and 100000, got ${arg}`);
      }
      batch = parsed;
    } else if (arg.startsWith("--delay-ms=")) {
      const parsed = Number(arg.slice("--delay-ms=".length));
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 60_000) {
        throw new Error(`--delay-ms must be an integer between 0 and 60000, got ${arg}`);
      }
      delayMs = parsed;
    } else if (arg.startsWith("--since=")) {
      const raw = arg.slice("--since=".length).trim();
      const parsed = new Date(raw.includes("T") ? raw : `${raw}T00:00:00.000Z`);
      if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid --since date: ${raw}`);
      since = parsed;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node scripts/backfill-clickhouse.ts [--tables=${ALL_TABLES.join(",")}] [--mode=resume|gap|from-start] [--from-start] [--after-id=0] [--until-id=N] [--batch=5000] [--delay-ms=100] [--since=2026-01-01] [--verify] [--days=30]`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (afterId !== undefined && untilId !== undefined && afterId >= untilId) {
    throw new Error(`--after-id (${afterId}) must be strictly less than --until-id (${untilId})`);
  }

  return {
    tables,
    batch,
    delayMs,
    ...(since ? { since } : {}),
    verify,
    days,
    mode,
    fromStart: mode === "from-start",
    ...(afterId !== undefined ? { afterId } : {}),
    ...(untilId !== undefined ? { untilId } : {}),
  };
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function getNumericWatermark(ch: ClickHouseClient, table: Exclude<AnalyticsTable, "voice_turns">): Promise<bigint> {
  const rows = await ch.query<{ max_id: string | number }>(`SELECT max(id) AS max_id FROM ${table}`);
  const raw = rows[0]?.max_id;
  if (raw === undefined || raw === null || raw === "") return 0n;
  return BigInt(raw);
}

async function getNumericMinWatermark(ch: ClickHouseClient, table: Exclude<AnalyticsTable, "voice_turns">): Promise<{ count: bigint; minId: bigint }> {
  const rows = await ch.query<{ n: string | number; min_id: string | number }>(`SELECT count() AS n, min(id) AS min_id FROM ${table}`);
  const count = BigInt(rows[0]?.n ?? 0);
  const minId = count > 0n && rows[0]?.min_id !== undefined && rows[0]?.min_id !== null && rows[0]?.min_id !== ""
    ? BigInt(rows[0].min_id)
    : 0n;
  return { count, minId };
}

async function getVoiceTurnWatermark(ch: ClickHouseClient, direction: "DESC" | "ASC" = "DESC"): Promise<{ askedAt: Date; id: string } | null> {
  const rows = await ch.query<{ asked_at: string; id: string }>(
    `SELECT toString(asked_at) AS asked_at, id FROM voice_turns ORDER BY asked_at ${direction}, id ${direction} LIMIT 1`,
  );
  const top = rows[0];
  if (!top || !top.asked_at) return null;
  const iso = top.asked_at.includes("T") ? top.asked_at : `${top.asked_at.replace(" ", "T")}Z`;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return { askedAt: parsed, id: top.id };
}

export async function backfillTable(
  db: Db,
  ch: ClickHouseClient,
  table: AnalyticsTable,
  options: {
    batch: number;
    delayMs: number;
    since?: Date;
    mode?: BackfillMode;
    fromStart?: boolean;
    afterId?: bigint;
    untilId?: bigint;
    onProgress?: (info: { table: AnalyticsTable; copied: number; batches: number; lastId: string }) => void;
  },
): Promise<TableBackfillResult> {
  const mode: BackfillMode = options.mode ?? (options.fromStart ? "from-start" : "resume");
  let copied = 0;
  let batches = 0;

  if (table === "voice_turns") {
    let existing: { askedAt: Date; id: string } | null = null;
    let cursorAt: Date = options.since ?? new Date(0);
    let cursorId = "";
    let untilAt: Date | null = null;
    let untilId: string | null = null;

    if (mode === "resume") {
      existing = await getVoiceTurnWatermark(ch, "DESC");
      if (existing) {
        cursorAt = existing.askedAt;
        cursorId = existing.id;
      }
    } else if (mode === "gap") {
      const earliest = await getVoiceTurnWatermark(ch, "ASC");
      if (earliest) {
        untilAt = earliest.askedAt;
        untilId = earliest.id;
      }
    }

    while (true) {
      const { rows } = await db.query<{
        id: string;
        bot: string;
        session: string | null;
        speech_end_at: Date;
        asked_at: Date;
        asked_at_ms: Date;
        first_audio_at: Date | null;
      }>(
        `select id, bot, session, speech_end_at, asked_at, date_trunc('milliseconds', asked_at) as asked_at_ms, first_audio_at
         from voice_turns
         where (date_trunc('milliseconds', asked_at), id) > ($1::timestamptz, $2::text)
           and ($3::timestamptz is null or (date_trunc('milliseconds', asked_at), id) < ($3::timestamptz, $4::text))
           and ($5::timestamptz is null or asked_at >= $5::timestamptz)
         order by date_trunc('milliseconds', asked_at) asc, id asc
         limit $6`,
        [cursorAt, cursorId, untilAt, untilId, options.since ?? null, options.batch],
      );
      if (!rows.length) break;
      const serialized = rows.map(row => serializeVoiceTurn(row));
      await ch.insert("voice_turns", serialized, { timeoutMs: 30_000 });
      const last = rows[rows.length - 1]!;
      cursorAt = last.asked_at_ms instanceof Date ? last.asked_at_ms : new Date(last.asked_at_ms);
      cursorId = last.id;
      copied += rows.length;
      batches++;
      options.onProgress?.({ table, copied, batches, lastId: cursorId });
      if (rows.length < options.batch) break;
      if (options.delayMs > 0) await sleep(options.delayMs);
    }

    return {
      table,
      copied,
      batches,
      mode,
      resumeWatermark: existing ? `${existing.askedAt.toISOString()}/${existing.id}` : null,
      ...(untilAt && untilId ? { untilWatermark: `${untilAt.toISOString()}/${untilId}` } : {}),
    };
  }

  let startWatermark: bigint;
  let untilId: bigint | null = options.untilId ?? null;

  if (mode === "from-start") {
    startWatermark = options.afterId ?? 0n;
  } else if (mode === "gap") {
    startWatermark = options.afterId ?? 0n;
    const { count, minId } = await getNumericMinWatermark(ch, table);
    if (count > 0n) {
      const gapCeiling = minId > 0n ? minId - 1n : 0n;
      untilId = untilId !== null ? (untilId < gapCeiling ? untilId : gapCeiling) : gapCeiling;
    }
  } else {
    startWatermark = options.afterId ?? (await getNumericWatermark(ch, table));
  }

  if (untilId !== null && startWatermark >= untilId) {
    return {
      table,
      copied: 0,
      batches: 0,
      mode,
      resumeWatermark: Number(startWatermark),
      untilWatermark: Number(untilId),
    };
  }

  let cursor = startWatermark;

  while (true) {
    let serialized: Array<Record<string, unknown>> = [];
    let lastId: bigint = cursor;
    const untilParam = untilId !== null ? untilId.toString() : null;

    if (table === "bot_events") {
      const { rows } = await db.query<{
        id: string;
        bot: string;
        version: number | null;
        kind: string;
        name: string | null;
        guild: string | null;
        channel: string | null;
        user_id: string | null;
        user_name: string | null;
        ok: boolean;
        reason: string | null;
        wall_ms: number;
        cpu_ms: number | null;
        error: string | null;
        node: string | null;
        acted: boolean | null;
        worked: boolean | null;
        user_chose: boolean | null;
        at: Date;
      }>(
        `select id, bot, version, kind, name, guild, channel, user_id, user_name, ok, reason, wall_ms, cpu_ms, error, node, acted, worked, user_chose, at
         from bot_events
         where id > $1::bigint
           and ($2::bigint is null or id <= $2::bigint)
           and ($3::timestamptz is null or at >= $3::timestamptz)
         order by id asc
         limit $4`,
        [cursor.toString(), untilParam, options.since ?? null, options.batch],
      );
      if (!rows.length) break;
      serialized = rows.map(row => serializeBotEvent(row));
      lastId = BigInt(rows[rows.length - 1]!.id);
    } else if (table === "ops_events") {
      const { rows } = await db.query<{
        id: string;
        kind: string;
        subject: string | null;
        detail: Record<string, unknown> | null;
        node: string | null;
        at: Date;
      }>(
        `select id, kind, subject, detail, node, at
         from ops_events
         where id > $1::bigint
           and ($2::bigint is null or id <= $2::bigint)
           and ($3::timestamptz is null or at >= $3::timestamptz)
         order by id asc
         limit $4`,
        [cursor.toString(), untilParam, options.since ?? null, options.batch],
      );
      if (!rows.length) break;
      serialized = rows.map(row => serializeOpsEvent(row));
      lastId = BigInt(rows[rows.length - 1]!.id);
    } else {
      const { rows } = await db.query<{
        id: string;
        bot: string;
        event_id: string;
        level: string;
        message: string;
        at: Date;
      }>(
        `select id, bot, event_id, level, message, at
         from bot_logs
         where id > $1::bigint
           and ($2::bigint is null or id <= $2::bigint)
           and ($3::timestamptz is null or at >= $3::timestamptz)
         order by id asc
         limit $4`,
        [cursor.toString(), untilParam, options.since ?? null, options.batch],
      );
      if (!rows.length) break;
      serialized = rows.map(row => serializeBotLog(row));
      lastId = BigInt(rows[rows.length - 1]!.id);
    }

    await ch.insert(table, serialized, { timeoutMs: 30_000 });
    cursor = lastId;
    copied += serialized.length;
    batches++;
    options.onProgress?.({ table, copied, batches, lastId: cursor.toString() });
    if (serialized.length < options.batch) break;
    if (untilId !== null && cursor >= untilId) break;
    if (options.delayMs > 0) await sleep(options.delayMs);
  }

  return {
    table,
    copied,
    batches,
    mode,
    resumeWatermark: Number(startWatermark),
    ...(untilId !== null ? { untilWatermark: Number(untilId) } : {}),
  };
}

export async function verifyTable(db: Db, ch: ClickHouseClient, table: AnalyticsTable, daysBack = 30): Promise<TableVerificationResult> {
  const tsCol = table === "voice_turns" ? "asked_at" : "at";
  const clampedDays = Math.max(1, Math.trunc(daysBack));
  // Query Postgres one UTC day at a time using indexed [day_start, day_end) bounds and a generous
  // per-transaction statement_timeout so large tables (20+ GB bot_events) never hit RDS Proxy's 30s timeout.
  const { rows: spans } = await db.query<{ day: string; day_start: Date; day_end: Date }>(
    `select to_char((now() at time zone 'UTC')::date - n, 'YYYY-MM-DD') as day,
            ((now() at time zone 'UTC')::date - n)::timestamp at time zone 'UTC' as day_start,
            ((now() at time zone 'UTC')::date - n + 1)::timestamp at time zone 'UTC' as day_end
     from generate_series(0, $1::int - 1) n
     order by n asc`,
    [clampedDays],
  );
  const pgRows: Array<{ day: string; n: string; min_at: Date | null; max_at: Date | null }> = [];
  for (const span of spans) {
    const row = await transaction(db, async sql => {
      await sql.query("set local statement_timeout = '120s'");
      const { rows } = await sql.query<{ n: string; min_at: Date | null; max_at: Date | null }>(
        `select count(*)::bigint as n, min(${tsCol}) as min_at, max(${tsCol}) as max_at
         from ${table}
         where ${tsCol} >= $1::timestamptz and ${tsCol} < $2::timestamptz`,
        [span.day_start, span.day_end],
      );
      return rows[0];
    });
    if (row && Number(row.n) > 0) {
      pgRows.push({ day: span.day, n: row.n, min_at: row.min_at, max_at: row.max_at });
    }
  }

  const windowStart = spans[spans.length - 1]!.day_start;
  const chRows = await ch.query<{ day: string; n: string | number; min_at: string | null; max_at: string | null }>(
    `SELECT toString(toDate(${tsCol}, 'UTC')) AS day,
            count() AS n,
            toString(min(${tsCol})) AS min_at,
            toString(max(${tsCol})) AS max_at
     FROM ${table} FINAL
     WHERE ${tsCol} >= toDateTime64({since:String}, 3, 'UTC')
     GROUP BY day
     ORDER BY day DESC`,
    { since: formatClickHouseTimestamp(windowStart) },
    { timeoutMs: 60_000 },
  );

  const pgByDay = new Map(pgRows.map(r => [r.day, r]));
  const chByDay = new Map(chRows.map(r => [r.day, r]));
  const allDays = [...new Set([...pgByDay.keys(), ...chByDay.keys()])].sort().reverse();

  let pgTotal = 0;
  let chTotal = 0;
  const days: DayVerificationRow[] = allDays.map(day => {
    const pgRow = pgByDay.get(day);
    const chRow = chByDay.get(day);
    const pgCount = pgRow ? Number(pgRow.n) : 0;
    const chCount = chRow ? Number(chRow.n) : 0;
    pgTotal += pgCount;
    chTotal += chCount;
    return {
      day,
      pgCount,
      chCount,
      pgMinAt: pgRow?.min_at ? new Date(pgRow.min_at).toISOString() : null,
      chMinAt: chRow?.min_at ?? null,
      pgMaxAt: pgRow?.max_at ? new Date(pgRow.max_at).toISOString() : null,
      chMaxAt: chRow?.max_at ?? null,
      match: pgCount === chCount,
    };
  });

  return { table, pgTotal, chTotal, days, ok: days.every(d => d.match) };
}

async function main() {
  const options = parseBackfillArgs(process.argv.slice(2));
  const rawDbUrl = process.env.DATABASE_URL;
  if (!rawDbUrl) throw new Error("DATABASE_URL must be set");
  const chConfig = clickhouseConfigFromEnv(process.env);
  if (!chConfig) throw new Error("CLICKHOUSE_URL must be set");

  const db = createPool(databaseUrl(rawDbUrl, process.env.DATABASE_HOST), {
    max: 2,
    statement_timeout: 120_000,
    query_timeout: 130_000,
  });
  const ch = new ClickHouseClient({ ...chConfig, timeoutMs: 60_000 });

  try {
    console.log(JSON.stringify({
      type: "backfill_start",
      clickhouse: safeClickHouseUrl(ch.url),
      database: ch.database,
      ...options,
      ...(options.afterId !== undefined ? { afterId: options.afterId.toString() } : {}),
      ...(options.untilId !== undefined ? { untilId: options.untilId.toString() } : {}),
    }));
    if (!(await ch.ping(5_000))) throw new Error(`ClickHouse at ${safeClickHouseUrl(ch.url)} did not answer /ping`);
    await ensureClickHouseSchema(ch);

    if (options.verify) {
      let allOk = true;
      for (const table of options.tables) {
        const result = await verifyTable(db, ch, table, options.days);
        if (!result.ok) allOk = false;
        console.log(JSON.stringify({ type: "backfill_verify", ...result }));
      }
      if (!allOk) process.exitCode = 1;
      return;
    }

    for (const table of options.tables) {
      const result = await backfillTable(db, ch, table, {
        batch: options.batch,
        delayMs: options.delayMs,
        mode: options.mode,
        ...(options.since ? { since: options.since } : {}),
        ...(options.afterId !== undefined ? { afterId: options.afterId } : {}),
        ...(options.untilId !== undefined ? { untilId: options.untilId } : {}),
        onProgress: progress => console.log(JSON.stringify({ type: "backfill_progress", ...progress })),
      });
      console.log(JSON.stringify({ type: "backfill_table_done", ...result }));
    }
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(JSON.stringify({ type: "backfill_failed", error: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  });
}
