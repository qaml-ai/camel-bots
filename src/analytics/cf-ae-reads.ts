import type { Db } from "../db.ts";
import {
  CfAnalyticsClient,
  cfSqlDateTime,
  cfSqlInList,
  cfSqlString,
} from "./cf-ae.ts";
import type {
  ClickHouseBotFailureRow,
  ClickHouseBotFailingWideRow,
  ClickHouseBotRolling7d,
  ClickHouseBotUsage24h,
  ClickHouseChannelActivity,
  ClickHouseDailyEventStats,
  ClickHouseDigestEventCounts24h,
  ClickHouseErrorHandlerRow,
  ClickHouseEventDayRow,
  ClickHouseEventHourRow,
  ClickHouseEventKindDayRow,
  ClickHouseEventKindHourRow,
  ClickHouseMissingPermissionsRow,
  ClickHouseRolling7dResult,
  ClickHouseSilentBotCandidate,
  ClickHouseWallCpuEvent,
} from "./reads.ts";

// Dataset column contract written by workerd/src/index.ts POST /v1/analytics/ingest:
//   index1  : bot
//   blob1   : bot
//   blob2   : kind
//   blob3   : usage ('failed' | 'ai' | 'used' | 'quiet' | 'untracked' | 'heard')
//   blob4   : reason
//   blob5   : user_id
//   blob6   : channel
//   blob7   : guild
//   blob8   : error_kind (pre-folded first line, hex>=8 -> X, digits -> N, max 100 chars)
//   blob9   : error (clipped to 300 chars)
//   blob10  : node
//   blob11  : name
//   blob12  : event_id
//   double1 : ok (1 | 0)
//   double2 : wall_ms
//   double3 : cpu_ms (-1 if null)
//   double4 : acted (1 | 0 | -1)
//   double5 : worked (1 | 0 | -1)
//   double6 : version (0 if null)
//   double7 : at_ms

function toIsoDay(raw: string): string {
  return raw.slice(0, 10);
}

const WAE_MAX_IN_ITEMS = 250;

function chunkList<T>(items: readonly T[], size = WAE_MAX_IN_ITEMS): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

function toIsoHour(raw: string): string {
  return CfAnalyticsClient.parseTimestamp(raw)?.toISOString() ?? raw;
}

export async function readCfErrorHandlers(
  cf: CfAnalyticsClient,
  db: Db,
  options: { seconds: number; bots?: string[]; text: (value: unknown, chars: number) => string },
): Promise<ClickHouseErrorHandlerRow[]> {
  if (options.bots && options.bots.length === 0) return [];
  const since = new Date(Date.now() - Math.max(1, Math.trunc(options.seconds)) * 1000);
  const filterInJs = options.bots && options.bots.length > WAE_MAX_IN_ITEMS ? new Set(options.bots) : null;
  const botClause = options.bots?.length && !filterInJs ? `AND blob1 IN ${cfSqlInList(options.bots)}` : "";
  const rawRows = await cf.query<{
    bot: string;
    kind: string;
    reason_key: string;
    error_kind: string;
    n: string | number;
    last_at: string;
    example: string;
  }>(
    `SELECT
       blob1 AS bot,
       blob2 AS kind,
       IF(blob4 = '', 'error', blob4) AS reason_key,
       blob8 AS error_kind,
       SUM(_sample_interval) AS n,
       MAX(timestamp) AS last_at,
       argMax(blob9, timestamp) AS example
     FROM ${cf.dataset}
     WHERE double1 = 0
       AND timestamp > ${cfSqlDateTime(since)}
       ${botClause}
     GROUP BY bot, kind, reason_key, error_kind
     ORDER BY n DESC, last_at DESC
     ${filterInJs ? "" : "LIMIT 30"}`,
  );
  const rows = (filterInJs ? rawRows.filter(r => filterInJs.has(r.bot)).slice(0, 30) : rawRows);
  if (!rows.length) return [];
  const botIds = [...new Set(rows.map(r => r.bot))];
  const { rows: nameRows } = await db.query<{ bot: string; name: string }>(
    "select bot, name from discord_bots where bot = any($1)",
    [botIds],
  );
  const names = new Map(nameRows.map(r => [r.bot, r.name]));
  return rows.map(row => ({
    bot: row.bot,
    name: names.get(row.bot) ?? null,
    kind: row.kind,
    reason: row.reason_key,
    errorKind: row.error_kind,
    count: Math.round(Number(row.n)),
    lastAt: CfAnalyticsClient.parseTimestamp(row.last_at)?.toISOString() ?? null,
    example: row.example ? options.text(row.example, 200) : null,
  }));
}

