import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  ClickHouseClient,
  ensureClickHouseSchema,
  readClickHouseDigestEventCounts24h,
  registerClickHouseReader,
  serializeBotEvent,
} from "../src/analytics/index.ts";
import {
  botFailures,
  botsFailingWide,
  classOf,
  digest,
  missingPermissions,
  payingPersonLimited,
  THRESHOLDS,
} from "../src/ops/watcher.ts";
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

function spyPgQueries(db: Db) {
  const queries: string[] = [];
  const spy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (sql: string, params?: unknown[]) => {
          queries.push(sql);
          return target.query(sql as never, params as never);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as Db;
  return { spy, queries };
}

test("botFailures() reads from ClickHouse (no FINAL), hydrates discord_bots, skips PG when empty, and falls back on error", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into discord_bots (bot, name, manifest) values ('b_bf_1', 'CodeBot', '{}'), ('b_bf_2', 'HostBot', '{}')");
  // Seed PG-only failures for fallback verification.
  await db.query(`
    insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at)
    select 'b_bf_1', 1, 'message', false, 'code', 'PG fallback error', 5, 'n1', now() - interval '1 minute'
    from generate_series(1, 5)
  `);

  let mode: "ok" | "empty" | "fail" = "ok";
  const mock = await startMockClickHouse((req, res) => {
    assert.ok(!/\bFINAL\b/i.test(req.body), `botFailures ClickHouse query must not use FINAL: ${req.body}`);
    if (mode === "fail") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("simulated ch 500");
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    if (mode === "empty") {
      res.end("");
      return;
    }
    res.end([
      JSON.stringify({ bot: "b_bf_1", n: "10", failed: "6", host: "1", example: "CH code failure" }),
      JSON.stringify({ bot: "b_bf_2", n: "6", failed: "5", host: "4", example: "CH host crash" }),
      JSON.stringify({ bot: "b_bf_unlisted", n: "5", failed: "5", host: "0", example: null }),
    ].join("\n") + "\n");
  });
  t.after(() => mock.close());

  const { spy, queries } = spyPgQueries(db);
  const fallbackLogs: string[] = [];
  const client = new ClickHouseClient({ url: mock.url, timeoutMs: 2_000 });
  registerClickHouseReader(spy, {
    client,
    readsEnabled: true,
    logger: { error: line => fallbackLogs.push(line) },
  });
  t.after(() => registerClickHouseReader(spy, null));

  // 1. Happy path: reads CH, hydrates discord_bots only, zero PG bot_events queries.
  const findings = await botFailures(spy);
  assert.equal(findings.length, 3);
  const byKey = new Map(findings.map(f => [f.key, f]));
  assert.equal(byKey.get("bot_failures:b_bf_1")?.summary, "@CodeBot: 6 of 10 events failed in 15 min");
  assert.equal(classOf(byKey.get("bot_failures:b_bf_1")!), "user_fault");
  assert.equal(byKey.get("bot_failures:b_bf_1")?.detail?.example, "CH code failure");

  assert.equal(byKey.get("bot_failures:b_bf_2")?.summary, "@HostBot: 5 of 6 events failed in 15 min (the runtime's failures, not the handler's)");
  assert.equal(classOf(byKey.get("bot_failures:b_bf_2")!), "platform_fault");
  assert.equal(byKey.get("bot_failures:b_bf_2")?.detail?.host, 4);

  assert.equal(byKey.get("bot_failures:b_bf_unlisted")?.summary, "@b_bf_unlisted: 5 of 5 events failed in 15 min");
  assert.equal(byKey.get("bot_failures:b_bf_unlisted")?.detail?.example, null);

  assert.equal(queries.filter(q => /\bbot_events\b/.test(q)).length, 0, "must not query PG bot_events when CH succeeds");
  assert.equal(queries.length, 1, "only 1 PG hydration query on discord_bots");
  assert.equal(fallbackLogs.length, 0);

  // 2. Empty CH result -> zero PG queries.
  queries.length = 0;
  mode = "empty";
  assert.deepEqual(await botFailures(spy), []);
  assert.deepEqual(queries, [], "0 PG queries when CH returns 0 failing bots");

  // 3. CH 500 -> logs fallback and returns PG data.
  mode = "fail";
  const pgFindings = await botFailures(spy);
  assert.equal(pgFindings.length, 1);
  assert.equal(pgFindings[0]!.detail?.example, "PG fallback error");
  assert.equal(fallbackLogs.length, 1);
  assert.equal(JSON.parse(fallbackLogs[0]!).type, "clickhouse_read_fallback");
  assert.equal(JSON.parse(fallbackLogs[0]!).query, "bot_failures");
});

