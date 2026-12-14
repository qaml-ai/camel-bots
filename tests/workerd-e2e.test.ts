// End-to-end integration test: real camel-bots runtime (bundleBot, loadScript, runEvent, PRELUDE,
// WorkerdExec, WorkerdClient) talking to a real upstream cloudflare/workerd process running workerd/.
// Run with WORKERD_E2E=required. The CI workerd verification step uses the binary from the root
// npm lockfile and the built worker and QuickJS WASM. An opted-in run fails if any is missing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  bundleBot,
  DEFAULT_WORKERD_HTTP_TIMEOUT_MS,
  loadScript,
  runEvent,
  workerdBinary,
  WorkerdClient,
  WorkerdExec,
  WorkerdHttpError,
} from "../src/runtime/index.ts";
import { WorkerdBotDatabase } from "../src/storage/workerd-store.ts";
import type { BotEvent, BotHost, BotVersion, SqlRow, SqlValue } from "../src/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKERD_DIST = join(ROOT, "workerd", "dist");
const AUTH_TOKEN = "phase1-e2e-test-token-7f9a3e";

const workerdBin = workerdBinary();
const missing = [
  ...(!workerdBin || !existsSync(workerdBin) ? ["workerd binary"] : []),
  ...["worker.js", "quickjs.wasm"]
    .filter(file => !existsSync(join(WORKERD_DIST, file)))
    .map(file => `workerd/dist/${file}`),
];
const missingReason = `Missing workerd E2E prerequisites: ${missing.join(", ")}`;
const skip = process.env.WORKERD_E2E === "required" ? false : "Set WORKERD_E2E=required to run this suite";

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") return reject(new Error("no port"));
      const port = addr.port;
      s.close(err => err ? reject(err) : resolve(port));
    });
  });
}