export async function readCfEventHours(
  cf: CfAnalyticsClient,
  options: { since: Date; until?: Date; bots?: string[] },
): Promise<ClickHouseEventHourRow[]> {
  if (options.bots && options.bots.length === 0) return [];
  const filterInJs = options.bots && options.bots.length > WAE_MAX_IN_ITEMS ? new Set(options.bots) : null;
  const botClause = options.bots?.length && !filterInJs ? `AND blob1 IN ${cfSqlInList(options.bots)}` : "";
  const untilClause = options.until ? `AND timestamp < ${cfSqlDateTime(options.until)}` : "";
  const rawRows = await cf.query<{ hr: string; bot: string; usage: string; n: string | number }>(
    `SELECT
       toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS hr,
       blob1 AS bot,
       blob3 AS usage,
       SUM(_sample_interval) AS n
     FROM ${cf.dataset}
     WHERE timestamp >= ${cfSqlDateTime(options.since)}
       ${untilClause}
       ${botClause}
     GROUP BY hr, bot, usage
     ORDER BY hr, bot, usage`,
  );
  const rows = filterInJs ? rawRows.filter(r => filterInJs.has(r.bot)) : rawRows;
  return rows.map(row => ({
    day: toIsoDay(row.hr),
    hour: toIsoHour(row.hr),
    bot: row.bot,
    usage: row.usage,
    n: Math.round(Number(row.n)),
  }));
}

export async function readCfEventDays(
  cf: CfAnalyticsClient,
  options: { fromDay: string; toDay?: string; bots?: string[] },
): Promise<ClickHouseEventDayRow[]> {
  if (options.bots && options.bots.length === 0) return [];
  const fromDate = new Date(`${options.fromDay}T00:00:00.000Z`);
  const untilDate = options.toDay
    ? new Date(Date.parse(`${options.toDay}T00:00:00.000Z`) + 86_400_000)
    : undefined;
  const filterInJs = options.bots && options.bots.length > WAE_MAX_IN_ITEMS ? new Set(options.bots) : null;
  const botClause = options.bots?.length && !filterInJs ? `AND blob1 IN ${cfSqlInList(options.bots)}` : "";
  const untilClause = untilDate ? `AND timestamp < ${cfSqlDateTime(untilDate)}` : "";
  const rawRows = await cf.query<{ dy: string; bot: string; usage: string; n: string | number }>(
    `SELECT
       toStartOfInterval(timestamp, INTERVAL '1' DAY) AS dy,
       blob1 AS bot,
       blob3 AS usage,
       SUM(_sample_interval) AS n
     FROM ${cf.dataset}
     WHERE timestamp >= ${cfSqlDateTime(fromDate)}
       ${untilClause}
       ${botClause}
     GROUP BY dy, bot, usage
     ORDER BY dy, bot, usage`,
  );
  const rows = filterInJs ? rawRows.filter(r => filterInJs.has(r.bot)) : rawRows;
  return rows.map(row => ({
    day: toIsoDay(row.dy),
    bot: row.bot,
    usage: row.usage,
    n: Math.round(Number(row.n)),
  }));
}

export async function readCfEventKindHours(
  cf: CfAnalyticsClient,
  options: { hours: number; now?: Date },
): Promise<ClickHouseEventKindHourRow[]> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - Math.max(1, Math.trunc(options.hours)) * 3600_000);
  const rows = await cf.query<{ hr: string; bot: string; kind: string; usage: string; n: string | number }>(
    `SELECT
       toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS hr,
       blob1 AS bot,
       blob2 AS kind,
       blob3 AS usage,
       SUM(_sample_interval) AS n
     FROM ${cf.dataset}
     WHERE timestamp >= ${cfSqlDateTime(since)}
     GROUP BY hr, bot, kind, usage
     ORDER BY hr, bot, kind, usage`,
  );
  return rows.map(row => ({
    hour: toIsoHour(row.hr),
    bot: row.bot,
    kind: row.kind,
    usage: row.usage,
    n: Math.round(Number(row.n)),
  }));
}