test("botsFailingWide() uses two-step CH query (no FINAL), excludes chronic baseline bots, skips Step 2 when empty, and falls back on error", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('u_w1', 'U1'), ('u_w2', 'U2'), ('u_w3', 'U3')");
  await db.query("insert into discord_bots (bot, name, manifest) values ('bw1', 'Alpha', '{}'), ('bw2', 'Beta', '{}'), ('bw3', 'Gamma', '{}'), ('bw_chronic', 'Old', '{}')");
  await db.query("insert into app_bots (bot, owner) values ('bw1', 'u_w1'), ('bw2', 'u_w2'), ('bw3', 'u_w3'), ('bw_chronic', 'u_w3')");
  // Seed PG-only outage for fallback verification.
  for (const bot of ["bw1", "bw2", "bw3"]) {
    await db.query(`
      insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at)
      select $1, 1, 'message', false, 'code', 'PG wide outage 503', 5, 'n1', now() - interval '1 minute'
      from generate_series(1, 3)
    `, [bot]);
  }

  let mode: "ok" | "empty" | "fail" = "ok";
  const mock = await startMockClickHouse((req, res) => {
    assert.ok(!/\bFINAL\b/i.test(req.body), `botsFailingWide ClickHouse query must not use FINAL: ${req.body}`);
    if (mode === "fail") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("ch error");
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    if (mode === "empty") {
      res.end("");
      return;
    }
    if (req.body.includes("fail_groups")) {
      // Step 1: recent window returns 4 bots (3 newly failing + 1 chronic).
      res.end([
        JSON.stringify({ bot: "bw_chronic", n: "5", failed: "5", noncode: "0", fail_groups: [["99", "CH shared error 502", "code", "5"]] }),
        JSON.stringify({ bot: "bw1", n: "5", failed: "4", noncode: "0", fail_groups: [["50", "CH shared error 502", "code", "3"], ["40", "own bug 1", "code", "1"]] }),
        JSON.stringify({ bot: "bw2", n: "4", failed: "3", noncode: "0", fail_groups: [["60", "CH shared error 502", "code", "2"], ["55", "own bug 2", "code", "1"]] }),
        JSON.stringify({ bot: "bw3", n: "3", failed: "2", noncode: "0", fail_groups: [["70", "CH shared error 502", "code", "2"]] }),
      ].join("\n") + "\n");
      return;
    }
    if (req.body.includes("baselineFromMin")) {
      assert.equal(req.searchParams.param_bots, "['bw_chronic','bw1','bw2','bw3']");
      // Step 2: only bw_chronic was failing over the baseline.
      res.end(`${JSON.stringify({ bot: "bw_chronic" })}\n`);
      return;
    }
    res.writeHead(404);
    res.end("unexpected query");
  });
  t.after(() => mock.close());

  const { spy, queries } = spyPgQueries(db);
  const fallbackLogs: string[] = [];
  const client = new ClickHouseClient({ url: mock.url, timeoutMs: 2_000 });
  registerClickHouseReader(spy, {
    client,
    readsEnabled: true,
    logger: { error: line => fallbackLogs.push(line) },
  });
  t.after(() => registerClickHouseReader(spy, null));

  // 1. Happy path: chronic bot excluded, 3 newly failing bots hydrated from PG (zero PG bot_events scans).
  const findings = await botsFailingWide(spy);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.key, "bots_failing_wide");
  assert.equal(findings[0]!.summary, "3 bots of 3 owners failing at once: 9 failed events in 15 min (top: @Alpha)");
  assert.equal(findings[0]!.detail?.signature, "ch shared error <n>");
  assert.deepEqual(
    (findings[0]!.detail?.top as Array<{ bot: string; failed: number }>).map(r => [r.bot, r.failed]),
    [["bw1", 4], ["bw2", 3], ["bw3", 2]],
  );
  assert.equal(queries.filter(q => /\bbot_events\b/.test(q)).length, 0);
  assert.equal(queries.length, 1, "single PG metadata hydration query");
  assert.equal(fallbackLogs.length, 0);

  // 2. Empty Step 1 skips Step 2 baseline query AND skips PG hydration completely.
  mode = "empty";
  queries.length = 0;
  const reqBefore = mock.requests.length;
  assert.deepEqual(await botsFailingWide(spy), []);
  assert.equal(mock.requests.length - reqBefore, 1, "only Step 1 runs when 0 bots fail recently");
  assert.deepEqual(queries, [], "0 PG queries when 0 bots fail recently");

  // 3. CH failure logs fallback and returns PG outage.
  mode = "fail";
  const pgFindings = await botsFailingWide(spy);
  assert.equal(pgFindings.length, 1);
  assert.equal(pgFindings[0]!.detail?.signature, "pg wide outage <n>");
  assert.equal(fallbackLogs.length, 1);
  assert.equal(JSON.parse(fallbackLogs[0]!).query, "bots_failing_wide");
});

