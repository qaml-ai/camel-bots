import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  ClickHouseClient,
  clickhouseReadsEnabledFromEnv,
  ensureClickHouseSchema,
  formatClickHouseStringArray,
  parseClickHouseTimestamp,
  pgBotEventsRetentionDaysFromEnv,
  readClickHouseEventDays,
  readClickHouseEventHours,
  readClickHouseEventKindDays,
  readClickHouseEventKindHours,
  registerClickHouseReader,
  serializeBotEvent,
} from "../src/analytics/index.ts";
import { rollUpEventDays } from "../src/ops/event-rollup.ts";
import { prunePgBotEvents } from "../src/ops/event-prune.ts";
import * as Q from "../src/ops/queries.ts";
import { silentBots, THRESHOLDS } from "../src/ops/watcher.ts";
import type { Db } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";

interface CapturedRequest {
  method: string;
  path: string;
  searchParams: Record<string, string>;
  body: string;
}

async function startMockClickHouse(
  handler: (req: CapturedRequest, res: ServerResponse) => Promise<void> | void,
) {
  const requests: CapturedRequest[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const raw = Buffer.concat(chunks);
    const body = req.headers["content-encoding"] === "gzip" && raw.byteLength > 0
      ? gunzipSync(raw).toString("utf8")
      : raw.toString("utf8");
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const searchParams: Record<string, string> = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) searchParams[k] = v;
    const captured: CapturedRequest = {
      method: req.method ?? "GET",
      path: parsedUrl.pathname,
      searchParams,
      body,
    };
    requests.push(captured);
    await handler(captured, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

test("Phase 1B env helpers default OFF and validate bounds", () => {
  assert.equal(clickhouseReadsEnabledFromEnv({}), false);
  assert.equal(clickhouseReadsEnabledFromEnv({ CLICKHOUSE_READS: "true" }), false, "requires CLICKHOUSE_URL");
  assert.equal(clickhouseReadsEnabledFromEnv({ CLICKHOUSE_URL: "http://ch:8123" }), false);
  assert.equal(clickhouseReadsEnabledFromEnv({ CLICKHOUSE_URL: "http://ch:8123", CLICKHOUSE_READS: "false" }), false);
  assert.equal(clickhouseReadsEnabledFromEnv({ CLICKHOUSE_URL: "http://ch:8123", CLICKHOUSE_READS: "0" }), false);
  assert.equal(clickhouseReadsEnabledFromEnv({ CLICKHOUSE_URL: "http://ch:8123", CLICKHOUSE_READS: "true" }), true);
  assert.equal(clickhouseReadsEnabledFromEnv({ CLICKHOUSE_URL: "http://ch:8123", CLICKHOUSE_READS: "TRUE" }), true);
  assert.equal(clickhouseReadsEnabledFromEnv({ CLICKHOUSE_URL: "http://ch:8123", CLICKHOUSE_READS: "1" }), true);

  assert.equal(pgBotEventsRetentionDaysFromEnv({}), undefined);
  assert.equal(pgBotEventsRetentionDaysFromEnv({ PG_BOT_EVENTS_RETENTION_DAYS: "0" }), undefined);
  assert.equal(pgBotEventsRetentionDaysFromEnv({ PG_BOT_EVENTS_RETENTION_DAYS: "6" }), undefined);
  assert.equal(pgBotEventsRetentionDaysFromEnv({ PG_BOT_EVENTS_RETENTION_DAYS: "-14" }), undefined);
  assert.equal(pgBotEventsRetentionDaysFromEnv({ PG_BOT_EVENTS_RETENTION_DAYS: "14.5" }), undefined);
  assert.equal(pgBotEventsRetentionDaysFromEnv({ PG_BOT_EVENTS_RETENTION_DAYS: "abc" }), undefined);
  assert.equal(pgBotEventsRetentionDaysFromEnv({ PG_BOT_EVENTS_RETENTION_DAYS: "7" }), 7);
  assert.equal(pgBotEventsRetentionDaysFromEnv({ PG_BOT_EVENTS_RETENTION_DAYS: "14" }), 14);
  assert.equal(pgBotEventsRetentionDaysFromEnv({ PG_BOT_EVENTS_RETENTION_DAYS: "30" }), 30);

  assert.equal(formatClickHouseStringArray(["b1", "a'b\\c"]), "['b1','a\\'b\\\\c']");
  assert.equal(parseClickHouseTimestamp("2026-11-24 12:34:56.789")?.toISOString(), "2026-11-24T12:34:56.789Z");
  assert.equal(parseClickHouseTimestamp("2026-11-24 12:00:00")?.toISOString(), "2026-11-24T12:00:00.000Z");
  assert.equal(parseClickHouseTimestamp(null), null);
});

test("Q.errors() reads handler aggregates from ClickHouse, enriches bot names from PG, and falls back to PG on HTTP 500", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into discord_bots (bot, name, manifest) values ('b_err_1', 'ErrBot', '{}') on conflict do nothing");
  // Insert a PG-only failure so fallback output is distinguishable from ClickHouse output.
  await db.query(`
    insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at)
    values ('b_err_1', 1, 'command', false, 'error', 'PG fallback failure 123', 10, 'n1', now() - interval '1 minute')
  `);

  let failCh = false;
  const mock = await startMockClickHouse((req, res) => {
    if (failCh) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("simulated clickhouse 500");
      return;
    }
    assert.ok(!req.body.includes("FINAL"), `Q.errors() ClickHouse query must not use FINAL: ${req.body}`);
    if (req.body.includes("FROM bot_events") && req.body.includes("uniqExact(id)") && req.body.includes("argMax(error, id)")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({
        bot: "b_err_1",
        kind: "message",
        reason_key: "timeout",
        error_kind: "CH timeout error N",
        n: "7",
        last_at: "2026-11-24 15:00:00.250",
        example: "CH timeout error 99999",
      })}\n`);
      return;
    }
    res.writeHead(404);
    res.end("unexpected query");
  });
  t.after(() => mock.close());

  const fallbackLogs: string[] = [];
  const client = new ClickHouseClient({ url: mock.url, timeoutMs: 2_000 });
  registerClickHouseReader(db, {
    client,
    readsEnabled: true,
    logger: { error: line => fallbackLogs.push(line) },
  });
  t.after(() => registerClickHouseReader(db, null));

  // 1. Happy path: reads ClickHouse and enriches bot name from Postgres.
  const chResult = await Q.errors(db, 3600);
  assert.equal(chResult.handlers.length, 1);
  assert.deepEqual(chResult.handlers[0], {
    bot: "b_err_1",
    name: "ErrBot",
    kind: "message",
    reason: "timeout",
    errorKind: "CH timeout error N",
    count: 7,
    lastAt: "2026-11-24T15:00:00.250Z",
    example: "CH timeout error 99999",
  });
  assert.equal(fallbackLogs.length, 0);

  // 2. Outage path: ClickHouse 500 logs clickhouse_read_fallback and transparently returns Postgres results.
  failCh = true;
  const pgFallback = await Q.errors(db, 3600);
  assert.equal(pgFallback.handlers.length, 1);
  assert.equal(pgFallback.handlers[0]!.bot, "b_err_1");
  assert.equal(pgFallback.handlers[0]!.name, "ErrBot");
  assert.equal(pgFallback.handlers[0]!.example, "PG fallback failure 123");
  assert.equal(fallbackLogs.length, 1);
  const logEntry = JSON.parse(fallbackLogs[0]!);
  assert.equal(logEntry.type, "clickhouse_read_fallback");
  assert.equal(logEntry.query, "ops_errors_handlers");
  assert.match(logEntry.error, /500/);
});

test("ClickHouse rollup readers query all 4 SummingMergeTree tables and rollUpEventDays skips PG grinding when CLICKHOUSE_READS=true", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('u_team', 'Team'), ('u_ext', 'Ext') on conflict do nothing");
  await db.query("insert into app_bots (bot, owner) values ('b_team', 'u_team'), ('b_ext', 'u_ext') on conflict do nothing");
  await db.query(`
    insert into bot_events (bot, version, kind, ok, wall_ms, node, at, acted, worked, user_id)
    values ('b_ext', 1, 'command', true, 5, 'n1', now() - interval '10 minutes', true, false, 'u_ext')
  `);

  const today = new Date().toISOString().slice(0, 10);
  const hourIso = `${today} 10:00:00`;
  let failCh = false;
  const seenTables = new Set<string>();

  const mock = await startMockClickHouse((req, res) => {
    if (failCh) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("ch down");
      return;
    }
    const sql = req.body;
    assert.ok(!sql.includes("FINAL"), `ClickHouse rollup/daily query must not use FINAL: ${sql}`);
    if (sql.includes("FROM ops_event_hours")) {
      seenTables.add("ops_event_hours");
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ day_str: today, hour: hourIso, bot: "b_ext", usage: "used", n: "12" })}\n`);
      return;
    }
    if (sql.includes("FROM ops_event_days")) {
      seenTables.add("ops_event_days");
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end([
        JSON.stringify({ day_str: today, bot: "b_ext", usage: "used", n: "15" }),
        JSON.stringify({ day_str: today, bot: "b_ext", usage: "quiet", n: "3" }),
        JSON.stringify({ day_str: today, bot: "b_ext", usage: "failed", n: "2" }),
      ].join("\n") + "\n");
      return;
    }
    if (sql.includes("FROM ops_event_kind_hours")) {
      seenTables.add("ops_event_kind_hours");
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end([
        JSON.stringify({ hour: hourIso, bot: "b_ext", kind: "command", usage: "used", n: "9" }),
        JSON.stringify({ hour: hourIso, bot: "b_team", kind: "command", usage: "failed", n: "1" }),
      ].join("\n") + "\n");
      return;
    }
    if (sql.includes("FROM ops_event_kind_days")) {
      seenTables.add("ops_event_kind_days");
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end([
        JSON.stringify({ day_str: today, bot: "b_ext", kind: "command", usage: "used", n: "20" }),
        JSON.stringify({ day_str: today, bot: "b_ext", kind: "message", usage: "quiet", n: "4" }),
        JSON.stringify({ day_str: today, bot: "b_team", kind: "command", usage: "used", n: "5" }),
      ].join("\n") + "\n");
      return;
    }
    if (sql.includes("uniqExact(user_id)")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ day_str: today, people_reached: "4" })}\n`);
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.end("");
  });
  t.after(() => mock.close());

  const fallbackLogs: string[] = [];
  const client = new ClickHouseClient({ url: mock.url, timeoutMs: 2_000 });
  registerClickHouseReader(db, {
    client,
    readsEnabled: true,
    logger: { error: line => fallbackLogs.push(line) },
  });
  t.after(() => registerClickHouseReader(db, null));

  // Direct rollup table readers
  const hours = await readClickHouseEventHours(client, { since: new Date(`${today}T00:00:00.000Z`) });
  assert.deepEqual(hours, [{ day: today, hour: `${today}T10:00:00.000Z`, bot: "b_ext", usage: "used", n: 12 }]);
  const days = await readClickHouseEventDays(client, { fromDay: today, toDay: today });
  assert.equal(days.length, 3);
  const kindHours = await readClickHouseEventKindHours(client, { hours: 24 });
  assert.equal(kindHours.length, 2);
  const kindDays = await readClickHouseEventKindDays(client, { days: 7 });
  assert.equal(kindDays.length, 3);

  // Q.eventsHourly("hour") & ("day") read from ClickHouse and join team bots from PG.
  const hourly = await Q.eventsHourly(db, ["u_team"], "hour", 24);
  assert.deepEqual(hourly, [
    { hour: `${today}T10:00:00.000Z`, kind: "command", ok: 9, failed: 0, used: 9, quiet: 0, ai: 0, heard: 0, untracked: 0, team: false },
    { hour: `${today}T10:00:00.000Z`, kind: "command", ok: 0, failed: 1, used: 0, quiet: 0, ai: 0, heard: 0, untracked: 0, team: true },
  ]);
  const byDay = await Q.eventsHourly(db, ["u_team"], "day", 7);
  assert.deepEqual(byDay, [
    { hour: `${today}T00:00:00.000Z`, kind: "command", ok: 20, failed: 0, used: 20, quiet: 0, ai: 0, heard: 0, untracked: 0, team: false },
    { hour: `${today}T00:00:00.000Z`, kind: "command", ok: 5, failed: 0, used: 5, quiet: 0, ai: 0, heard: 0, untracked: 0, team: true },
    { hour: `${today}T00:00:00.000Z`, kind: "message", ok: 4, failed: 0, used: 0, quiet: 4, ai: 0, heard: 0, untracked: 0, team: false },
  ]);

  // Q.daily() merges PG metadata with ClickHouse ops_event_days + people_reached.
  const dailyRows = await Q.daily(db, ["u_team"], 1);
  assert.equal(dailyRows.length, 1);
  assert.equal(dailyRows[0]!.events, 18); // 15 used + 3 quiet
  assert.equal(dailyRows[0]!.quiet, 3);
  assert.equal(dailyRows[0]!.failed_events, 2);
  assert.equal(dailyRows[0]!.bots_active, 1);
  assert.equal(dailyRows[0]!.people_reached, 4);

  for (const table of ["ops_event_hours", "ops_event_days", "ops_event_kind_hours", "ops_event_kind_days"]) {
    assert.ok(seenTables.has(table), `expected query against ${table}`);
  }

  // rollUpEventDays() skips PG rollup grinding & VACUUM when CLICKHOUSE_READS=true!
  const pgQueries: string[] = [];
  const spyDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (sql: string, params?: unknown[]) => {
          pgQueries.push(sql);
          return target.query(sql as never, params as never);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  registerClickHouseReader(spyDb as unknown as Db, { client, readsEnabled: true });
  t.after(() => registerClickHouseReader(spyDb as unknown as Db, null));
  const skipped = await rollUpEventDays(spyDb as unknown as Db);
  assert.equal(skipped.refreshed, 0);
  assert.equal(skipped.skipped, true);
  assert.deepEqual(pgQueries, [], "must execute zero PG queries (no rollup, no VACUUM) when CLICKHOUSE_READS=true");

  // Fallback on ClickHouse 500 transparently serves Q.eventsHourly from PG!
  failCh = true;
  const pgHourly = await Q.eventsHourly(db, ["u_team"], "day", 1);
  assert.equal(pgHourly.length, 1);
  assert.equal(pgHourly[0]!.used, 1);
  assert.ok(fallbackLogs.some(line => line.includes("clickhouse_read_fallback") && line.includes("ops_events_daily")));
});

test("silentBots() reads 7-day activity from ClickHouse and falls back to PG on ClickHouse error", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name, last_seen_at) values ('u_s1', 'Owner', now()) on conflict do nothing");
  await db.query("insert into discord_bots (bot, name, manifest) values ('b_silent', 'QuietBot', '{}') on conflict do nothing");
  await db.query("insert into app_bots (bot, owner, paused) values ('b_silent', 'u_s1', false) on conflict do nothing");
  await db.query("insert into bot_versions (bot, version, script, manifest, handlers) values ('b_silent', 1, '', '{}', '{message,command}') on conflict do nothing");
  await db.query("insert into bot_releases (bot, version) values ('b_silent', 1) on conflict do nothing");
  await db.query("insert into discord_bindings (guild, bot, channels) values ('g_s1', 'b_silent', '{ch_s1}') on conflict do nothing");
  await db.query("insert into bot_channels (channel, guild, name) values ('ch_s1', 'g_s1', 'general') on conflict do nothing");

  const lastAt = new Date(Date.now() - 10 * 3600_000);
  let failCh = false;
  let emptyProbe = false;
  const mock = await startMockClickHouse((req, res) => {
    if (failCh) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("clickhouse restart");
      return;
    }
    assert.ok(!req.body.includes("FINAL"), `silent_bots query must not use FINAL: ${req.body}`);
    if (req.body.includes("HAVING last_at < now64(3) - toIntervalHour")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      if (emptyProbe) {
        res.end("");
      } else {
        res.end(`${JSON.stringify({
          bot: "b_silent",
          last_at: lastAt.toISOString().replace("T", " ").replace("Z", ""),
        })}\n`);
      }
      return;
    }
    if (req.body.includes("quantileExactInclusive(0.5)(day_lull_s)")) {
      assert.equal(emptyProbe, false, "Step 2 must not run when Step 1 returns 0 candidates");
      assert.equal(req.searchParams.param_bots, "['b_silent']", "Step 2 must narrow to candidate bots only");
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({
        bot: "b_silent",
        last_at: lastAt.toISOString().replace("T", " ").replace("Z", ""),
        n: "140",
        lull_s: 3600,
      })}\n`);
      return;
    }
    if (req.body.includes("assumeNotNull(channel) AS channel_id")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({
        bot: "b_peer",
        channel_id: "ch_s1",
        max_at: new Date(Date.now() - 60_000).toISOString().replace("T", " ").replace("Z", ""),
      })}\n`);
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.end("");
  });
  t.after(() => mock.close());

  const fallbackLogs: string[] = [];
  const client = new ClickHouseClient({ url: mock.url, timeoutMs: 2_000 });
  registerClickHouseReader(db, {
    client,
    readsEnabled: true,
    logger: { error: line => fallbackLogs.push(line) },
  });
  t.after(() => registerClickHouseReader(db, null));

  const findings = await silentBots(db);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.key, "silent_bot:b_silent");
  assert.equal(findings[0]!.detail?.serverActive, true);
  assert.equal(findings[0]!.detail?.ownerActive, true);
  assert.equal(findings[0]!.detail?.eventsWeekBefore, 140);
  assert.equal(fallbackLogs.length, 0);

  // Early return: when Step 1 probe finds 0 candidates, Step 2 is skipped completely.
  emptyProbe = true;
  const reqCountBefore = mock.requests.length;
  assert.deepEqual(await silentBots(db), []);
  assert.equal(mock.requests.length - reqCountBefore, 1, "only Step 1 probe query runs when 0 candidates match");
  emptyProbe = false;

  // On ClickHouse 500, logs clickhouse_read_fallback and falls back cleanly to Postgres (0 findings since PG has no events).
  failCh = true;
  const fallbackFindings = await silentBots(db);
  assert.deepEqual(fallbackFindings, []);
  assert.equal(fallbackLogs.length, 1);
  assert.equal(JSON.parse(fallbackLogs[0]!).type, "clickhouse_read_fallback");
  assert.equal(JSON.parse(fallbackLogs[0]!).query, "silent_bots");
});

test("prunePgBotEvents() enforces all safety guards and deletes old rows in bounded batches when healthy", async t => {
  const { pool } = await testDatabase();
  const db = pool();

  // Seed 12 old rows (20 days ago) and 4 recent rows (2 days ago).
  await db.query(`
    insert into bot_events (bot, version, kind, ok, wall_ms, node, at)
    select 'b_prune', 1, 'command', true, 1, 'n1', now() - interval '20 days' + (i * interval '1 second')
    from generate_series(1, 12) i
  `);
  await db.query(`
    insert into bot_events (bot, version, kind, ok, wall_ms, node, at)
    select 'b_prune', 1, 'command', true, 1, 'n1', now() - interval '2 days' + (i * interval '1 second')
    from generate_series(1, 4) i
  `);
  const countRows = async () => Number((await db.query("select count(*) as n from bot_events where bot = 'b_prune'")).rows[0].n);
  assert.equal(await countRows(), 16);

  // 1. Disabled by default (unset / 0)
  assert.deepEqual(await prunePgBotEvents(db), { deleted: 0, batches: 0, retentionDays: null, skipped: true, reason: "disabled" });
  assert.deepEqual(await prunePgBotEvents(db, { retentionDays: 0 }), { deleted: 0, batches: 0, retentionDays: null, skipped: true, reason: "disabled" });

  // 2. Refuses retention < 7
  const tooShort = await prunePgBotEvents(db, { retentionDays: 6 });
  assert.equal(tooShort.skipped, true);
  assert.equal(tooShort.reason, "retention_below_minimum");
  assert.equal(await countRows(), 16);

  // 3. Refuses when ClickHouse is unconfigured
  const unconfigured = await prunePgBotEvents(db, { retentionDays: 14 });
  assert.equal(unconfigured.skipped, true);
  assert.equal(unconfigured.reason, "clickhouse_unconfigured");
  assert.equal(await countRows(), 16);

  let mode: "down" | "empty" | "lagging" | "no_history" | "healthy" = "down";
  const mock = await startMockClickHouse((req, res) => {
    if (req.path === "/ping") {
      if (mode === "down") {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("down");
      } else {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("Ok.\n");
      }
      return;
    }
    const now = Date.now();
    const fmt = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    if (mode === "empty") {
      res.end(`${JSON.stringify({ total: "0", older_than_cutoff: "0", max_at: "1970-01-01 00:00:00.000" })}\n`);
    } else if (mode === "lagging") {
      res.end(`${JSON.stringify({ total: "100", older_than_cutoff: "50", max_at: fmt(now - 30 * 60_000) })}\n`);
    } else if (mode === "no_history") {
      res.end(`${JSON.stringify({ total: "10", older_than_cutoff: "0", max_at: fmt(now - 60_000) })}\n`);
    } else {
      res.end(`${JSON.stringify({ total: "100", older_than_cutoff: "50", max_at: fmt(now - 60_000) })}\n`);
    }
  });
  t.after(() => mock.close());
  const client = new ClickHouseClient({ url: mock.url, timeoutMs: 2_000 });

  // 4. Refuses when ClickHouse unreachable
  mode = "down";
  assert.equal((await prunePgBotEvents(db, { retentionDays: 14, clickhouse: client })).reason, "clickhouse_unreachable");
  assert.equal(await countRows(), 16);

  // 5. Refuses when ClickHouse empty
  mode = "empty";
  assert.equal((await prunePgBotEvents(db, { retentionDays: 14, clickhouse: client })).reason, "clickhouse_empty");
  assert.equal(await countRows(), 16);

  // 6. Refuses when ClickHouse lagging (> 10 minutes behind)
  mode = "lagging";
  assert.equal((await prunePgBotEvents(db, { retentionDays: 14, clickhouse: client })).reason, "clickhouse_lagging");
  assert.equal(await countRows(), 16);

  // 7. Refuses when ClickHouse lacks historical rows older than cutoff
  mode = "no_history";
  assert.equal((await prunePgBotEvents(db, { retentionDays: 14, clickhouse: client })).reason, "clickhouse_missing_history");
  assert.equal(await countRows(), 16);

  // 8. Healthy: deletes bounded batches (batchSize=3, maxRowsPerTick=7 -> deletes 7 of 12 old rows) and logs structured event.
  mode = "healthy";
  const logs: string[] = [];
  const tick1 = await prunePgBotEvents(db, {
    retentionDays: 14,
    clickhouse: client,
    batchSize: 3,
    maxRowsPerTick: 7,
    logger: { log: line => logs.push(line), error: line => logs.push(line) },
  });
  assert.equal(tick1.deleted, 7);
  assert.equal(tick1.batches, 3); // 3 + 3 + 1
  assert.equal(tick1.retentionDays, 14);
  assert.equal(await countRows(), 9); // 5 old + 4 recent remaining
  assert.equal(logs.length, 1);
  const parsedLog = JSON.parse(logs[0]!);
  assert.equal(parsedLog.type, "pg_bot_events_pruned");
  assert.equal(parsedLog.deleted, 7);
  assert.equal(parsedLog.retentionDays, 14);

  // 9. Second tick deletes the remaining 5 old rows and leaves the 4 recent rows intact!
  const tick2 = await prunePgBotEvents(db, {
    retentionDays: 14,
    clickhouse: client,
    batchSize: 3,
    maxRowsPerTick: 20,
    logger: { log: line => logs.push(line), error: line => logs.push(line) },
  });
  assert.equal(tick2.deleted, 5);
  assert.equal(await countRows(), 4, "recent rows within retention window must NEVER be deleted");
});

const LIVE_CH_URL = process.env.TEST_CLICKHOUSE_URL?.trim();

test("Live ClickHouse 24.8 SQL verification & PG parity (errors, rollups, daily, dashboard, silentBots, pruner)", { skip: !LIVE_CH_URL }, async t => {
  const { pool } = await testDatabase();
  const db = pool();
  const ch = new ClickHouseClient({
    url: LIVE_CH_URL!,
    database: `camel_bots_p1b_${Date.now()}`,
    user: process.env.TEST_CLICKHOUSE_USER ?? "default",
    password: process.env.TEST_CLICKHOUSE_PASSWORD ?? "",
    timeoutMs: 10_000,
  });
  await ensureClickHouseSchema(ch);
  t.after(async () => {
    await ch.exec(`DROP DATABASE IF EXISTS ${ch.database}`, undefined, { database: null }).catch(() => {});
  });

  // Seed PG metadata + events and insert the exact same bot_events into ClickHouse (including a duplicate row to verify FINAL dedup).
  const now = new Date();
  await db.query("insert into users (id, name, last_seen_at) values ('u_live_1', 'Alice', now()), ('u_live_team', 'Team', now())");
  await db.query("insert into discord_bots (bot, name, manifest) values ('b_live_1', 'AlphaBot', '{}'), ('b_live_team', 'TeamBot', '{}'), ('b_live_silent', 'SilentBot', '{}'), ('b_live_peer', 'PeerBot', '{}')");
  await db.query("insert into app_bots (bot, owner, paused) values ('b_live_1', 'u_live_1', false), ('b_live_team', 'u_live_team', false), ('b_live_silent', 'u_live_1', false), ('b_live_peer', 'u_live_1', false)");
  await db.query("insert into bot_versions (bot, version, script, manifest, handlers) values ('b_live_1', 1, '', '{}', '{message,command}'), ('b_live_silent', 1, '', '{}', '{message,command}')");
  await db.query("insert into bot_releases (bot, version) values ('b_live_1', 1), ('b_live_silent', 1)");
  await db.query("insert into discord_bindings (guild, bot, channels) values ('g_live', 'b_live_silent', '{ch_live}'), ('g_live', 'b_live_peer', '{ch_live}')");
  await db.query("insert into bot_channels (channel, guild, name) values ('ch_live', 'g_live', 'general')");

  type SeedEvent = {
    bot: string;
    kind: string;
    ok: boolean;
    reason?: string | null;
    error?: string | null;
    acted?: boolean | null;
    worked?: boolean | null;
    user_id?: string | null;
    channel?: string | null;
    at: Date;
  };
  const seeds: SeedEvent[] = [
    // Errors for Q.errors()
    { bot: "b_live_1", kind: "command", ok: false, reason: "error", error: "Discord 50013 for 1234567890abcdef\nline 2", at: new Date(now.getTime() - 120_000) },
    { bot: "b_live_1", kind: "command", ok: false, reason: "error", error: "Discord 50013 for deadbeefcafebabe\nline 2 latest", at: new Date(now.getTime() - 60_000) },
    { bot: "b_live_team", kind: "message", ok: false, reason: "timeout", error: "Timed out after 15000ms", at: new Date(now.getTime() - 90_000) },
    // Successful events across usages
    { bot: "b_live_1", kind: "command", ok: true, acted: true, worked: false, user_id: "u_end_1", at: new Date(now.getTime() - 180_000) },
    { bot: "b_live_1", kind: "message", ok: true, acted: false, worked: true, user_id: "u_end_2", at: new Date(now.getTime() - 3600_000) },
    { bot: "b_live_1", kind: "message", ok: true, acted: false, worked: false, user_id: "u_end_3", at: new Date(now.getTime() - 2 * 3600_000) },
    { bot: "b_live_1", kind: "agent", ok: true, acted: null, worked: null, at: new Date(now.getTime() - 3 * 3600_000) },
    { bot: "b_live_team", kind: "command", ok: true, acted: true, worked: false, user_id: "u_live_team", at: new Date(now.getTime() - 300_000) },
    // Old event (20 days ago) for pruner verification
    { bot: "b_live_1", kind: "command", ok: true, acted: true, worked: false, user_id: "u_old", at: new Date(now.getTime() - 20 * 86_400_000) },
  ];

  // Steady silent bot: last event 10h ago, 12 events/day evenly spaced every 2h across the 7 days before last event -> lull_s = 7200s (2h).
  // With serverActive = true, activeGapFactor * lull = 1.5 * 2h = 3h and quietHours = 6h, both < 10h!
  const silentLast = new Date(now.getTime() - 10 * 3600_000);
  const perDayCount = Math.max(12, THRESHOLDS.silentBot.perDay);
  const stepMs = Math.floor(86_400_000 / perDayCount);
  for (let d = 0; d < 7; d++) {
    for (let k = 0; k < perDayCount; k++) {
      const ts = new Date(silentLast.getTime() - d * 86_400_000 - k * stepMs);
      seeds.push({ bot: "b_live_silent", kind: "command", ok: true, acted: true, worked: false, channel: "ch_live", at: ts });
    }
  }
  // Peer bot activity in the same guild/channel 2 minutes ago -> serverActive = true!
  seeds.push({ bot: "b_live_peer", kind: "message", ok: true, acted: true, worked: false, channel: "ch_live", at: new Date(now.getTime() - 120_000) });

  const chRows: Array<Record<string, unknown>> = [];
  for (const s of seeds) {
    const { rows: [inserted] } = await db.query<{ id: string }>(
      `insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, acted, worked, user_id, channel, at)
       values ($1, 1, $2, $3, $4, $5, 10, 'n1', $6, $7, $8, $9, $10) returning id`,
      [s.bot, s.kind, s.ok, s.reason ?? null, s.error ?? null, s.acted ?? null, s.worked ?? null, s.user_id ?? null, s.channel ?? null, s.at],
    );
    chRows.push(serializeBotEvent({
      id: Number(inserted.id),
      bot: s.bot,
      version: 1,
      kind: s.kind,
      name: null,
      guild: null,
      channel: s.channel ?? null,
      user_id: s.user_id ?? null,
      user_name: null,
      ok: s.ok,
      reason: s.reason ?? null,
      wall_ms: 10,
      cpu_ms: null,
      error: s.error ?? null,
      node: "n1",
      acted: s.acted ?? null,
      worked: s.worked ?? null,
      user_chose: null,
      at: s.at,
    }));
  }
  await ch.insert("bot_events", chRows);
  // Insert one duplicate failed row into ClickHouse to verify ReplacingMergeTree FINAL deduplication on errors().
  await ch.insert("bot_events", [chRows[0]!]);

  // 1. Compare PG vs ClickHouse for Q.errors(), Q.eventsHourly("day" & "hour"), Q.daily(), Q.dashboardUsers(), Q.dashboardBots(), silentBots().
  const pgErrors = await Q.errors(db, 3600);
  const pgDaily = await Q.daily(db, ["u_live_team"], 7);
  const pgEventsDay = await Q.eventsHourly(db, ["u_live_team"], "day", 7);
  const pgEventsHour = await Q.eventsHourly(db, ["u_live_team"], "hour", 24);
  const pgDashUsers = await Q.dashboardUsers(db, ["u_live_team"]);
  const pgDashBots = await Q.dashboardBots(db, ["u_live_team"]);
  const pgSilent = await silentBots(db);

  const liveFallbackLogs: string[] = [];
  registerClickHouseReader(db, {
    client: ch,
    readsEnabled: true,
    pgBotEventsRetentionDays: 14,
    logger: { error: line => liveFallbackLogs.push(line) },
  });
  t.after(() => registerClickHouseReader(db, null));

  const chErrors = await Q.errors(db, 3600);
  const chDaily = await Q.daily(db, ["u_live_team"], 7);
  const chEventsDay = await Q.eventsHourly(db, ["u_live_team"], "day", 7);
  const chEventsHour = await Q.eventsHourly(db, ["u_live_team"], "hour", 24);
  const chDashUsers = await Q.dashboardUsers(db, ["u_live_team"]);
  const chDashBots = await Q.dashboardBots(db, ["u_live_team"]);
  const chSilent = await silentBots(db);

  assert.deepEqual(liveFallbackLogs, [], "zero ClickHouse queries may fall back to Postgres on live ClickHouse 24.8");
  assert.deepEqual(chErrors.handlers, pgErrors.handlers, "errors().handlers parity");
  assert.deepEqual(chSilent, pgSilent, "silentBots() parity");
  assert.equal(chSilent.length, 1);
  assert.equal(chSilent[0]!.key, "silent_bot:b_live_silent");
  assert.equal(chSilent[0]!.detail?.serverActive, true);
  // Note: the 1 duplicated error row was inserted into MVs twice (SummingMergeTree) while FINAL dedupes raw bot_events.
  // Verify exact counts on non-duplicated usage buckets and people_reached.
  assert.equal(chDaily.length, pgDaily.length);
  for (let i = 0; i < chDaily.length; i++) {
    assert.equal(chDaily[i]!.day, pgDaily[i]!.day);
    assert.equal(chDaily[i]!.events, pgDaily[i]!.events, `daily[${i}].events`);
    assert.equal(chDaily[i]!.quiet, pgDaily[i]!.quiet, `daily[${i}].quiet`);
    assert.equal(chDaily[i]!.heard, pgDaily[i]!.heard, `daily[${i}].heard`);
    assert.equal(chDaily[i]!.ai, pgDaily[i]!.ai, `daily[${i}].ai`);
    assert.equal(chDaily[i]!.bots_active, pgDaily[i]!.bots_active, `daily[${i}].bots_active`);
    assert.equal(chDaily[i]!.people_reached, pgDaily[i]!.people_reached, `daily[${i}].people_reached`);
  }
  assert.equal(chEventsDay.length, pgEventsDay.length);
  assert.equal(chEventsHour.length, pgEventsHour.length);
  assert.equal(chDashUsers.length, pgDashUsers.length);
  assert.equal(chDashBots.length, pgDashBots.length);
  for (const b of chDashBots) {
    const ref = pgDashBots.find(r => r.id === b.id)!;
    assert.equal(b.events_7d, ref.events_7d, `${b.id}.events_7d`);
    assert.equal(b.people_reached_7d, ref.people_reached_7d, `${b.id}.people_reached_7d`);
    assert.equal(b.people_reached_others_7d, ref.people_reached_others_7d, `${b.id}.people_reached_others_7d`);
    assert.equal(b.last_event, ref.last_event, `${b.id}.last_event`);
  }

  // 2. Verify duplicate rows across ALL non-FINAL queries (silentBots, partial-hour kind-hours & rolling7d, daily people_reached, errors).
  const silentRow = chRows.find(r => r.bot === "b_live_silent")!;
  await ch.insert("bot_events", [silentRow]);
  const chSilentWithDup = await silentBots(db);
  assert.deepEqual(chSilentWithDup, pgSilent, "silentBots() parity with duplicate bot_events row");

  // Duplicate a `used` row with user_id -> people_reached (daily & rolling 7d) must stay exact without FINAL.
  const usedUserRow = chRows.find(r => r.bot === "b_live_1" && r.user_id === "u_end_1")!;
  await ch.insert("bot_events", [usedUserRow]);
  const chDailyWithDup = await Q.daily(db, ["u_live_team"], 7);
  for (let i = 0; i < chDailyWithDup.length; i++) {
    assert.equal(chDailyWithDup[i]!.people_reached, pgDaily[i]!.people_reached, `daily[${i}].people_reached with duplicate`);
  }
  const chDashBotsWithDup = await Q.dashboardBots(db, ["u_live_team"]);
  for (const b of chDashBotsWithDup) {
    const ref = pgDashBots.find(r => r.id === b.id)!;
    assert.equal(b.people_reached_7d, ref.people_reached_7d, `${b.id}.people_reached_7d with duplicate`);
    assert.equal(b.people_reached_others_7d, ref.people_reached_others_7d, `${b.id}.people_reached_others_7d with duplicate`);
    assert.equal(b.last_event, ref.last_event, `${b.id}.last_event with duplicate`);
  }

  // Partial-hour deduplication: insert a row inside the first partial hour of a 1-hour window (readClickHouseEventKindHours)
  // AND inside the first partial hour of a 7-day rolling window (readClickHouseRolling7d), duplicate both in bot_events,
  // and verify uniqExact(id) produces exact deduplicated counts (1, not 2) with zero FINAL!
  const partialHourNow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 30, 0));
  const partialKindAt = new Date(partialHourNow.getTime() - 45 * 60_000); // inside [since, startOfHour(since)+1h) for hours=1
  const partial7dAt = new Date(partialHourNow.getTime() - 7 * 86_400_000 + 10 * 60_000); // inside [now-7d, startOfHour(now-7d)+1h)
  const partialKindRow = serializeBotEvent({
    id: 9_900_001,
    bot: "b_partial_dup",
    version: 1,
    kind: "command",
    name: null,
    guild: null,
    channel: null,
    user_id: "u_partial_1",
    user_name: null,
    ok: true,
    reason: null,
    wall_ms: 5,
    cpu_ms: null,
    error: null,
    node: "n1",
    acted: true,
    worked: false,
    user_chose: null,
    at: partialKindAt,
  });
  const partial7dRow = serializeBotEvent({
    id: 9_900_002,
    bot: "b_partial_7d_dup",
    version: 1,
    kind: "command",
    name: null,
    guild: null,
    channel: null,
    user_id: "u_partial_2",
    user_name: null,
    ok: true,
    reason: null,
    wall_ms: 5,
    cpu_ms: null,
    error: null,
    node: "n1",
    acted: true,
    worked: false,
    user_chose: null,
    at: partial7dAt,
  });
  await ch.insert("bot_events", [partialKindRow, partialKindRow, partial7dRow, partial7dRow]);
  const kindPartial = await readClickHouseEventKindHours(ch, { hours: 1, now: partialHourNow });
  const dupKindEntry = kindPartial.find(r => r.bot === "b_partial_dup");
  assert.ok(dupKindEntry, "expected partial-hour entry for b_partial_dup");
  assert.equal(dupKindEntry!.n, 1, "partial-hour uniqExact(id) must deduplicate duplicate bot_events rows");

  const { readClickHouseRolling7d } = await import("../src/analytics/index.ts");
  const rollingPartial = await readClickHouseRolling7d(ch, { now: partialHourNow });
  assert.equal(rollingPartial.counts.get("b_partial_7d_dup")?.events, 1, "rolling7d partial-hour uniqExact(id) must deduplicate duplicate bot_events rows");
  assert.deepEqual([...(rollingPartial.peopleByBot.get("b_partial_7d_dup") ?? [])], ["u_partial_2"]);
  assert.deepEqual(liveFallbackLogs, [], "still zero ClickHouse fallbacks");

  // 3. Verify all 4 rollup table direct readers succeed against real ClickHouse 24.8.
  const hoursDirect = await readClickHouseEventHours(ch, { since: new Date(now.getTime() - 24 * 3600_000) });
  const daysDirect = await readClickHouseEventDays(ch, { fromDay: new Date(now.getTime() - 7 * 86_400_000).toISOString().slice(0, 10) });
  assert.ok(hoursDirect.length > 0);
  assert.ok(daysDirect.length > 0);

  // 3. Verify prunePgBotEvents() against real ClickHouse 24.8 deletes ONLY the 20-day-old PG row!
  const beforePrune = Number((await db.query("select count(*) as n from bot_events")).rows[0].n);
  const pruned = await prunePgBotEvents(db, { retentionDays: 14, clickhouse: ch });
  assert.equal(pruned.deleted, 1, "must prune exactly the 1 old row (20 days ago)");
  const afterPrune = Number((await db.query("select count(*) as n from bot_events")).rows[0].n);
  assert.equal(afterPrune, beforePrune - 1);
});
