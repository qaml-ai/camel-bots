import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AnalyticsSink,
  CfAnalyticsClient,
  cfAnalyticsConfigFromEnv,
  cfAnalyticsReadsEnabledFromEnv,
  isClickHouseReadsEnabled,
  readClickHouseBotFailures,
  readClickHouseBotUsage24h,
  readClickHouseBotsFailingWide,
  readClickHouseDailyEventStats,
  readClickHouseDigestEventCounts24h,
  readClickHouseErrorHandlers,
  readClickHouseEventDays,
  readClickHouseEventHours,
  readClickHouseEventKindDays,
  readClickHouseEventKindHours,
  readClickHouseMissingPermissions,
  readClickHouseOtherChannelActivity,
  readClickHouseRolling7d,
  readClickHouseSilentBotCandidates,
  readClickHouseWallCpuEvents,
  registerClickHouseReader,
  withClickHouseFallback,
} from "../src/analytics/index.ts";
import type { Db } from "../src/db.ts";

describe("Cloudflare Workers Analytics Engine client, sink & SQL reads", () => {
  it("parses env config and falls back ingestToken to WORKERD_AUTH_TOKEN", () => {
    const cfg = cfAnalyticsConfigFromEnv({
      CF_ANALYTICS_INGEST_URL: "https://camel-bots-workerd.example.workers.dev/v1/analytics/ingest",
      WORKERD_AUTH_TOKEN: "tok-shared",
      CF_ANALYTICS_ACCOUNT_ID: "acct-1",
      CF_ANALYTICS_API_TOKEN: "api-1",
    });
    assert.deepEqual(cfg, {
      ingestUrl: "https://camel-bots-workerd.example.workers.dev/v1/analytics/ingest",
      ingestToken: "tok-shared",
      accountId: "acct-1",
      apiToken: "api-1",
      dataset: "camel_bots_events",
    });
    assert.equal(cfAnalyticsReadsEnabledFromEnv({ CF_ANALYTICS_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CF_ANALYTICS_READS: "true" }), true);
    assert.equal(cfAnalyticsReadsEnabledFromEnv({ CF_ANALYTICS_ACCOUNT_ID: "a", CF_ANALYTICS_READS: "true" }), false);
  });

  it("chunks ingestBotEvents into <= 200-event batches and drains standalone CF AnalyticsSink", async () => {
    const batches: number[] = [];
    const authHeaders: Array<string | null> = [];
    const cf = new CfAnalyticsClient({
      ingestUrl: "https://worker.test/v1/analytics/ingest",
      ingestToken: "secret-tok",
      fetch: async (_url, init) => {
        const headers = new Headers(init?.headers);
        authHeaders.push(headers.get("authorization"));
        const body = JSON.parse(String(init?.body)) as { events: unknown[] };
        batches.push(body.events.length);
        return new Response(JSON.stringify({ ok: true, accepted: body.events.length }), { status: 200 });
      },
    });
    const sink = new AnalyticsSink({ cfClient: cf, flushIntervalMs: 60_000, batchSize: 500 });
    for (let i = 0; i < 205; i++) {
      sink.recordBotEvent({
        id: i + 1,
        bot: "bot-1",
        version: 1,
        kind: "command",
        name: "ping",
        guild: "g1",
        channel: "c1",
        user_id: "u1",
        ok: true,
        reason: null,
        wall_ms: 15,
        cpu_ms: 2,
        error: null,
        node: "n1",
        acted: true,
        worked: true,
        user_chose: null,
        at: new Date(),
      });
    }
    await sink.drain();
    assert.deepEqual(batches, [200, 5]);
    assert.ok(authHeaders.every(h => h === "Bearer secret-tok"));
    assert.equal(sink.stats().flushed, 205);
  });

  it("dispatches all 14 analytics reads through CfAnalyticsClient via withClickHouseFallback", async () => {
    const executedSql: string[] = [];
    const cf = new CfAnalyticsClient({
      accountId: "acct-test",
      apiToken: "tok-test",
      dataset: "camel_bots_events",
      fetch: async (_url, init) => {
        const sql = String(init?.body ?? "");
        executedSql.push(sql);
        if (sql.includes("blob8 AS error_kind")) {
          return new Response(JSON.stringify({
            data: [{ bot: "b1", kind: "command", reason_key: "code", error_kind: "TypeError: N", n: 4, last_at: "2026-11-25 21:00:00", example: "TypeError: 123" }],
          }));
        }
        if (sql.includes("COUNT(DISTINCT blob5)")) {
          return new Response(JSON.stringify({ data: [{ dy: "2026-11-25 00:00:00", people_reached: 12 }] }));
        }
        if (sql.includes("blob6 AS channel_id") && sql.includes("Missing Permissions")) {
          return new Response(JSON.stringify({ data: [{ bot: "b1", channel_id: "c1", n: 5 }] }));
        }
        if (sql.includes("blob4 IN ('wall', 'cpu')")) {
          return new Response(JSON.stringify({ data: [{ bot: "b1", reason_key: "wall", event_at: "2026-11-25 21:00:00" }] }));
        }
        if (sql.includes("GROUP BY usage")) {
          return new Response(JSON.stringify({ data: [{ usage: "used", n: 10 }, { usage: "failed", n: 2 }] }));
        }
        if (sql.includes("GROUP BY bot, usage")) {
          return new Response(JSON.stringify({ data: [{ bot: "b1", usage: "used", n: 7 }] }));
        }
        if (sql.includes("GROUP BY hr, bot, kind, usage")) {
          return new Response(JSON.stringify({ data: [{ hr: "2026-11-25 20:00:00", bot: "b1", kind: "command", usage: "used", n: 3 }] }));
        }
        if (sql.includes("GROUP BY dy, bot, kind, usage")) {
          return new Response(JSON.stringify({ data: [{ dy: "2026-11-25 00:00:00", bot: "b1", kind: "command", usage: "used", n: 3 }] }));
        }
        if (sql.includes("GROUP BY hr, bot, usage")) {
          return new Response(JSON.stringify({ data: [{ hr: "2026-11-25 20:00:00", bot: "b1", usage: "used", n: 3 }] }));
        }
        if (sql.includes("GROUP BY dy, bot, usage")) {
          return new Response(JSON.stringify({ data: [{ dy: "2026-11-25 00:00:00", bot: "b1", usage: "used", n: 3 }] }));
        }
        if (sql.includes("GROUP BY bot, uid")) {
          return new Response(JSON.stringify({ data: [{ bot: "b1", uid: "u1" }] }));
        }
        if (sql.includes("GROUP BY bot, err, reason")) {
          return new Response(JSON.stringify({ data: [{ bot: "b1", err: "boom", reason: "host", n: 8, last_at: "2026-11-25 21:00:00" }] }));
        }
        if (sql.includes("MAX(timestamp) AS last_at") && sql.includes("GROUP BY bot")) {
          return new Response(JSON.stringify({ data: [{ bot: "b1", last_at: "2026-11-25 21:00:00" }] }));
        }
        if (sql.includes("blob6 AS channel_id")) {
          return new Response(JSON.stringify({ data: [{ bot: "b1", channel_id: "c1", max_at: "2026-11-25 21:00:00" }] }));
        }
        if (sql.includes("example_err")) {
          return new Response(JSON.stringify({ data: [{ bot: "b1", n: 10, failed: 8, host: 2, example_err: "boom", example_reason: "code" }] }));
        }
        if (sql.includes("noncode")) {
          return new Response(JSON.stringify({ data: [{ bot: "b1", n: 10, failed: 8, noncode: 2 }] }));
        }
        return new Response(JSON.stringify({ data: [] }));
      },
    });

    const fakeDb = {
      query: async () => ({ rows: [{ bot: "b1", name: "Bot One" }] }),
    } as unknown as Db;

    registerClickHouseReader(fakeDb, { readsEnabled: false, cfClient: cf, cfReadsEnabled: true });
    try {
      assert.equal(isClickHouseReadsEnabled(fakeDb), true);

      const errs = await withClickHouseFallback(
        fakeDb,
        "errors",
        c => readClickHouseErrorHandlers(c, fakeDb, { seconds: 3600, text: (v, n) => String(v).slice(0, n) }),
        async () => { throw new Error("should not hit pg"); },
      );
      assert.equal(errs.length, 1);
      assert.equal(errs[0]!.name, "Bot One");
      assert.equal(errs[0]!.count, 4);

      const hours = await readClickHouseEventHours(cf, { since: new Date("2026-11-25T00:00:00Z") });
      assert.equal(hours[0]!.n, 3);

      const days = await readClickHouseEventDays(cf, { fromDay: "2026-11-25" });
      assert.equal(days[0]!.n, 3);

      const kh = await readClickHouseEventKindHours(cf, { hours: 6 });
      assert.equal(kh[0]!.kind, "command");

      const kd = await readClickHouseEventKindDays(cf, { days: 7 });
      assert.equal(kd[0]!.kind, "command");

      const daily = await readClickHouseDailyEventStats(cf, { days: 2, memberRetentionDays: 30, teamBots: [] });
      assert.equal(daily.get("2026-11-25")?.events, 3);
      assert.equal(daily.get("2026-11-25")?.people_reached, 12);

      const rolling = await readClickHouseRolling7d(cf);
      assert.equal(rolling.counts.get("b1")?.events, 7);
      assert.equal(rolling.peopleByBot.get("b1")?.has("u1"), true);

      const u24 = await readClickHouseBotUsage24h(cf);
      assert.equal(u24.get("b1")?.n, 7);

      const silent = await readClickHouseSilentBotCandidates(cf, [{ bot: "b1", no_msg: false }], { perDay: 5, quietHours: 6, activeGapFactor: 2 });
      assert.deepEqual(silent, []);

      const chAct = await readClickHouseOtherChannelActivity(cf, ["c1"], new Date("2026-11-25T00:00:00Z"));
      assert.equal(chAct[0]!.channel, "c1");

      const fails = await readClickHouseBotFailures(cf, { windowMin: 15, failures: 3, rate: 0.5 });
      assert.equal(fails[0]!.failed, 8);

      const wide = await readClickHouseBotsFailingWide(cf, { windowMin: 15, baselineFromMin: 1440, baselineToMin: 60, botFailures: 3, rate: 0.5 });
      assert.equal(wide[0]!.example, "boom");

      const perms = await readClickHouseMissingPermissions(cf, { windowMin: 60, failures: 3 });
      assert.equal(perms[0]!.n, 5);

      const digest = await readClickHouseDigestEventCounts24h(cf);
      assert.equal(digest.events, 12);
      assert.equal(digest.used, 10);
      assert.equal(digest.failed, 2);

      const wc = await readClickHouseWallCpuEvents(cf, { windowMin: 60 });
      assert.equal(wc[0]!.reason, "wall");
      assert.ok(executedSql.length >= 16);
    } finally {
      registerClickHouseReader(fakeDb, null);
    }
  });
});