test("missingPermissions() reads from ClickHouse (no FINAL), enforces discord_bots inner-join, and falls back on error", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into discord_bots (bot, name, manifest) values ('b_mp_1', 'Mochi', '{}')");
  await db.query(`
    insert into bot_events (bot, version, kind, ok, reason, error, channel, wall_ms, node, at)
    select 'b_mp_1', 1, 'message', false, 'code', 'Discord 403 (50013) Missing Permissions', 'ch_pg', 5, 'n1', now() - interval '1 minute'
    from generate_series(1, 3)
  `);

  let mode: "ok" | "empty" | "fail" = "ok";
  const mock = await startMockClickHouse((req, res) => {
    assert.ok(!/\bFINAL\b/i.test(req.body), `missingPermissions ClickHouse query must not use FINAL: ${req.body}`);
    if (mode === "fail") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("ch down");
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    if (mode === "empty") {
      res.end("");
      return;
    }
    res.end([
      JSON.stringify({ bot: "b_mp_1", n: "5", channel_ids: ["ch_a", "ch_b"] }),
      // Bot absent from discord_bots MUST be dropped (matching PG `join discord_bots` inner join).
      JSON.stringify({ bot: "b_mp_orphan", n: "9", channel_ids: ["ch_z"] }),
    ].join("\n") + "\n");
  });
  t.after(() => mock.close());

  const { spy, queries } = spyPgQueries(db);
  const fallbackLogs: string[] = [];
  const client = new ClickHouseClient({ url: mock.url, timeoutMs: 2_000 });
  registerClickHouseReader(spy, {
    client,
    readsEnabled: true,
    logger: { error: line => fallbackLogs.push(line) },
  });
  t.after(() => registerClickHouseReader(spy, null));

  const findings = await missingPermissions(spy);
  assert.equal(findings.length, 1, "orphan bot absent from discord_bots must be excluded");
  assert.equal(findings[0]!.key, "missing_permissions:b_mp_1");
  assert.equal(findings[0]!.summary, "@Mochi: 5 sends refused for Missing Permissions in 2 channels (in 60 min)");
  assert.deepEqual(findings[0]!.detail, { bot: "b_mp_1", refused: 5, channels: 2, channelIds: ["ch_a", "ch_b"] });
  assert.equal(queries.filter(q => /\bbot_events\b/.test(q)).length, 0);
  assert.equal(fallbackLogs.length, 0);

  mode = "empty";
  queries.length = 0;
  assert.deepEqual(await missingPermissions(spy), []);
  assert.deepEqual(queries, []);

  mode = "fail";
  const pgFindings = await missingPermissions(spy);
  assert.equal(pgFindings.length, 1);
  assert.deepEqual(pgFindings[0]!.detail, { bot: "b_mp_1", refused: 3, channels: 1, channelIds: ["ch_pg"] });
  assert.equal(fallbackLogs.length, 1);
  assert.equal(JSON.parse(fallbackLogs[0]!).query, "missing_permissions");
});

test("digest() 24h bot_events counts read from ClickHouse in 1 query (no FINAL) and fall back to PG on error", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query(`
    insert into bot_events (bot, version, kind, ok, wall_ms, node, acted, worked, at)
    values ('b_dig', 1, 'command', true, 5, 'n1', true, false, now() - interval '10 minutes')
  `);

  let failCh = false;
  const mock = await startMockClickHouse((req, res) => {
    assert.ok(!/\bFINAL\b/i.test(req.body), `digest ClickHouse query must not use FINAL: ${req.body}`);
    if (failCh) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("ch error");
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    if (req.body.includes("toIntervalHour(24)")) {
      res.end([
        JSON.stringify({ usage: "failed", n: "4" }),
        JSON.stringify({ usage: "used", n: "10" }),
        JSON.stringify({ usage: "quiet", n: "3" }),
        JSON.stringify({ usage: "ai", n: "5" }),
        JSON.stringify({ usage: "heard", n: "7" }),
        JSON.stringify({ usage: "untracked", n: "2" }),
      ].join("\n") + "\n");
      return;
    }
    // Q.errors() also queries ClickHouse when CLICKHOUSE_READS=true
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

  const chDigest = await digest(db);
  // events = 4 + (10 + 3) + 5 + 7 + 2 = 31; used = 10 + 3 = 13; failed = 4 (13%)
  assert.match(chDigest.text, /Bot events: 31, 4 failed \(13%\)\. Of the rest, used: 13 .*, 3 of them quietly .*; AI working: 5 .*; only heard: 7; not tracked yet: 2 /);
  assert.match(chDigest.subject, /13 used events/);
  assert.equal(fallbackLogs.length, 0);

  failCh = true;
  const pgDigest = await digest(db);
  assert.match(pgDigest.text, /Bot events: 1, 0 failed \(0%\)\. Of the rest, used: 1 .*, 0 of them quietly .*; AI working: 0 .*; only heard: 0; not tracked yet: 0 /);
  assert.ok(fallbackLogs.some(line => JSON.parse(line).query === "watcher_digest_events_24h"));
});

test("payingPersonLimited() reads wall/cpu events from ClickHouse (no FINAL), joins PG app_bots/purchases, and falls back on error", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('u_pay_1', 'Alice'), ('u_pay_2', 'Bob')");
  await db.query("insert into app_bots (bot, owner) values ('b_pay_1', 'u_pay_1'), ('b_pay_2', 'u_pay_2')");
  await db.query(`
    insert into credit_purchases (entitlement, owner, sku, product, type, credits, granted_at, test, deleted)
    values
      ('cp_1', 'u_pay_1', 'starter', 'starter', 8, 1000, now() - interval '1 hour', false, false),
      ('cp_2', 'u_pay_2', 'starter', 'starter', 8, 1000, now() - interval '1 minute', false, false)
  `);
  // Seed PG-only cpu hit for fallback verification.
  await db.query(`
    insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at)
    values ('b_pay_1', 1, 'message', false, 'cpu', 'PG cpu limit', 100, 'n1', now() - interval '2 minutes')
  `);

  let failCh = false;
  const mock = await startMockClickHouse((req, res) => {
    assert.ok(!/\bFINAL\b/i.test(req.body), `payingPersonLimited ClickHouse query must not use FINAL: ${req.body}`);
    if (failCh) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("ch error");
      return;
    }
    const fmt = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.end([
      JSON.stringify({ bot: "b_pay_1", reason_key: "wall", event_at: fmt(Date.now() - 60_000) }),
      JSON.stringify({ bot: "b_pay_1", reason_key: "wall", event_at: fmt(Date.now() - 30_000) }),
      // Before u_pay_2's purchase -> PG `where h.at >= p.since` must exclude it!
      JSON.stringify({ bot: "b_pay_2", reason_key: "cpu", event_at: fmt(Date.now() - 5 * 60_000) }),
    ].join("\n") + "\n");
  });
  t.after(() => mock.close());

  const { spy, queries } = spyPgQueries(db);
  const fallbackLogs: string[] = [];
  const client = new ClickHouseClient({ url: mock.url, timeoutMs: 2_000 });
  registerClickHouseReader(spy, {
    client,
    readsEnabled: true,
    logger: { error: line => fallbackLogs.push(line) },
  });
  t.after(() => registerClickHouseReader(spy, null));

  const chFindings = await payingPersonLimited(spy);
  assert.equal(chFindings.length, 1);
  assert.equal(chFindings[0]!.detail?.user, "u_pay_1");
  assert.equal(chFindings[0]!.detail?.signal, "wall");
  assert.equal(chFindings[0]!.hits, 2);
  assert.equal(queries.filter(q => /\bbot_events\b/.test(q)).length, 0, "must not query PG bot_events when CH succeeds");
  assert.equal(fallbackLogs.length, 0);

  failCh = true;
  const pgFindings = await payingPersonLimited(spy);
  assert.equal(pgFindings.length, 1);
  assert.equal(pgFindings[0]!.detail?.signal, "cpu");
  assert.equal(pgFindings[0]!.hits, 1);
  assert.equal(fallbackLogs.length, 1);
  assert.equal(JSON.parse(fallbackLogs[0]!).query, "paying_person_limited");
});

