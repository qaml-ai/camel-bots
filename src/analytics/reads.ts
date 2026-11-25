import type { Db } from "../db.ts";
import {
  formatClickHouseStringArray,
  formatClickHouseTimestamp,
  parseClickHouseTimestamp,
  type ClickHouseClient,
} from "./clickhouse.ts";
import { CfAnalyticsClient } from "./cf-ae.ts";
import {
  readCfBotFailures,
  readCfBotUsage24h,
  readCfBotsFailingWide,
  readCfDailyEventStats,
  readCfDigestEventCounts24h,
  readCfErrorHandlers,
  readCfEventDays,
  readCfEventHours,
  readCfEventKindDays,
  readCfEventKindHours,
  readCfMissingPermissions,
  readCfOtherChannelActivity,
  readCfRolling7d,
  readCfSilentBotCandidates,
  readCfWallCpuEvents,
} from "./cf-ae-reads.ts";
import { CLICKHOUSE_USAGE_EXPR } from "./schema.ts";

export type AnalyticsReadClient = ClickHouseClient | CfAnalyticsClient;

/**
 * ClickHouse error-kind grouping expression matching Postgres `ERROR_KIND_SQL` (`src/ops/queries.ts`) 1-for-1:
 * first line, hex strings (>= 8 hex chars) folded to 'X', digits folded to 'N', truncated to 100 UTF-8 chars.
 */
export const CLICKHOUSE_ERROR_KIND_EXPR = `substringUTF8(
  replaceRegexpAll(
    replaceRegexpAll(
      splitByChar('\\n', ifNull(error, ''))[1],
      '[0-9a-fA-F]{8,}',
      'X'
    ),
    '[0-9]+',
    'N'
  ),
  1,
  100
)`;

export interface ClickHouseReadContext {
  client?: ClickHouseClient;
  readsEnabled: boolean;
  cfClient?: CfAnalyticsClient;
  cfReadsEnabled?: boolean;
  pgBotEventsRetentionDays?: number;
  logger?: { error(line: string): void };
}

/** Per-database analytics client & read/retention configuration registered by createNode(). */
const readContexts = new WeakMap<object, ClickHouseReadContext>();

/** Register (or clear with null) analytics read/retention configuration for a Postgres Db pool. */
export function registerClickHouseReader(db: Db, context: ClickHouseReadContext | null): void {
  if (context) readContexts.set(db, context);
  else readContexts.delete(db);
}

/** Return the registered ClickHouse context for a Db pool, if any. */
export function getClickHouseContext(db: Db): ClickHouseReadContext | undefined {
  return readContexts.get(db);
}

/** Return the registered ClickHouse client for a Db pool (regardless of whether OLAP reads are enabled). */
export function getClickHouseClient(db: Db): ClickHouseClient | undefined {
  return readContexts.get(db)?.client;
}

/** Return true when external OLAP reads (Cloudflare WAE or ClickHouse) are enabled on this Db pool. */
export function isClickHouseReadsEnabled(db: Db): boolean {
  const ctx = readContexts.get(db);
  return Boolean((ctx?.cfClient?.canRead && ctx.cfReadsEnabled) || (ctx?.client && ctx.readsEnabled));
}

/** Return the registered analytics read client when OLAP reads are enabled on this Db pool. */
export function getClickHouseReadClient(db: Db): AnalyticsReadClient | undefined {
  const ctx = readContexts.get(db);
  if (ctx?.cfClient?.canRead && ctx.cfReadsEnabled) return ctx.cfClient;
  return ctx?.readsEnabled ? ctx.client : undefined;
}

/** Return the configured Postgres `bot_events` retention window (days) registered on this Db pool, if any. */
export function getPgBotEventsRetentionDays(db: Db): number | undefined {
  return readContexts.get(db)?.pgBotEventsRetentionDays;
}

/**
 * Run an OLAP read against Cloudflare Workers Analytics Engine (when `CF_ANALYTICS_READS=true`) or
 * ClickHouse (when `CLICKHOUSE_READS=true`), transparently falling back on error/timeout.
 */
export async function withClickHouseFallback<T>(
  db: Db,
  query: string,
  runClickHouse: (ch: AnalyticsReadClient) => Promise<T>,
  runPostgres: () => Promise<T>,
): Promise<T> {
  const ctx = readContexts.get(db);
  if (ctx?.cfClient?.canRead && ctx.cfReadsEnabled) {
    try {
      return await runClickHouse(ctx.cfClient);
    } catch (error) {
      (ctx.logger ?? console).error(JSON.stringify({
        type: "cf_analytics_read_fallback",
        query,
        error: error instanceof Error ? error.message : String(error),
      }));
      if (ctx.client && ctx.readsEnabled) {
        try {
          return await runClickHouse(ctx.client);
        } catch (chError) {
          (ctx.logger ?? console).error(JSON.stringify({
            type: "clickhouse_read_fallback",
            query,
            error: chError instanceof Error ? chError.message : String(chError),
          }));
        }
      }
      return runPostgres();
    }
  }
  if (!ctx?.client || !ctx.readsEnabled) return runPostgres();
  try {
    return await runClickHouse(ctx.client);
  } catch (error) {
    (ctx.logger ?? console).error(JSON.stringify({
      type: "clickhouse_read_fallback",
      query,
      error: error instanceof Error ? error.message : String(error),
    }));
    return runPostgres();
  }
}

export interface ClickHouseErrorHandlerRow {
  bot: string;
  name: string | null;
  kind: string;
  reason: string;
  errorKind: string;
  count: number;
  lastAt: string | null;
  example: string | null;
}

/**
 * Read handler error aggregates from ClickHouse `bot_events` (replacing the heaviest scan in `Q.errors()`)
 * without `FINAL` (exact deduplication via `uniqExact(id)`, `max(at)`, `argMax(error, id)`),
 * and enrich bot names via a lightweight Postgres lookup on `discord_bots`.
 */
