import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  ClickHouseClient,
  ensureClickHouseSchema,
  serializeBotEvent,
  serializeVoiceTurn,
} from "../src/analytics/index.ts";
import { backfillTable, parseBackfillArgs, verifyTable } from "../scripts/backfill-clickhouse.ts";
import { testDatabase } from "./storage-helpers.ts";

async function startStatefulFakeClickHouse() {
  const tables: Record<string, Array<Record<string, unknown>>> = {
    bot_events: [],
    ops_events: [],
    bot_logs: [],
    voice_turns: [],
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const raw = Buffer.concat(chunks);
    const body = req.headers["content-encoding"] === "gzip" && raw.byteLength > 0
      ? gunzipSync(raw).toString("utf8")
      : raw.toString("utf8");
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const query = parsedUrl.searchParams.get("query") ?? body;

    if (parsedUrl.pathname === "/ping") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("Ok.\n");
      return;
    }

    const insertMatch = /^INSERT INTO\s+([a-zA-Z0-9_]+)\s+FORMAT JSONEachRow$/i.exec(query.trim());
    if (insertMatch) {
      const table = insertMatch[1]!;
      tables[table] ??= [];
      for (const line of body.split("\n").filter(Boolean)) {
        tables[table]!.push(JSON.parse(line) as Record<string, unknown>);
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("");
      return;
    }

    const sql = body.trim();
    const maxMatch = /^SELECT max\(id\) AS max_id FROM ([a-z_]+)/i.exec(sql);
    if (maxMatch) {
      const rows = tables[maxMatch[1]!] ?? [];
      const maxId = rows.reduce((max, row) => Math.max(max, Number(row.id ?? 0)), 0);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ max_id: maxId })}\n`);
      return;
    }

    const minMatch = /^SELECT count\(\) AS n, min\(id\) AS min_id FROM ([a-z_]+)/i.exec(sql);
    if (minMatch) {
      const rows = tables[minMatch[1]!] ?? [];
      const minId = rows.length ? rows.reduce((min, row) => Math.min(min, Number(row.id ?? 0)), Infinity) : 0;
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ n: rows.length, min_id: minId })}\n`);
      return;
    }

    const vtMatch = /FROM voice_turns ORDER BY asked_at (DESC|ASC), id (DESC|ASC) LIMIT 1/i.exec(sql);
    if (vtMatch) {
      const dir = vtMatch[1]!.toUpperCase();
      const rows = [...(tables.voice_turns ?? [])].sort((a, b) => {
        const cmp = String(a.asked_at).localeCompare(String(b.asked_at)) || String(a.id).localeCompare(String(b.id));
        return dir === "DESC" ? -cmp : cmp;
      });
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(rows[0] ? `${JSON.stringify({ asked_at: rows[0].asked_at, id: rows[0].id })}\n` : "");
      return;
    }

    const verifyMatch = /FROM ([a-z_]+) FINAL/i.exec(sql);
    if (verifyMatch) {
      const table = verifyMatch[1]!;
      const tsCol = table === "voice_turns" ? "asked_at" : "at";
      const deduped = new Map<string, Record<string, unknown>>();
      for (const row of tables[table] ?? []) deduped.set(String(row.id), row);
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
    tables,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

test("parseBackfillArgs supports --from-start, --mode=gap|from-start|resume, --after-id, --until-id, and --days", () => {
  const def = parseBackfillArgs([]);
  assert.equal(def.mode, "resume");
  assert.equal(def.fromStart, false);
  assert.equal(def.days, 30);
  assert.equal(def.afterId, undefined);
  assert.equal(def.untilId, undefined);

  const fromStart = parseBackfillArgs(["--from-start", "--until-id=500000", "--days=7"]);
  assert.equal(fromStart.mode, "from-start");
  assert.equal(fromStart.fromStart, true);
  assert.equal(fromStart.untilId, 500_000n);
  assert.equal(fromStart.days, 7);

  const gap = parseBackfillArgs(["--mode=gap", "--after-id=100", "--until-id=200", "--tables=bot_events"]);
  assert.equal(gap.mode, "gap");
  assert.equal(gap.fromStart, false);
  assert.equal(gap.afterId, 100n);
  assert.equal(gap.untilId, 200n);
  assert.deepEqual(gap.tables, ["bot_events"]);

  assert.throws(() => parseBackfillArgs(["--mode=bogus"]), /Invalid --mode/);
  assert.throws(() => parseBackfillArgs(["--days=0"]), /--days/);
  assert.throws(() => parseBackfillArgs(["--after-id=500", "--until-id=500"]), /strictly less/);
  assert.throws(() => parseBackfillArgs(["--until-id=0"]), /positive integer/);
});

test("backfillTable fills historical rows when live dual-write is already at head (--mode=gap, --from-start, --until-id)", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  const fake = await startStatefulFakeClickHouse();
  t.after(() => fake.close());
  const ch = new ClickHouseClient({ url: fake.url, timeoutMs: 2_000 });

  // Seed 10 historical bot_events + 3 live dual-written head rows in PG.
  const insertedIds: bigint[] = [];
  const baseMs = Date.now() - 3600_000;
  for (let i = 0; i < 13; i++) {
    const at = new Date(baseMs + i * 1000);
    const { rows: [row] } = await db.query<{ id: string }>(
      "insert into bot_events (bot, version, kind, ok, wall_ms, node, at) values ('b_bf', 1, 'command', true, 5, 'n1', $1) returning id",
      [at],
    );
    const id = BigInt(row.id);
    insertedIds.push(id);
    // Live dual-write ALREADY wrote the newest 3 rows (indices 10, 11, 12) to ClickHouse!
    if (i >= 10) {
      fake.tables.bot_events!.push(serializeBotEvent({
        id: Number(id),
        bot: "b_bf",
        version: 1,
        kind: "command",
        name: null,
        guild: null,
        channel: null,
        ok: true,
        reason: null,
        wall_ms: 5,
        cpu_ms: null,
        error: null,
        node: "n1",
        acted: null,
        worked: null,
        user_chose: null,
        at,
      }));
    }
  }

  // 1. Default resume mode sees max(id) already at head and copies 0 historical rows (confirming why --mode=gap / --from-start are needed).
  const resumeRes = await backfillTable(db, ch, "bot_events", { batch: 4, delayMs: 0 });
  assert.equal(resumeRes.copied, 0);
  assert.equal(resumeRes.mode, "resume");

  // 2. --mode=gap fills ONLY the 10 historical rows before min(id) in ClickHouse!
  const gapRes = await backfillTable(db, ch, "bot_events", { batch: 4, delayMs: 0, mode: "gap" });
  assert.equal(gapRes.mode, "gap");
  assert.equal(gapRes.copied, 10);
  assert.equal(gapRes.untilWatermark, Number(insertedIds[10]! - 1n));
  const verifiedAfterGap = await verifyTable(db, ch, "bot_events", 7);
  assert.equal(verifiedAfterGap.ok, true);
  assert.equal(verifiedAfterGap.chTotal, 13);

  // 3. Running --mode=gap again sees min(id) == first row -> 0 rows copied!
  const gapRerun = await backfillTable(db, ch, "bot_events", { batch: 4, delayMs: 0, mode: "gap" });
  assert.equal(gapRerun.copied, 0);

  // 4. --from-start with --until-id copies bounded historical slice idempotently, and full --from-start copies all 13 rows!
  const bounded = await backfillTable(db, ch, "bot_events", {
    batch: 3,
    delayMs: 0,
    fromStart: true,
    untilId: insertedIds[4]!,
  });
  assert.equal(bounded.mode, "from-start");
  assert.equal(bounded.copied, 5);

  const fullFromStart = await backfillTable(db, ch, "bot_events", {
    batch: 5,
    delayMs: 0,
    fromStart: true,
  });
  assert.equal(fullFromStart.copied, 13);
  const verifiedAfterFromStart = await verifyTable(db, ch, "bot_events", 7);
  assert.equal(verifiedAfterFromStart.ok, true, "ReplacingMergeTree FINAL dedupes overlapping --from-start rows");
  assert.equal(verifiedAfterFromStart.chTotal, 13);

  // 5. Same live dual-write head scenario for voice_turns!
  for (let i = 0; i < 5; i++) {
    const at = new Date(baseMs + i * 1000);
    const id = `vt_bf_${i}`;
    await db.query(
      "insert into voice_turns (id, bot, session, speech_end_at, asked_at, first_audio_at) values ($1, 'b_bf', 's1', $2, $2, $2)",
      [id, at],
    );
    if (i >= 3) {
      fake.tables.voice_turns!.push(serializeVoiceTurn({
        id,
        bot: "b_bf",
        session: "s1",
        speech_end_at: at,
        asked_at: at,
        first_audio_at: at,
      }));
    }
  }
  assert.equal((await backfillTable(db, ch, "voice_turns", { batch: 2, delayMs: 0 })).copied, 0, "resume skips earlier voice_turns");
  const vtGap = await backfillTable(db, ch, "voice_turns", { batch: 2, delayMs: 0, mode: "gap" });
  assert.equal(vtGap.copied, 3, "gap fills only earlier voice_turns");
  assert.equal((await backfillTable(db, ch, "voice_turns", { batch: 2, delayMs: 0, mode: "gap" })).copied, 0);
  const vtFromStart = await backfillTable(db, ch, "voice_turns", { batch: 2, delayMs: 0, fromStart: true });
  assert.equal(vtFromStart.copied, 5);
  assert.equal((await verifyTable(db, ch, "voice_turns", 7)).ok, true);
});

