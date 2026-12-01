import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import type pg from "pg";
import { VersionBundleCache, Versions } from "../src/app/versions.ts";
import { hasPurchasesSchema, peekPurchasesSchema, primePurchasesSchema } from "../src/app/creator-sql.ts";
import { WorkerdBotStore } from "../src/storage/workerd-store.ts";
import type { WorkerdClient } from "../src/runtime/index.ts";
import {
  createWorkerIsolateCaches,
  handleWorkerRequest,
  runWorkerScheduled,
  type DurableObjectNamespaceLike,
  type WorkerEnv,
} from "../cloudflare-worker/src/worker-node.ts";
import { createBotLimitsSync, createBotLimitsSyncState, type BotLimitsNamespaceLike } from "../cloudflare-worker/src/bot-limits-do.ts";
import { createBotChatBreakerState, WorkerBotChatBreaker } from "../cloudflare-worker/src/worker-bot-chat-breaker.ts";

function makeEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const rawPubHex = spki.subarray(spki.length - 32).toString("hex");
  return {
    publicKeyHex: rawPubHex,
    signRequest(body: string): Record<string, string> {
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = sign(null, Buffer.from(ts + body, "utf8"), privateKey).toString("hex");
      return {
        "content-type": "application/json",
        "x-signature-timestamp": ts,
        "x-signature-ed25519": sig,
      };
    },
  };
}

