// Stage 2.1 integration tests: WorkerdBotStore + Preview BotShardDO cutover +
// Atomic SHA-256-verified lazy per-bot SQLite migrator against real `workerd` and real Postgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "../src/db.ts";
import { opsHandler } from "../src/ops/api.ts";
import {
  bundleBot,
  runEvent,
  workerdBinary,
  WorkerdClient,
  WorkerdExec,
  type WorkerdImportRequest,
} from "../src/runtime/index.ts";
import {
  BotStore,
  MemoryObjectStore,
  Ownership,
  ShardMigrationError,
  WorkerdBotDatabase,
  WorkerdBotStore,
  computeLocalShardStats,
  isPreviewShard,
  verifyShardStats,
} from "../src/storage/index.ts";
import type { BotEvent, BotHost, BotVersion } from "../src/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKERD_DIST = join(ROOT, "workerd", "dist");
const AUTH_TOKEN = "stage21-integration-token-9d4f2a";
const PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "postgres://postgres:test@127.0.0.1:55432/postgres";

const workerdBin = workerdBinary() ?? null;
const skipReason = !workerdBin || !existsSync(join(WORKERD_DIST, "worker.js"))
  ? "workerd binary or workerd/dist/worker.js not present"
  : false;

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") return reject(new Error("no port"));
      const port = addr.port;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function createIsolatedPool(): Promise<{ pool: pg.Pool; schema: string; cleanup: () => Promise<void> }> {
  const schema = `s21_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

test("Stage 2.1: WorkerdBotStore, preview BotShardDO cutover, and SHA-256 lazy migrator", { skip: skipReason }, async (t) => {
  // Check Postgres reachability first so the suite skips cleanly if no local Postgres is running.
  let pgCtx: { pool: pg.Pool; schema: string; cleanup: () => Promise<void> };
  try {
    pgCtx = await createIsolatedPool();
  } catch (error) {
    t.skip(`Postgres not reachable at ${PG_URL}: ${(error as Error).message}`);
    return;
  }

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = mkdtempSync(join(tmpdir(), "camel-stage21-"));
  const capnpPath = join(WORKERD_DIST, `.stage21-${port}.capnp`);
  const doStorageDir = join(tmpDir, "do-storage");
  const legacyDir = join(tmpDir, "legacy-sqlite");
  mkdirSync(doStorageDir, { recursive: true });
  mkdirSync(legacyDir, { recursive: true });

  const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "do-storage", disk = (path = "${doStorageDir}", writable = true)),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:${port}", http = (), service = "main"),
  ],
);

const mainWorker :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js"),
    (name = "quickjs.wasm", wasm = embed "quickjs.wasm"),
    (name = "resvg.wasm", wasm = embed "resvg.wasm"),
  ],
  compatibilityDate = "2026-04-01",
  durableObjectNamespaces = [
    (className = "BotShardDO", uniqueKey = "stage21-bot-shard-do", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-storage"),
  bindings = [
    (name = "BOT_SHARD_DO", durableObjectNamespace = "BotShardDO"),
    (name = "WORKERD_AUTH_TOKEN", text = "${AUTH_TOKEN}"),
  ],
);
`;
  writeFileSync(capnpPath, capnp);

  const stderrChunks: string[] = [];
  const proc: ChildProcess = spawn(workerdBin!, ["serve", capnpPath], {
    cwd: WORKERD_DIST,
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr?.on("data", (chunk) => stderrChunks.push(String(chunk)));

  const execPool = new WorkerdExec({ url: baseUrl, authToken: AUTH_TOKEN, max: 32 });
  const client = new WorkerdClient({ url: baseUrl, authToken: AUTH_TOKEN, timeoutMs: 15_000 });
  const objects = new MemoryObjectStore();
  const ownership = new Ownership(pgCtx.pool, { node: "node-stage21", ttlMs: 30_000 });
  await ownership.start();
  const legacyStore = new BotStore({
    db: pgCtx.pool,
    objects,
    ownership,
    dir: legacyDir,
  });

  t.after(async () => {
    await legacyStore.close().catch(() => {});
    await ownership.close().catch(() => {});
    execPool.close();
    proc.kill("SIGTERM");
    await pgCtx.cleanup();
    try { rmSync(capnpPath, { force: true }); } catch {}
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  // Wait for workerd readiness.
  const deadline = Date.now() + 10_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await client.ready();
      if (r.ready) { ready = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(ready, true, `workerd did not become ready. stderr: ${stderrChunks.join("")}`);

  // --------------------------------------------------------------------------
  // 1. Default WORKERD_STORAGE_MODE=legacy keeps 100% backwards compatibility
  // --------------------------------------------------------------------------
  await t.test("legacy mode delegates 100% to BotStore with zero workerd calls", async () => {
    let workerdCalls = 0;
    const countingClient = new WorkerdClient({
      url: baseUrl,
      authToken: AUTH_TOKEN,
      fetch: async (input, init) => {
        workerdCalls++;
        return globalThis.fetch(input, init);
      },
    });
    const store = new WorkerdBotStore({
      legacy: legacyStore,
      db: pgCtx.pool,
      ownership,
      client: countingClient,
      mode: "legacy",
    });

    const botId = "legacy_only_bot";
    const db = await store.open(botId);
    assert.equal(db.isWorkerd, undefined);
    await db.beginEvent();
    await db.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)", []);
    await db.sql.exec("INSERT INTO items (id, name) VALUES (?, ?)", [1, "alpha"]);
    await db.commitEvent();

    assert.equal(workerdCalls, 0);
    const { rows: owners } = await pgCtx.pool.query("select bot from bot_owners where bot = $1", [botId]);
    assert.equal(owners.length, 1);
    const { rows: shardRows } = await pgCtx.pool.query("select shard_id from bot_shard_storage where shard_id = $1", [botId]);
    assert.equal(shardRows.length, 0);

    await store.destroy(botId);
    assert.equal(workerdCalls, 0);
  });

  // --------------------------------------------------------------------------
  // 2. Preview execution on BotShardDO (preview_only) + preview_data + wipeShard
  //    with ZERO bot_owners rows created!
  // --------------------------------------------------------------------------
  await t.test("preview_only routes preview shards natively to BotShardDO with zero bot_owners rows", async () => {
    assert.equal(isPreviewShard("botA--preview-3"), true);
    assert.equal(isPreviewShard("botA--preview-3--g123456789012345678"), true);
    assert.equal(isPreviewShard("preview:botA:sess1"), true);
    assert.equal(isPreviewShard("botA"), false);
    assert.equal(isPreviewShard("botA--g123456789012345678"), false);

    const store = new WorkerdBotStore({
      legacy: legacyStore,
      db: pgCtx.pool,
      ownership,
      client,
      mode: "preview_only",
    });

    const previewId = "bot_prev--preview-7";
    assert.equal(await store.route(previewId), "self");

    const previewDb = await store.open(previewId);
    assert.equal(previewDb.isWorkerd, true);

    const botSource = `
      export const manifest = {
        commands: [{ name: "stash", description: "Store preview data" }],
        migrations: [
          "CREATE TABLE IF NOT EXISTS stash (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, raw BLOB, big INTEGER)",
        ],
      };
      export default {
        async command(event: any, ctx: any) {
          await ctx.sql.exec(
            "INSERT INTO stash (label, raw, big) VALUES (?, ?, ?)",
            event.options.label,
            new Uint8Array([0, 42, 255]),
            9223372036854775807n,
          );
          const rows = await ctx.sql.query("SELECT id, label, raw FROM stash ORDER BY id");
          await ctx.reply({
            content: JSON.stringify({
              count: rows.length,
              lastLabel: rows.at(-1)?.label,
              bytes: Array.from(rows.at(-1)?.raw as Uint8Array),
            }),
          });
        },
      };
    `;
    const bundled = await bundleBot({ "bot.ts": botSource }, "bot.ts", { pool: execPool });
    await previewDb.migrate(bundled.manifest.migrations);

    const version: BotVersion = {
      bot: "bot_prev",
      version: 0,
      script: bundled.script,
      sourceMap: bundled.sourceMap,
      manifest: bundled.manifest,
      createdAt: Date.now(),
    };
    const ev: BotEvent = {
      kind: "command",
      bot: "bot_prev",
      guild: "111111111111111111",
      channel: "222222222222222222",
      user: { id: "u1", name: "ada" },
      at: Date.now(),
      name: "stash",
      options: { label: "first-preview" },
      interaction: { id: "i-prev-1", token: "tok" },
    };

    await previewDb.beginEvent("interactive");
    previewDb.markNativeSql?.();
    const { host, replies } = makeBotHost(previewDb.sql);
    const out = await runEvent({
      version,
      event: ev,
      host,
      pool: execPool.scoped({ shard: previewId, nativeSql: true }),
    });
    assert.equal(out.ok, true, `preview event failed: ${out.error}`);
    await previewDb.commitEvent();

    const parsed = JSON.parse((replies[0] as { content: string }).content);
    assert.deepEqual(parsed, { count: 1, lastLabel: "first-preview", bytes: [0, 42, 255] });

    // preview_data read-only query via WorkerdBotDatabase.sql.query
    await previewDb.beginEvent("background", { readOnly: true });
    try {
      const inspected = await previewDb.sql.query("SELECT label, raw FROM stash", []);
      assert.equal(inspected.length, 1);
      assert.equal(inspected[0]!.label, "first-preview");
      assert.ok(inspected[0]!.raw instanceof Uint8Array);
      assert.deepEqual([...(inspected[0]!.raw as Uint8Array)], [0, 42, 255]);
      // Writes must be refused in read-only mode.
      await assert.rejects(() => previewDb.sql.exec("DELETE FROM stash", []), /data handlers only read/);
    } finally {
      previewDb.abortEvent();
    }

    // Verify ZERO bot_owners rows were created for the preview!
    const { rows: previewOwners } = await pgCtx.pool.query(
      "select bot from bot_owners where bot like '%preview%'",
    );
    assert.equal(previewOwners.length, 0, "preview execution must create zero bot_owners rows");

    // Live bot in preview_only mode still uses legacy BotStore.
    const liveDb = await store.open("live_stays_legacy");
    assert.equal(liveDb.isWorkerd, undefined);
    const { rows: liveOwners } = await pgCtx.pool.query(
      "select bot from bot_owners where bot = 'live_stays_legacy'",
    );
    assert.equal(liveOwners.length, 1);
    await store.destroy("live_stays_legacy");

    // Instant preview reset/wipe via WorkerdBotStore.destroy -> wipeShard!
    await store.destroy(previewId);
    const afterWipe = await client.shardSql(previewId, [
      { sql: "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'stash'", kind: "query" },
    ], true);
    assert.deepEqual(afterWipe.results?.[0]?.rows, []);

    // Still zero preview rows in bot_owners!
    const { rows: previewOwnersAfter } = await pgCtx.pool.query(
      "select bot from bot_owners where bot like '%preview%'",
    );
    assert.equal(previewOwnersAfter.length, 0);
  });

  // --------------------------------------------------------------------------
  // 3. Atomic SHA-256-verified lazy migration of a rich legacy SQLite bot DB
  //    (BLOBs, 64-bit BigInts, NULLs, triggers, indexes, views, FKs,
  //     sqlite_sequence, _camel_migrations, _camel_deliveries, _camel_page_calls)
  //    followed by live BotShardDO execution + exportTo + deleteBot!
  // --------------------------------------------------------------------------
  await t.test("dual_lazy migrates complex legacy SQLite DB with 100% SHA-256 verification and runs live on BotShardDO", async () => {
    const botId = "bot_rich_legacy";
    const guildShard = `${botId}--g987654321098765432`;

    const m1 = `
      CREATE TABLE parents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE
      );
      CREATE TABLE records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
        title TEXT,
        score REAL,
        big_id INTEGER,
        payload BLOB
      );
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        record_id INTEGER NOT NULL,
        action TEXT NOT NULL
      );
      CREATE TABLE kv_wr (
        k TEXT PRIMARY KEY NOT NULL,
        v TEXT
      ) WITHOUT ROWID;
      CREATE INDEX idx_records_parent ON records(parent_id);
      CREATE VIEW v_record_summary AS
        SELECT r.id, p.code AS parent_code, r.title
        FROM records r JOIN parents p ON p.id = r.parent_id;
      CREATE TRIGGER trg_records_insert AFTER INSERT ON records
      BEGIN
        INSERT INTO audit_log (record_id, action) VALUES (NEW.id, 'inserted');
      END;
    `;

    // Populate legacy BotStore with migrations, rich data, snapshot compaction, AND post-snapshot log rows!
    const legacyDb = await legacyStore.open(botId);
    await legacyDb.migrate([m1]);

    await legacyDb.beginEvent();
    await legacyDb.sql.exec("INSERT INTO parents (code) VALUES (?)", ["P-ALPHA"]);
    await legacyDb.sql.exec("INSERT INTO parents (code) VALUES (?)", ["P-BETA"]);
    await legacyDb.sql.exec(
      "INSERT INTO records (parent_id, title, score, big_id, payload) VALUES (?, ?, ?, ?, ?)",
      [1, "hello 🌍", 3.14159, 9223372036854775807n, new Uint8Array([0, 1, 2, 127, 128, 255])],
    );
    await legacyDb.sql.exec(
      "INSERT INTO records (parent_id, title, score, big_id, payload) VALUES (?, ?, ?, ?, X'')",
      [2, null, -0.5, -9223372036854775808n],
    );
    await legacyDb.sql.exec(
      "INSERT INTO records (parent_id, title, score, big_id, payload) VALUES (?, ?, ?, ?, ?)",
      [1, "safe-plus-one", 42, 9007199254740992n, null],
    );
    // Insert & delete a row to verify sqlite_sequence > max(id) is preserved!
    await legacyDb.sql.exec("INSERT INTO parents (code) VALUES (?)", ["P-TEMP"]);
    await legacyDb.sql.exec("DELETE FROM parents WHERE code = ?", ["P-TEMP"]);
    await legacyDb.sql.exec("INSERT INTO kv_wr (k, v) VALUES (?, ?)", ["theme", "dark"]);
    await legacyDb.commitEvent({ delivery: "legacy-delivery-1" });

    // Compact snapshot to MemoryObjectStore so S3 backup exists.
    const compacted = await legacyDb.compact();
    assert.ok(compacted && compacted.seq > 0);
    const snapshotKeysBefore: string[] = [];
    for await (const obj of objects.list(`snapshots/${botId}/`)) snapshotKeysBefore.push(obj.key);
    assert.ok(snapshotKeysBefore.length >= 1, "legacy snapshot should exist in object store");

    // Add a post-snapshot committed event with a page call record too!
    await legacyDb.beginEvent();
    await legacyDb.sql.exec("INSERT INTO kv_wr (k, v) VALUES (?, ?)", ["post_snap", "yes"]);
    await legacyDb.commitEvent({
      delivery: "legacy-delivery-2",
      page: { id: "page-call-1", args: "hash-abc", state: "ok", result: '{"ok":true}' },
    });

    // Also populate a guild shard for deleteBot cleanup testing later.
    const legacyGuildDb = await legacyStore.open(guildShard);
    await legacyGuildDb.beginEvent();
    await legacyGuildDb.sql.exec("CREATE TABLE g_state (k TEXT PRIMARY KEY NOT NULL, v TEXT)", []);
    await legacyGuildDb.sql.exec("INSERT INTO g_state (k, v) VALUES (?, ?)", ["guild_key", "guild_val"]);
    await legacyGuildDb.commitEvent();

    // Compute ground-truth local stats from legacy before migration!
    const groundTruthPath = join(tmpDir, "ground-truth.sqlite");
    await legacyDb.exportTo(groundTruthPath);
    const gtConn = new DatabaseSync(groundTruthPath, { readOnly: true });
    const groundTruthStats = computeLocalShardStats(gtConn);
    gtConn.close();

    // Now switch to WorkerdBotStore in `dual_lazy` mode and trigger lazy migration via `open`!
    const store = new WorkerdBotStore({
      legacy: legacyStore,
      db: pgCtx.pool,
      ownership,
      client,
      mode: "dual_lazy",
      fallbackToLegacyOnMigrationError: false,
    });

    const migratedDb = await store.open(botId);
    assert.equal(migratedDb.isWorkerd, true);

    // Verify Postgres `bot_shard_storage` recorded 'workerd' with exact schemaSha256 & row_count!
    const { rows: [meta] } = await pgCtx.pool.query(
      "select storage_backend, migrated_at, schema_sha256, row_count, byte_size, last_error from bot_shard_storage where shard_id = $1",
      [botId],
    );
    assert.equal(meta.storage_backend, "workerd");
    assert.ok(meta.migrated_at);
    assert.equal(meta.schema_sha256, groundTruthStats.schemaSha256);
    assert.equal(Number(meta.row_count), groundTruthStats.totalRows);
    assert.ok(Number(meta.byte_size) > 0);
    assert.equal(meta.last_error, null);

    // Verify BotShardDO stats match ground truth 100%!
    const exportedStats = await client.shardExport(botId, { statsOnly: true });
    const verified = verifyShardStats(groundTruthStats, exportedStats.stats);
    assert.equal(verified.ok, true, `Stats mismatch: ${!verified.ok ? verified.mismatches.join("; ") : ""}`);

    // Verify legacy S3 snapshot and bot_snapshots row remain untouched as immutable read-only backup!
    for (const key of snapshotKeysBefore) {
      assert.ok(await objects.get(key), `Legacy backup snapshot ${key} must remain intact`);
    }
    const { rows: [snapRow] } = await pgCtx.pool.query("select key from bot_snapshots where bot = $1", [botId]);
    assert.ok(snapRow?.key);

    // Verify legacy bot_owners lease was released!
    const { rows: [ownerRow] } = await pgCtx.pool.query("select node, session from bot_owners where bot = $1", [botId]);
    assert.equal(ownerRow.node, null);
    assert.equal(ownerRow.session, null);

    // Verify already-migrated shard routes directly to "self" without acquiring bot_owners!
    assert.equal(await store.route(botId), "self");

    // Verify _camel_deliveries & _camel_page_calls were migrated accurately!
    await migratedDb.beginEvent();
    assert.equal(await migratedDb.delivered("legacy-delivery-1"), true);
    assert.equal(await migratedDb.delivered("legacy-delivery-2"), true);
    assert.equal(await migratedDb.delivered("never-seen"), false);
    assert.deepEqual(await migratedDb.pageCall("page-call-1"), {
      id: "page-call-1",
      args: "hash-abc",
      state: "ok",
      result: '{"ok":true}',
    });
    migratedDb.abortEvent();

    // Verify existing migration m1 is NOT re-applied, and a new m2 appends cleanly!
    const m2 = "ALTER TABLE parents ADD COLUMN note TEXT";
    await migratedDb.migrate([m1, m2]);

    // Now run a real live bot event on BotShardDO (`nativeSql: true`) that reads ALL migrated data
    // AND mutates rows (verifying triggers fire and sqlite_sequence continues from 3 -> 4!).
    const liveBotSource = `
      export const manifest = {
        commands: [{ name: "verify", description: "Read & mutate migrated rows" }],
      };
      export default {
        async command(_event: any, ctx: any) {
          const recs = await ctx.sql.query("SELECT id, title, score, big_id, payload FROM records ORDER BY id");
          const summary = await ctx.sql.query("SELECT * FROM v_record_summary ORDER BY id");
          const kv = await ctx.sql.query("SELECT k, v FROM kv_wr ORDER BY k");
          const beforeAudit = await ctx.sql.query("SELECT COUNT(*) AS n FROM audit_log");

          // Insert a new parent (must get id=4 because sqlite_sequence was 3!) and record (must fire trigger!)
          const pIns = await ctx.sql.exec("INSERT INTO parents (code, note) VALUES (?, ?)", "P-NEW", "after-cutover");
          const rIns = await ctx.sql.exec(
            "INSERT INTO records (parent_id, title, score, big_id, payload) VALUES (?, ?, ?, ?, ?)",
            pIns.lastInsertRowid,
            "mutated-on-do",
            9.5,
            12345,
            new Uint8Array([9, 8, 7]),
          );
          const afterAudit = await ctx.sql.query("SELECT COUNT(*) AS n FROM audit_log");

          await ctx.reply({
            content: JSON.stringify({
              recCount: recs.length,
              firstTitle: recs[0].title,
              firstBytes: Array.from(recs[0].payload as Uint8Array),
              secondTitle: recs[1].title,
              secondBytesLen: (recs[1].payload as Uint8Array).length,
              summaryLen: summary.length,
              kv,
              newParentId: pIns.lastInsertRowid,
              newRecordId: rIns.lastInsertRowid,
              auditBefore: beforeAudit[0].n,
              auditAfter: afterAudit[0].n,
            }),
          });
        },
      };
    `;
    const bundled = await bundleBot({ "bot.ts": liveBotSource }, "bot.ts", { pool: execPool });
    const version: BotVersion = {
      bot: botId,
      version: 2,
      script: bundled.script,
      sourceMap: bundled.sourceMap,
      manifest: bundled.manifest,
      createdAt: Date.now(),
    };
    const ev: BotEvent = {
      kind: "command",
      bot: botId,
      guild: "111111111111111111",
      channel: "222222222222222222",
      user: { id: "u1", name: "ada" },
      at: Date.now(),
      name: "verify",
      options: {},
      interaction: { id: "i-live-1", token: "tok" },
    };

    await migratedDb.beginEvent("interactive");
    migratedDb.markNativeSql?.();
    const { host, replies } = makeBotHost(migratedDb.sql);
    const out = await runEvent({
      version,
      event: ev,
      host,
      pool: execPool.scoped({ shard: botId, nativeSql: true }),
    });
    assert.equal(out.ok, true, `live event on migrated DO failed: ${out.error}`);
    await migratedDb.commitEvent({ delivery: "post-cutover-delivery-3" });

    const result = JSON.parse((replies[0] as { content: string }).content);
    assert.equal(result.recCount, 3);
    assert.equal(result.firstTitle, "hello 🌍");
    assert.deepEqual(result.firstBytes, [0, 1, 2, 127, 128, 255]);
    assert.equal(result.secondTitle, null);
    assert.equal(result.secondBytesLen, 0);
    assert.equal(result.summaryLen, 3);
    assert.deepEqual(result.kv, [
      { k: "post_snap", v: "yes" },
      { k: "theme", v: "dark" },
    ]);
    assert.equal(result.newParentId, 4, "sqlite_sequence must continue from 3 -> 4");
    assert.equal(result.auditBefore, 3, "triggers must NOT double-fire during import");
    assert.equal(result.auditAfter, 4, "migrated triggers MUST fire on subsequent writes");

    // Verify exact 64-bit BigInts survived round-trip into BotShardDO!
    const bigCheck = await client.shardSql(
      botId,
      [{ sql: "SELECT CAST(big_id AS TEXT) AS s FROM records WHERE id IN (1, 2, 3) ORDER BY id", kind: "query" }],
      true,
    );
    assert.deepEqual(
      bigCheck.results?.[0]?.rows?.map((r) => r.s),
      ["9223372036854775807", "-9223372036854775808", "9007199254740992"],
    );

    // Verify exportTo reconstructs a consistent SQLite file from BotShardDO with exact BigInts & BLOBs!
    const exportedPath = join(tmpDir, "reconstructed.sqlite");
    await migratedDb.exportTo(exportedPath);
    const recon = new DatabaseSync(exportedPath, { readOnly: true });
    const reconRows = recon.prepare("SELECT CAST(big_id AS TEXT) AS s FROM records ORDER BY id").all() as Array<{ s: string }>;
    assert.deepEqual(reconRows.map((r) => r.s), ["9223372036854775807", "-9223372036854775808", "9007199254740992", "12345"]);
    recon.close();

    // Migrate the guild shard too, then test deleteBot (destroy) wipes BOTH shards & bot_shard_storage!
    await store.migrateShard(guildShard);
    await store.destroy(botId);

    const { rows: remainingMeta } = await pgCtx.pool.query(
      "select shard_id from bot_shard_storage where shard_id = $1 or starts_with(shard_id, $1 || '--g')",
      [botId],
    );
    assert.equal(remainingMeta.length, 0);
    const afterBaseWipe = await client.shardSql(botId, [
      { sql: "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'records'", kind: "query" },
    ], true);
    assert.deepEqual(afterBaseWipe.results?.[0]?.rows, []);
    const afterGuildWipe = await client.shardSql(guildShard, [
      { sql: "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'g_state'", kind: "query" },
    ], true);
    assert.deepEqual(afterGuildWipe.results?.[0]?.rows, []);
  });

  // --------------------------------------------------------------------------
  // 4. Failure / Rollback Safety: Checksum mismatch & import error
  // --------------------------------------------------------------------------
  await t.test("rollback safety: checksum mismatch & import failure leave legacy DB intact and shard on legacy", async () => {
    const botId = "bot_rollback_safe";
    const legacyDb = await legacyStore.open(botId);
    await legacyDb.beginEvent();
    await legacyDb.sql.exec("CREATE TABLE vault (id INTEGER PRIMARY KEY, secret TEXT NOT NULL)", []);
    await legacyDb.sql.exec("INSERT INTO vault (id, secret) VALUES (1, 'precious-data')", []);
    await legacyDb.commitEvent();

    // 4a. Inject checksum mismatch on `finalize`
    const tamperedClient = Object.create(client) as WorkerdClient;
    tamperedClient.shardImport = async (shardId: string, req: WorkerdImportRequest) => {
      const resp = await client.shardImport(shardId, req);
      if (req.mode === "finalize" && resp.stats?.tables?.vault) {
        return {
          ...resp,
          stats: {
            ...resp.stats,
            tables: {
              ...resp.stats.tables,
              vault: { ...resp.stats.tables.vault, sha256: "0".repeat(64) },
            },
          },
        };
      }
      return resp;
    };

    const strictStore = new WorkerdBotStore({
      legacy: legacyStore,
      db: pgCtx.pool,
      ownership,
      client: tamperedClient,
      mode: "dual_lazy",
      fallbackToLegacyOnMigrationError: false,
    });

    await assert.rejects(
      () => strictStore.migrateShard(botId),
      (err: unknown) => err instanceof ShardMigrationError && /Checksum verification failed/.test(err.message),
    );

    // Partial DO shard MUST have been wiped!
    const doTables = await client.shardSql(botId, [
      { sql: "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'vault'", kind: "query" },
    ], true);
    assert.deepEqual(doTables.results?.[0]?.rows, []);

    // Postgres marker MUST remain 'legacy' with last_error recorded!
    const { rows: [rowA] } = await pgCtx.pool.query(
      "select storage_backend, last_error from bot_shard_storage where shard_id = $1",
      [botId],
    );
    assert.equal(rowA.storage_backend, "legacy");
    assert.match(rowA.last_error, /Checksum verification failed/);

    // 4b. Inject network/HTTP failure on `append`, with `dual_lazy` fallback enabled!
    const failingClient = Object.create(client) as WorkerdClient;
    failingClient.shardImport = async (shardId: string, req: WorkerdImportRequest) => {
      if (req.mode === "append") throw new Error("simulated network outage during append");
      return client.shardImport(shardId, req);
    };

    const fallbackStore = new WorkerdBotStore({
      legacy: legacyStore,
      db: pgCtx.pool,
      ownership,
      client: failingClient,
      mode: "dual_lazy",
      fallbackToLegacyOnMigrationError: true,
    });

    // `open` should gracefully fall back to legacy BotDatabase with ZERO data loss!
    const opened = await fallbackStore.open(botId);
    assert.equal(opened.isWorkerd, undefined);
    await opened.beginEvent();
    const legacyRows = await opened.sql.query("SELECT secret FROM vault WHERE id = 1", []);
    opened.abortEvent();
    assert.deepEqual(legacyRows, [{ secret: "precious-data" }]);

    // Shard still on 'legacy'!
    const { rows: [rowB] } = await pgCtx.pool.query(
      "select storage_backend from bot_shard_storage where shard_id = $1",
      [botId],
    );
    assert.equal(rowB.storage_backend, "legacy");

    // 4c. Retry with healthy client succeeds cleanly!
    const healthyStore = new WorkerdBotStore({
      legacy: legacyStore,
      db: pgCtx.pool,
      ownership,
      client,
      mode: "dual_lazy",
    });
    const migrated = await healthyStore.migrateShard(botId);
    assert.equal(migrated.status, "migrated");
    assert.equal(migrated.rowCount >= 1, true);

    await healthyStore.destroy(botId);
  });

  // --------------------------------------------------------------------------
  // 5. Concurrent requests during lazy migration coalesce cleanly
  // --------------------------------------------------------------------------
  await t.test("concurrent requests during lazy migration coalesce with zero duplicate imports or writes", async () => {
    const botId = "bot_concurrent_mig";
    const legacyDb = await legacyStore.open(botId);
    await legacyDb.beginEvent();
    await legacyDb.sql.exec("CREATE TABLE counters (k TEXT PRIMARY KEY NOT NULL, n INTEGER NOT NULL)", []);
    await legacyDb.sql.exec("INSERT INTO counters (k, n) VALUES ('hits', 10)", []);
    await legacyDb.commitEvent();

    let resetCalls = 0;
    let finalizeCalls = 0;
    const spyingClient = Object.create(client) as WorkerdClient;
    spyingClient.shardImport = async (shardId: string, req: WorkerdImportRequest) => {
      if (req.mode === "reset") {
        resetCalls++;
        // Small artificial delay so all concurrent callers race while migration is in flight!
        await new Promise((r) => setTimeout(r, 40));
      }
      if (req.mode === "finalize") finalizeCalls++;
      return client.shardImport(shardId, req);
    };

    const store = new WorkerdBotStore({
      legacy: legacyStore,
      db: pgCtx.pool,
      ownership,
      client: spyingClient,
      mode: "dual_lazy",
      fallbackToLegacyOnMigrationError: false,
    });

    // Fire 8 concurrent `open` calls simultaneously!
    const handles = await Promise.all(Array.from({ length: 8 }, () => store.open(botId)));
    assert.equal(resetCalls, 1, "concurrent lazy migrations must coalesce to exactly one reset");
    assert.equal(finalizeCalls, 1, "concurrent lazy migrations must coalesce to exactly one finalize");
    for (const h of handles) {
      assert.equal(h.isWorkerd, true);
      assert.equal(h, handles[0], "all concurrent callers should share the same WorkerdBotDatabase instance");
    }

    // Fire 5 concurrent increment events through the migrated WorkerdBotDatabase — verify turn serialization!
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        const db = handles[0]!;
        await db.beginEvent("interactive");
        await db.sql.exec("UPDATE counters SET n = n + 1 WHERE k = 'hits'", []);
        await db.commitEvent();
      }),
    );

    const db = handles[0]!;
    await db.beginEvent("background", { readOnly: true });
    const rows = await db.sql.query("SELECT n FROM counters WHERE k = 'hits'", []);
    db.abortEvent();
    assert.deepEqual(rows, [{ n: 15 }]);

    await store.destroy(botId);
  });

  // --------------------------------------------------------------------------
  // 6. Mode "workerd" + Ops endpoints (/ops/storage/status, /migrate, /sweep)
  // --------------------------------------------------------------------------
  await t.test("workerd mode + ops API (/ops/storage/status, /migrate, /sweep)", async () => {
    // Seed 2 legacy bots for sweep/canary testing.
    for (const id of ["bot_ops_canary", "bot_ops_sweep_1"]) {
      const db = await legacyStore.open(id);
      await db.beginEvent();
      await db.sql.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT)", []);
      await db.sql.exec("INSERT INTO t (id, val) VALUES (1, ?)", [id]);
      await db.commitEvent();
    }

    const store = new WorkerdBotStore({
      legacy: legacyStore,
      db: pgCtx.pool,
      ownership,
      client,
      mode: "workerd",
    });

    // Brand-new bot in "workerd" mode initializes directly on BotShardDO with ZERO bot_owners row!
    const freshId = "bot_brand_new_workerd";
    const freshDb = await store.open(freshId);
    assert.equal(freshDb.isWorkerd, true);
    assert.ok(freshDb instanceof WorkerdBotDatabase);
    const { rows: freshOwners } = await pgCtx.pool.query("select bot from bot_owners where bot = $1", [freshId]);
    assert.equal(freshOwners.length, 0);

    const ops = opsHandler({
      db: pgCtx.pool,
      token: "ops-secret-token",
      node: "node-stage21",
      storage: store,
    });
    const authHeaders = { authorization: "Bearer ops-secret-token", "content-type": "application/json" };

    // GET /ops/storage/status
    const statusRes1 = await ops(new Request("http://localhost/ops/storage/status", { headers: authHeaders }));
    assert.equal(statusRes1?.status, 200);
    const status1 = (await statusRes1!.json()) as { mode: string; counts: { workerd: number; legacyUnmigrated: number } };
    assert.equal(status1.mode, "workerd");
    assert.ok(status1.counts.legacyUnmigrated >= 2);

    // POST /ops/storage/migrate (canary single bot)
    const canaryRes = await ops(
      new Request("http://localhost/ops/storage/migrate", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ shardId: "bot_ops_canary" }),
      }),
    );
    assert.equal(canaryRes?.status, 200);
    const canaryBody = (await canaryRes!.json()) as { status: string; shardId: string };
    assert.equal(canaryBody.status, "migrated");
    assert.equal(canaryBody.shardId, "bot_ops_canary");

    // POST /ops/storage/sweep (dryRun first, then live sweep)
    const dryRes = await ops(
      new Request("http://localhost/ops/storage/sweep", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ dryRun: true, limit: 10 }),
      }),
    );
    assert.equal(dryRes?.status, 200);
    const dryBody = (await dryRes!.json()) as { dryRun: boolean; candidates: number; migrated: string[] };
    assert.equal(dryBody.dryRun, true);
    assert.ok(dryBody.candidates >= 1);
    assert.equal(dryBody.migrated.length, 0);

    const sweepRes = await ops(
      new Request("http://localhost/ops/storage/sweep", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ dryRun: false, limit: 10, concurrency: 2 }),
      }),
    );
    assert.equal(sweepRes?.status, 200);
    const sweepBody = (await sweepRes!.json()) as { migrated: string[]; failed: unknown[] };
    assert.ok(sweepBody.migrated.includes("bot_ops_sweep_1"));
    assert.equal(sweepBody.failed.length, 0);

    // Clean up test bots.
    await store.destroy(freshId);
    await store.destroy("bot_ops_canary");
    await store.destroy("bot_ops_sweep_1");
  });
});