export async function readClickHouseErrorHandlers(
  ch: AnalyticsReadClient,
  db: Db,
  options: { seconds: number; bots?: string[]; text: (value: unknown, chars: number) => string },
): Promise<ClickHouseErrorHandlerRow[]> {
  if (ch instanceof CfAnalyticsClient) return readCfErrorHandlers(ch, db, options);
  if (options.bots && options.bots.length === 0) return [];
  const hasBots = Boolean(options.bots && options.bots.length > 0);
  const rows = await ch.query<{
    bot: string;
    kind: string;
    reason_key: string;
    error_kind: string;
    n: string | number;
    last_at: string;
    example: string | null;
  }>(
    `SELECT
       bot,
       kind,
       ifNull(reason, 'error') AS reason_key,
       ${CLICKHOUSE_ERROR_KIND_EXPR} AS error_kind,
       toUInt64(uniqExact(id)) AS n,
       max(at) AS last_at,
       argMax(error, id) AS example
     FROM bot_events
     WHERE ok = 0
       AND at > now64(3) - toIntervalSecond({seconds:UInt32})
       ${hasBots ? "AND bot IN {bots:Array(String)}" : ""}
     GROUP BY bot, kind, reason_key, error_kind
     ORDER BY n DESC, last_at DESC
     LIMIT 30`,
    {
      seconds: Math.max(1, Math.trunc(options.seconds)),
      ...(hasBots ? { bots: formatClickHouseStringArray(options.bots!) } : {}),
    },
  );
  if (!rows.length) return [];
  const botIds = [...new Set(rows.map(row => row.bot))];
  const { rows: nameRows } = await db.query<{ bot: string; name: string }>(
    "select bot, name from discord_bots where bot = any($1)",
    [botIds],
  );
  const names = new Map(nameRows.map(row => [row.bot, row.name]));
  return rows.map(row => ({
    bot: row.bot,
    name: names.get(row.bot) ?? null,
    kind: row.kind,
    reason: row.reason_key,
    errorKind: row.error_kind,
    count: Number(row.n),
    lastAt: parseClickHouseTimestamp(row.last_at)?.toISOString() ?? null,
    example: row.example ? options.text(row.example, 200) : null,
  }));
}

export interface ClickHouseEventHourRow {
  day: string;
  hour: string;
  bot: string;
  usage: string;
  n: number;
}

/** Read hourly usage rollups from ClickHouse `ops_event_hours` (SummingMergeTree). */
export async function readClickHouseEventHours(
  ch: AnalyticsReadClient,
  options: { since: Date; until?: Date; bots?: string[] },
): Promise<ClickHouseEventHourRow[]> {
  if (ch instanceof CfAnalyticsClient) return readCfEventHours(ch, options);
  if (options.bots && options.bots.length === 0) return [];
  const hasBots = Boolean(options.bots && options.bots.length > 0);
  const sinceIso = formatClickHouseTimestamp(options.since).slice(0, 19);
  const fromDay = options.since.toISOString().slice(0, 10);
  const untilIso = options.until ? formatClickHouseTimestamp(options.until).slice(0, 19) : undefined;
  const rows = await ch.query<{ day_str: string; hour: string; bot: string; usage: string; n: string | number }>(
    `SELECT
       toString(day) AS day_str,
       hour,
       bot,
       usage,
       sum(n) AS n
     FROM ops_event_hours
     WHERE day >= toDate({fromDay:String})
       AND hour >= toDateTime({since:String}, 'UTC')
       ${untilIso ? "AND hour < toDateTime({until:String}, 'UTC')" : ""}
       ${hasBots ? "AND bot IN {bots:Array(String)}" : ""}
     GROUP BY day, hour, bot, usage
     ORDER BY hour, bot, usage`,
    {
      fromDay,
      since: sinceIso,
      ...(untilIso ? { until: untilIso } : {}),
      ...(hasBots ? { bots: formatClickHouseStringArray(options.bots!) } : {}),
    },
  );
  return rows.map(row => ({
    day: row.day_str,
    hour: parseClickHouseTimestamp(row.hour)?.toISOString() ?? row.hour,
    bot: row.bot,
    usage: row.usage,
    n: Number(row.n),
  }));
}

export interface ClickHouseEventDayRow {
  day: string;
  bot: string;
  usage: string;
  n: number;
}

/** Read daily usage rollups from ClickHouse `ops_event_days` (SummingMergeTree). */
export async function readClickHouseEventDays(
  ch: AnalyticsReadClient,
  options: { fromDay: string; toDay?: string; bots?: string[] },
): Promise<ClickHouseEventDayRow[]> {
  if (ch instanceof CfAnalyticsClient) return readCfEventDays(ch, options);
  if (options.bots && options.bots.length === 0) return [];
  const hasBots = Boolean(options.bots && options.bots.length > 0);
  const rows = await ch.query<{ day_str: string; bot: string; usage: string; n: string | number }>(
    `SELECT
       toString(day) AS day_str,
       bot,
       usage,
       sum(n) AS n
     FROM ops_event_days
     WHERE day >= toDate({fromDay:String})
       ${options.toDay ? "AND day <= toDate({toDay:String})" : ""}
       ${hasBots ? "AND bot IN {bots:Array(String)}" : ""}
     GROUP BY day, bot, usage
     ORDER BY day, bot, usage`,
    {
      fromDay: options.fromDay,
      ...(options.toDay ? { toDay: options.toDay } : {}),
      ...(hasBots ? { bots: formatClickHouseStringArray(options.bots!) } : {}),
    },
  );
  return rows.map(row => ({
    day: row.day_str,
    bot: row.bot,
    usage: row.usage,
    n: Number(row.n),
  }));
}

export interface ClickHouseEventKindHourRow {
  hour: string;
  bot: string;
  kind: string;
  usage: string;
  n: number;
}