export async function readCfEventKindDays(
  cf: CfAnalyticsClient,
  options: { days: number; now?: Date },
): Promise<ClickHouseEventKindDayRow[]> {
  const now = options.now ?? new Date();
  const daysBack = Math.max(0, Math.trunc(options.days) - 1);
  const fromDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysBack));
  const rows = await cf.query<{ dy: string; bot: string; kind: string; usage: string; n: string | number }>(
    `SELECT
       toStartOfInterval(timestamp, INTERVAL '1' DAY) AS dy,
       blob1 AS bot,
       blob2 AS kind,
       blob3 AS usage,
       SUM(_sample_interval) AS n
     FROM ${cf.dataset}
     WHERE timestamp >= ${cfSqlDateTime(fromDate)}
     GROUP BY dy, bot, kind, usage
     ORDER BY dy, bot, kind, usage`,
  );
  return rows.map(row => ({
    day: toIsoDay(row.dy),
    bot: row.bot,
    kind: row.kind,
    usage: row.usage,
    n: Math.round(Number(row.n)),
  }));
}

export async function readCfDailyEventStats(
  cf: CfAnalyticsClient,
  options: { days: number; memberRetentionDays: number; teamBots: string[]; now?: Date },
): Promise<Map<string, ClickHouseDailyEventStats>> {
  const now = options.now ?? new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const daysBack = Math.max(0, Math.trunc(options.days) - 1);
  const fromDate = new Date(todayUtc.getTime() - daysBack * 86_400_000);
  const tomorrowUtc = new Date(todayUtc.getTime() + 86_400_000);
  const peopleStartDate = new Date(todayUtc.getTime() - Math.min(daysBack, options.memberRetentionDays) * 86_400_000);
  const teamClause = options.teamBots.length ? `AND blob1 NOT IN ${cfSqlInList(options.teamBots)}` : "";

  const [dayUsageRows, peopleRows] = await Promise.all([
    cf.query<{ dy: string; bot: string; usage: string; n: string | number }>(
      `SELECT
         toStartOfInterval(timestamp, INTERVAL '1' DAY) AS dy,
         blob1 AS bot,
         blob3 AS usage,
         SUM(_sample_interval) AS n
       FROM ${cf.dataset}
       WHERE timestamp >= ${cfSqlDateTime(fromDate)}
         AND timestamp < ${cfSqlDateTime(tomorrowUtc)}
         ${teamClause}
       GROUP BY dy, bot, usage`,
    ),
    cf.query<{ dy: string; people_reached: string | number }>(
      `SELECT
         toStartOfInterval(timestamp, INTERVAL '1' DAY) AS dy,
         COUNT(DISTINCT blob5) AS people_reached
       FROM ${cf.dataset}
       WHERE timestamp >= ${cfSqlDateTime(peopleStartDate)}
         AND timestamp < ${cfSqlDateTime(tomorrowUtc)}
         AND blob3 = 'used'
         AND blob5 != ''
         ${teamClause}
       GROUP BY dy`,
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
    const n = Math.round(Number(row.n));
    if (!n) continue;
    const day = toIsoDay(row.dy);
    const stats = ensure(day);
    if (row.usage === "used") {
      stats.events += n;
      let bots = activeBotsByDay.get(day);
      if (!bots) { bots = new Set(); activeBotsByDay.set(day, bots); }
      bots.add(row.bot);
    } else if (row.usage === "quiet") {
      stats.events += n;
      stats.quiet += n;
      let bots = activeBotsByDay.get(day);
      if (!bots) { bots = new Set(); activeBotsByDay.set(day, bots); }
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
  for (const row of peopleRows) ensure(toIsoDay(row.dy)).people_reached = Math.round(Number(row.people_reached));
  return byDay;
}

export async function readCfRolling7d(
  cf: CfAnalyticsClient,
  options: { now?: Date } = {},
): Promise<ClickHouseRolling7dResult> {
  const now = options.now ?? new Date();
  const since7d = new Date(now.getTime() - 7 * 86_400_000);
  const since90d = new Date(now.getTime() - 89 * 86_400_000);

  const [countRows, peopleRows, lastRows] = await Promise.all([
    cf.query<{ bot: string; usage: string; n: string | number }>(
      `SELECT
         blob1 AS bot,
         blob3 AS usage,
         SUM(_sample_interval) AS n
       FROM ${cf.dataset}
       WHERE timestamp > ${cfSqlDateTime(since7d)}
       GROUP BY bot, usage`,
    ),
    cf.query<{ bot: string; uid: string }>(
      `SELECT
         blob1 AS bot,
         blob5 AS uid
       FROM ${cf.dataset}
       WHERE timestamp > ${cfSqlDateTime(since7d)}
         AND blob3 = 'used'
         AND blob5 != ''
       GROUP BY bot, uid`,
    ),
    cf.query<{ bot: string; last_at: string }>(
      `SELECT
         blob1 AS bot,
         MAX(timestamp) AS last_at
       FROM ${cf.dataset}
       WHERE timestamp > ${cfSqlDateTime(since90d)}
       GROUP BY bot`,
    ),
  ]);

  const counts = new Map<string, ClickHouseBotRolling7d>();
  for (const row of countRows) {
    const n = Math.round(Number(row.n));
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
    const parsed = CfAnalyticsClient.parseTimestamp(row.last_at);
    if (parsed) lastEventByBot.set(row.bot, parsed);
  }

  return { counts, peopleByBot, lastEventByBot };
}

export async function readCfBotUsage24h(
  cf: CfAnalyticsClient,
  options: { now?: Date } = {},
): Promise<Map<string, ClickHouseBotUsage24h>> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - 24 * 3600_000);
  const rows = await cf.query<{ bot: string; usage: string; n: string | number }>(
    `SELECT
       blob1 AS bot,
       blob3 AS usage,
       SUM(_sample_interval) AS n
     FROM ${cf.dataset}
     WHERE timestamp > ${cfSqlDateTime(since)}
       AND blob3 IN ('used', 'quiet', 'failed', 'heard')
     GROUP BY bot, usage`,
  );
  const out = new Map<string, ClickHouseBotUsage24h>();
  for (const row of rows) {
    const count = Math.round(Number(row.n));
    if (!count) continue;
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

export async function readCfSilentBotCandidates(
  cf: CfAnalyticsClient,
  eligible: ReadonlyArray<{ bot: string; no_msg: boolean }>,
  thresholds: { perDay: number; quietHours: number; activeGapFactor: number },
): Promise<ClickHouseSilentBotCandidate[]> {
  if (!eligible.length) return [];
  const withMsg = eligible.filter(e => !e.no_msg).map(e => e.bot);
  const noMsg = eligible.filter(e => e.no_msg).map(e => e.bot);
  const perDay = Math.max(1, Math.trunc(thresholds.perDay));
  const quietHours = Math.max(1, Math.trunc(thresholds.quietHours));
  const now = new Date();
  const since9d = new Date(now.getTime() - 9 * 86_400_000);
  const quietCutoff = new Date(now.getTime() - quietHours * 3600_000);

  const runGroup = async (bots: string[], excludeMessages: boolean): Promise<ClickHouseSilentBotCandidate[]> => {
    if (!bots.length) return [];
    const kindClause = excludeMessages ? "AND blob2 != 'message'" : "";
    const botSet = new Set(bots);
    // Avoid exceeding Cloudflare WAE's 10,000-char SQL length limit when `bots` has hundreds/thousands of IDs.
    const botWhere = bots.length <= WAE_MAX_IN_ITEMS ? `blob1 IN ${cfSqlInList(bots)} AND ` : "";

    // Step 1: fast candidate probe over 9d window.
    const rawProbeRows = await cf.query<{ bot: string; last_at: string }>(
      `SELECT blob1 AS bot, MAX(timestamp) AS last_at
       FROM ${cf.dataset}
       WHERE ${botWhere}timestamp > ${cfSqlDateTime(since9d)}
         ${kindClause}
       GROUP BY bot`,
    );
    const probeRows = bots.length <= WAE_MAX_IN_ITEMS ? rawProbeRows : rawProbeRows.filter(r => botSet.has(r.bot));
    const candidates = probeRows
      .map(r => {
        const lastAt = CfAnalyticsClient.parseTimestamp(r.last_at);
        return lastAt && lastAt.getTime() < quietCutoff.getTime() ? { bot: r.bot, lastAt } : null;
      })
      .filter((r): r is { bot: string; lastAt: Date } => r !== null);
    if (!candidates.length) return [];

    // Step 2: fetch hourly buckets over 7d prior to max(lastAt) for the candidate set (chunked to stay < 10k chars),
    // computing 7-day steadiness + median daily lull in JS (WAE has no window functions).
    const minLastAtMs = Math.min(...candidates.map(c => c.lastAt.getTime()));
    const maxLastAtMs = Math.max(...candidates.map(c => c.lastAt.getTime()));
    const hourRows = (
      await Promise.all(
        chunkList(candidates.map(c => c.bot)).map(chunk =>
          cf.query<{ bot: string; hr: string; n: string | number }>(
            `SELECT
               blob1 AS bot,
               toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS hr,
               SUM(_sample_interval) AS n
             FROM ${cf.dataset}
             WHERE blob1 IN ${cfSqlInList(chunk)}
               AND timestamp > ${cfSqlDateTime(new Date(minLastAtMs - 7 * 86_400_000))}
               AND timestamp <= ${cfSqlDateTime(new Date(maxLastAtMs + 3600_000))}
               ${kindClause}
             GROUP BY bot, hr
             ORDER BY bot, hr`,
          ),
        ),
      )
    ).flat();

    const hoursByBot = new Map<string, Array<{ ms: number; n: number }>>();
    for (const r of hourRows) {
      const dt = CfAnalyticsClient.parseTimestamp(r.hr);
      if (!dt) continue;
      let list = hoursByBot.get(r.bot);
      if (!list) { list = []; hoursByBot.set(r.bot, list); }
      list.push({ ms: dt.getTime(), n: Math.round(Number(r.n)) });
    }

    const out: ClickHouseSilentBotCandidate[] = [];
    for (const cand of candidates) {
      const list = (hoursByBot.get(cand.bot) ?? []).filter(
        h => h.ms > cand.lastAt.getTime() - 7 * 86_400_000 && h.ms <= cand.lastAt.getTime(),
      );
      if (!list.length) continue;
      const dayCounts = new Array<number>(7).fill(0);
      const dayHours: number[][] = Array.from({ length: 7 }, () => []);
      let totalN = 0;
      for (const h of list) {
        const dayIdx = Math.min(6, Math.max(0, Math.floor((cand.lastAt.getTime() - h.ms) / 86_400_000)));
        dayCounts[dayIdx]! += h.n;
        dayHours[dayIdx]!.push(h.ms);
        totalN += h.n;
      }
      if (dayCounts.some(c => c < perDay)) continue;
      const dayLulls = dayHours.map(hrs => {
        if (hrs.length < 2) return 3600;
        let maxGap = 3600;
        for (let i = 1; i < hrs.length; i++) {
          const gap = (hrs[i]! - hrs[i - 1]!) / 1000;
          if (gap > maxGap) maxGap = gap;
        }
        return maxGap;
      }).sort((a, b) => a - b);
      const medianLull = dayLulls[3] ?? 3600;
      const silentS = (now.getTime() - cand.lastAt.getTime()) / 1000;
      if (silentS >= Math.max(quietHours * 3600, thresholds.activeGapFactor * medianLull)) {
        out.push({ bot: cand.bot, last_at: cand.lastAt, n: totalN, lull_s: medianLull });
      }
    }
    return out;
  };

  const [a, b] = await Promise.all([runGroup(withMsg, false), runGroup(noMsg, true)]);
  return [...a, ...b];
}

export async function readCfOtherChannelActivity(
  cf: CfAnalyticsClient,
  channels: readonly string[],
  minSince: Date,
): Promise<ClickHouseChannelActivity[]> {
  if (!channels.length) return [];
  const rows = (
    await Promise.all(
      chunkList(channels).map(chunk =>
        cf.query<{ bot: string; channel_id: string; max_at: string }>(
          `SELECT
             blob1 AS bot,
             blob6 AS channel_id,
             MAX(timestamp) AS max_at
           FROM ${cf.dataset}
           WHERE timestamp > ${cfSqlDateTime(minSince)}
             AND blob6 IN ${cfSqlInList(chunk)}
             AND blob2 IN ('message', 'command', 'interaction', 'reaction', 'member')
           GROUP BY bot, channel_id`,
        ),
      ),
    )
  ).flat();
  return rows
    .map(r => {
      const maxAt = CfAnalyticsClient.parseTimestamp(r.max_at);
      return maxAt ? { bot: r.bot, channel: r.channel_id, max_at: maxAt } : null;
    })
    .filter((r): r is ClickHouseChannelActivity => r !== null);
}

export async function readCfBotFailures(
  cf: CfAnalyticsClient,
  options: { windowMin: number; failures: number; rate: number; now?: Date },
): Promise<ClickHouseBotFailureRow[]> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - Math.max(1, Math.trunc(options.windowMin)) * 60_000);
  const failures = Math.max(1, Math.trunc(options.failures));
  const rows = await cf.query<{
    bot: string;
    n: string | number;
    failed: string | number;
    host: string | number;
    example_err: string;
    example_reason: string;
  }>(
    `SELECT
       blob1 AS bot,
       SUM(_sample_interval) AS n,
       SUM(IF(double1 = 0, _sample_interval, 0)) AS failed,
       SUM(IF(double1 = 0 AND blob4 = 'host', _sample_interval, 0)) AS host,
       argMax(IF(double1 = 0, blob9, ''), IF(double1 = 0, timestamp, toDateTime('1970-01-01 00:00:00'))) AS example_err,
       argMax(IF(double1 = 0, blob4, ''), IF(double1 = 0, timestamp, toDateTime('1970-01-01 00:00:00'))) AS example_reason
     FROM ${cf.dataset}
     WHERE timestamp > ${cfSqlDateTime(since)}
     GROUP BY bot
     HAVING failed >= ${failures}`,
  );
  return rows
    .map(row => {
      const n = Math.round(Number(row.n));
      const failed = Math.round(Number(row.failed));
      return {
        bot: row.bot,
        n,
        failed,
        host: Math.round(Number(row.host)),
        example: row.example_err || row.example_reason || null,
      };
    })
    .filter(r => r.n > 0 && r.failed / r.n > options.rate);
}

export async function readCfBotsFailingWide(
  cf: CfAnalyticsClient,
  options: {
    windowMin: number;
    baselineFromMin: number;
    baselineToMin: number;
    botFailures: number;
    rate: number;
    now?: Date;
  },
): Promise<ClickHouseBotFailingWideRow[]> {
  const now = options.now ?? new Date();
  const recentSince = new Date(now.getTime() - Math.max(1, Math.trunc(options.windowMin)) * 60_000);
  const botFailures = Math.max(1, Math.trunc(options.botFailures));

  const recentRows = await cf.query<{
    bot: string;
    n: string | number;
    failed: string | number;
    noncode: string | number;
  }>(
    `SELECT
       blob1 AS bot,
       SUM(_sample_interval) AS n,
       SUM(IF(double1 = 0, _sample_interval, 0)) AS failed,
       SUM(IF(double1 = 0 AND blob4 != '' AND blob4 != 'code', _sample_interval, 0)) AS noncode
     FROM ${cf.dataset}
     WHERE timestamp > ${cfSqlDateTime(recentSince)}
     GROUP BY bot
     HAVING failed >= ${botFailures}
     ORDER BY failed DESC`,
  );
  const failing = recentRows
    .map(r => ({
      bot: r.bot,
      n: Math.round(Number(r.n)),
      failed: Math.round(Number(r.failed)),
      noncode: Math.round(Number(r.noncode)),
    }))
    .filter(r => r.n > 0 && r.failed / r.n > options.rate);
  if (!failing.length) return [];

  const failingBots = failing.map(r => r.bot);
  const baseFrom = new Date(now.getTime() - Math.max(1, Math.trunc(options.baselineFromMin)) * 60_000);
  const baseTo = new Date(now.getTime() - Math.max(0, Math.trunc(options.baselineToMin)) * 60_000);

  const [baselineRows, errDetailRows] = await Promise.all([
    cf.query<{ bot: string; n: string | number; failed: string | number }>(
      `SELECT
         blob1 AS bot,
         SUM(_sample_interval) AS n,
         SUM(IF(double1 = 0, _sample_interval, 0)) AS failed
       FROM ${cf.dataset}
       WHERE blob1 IN ${cfSqlInList(failingBots)}
         AND timestamp > ${cfSqlDateTime(baseFrom)}
         AND timestamp <= ${cfSqlDateTime(baseTo)}
       GROUP BY bot
       HAVING failed >= ${botFailures}`,
    ),
    cf.query<{ bot: string; err: string; reason: string; n: string | number; last_at: string }>(
      `SELECT
         blob1 AS bot,
         blob9 AS err,
         blob4 AS reason,
         SUM(_sample_interval) AS n,
         MAX(timestamp) AS last_at
       FROM ${cf.dataset}
       WHERE blob1 IN ${cfSqlInList(failingBots)}
         AND timestamp > ${cfSqlDateTime(recentSince)}
         AND double1 = 0
       GROUP BY bot, err, reason
       ORDER BY last_at DESC`,
    ),
  ]);

  const chronic = new Set(
    baselineRows
      .filter(r => Number(r.n) > 0 && Number(r.failed) / Number(r.n) > options.rate)
      .map(r => r.bot),
  );
  const errorsByBot = new Map<string, Array<{ error: string | null; reason: string | null; n: number }>>();
  for (const r of errDetailRows) {
    let list = errorsByBot.get(r.bot);
    if (!list) { list = []; errorsByBot.set(r.bot, list); }
    list.push({
      error: r.err || null,
      reason: r.reason || null,
      n: Math.round(Number(r.n)),
    });
  }

  return failing
    .filter(r => !chronic.has(r.bot))
    .map(r => {
      const errs = errorsByBot.get(r.bot) ?? [];
      return {
        bot: r.bot,
        n: r.n,
        failed: r.failed,
        noncode: r.noncode,
        example: errs[0] ? (errs[0].error ?? errs[0].reason ?? null) : null,
        errors: errs.map(e => ({ error: e.error, n: e.n })),
      };
    });
}

export async function readCfMissingPermissions(
  cf: CfAnalyticsClient,
  options: { windowMin: number; failures: number; now?: Date },
): Promise<ClickHouseMissingPermissionsRow[]> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - Math.max(1, Math.trunc(options.windowMin)) * 60_000);
  const failures = Math.max(1, Math.trunc(options.failures));
  const rows = await cf.query<{ bot: string; channel_id: string; n: string | number }>(
    `SELECT
       blob1 AS bot,
       blob6 AS channel_id,
       SUM(_sample_interval) AS n
     FROM ${cf.dataset}
     WHERE timestamp > ${cfSqlDateTime(since)}
       AND double1 = 0
       AND blob9 LIKE ${cfSqlString("%(50013) Missing Permissions%")}
     GROUP BY bot, channel_id`,
  );
  const byBot = new Map<string, { n: number; channels: Set<string> }>();
  for (const r of rows) {
    let cur = byBot.get(r.bot);
    if (!cur) { cur = { n: 0, channels: new Set() }; byBot.set(r.bot, cur); }
    cur.n += Math.round(Number(r.n));
    if (r.channel_id) cur.channels.add(r.channel_id);
  }
  const out: ClickHouseMissingPermissionsRow[] = [];
  for (const [bot, info] of byBot) {
    if (info.n >= failures) {
      const channelIds = [...info.channels].sort();
      out.push({ bot, n: info.n, channels: channelIds.length, channel_ids: channelIds });
    }
  }
  return out;
}