describe("Tier 1 hot-path isolate caches and enam locationHint", () => {
  it("VersionBundleCache shares immutable frozen bundles across separate Versions instances without re-querying DB", async () => {
    const cache = new VersionBundleCache(1024 * 1024, 2);
    let dbReads = 0;
    const fakeDb = {
      async query(_sql: string, params: unknown[]) {
        dbReads++;
        const [bot, version] = params as [string, number];
        return {
          rows: [
            {
              bot,
              version,
              script: `export default { onMessage() { return "${bot}-v${version}"; } };`,
              manifest: { name: bot },
              pages: null,
              source_map: null,
              blob_key: null,
              handlers: ["onMessage"],
              created_at: Date.now(),
            },
          ],
          rowCount: 1,
        };
      },
    } as unknown as pg.Pool;

    const v1 = new Versions(fakeDb, { bundleCache: cache });
    const loaded1 = await v1.shared("bot-a", 1);
    assert.ok(loaded1);
    assert.equal(dbReads, 1);

    // Separate request creates a fresh Versions over the shared plain-data cache -> 0 DB reads!
    const v2 = new Versions(fakeDb, { bundleCache: cache });
    const loaded2 = await v2.shared("bot-a", 1);
    assert.equal(loaded2, loaded1);
    assert.equal(dbReads, 1, "second Versions instance must hit shared VersionBundleCache");

    // LRU cap of 2 evicts oldest when 3rd entry is loaded
    await v2.shared("bot-b", 1);
    await v2.shared("bot-c", 1);
    assert.equal(cache.size, 2);
    assert.equal(cache.get("bot-a/1"), undefined);
    assert.ok(cache.get("bot-b/1"));
    assert.ok(cache.get("bot-c/1"));
  });

  it("WorkerdBotStore caches knownShards (with 5m TTL, skipping --preview-), knownMigrations, lastRecordedSize, and single-RPC delivered()", async () => {
    const knownShards = new Map<string, number>();
    const knownMigrations = new Map<string, { fingerprint: string; verifiedAt: number }>();
    const lastRecordedSize = new Map<string, { bytes: number; recordedAt: number }>();
    let shardInserts = 0;
    let snapshotWrites = 0;
    let migrateCalls = 0;
    const sqlQueries: string[] = [];
    let clock = 1_700_000_000_000;

    const fakeDb = {
      async query(sql: string) {
        if (sql.includes("insert into bot_shard_storage")) shardInserts++;
        if (sql.includes("insert into bot_snapshots")) snapshotWrites++;
        if (sql.includes("select shard_id from bot_shard_storage")) return { rows: [{ shard_id: "bot-1" }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
    } as unknown as pg.Pool;

    const fakeClient = {
      shardMigrate: async () => {
        migrateCalls++;
        return { applied: 1, databaseSizeBytes: 10_000 };
      },
      shardSql: async (_shard: string, ops: Array<{ sql: string }>) => {
        for (const op of ops) sqlQueries.push(op.sql);
        if (ops[0]!.sql.includes("_camel_deliveries")) {
          throw new Error("no such table: _camel_deliveries");
        }
        return { results: [{ rows: [] }] };
      },
      wipeShard: async () => {},
      close: () => {},
    } as unknown as WorkerdClient;

    // Request 1: cold open + migrate + recordSize + delivered() (single RPC, no sqlite_schema pre-check!)
    const s1 = new WorkerdBotStore({
      db: fakeDb,
      client: fakeClient,
      knownShards,
      knownMigrations,
      lastRecordedSize,
      now: () => clock,
    });
    const db1 = await s1.open("bot-1");
    await db1.migrate(["create table if not exists t(id int)"]);
    await db1.beginEvent();
    assert.equal(await db1.delivered("deliv-1"), false);
    db1.abortEvent();
    await s1.recordSize("bot-1", 10_000);
    await s1.close();
    assert.equal(shardInserts, 1);
    assert.equal(migrateCalls, 1);
    assert.equal(snapshotWrites, 1);
    assert.equal(sqlQueries.some((q) => q.includes("sqlite_schema")), false, "delivered() must skip extra sqlite_schema RPC");
    assert.equal(knownShards.has("bot-1"), true, "close() must preserve injected knownShards");

    // Request 2 (10s later, small byte delta): 0 bot_shard_storage inserts, 0 migrate RPCs, 0 bot_snapshots writes!
    clock += 10_000;
    const s2 = new WorkerdBotStore({
      db: fakeDb,
      client: fakeClient,
      knownShards,
      knownMigrations,
      lastRecordedSize,
      now: () => clock,
    });
    const db2 = await s2.open("bot-1");
    await db2.migrate(["create table if not exists t(id int)"]);
    await s2.recordSize("bot-1", 11_000);
    // Preview shards MUST NOT be cached in knownShards (avoids orphaning after cross-isolate resetPreviewServer)
    await s2.open("bot-1--preview-1--g123");
    await s2.open("bot-1--preview-1--g123");
    await s2.close();
    assert.equal(shardInserts, 3, "live shard hit cache; preview shard always registered");
    assert.equal(migrateCalls, 1, "warm migrate must hit knownMigrations cache");
    assert.equal(snapshotWrites, 1, "small delta within 5m must skip bot_snapshots write");

    // After 5m TTL expires, live shard revalidates cleanly
    clock += 5 * 60_000;
    const s3 = new WorkerdBotStore({
      db: fakeDb,
      client: fakeClient,
      knownShards,
      knownMigrations,
      lastRecordedSize,
      now: () => clock,
    });
    await s3.open("bot-1");
    assert.equal(shardInserts, 4, "expired TTL must revalidate knownShards");

    // destroy() evicts root AND child entries from all shared caches
    knownShards.set("bot-1--g999", clock);
    knownMigrations.set("bot-1--g999", { fingerprint: "abc", verifiedAt: clock });
    lastRecordedSize.set("bot-1--g999", { bytes: 123, recordedAt: clock });
    await s3.destroy("bot-1");
    await s3.close();
    assert.equal(knownShards.has("bot-1"), false);
    assert.equal(knownShards.has("bot-1--g999"), false);
    assert.equal(knownMigrations.has("bot-1"), false);
    assert.equal(knownMigrations.has("bot-1--g999"), false);
    assert.equal(lastRecordedSize.has("bot-1--g999"), false);
  });

  it("primePurchasesSchema & peekPurchasesSchema eliminate redundant to_regclass queries across fresh db pools", async () => {
    let queries = 0;
    const db1 = {
      async query() {
        queries++;
        return { rows: [{ ok: true }], rowCount: 1 };
      },
    } as unknown as pg.Pool;

    assert.equal(peekPurchasesSchema(db1), undefined);
    assert.equal(await hasPurchasesSchema(db1), true);
    assert.equal(peekPurchasesSchema(db1), true);
    assert.equal(queries, 1);

    // Fresh request db2 primed from isolate state executes 0 SQL queries!
    const db2 = {
      async query() {
        queries++;
        return { rows: [{ ok: true }], rowCount: 1 };
      },
    } as unknown as pg.Pool;
    primePurchasesSchema(db2, true);
    assert.equal(await hasPurchasesSchema(db2), true);
    assert.equal(queries, 1);
  });

  it("caches immutable BYO app publicKey for zero-DB PINGs while reading status/assignment fresh on real commands", async () => {
    const kp = makeEd25519Keypair();
    const appId = "999888777666555444";
    const caches = createWorkerIsolateCaches();
    let appLookups = 0;
    let currentBot: string | null = "byo-bot-1";

    const db = {
      async query(sql: string) {
        if (sql.includes("from discord_apps a")) {
          appLookups++;
          return {
            rows: [
              {
                public_key: kp.publicKeyHex,
                status: "ready",
                bot: currentBot,
                name: "CachedBot",
                description: null,
                prefix: null,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
      async end() {},
    } as unknown as pg.Pool;

    const env: WorkerEnv = { INTERNAL_SECRET: "sec-cache", DISCORD_TOKEN: "tok" };
    const pingBody = JSON.stringify({ type: 1 });

    // Request 1 (PING): cold miss -> 1 DB lookup populates immutable appPublicKeys
    const r1 = await handleWorkerRequest(
      new Request(`https://bots.camelai.com/interactions/${appId}`, {
        method: "POST",
        headers: kp.signRequest(pingBody),
        body: pingBody,
      }),
      env,
      undefined,
      { db, isolateCaches: caches },
    );
    assert.equal(r1.status, 200);
    assert.equal(appLookups, 1);

    // Request 2 (PING): warm publicKey -> 0 DB lookups!
    const r2 = await handleWorkerRequest(
      new Request(`https://bots.camelai.com/interactions/${appId}`, {
        method: "POST",
        headers: kp.signRequest(pingBody),
        body: pingBody,
      }),
      env,
      undefined,
      { db, isolateCaches: caches },
    );
    assert.equal(r2.status, 200);
    assert.equal(appLookups, 1, "second PING must verify via cached publicKey with 0 DB lookups");

    // App disconnects (bot becomes null) -> non-PING slash command STILL reads DB fresh (no stale cross-bot routing!)
    currentBot = null;
    const cmdBody = JSON.stringify({
      id: "123456789012345678",
      token: "tok-int",
      type: 2,
      data: { name: "ping" },
      guild_id: "111222333444555666",
      channel_id: "222333444555666777",
      member: { user: { id: "333444555666777888", username: "u" } },
    });
    const r3 = await handleWorkerRequest(
      new Request(`https://bots.camelai.com/interactions/${appId}`, {
        method: "POST",
        headers: kp.signRequest(cmdBody),
        body: cmdBody,
      }),
      env,
      undefined,
      { db, isolateCaches: caches },
    );
    assert.equal(r3.status, 200);
    assert.equal(appLookups, 2, "non-PING command must revalidate app status/bot assignment fresh");
    const body3 = (await r3.json()) as { data?: { content?: string } };
    assert.match(body3.data?.content ?? "", /needs its owner's attention/);
  });

  it("passes { locationHint: 'enam' } to GATEWAY_CONTROL, BOT_LIMITS, and WorkerBotChatBreaker", async () => {
    const hints: Array<{ ns: string; name: string; hint?: string }> = [];

    const gwNs: DurableObjectNamespaceLike = {
      idFromName: (name) => ({ name, toString: () => name }),
      get: (id, opts) => {
        hints.push({ ns: "GATEWAY_CONTROL", name: id.name ?? id.toString(), hint: opts?.locationHint });
        return {
          fetch: async () =>
            new Response(JSON.stringify({ ok: true, status: { intents: 38533 } }), {
              headers: { "content-type": "application/json" },
            }),
        };
      },
    };

    await runWorkerScheduled(
      { scheduledTime: Date.now() },
      { INTERNAL_SECRET: "s", SHARED_SHARD_COUNT: "1", GATEWAY_CONTROL: gwNs },
    );

    const limitsNs: BotLimitsNamespaceLike = {
      idFromName: (name) => ({ toString: () => name }),
      get: (id, opts) => {
        hints.push({ ns: "BOT_LIMITS", name: id.toString(), hint: opts?.locationHint });
        return {
          fetch: async () =>
            new Response(JSON.stringify({ windows: {} }), {
              headers: { "content-type": "application/json" },
            }),
        };
      },
    };
    const sync = createBotLimitsSync(
      limitsNs,
      { actions: { windows: () => ({}), merge: () => {} } },
      { state: createBotLimitsSyncState(), secret: "s" },
    );
    await sync.sync("bot-hint-1", "before");

    const breaker = new WorkerBotChatBreaker({
      namespace: limitsNs,
      secret: "s",
      state: createBotChatBreakerState(),
    });
    await breaker.sync("222333444555666777", "before");

    assert.deepEqual(hints, [
      { ns: "GATEWAY_CONTROL", name: "shared-shard-0", hint: "enam" },
      { ns: "BOT_LIMITS", name: "bot-hint-1", hint: "enam" },
      { ns: "BOT_LIMITS", name: "bot-chat:222333444555666777", hint: "enam" },
    ]);
  });
});