/**
 * Read hourly usage-by-kind rollups from ClickHouse `ops_event_kind_hours` (SummingMergeTree) plus the first
 * partial hour from `bot_events` (no `FINAL`; exact deduplication via `uniqExact(id)`) to preserve exact
 * start-cutoff semantics (`Q.eventsHourly(..., "hour", ...)`).
 */
export async function readClickHouseEventKindHours(
  ch: AnalyticsReadClient,
  options: { hours: number; now?: Date },
): Promise<ClickHouseEventKindHourRow[]> {
  if (ch instanceof CfAnalyticsClient) return readCfEventKindHours(ch, options);
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - Math.max(1, Math.trunc(options.hours)) * 3600_000);
  const sinceStr = formatClickHouseTimestamp(since);
  const rows = await ch.query<{ hour: string; bot: string; kind: string; usage: string; n: string | number }>(
    `SELECT
       hour,
       bot,
       kind,
       usage,
       sum(n) AS n
     FROM (
       SELECT
         hour,
         bot,
         kind,
         usage,
         sum(n) AS n
       FROM ops_event_kind_hours
       WHERE day >= toDate(toDateTime64({since:String}, 3, 'UTC'), 'UTC')
         AND hour > toStartOfHour(toDateTime64({since:String}, 3, 'UTC'))
       GROUP BY hour, bot, kind, usage
       UNION ALL
       SELECT
         toStartOfHour(at) AS hour,
         bot,
         kind,
         ${CLICKHOUSE_USAGE_EXPR} AS usage,
         toUInt64(uniqExact(id)) AS n
       FROM bot_events
       WHERE at >= toDateTime64({since:String}, 3, 'UTC')
         AND at < toStartOfHour(toDateTime64({since:String}, 3, 'UTC')) + toIntervalHour(1)
       GROUP BY hour, bot, kind, usage
     )
     GROUP BY hour, bot, kind, usage
     ORDER BY hour, bot, kind, usage`,
    { since: sinceStr },
  );
  return rows.map(row => ({
    hour: parseClickHouseTimestamp(row.hour)?.toISOString() ?? row.hour,
    bot: row.bot,
    kind: row.kind,
    usage: row.usage,
    n: Number(row.n),
  }));
}

export interface ClickHouseEventKindDayRow {
  day: string;
  bot: string;
  kind: string;
  usage: string;
  n: number;
}

/** Read daily usage-by-kind rollups from ClickHouse `ops_event_kind_days` (SummingMergeTree). */
export async function readClickHouseEventKindDays(
  ch: AnalyticsReadClient,
  options: { days: number; now?: Date },
): Promise<ClickHouseEventKindDayRow[]> {
  if (ch instanceof CfAnalyticsClient) return readCfEventKindDays(ch, options);
  const now = options.now ?? new Date();
  const daysBack = Math.max(0, Math.trunc(options.days) - 1);
  const fromDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysBack));
  const fromDay = fromDate.toISOString().slice(0, 10);
  const rows = await ch.query<{ day_str: string; bot: string; kind: string; usage: string; n: string | number }>(
    `SELECT
       toString(day) AS day_str,
       bot,
       kind,
       usage,
       sum(n) AS n
     FROM ops_event_kind_days
     WHERE day >= toDate({fromDay:String})
     GROUP BY day, bot, kind, usage
     ORDER BY day, bot, kind, usage`,
    { fromDay },
  );
  return rows.map(row => ({
    day: row.day_str,
    bot: row.bot,
    kind: row.kind,
    usage: row.usage,
    n: Number(row.n),
  }));
}

export interface ClickHouseDailyEventStats {
  events: number;
  failed_events: number;
  quiet: number;
  heard: number;
  ai: number;
  untracked_events: number;
  bots_active: number;
  people_reached: number;
}

/**
 * Read daily non-team event aggregates (`ops_event_days`) and exact distinct people reached (`ops_event_people`,
 * no `FINAL` since `uniqExact(user_id)` is invariant to duplicate/unmerged rows) for `Q.daily()`.
 */
export async function readClickHouseDailyEventStats(
  ch: AnalyticsReadClient,
  options: { days: number; memberRetentionDays: number; teamBots: string[]; now?: Date },
): Promise<Map<string, ClickHouseDailyEventStats>> {
  if (ch instanceof CfAnalyticsClient) return readCfDailyEventStats(ch, options);
  const now = options.now ?? new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const daysBack = Math.max(0, Math.trunc(options.days) - 1);
  const fromDay = new Date(todayUtc.getTime() - daysBack * 86_400_000).toISOString().slice(0, 10);
  const toDay = todayUtc.toISOString().slice(0, 10);
  const peopleStartDay = new Date(todayUtc.getTime() - Math.min(daysBack, options.memberRetentionDays) * 86_400_000).toISOString().slice(0, 10);
  const hasTeam = options.teamBots.length > 0;
  const teamParam = hasTeam ? { teamBots: formatClickHouseStringArray(options.teamBots) } : {};

  const [dayUsageRows, peopleRows] = await Promise.all([
    ch.query<{ day_str: string; bot: string; usage: string; n: string | number }>(
      `SELECT
         toString(day) AS day_str,
         bot,
         usage,
         sum(n) AS n
       FROM ops_event_days
       WHERE day >= toDate({fromDay:String})
         AND day <= toDate({toDay:String})
         ${hasTeam ? "AND bot NOT IN {teamBots:Array(String)}" : ""}
       GROUP BY day, bot, usage`,
      { fromDay, toDay, ...teamParam },
    ),
    ch.query<{ day_str: string; people_reached: string | number }>(
      `SELECT
         toString(day) AS day_str,
         uniqExact(user_id) AS people_reached
       FROM ops_event_people
       WHERE day >= toDate({peopleStartDay:String})
         AND day <= toDate({toDay:String})
         ${hasTeam ? "AND bot NOT IN {teamBots:Array(String)}" : ""}
       GROUP BY day`,
      {
        peopleStartDay,
        toDay,
        ...teamParam,
      },
    ),
  ]);

  const byDay = new Map<string, ClickHouseDailyEventStats>();
  const ensure = (day: string): ClickHouseDailyEventStats => {
    let cur = byDay.get(day);
    if (!cur) {
      cur = { events: 0, failed_events: 0, quiet: 0, heard: 0, ai: 0, untracked_events: 0, bots_active: 0, people_reached: 0 };
      byDay.set(day, cur);
    }
    return cur;
  };
  const activeBotsByDay = new Map<string, Set<string>>();
  for (const row of dayUsageRows) {
    const n = Number(row.n);
    if (!n) continue;
    const stats = ensure(row.day_str);
    if (row.usage === "used") {
      stats.events += n;
      let bots = activeBotsByDay.get(row.day_str);
      if (!bots) { bots = new Set(); activeBotsByDay.set(row.day_str, bots); }
      bots.add(row.bot);
    } else if (row.usage === "quiet") {
      stats.events += n;
      stats.quiet += n;
      let bots = activeBotsByDay.get(row.day_str);
      if (!bots) { bots = new Set(); activeBotsByDay.set(row.day_str, bots); }
      bots.add(row.bot);
    } else if (row.usage === "failed") {
      stats.failed_events += n;
    } else if (row.usage === "heard") {
      stats.heard += n;
    } else if (row.usage === "ai") {
      stats.ai += n;
    } else if (row.usage === "untracked") {
      stats.untracked_events += n;
    }
  }
  for (const [day, bots] of activeBotsByDay) ensure(day).bots_active = bots.size;
  for (const row of peopleRows) ensure(row.day_str).people_reached = Number(row.people_reached);
  return byDay;
}