const LIVE_CH_URL = process.env.TEST_CLICKHOUSE_URL?.trim();

test("backfillTable --mode=gap and --from-start verified on live ClickHouse 24.8", { skip: !LIVE_CH_URL }, async t => {
  const { pool } = await testDatabase();
  const db = pool();
  const ch = new ClickHouseClient({
    url: LIVE_CH_URL!,
    database: `camel_bots_bf_${Date.now()}`,
    user: process.env.TEST_CLICKHOUSE_USER ?? "default",
    password: process.env.TEST_CLICKHOUSE_PASSWORD ?? "",
    timeoutMs: 10_000,
  });
  await ensureClickHouseSchema(ch);
  t.after(async () => {
    await ch.exec(`DROP DATABASE IF EXISTS ${ch.database}`, undefined, { database: null }).catch(() => {});
  });

  const baseMs = Date.now() - 600_000;
  for (let i = 0; i < 6; i++) {
    const at = new Date(baseMs + i * 1000);
    const { rows: [row] } = await db.query<{ id: string }>(
      "insert into bot_events (bot, version, kind, ok, wall_ms, node, at) values ('b_live_bf', 1, 'command', true, 5, 'n1', $1) returning id",
      [at],
    );
    if (i >= 4) {
      await ch.insert("bot_events", [serializeBotEvent({
        id: Number(row.id),
        bot: "b_live_bf",
        version: 1,
        kind: "command",
        name: null,
        guild: null,
        channel: null,
        ok: true,
        reason: null,
        wall_ms: 5,
        cpu_ms: null,
        error: null,
        node: "n1",
        acted: null,
        worked: null,
        user_chose: null,
        at,
      })]);
    }
  }

  const gap = await backfillTable(db, ch, "bot_events", { batch: 2, delayMs: 0, mode: "gap" });
  assert.equal(gap.copied, 4);
  const verified = await verifyTable(db, ch, "bot_events", 7);
  assert.equal(verified.ok, true);
  assert.equal(verified.chTotal, 6);

  const fromStart = await backfillTable(db, ch, "bot_events", { batch: 3, delayMs: 0, fromStart: true });
  assert.equal(fromStart.copied, 6);
  const verifiedAgain = await verifyTable(db, ch, "bot_events", 7);
  assert.equal(verifiedAgain.ok, true);
  assert.equal(verifiedAgain.chTotal, 6);
});
