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
import { opsHandler } from "../src/ops/api.ts";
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
  db.markNativeSql();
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