export interface ClickHouseBotRolling7d {
  events: number;
  quiet: number;
  failed: number;
  heard: number;
  untracked: number;
}

export interface ClickHouseRolling7dResult {
  counts: Map<string, ClickHouseBotRolling7d>;
  peopleByBot: Map<string, Set<string>>;
  lastEventByBot: Map<string, Date>;
}

/**
 * Read rolling 7-day per-bot usage counts (from `ops_event_days` + `ops_event_hours` + first partial hour of
 * `bot_events` deduplicated via `uniqExact(id)`), distinct people reached (`ops_event_people`),
 * and latest event timestamp (`bot_last_event`) — zero `FINAL` merges, zero full `bot_events` scans —
 * for `Q.dashboardUsers()` and `Q.dashboardBots()`.
 */
export async function readClickHouseRolling7d(
  ch: AnalyticsReadClient,
  options: { now?: Date } = {},
): Promise<ClickHouseRolling7dResult> {
  if (ch instanceof CfAnalyticsClient) return readCfRolling7d(ch, options);
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - 7 * 86_400_000);
  const sinceStr = formatClickHouseTimestamp(since);
  const startDay = since.toISOString().slice(0, 10);

  const [countRows, peopleRows, lastRows] = await Promise.all([
    ch.query<{ bot: string; usage: string; n: string | number }>(
      `SELECT bot, usage, sum(n) AS n
       FROM (
         SELECT bot, usage, sum(n) AS n
         FROM ops_event_days
         WHERE day > toDate({startDay:String})
         GROUP BY bot, usage
         UNION ALL
         SELECT bot, usage, sum(n) AS n
         FROM ops_event_hours
         WHERE day = toDate({startDay:String})
           AND hour > toStartOfHour(toDateTime64({since:String}, 3, 'UTC'))
         GROUP BY bot, usage
         UNION ALL
         SELECT bot, ${CLICKHOUSE_USAGE_EXPR} AS usage, toUInt64(uniqExact(id)) AS n
         FROM bot_events
         WHERE at > toDateTime64({since:String}, 3, 'UTC')
           AND at < toStartOfHour(toDateTime64({since:String}, 3, 'UTC')) + toIntervalHour(1)
         GROUP BY bot, usage
       )
       GROUP BY bot, usage`,
      { startDay, since: sinceStr },
    ),
    ch.query<{ bot: string; uid: string }>(
      `SELECT bot, user_id AS uid
       FROM ops_event_people
       WHERE day >= toDate({startDay:String})
       GROUP BY bot, user_id
       HAVING max(last_at) > toDateTime64({since:String}, 3, 'UTC')`,
      { startDay, since: sinceStr },
    ),
    ch.query<{ bot: string; last_at: string }>(
      `SELECT bot, max(last_at) AS last_at
       FROM bot_last_event
       GROUP BY bot`,
    ),
  ]);

  const counts = new Map<string, ClickHouseBotRolling7d>();
  for (const row of countRows) {
    const n = Number(row.n);
    if (!n) continue;
    let cur = counts.get(row.bot);
    if (!cur) {
      cur = { events: 0, quiet: 0, failed: 0, heard: 0, untracked: 0 };
      counts.set(row.bot, cur);
    }
    if (row.usage === "used") cur.events += n;
    else if (row.usage === "quiet") { cur.events += n; cur.quiet += n; }
    else if (row.usage === "failed") cur.failed += n;
    else if (row.usage === "heard") cur.heard += n;
    else if (row.usage === "untracked") cur.untracked += n;
  }

  const peopleByBot = new Map<string, Set<string>>();
  for (const row of peopleRows) {
    let set = peopleByBot.get(row.bot);
    if (!set) { set = new Set(); peopleByBot.set(row.bot, set); }
    set.add(row.uid);
  }

  const lastEventByBot = new Map<string, Date>();
  for (const row of lastRows) {
    const parsed = parseClickHouseTimestamp(row.last_at);
    if (parsed) lastEventByBot.set(row.bot, parsed);
  }

  return { counts, peopleByBot, lastEventByBot };
}

