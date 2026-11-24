// Stage 2.2 integration tests: WorkerdBotStore & WorkerdBotDatabase as the sole bot SQLite
// storage backend against real `workerd` `BotShardDO` (and Postgres when reachable).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "../src/db.ts";
import { ExportTooLarge, exportBotData } from "../src/app/export.ts";
import { Bots } from "../src/api/bots.ts";
import { opsHandler } from "../src/ops/api.ts";
import { dashboardBots } from "../src/ops/queries.ts";
import { STORAGE_TOTALS_SQL } from "../src/ops/storage-totals.ts";
import { botStorage } from "../src/ops/watcher.ts";
import {
  LocalWorkerdExec,
  bundleBot,
  runEvent,
  workerdBinary,
} from "../src/runtime/index.ts";
import {
  SqlRefused,
  WorkerdBotDatabase,
  WorkerdBotStore,
  computeLocalShardStats,
  importLocalSqliteBytes,
  isPreviewShard,
  verifyShardStats,
} from "../src/storage/index.ts";
import type { BotEvent, BotHost, BotVersion } from "../src/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKERD_DIST = join(ROOT, "workerd", "dist");
const PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "postgres://postgres:test@127.0.0.1:55432/postgres";

const workerdBin = workerdBinary() ?? null;
const skipReason = !workerdBin || !existsSync(join(WORKERD_DIST, "worker.js"))
  ? "workerd binary or workerd/dist/worker.js not present"
  : false;

