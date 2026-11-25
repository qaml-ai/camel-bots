import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  AnalyticsSink,
  ClickHouseClient,
  ClickHouseError,
  clickhouseConfigFromEnv,
  ensureClickHouseSchema,
  formatClickHouseTimestamp,
  safeClickHouseUrl,
} from "../src/analytics/index.ts";
import { opsEvent, registerOpsAnalyticsSink } from "../src/ops/events.ts";
import { Dispatcher } from "../src/app/dispatcher.ts";
import { ServerCommands, queueExistingServerCommands, queueServerCommandSync } from "../src/discord/server-commands.ts";
import { PreviewServerCommands } from "../src/app/preview-server-commands.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { backfillTable, parseBackfillArgs, verifyTable } from "../scripts/backfill-clickhouse.ts";
import { testDatabase } from "./storage-helpers.ts";

interface CapturedRequest {
  method: string;
  url: string;
  searchParams: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  compressed: boolean;
}

async function startFakeClickHouse(
  handler?: (req: CapturedRequest, res: ServerResponse) => Promise<boolean> | boolean,
) {
  const requests: CapturedRequest[] = [];
  const inserted: Record<string, Array<Record<string, unknown>>> = {
    bot_events: [],
    ops_events: [],
    bot_logs: [],
    voice_turns: [],
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const raw = Buffer.concat(chunks);
    const compressed = req.headers["content-encoding"] === "gzip";
    const body = compressed && raw.byteLength > 0 ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const searchParams: Record<string, string> = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) searchParams[k] = v;

    const captured: CapturedRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      searchParams,
      headers: req.headers,
      body,
      compressed,
    };
    requests.push(captured);

    if (handler && (await handler(captured, res))) return;

    if (parsedUrl.pathname === "/ping") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("Ok.\n");
      return;
    }

    const query = searchParams.query ?? body;
    const insertMatch = /^INSERT INTO\s+([a-zA-Z0-9_]+)\s+FORMAT JSONEachRow$/i.exec(query.trim());
    if (insertMatch) {
      const table = insertMatch[1]!;
      inserted[table] ??= [];
      for (const line of body.split("\n").filter(Boolean)) {
        inserted[table]!.push(JSON.parse(line) as Record<string, unknown>);
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("");
      return;
    }

    res.writeHead(200, { "content-type": "text/plain" });
    res.end("");
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    inserted,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

test("ClickHouseClient sends auth headers, gzips large inserts, parses JSONEachRow/JSON queries, and enforces timeouts", async t => {
  let delayNextMs = 0;
  let failNextWith: { status: number; code: string; body: string } | null = null;

  const fake = await startFakeClickHouse(async (req, res) => {
    if (delayNextMs > 0) {
      const wait = delayNextMs;
      delayNextMs = 0;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
    if (failNextWith) {
      const failure = failNextWith;
      failNextWith = null;
      res.writeHead(failure.status, {
        "content-type": "text/plain",
        "x-clickhouse-exception-code": failure.code,
      });
      res.end(failure.body);
      return true;
    }
    if (req.body.includes("SELECT count() AS n")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ n: 42, kind: req.searchParams.param_kind })}\n`);
      return true;
    }
    if (req.body.includes("FORMAT JSON") && !req.body.includes("JSONEachRow")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ ok: 1 }] }));
      return true;
    }
    return false;
  });
  t.after(() => fake.close());

  const client = new ClickHouseClient({
    url: fake.url,
    database: "camel_bots",
    user: "camel_bots",
    password: "super-secret-password",
    timeoutMs: 2_000,
    gzipThresholdBytes: 128,
  });

  assert.equal(await client.ping(), true);
  assert.equal(safeClickHouseUrl("http://user:pw@clickhouse.camel-bots.internal:8123/?foo=bar"), "http://clickhouse.camel-bots.internal:8123");
  assert.equal(formatClickHouseTimestamp(new Date("2026-11-24T12:34:56.789Z")), "2026-11-24 12:34:56.789");

  // Query with parameters (JSONEachRow default)
  const rows = await client.query<{ n: number; kind: string }>(
    "SELECT count() AS n FROM bot_events WHERE kind = {kind:String}",
    { kind: "command" },
  );
  assert.deepEqual(rows, [{ n: 42, kind: "command" }]);
  const queryReq = fake.requests.at(-1)!;
  assert.equal(queryReq.headers["x-clickhouse-user"], "camel_bots");
  assert.equal(queryReq.headers["x-clickhouse-key"], "super-secret-password");
  assert.equal(queryReq.headers["accept-encoding"], "gzip");
  assert.equal(queryReq.searchParams.database, "camel_bots");
  assert.equal(queryReq.searchParams.param_kind, "command");

  // Query with explicit FORMAT JSON
  const jsonRows = await client.query<{ ok: number }>("SELECT 1 AS ok FORMAT JSON");
  assert.deepEqual(jsonRows, [{ ok: 1 }]);

  // Large insert triggers gzip Content-Encoding and valid NDJSON rows
  const batch = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    bot: `bot_${i}`,
    kind: "command",
    ok: 1,
    wall_ms: 15,
    at: "2026-11-24 12:00:00.000",
  }));
  await client.insert("bot_events", batch);
  const insertReq = fake.requests.at(-1)!;
  assert.equal(insertReq.compressed, true, "large insert batch must be gzip-compressed");
  assert.equal(insertReq.headers["content-encoding"], "gzip");
  assert.equal(insertReq.searchParams.query, "INSERT INTO bot_events FORMAT JSONEachRow");
  assert.equal(fake.inserted.bot_events!.length, 10);

  // HTTP 500 surfaces ClickHouseError with exception code
  failNextWith = { status: 500, code: "60", body: "Code: 60. DB::Exception: Table does not exist" };
  await assert.rejects(
    client.exec("SELECT 1"),
    (error: unknown) => error instanceof ClickHouseError && error.status === 500 && error.code === "60",
  );

  // Timeout aborts cleanly without hanging
  delayNextMs = 400;
  await assert.rejects(
    client.exec("SELECT sleep(1)", undefined, { timeoutMs: 60 }),
    (error: unknown) => error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"),
  );

  // Env helper
  assert.equal(clickhouseConfigFromEnv({}), undefined);
  assert.deepEqual(
    clickhouseConfigFromEnv({
      CLICKHOUSE_URL: "http://clickhouse.camel-bots.internal:8123",
      CLICKHOUSE_DATABASE: "analytics_db",
      CLICKHOUSE_USER: "writer",
      CLICKHOUSE_PASSWORD: "secret",
    }),
    {
      url: "http://clickhouse.camel-bots.internal:8123",
      database: "analytics_db",
      user: "writer",
      password: "secret",
    },
  );
});

test("ensureClickHouseSchema issues idempotent DDL for database, base tables, and all 6 rollup materialized views", async t => {
  const fake = await startFakeClickHouse();
  t.after(() => fake.close());

  const client = new ClickHouseClient({ url: fake.url, database: "camel_bots" });
  await ensureClickHouseSchema(client);

  assert.equal(fake.requests[0]!.body, "CREATE DATABASE IF NOT EXISTS camel_bots");
  assert.equal(fake.requests[0]!.searchParams.database, undefined, "CREATE DATABASE must omit database query param");

  const ddlBodies = fake.requests.slice(1).map(r => r.body);
  const expectedSnippets = [
    "CREATE TABLE IF NOT EXISTS bot_events",
    "CREATE TABLE IF NOT EXISTS ops_events",
    "CREATE TABLE IF NOT EXISTS bot_logs",
    "CREATE TABLE IF NOT EXISTS voice_turns",
    "CREATE TABLE IF NOT EXISTS ops_event_hours",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS mv_ops_event_hours TO ops_event_hours",
    "CREATE TABLE IF NOT EXISTS ops_event_days",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS mv_ops_event_days TO ops_event_days",
    "CREATE TABLE IF NOT EXISTS ops_event_kind_hours",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS mv_ops_event_kind_hours TO ops_event_kind_hours",
    "CREATE TABLE IF NOT EXISTS ops_event_kind_days",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS mv_ops_event_kind_days TO ops_event_kind_days",
    "CREATE TABLE IF NOT EXISTS ops_event_people",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS mv_ops_event_people TO ops_event_people",
    "CREATE TABLE IF NOT EXISTS bot_last_event",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS mv_bot_last_event TO bot_last_event",
  ];
  for (const snippet of expectedSnippets) {
    assert.ok(ddlBodies.some(sql => sql.includes(snippet)), `missing DDL statement: ${snippet}`);
  }
  const botEventsDdl = ddlBodies.find(sql => sql.includes("CREATE TABLE IF NOT EXISTS bot_events"))!;
  for (const col of ["wall_ms Int32", "cpu_ms Nullable(Int32)", "acted Nullable(UInt8)", "worked Nullable(UInt8)", "user_chose Nullable(UInt8)", "PARTITION BY toYYYYMM(at)", "ORDER BY (bot, at, kind, id)", "TTL toDateTime(at) + INTERVAL 180 DAY"]) {
    assert.ok(botEventsDdl.includes(col), `bot_events DDL missing ${col}`);
  }
  assert.ok(!ddlBodies.some(sql => sql.startsWith("INSERT INTO")), "empty bot_events must not run MV seed inserts");
});

test("ensureClickHouseSchema seeds empty ops_event_people and bot_last_event once when bot_events has rows", async t => {
  let seededLast = false;
  let seededPeople = false;
  const seedInserts: string[] = [];

  const fake = await startFakeClickHouse(async (req, res) => {
    const sql = req.body.trim();
    if (sql.startsWith("SELECT count() AS n FROM bot_last_event")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ n: seededLast ? "5" : "0" })}\n`);
      return true;
    }
    if (sql.startsWith("SELECT count() AS n FROM ops_event_people")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ n: seededPeople ? "12" : "0" })}\n`);
      return true;
    }
    if (sql.startsWith("SELECT 1 AS has_rows FROM bot_events")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ has_rows: 1 })}\n`);
      return true;
    }
    if (sql.startsWith("INSERT INTO bot_last_event")) {
      seededLast = true;
      seedInserts.push("bot_last_event");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("");
      return true;
    }
    if (sql.startsWith("INSERT INTO ops_event_people")) {
      seededPeople = true;
      seedInserts.push("ops_event_people");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("");
      return true;
    }
    return false;
  });
  t.after(() => fake.close());

  const client = new ClickHouseClient({ url: fake.url, database: "camel_bots" });
  await ensureClickHouseSchema(client);
  assert.deepEqual(seedInserts, ["bot_last_event", "ops_event_people"]);

  // Second call sees non-zero counts and runs zero seed inserts or bot_events probes.
  const countBefore = fake.requests.length;
  await ensureClickHouseSchema(client);
  assert.deepEqual(seedInserts, ["bot_last_event", "ops_event_people"], "second call must not re-seed");
  const secondRunBodies = fake.requests.slice(countBefore).map(r => r.body);
  assert.ok(!secondRunBodies.some(sql => sql.includes("SELECT 1 AS has_rows FROM bot_events")), "second call must skip bot_events probes");
});