export interface ClickHouseBotUsage24h {
  n: number;
  quiet: number;
  failed: number;
  heard: number;
}

/**
 * Read rolling 24-hour per-bot usage counts from `ops_event_hours` (SummingMergeTree) plus the first partial
 * hour of `bot_events` deduplicated via `uniqExact(id)` — zero `FINAL` merges — for `Q.users()`.
 *
 * Parity with Postgres `USAGE_SQL`: `n` counts both `'used'` and `'quiet'`.
 */
export async function readClickHouseBotUsage24h(
  ch: AnalyticsReadClient,
  options: { now?: Date } = {},
): Promise<Map<string, ClickHouseBotUsage24h>> {
  if (ch instanceof CfAnalyticsClient) return readCfBotUsage24h(ch, options);
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - 24 * 3600_000);
  const sinceStr = formatClickHouseTimestamp(since);
  const startDay = since.toISOString().slice(0, 10);

  const rows = await ch.query<{ bot: string; usage: string; n: string | number }>(
    `SELECT bot, usage, sum(n) AS n
     FROM (
       SELECT bot, usage, sum(n) AS n
       FROM ops_event_hours
       WHERE day >= toDate({startDay:String})
         AND hour > toStartOfHour(toDateTime64({since:String}, 3, 'UTC'))
         AND usage IN ('used', 'quiet', 'failed', 'heard')
       GROUP BY bot, usage
       UNION ALL
       SELECT bot, ${CLICKHOUSE_USAGE_EXPR} AS usage, toUInt64(uniqExact(id)) AS n
       FROM bot_events
       WHERE at > toDateTime64({since:String}, 3, 'UTC')
         AND at < toStartOfHour(toDateTime64({since:String}, 3, 'UTC')) + toIntervalHour(1)
       GROUP BY bot, usage
     )
     WHERE usage IN ('used', 'quiet', 'failed', 'heard')
     GROUP BY bot, usage`,
    { startDay, since: sinceStr },
  );

  const out = new Map<string, ClickHouseBotUsage24h>();
  for (const row of rows) {
    const count = Number(row.n);
    if (!count) continue;
    if (row.usage !== "used" && row.usage !== "quiet" && row.usage !== "failed" && row.usage !== "heard") continue;
    let cur = out.get(row.bot);
    if (!cur) {
      cur = { n: 0, quiet: 0, failed: 0, heard: 0 };
      out.set(row.bot, cur);
    }
    if (row.usage === "used") cur.n += count;
    else if (row.usage === "quiet") { cur.n += count; cur.quiet += count; }
    else if (row.usage === "failed") cur.failed += count;
    else if (row.usage === "heard") cur.heard += count;
  }
  return out;
}

export interface ClickHouseSilentBotCandidate {
  bot: string;
  last_at: Date;
  n: number;
  lull_s: number;
}

/**
 * Query ClickHouse `bot_events` for steady bots that have gone silent over the 7-day activity window
 * (Phase 1 of `silentBots` in `src/ops/watcher.ts`).
 *
 * Uses a two-step query without `FINAL` to avoid full-table ReplacingMergeTree merges across 2,000+ active bots:
 *   1. Fast candidate probe (`max(at)` is invariant to duplicate rows) over the 9-day window.
 *   2. Narrow 7-day window ONLY for the small candidate list from Step 1, deduplicated via `DISTINCT (bot, id, at)`.
 */