async function createIsolatedPool(): Promise<{ pool: pg.Pool; schema: string; cleanup: () => Promise<void> }> {
  const schema = `s22_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new pg.Pool({ connectionString: PG_URL, connectionTimeoutMillis: 3_000 });
  await admin.query(`create schema "${schema}"`);
  const pool = new pg.Pool({
    connectionString: PG_URL,
    options: `-c search_path=${schema},public`,
    connectionTimeoutMillis: 3_000,
  });
  await migrate(pool);
  return {
    pool,
    schema,
    async cleanup() {
      await pool.end().catch(() => {});
      await admin.query(`drop schema if exists "${schema}" cascade`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}

function makeBotHost(sql: BotHost["sql"], sharedSql?: BotHost["sql"]) {
  const replies: unknown[] = [];
  const host: BotHost = {
    sql,
    ...(sharedSql ? { shared: { sql: sharedSql } } : {}),
    discord: {
      reply: async (_event: BotEvent, message: unknown) => {
        replies.push(message);
        return { id: "r1" };
      },
      send: async () => ({ id: "s1" }),
    } as unknown as BotHost["discord"],
    fetch: async () => ({ status: 200, headers: {}, body: "{}" }),
    ai: async () => ({ text: "ok" }),
    log: () => {},
  } as unknown as BotHost;
  return { host, replies };
}

test("Stage 2.2: WorkerdBotDatabase runs native SQL, savepoints, host tables, migrations, and SHA-256 export/import", { skip: skipReason }, async (t) => {
  const pool = new LocalWorkerdExec();
  const tmpDir = mkdtempSync(join(tmpdir(), "camel-stage22-db-"));
  t.after(() => {
    pool.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const client = await pool.client();
  const shardId = `stage22_bot_${Date.now()}`;
  const db = new WorkerdBotDatabase(shardId, client);

  const botSrc = `
    export const manifest = {
      migrations: [
        "create table notes (id integer primary key, body text not null, big integer, raw blob)",
      ],
    };
    export default {
      async command(event, ctx) {
        if (event.name === "add") {
          await ctx.sql.exec(
            "insert into notes (body, big, raw) values (?, 9007199254740993, X'010203FF')",
            String(event.options?.body ?? "hi"),
          );
          const rows = await ctx.sql.query("select count(*) as n from notes");
          await ctx.reply("count=" + rows[0].n);
        } else if (event.name === "read") {
          const rows = await ctx.sql.query("select id, body, big, raw from notes order by id");
          await ctx.reply(JSON.stringify(rows.map(r => ({ id: r.id, body: r.body, big: String(r.big), raw: [...r.raw] }))));
        }
      },
    };
  `;
  const bundled = await bundleBot({ "bot.ts": botSrc }, "bot.ts", { pool });
  const version: BotVersion = { bot: shardId, version: 1, script: bundled.script, manifest: bundled.manifest, createdAt: Date.now() };

  // 1. Migrations + native SQL execution inside BotShardDO
  await db.migrate(bundled.manifest.migrations ?? []);
  const { host, replies } = makeBotHost(db.sql);
  await db.beginEvent("interactive");
  const res1 = await runEvent({
    version,
    event: {
      kind: "command",
      bot: shardId,
      guild: "100000000000000001",
      channel: "200000000000000001",
      user: { id: "300000000000000001", name: "ada" },
      at: Date.now(),
      name: "add",
      options: { body: "hello-workerd" },
      interaction: { id: "i1", token: "t1" },
    },
    host,
    pool: pool.scoped({ shard: shardId, nativeSql: true }),
  });
  assert.equal(res1.ok, true, res1.error);
  await db.commitEvent({ delivery: "del:1" });
  assert.deepEqual(replies, ["count=1"]);

  // 2. Delivery deduplication + read-only enforcement + nested savepoint rollback
  await db.beginEvent("interactive");
  assert.equal(await db.delivered("del:1"), true);
  assert.equal(await db.delivered("del:missing"), false);
  await db.begin();
  await db.exec("insert into notes (body, big, raw) values (?, ?, ?)", ["rolled-back", 1n, new Uint8Array([9])]);
  await db.rollback();
  const afterRollback = await db.query("select body from notes order by id");
  assert.deepEqual(afterRollback, [{ body: "hello-workerd" }]);
  db.abortEvent();

  await db.beginEvent("interactive", { readOnly: true });
  await assert.rejects(db.exec("insert into notes (body) values ('nope')"), SqlRefused);
  db.abortEvent();

  // 3. Export to standalone .sqlite file & verify 100% SHA-256 + BigInt + BLOB round-trip
  const exportPath = join(tmpDir, "export.sqlite");
  await db.exportTo(exportPath);
  const exported = new DatabaseSync(exportPath, { readOnly: true });
  try {
    const stats = computeLocalShardStats(exported);
    const remoteStats = (await client.shardExport(shardId, { statsOnly: true })).stats;
    const check = verifyShardStats(stats, remoteStats);
    assert.equal(check.ok, true, !check.ok ? check.mismatches.join("; ") : "");
    const rows = exported.prepare("select body, typeof(big) as bigType, hex(raw) as rawHex from notes").all().map(r => ({ ...r }));
    assert.deepEqual(rows, [{ body: "hello-workerd", bigType: "integer", rawHex: "010203FF" }]);
  } finally {
    exported.close();
  }

  // 4. Import .sqlite bytes into a fresh shard and verify identical data
  const cloneId = `${shardId}_clone`;
  const { readFileSync } = await import("node:fs");
  await importLocalSqliteBytes(readFileSync(exportPath), join(tmpDir, "scratch.sqlite"), client, cloneId);
  const cloneDb = new WorkerdBotDatabase(cloneId, client);
  await cloneDb.beginEvent("interactive", { readOnly: true });
  const clonedRows = await cloneDb.query("select body, cast(big as text) as bigText, raw from notes");
  cloneDb.abortEvent();
  assert.equal(clonedRows.length, 1);
  assert.equal(clonedRows[0]!.body, "hello-workerd");
  assert.equal(clonedRows[0]!.bigText, "9007199254740993");
  assert.deepEqual(clonedRows[0]!.raw, new Uint8Array([1, 2, 3, 255]));

  await db.close();
  await cloneDb.close();
  await client.wipeShard(shardId);
  await client.wipeShard(cloneId);
});

test("Stage 2.2: WorkerdBotStore sole storage backend, zero bot_owners rows, destroy, and GET /ops/storage/status", { skip: skipReason }, async (t) => {
  let pgCtx: { pool: pg.Pool; schema: string; cleanup: () => Promise<void> };
  try {
    pgCtx = await createIsolatedPool();
  } catch (error) {
    t.skip(`Postgres not reachable at ${PG_URL}: ${(error as Error).message}`);
    return;
  }

  const pool = new LocalWorkerdExec();
  t.after(async () => {
    pool.close();
    await pgCtx.cleanup();
  });

  const store = new WorkerdBotStore({
    db: pgCtx.pool,
    client: () => pool.client(),
  });
  t.after(async () => { await store.close(); });

  const botId = "sole_live_bot";
  const previewId = `${botId}--preview-1`;
  const guildId = `${botId}--g100000000000000001`;
  assert.equal(isPreviewShard(previewId), true);
  assert.equal(isPreviewShard(botId), false);

  // Route is always "self" with zero Postgres lease queries
  assert.equal(await store.route(botId), "self");
  assert.equal(await store.route(previewId), "self");

  // Open live, guild, and preview shards — zero bot_owners rows created
  const liveDb = await store.open(botId);
  const guildDb = await store.open(guildId);
  const previewDb = await store.open(previewId);

  for (const db of [liveDb, guildDb, previewDb]) {
    await db.beginEvent();
    await db.exec("create table kv (k text primary key not null, v text not null)");
    await db.exec("insert into kv values (?, ?)", ["who", db.bot]);
    await db.commitEvent();
  }

  const { rows: owners } = await pgCtx.pool.query("select bot from bot_owners");
  assert.equal(owners.length, 0, "WorkerdBotStore must never create bot_owners rows");

  // GET /ops/storage/status reports sole workerd backend & shard count
  const ops = opsHandler({
    db: pgCtx.pool,
    storage: store,
    token: "test-ops-token",
    team: [],
  });
  const authHeaders = { authorization: "Bearer test-ops-token" };
  const statusRes = await ops(new Request("http://localhost/ops/storage/status", { headers: authHeaders }));
  assert.equal(statusRes?.status, 200);
  const statusBody = (await statusRes!.json()) as { backend: string; shards: number };
  assert.deepEqual(statusBody, { backend: "workerd", shards: 3 });

  // Removed legacy migration endpoints return 405
  const migrateRes = await ops(new Request("http://localhost/ops/storage/migrate", { method: "POST", headers: authHeaders }));
  assert.equal(migrateRes?.status, 405);

  // Concurrent opens share the same WorkerdBotDatabase and serialize turns
  const handles = await Promise.all([store.open(botId), store.open(botId), store.open(botId)]);
  assert.equal(handles[0], liveDb);
  assert.equal(handles[1], liveDb);
  assert.equal(handles[2], liveDb);

  // Destroy root bot wipes root, guild, and preview shards + bot_shard_storage rows
  await store.destroy(botId);
  const { rows: remaining } = await pgCtx.pool.query("select shard_id from bot_shard_storage");
  assert.equal(remaining.length, 0);

  // Reopening after destroy starts completely empty
  const fresh = await store.open(botId);
  await fresh.beginEvent("interactive", { readOnly: true });
  const tables = await fresh.query("select name from sqlite_schema where type = 'table' and name = 'kv'");
  fresh.abortEvent();
  assert.deepEqual(tables, []);
});

test("Stage 2.2: WorkerdBotStore records throttled shard sizes into bot_snapshots for STORAGE_TOTALS_SQL, botStorage, and exportBotData", { skip: skipReason }, async (t) => {
  let pgCtx: { pool: pg.Pool; schema: string; cleanup: () => Promise<void> };
  try {
    pgCtx = await createIsolatedPool();
  } catch (error) {
    t.skip(`Postgres not reachable at ${PG_URL}: ${(error as Error).message}`);
    return;
  }

  const pool = new LocalWorkerdExec();
  t.after(async () => {
    pool.close();
    await pgCtx.cleanup();
  });

  let nowMs = 1_700_000_000_000;
  const store = new WorkerdBotStore({
    db: pgCtx.pool,
    client: () => pool.client(),
    sizeReportIntervalMs: 5 * 60_000,
    sizeReportDeltaBytes: 64 * 1024,
    now: () => nowMs,
  });
  t.after(async () => { await store.close(); });

  const botId = "metrics_bot";
  const guildId = `${botId}--g100000000000000001`;
  await pgCtx.pool.query("insert into users (id, name) values ('owner', 'Owner')");
  await pgCtx.pool.query("insert into app_bots (bot, owner) values ($1, 'owner')", [botId]);

  const liveDb = await store.open(botId);
  const guildDb = await store.open(guildId);

  // 1. Migrate + commit populates bot_snapshots for both root and guild shards
  await liveDb.migrate(["create table items (id integer primary key, body text not null)"]);
  await liveDb.beginEvent();
  await liveDb.exec("insert into items (body) values (?)", ["hello"]);
  await liveDb.commitEvent();

  await guildDb.beginEvent();
  await guildDb.exec("create table g_items (id integer primary key, body text not null)");
  await guildDb.exec("insert into g_items (body) values (?)", ["guild-hello"]);
  await guildDb.commitEvent();

  await store.flushSizes();
  const initialRows = (await pgCtx.pool.query<{ bot: string; bytes: string }>(
    "select bot, bytes::text from bot_snapshots where bot = any($1::text[]) order by bot",
    [[botId, guildId]],
  )).rows;
  assert.equal(initialRows.length, 2);
  const liveBytes = Number(initialRows[0]!.bytes);
  const guildBytes = Number(initialRows[1]!.bytes);
  assert.ok(liveBytes > 0, `expected positive root shard bytes, got ${liveBytes}`);
  assert.ok(guildBytes > 0, `expected positive guild shard bytes, got ${guildBytes}`);

  // 2. Native SQL execution reports post-event databaseSizeBytes
  const botSrc = `
    export const manifest = { commands: [{ name: "add", description: "Add item" }] };
    export default {
      async command(_event, ctx) {
        await ctx.sql.exec("insert into items (body) values (?)", "from-native-sql");
        await ctx.reply("ok");
      },
    };
  `;
  const bundled = await bundleBot({ "bot.ts": botSrc }, "bot.ts", { pool });
  const version: BotVersion = { bot: botId, version: 1, script: bundled.script, manifest: bundled.manifest, createdAt: Date.now() };
  const { host } = makeBotHost(liveDb.sql);
  await liveDb.beginEvent("interactive");
  const nativeOutcome = await runEvent({
    version,
    event: {
      kind: "command", bot: botId, guild: "100000000000000001", channel: "200000000000000001",
      user: { id: "300000000000000001", name: "ada" }, at: Date.now(), name: "add", options: {},
      interaction: { id: "i-metrics", token: "t-metrics" },
    },
    host,
    pool: pool.scoped({ shard: botId, nativeSql: true }),
  });
  liveDb.abortEvent();
  assert.equal(nativeOutcome.ok, true, nativeOutcome.error);
  assert.equal(nativeOutcome.sqlWrote, true);
  assert.ok(typeof nativeOutcome.databaseSizeBytes === "number" && nativeOutcome.databaseSizeBytes > 0);

  // 3. Throttling: small delta within 5 min is skipped; >= 64 KiB delta writes immediately; >= 5 min writes
  await store.recordSize(botId, liveBytes + 1024);
  await store.flushSizes();
  assert.equal(
    Number((await pgCtx.pool.query("select bytes from bot_snapshots where bot = $1", [botId])).rows[0].bytes),
    liveBytes,
    "small delta inside interval must not spam Postgres",
  );

  await store.recordSize(botId, liveBytes + 70 * 1024);
  await store.flushSizes();
  assert.equal(
    Number((await pgCtx.pool.query("select bytes from bot_snapshots where bot = $1", [botId])).rows[0].bytes),
    liveBytes + 70 * 1024,
    ">= 64 KiB delta updates immediately",
  );

  nowMs += 5 * 60_000;
  await store.recordSize(botId, liveBytes + 71 * 1024);
  await store.flushSizes();
  assert.equal(
    Number((await pgCtx.pool.query("select bytes from bot_snapshots where bot = $1", [botId])).rows[0].bytes),
    liveBytes + 71 * 1024,
    "update after interval elapsed persists",
  );

  // 4. STORAGE_TOTALS_SQL, dashboardBots, watcher.botStorage, and exportBotData pre-flight ExportTooLarge all read the workerd sizes
  const bigBytes = 350 * 1024 * 1024;
  await store.recordSize(botId, bigBytes);
  await store.flushSizes();

  const totals = (await pgCtx.pool.query(`select * from (${STORAGE_TOTALS_SQL}) s where s.bot = $1`, [botId])).rows;
  assert.equal(totals.length, 1);
  assert.equal(Number(totals[0].bytes), bigBytes + guildBytes);

  const dash = await dashboardBots(pgCtx.pool, []);
  const botDash = dash.find((b) => b.id === botId);
  assert.ok(botDash);
  assert.equal(botDash.database_mb, Math.round((bigBytes + guildBytes) / 1024 / 1024));

  const findings = await botStorage(pgCtx.pool);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.key, `bot_storage:${botId}`);
  assert.equal(findings[0]!.detail?.bytes, bigBytes + guildBytes);

  // exportBotData pre-flight size cap check rejects before streaming when bot_snapshots exceeds maxBytes
  await assert.rejects(
    exportBotData(
      {
        serverDatabases: async () => ["100000000000000001"],
        exportDatabase: async () => { throw new Error("should reject before exporting database"); },
        exportServerDatabase: async () => null,
      },
      pgCtx.pool,
      botId,
      { maxBytes: 100 * 1024 * 1024 },
    ),
    ExportTooLarge,
  );

  // 5. destroy() removes bot_snapshots rows for root and child shards
  await store.destroy(botId);
  const afterDestroy = await pgCtx.pool.query("select bot from bot_snapshots where bot = any($1::text[])", [[botId, guildId]]);
  assert.equal(afterDestroy.rows.length, 0);
});

test("ctx.timeLeftMs, ctx.sql.batch / ctx.shared.sql.batch, and previewData with 20 tables work end-to-end on workerd", { skip: skipReason, timeout: 60_000 }, async (t) => {
  const pgCtx = await createIsolatedPool();
  const pool = new LocalWorkerdExec();
  const store = new WorkerdBotStore({ db: pgCtx.pool, client: () => pool.client() });
  t.after(async () => {
    await store.close();
    pool.close();
    await pgCtx.cleanup();
  });

  const botId = `bot_primitives_${Date.now()}`;
  const sharedShard = botId;
  const serverShard = `${botId}--g100000000000000001`;
  const serverDb = await store.open(serverShard);
  const sharedDb = await store.open(sharedShard);
  await serverDb.migrate([
    "create table items (id integer primary key, label text not null, qty integer not null)",
  ]);
  await sharedDb.migrate([
    "create table globals (k text primary key not null, v text not null)",
  ]);

  const botSrc = `
    export const manifest = { storage: "server", commands: [{ name: "run", description: "Run batch" }] };
    export default {
      async command(_event, ctx) {
        const left = ctx.timeLeftMs();
        const batchRes = await ctx.sql.batch([
          { sql: "insert into items (id, label, qty) values (?, ?, ?)", params: [1, "apple", 3] },
          { sql: "insert into items (id, label, qty) values (?, ?, ?)", params: [2, "pear", 5] },
          { sql: "select sum(qty) as total from items" },
        ]);
        let rolledBack = false;
        try {
          await ctx.sql.batch([
            { sql: "insert into items (id, label, qty) values (?, ?, ?)", params: [3, "should_not_persist", 9] },
            { sql: "insert into items (id, label, qty) values (?, ?, ?)", params: [1, "dup", 1] },
          ]);
        } catch {
          rolledBack = true;
        }
        const sharedRes = await ctx.shared.sql.batch([
          { sql: "insert into globals (k, v) values (?, ?)", params: ["ran", "yes"] },
          { sql: "select k, v from globals where k = ?", params: ["ran"] },
        ]);
        const afterRows = await ctx.sql.query("select id from items order by id");
        await ctx.reply(JSON.stringify({
          left,
          total: batchRes[2].rows[0].total,
          firstChanges: batchRes[0].changes,
          firstRowid: batchRes[0].lastInsertRowid,
          rolledBack,
          ids: afterRows.map(r => r.id),
          sharedVal: sharedRes[1].rows[0].v,
        }));
      },
    };
  `;

  const bundled = await bundleBot({ "bot.ts": botSrc }, "bot.ts", { pool });
  const version: BotVersion = { bot: botId, version: 1, script: bundled.script, manifest: bundled.manifest, createdAt: Date.now() };
  const { host, replies } = makeBotHost(serverDb.sql, sharedDb.sql);
  await serverDb.beginEvent("interactive");
  await sharedDb.beginEvent("barrier");
  const outcome = await runEvent({
    version,
    event: {
      kind: "command", bot: botId, guild: "100000000000000001", channel: "200000000000000001",
      user: { id: "300000000000000001", name: "ada" }, at: Date.now(), name: "run", options: {},
      interaction: { id: "i-prim", token: "t-prim" },
    },
    host,
    pool: pool.scoped({ shard: serverShard, nativeSql: true }),
  });
  await sharedDb.commitEvent();
  serverDb.abortEvent();
  assert.equal(outcome.ok, true, outcome.error);
  const parsed = JSON.parse(String(replies[0]));
  assert.ok(parsed.left > 0 && parsed.left <= 30_000, `unexpected timeLeftMs: ${parsed.left}`);
  assert.equal(parsed.total, 8);
  assert.equal(parsed.firstChanges, 1);
  assert.equal(parsed.firstRowid, 1);
  assert.equal(parsed.rolledBack, true);
  assert.deepEqual(parsed.ids, [1, 2]);
  assert.equal(parsed.sharedVal, "yes");

  // previewData with 20 tables succeeds on workerd without hitting SQLite's compound SELECT limit.
  const manyBot = `bot_many_tables_${Date.now()}`;
  const previewShard = `${manyBot}--preview-1`;
  const previewDb = await store.open(previewShard);
  const tableMigrations: string[] = [];
  for (let i = 1; i <= 20; i++) {
    tableMigrations.push(`create table t_${String(i).padStart(2, "0")} (id integer primary key, v text not null)`);
  }
  await previewDb.migrate(tableMigrations);
  await previewDb.beginEvent("interactive");
  await previewDb.sql.batch!(
    Array.from({ length: 20 }, (_, i) => ({
      sql: `insert into t_${String(i + 1).padStart(2, "0")} (id, v) values (?, ?)`,
      params: [1, `row_${i + 1}`],
    })),
  );
  await previewDb.commitEvent();

  await pgCtx.pool.query("insert into users (id, name) values ('owner_many', 'Owner')");
  await pgCtx.pool.query(
    "insert into app_bots (bot, owner, preview_generation) values ($1, 'owner_many', 1)",
    [manyBot],
  );
  const bots = new Bots({
    db: pgCtx.pool,
    dispatcher: {
      previewQuery: async ({ store: shard, sql, params }: { store: string; sql: string; params?: any[] }) => {
        const d = await store.open(shard);
        await d.beginEvent("background", { readOnly: true });
        try {
          const rows = await d.sql.query(sql, params ?? []);
          const columns = rows.length ? Object.keys(rows[0]!) : [];
          return { columns, rows: rows.map(r => columns.map(c => r[c] as any)) };
        } finally {
          d.abortEvent();
        }
      },
      previewQueryBatch: async ({ store: shard, statements }: { store: string; statements: Array<{ sql: string; params?: any[] }> }) => {
        const d = await store.open(shard);
        await d.beginEvent("background", { readOnly: true });
        try {
          const batch = await d.sql.batch!(statements);
          return batch.map(entry => {
            const columns = entry.rows.length ? Object.keys(entry.rows[0]!) : [];
            return { columns, rows: entry.rows.map(r => columns.map(c => r[c] as any)) };
          });
        } finally {
          d.abortEvent();
        }
      },
    } as any,
  } as any);

  const data = await bots.previewData("owner_many", manyBot);
  assert.ok("tables" in data);
  assert.equal(data.tables.length, 20);
  for (const tbl of data.tables) {
    assert.equal(tbl.rows, 1, `expected 1 row in ${tbl.name}`);
  }
});
