import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import type pg from "pg";
import { VersionBundleCache, Versions } from "../src/app/versions.ts";
import { hasPurchasesSchema, peekPurchasesSchema, primePurchasesSchema } from "../src/app/creator-sql.ts";
import { WorkerdBotDatabase, WorkerdBotStore } from "../src/storage/workerd-store.ts";
import type { WorkerdClient } from "../src/runtime/index.ts";
import {
  createWorkerIsolateCaches,
  createWorkerNode,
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

  it("rechecks a preview after another isolate wipes it, even on a reused handle", async () => {
    const knownMigrations = new Map<string, { fingerprint: string; verifiedAt: number }>();
    for (const id of ["bot--preview-1", "bot--preview-1--g123", "preview:bot:1"]) {
      let calls = 0;
      const client = { async shardMigrate() { calls++; return { applied: 1 }; } } as unknown as WorkerdClient;
      const open = () => new WorkerdBotDatabase(id, client, { knownMigrations });
      const db = open();
      const steps = ["create table t(id int)"];
      await db.migrate(steps);
      await db.migrate(steps);
      await open().migrate(steps);
      assert.equal(calls, 3);
      assert.equal(knownMigrations.has(id), false);
    }
  });

  it("invalidates the old live prefix when an append may have committed before a timeout", async () => {
    for (const knownMigrations of [undefined, new Map<string, { fingerprint: string; verifiedAt: number }>()]) {
      let calls = 0;
      const client = { async shardMigrate() {
        if (++calls === 2) throw new DOMException("timeout", "TimeoutError");
        return { applied: 1 };
      } } as unknown as WorkerdClient;
      const db = new WorkerdBotDatabase("bot", client, { knownMigrations });
      await db.migrate([]);
      await assert.rejects(db.migrate(["create table t(id int)"]), /timed out/);
      await db.migrate([]);
      assert.equal(calls, 3);
      await assert.rejects(db.migrate([], AbortSignal.abort(new Error("fenced"))), /fenced/);
    }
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

import { CfAnalyticsClient, type AnalyticsEngineDatasetLike } from "../src/analytics/cf-ae.ts";
import { createDirectoryHotCache, PgBotDirectory } from "../src/discord/pg-directory.ts";
import { DiscordApps, type ReadyAppCacheEntry } from "../src/discord/apps.ts";
import { SchedulerDO } from "../cloudflare-worker/src/scheduler-do.ts";
import type { DurableObjectStateLike, DurableObjectStorageLike } from "../cloudflare-worker/src/gateway-protocol.ts";
import { WorkerAesTokenVault } from "../cloudflare-worker/src/worker-node.ts";

class SimpleStorage implements DurableObjectStorageLike {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  setAlarmCalls = 0;
  async get<T = unknown>(key: string) { return this.data.get(key) as T | undefined; }
  async put<T = unknown>(key: string, value: T) { this.data.set(key, value); }
  async delete(key: string | string[]) {
    if (Array.isArray(key)) { let n = 0; for (const k of key) if (this.data.delete(k)) n++; return n; }
    return this.data.delete(key);
  }
  async list<T = unknown>() { return new Map<string, T>(); }
  async getAlarm() { return this.alarm; }
  async setAlarm(t: number | Date) { this.setAlarmCalls++; this.alarm = typeof t === "number" ? t : t.getTime(); }
  async deleteAlarm() { this.alarm = null; }
}

describe("Tier 2 zero-PG hot path, direct WAE binding, and SchedulerDO dynamic alarms", () => {
  it("CfAnalyticsClient writes directly to BOT_EVENTS_AE dataset with zero HTTP calls", async () => {
    const written: Array<{ indexes?: string[]; blobs?: string[]; doubles?: number[] }> = [];
    const directDataset: AnalyticsEngineDatasetLike = {
      writeDataPoint(point) { written.push(point); },
    };
    let fetchCalled = false;
    const client = new CfAnalyticsClient({
      directDataset,
      ingestUrl: "https://should-not-be-called.example/v1/analytics/ingest",
      fetch: async () => { fetchCalled = true; return new Response("no", { status: 500 }); },
    });
    assert.equal(client.canWrite, true);
    const accepted = await client.ingestBotEvents([
      {
        id: 42,
        bot: "bot-ae-1",
        version: 3,
        kind: "command",
        name: "ping",
        guild: "111",
        channel: "222",
        user_id: "333",
        ok: true,
        reason: null,
        error: null,
        user_chose: null,
        wall_ms: 12,
        cpu_ms: 2,
        acted: true,
        worked: false,
        node: "cf-worker",
        at: new Date("2026-12-01T14:00:00Z"),
      },
    ]);
    assert.equal(accepted, 1);
    assert.equal(fetchCalled, false, "direct BOT_EVENTS_AE binding must skip HTTP ingest hop");
    assert.equal(written.length, 1);
    assert.equal(written[0]!.blobs?.[0], "bot-ae-1");
    assert.equal(written[0]!.blobs?.[2], "used");
    assert.equal(written[0]!.doubles?.[0], 1);
  });

  it("DirectoryHotCache caches appBot, binding, bot, and guildBots across requests and invalidates on mutations", async () => {
    const cache = createDirectoryHotCache(15_000);
    let reads = 0;
    const fakeDb = {
      async query(sql: string) {
        if (sql.trimStart().startsWith("select ")) reads++;
        if (sql.includes("from discord_bots b left join bot_releases")) {
          return { rows: [{ bot: "b1", name: "Bot1", description: null, prefix: null, app: "app1", handlers: ["message"], message_events: null }], rowCount: 1 };
        }
        if (sql.includes("from discord_bindings where bot = $1 and guild = $2")) {
          return { rows: [{ channels: ["c1"], all_channels: false, all_auto: false, all_joined: false }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      async connect() {
        return {
          query: async (sql: string) => {
            if (sql.includes("from discord_bots b where b.bot = $1")) {
              return { rows: [{ bot: "b1", name: "Bot1", description: null, prefix: null, app: "app1" }], rowCount: 1 };
            }
            return { rows: [], rowCount: 1 };
          },
          release() {},
        };
      },
    } as unknown as pg.Pool;

    const d1 = new PgBotDirectory(fakeDb, undefined, fakeDb, cache);
    const appBot1 = await d1.appBot("app1");
    assert.equal(appBot1?.id, "b1");
    const bind1 = await d1.binding("b1", "g1");
    assert.deepEqual(bind1?.channels, ["c1"]);
    // `appBot()` also warmed `bot("b1")` -> 0 extra DB reads!
    const profile1 = await d1.bot("b1");
    assert.equal(profile1?.id, "b1");
    assert.equal(reads, 2);

    // Separate PgBotDirectory instance over shared cache -> 0 DB reads!
    const d2 = new PgBotDirectory(fakeDb, undefined, fakeDb, cache);
    assert.equal((await d2.appBot("app1"))?.id, "b1");
    assert.deepEqual((await d2.binding("b1", "g1"))?.channels, ["c1"]);
    assert.equal((await d2.bot("b1"))?.id, "b1");
    assert.equal(reads, 2, "warm directory reads must hit DirectoryHotCache");

    // Mutation (`unbind`) immediately invalidates binding & guildBots!
    await d2.unbind("b1", "g1");
    await d2.binding("b1", "g1");
    assert.equal(reads, 3, "unbind must invalidate cached binding immediately");
  });

  it("DiscordApps caches ready app metadata & in-memory token across requests and invalidates on markNeedsToken", async () => {
    const keyHex = "22".repeat(32);
    const vault = new WorkerAesTokenVault(keyHex);
    const sealed = await vault.seal("app-77", "secret-bot-token");
    const readyAppCache = new Map<string, { value: ReadyAppCacheEntry | null; expiresAt: number }>();
    let dbReads = 0;

    const fakeDb = {
      async query(sql: string) {
        if (sql.startsWith("select status, token")) {
          dbReads++;
          return {
            rows: [{ status: "ready", token: sealed, token_generation: 3, bot_user_id: "u77", name: "App77", owner: "o77" }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
    } as unknown as pg.Pool;

    const apps1 = new DiscordApps({
      db: fakeDb,
      vault,
      publicUrl: "https://bots.camelai.com",
      sharedApplicationId: "999",
      readyAppCache,
    });
    const r1 = await apps1.readReadyApp("app-77");
    assert.equal(r1?.token, "secret-bot-token");
    assert.equal(dbReads, 1);

    // Separate DiscordApps instance over shared cache -> 0 DB reads AND 0 AES decrypts!
    const apps2 = new DiscordApps({
      db: fakeDb,
      vault: {
        seal: vault.seal.bind(vault),
        open: async () => { throw new Error("vault.open should not be called on cache hit"); },
      },
      publicUrl: "https://bots.camelai.com",
      sharedApplicationId: "999",
      readyAppCache,
    });
    const client = await apps2.client("app-77");
    assert.equal(client.token, "secret-bot-token");
    assert.equal(client.generation, 3);
    assert.equal(dbReads, 1);

    // markNeedsToken invalidates immediately
    await apps2.markNeedsToken("app-77", 3, "4004");
    assert.equal(readyAppCache.has("app-77"), false);
  });

  it("directGatewayDispatch skips nodes & event_inbox on happy path, deduplicates rapid replays, and falls back to event_inbox on retry", async () => {
    const caches = createWorkerIsolateCaches();
    const sqlLog: string[] = [];
    const dispatched: string[] = [];
    let shouldRetry = false;

    const db = {
      async query(sql: string) {
        sqlLog.push(sql.trim().toLowerCase());
        if (sql.includes("from discord_bindings g join discord_bots b")) {
          return {
            rows: [
              {
                bot: "b-direct",
                name: "DirectBot",
                description: null,
                prefix: null,
                app: null,
                channels: ["200000000000000001"],
                all_channels: false,
                all_auto: false,
                capabilities: null,
                manifest: null,
                handlers: ["message"],
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
      async end() {},
    } as unknown as pg.Pool;

    const env: WorkerEnv = {
      INTERNAL_SECRET: "sec-direct",
      DISCORD_APPLICATION_ID: "500000000000000001",
      DISCORD_TOKEN: "tok",
    };

    const sendMsg = (id: string) =>
      handleWorkerRequest(
        new Request("https://internal/_internal/gateway/dispatch", {
          method: "POST",
          headers: { "content-type": "application/json", "x-internal-secret": "sec-direct" },
          body: JSON.stringify({
            source: "shared",
            shardId: 0,
            totalShards: 1,
            type: "MESSAGE_CREATE",
            data: {
              id,
              channel_id: "200000000000000001",
              guild_id: "100000000000000001",
              author: { id: "300000000000000001", username: "Ana" },
              content: "hello",
              mentions: [],
              mention_roles: [],
            },
            meta: { session: "s1", seq: 1 },
            receivedAt: Date.now(),
          }),
        }),
        env,
        undefined,
        {
          db,
          isolateCaches: caches,
          directGatewayDispatch: true,
          onDispatchEvent: async (ev, deliveryKey) => {
            dispatched.push(`${ev.bot}:${deliveryKey}`);
            if (shouldRetry) return { ran: false, reason: "transient", retry: true };
            return { ran: true, node: "cf-worker", outcome: { ok: true, wallMs: 1, logs: [] } };
          },
        },
      );

    // 1. Happy path: 0 inserts into `nodes`, 0 inserts into `event_inbox`!
    const r1 = await sendMsg("900000000000000001");
    assert.equal(r1.status, 200);
    assert.equal(dispatched.length, 1);
    assert.equal(sqlLog.some((s) => s.includes("into nodes") || s.includes("event_inbox")), false, "happy-path direct dispatch must skip nodes & event_inbox");

    // 2. Rapid same-isolate replay of exact same message ID is deduplicated with 0 dispatch & 0 PG queries!
    const sqlCountBeforeReplay = sqlLog.length;
    const rReplay = await sendMsg("900000000000000001");
    assert.equal(rReplay.status, 200);
    assert.equal((await rReplay.json() as { accepted: boolean }).accepted, false);
    assert.equal(dispatched.length, 1);
    assert.equal(sqlLog.length, sqlCountBeforeReplay, "warm replay must execute 0 PG queries");

    // 3. Retryable failure falls back durably to `event_inbox`!
    shouldRetry = true;
    const rRetry = await sendMsg("900000000000000002");
    assert.equal(rRetry.status, 200);
    assert.equal(sqlLog.some((s) => s.includes("insert into event_inbox")), true, "retryable failure must fall back to event_inbox");
  });

  it("SchedulerDO deduplicates /arm writes, re-arms from nextDueMs on alarm(), and suppresses 5s polling in runWorkerScheduled", async () => {
    let clock = 1_700_000_000_000;
    const storage = new SimpleStorage();
    let tickCount = 0;
    let nextDueResponse: number | null = 12_000;

    const ctx: DurableObjectStateLike = {
      storage,
      waitUntil(p) { void p.catch(() => {}); },
    };
    const scheduler = new SchedulerDO(
      ctx,
      {
        INTERNAL_SECRET: "sec-sched",
        DISPATCH_SERVICE: {
          fetch: async (input) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            assert.ok(url.endsWith("/_internal/scheduler/tick"));
            tickCount++;
            return new Response(JSON.stringify({ ok: true, claimed: 2, nextDueMs: nextDueResponse }), {
              headers: { "content-type": "application/json" },
            });
          },
        },
      },
      { now: () => clock },
    );

    // Auth fail-closed
    const denied = await scheduler.fetch(new Request("https://scheduler.internal/status"));
    assert.equal(denied.status, 403);

    // Arm at +10s -> writes alarm once; arming later (+20s) skips redundant storage write!
    const arm1 = await scheduler.fetch(
      new Request("https://scheduler.internal/arm", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-sched" },
        body: JSON.stringify({ atMs: clock + 10_000 }),
      }),
    );
    assert.equal(arm1.status, 200);
    assert.equal(storage.setAlarmCalls, 1);

    const armLater = await scheduler.fetch(
      new Request("https://scheduler.internal/arm", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-sched" },
        body: JSON.stringify({ atMs: clock + 20_000 }),
      }),
    );
    assert.equal((await armLater.json() as { armed: boolean }).armed, false);
    assert.equal(storage.setAlarmCalls, 1, "later alarm must not overwrite earlier armed alarm");

    // Alarm fires -> runs /_internal/scheduler/tick and re-arms for nextDueMs (12s)
    clock += 10_000;
    await scheduler.alarm();
    assert.equal(tickCount, 1);
    assert.equal(storage.alarm, clock + 12_000);

    // Rapid staggered repeating schedules (nextDueMs = 500ms) coalesce to >= 7.5s (<= 8 alarms/min, zero CF warning!)
    nextDueResponse = 500;
    clock += 12_000;
    await scheduler.alarm();
    assert.equal(tickCount, 2);
    assert.equal(storage.alarm, clock + 7_500);

    // Explicit one-shot alarm (`precise: true`) can still wake earlier (e.g. +2s) while within budget
    const preciseArm = await scheduler.fetch(
      new Request("https://scheduler.internal/arm", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-sched" },
        body: JSON.stringify({ atMs: clock + 2_000, precise: true }),
      }),
    );
    const preciseBody = (await preciseArm.json()) as { armed: boolean; alarmAt: number; minAtMs: number };
    assert.equal(preciseBody.alarmAt, clock + 2_000);
    assert.ok(Number.isFinite(preciseBody.minAtMs) && preciseBody.minAtMs <= preciseBody.alarmAt);

    // When nextDueMs >= 60s, no alarm is armed (minute cron reconciles it -> 0 idle wakeups!)
    nextDueResponse = 120_000;
    clock += 2_000;
    const callsBeforeIdle = storage.setAlarmCalls;
    await scheduler.alarm();
    assert.equal(tickCount, 3);
    assert.equal(storage.setAlarmCalls, callsBeforeIdle, "far-future schedule (>=60s) must rely on minute cron, not arm an alarm");

    // When nextDueMs is null (idle), no alarm is armed (0 idle polling!)
    nextDueResponse = null;
    clock += 60_000;
    await scheduler.alarm();
    assert.equal(tickCount, 4);
    assert.equal(storage.setAlarmCalls, callsBeforeIdle, "idle scheduler must arm zero alarms");

    // runWorkerScheduled with SCHEDULER bound skips the 11×5s schedule_claim queue jobs!
    const sentFast: unknown[] = [];
    const sentSlow: unknown[] = [];
    const schedCalls: string[] = [];
    await runWorkerScheduled(
      { cron: "* * * * *", scheduledTime: clock },
      {
        INTERNAL_SECRET: "sec-sched",
        JOBS_QUEUE: {
          send: async (b) => { sentFast.push(b); },
          sendBatch: async (items) => { for (const i of items) sentFast.push(i.body); },
        },
        SLOW_QUEUE: {
          send: async (b) => { sentSlow.push(b); },
          sendBatch: async (items) => { for (const i of items) sentSlow.push(i.body); },
        },
        SCHEDULER: {
          idFromName: (name) => ({ name, toString: () => name }),
          get: () => ({
            fetch: async (input) => {
              schedCalls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
              return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
            },
          }),
        },
      },
    );
    assert.equal(
      sentFast.filter((j) => (j as { kind?: string })?.kind === "schedule_claim").length,
      0,
      "runWorkerScheduled must skip the 11×5s schedule_claim polling jobs when SCHEDULER DO is bound",
    );
  });

  it("SchedulerDO enforces <=9 setAlarm writes per 60s sliding window under 25-bot precise burst storm and shares isolate arm state", async () => {
    let clock = 1_700_000_000_000;
    const setAlarmWallTimes: number[] = [];
    const baseStorage = new SimpleStorage();
    const storage: DurableObjectStorageLike = {
      get: (k) => baseStorage.get(k),
      put: (k, v) => baseStorage.put(k, v),
      delete: (k) => baseStorage.delete(k as string),
      list: () => baseStorage.list(),
      getAlarm: () => baseStorage.getAlarm(),
      async setAlarm(t: number | Date) {
        setAlarmWallTimes.push(clock);
        return baseStorage.setAlarm(t);
      },
      deleteAlarm: () => baseStorage.deleteAlarm(),
    };

    let tickCount = 0;
    const scheduler = new SchedulerDO(
      { storage, waitUntil(p) { void p.catch(() => {}); } },
      {
        INTERNAL_SECRET: "sec-burst",
        DISPATCH_SERVICE: {
          fetch: async () => {
            tickCount++;
            return new Response(JSON.stringify({ ok: true, claimed: 5, nextDueMs: 500 }), {
              headers: { "content-type": "application/json" },
            });
          },
        },
      },
      { now: () => clock },
    );

    let lastMinAtMs = Infinity;
    const simEnd = clock + 180_000;
    let botIndex = 0;
    while (clock < simEnd) {
      if (baseStorage.alarm !== null && clock >= baseStorage.alarm) {
        baseStorage.alarm = null;
        await scheduler.alarm();
      }
      // 25 bots hammering precise alarms at +1.5s..+5s every 500ms
      for (let i = 0; i < 3; i++) {
        const targetOffset = 1_500 + ((botIndex * 140) % 3_500);
        botIndex++;
        const armRes = await scheduler.fetch(
          new Request("https://scheduler.internal/arm", {
            method: "POST",
            headers: { "content-type": "application/json", "x-internal-secret": "sec-burst" },
            body: JSON.stringify({ atMs: clock + targetOffset, precise: true }),
          }),
        );
        const body = (await armRes.json()) as { armed: boolean; alarmAt: number; minAtMs: number };
        assert.ok(Number.isFinite(body.minAtMs) && body.minAtMs > 0);
        lastMinAtMs = body.minAtMs;
      }
      clock += 500;
    }

    assert.ok(tickCount >= 18, `expected >=18 ticks across 180s without stalling, got ${tickCount}`);
    assert.ok(Number.isFinite(lastMinAtMs));
    for (let i = 0; i < setAlarmWallTimes.length; i++) {
      const start = setAlarmWallTimes[i]!;
      const in60s = setAlarmWallTimes.filter((t) => t >= start && t < start + 60_000).length;
      assert.ok(in60s <= 9, `exceeded 9 setAlarm calls in 60s window at offset ${start}: count=${in60s}`);
    }

    // SeparateScheduler instance when idle still honors a single precise +2_000 alarm
    const idleStorage = new SimpleStorage();
    let idleClock = 1_700_100_000_000;
    const idleSched = new SchedulerDO(
      { storage: idleStorage, waitUntil(p) { void p.catch(() => {}); } },
      { INTERNAL_SECRET: "sec-idle" },
      { now: () => idleClock },
    );
    const singleRes = await idleSched.fetch(
      new Request("https://scheduler.internal/arm", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-idle" },
        body: JSON.stringify({ atMs: idleClock + 2_000, precise: true }),
      }),
    );
    const singleBody = (await singleRes.json()) as { alarmAt: number; minAtMs: number };
    assert.equal(singleBody.alarmAt, idleClock + 2_000);

    // Isolate-level schedulerArmState shares SchedulerDO's { alarmAt, minAtMs } across createWorkerNode instances
    const sharedCaches = createWorkerIsolateCaches();
    const rpcPayloads: Array<{ atMs: number; precise?: boolean }> = [];
    const bgPromises: Promise<unknown>[] = [];
    let isolateSchedAlarm: number | null = null;
    const schedBinding: DurableObjectNamespaceLike = {
      idFromName: (name) => ({ name, toString: () => name }),
      get: () => ({
        fetch: async (_input, init) => {
          const parsed = JSON.parse(String(init?.body)) as { atMs: number; precise?: boolean };
          rpcPayloads.push(parsed);
          // Pretend rolling pull-forward budget is exhausted after the first write: minAtMs = alarmAt
          const alarmAt = isolateSchedAlarm ?? Math.max(Date.now() + 7_500, parsed.atMs);
          isolateSchedAlarm = alarmAt;
          return new Response(JSON.stringify({ ok: true, armed: true, alarmAt, minAtMs: alarmAt }), {
            headers: { "content-type": "application/json" },
          });
        },
      }),
    };
    const fakeDb = { async query() { return { rows: [], rowCount: 0 }; }, async end() {} } as unknown as pg.Pool;
    const envWithSched: WorkerEnv = {
      INTERNAL_SECRET: "sec-iso",
      DISCORD_APPLICATION_ID: "500000000000000001",
      DISCORD_TOKEN: "tok",
      ENCRYPTION_KEY: "11".repeat(32),
      SCHEDULER: schedBinding,
    };

    const n1 = createWorkerNode(envWithSched, { db: fakeDb, isolateCaches: sharedCaches, background: (p) => { bgPromises.push(p); } });
    assert.ok(n1.schedules);
    n1.schedules.onSet?.(new Date(Date.now() + 10_000), "alarm");
    await Promise.all(bgPromises.splice(0));
    await n1.close();
    assert.equal(rpcPayloads.length, 1);

    // Second request in the same isolate asking for an even earlier alarm (e.g. +2s) is suppressed locally while minAtMs === alarmAt!
    const n2 = createWorkerNode(envWithSched, { db: fakeDb, isolateCaches: sharedCaches, background: (p) => { bgPromises.push(p); } });
    assert.ok(n2.schedules);
    n2.schedules.onSet?.(new Date(Date.now() + 2_000), "alarm");
    await Promise.all(bgPromises.splice(0));
    await n2.close();
    assert.equal(rpcPayloads.length, 1, "throttled minAtMs === alarmAt must suppress redundant /arm RPCs across requests in the same isolate");
  });
});