export async function readClickHouseSilentBotCandidates(
  ch: AnalyticsReadClient,
  eligible: ReadonlyArray<{ bot: string; no_msg: boolean }>,
  thresholds: { perDay: number; quietHours: number; activeGapFactor: number },
): Promise<ClickHouseSilentBotCandidate[]> {
  if (ch instanceof CfAnalyticsClient) return readCfSilentBotCandidates(ch, eligible, thresholds);
  if (!eligible.length) return [];
  const withMsg = eligible.filter(e => !e.no_msg).map(e => e.bot);
  const noMsg = eligible.filter(e => e.no_msg).map(e => e.bot);
  const perDay = Math.max(1, Math.trunc(thresholds.perDay));
  const quietHours = Math.max(1, Math.trunc(thresholds.quietHours));

  const runGroup = async (bots: string[], excludeMessages: boolean): Promise<ClickHouseSilentBotCandidate[]> => {
    if (!bots.length) return [];
    const kindClause = excludeMessages ? "AND kind != 'message'" : "";
    const joinedKindClause = excludeMessages ? "AND e.kind != 'message'" : "";

    // Step 1: fast candidate probe (no FINAL — max(at) is 100% invariant to duplicate rows).
    const probeRows = await ch.query<{ bot: string; last_at: string }>(
      `SELECT bot, max(at) AS last_at
       FROM bot_events
       WHERE bot IN {bots:Array(String)}
         AND at > now64(3) - toIntervalDay(9)
         ${kindClause}
       GROUP BY bot
       HAVING last_at < now64(3) - toIntervalHour({quietHours:UInt32})`,
      {
        bots: formatClickHouseStringArray(bots),
        quietHours,
      },
    );
    if (!probeRows.length) return [];

    const candidates = probeRows
      .map(row => {
        const lastAt = parseClickHouseTimestamp(row.last_at);
        return lastAt ? { bot: row.bot, lastAt } : null;
      })
      .filter((row): row is { bot: string; lastAt: Date } => row !== null);
    if (!candidates.length) return [];

    const minLastAtMs = Math.min(...candidates.map(c => c.lastAt.getTime()));
    const maxLastAtMs = Math.max(...candidates.map(c => c.lastAt.getTime()));
    const minAt = formatClickHouseTimestamp(new Date(minLastAtMs - 7 * 86_400_000));
    const maxAt = formatClickHouseTimestamp(new Date(maxLastAtMs));

    // Step 2: narrow 7-day window ONLY for the small candidate list from Step 1 (deduped via DISTINCT bot, id, at).
    const rows = await ch.query<{ bot: string; last_at: string; n: string | number; lull_s: string | number }>(
      `WITH
         candidates AS (
           SELECT
             tupleElement(pair, 1) AS bot,
             toDateTime64(tupleElement(pair, 2), 3, 'UTC') AS last_at
           FROM (
             SELECT arrayJoin(arrayZip({bots:Array(String)}, {lastAts:Array(String)})) AS pair
           )
         ),
         week_raw AS (
           SELECT DISTINCT e.bot AS bot, c.last_at AS last_at, e.id AS id, e.at AS at
           FROM bot_events AS e
           INNER JOIN candidates AS c ON e.bot = c.bot
           WHERE e.bot IN {bots:Array(String)}
             AND e.at > toDateTime64({minAt:String}, 3, 'UTC')
             AND e.at <= toDateTime64({maxAt:String}, 3, 'UTC')
             AND e.at > c.last_at - toIntervalDay(7)
             AND e.at <= c.last_at
             ${joinedKindClause}
         ),
         week AS (
           SELECT
             bot,
             last_at,
             toInt32(floor((toUnixTimestamp64Milli(last_at) - toUnixTimestamp64Milli(at)) / 86400000.0)) AS day,
             (toUnixTimestamp64Milli(at) - toUnixTimestamp64Milli(
               lagInFrame(at, 1, at) OVER (PARTITION BY bot ORDER BY at, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
             )) / 1000.0 AS gap_s
           FROM week_raw
         ),
         days AS (
           SELECT
             bot,
             any(last_at) AS day_last_at,
             day,
             toUInt64(count()) AS day_n,
             max(gap_s) AS day_lull_s
           FROM week
           GROUP BY bot, day
         ),
         steady AS (
           SELECT
             bot,
             any(day_last_at) AS last_at,
             sum(day_n) AS n,
             quantileExactInclusive(0.5)(day_lull_s) AS lull_s
           FROM days
           GROUP BY bot
           HAVING countIf(day_n >= {perDay:UInt32}) = 7
         )
       SELECT bot, last_at, n, lull_s
       FROM steady
       WHERE (toUnixTimestamp64Milli(now64(3)) - toUnixTimestamp64Milli(last_at)) / 1000.0
         >= greatest(toFloat64({quietHours:UInt32}) * 3600.0, toFloat64({activeGapFactor:Float64}) * lull_s)`,
      {
        bots: formatClickHouseStringArray(candidates.map(c => c.bot)),
        lastAts: formatClickHouseStringArray(candidates.map(c => formatClickHouseTimestamp(c.lastAt))),
        minAt,
        maxAt,
        perDay,
        quietHours,
        activeGapFactor: thresholds.activeGapFactor,
      },
    );
    return rows
      .map(row => {
        const lastAt = parseClickHouseTimestamp(row.last_at);
        if (!lastAt) return null;
        return { bot: row.bot, last_at: lastAt, n: Number(row.n), lull_s: Number(row.lull_s) };
      })
      .filter((row): row is ClickHouseSilentBotCandidate => row !== null);
  };

  const [a, b] = await Promise.all([runGroup(withMsg, false), runGroup(noMsg, true)]);
  return [...a, ...b];
}

export interface ClickHouseChannelActivity {
  bot: string;
  channel: string;
  max_at: Date;
}

/**
 * Query ClickHouse `bot_events` for recent peer-bot activity in specific channels
 * (Phase 2 of `silentBots` in `src/ops/watcher.ts`). No `FINAL` needed because `max(at)` is duplicate-invariant.
 */
export async function readClickHouseOtherChannelActivity(
  ch: AnalyticsReadClient,
  channels: readonly string[],
  minSince: Date,
): Promise<ClickHouseChannelActivity[]> {
  if (ch instanceof CfAnalyticsClient) return readCfOtherChannelActivity(ch, channels, minSince);
  if (!channels.length) return [];
  const rows = await ch.query<{ bot: string; channel_id: string; max_at: string }>(
    `SELECT
       bot,
       assumeNotNull(channel) AS channel_id,
       max(at) AS max_at
     FROM bot_events
     WHERE at > toDateTime64({minSince:String}, 3, 'UTC')
       AND isNotNull(channel)
       AND assumeNotNull(channel) IN {channels:Array(String)}
       AND kind IN ('message', 'command', 'interaction', 'reaction', 'member')
     GROUP BY bot, channel_id`,
    {
      minSince: formatClickHouseTimestamp(minSince),
      channels: formatClickHouseStringArray(channels),
    },
  );
  return rows
    .map(row => {
      const maxAt = parseClickHouseTimestamp(row.max_at);
      if (!maxAt) return null;
      return { bot: row.bot, channel: row.channel_id, max_at: maxAt };
    })
    .filter((row): row is ClickHouseChannelActivity => row !== null);
}

export interface ClickHouseBotFailureRow {
  bot: string;
  n: number;
  failed: number;
  host: number;
  example: string | null;
}

/**
 * Read per-bot handler failure aggregates from ClickHouse `bot_events` for watcher `botFailures(db)`
 * without `FINAL` (duplicate-invariant via `uniqExact(id)` / `uniqExactIf` / `argMaxIf` over non-null tuple).
 */