export async function readCfDigestEventCounts24h(
  cf: CfAnalyticsClient,
  options: { now?: Date } = {},
): Promise<ClickHouseDigestEventCounts24h> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - 24 * 3600_000);
  const rows = await cf.query<{ usage: string; n: string | number }>(
    `SELECT
       blob3 AS usage,
       SUM(_sample_interval) AS n
     FROM ${cf.dataset}
     WHERE timestamp > ${cfSqlDateTime(since)}
     GROUP BY usage`,
  );
  let failed = 0, usedOnly = 0, quiet = 0, ai = 0, heard = 0, untracked = 0;
  for (const row of rows) {
    const n = Math.round(Number(row.n));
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

export async function readCfWallCpuEvents(
  cf: CfAnalyticsClient,
  options: { windowMin: number; now?: Date },
): Promise<ClickHouseWallCpuEvent[]> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - Math.max(1, Math.trunc(options.windowMin)) * 60_000);
  const rows = await cf.query<{ bot: string; reason_key: string; event_at: string }>(
    `SELECT
       blob1 AS bot,
       blob4 AS reason_key,
       MAX(timestamp) AS event_at
     FROM ${cf.dataset}
     WHERE timestamp > ${cfSqlDateTime(since)}
       AND double1 = 0
       AND blob4 IN ('wall', 'cpu')
     GROUP BY bot, reason_key, blob12`,
  );
  return rows
    .map(r => {
      const at = CfAnalyticsClient.parseTimestamp(r.event_at);
      if (!at || (r.reason_key !== "wall" && r.reason_key !== "cpu")) return null;
      return { bot: r.bot, reason: r.reason_key, at };
    })
    .filter((r): r is ClickHouseWallCpuEvent => r !== null);
}