test("AnalyticsSink batches by size & interval, caps queue with drop-oldest, isolates 500/timeouts, and drains cleanly", async t => {
  let mode: "ok" | "fail500" | "slow" = "ok";
  const fake = await startFakeClickHouse(async (_req, res) => {
    if (mode === "fail500") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("simulated ClickHouse outage");
      return true;
    }
    if (mode === "slow") {
      await new Promise(resolve => setTimeout(resolve, 300));
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("");
      return true;
    }
    return false;
  });
  t.after(() => fake.close());

  const logs: string[] = [];
  const client = new ClickHouseClient({ url: fake.url, timeoutMs: 100 });
  const sink = new AnalyticsSink({
    client,
    batchSize: 3,
    flushIntervalMs: 80,
    maxQueuePerTable: 5,
    drainTimeoutMs: 2_000,
    logger: { error: line => logs.push(line) },
  });
  t.after(() => sink.stop());

  // 1. Flush-on-size: 3 rows trigger an immediate flush.
  for (let i = 1; i <= 3; i++) {
    sink.recordOpsEvent({ id: i, kind: "node_started", subject: null, detail: { i }, node: "n1", at: new Date() });
  }
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(fake.inserted.ops_events!.length, 3);

  // 2. Flush-on-interval: 2 rows (< batchSize) flush on the interval tick.
  sink.recordBotLog({ id: 10, bot: "b1", event_id: 1, level: "info", message: "hello", at: new Date() });
  sink.recordBotLog({ id: 11, bot: "b1", event_id: 1, level: "warn", message: "world", at: new Date() });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(fake.inserted.bot_logs!.length, 2);

  // 3. Outage isolation (HTTP 500): logs clickhouse_flush_failed, never throws.
  mode = "fail500";
  sink.recordVoiceTurn({
    id: "turn:1",
    bot: "b1",
    session: "sess1",
    speech_end_at: new Date(),
    asked_at: new Date(),
    first_audio_at: new Date(),
  });
  await sink.flushTable("voice_turns");
  assert.ok(logs.some(line => line.includes("clickhouse_flush_failed") && line.includes("voice_turns")));
  assert.equal(sink.stats().failed, 1);

  // 4. Timeout isolation: slow ClickHouse times out at 100ms, logs clickhouse_flush_failed, never throws.
  mode = "slow";
  sink.recordVoiceTurn({
    id: "turn:2",
    bot: "b1",
    session: "sess1",
    speech_end_at: new Date(),
    asked_at: new Date(),
    first_audio_at: null,
  });
  await sink.flushTable("voice_turns");
  assert.equal(sink.stats().failed, 2);

  // 5. Queue overflow cap: pause flushing via high batchSize on a separate sink to test drop-oldest deterministically.
  const dropLogs: string[] = [];
  const capped = new AnalyticsSink({
    client,
    batchSize: 100,
    flushIntervalMs: 60_000,
    maxQueuePerTable: 5,
    logger: { error: line => dropLogs.push(line) },
  });
  mode = "ok";
  for (let i = 1; i <= 8; i++) {
    capped.recordOpsEvent({ id: i, kind: "http_5xx", subject: null, detail: { i }, node: "n1", at: new Date() });
  }
  assert.equal(capped.stats().dropped, 3);
  assert.equal(capped.stats().queued.ops_events, 5);
  assert.ok(dropLogs.some(line => line.includes("clickhouse_queue_dropped")));

  // 6. Graceful drain flushes the 5 newest rows (ids 4..8).
  await capped.drain();
  const drainedIds = fake.inserted.ops_events!.slice(-5).map(r => r.id);
  assert.deepEqual(drainedIds, [4, 5, 6, 7, 8]);
});