export async function readClickHouseBotFailures(
  ch: AnalyticsReadClient,
  options: { windowMin: number; failures: number; rate: number; now?: Date },
): Promise<ClickHouseBotFailureRow[]> {
  if (ch instanceof CfAnalyticsClient) return readCfBotFailures(ch, options);
  const windowMin = Math.max(1, Math.trunc(options.windowMin));
  const failures = Math.max(1, Math.trunc(options.failures));
  const nowExpr = options.now ? "toDateTime64({now:String}, 3, 'UTC')" : "now64(3)";
  const rows = await ch.query<{
    bot: string;
    n: string | number;
    failed: string | number;
    host: string | number;
    example: string | null;
  }>(
    `SELECT
       bot,
       toUInt64(uniqExact(id)) AS n,
       toUInt64(uniqExactIf(id, ok = 0)) AS failed,
       toUInt64(uniqExactIf(id, ok = 0 AND isNotNull(reason) AND assumeNotNull(reason) = 'host')) AS host,
       tupleElement(
         argMaxIf((coalesce(error, CAST(reason AS Nullable(String))), id), id, ok = 0),
         1
       ) AS example
     FROM bot_events
     WHERE at > ${nowExpr} - toIntervalMinute({windowMin:UInt32})
     GROUP BY bot
     HAVING failed >= {failures:UInt32}
       AND toFloat64(failed) / toFloat64(n) > {rate:Float64}`,
    {
      windowMin,
      failures,
      rate: options.rate,
      ...(options.now ? { now: formatClickHouseTimestamp(options.now) } : {}),
    },
  );
  return rows.map(row => ({
    bot: row.bot,
    n: Number(row.n),
    failed: Number(row.failed),
    host: Number(row.host),
    example: row.example ?? null,
  }));
}

export interface ClickHouseBotFailingWideRow {
  bot: string;
  n: number;
  failed: number;
  noncode: number;
  example: string | null;
  errors: Array<{ error: string | null; n: number }>;
}

/**
 * Read platform-wide failing bot aggregates from ClickHouse `bot_events` for watcher `botsFailingWide(db)`
 * without `FINAL`.
 *
 * Uses a two-step query:
 *   1. Recent `windowMin` window, deduplicated per `(bot, ok, reason, error)` via `uniqExact(id)` and `max(id)`.
 *   2. Baseline `(now - baselineFromMin, now - baselineToMin]` window ONLY for the small candidate list from Step 1,
 *      pruning via primary key `ORDER BY (bot, at, kind, id)` instead of scanning 22h of all bots.
 */
export async function readClickHouseBotsFailingWide(
  ch: AnalyticsReadClient,
  options: {
    windowMin: number;
    baselineFromMin: number;
    baselineToMin: number;
    botFailures: number;
    rate: number;
    now?: Date;
  },
): Promise<ClickHouseBotFailingWideRow[]> {
  if (ch instanceof CfAnalyticsClient) return readCfBotsFailingWide(ch, options);
  const windowMin = Math.max(1, Math.trunc(options.windowMin));
  const baselineFromMin = Math.max(1, Math.trunc(options.baselineFromMin));
  const baselineToMin = Math.max(0, Math.trunc(options.baselineToMin));
  const botFailures = Math.max(1, Math.trunc(options.botFailures));
  const nowExpr = options.now ? "toDateTime64({now:String}, 3, 'UTC')" : "now64(3)";
  const nowParam = options.now ? { now: formatClickHouseTimestamp(options.now) } : {};

  // Step 1: recent window only (typically 15m -> 0 to a handful of failing bots).
  const recentRows = await ch.query<{
    bot: string;
    n: string | number;
    failed: string | number;
    noncode: string | number;
    fail_groups: Array<[string | number, string | null, string | null, string | number]>;
  }>(
    `SELECT
       bot,
       sum(grp_n) AS n,
       sumIf(grp_n, ok = 0) AS failed,
       sumIf(grp_n, ok = 0 AND isNotNull(reason) AND assumeNotNull(reason) != 'code') AS noncode,
       arrayReverseSort(
         x -> tupleElement(x, 1),
         groupArrayIf((last_id, error, CAST(reason AS Nullable(String)), grp_n), ok = 0)
       ) AS fail_groups
     FROM (
       SELECT
         bot,
         ok,
         reason,
         error,
         toUInt64(uniqExact(id)) AS grp_n,
         max(id) AS last_id
       FROM bot_events
       WHERE at > ${nowExpr} - toIntervalMinute({windowMin:UInt32})
       GROUP BY bot, ok, reason, error
     )
     GROUP BY bot
     HAVING failed >= {botFailures:UInt32}
       AND toFloat64(failed) / toFloat64(n) > {rate:Float64}
     ORDER BY failed DESC`,
    {
      windowMin,
      botFailures,
      rate: options.rate,
      ...nowParam,
    },
  );
  if (!recentRows.length) return [];

  // Step 2: check baseline window ONLY for the candidate bots failing in Step 1.
  const baselineRows = await ch.query<{ bot: string }>(
    `SELECT bot
     FROM bot_events
     WHERE bot IN {bots:Array(String)}
       AND at > ${nowExpr} - toIntervalMinute({baselineFromMin:UInt32})
       AND at <= ${nowExpr} - toIntervalMinute({baselineToMin:UInt32})
     GROUP BY bot
     HAVING uniqExactIf(id, ok = 0) >= {botFailures:UInt32}
       AND toFloat64(uniqExactIf(id, ok = 0)) / toFloat64(uniqExact(id)) > {rate:Float64}`,
    {
      bots: formatClickHouseStringArray(recentRows.map(r => r.bot)),
      baselineFromMin,
      baselineToMin,
      botFailures,
      rate: options.rate,
      ...nowParam,
    },
  );
  const chronic = new Set(baselineRows.map(r => r.bot));

  const out: ClickHouseBotFailingWideRow[] = [];
  for (const row of recentRows) {
    if (chronic.has(row.bot)) continue;
    const sorted = (row.fail_groups ?? [])
      .map(([lastId, error, reason, grpN]) => ({
        lastId: BigInt(lastId),
        error: error ?? null,
        reason: reason ?? null,
        n: Number(grpN),
      }))
      .sort((a, b) => (b.lastId > a.lastId ? 1 : b.lastId < a.lastId ? -1 : 0));
    out.push({
      bot: row.bot,
      n: Number(row.n),
      failed: Number(row.failed),
      noncode: Number(row.noncode),
      example: sorted[0] ? (sorted[0].error ?? sorted[0].reason ?? null) : null,
      errors: sorted.map(g => ({ error: g.error, n: g.n })),
    });
  }
  return out;
}