const LIVE_CH_URL = process.env.TEST_CLICKHOUSE_URL?.trim();

test("Live ClickHouse 24.8 + Postgres 17 exact parity & duplicate-invariance across all 5 watcher queries", { skip: !LIVE_CH_URL }, async t => {
  const { pool } = await testDatabase();
  const db = pool();
  const ch = new ClickHouseClient({
    url: LIVE_CH_URL!,
    database: `camel_bots_watcher_${Date.now()}`,
    user: process.env.TEST_CLICKHOUSE_USER ?? "default",
    password: process.env.TEST_CLICKHOUSE_PASSWORD ?? "",
    timeoutMs: 10_000,
  });
  await ensureClickHouseSchema(ch);
  t.after(async () => {
    await ch.exec(`DROP DATABASE IF EXISTS ${ch.database}`, undefined, { database: null }).catch(() => {});
  });

  // Assert no SQL sent to ClickHouse EVER contains FINAL.
  const executedSql: string[] = [];
  const origQuery = ch.query.bind(ch);
  ch.query = (async (sql: string, params?: unknown, options?: unknown) => {
    executedSql.push(sql);
    assert.ok(!/\bFINAL\b/i.test(sql), `Live ClickHouse query must never use FINAL:\n${sql}`);
    return origQuery(sql, params as never, options as never);
  }) as typeof ch.query;

  const now = new Date();
  const ago = (minutes: number, extraSec = 0) => new Date(now.getTime() - minutes * 60_000 - extraSec * 1000);

  // Seed users, bots, owners, and credit purchases.
  await db.query(`
    insert into users (id, name, last_seen_at) values
      ('u_1', 'Alice', now()),
      ('u_2', 'Bob', now()),
      ('u_3', 'Carol', now()),
      ('u_4', 'Dave', now()),
      ('u_free', 'Eve', now())
  `);
  await db.query(`
    insert into discord_bots (bot, name, manifest) values
      ('b_wide_1', 'WideOne', '{}'),
      ('b_wide_2', 'WideTwo', '{}'),
      ('b_wide_3', 'WideThree', '{}'),
      ('b_chronic', 'ChronicBot', '{}'),
      ('b_host', 'HostBot', '{}'),
      ('b_null_err', 'NullErrBot', '{}'),
      ('b_mp_ok', 'PermBot', '{}'),
      ('b_mp_nullch', 'NullChanPermBot', '{}'),
      ('b_pay_wall', 'PayWallBot', '{}'),
      ('b_pay_early', 'PayEarlyBot', '{}'),
      ('b_free_cpu', 'FreeCpuBot', '{}'),
      ('b_usage', 'UsageBot', '{}')
  `);
  // Note: 'b_unlisted' and 'b_mp_orphan' are intentionally NOT in discord_bots to verify LEFT JOIN vs INNER JOIN parity!
  await db.query(`
    insert into app_bots (bot, owner) values
      ('b_wide_1', 'u_1'),
      ('b_wide_2', 'u_2'),
      ('b_wide_3', 'u_3'),
      ('b_chronic', 'u_4'),
      ('b_host', 'u_1'),
      ('b_null_err', 'u_2'),
      ('b_pay_wall', 'u_1'),
      ('b_pay_early', 'u_2'),
      ('b_free_cpu', 'u_free')
  `);
  await db.query(`
    insert into credit_purchases (entitlement, owner, sku, product, type, credits, granted_at, test, deleted)
    values
      ('cp_live_1', 'u_1', 'starter', 'starter', 8, 1000, $1, false, false),
      ('cp_live_2', 'u_2', 'starter', 'starter', 8, 1000, $2, false, false)
  `, [ago(60), ago(2)]);
  // Also insert an ops_events builder_budget hit for u_2 after purchase so payingPersonLimited exercises both PG + CH branches.
  await db.query(
    "insert into ops_events (kind, subject, detail, at) values ('builder_budget', 'u_2', '{\"dailyUsd\": 5}', $1)",
    [ago(1)],
  );

  type SeedEvent = {
    bot: string;
    kind: string;
    ok: boolean;
    reason?: string | null;
    error?: string | null;
    channel?: string | null;
    acted?: boolean | null;
    worked?: boolean | null;
    at: Date;
  };

  const seeds: SeedEvent[] = [
    // --- botsFailingWide: 3 newly failing bots of 3 owners with distinct failed counts (5, 4, 3) ---
    // b_wide_1 (healthy in baseline, 5 failures now: 3 shared error, 2 secondary error with higher id -> tests top signature + latest example!)
    { bot: "b_wide_1", kind: "message", ok: true, acted: true, worked: false, at: ago(300) },
    { bot: "b_wide_1", kind: "message", ok: true, acted: true, worked: false, at: ago(200) },
    { bot: "b_wide_1", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_wide_1' req 111\nstack 1", at: ago(5, 30) },
    { bot: "b_wide_1", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_wide_1' req 222\nstack 2", at: ago(5, 20) },
    { bot: "b_wide_1", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_wide_1' req 333\nstack 3", at: ago(5, 10) },
    { bot: "b_wide_1", kind: "message", ok: false, reason: "code", error: "no such table: own_a", at: ago(4, 20) },
    { bot: "b_wide_1", kind: "message", ok: false, reason: "code", error: "no such table: own_a", at: ago(4, 10) },
    { bot: "b_wide_1", kind: "message", ok: true, acted: true, worked: false, at: ago(3) },

    // b_wide_2 (quiet in baseline, 4 failures now: 2 shared error (newer) + 2 secondary error (older) -> tie-break by last_id desc!)
    { bot: "b_wide_2", kind: "message", ok: false, reason: "code", error: "no such table: own_b", at: ago(6, 20) },
    { bot: "b_wide_2", kind: "message", ok: false, reason: "code", error: "no such table: own_b", at: ago(6, 10) },
    { bot: "b_wide_2", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_wide_2' req 444", at: ago(3, 20) },
    { bot: "b_wide_2", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_wide_2' req 555", at: ago(3, 10) },
    { bot: "b_wide_2", kind: "message", ok: true, acted: true, worked: false, at: ago(2) },

    // b_wide_3 (3 failures now: all shared error)
    { bot: "b_wide_3", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_wide_3' req 666", at: ago(4, 30) },
    { bot: "b_wide_3", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_wide_3' req 777", at: ago(4, 20) },
    { bot: "b_wide_3", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_wide_3' req 888", at: ago(4, 10) },

    // b_chronic (failing in baseline 24h..2h ago AND failing now with same error -> MUST be excluded from wide!)
    { bot: "b_chronic", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_chronic' req 1", at: ago(400) },
    { bot: "b_chronic", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_chronic' req 2", at: ago(300) },
    { bot: "b_chronic", kind: "message", ok: true, acted: true, worked: false, at: ago(250) },
    { bot: "b_chronic", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_chronic' req 901", at: ago(3, 20) },
    { bot: "b_chronic", kind: "message", ok: false, reason: "code", error: "Upstream 503 for 'b_chronic' req 902", at: ago(3, 10) },

    // --- botFailures: host-fault bot, unlisted bot, and null-error/null-reason latest failure ---
    // b_host: 6 failures (4 host, 2 code) + 1 ok -> platform_fault
    { bot: "b_host", kind: "message", ok: false, reason: "host", error: "isolate crashed 1", at: ago(5, 50) },
    { bot: "b_host", kind: "message", ok: false, reason: "host", error: "isolate crashed 2", at: ago(5, 40) },
    { bot: "b_host", kind: "message", ok: false, reason: "host", error: "isolate crashed 3", at: ago(5, 30) },
    { bot: "b_host", kind: "message", ok: false, reason: "host", error: null, at: ago(5, 20) }, // error=null -> example falls back to reason='host'!
    { bot: "b_host", kind: "message", ok: false, reason: "code", error: "handler err", at: ago(5, 35) },
    { bot: "b_host", kind: "message", ok: false, reason: "code", error: "handler err", at: ago(5, 32) },
    { bot: "b_host", kind: "message", ok: true, acted: true, worked: false, at: ago(5, 10) },

    // b_null_err: 5 failures where the LATEST failure has BOTH error=null and reason=null -> example MUST be null!
    { bot: "b_null_err", kind: "message", ok: false, reason: "code", error: "older error", at: ago(6, 50) },
    { bot: "b_null_err", kind: "message", ok: false, reason: "code", error: "older error", at: ago(6, 40) },
    { bot: "b_null_err", kind: "message", ok: false, reason: "code", error: "older error", at: ago(6, 30) },
    { bot: "b_null_err", kind: "message", ok: false, reason: "code", error: "older error", at: ago(6, 20) },
    { bot: "b_null_err", kind: "message", ok: false, reason: null, error: null, at: ago(2, 10) },

    // b_unlisted (not in discord_bots): 5 failures -> still included in botFailures (LEFT JOIN)
    { bot: "b_unlisted", kind: "message", ok: false, reason: "code", error: "unlisted failure", at: ago(4, 50) },
    { bot: "b_unlisted", kind: "message", ok: false, reason: "code", error: "unlisted failure", at: ago(4, 40) },
    { bot: "b_unlisted", kind: "message", ok: false, reason: "code", error: "unlisted failure", at: ago(4, 30) },
    { bot: "b_unlisted", kind: "message", ok: false, reason: "code", error: "unlisted failure", at: ago(4, 20) },
    { bot: "b_unlisted", kind: "message", ok: false, reason: "code", error: "unlisted failure", at: ago(4, 10) },

    // --- missingPermissions ---
    // b_mp_ok: 4 failures (2 channels + 1 null channel) -> included with channels=2, channelIds=['ch_1', 'ch_2']
    { bot: "b_mp_ok", kind: "message", ok: false, reason: "code", error: "Discord 403: (50013) Missing Permissions", channel: "ch_2", at: ago(30) },
    { bot: "b_mp_ok", kind: "message", ok: false, reason: "code", error: "Discord 403: (50013) Missing Permissions", channel: "ch_1", at: ago(25) },
    { bot: "b_mp_ok", kind: "message", ok: false, reason: "code", error: "Discord 403: (50013) Missing Permissions", channel: "ch_1", at: ago(20) },
    { bot: "b_mp_ok", kind: "message", ok: false, reason: "code", error: "Discord 403: (50013) Missing Permissions", channel: null, at: ago(18) },
    // b_mp_nullch: 3 failures all with channel=null -> included with channels=0, channelIds=[]
    { bot: "b_mp_nullch", kind: "message", ok: false, reason: "code", error: "(50013) Missing Permissions", channel: null, at: ago(22) },
    { bot: "b_mp_nullch", kind: "message", ok: false, reason: "code", error: "(50013) Missing Permissions", channel: null, at: ago(21) },
    { bot: "b_mp_nullch", kind: "message", ok: false, reason: "code", error: "(50013) Missing Permissions", channel: null, at: ago(20) },
    // b_mp_orphan (NOT in discord_bots): 4 failures -> MUST be excluded (INNER JOIN)!
    { bot: "b_mp_orphan", kind: "message", ok: false, reason: "code", error: "(50013) Missing Permissions", channel: "ch_9", at: ago(25) },
    { bot: "b_mp_orphan", kind: "message", ok: false, reason: "code", error: "(50013) Missing Permissions", channel: "ch_9", at: ago(24) },
    { bot: "b_mp_orphan", kind: "message", ok: false, reason: "code", error: "(50013) Missing Permissions", channel: "ch_9", at: ago(23) },
    { bot: "b_mp_orphan", kind: "message", ok: false, reason: "code", error: "(50013) Missing Permissions", channel: "ch_9", at: ago(22) },

    // --- payingPersonLimited ---
    // u_1 (bought 60m ago): 2 wall + 1 cpu within 15m -> included; 1 wall at 25m ago -> excluded
    { bot: "b_pay_wall", kind: "message", ok: false, reason: "wall", error: "wall time exceeded", at: ago(4) },
    { bot: "b_pay_wall", kind: "message", ok: false, reason: "wall", error: "wall time exceeded", at: ago(2) },
    { bot: "b_pay_wall", kind: "message", ok: false, reason: "cpu", error: "cpu time exceeded", at: ago(3) },
    { bot: "b_pay_wall", kind: "message", ok: false, reason: "wall", error: "old wall", at: ago(25) },
    // u_2 (bought 2m ago): wall hit 6m ago (BEFORE purchase) -> excluded!
    { bot: "b_pay_early", kind: "message", ok: false, reason: "wall", error: "pre-purchase wall", at: ago(6) },
    // u_free (never purchased): cpu hit 2m ago -> excluded!
    { bot: "b_free_cpu", kind: "message", ok: false, reason: "cpu", error: "free cpu", at: ago(2) },

    // --- digest() 24h USAGE_SQL coverage: every single bucket + >24h exclusion ---
    { bot: "b_usage", kind: "command", ok: true, acted: false, worked: false, at: ago(60) }, // used (command)
    { bot: "b_usage", kind: "interaction", ok: true, acted: null, worked: null, at: ago(61) }, // used (interaction)
    { bot: "b_usage", kind: "message", ok: true, acted: true, worked: false, at: ago(62) }, // used (acted=true)
    { bot: "b_usage", kind: "message", ok: true, acted: false, worked: true, at: ago(63) }, // quiet
    { bot: "b_usage", kind: "schedule", ok: true, acted: false, worked: true, at: ago(64) }, // quiet
    { bot: "b_usage", kind: "agent", ok: true, acted: null, worked: null, at: ago(65) }, // ai
    { bot: "b_usage", kind: "tool", ok: true, acted: true, worked: true, at: ago(66) }, // ai (takes precedence over acted)
    { bot: "b_usage", kind: "message", ok: true, acted: false, worked: false, at: ago(67) }, // heard
    { bot: "b_usage", kind: "message", ok: true, acted: false, worked: null, at: ago(68) }, // heard
    { bot: "b_usage", kind: "message", ok: true, acted: null, worked: null, at: ago(69) }, // untracked
    { bot: "b_usage", kind: "message", ok: true, acted: null, worked: true, at: ago(70) }, // untracked (acted is null!)
    // Outside 24h window -> must NOT be counted in digest 24h totals!
    { bot: "b_usage", kind: "command", ok: true, acted: true, worked: false, at: ago(25 * 60) },
    { bot: "b_usage", kind: "message", ok: false, reason: "code", error: "old failure", at: ago(26 * 60) },
  ];

  // Insert identically into PG and ClickHouse.
  const chRows: Array<Record<string, unknown>> = [];
  for (const s of seeds) {
    const { rows: [inserted] } = await db.query<{ id: string }>(
      `insert into bot_events (bot, version, kind, ok, reason, error, channel, wall_ms, node, acted, worked, at)
       values ($1, 1, $2, $3, $4, $5, $6, 10, 'n1', $7, $8, $9) returning id`,
      [s.bot, s.kind, s.ok, s.reason ?? null, s.error ?? null, s.channel ?? null, s.acted ?? null, s.worked ?? null, s.at],
    );
    chRows.push(serializeBotEvent({
      id: Number(inserted.id),
      bot: s.bot,
      version: 1,
      kind: s.kind,
      name: null,
      guild: null,
      channel: s.channel ?? null,
      user_id: null,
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

  const sortFindings = <T extends { key: string }>(list: T[]) => [...list].sort((a, b) => a.key.localeCompare(b.key));
  const digestOpts = { now, since: new Date(now.getTime() - 86_400_000) };

  // 1. Baseline Postgres results (CLICKHOUSE_READS off).
  const pgBotFailures = sortFindings(await botFailures(db));
  const pgWide = await botsFailingWide(db);
  const pgMissingPerm = sortFindings(await missingPermissions(db));
  const pgPaying = await payingPersonLimited(db);
  const pgDigest = await digest(db, digestOpts);

  // Sanity-check that our test fixture actually triggered meaningful non-empty findings on every check!
  assert.ok(pgBotFailures.length >= 4, `expected >=4 botFailures, got ${pgBotFailures.length}`);
  assert.equal(pgBotFailures.find(f => f.key === "bot_failures:b_host")?.class, "platform_fault");
  assert.equal(pgBotFailures.find(f => f.key === "bot_failures:b_null_err")?.detail?.example, null);
  assert.ok(pgBotFailures.some(f => f.key === "bot_failures:b_unlisted"));

  assert.equal(pgWide.length, 1);
  assert.equal(pgWide[0]!.detail?.bots, 3, "b_chronic must be excluded by baseline");
  assert.equal(pgWide[0]!.detail?.signature, "upstream <n> for <name> req <n>");
  assert.deepEqual(
    (pgWide[0]!.detail?.top as Array<{ bot: string }>).map(r => r.bot),
    ["b_wide_1", "b_wide_2", "b_wide_3"],
  );

  assert.equal(pgMissingPerm.length, 2, "b_mp_orphan must be excluded by discord_bots inner join");
  assert.deepEqual(pgMissingPerm.find(f => f.key === "missing_permissions:b_mp_ok")?.detail?.channelIds, ["ch_1", "ch_2"]);
  assert.deepEqual(pgMissingPerm.find(f => f.key === "missing_permissions:b_mp_nullch")?.detail?.channelIds, []);

  assert.equal(pgPaying.length, 3, "u_1 wall (2) + u_1 cpu (1) + u_2 builder_budget (1)");
  assert.deepEqual(
    pgPaying.map(f => [f.detail?.user, f.detail?.signal, f.hits]),
    [["u_1", "cpu", 1], ["u_1", "wall", 2], ["u_2", "builder_budget", 1]],
  );

  // 2. Enable ClickHouse reads and assert exact 1-to-1 parity with Postgres.
  const fallbackLogs: string[] = [];
  registerClickHouseReader(db, {
    client: ch,
    readsEnabled: true,
    logger: { error: line => fallbackLogs.push(line) },
  });
  t.after(() => registerClickHouseReader(db, null));

  const chBotFailures = sortFindings(await botFailures(db));
  const chWide = await botsFailingWide(db);
  const chMissingPerm = sortFindings(await missingPermissions(db));
  const chPaying = await payingPersonLimited(db);
  const chDigest = await digest(db, digestOpts);
  const chCounts24h = await readClickHouseDigestEventCounts24h(ch);

  assert.deepEqual(fallbackLogs, [], "zero ClickHouse fallbacks allowed");
  assert.deepEqual(chBotFailures, pgBotFailures, "botFailures() parity");
  assert.deepEqual(chWide, pgWide, "botsFailingWide() parity");
  assert.deepEqual(chMissingPerm, pgMissingPerm, "missingPermissions() parity");
  assert.deepEqual(chPaying, pgPaying, "payingPersonLimited() parity");
  assert.deepEqual(chDigest, pgDigest, "digest() exact parity (subject + text)");

  // 3. Insert DUPLICATE copies (2x additional copies -> 3x total rows!) of EVERY event into ClickHouse bot_events
  // WITHOUT running OPTIMIZE TABLE, and verify 100% duplicate-invariance across ALL 5 checks!
  await ch.insert("bot_events", chRows);
  await ch.insert("bot_events", chRows);

  const dupBotFailures = sortFindings(await botFailures(db));
  const dupWide = await botsFailingWide(db);
  const dupMissingPerm = sortFindings(await missingPermissions(db));
  const dupPaying = await payingPersonLimited(db);
  const dupDigest = await digest(db, digestOpts);
  const dupCounts24h = await readClickHouseDigestEventCounts24h(ch);

  assert.deepEqual(fallbackLogs, [], "zero ClickHouse fallbacks with duplicate rows");
  assert.deepEqual(dupBotFailures, pgBotFailures, "botFailures() duplicate-invariance");
  assert.deepEqual(dupWide, pgWide, "botsFailingWide() duplicate-invariance");
  assert.deepEqual(dupMissingPerm, pgMissingPerm, "missingPermissions() duplicate-invariance");
  assert.deepEqual(dupPaying, pgPaying, "payingPersonLimited() duplicate-invariance");
  assert.deepEqual(dupDigest, pgDigest, "digest() duplicate-invariance");
  assert.deepEqual(dupCounts24h, chCounts24h, "readClickHouseDigestEventCounts24h() duplicate-invariance");
  assert.ok(chCounts24h.used > chCounts24h.quiet && chCounts24h.quiet === 2 && chCounts24h.ai === 2 && chCounts24h.heard === 2 && chCounts24h.untracked === 2);

  // 4. Verify non-code wide outage scenario (null reason is NOT noncode; host/wall/cpu ARE noncode).
  await db.query("delete from bot_events");
  await ch.exec("TRUNCATE TABLE bot_events");
  const nonCodeSeeds: SeedEvent[] = [
    // 3 bots of 3 owners with mostly non-code failures and different error messages.
    { bot: "b_wide_1", kind: "message", ok: false, reason: "host", error: "Storage unavailable", at: ago(3, 30) },
    { bot: "b_wide_1", kind: "message", ok: false, reason: "host", error: "Storage unavailable", at: ago(3, 20) },
    { bot: "b_wide_1", kind: "message", ok: false, reason: "code", error: "own err 1", at: ago(3, 10) },
    { bot: "b_wide_2", kind: "message", ok: false, reason: "wall", error: "Time limit exceeded", at: ago(3, 30) },
    { bot: "b_wide_2", kind: "message", ok: false, reason: "wall", error: "Time limit exceeded", at: ago(3, 20) },
    { bot: "b_wide_2", kind: "message", ok: false, reason: "code", error: "own err 2", at: ago(3, 10) },
    { bot: "b_wide_3", kind: "message", ok: false, reason: "cpu", error: "CPU limit exceeded", at: ago(3, 30) },
    { bot: "b_wide_3", kind: "message", ok: false, reason: "cpu", error: "CPU limit exceeded", at: ago(3, 20) },
    { bot: "b_wide_3", kind: "message", ok: false, reason: "code", error: "own err 3", at: ago(3, 10) },
    // b_chronic: 3 failures with reason=null -> MUST NOT count as noncode!
    { bot: "b_chronic", kind: "message", ok: false, reason: null, error: "mystery 1", at: ago(3, 30) },
    { bot: "b_chronic", kind: "message", ok: false, reason: null, error: "mystery 2", at: ago(3, 20) },
    { bot: "b_chronic", kind: "message", ok: false, reason: null, error: "mystery 3", at: ago(3, 10) },
  ];
  const nonCodeChRows: Array<Record<string, unknown>> = [];
  for (const s of nonCodeSeeds) {
    const { rows: [inserted] } = await db.query<{ id: string }>(
      `insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at)
       values ($1, 1, $2, $3, $4, $5, 10, 'n1', $6) returning id`,
      [s.bot, s.kind, s.ok, s.reason ?? null, s.error ?? null, s.at],
    );
    nonCodeChRows.push(serializeBotEvent({
      id: Number(inserted.id),
      bot: s.bot,
      version: 1,
      kind: s.kind,
      name: null,
      guild: null,
      channel: null,
      user_id: null,
      user_name: null,
      ok: s.ok,
      reason: s.reason ?? null,
      wall_ms: 10,
      cpu_ms: null,
      error: s.error ?? null,
      node: "n1",
      acted: null,
      worked: null,
      user_chose: null,
      at: s.at,
    }));
  }
  // Insert with duplicates right away!
  await ch.insert("bot_events", [...nonCodeChRows, ...nonCodeChRows]);

  registerClickHouseReader(db, null);
  const pgNonCodeWide = await botsFailingWide(db);
  const nonCodeFallbackLogs: string[] = [];
  registerClickHouseReader(db, {
    client: ch,
    readsEnabled: true,
    logger: { error: line => nonCodeFallbackLogs.push(line) },
  });
  const chNonCodeWide = await botsFailingWide(db);

  assert.equal(pgNonCodeWide.length, 1);
  assert.equal(pgNonCodeWide[0]!.detail?.signature, "non-code failures");
  assert.equal(pgNonCodeWide[0]!.detail?.bots, 3, "null-reason bot must not be counted as noncode");
  assert.equal(chNonCodeWide.length, 1);
  assert.equal(chNonCodeWide[0]!.detail?.signature, "non-code failures");
  assert.equal(chNonCodeWide[0]!.detail?.bots, 3);
  assert.equal(chNonCodeWide[0]!.detail?.failed, pgNonCodeWide[0]!.detail?.failed);
  assert.deepEqual(
    (chNonCodeWide[0]!.detail?.top as Array<{ bot: string }>).map(r => r.bot).sort(),
    (pgNonCodeWide[0]!.detail?.top as Array<{ bot: string }>).map(r => r.bot).sort(),
  );
  assert.deepEqual(nonCodeFallbackLogs, []);
  assert.ok(executedSql.length >= 10, `expected >=10 ClickHouse queries executed, got ${executedSql.length}`);
  assert.ok(THRESHOLDS.platformWide.windowMin === 15);
});