test("Dual-write integration with opsEvent(), Dispatcher.record(), and resumable backfill/verify", async t => {
  const { pool } = await testDatabase();
  const db = pool();

  let failCh = false;
  const fake = await startFakeClickHouse(async (req, res) => {
    if (failCh) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("down");
      return true;
    }
    const body = req.body.trim();
    // Watermark queries for backfillTable()
    const maxMatch = /^SELECT max\(id\) AS max_id FROM ([a-z_]+)/i.exec(body);
    if (maxMatch) {
      const table = maxMatch[1]!;
      const rows = fake.inserted[table] ?? [];
      const maxId = rows.reduce((max, row) => Math.max(max, Number(row.id ?? 0)), 0);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ max_id: maxId })}\n`);
      return true;
    }
    if (body.includes("FROM voice_turns ORDER BY asked_at DESC")) {
      const rows = [...(fake.inserted.voice_turns ?? [])].sort((a, b) =>
        String(b.asked_at).localeCompare(String(a.asked_at)) || String(b.id).localeCompare(String(a.id)),
      );
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(rows[0] ? `${JSON.stringify({ asked_at: rows[0].asked_at, id: rows[0].id })}\n` : "");
      return true;
    }
    // Verify aggregation query
    const verifyMatch = /FROM ([a-z_]+) FINAL/i.exec(body);
    if (verifyMatch) {
      const table = verifyMatch[1]!;
      const tsCol = table === "voice_turns" ? "asked_at" : "at";
      const deduped = new Map<string, Record<string, unknown>>();
      for (const row of fake.inserted[table] ?? []) deduped.set(String(row.id), row);
      const byDay = new Map<string, { n: number; min: string; max: string }>();
      for (const row of deduped.values()) {
        const ts = String(row[tsCol]);
        const day = ts.slice(0, 10);
        const cur = byDay.get(day);
        if (!cur) byDay.set(day, { n: 1, min: ts, max: ts });
        else {
          cur.n++;
          if (ts < cur.min) cur.min = ts;
          if (ts > cur.max) cur.max = ts;
        }
      }
      const lines = [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0]))
        .map(([day, info]) => JSON.stringify({ day, n: info.n, min_at: info.min, max_at: info.max }));
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(lines.length ? `${lines.join("\n")}\n` : "");
      return true;
    }
    return false;
  });
  t.after(() => fake.close());

  const client = new ClickHouseClient({ url: fake.url, timeoutMs: 2_000 });
  const sinkLogs: string[] = [];
  const sink = new AnalyticsSink({
    client,
    batchSize: 50,
    flushIntervalMs: 60_000,
    logger: { error: line => sinkLogs.push(line) },
  });
  registerOpsAnalyticsSink(db, sink);
  t.after(() => {
    registerOpsAnalyticsSink(db, null);
    sink.stop();
  });

  // 1. opsEvent() writes to PG and dual-writes to ClickHouse with matching PG id.
  await opsEvent(db, "node_started", "n-test", { version: "1.0.0" }, "n-test");
  await sink.flushAll();
  const { rows: [pgOps] } = await db.query("select id, kind, subject, detail, node from ops_events where subject = 'n-test' order by id desc limit 1");
  assert.equal(fake.inserted.ops_events!.length, 1);
  assert.equal(fake.inserted.ops_events![0]!.id, Number(pgOps.id));
  assert.equal(fake.inserted.ops_events![0]!.kind, "node_started");
  assert.equal(fake.inserted.ops_events![0]!.node, "n-test");

  // 2. opsEvent() never fails or slows down when ClickHouse is returning 500.
  failCh = true;
  await opsEvent(db, "drain", "n-test", { ms: 42 }, "n-test");
  await sink.flushAll();
  assert.ok(sinkLogs.some(line => line.includes("clickhouse_flush_failed")));
  const { rows: pgOpsAll } = await db.query("select id from ops_events where subject = 'n-test'");
  assert.equal(pgOpsAll.length, 2, "Postgres write succeeded even while ClickHouse returned 500");
  failCh = false;

  // 3. Dispatcher.record() dual-writes bot_events and bot_logs.
  const dispatcher = new Dispatcher({ db, node: "n-test", analytics: sink } as unknown as ConstructorParameters<typeof Dispatcher>[0]);
  const record = (dispatcher as unknown as {
    record(version: unknown, event: unknown, outcome: unknown, acted: boolean, worked: boolean): Promise<void>;
  }).record.bind(dispatcher);
  await record(
    { bot: "b_ch_test", version: 3, script: "", manifest: {} },
    {
      kind: "command",
      bot: "b_ch_test",
      name: "ping",
      guild: "g1",
      channel: "c1",
      user: { id: "u1", name: "Alice", bot: false },
      options: {},
      at: Date.now(),
      interaction: { id: "i1", token: "tok" },
    },
    {
      ok: true,
      wallMs: 27,
      cpuMs: 5,
      logs: [{ level: "info", message: "pong!", at: Date.now() }],
    },
    true,
    false,
  );
  await sink.flushAll();
  assert.equal(fake.inserted.bot_events!.length, 1);
  assert.equal(fake.inserted.bot_events![0]!.bot, "b_ch_test");
  assert.equal(fake.inserted.bot_events![0]!.kind, "command");
  assert.equal(fake.inserted.bot_events![0]!.name, "ping");
  assert.equal(fake.inserted.bot_events![0]!.ok, 1);
  assert.equal(fake.inserted.bot_events![0]!.wall_ms, 27);
  assert.equal(fake.inserted.bot_events![0]!.acted, 1);
  assert.equal(fake.inserted.bot_events![0]!.worked, 0);
  assert.equal(fake.inserted.bot_logs!.length, 1);
  assert.equal(fake.inserted.bot_logs![0]!.message, "pong!");

  // 4. Resumable backfill catches up missed ops_events (id 2 from the simulated CH outage) and voice_turns, and verifyTable passes.
  await db.query(
    "insert into voice_turns (id, bot, session, speech_end_at, asked_at, first_audio_at) values ('vt-1', 'b_ch_test', 's1', now(), now(), now()), ('vt-2', 'b_ch_test', 's1', now() + interval '1 second', now() + interval '1 second', null)",
  );
  const opsRes = await backfillTable(db, client, "ops_events", { batch: 1, delayMs: 0 });
  assert.equal(opsRes.copied, 1, "resumed from max(id) watermark and copied only the missed row");
  const opsResRerun = await backfillTable(db, client, "ops_events", { batch: 1, delayMs: 0 });
  assert.equal(opsResRerun.copied, 0, "rerun is idempotent with 0 rows copied");

  const vtRes = await backfillTable(db, client, "voice_turns", { batch: 1, delayMs: 0 });
  assert.equal(vtRes.copied, 2);
  const vtRerun = await backfillTable(db, client, "voice_turns", { batch: 1, delayMs: 0 });
  assert.equal(vtRerun.copied, 0);

  for (const table of ["bot_events", "ops_events", "bot_logs", "voice_turns"] as const) {
    const verification = await verifyTable(db, client, table, 30);
    assert.equal(verification.ok, true, `${table} verification should match PG vs ClickHouse`);
    assert.ok(verification.pgTotal >= 1);
    assert.equal(verification.chTotal, verification.pgTotal);
  }

  // CLI arg parser check
  const parsed = parseBackfillArgs(["--tables=bot_events,voice_turns", "--batch=2500", "--delay-ms=50", "--since=2026-01-01", "--verify"]);
  assert.deepEqual(parsed.tables, ["bot_events", "voice_turns"]);
  assert.equal(parsed.batch, 2500);
  assert.equal(parsed.delayMs, 50);
  assert.equal(parsed.since?.toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(parsed.verify, true);
});

test("ServerCommands and PreviewServerCommands never invoke Postgres nextval() and produce strictly monotonic revisions", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const queries: string[] = [];

  const wrapClient = (client: import("pg").PoolClient) => new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (sql: unknown, params?: unknown[]) => {
          if (typeof sql === "string") queries.push(sql);
          return target.query(sql as never, params as never);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const spyDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (sql: unknown, params?: unknown[]) => {
          if (typeof sql === "string") queries.push(sql);
          return target.query(sql as never, params as never);
        };
      }
      if (prop === "connect") {
        return async () => wrapClient(await target.connect());
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const BOT = "b_rev_test_000001";
  const GUILD = "100000000000000901";
  const USER = "200000000000000901";
  const directory = new PgBotDirectory(db);
  await directory.guildInstalled(GUILD, "RevTest");
  await db.query("insert into users (id, name) values ($1, 'Rev')", [USER]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [BOT, USER]);
  await directory.createBot({ id: BOT, name: "revbot" });
  await directory.bind(BOT, GUILD, []);

  queries.length = 0;
  const store = new ServerCommands(spyDb);
  const r1 = await store.replace(BOT, GUILD, USER, "commands", [{ name: "ping", description: "Ping" }]);
  const r2 = await store.replace(BOT, GUILD, USER, "commands", [{ name: "pong", description: "Pong" }]);
  assert.ok(r1.revision > 0 && r2.revision > r1.revision, "ServerCommands.replace must produce strictly monotonic revisions");

  const q1 = await store.queueRevision(null, GUILD);
  await queueServerCommandSync(spyDb, null, GUILD);
  const q2 = await store.queueRevision(null, GUILD);
  assert.ok(q1 !== null && q2 !== null && q2 > q1, "queueServerCommandSync must advance revision monotonically");

  await queueExistingServerCommands(spyDb, null, [GUILD]);
  const q3 = await store.queueRevision(null, GUILD);
  assert.ok(q3 !== null && q3 > q2, "queueExistingServerCommands must advance revision monotonically");

  await store.requeueChanged(null, GUILD, q1);
  const q4 = await store.queueRevision(null, GUILD);
  assert.ok(q4 !== null && q4 > q3, "requeueChanged must advance revision monotonically");

  const previews = new PreviewServerCommands(spyDb);
  const writePreview = previews.writer(BOT, 1, {});
  await writePreview(GUILD, "commands", [{ name: "hello", description: "Hello" }]);
  const p1 = (await previews.read(BOT, 1, GUILD)).revision;
  await writePreview(GUILD, "commands", [{ name: "bye", description: "Bye" }]);
  const p2 = (await previews.read(BOT, 1, GUILD)).revision;
  assert.ok(p1 > 0 && p2 > p1, "PreviewServerCommands.writer must produce strictly monotonic revisions");

  assert.ok(!queries.some(sql => /nextval\s*\(/i.test(sql)), "zero nextval() calls may be executed");

  // Static guard: verify zero active nextval() SQL calls remain anywhere in src/.
  const collectTsFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...collectTsFiles(full));
      else if (full.endsWith(".ts")) out.push(full);
    }
    return out;
  };
  const srcRoot = new URL("../src", import.meta.url).pathname;
  const activeNextvalHits: string[] = [];
  for (const file of collectTsFiles(srcRoot)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      if (/nextval\s*\(/i.test(line)) activeNextvalHits.push(`${file}:${idx + 1}: ${trimmed}`);
    });
  }
  assert.deepEqual(activeNextvalHits, [], `active nextval() calls found in src/: ${activeNextvalHits.join("; ")}`);
});