export interface ClickHouseMissingPermissionsRow {
  bot: string;
  n: number;
  channels: number;
  channel_ids: string[];
}

/**
 * Read bots with Discord 50013 Missing Permissions failures from ClickHouse `bot_events` for watcher
 * `missingPermissions(db)` without `FINAL` (duplicate-invariant via `uniqExact(id)` and `groupUniqArrayIf`).
 */
export async function readClickHouseMissingPermissions(
  ch: AnalyticsReadClient,
  options: { windowMin: number; failures: number; now?: Date },
): Promise<ClickHouseMissingPermissionsRow[]> {
  if (ch instanceof CfAnalyticsClient) return readCfMissingPermissions(ch, options);
  const windowMin = Math.max(1, Math.trunc(options.windowMin));
  const failures = Math.max(1, Math.trunc(options.failures));
  const nowExpr = options.now ? "toDateTime64({now:String}, 3, 'UTC')" : "now64(3)";
  const rows = await ch.query<{
    bot: string;
    n: string | number;
    channel_ids: string[];
  }>(
    `SELECT
       bot,
       toUInt64(uniqExact(id)) AS n,
       arraySort(groupUniqArrayIf(assumeNotNull(channel), isNotNull(channel))) AS channel_ids
     FROM bot_events
     WHERE at > ${nowExpr} - toIntervalMinute({windowMin:UInt32})
       AND ok = 0
       AND position(ifNull(error, ''), '(50013) Missing Permissions') > 0
     GROUP BY bot
     HAVING n >= {failures:UInt32}`,
    {
      windowMin,
      failures,
      ...(options.now ? { now: formatClickHouseTimestamp(options.now) } : {}),
    },
  );
  return rows.map(row => {
    const channelIds = Array.isArray(row.channel_ids) ? row.channel_ids : [];
    return {
      bot: row.bot,
      n: Number(row.n),
      channels: channelIds.length,
      channel_ids: channelIds,
    };
  });
}

export interface ClickHouseDigestEventCounts24h {
  events: number;
  failed: number;
  used: number;
  quiet: number;
  ai: number;
  heard: number;
  untracked: number;
}

/**
 * Read the 24-hour `bot_events` usage breakdown for watcher `digest(db)` in a single ClickHouse query
 * without `FINAL` (duplicate-invariant via `uniqExact(id)` over the 24h window).
 *
 * Parity with Postgres `USAGE_SQL`: `used` counts both `'used'` and `'quiet'`; `events` counts all events.
 */
export async function readClickHouseDigestEventCounts24h(
  ch: AnalyticsReadClient,
  options: { now?: Date } = {},
): Promise<ClickHouseDigestEventCounts24h> {
  if (ch instanceof CfAnalyticsClient) return readCfDigestEventCounts24h(ch, options);
  const nowExpr = options.now ? "toDateTime64({now:String}, 3, 'UTC')" : "now64(3)";
  const rows = await ch.query<{ usage: string; n: string | number }>(
    `SELECT
       ${CLICKHOUSE_USAGE_EXPR} AS usage,
       toUInt64(uniqExact(id)) AS n
     FROM bot_events
     WHERE at > ${nowExpr} - toIntervalHour(24)
     GROUP BY usage`,
    options.now ? { now: formatClickHouseTimestamp(options.now) } : undefined,
  );
  let failed = 0;
  let usedOnly = 0;
  let quiet = 0;
  let ai = 0;
  let heard = 0;
  let untracked = 0;
  for (const row of rows) {
    const n = Number(row.n);
    if (row.usage === "failed") failed += n;
    else if (row.usage === "used") usedOnly += n;
    else if (row.usage === "quiet") quiet += n;
    else if (row.usage === "ai") ai += n;
    else if (row.usage === "heard") heard += n;
    else if (row.usage === "untracked") untracked += n;
  }
  const used = usedOnly + quiet;
  const events = failed + used + ai + heard + untracked;
  return { events, failed, used, quiet, ai, heard, untracked };
}

export interface ClickHouseWallCpuEvent {
  bot: string;
  reason: "wall" | "cpu";
  at: Date;
}

/**
 * Read recent wall/cpu-limited failure events from ClickHouse `bot_events` for watcher `payingPersonLimited(db)`
 * without `FINAL` (duplicate-invariant via `GROUP BY bot, reason, id`).
 */
export async function readClickHouseWallCpuEvents(
  ch: AnalyticsReadClient,
  options: { windowMin: number; now?: Date },
): Promise<ClickHouseWallCpuEvent[]> {
  if (ch instanceof CfAnalyticsClient) return readCfWallCpuEvents(ch, options);
  const windowMin = Math.max(1, Math.trunc(options.windowMin));
  const nowExpr = options.now ? "toDateTime64({now:String}, 3, 'UTC')" : "now64(3)";
  const rows = await ch.query<{ bot: string; reason_key: string; event_at: string }>(
    `SELECT
       bot,
       assumeNotNull(reason) AS reason_key,
       max(at) AS event_at
     FROM bot_events
     WHERE at > ${nowExpr} - toIntervalMinute({windowMin:UInt32})
       AND ok = 0
       AND isNotNull(reason)
       AND assumeNotNull(reason) IN ('wall', 'cpu')
     GROUP BY bot, reason_key, id`,
    {
      windowMin,
      ...(options.now ? { now: formatClickHouseTimestamp(options.now) } : {}),
    },
  );
  return rows
    .map(row => {
      const at = parseClickHouseTimestamp(row.event_at);
      if (!at || (row.reason_key !== "wall" && row.reason_key !== "cpu")) return null;
      return { bot: row.bot, reason: row.reason_key, at };
    })
    .filter((row): row is ClickHouseWallCpuEvent => row !== null);
}