function makeFakeHost() {
  const db = new DatabaseSync(":memory:");
  let txDepth = 0;
  const replies: unknown[] = [];
  const sent: unknown[] = [];
  const fetches: unknown[] = [];
  const host: BotHost = {
    sql: {
      exec: async (sql: string, params: SqlValue[]) => {
        const { changes, lastInsertRowid } = db.prepare(sql).run(...params);
        return { changes: Number(changes), lastInsertRowid: Number(lastInsertRowid) };
      },
      query: async (sql: string, params: SqlValue[]) => db.prepare(sql).all(...params) as SqlRow[],
      begin: async () => {
        txDepth++;
        db.exec(txDepth === 1 ? "BEGIN" : `SAVEPOINT sp_${txDepth}`);
        return txDepth;
      },
      commit: async (depth?: number) => {
        const d = depth ?? txDepth;
        db.exec(d === 1 ? "COMMIT" : `RELEASE SAVEPOINT sp_${d}`);
        txDepth = Math.max(0, d - 1);
      },
      rollback: async (depth?: number) => {
        const d = depth ?? txDepth;
        db.exec(d === 1 ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT sp_${d}; RELEASE SAVEPOINT sp_${d}`);
        txDepth = Math.max(0, d - 1);
      },
    },
    discord: {
      reply: async (_event: BotEvent, message: unknown) => { replies.push(message); return { id: "r1" }; },
      send: async (channel: string, message: unknown) => { sent.push({ channel, message }); return { id: "s1" }; },
    } as unknown as BotHost["discord"],
    fetch: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      fetches.push({ url, init });
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ echoed: url, authHeader: init?.headers?.["authorization"] ?? null }),
      };
    },
    secrets: {
      names: async () => ["API_KEY"],
      values: async () => ({ API_KEY: "super-secret-token-never-in-guest" }),
      load: async () => ({
        API_KEY: { value: "super-secret-token-never-in-guest", hosts: ["api.example.com"], inBody: false, shared: true },
      }),
    },
    ai: async (request: { prompt: string }) => ({ text: `AI:${request.prompt}` }),
    log: () => {},
  } as unknown as BotHost;
  return { host, db, replies, sent, fetches };
}

test("Phase 1 E2E: real camel-bots runtime over self-hosted workerd + QuickJS-NG WASM", { skip }, async t => {
  assert.ok(workerdBin && missing.length === 0, missingReason);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = mkdtempSync(join(tmpdir(), "camel-workerd-e2e-"));
  const capnpPath = join(WORKERD_DIST, `.e2e-${port}.capnp`);
  const storageDir = join(tmpDir, "do-storage");
  mkdirSync(storageDir, { recursive: true });
  const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "do-storage", disk = (path = "${storageDir}", writable = true)),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:${port}", http = (), service = "main"),
  ],
);

const mainWorker :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js"),
    (name = "quickjs.wasm", wasm = embed "quickjs.wasm"),
  ],
  compatibilityDate = "2026-04-01",
  durableObjectNamespaces = [
    (className = "BotShardDO", uniqueKey = "e2e-bot-shard-do", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-storage"),
  bindings = [
    (name = "BOT_SHARD_DO", durableObjectNamespace = "BotShardDO"),
    (name = "WORKERD_AUTH_TOKEN", text = "${AUTH_TOKEN}"),
  ],
);
`;
  writeFileSync(capnpPath, capnp);

  let proc: ChildProcess | undefined;
  const stderrChunks: string[] = [];
  const pool = new WorkerdExec({ url: baseUrl, authToken: AUTH_TOKEN, max: 16 });
  const client = new WorkerdClient({ url: baseUrl, authToken: AUTH_TOKEN });

  t.after(() => {
    pool.close();
    proc?.kill("SIGTERM");
    try { rmSync(capnpPath, { force: true }); } catch {}
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  proc = spawn(workerdBin, ["serve", capnpPath], {
    cwd: WORKERD_DIST,
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr?.on("data", chunk => stderrChunks.push(String(chunk)));

  const deadline = Date.now() + 10_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await client.ready();
      if (r.ready) { ready = true; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(ready, true, `workerd did not become ready. stderr: ${stderrChunks.join("")}`);

  await t.test("health, ready, and Bearer auth enforcement", async () => {
    const h = await client.health();
    assert.equal(h.ok, true);
    assert.equal(h.runtime, "workerd-quickjs");

    const badClient = new WorkerdClient({ url: baseUrl, authToken: "wrong-token" });
    await assert.rejects(() => badClient.shardInfo("auth-check"), (err: unknown) => {
      return err instanceof WorkerdHttpError && err.status === 401;
    });
  });

  await t.test("bundleBot + loadScript + runEvent (PRELUDE, SQL, KV, tx commit/rollback, secrets, Intl, Base64, source-map stack)", async () => {
    const botSource = `
      export const manifest = {
        commands: [{ name: "bank", description: "Bank ops" }],
        migrations: [
          "CREATE TABLE IF NOT EXISTS accounts (user_id TEXT PRIMARY KEY, coins INTEGER NOT NULL, badge BLOB)",
        ],
      };

      export default {
        async command(event: any, ctx: any) {
          const action = event.options?.action ?? "deposit";
          if (action === "deposit") {
            await ctx.sql.exec(
              "INSERT INTO accounts (user_id, coins, badge) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET coins = coins + excluded.coins",
              event.user.id,
              100,
              new Uint8Array([1, 2, 3, 4]),
            );
            // Inner rollback inside outer commit
            await ctx.sql.transaction(async (sql: any) => {
              await sql.exec("UPDATE accounts SET coins = coins + 50 WHERE user_id = ?", event.user.id);
              try {
                await sql.transaction(async (inner: any) => {
                  await inner.exec("UPDATE accounts SET coins = 999999 WHERE user_id = ?", event.user.id);
                  throw new Error("inner abort");
                });
              } catch {}
            });
            await ctx.kv.set("last_user", { id: event.user.id, formatted: new Intl.NumberFormat("en-US").format(1500) });
            const rows = await ctx.sql.query("SELECT coins, badge FROM accounts WHERE user_id = ?", event.user.id);
            const kvVal = await ctx.kv.get("last_user");
            const fetched = await ctx.fetch("https://api.example.com/check", {
              headers: { authorization: "Bearer " + ctx.secrets.API_KEY },
            });
            const b64 = (rows[0].badge as Uint8Array).toBase64();
            const parsed = JSON.parse(fetched.body);
            await ctx.reply({
              content: JSON.stringify({
                coins: rows[0].coins,
                b64,
                kvVal,
                secretExposedInGuest: ctx.secrets.API_KEY === "super-secret-token-never-in-guest",
                guestSawRedactedEcho: parsed.authHeader === "Bearer [hidden: secret API_KEY]",
                dateText: new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric" }).format(new Date(Date.UTC(2026, 10, 22))),
              }),
            });
            return;
          }
          if (action === "boom") {
            throw new Error("intentional bot crash");
          }
          if (action === "spectre") {
            const t0 = Date.now();
            const p0 = performance.now();
            let acc = 0;
            for (let i = 0; i < 20_000; i++) acc += i;
            await ctx.reply({
              content: JSON.stringify({
                acc,
                dateDelta: Date.now() - t0,
                perfDelta: performance.now() - p0,
                sab: typeof (globalThis as any).SharedArrayBuffer,
                wasm: typeof (globalThis as any).WebAssembly,
                rawFetch: typeof (globalThis as any).fetch,
              }),
            });
            return;
          }
          if (action === "loop") {
            while (true) {}
          }
          if (action === "oom") {
            const arr: Uint8Array[] = [];
            for (let i = 0; i < 200; i++) arr.push(new Uint8Array(1024 * 1024).fill(i));
            return;
          }
        },
      };
    `;

    const bundled = await bundleBot({ "bot.ts": botSource }, "bot.ts", { pool });
    assert.equal(bundled.manifest.commands?.[0]?.name, "bank");
    assert.deepEqual(bundled.handlers, ["command"]);

    const loaded = await loadScript(bundled.script, { pool, sourceMap: bundled.sourceMap });
    assert.equal(loaded.manifest.commands?.[0]?.name, "bank");

    const { host, replies, fetches } = makeFakeHost();
    for (const mig of bundled.manifest.migrations ?? []) {
      await host.sql.exec(mig, []);
    }

    const version: BotVersion = {
      bot: "bot-e2e",
      version: 1,
      script: bundled.script,
      sourceMap: bundled.sourceMap,
      manifest: bundled.manifest,
      createdAt: Date.now(),
    };

    const depositEvent: BotEvent = {
      kind: "command",
      bot: "bot-e2e",
      guild: "g1",
      channel: "c1",
      user: { id: "u1", name: "ada" },
      at: Date.now(),
      name: "bank",
      options: { action: "deposit" },
      interaction: { id: "i1", token: "secret-interaction-token" },
    };
    const outcome = await runEvent({ version, event: depositEvent, host, pool });
    assert.equal(outcome.ok, true, `deposit failed: ${outcome.error}`);
    assert.equal(replies.length, 1);
    const payload = JSON.parse((replies[0] as { content: string }).content);
    assert.equal(payload.coins, 150);
    assert.equal(payload.b64, Buffer.from([1, 2, 3, 4]).toString("base64"));
    assert.deepEqual(payload.kvVal, { id: "u1", formatted: "1,500" });
    assert.equal(payload.secretExposedInGuest, false);
    assert.equal(payload.guestSawRedactedEcho, true);
    assert.equal((fetches[0] as { init?: { headers?: Record<string, string> } }).init?.headers?.["authorization"], "Bearer super-secret-token-never-in-guest");
    assert.equal(payload.dateText, "2026");

    const boomOutcome = await runEvent({
      version,
      event: { ...depositEvent, options: { action: "boom" } },
      host,
      pool,
    });
    assert.equal(boomOutcome.ok, false);
    assert.match(boomOutcome.error ?? "", /intentional bot crash/);
    assert.match(boomOutcome.error ?? "", /bot\.ts:/);

    replies.length = 0;
    const spectreOutcome = await runEvent({
      version,
      event: { ...depositEvent, options: { action: "spectre" } },
      host,
      pool,
    });
    assert.equal(spectreOutcome.ok, true, `spectre test failed: ${spectreOutcome.error}`);
    const spectre = JSON.parse((replies[0] as { content: string }).content);
    assert.equal(spectre.dateDelta, 0);
    assert.equal(spectre.perfDelta, 0);
    assert.equal(spectre.sab, "undefined");
    assert.equal(spectre.wasm, "undefined");
    assert.equal(spectre.rawFetch, "undefined");

    const loopOutcome = await runEvent({
      version,
      event: { ...depositEvent, options: { action: "loop" } },
      host,
      pool,
      limits: { cpuMs: 250, wallMs: 5_000 },
    });
    assert.equal(loopOutcome.ok, false);
    assert.match(loopOutcome.error ?? "", /CPU limit|timed out/i);

    const oomOutcome = await runEvent({
      version,
      event: { ...depositEvent, options: { action: "oom" } },
      host,
      pool,
    });
    assert.equal(oomOutcome.ok, false, `expected OOM failure, got: ${JSON.stringify(oomOutcome)}`);
    assert.match(oomOutcome.error ?? "", /memory limit|out of memory/i);

    const recovery = await runEvent({
      version,
      event: { ...depositEvent, options: { action: "spectre" } },
      host,
      pool,
    });
    assert.equal(recovery.ok, true, `workerd failed to recover: ${recovery.error}`);
  });

  await t.test("BotShardDO native SQLite preview mode + nested tx + instant wipe", async () => {
    const shardId = "preview:e2e-bot:1";
    const shardPool = pool.scoped({ shard: shardId, nativeSql: true });

    await client.shardSql(shardId, [
      { sql: "CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)" },
    ]);

    const botSource = `
      export const manifest = {
        commands: [{ name: "note", description: "Save a note" }],
      };
      export default {
        async command(event: any, ctx: any) {
          await ctx.sql.transaction(async (sql: any) => {
            await sql.exec("INSERT INTO notes (body) VALUES (?)", event.options.text);
            try {
              await sql.transaction(async (inner: any) => {
                await inner.exec("INSERT INTO notes (body) VALUES (?)", "rolled-back");
                throw new Error("rollback inner");
              });
            } catch {}
          });
          const rows = await ctx.sql.query("SELECT body FROM notes ORDER BY id");
          await ctx.reply({ content: JSON.stringify(rows.map((r: any) => r.body)) });
        },
      };
    `;
    const bundled = await bundleBot({ "bot.ts": botSource }, "bot.ts", { pool });
    const { host, replies } = makeFakeHost();
    const version: BotVersion = {
      bot: "e2e-bot",
      version: 1,
      script: bundled.script,
      sourceMap: bundled.sourceMap,
      manifest: bundled.manifest,
      createdAt: Date.now(),
    };

    const ev: BotEvent = {
      kind: "command",
      bot: "e2e-bot",
      guild: "g1",
      channel: "c1",
      user: { id: "u1", name: "ada" },
      at: Date.now(),
      name: "note",
      options: { text: "hello from DO sqlite" },
      interaction: { id: "i2", token: "secret" },
    };
    const out1 = await runEvent({ version, event: ev, host, pool: shardPool });
    assert.equal(out1.ok, true, `nativeSql run failed: ${out1.error}`);
    assert.deepEqual(JSON.parse((replies[0] as { content: string }).content), ["hello from DO sqlite"]);

    const info = await client.shardInfo(shardId);
    assert.equal(info.shardId, shardId);
    assert.ok(info.databaseSizeBytes > 0);

    const wiped = await client.wipeShard(shardId);
    assert.equal(wiped.wiped, true);

    const afterWipe = await client.shardSql(shardId, [
      { sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='notes'" },
    ]);
    assert.deepEqual(afterWipe.results?.[0]?.rows, []);
  });

  await t.test("Real camel-bots renderSvg + encodePng via WorkerdExec + host", async () => {
    const src = `
      export const manifest = { commands: [{ name: "card", description: "Draw card" }] };
      export default {
        async command(_event: any, ctx: any) {
          const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#1e293b"/><text x="10" y="25" fill="#fff">Hi</text></svg>';
          const img = await ctx.images.renderSvg(svg, { name: "hi.png" });
          const px = new Uint8Array(4 * 4 * 4).fill(255);
          const sprite = await ctx.images.encodePng({ width: 4, height: 4, rgba: px, name: "dot.png" });
          await ctx.reply({ content: JSON.stringify({ svgName: img.name, spriteName: sprite.name }), files: [img, sprite] });
        },
      };
    `;
    const bundled = await bundleBot({ "bot.ts": src }, "bot.ts", { pool });
    const { host, replies } = makeFakeHost();
    const version: BotVersion = {
      bot: "bot-svg",
      version: 1,
      script: bundled.script,
      sourceMap: bundled.sourceMap,
      manifest: bundled.manifest,
      createdAt: Date.now(),
    };
    const ev: BotEvent = {
      kind: "command",
      bot: "bot-svg",
      guild: "g1",
      channel: "c1",
      user: { id: "u1", name: "ada" },
      at: Date.now(),
      name: "card",
      options: {},
      interaction: { id: "i3", token: "secret" },
    };
    const out = await runEvent({ version, event: ev, host, pool });
    assert.equal(out.ok, true, `renderSvg/encodePng failed: ${out.error}`);
    const r = replies[0] as { content: string; files?: Array<{ name: string; data: Uint8Array }> };
    assert.deepEqual(JSON.parse(r.content), { svgName: "hi.png", spriteName: "dot.png" });
    assert.equal(r.files?.length, 2);
    // PNG magic bytes 89 50 4e 47
    assert.deepEqual([...r.files![0]!.data.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.deepEqual([...r.files![1]!.data.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  });

  await t.test("Real camel-bots templates bundle cleanly via WorkerdExec loadScript", async () => {
    const templatePath = join(ROOT, "templates", "welcome", "bot.ts");
    if (!existsSync(templatePath)) return;
    const src = readFileSync(templatePath, "utf8");
    const bundled = await bundleBot({ "bot.ts": src }, "bot.ts", { pool });
    assert.ok(bundled.handlers.length > 0);
  });

  await t.test("BotShardDO transparently executes queries with >100 SQL bind variables (screener 900-param INSERT & missingColumnsSql)", async () => {
    const shardId = "preview:e2e-param-overflow:1";
    await client.wipeShard(shardId);

    // 1. Direct shardSql: 60 rows x 15 cols = 900 bind params (repro of screener saveTapeMany)
    const cols = Array.from({ length: 15 }, (_, i) => `c${i}`).join(", ");
    const rowPlaceholders = "(" + Array.from({ length: 15 }, () => "?").join(", ") + ")";
    const insertValues = Array.from({ length: 60 }, () => rowPlaceholders).join(", ");
    const insertParams: unknown[] = [];
    for (let r = 0; r < 60; r++) {
      insertParams.push(
        `TICK'${r}?`,
        r % 2 === 0 ? -r * 1.25 : r * 2.5,
        r === 0 ? null : r,
        r === 1 ? { $bigint: "-9223372036854775808" } : r === 2 ? { $bigint: "9223372036854775807" } : r * 10,
        r === 3 ? { $bytes: Buffer.from([0, 1, 2, 255]).toString("base64") } : "ok",
        r === 4 ? "x".repeat(5000) : "small",
        r === 5 ? "has\0nul" : "plain",
        -0,
        r + 8, r + 9, r + 10, r + 11, r + 12, r + 13, r + 14,
      );
    }

    const res = await client.shardSql(shardId, [
      { sql: `CREATE TABLE tape (${Array.from({ length: 15 }, (_, i) => `c${i}`).join(", ")})` },
      { sql: `INSERT INTO tape (${cols}) VALUES ${insertValues}`, params: insertParams, kind: "exec" },
      { sql: "SELECT COUNT(*) AS n FROM tape", kind: "query" },
      { sql: "SELECT c0, c1, c2, c3, c4, length(c5) AS l5, c6 FROM tape WHERE c0 IN (?,?,?,?,?,?)", params: ["TICK'0?", "TICK'1?", "TICK'2?", "TICK'3?", "TICK'4?", "TICK'5?"], kind: "query" },
    ]);
    assert.equal((res.results![2] as { rows: Array<{ n: number }> }).rows[0]!.n, 60);
    const sampleRows = (res.results![3] as { rows: Array<Record<string, unknown>> }).rows;
    assert.equal(sampleRows.length, 6);
    assert.equal(sampleRows[0]!.c0, "TICK'0?");
    assert.equal(sampleRows[0]!.c2, null);
    assert.equal(sampleRows[1]!.c1, 2.5);
    assert.deepEqual(sampleRows[3]!.c4, { $bytes: Buffer.from([0, 1, 2, 255]).toString("base64") });
    assert.equal(sampleRows[4]!.l5, 5000);
    assert.equal(sampleRows[5]!.c6, "has\0nul");

    // 2. Repro of missingColumnsSql with 120 (table, col) pairs = 240 bind params
    const pairs: Array<[string, string]> = Array.from({ length: 120 }, (_, i) => [
      "tape",
      i < 15 ? `c${i}` : `missing_col_${i}`,
    ]);
    const valuesSql = pairs.map(() => "(?, ?)").join(", ");
    const missingSql =
      `with d(t, c) as (values ${valuesSql}) ` +
      "select d.t, d.c from d join sqlite_schema m on m.type = 'table' and lower(m.name) = d.t " +
      "where not exists (select 1 from pragma_table_xinfo(m.name) p where lower(p.name) = d.c)";
    const schemaRes = await client.shardSql(
      shardId,
      [{ sql: missingSql, params: pairs.flat(), kind: "query" }],
      true,
    );
    const missingRows = (schemaRes.results![0] as { rows: Array<{ t: string; c: string }> }).rows;
    assert.equal(missingRows.length, 105);
    const missingSet = new Set(missingRows.map((r) => r.c));
    assert.equal(missingSet.has("missing_col_15"), true);
    assert.equal(missingSet.has("missing_col_119"), true);
    assert.equal(missingSet.has("c0"), false);

    // 3. Negative literal adjacent to unary minus (`SELECT -?`) + comments + NativeSqlSession inside runEvent
    const negRows = Array.from({ length: 105 }, () => "(?)").join(", ");
    const negParams = [-5, ...Array.from({ length: 105 }, () => 1)];
    const negRes = await client.shardSql(
      shardId,
      [{ sql: `WITH nums(v) AS (VALUES ${negRows}) SELECT -? + SUM(v) AS total /* ? in comment */ FROM nums`, params: [...negParams.slice(1), negParams[0]], kind: "query" }],
      true,
    );
    assert.equal((negRes.results![0] as { rows: Array<{ total: number }> }).rows[0]!.total, 110);

    const src = `
      export const manifest = { commands: [{ name: "bulk", description: "Bulk SQL" }] };
      export default {
        async command(_event: any, ctx: any) {
          await ctx.sql.exec("CREATE TABLE IF NOT EXISTS items (k TEXT PRIMARY KEY, v INTEGER)");
          const ph = Array.from({ length: 120 }, () => "(?, ?)").join(", ");
          const params: Array<string | number> = [];
          for (let i = 0; i < 120; i++) params.push("k" + i, -i);
          await ctx.sql.exec("INSERT OR REPLACE INTO items (k, v) VALUES " + ph, ...params);
          const rows = await ctx.sql.query("SELECT COUNT(*) AS n, MIN(v) AS mn FROM items");
          await ctx.reply({ content: JSON.stringify(rows[0]) });
        },
      };
    `;
    const bundled = await bundleBot({ "bot.ts": src }, "bot.ts", { pool });
    const { host, replies } = makeFakeHost();
    const version: BotVersion = {
      bot: "e2e-param-overflow",
      version: 1,
      script: bundled.script,
      sourceMap: bundled.sourceMap,
      manifest: bundled.manifest,
      createdAt: Date.now(),
    };
    const ev: BotEvent = {
      kind: "command",
      bot: "e2e-param-overflow",
      guild: "g1",
      channel: "c1",
      user: { id: "u1", name: "ada" },
      at: Date.now(),
      name: "bulk",
      options: {},
      interaction: { id: "i-bulk", token: "secret" },
    };
    const out = await runEvent({
      version,
      event: ev,
      host,
      pool: pool.scoped({ shard: shardId, nativeSql: true }),
    });
    assert.equal(out.ok, true, `bulk nativeSql failed: ${out.error}`);
    assert.equal(out.sqlWrote, true, "nativeSql INSERT must report sqlWrote: true");
    assert.deepEqual(JSON.parse((replies[0] as { content: string }).content), { n: 120, mn: -119 });

    await client.wipeShard(shardId);
  });

  await t.test("nativeSql releases a query over the row limit before the next DROP TABLE", async () => {
    const shard = "e2e-cursor-rows";
    await client.shardSql(shard, [{ sql: "CREATE TABLE scratch(n)" }, { sql: "INSERT INTO scratch VALUES (1)" }]);
    const src = `
      export const manifest = { commands: [{ name: "cleanup", description: "Clean up" }] };
      export default {
        async command(_event: any, ctx: any) {
          let error = "";
          try {
            await ctx.sql.query("WITH RECURSIVE seq(n) AS (SELECT n FROM scratch UNION ALL SELECT n+1 FROM seq WHERE n < 10005) SELECT n FROM seq");
          } catch (e) { error = String(e); }
          if (!error.includes("more than 10000 rows")) throw new Error("Expected row limit, got " + error);
          await ctx.sql.exec("DROP TABLE scratch");
        },
      };
    `;
    const bundled = await bundleBot({ "bot.ts": src }, "bot.ts", { pool });
    const out = await runEvent({
      version: { ...bundled, bot: shard, version: 1, createdAt: Date.now() },
      event: {
        kind: "command", bot: shard, name: "cleanup", guild: "g1", channel: "c1", at: Date.now(),
        user: { id: "u1", name: "ada" }, options: {}, interaction: { id: "i-cleanup", token: "test" },
      },
      host: makeFakeHost().host,
      pool: pool.scoped({ shard, nativeSql: true }),
    });
    assert.equal(out.ok, true, out.error);
  });

  await t.test("shardSql releases a query over the byte limit before the next DROP TABLE", async () => {
    const shard = "e2e-cursor-bytes";
    await client.shardSql(shard, [
      { sql: "CREATE TABLE scratch(n)" },
      { sql: "INSERT INTO scratch VALUES (1),(2),(3),(4),(5),(6),(7)" },
    ]);
    await assert.rejects(
      client.shardSql(shard, [{ sql: "SELECT hex(zeroblob(500000)) FROM scratch" }]),
      /more than 4194304 bytes/,
    );
    await client.shardSql(shard, [{ sql: "DROP TABLE scratch" }]);
  });

  await t.test("nativeSql reports sqlWrote accurately for writes, reads, 0-row updates, and rolled-back transactions", async () => {
    const shardId = `e2e-sql-wrote-${Date.now()}`;
    const src = `
      export const manifest = {
        commands: [
          { name: "write", description: "Write a row" },
          { name: "read", description: "Read only" },
          { name: "noop_update", description: "0-row update" },
          { name: "rollback", description: "Rolled-back write" },
        ],
      };
      export default {
        async command(event: any, ctx: any) {
          if (event.name === "write") {
            await ctx.sql.exec("CREATE TABLE IF NOT EXISTS xp (u TEXT PRIMARY KEY, n INTEGER)");
            await ctx.sql.exec("INSERT OR REPLACE INTO xp (u, n) VALUES (?, ?)", "u1", 10);
          } else if (event.name === "read") {
            await ctx.sql.query("SELECT * FROM xp");
          } else if (event.name === "noop_update") {
            await ctx.sql.exec("UPDATE xp SET n = 99 WHERE u = ?", "does-not-exist");
          } else if (event.name === "rollback") {
            try {
              await ctx.sql.transaction(async () => {
                await ctx.sql.exec("INSERT OR REPLACE INTO xp (u, n) VALUES (?, ?)", "u2", 20);
                throw new Error("abort tx");
              });
            } catch {}
          }
        },
      };
    `;
    const bundled = await bundleBot({ "bot.ts": src }, "bot.ts", { pool });
    const version: BotVersion = {
      bot: "e2e-sql-wrote",
      version: 1,
      script: bundled.script,
      sourceMap: bundled.sourceMap,
      manifest: bundled.manifest,
      createdAt: Date.now(),
    };
    const call = async (name: string) => {
      const { host } = makeFakeHost();
      return runEvent({
        version,
        event: {
          kind: "command",
          bot: "e2e-sql-wrote",
          guild: "g1",
          channel: "c1",
          user: { id: "u1", name: "ada" },
          at: Date.now(),
          name,
          options: {},
          interaction: { id: `i-${name}`, token: "secret" },
        },
        host,
        pool: pool.scoped({ shard: shardId, nativeSql: true }),
      });
    };

    const writeOut = await call("write");
    assert.equal(writeOut.ok, true, writeOut.error);
    assert.equal(writeOut.sqlWrote, true);

    const readOut = await call("read");
    assert.equal(readOut.ok, true, readOut.error);
    assert.equal(readOut.sqlWrote, undefined);

    const noopOut = await call("noop_update");
    assert.equal(noopOut.ok, true, noopOut.error);
    assert.equal(noopOut.sqlWrote, undefined);

    const rbOut = await call("rollback");
    assert.equal(rbOut.ok, true, rbOut.error);
    assert.equal(rbOut.sqlWrote, undefined);

    await client.wipeShard(shardId);
  });

  await t.test("readOnly shardSql bypasses write-turn queue and nativeSql atomically records delivery without extra HTTP commit", async () => {
    assert.equal(DEFAULT_WORKERD_HTTP_TIMEOUT_MS, 45_000);
    const shardId = `e2e-turn-delivery-${Date.now()}`;
    await client.wipeShard(shardId);

    // Seed committed row + an expired delivery (>30 days old)
    await client.shardSql(shardId, [
      { sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)" },
      { sql: "INSERT INTO items (id, body) VALUES (1, 'committed')" },
      { sql: "CREATE TABLE _camel_deliveries (id TEXT PRIMARY KEY NOT NULL, at INTEGER NOT NULL)" },
      { sql: "INSERT INTO _camel_deliveries (id, at) VALUES ('expired-del', ?)", params: [Date.now() - 31 * 24 * 3600_000], kind: "exec" },
    ], false, { trusted: true });

    const src = `
      export const manifest = {
        commands: [
          { name: "slow", description: "Stage write then await host fetch" },
          { name: "fail", description: "Stage write then throw" },
          { name: "noop", description: "No SQL writes" },
        ],
      };
      export default {
        async command(event: any, ctx: any) {
          if (event.name === "slow") {
            await ctx.sql.exec("INSERT INTO items (id, body) VALUES (2, 'uncommitted-yet')");
            await ctx.fetch("https://slow.invalid/wait");
          } else if (event.name === "fail") {
            await ctx.sql.exec("INSERT INTO items (id, body) VALUES (3, 'should-rollback')");
            throw new Error("boom");
          }
          await ctx.reply("ok:" + event.name);
        },
      };
    `;
    const bundled = await bundleBot({ "bot.ts": src }, "bot.ts", { pool });
    const version: BotVersion = {
      bot: "e2e-turn-delivery",
      version: 1,
      script: bundled.script,
      sourceMap: bundled.sourceMap,
      manifest: bundled.manifest,
      createdAt: Date.now(),
    };

    let releaseFetch!: () => void;
    let fetchEntered!: () => void;
    const fetchEnteredPromise = new Promise<void>((resolve) => { fetchEntered = resolve; });
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });

    const { host } = makeFakeHost();
    host.fetch = async () => {
      fetchEntered();
      await fetchGate;
      return { status: 200, headers: {}, body: "{}" };
    };

    // Start slow write event holding BotShardDO turnTail with atomic delivery param
    const slowPromise = runEvent({
      version,
      event: {
        kind: "command", bot: "e2e-turn-delivery", guild: "g1", channel: "c1",
        user: { id: "u1", name: "ada" }, at: Date.now(), name: "slow", options: {},
        interaction: { id: "i-slow", token: "secret" },
      },
      host,
      pool: pool.scoped({ shard: shardId, nativeSql: true, delivery: "del-slow-1" }),
    });

    await fetchEnteredPromise;

    // While slow event holds turnTail, a readOnly shardSql (like delivered()) must return immediately
    // and observe ONLY committed state (id=1), never the uncommitted staged insert (id=2).
    const readStarted = performance.now();
    const roRes = await client.shardSql(
      shardId,
      [
        { sql: "SELECT id, body FROM items ORDER BY id", kind: "query" },
        { sql: "SELECT 1 AS ok FROM _camel_deliveries WHERE id = ?", params: ["del-slow-1"], kind: "query" },
      ],
      true,
    );
    const readElapsedMs = performance.now() - readStarted;
    assert.ok(readElapsedMs < 500, `readOnly shardSql blocked behind write turn (${readElapsedMs.toFixed(0)}ms)`);
    assert.deepEqual(roRes.results?.[0]?.rows, [{ id: 1, body: "committed" }]);
    assert.deepEqual(roRes.results?.[1]?.rows, []);

    // Release slow event -> commits item 2 + del-slow-1 atomically and prunes expired-del
    const origLog = console.log;
    const execLogs: Record<string, unknown>[] = [];
    console.log = (...args: unknown[]) => {
      if (typeof args[0] === "string") {
        try {
          const parsed = JSON.parse(args[0]) as Record<string, unknown>;
          if (parsed?.type === "workerd_exec_done") execLogs.push(parsed);
        } catch {}
      }
      origLog(...args);
    };
    let slowOut: Awaited<typeof slowPromise>;
    try {
      releaseFetch();
      slowOut = await slowPromise;
    } finally {
      console.log = origLog;
    }
    assert.equal(slowOut.ok, true, slowOut.error);
    assert.equal(slowOut.sqlWrote, true);
    assert.equal(slowOut.deliveryRecorded, true);
    const slowLog = execLogs.find((l) => l.shard === shardId);
    assert.ok(slowLog, "expected workerd_exec_done log with SQL metering");
    assert.ok(typeof slowLog.sqlStmts === "number" && slowLog.sqlStmts >= 1, `sqlStmts=${slowLog.sqlStmts}`);
    assert.ok(typeof slowLog.sqlRowsWritten === "number" && slowLog.sqlRowsWritten >= 1, `sqlRowsWritten=${slowLog.sqlRowsWritten}`);
    assert.ok(typeof slowLog.sqlDryRowsWritten === "number" && slowLog.sqlDryRowsWritten >= 1, `sqlDryRowsWritten=${slowLog.sqlDryRowsWritten}`);
    assert.ok(typeof slowLog.sqlDeliveryRowsWritten === "number" && slowLog.sqlDeliveryRowsWritten >= 2, `sqlDeliveryRowsWritten=${slowLog.sqlDeliveryRowsWritten}`);
    assert.ok(typeof slowLog.sqlRowsRead === "number" && slowLog.sqlRowsRead >= 0, `sqlRowsRead=${slowLog.sqlRowsRead}`);

    const afterSlow = await client.shardSql(
      shardId,
      [
        { sql: "SELECT id, body FROM items ORDER BY id", kind: "query" },
        { sql: "SELECT id FROM _camel_deliveries ORDER BY id", kind: "query" },
        { sql: "EXPLAIN QUERY PLAN SELECT id FROM _camel_deliveries WHERE at < ? LIMIT 250", params: [0], kind: "query" },
      ],
      true,
    );
    assert.deepEqual(afterSlow.results?.[0]?.rows, [{ id: 1, body: "committed" }, { id: 2, body: "uncommitted-yet" }]);
    assert.deepEqual(afterSlow.results?.[1]?.rows, [{ id: "del-slow-1" }], "atomic delivery recorded and expired pruned");
    const planText = JSON.stringify(afterSlow.results?.[2]?.rows ?? []);
    assert.match(planText, /_camel_deliveries_at/, `delivery prune must use _camel_deliveries_at index, got: ${planText}`);

    // A handler with zero SQL writes still atomically records its delivery and reports sqlWrote=undefined
    const noopOut = await runEvent({
      version,
      event: {
        kind: "command", bot: "e2e-turn-delivery", guild: "g1", channel: "c1",
        user: { id: "u1", name: "ada" }, at: Date.now(), name: "noop", options: {},
        interaction: { id: "i-noop", token: "secret" },
      },
      host: makeFakeHost().host,
      pool: pool.scoped({ shard: shardId, nativeSql: true, delivery: "del-noop-1" }),
    });
    assert.equal(noopOut.ok, true, noopOut.error);
    assert.equal(noopOut.sqlWrote, undefined);
    assert.equal(noopOut.deliveryRecorded, true);

    // Skipping delivery in commitEvent when deliveryRecorded is true makes 0 HTTP shardSql calls
    let httpSqlCalls = 0;
    const countingClient = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === "shardSql") {
          return (...args: Parameters<WorkerdClient["shardSql"]>) => {
            httpSqlCalls++;
            return target.shardSql(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const dbHandle = new WorkerdBotDatabase(shardId, countingClient);
    await dbHandle.beginEvent("interactive");
    assert.equal(await dbHandle.delivered("del-noop-1"), true);
    httpSqlCalls = 0;
    await dbHandle.commitEvent();
    assert.equal(httpSqlCalls, 0, "commitEvent without fallback delivery makes 0 HTTP shardSql calls");

    // A failed staged turn rolls back its writes and leaves delivery recording to the dispatcher.
    const failedEvent: BotEvent = {
      kind: "command", bot: "e2e-turn-delivery", guild: "g1", channel: "c1",
      user: { id: "u1", name: "ada" }, at: Date.now(), name: "fail", options: {},
      interaction: { id: "i-fail", token: "secret" },
    };
    const runFailedEvent = () => runEvent({
      version,
      event: failedEvent,
      host: makeFakeHost().host,
      pool: pool.scoped({ shard: shardId, nativeSql: true, delivery: "del-fail-1" }),
    });
    const failOut = await runFailedEvent();
    assert.equal(failOut.ok, false);
    assert.match(failOut.error ?? "", /\bboom\b/);
    assert.equal(failOut.deliveryRecorded, undefined);
    const afterFail = await client.shardSql(
      shardId,
      [
        { sql: "SELECT id FROM items WHERE id = 3", kind: "query" },
        { sql: "SELECT id FROM _camel_deliveries WHERE id = 'del-fail-1'", kind: "query" },
      ],
      true,
    );
    assert.deepEqual(afterFail.results?.[0]?.rows, []);
    assert.deepEqual(afterFail.results?.[1]?.rows, []);

    await dbHandle.beginEvent("interactive");
    await dbHandle.commitEvent({ delivery: "del-fail-1" });
    assert.equal(httpSqlCalls, 1, "the fallback delivery takes one HTTP shardSql call");
    await dbHandle.beginEvent("interactive", { readOnly: true });
    assert.equal(await dbHandle.delivered("del-fail-1"), true);
    dbHandle.abortEvent();
    const replayOut = await runFailedEvent();
    assert.equal(replayOut.ok, true, replayOut.error);
    assert.equal(replayOut.alreadyDelivered, true);

    await dbHandle.close();
    await client.wipeShard(shardId);
  });
});
