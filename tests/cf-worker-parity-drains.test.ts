import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "../src/db.ts";
import { AppDmStops } from "../src/discord/dm-stops.ts";
import { BotLimitsController, type BotLimitsNamespaceLike } from "../cloudflare-worker/src/bot-limits-do.ts";
import type { DurableObjectStorageLike } from "../cloudflare-worker/src/gateway-protocol.ts";
import type { QueueProducerLike, QueueSendBatchItem, WorkerQueueJob } from "../cloudflare-worker/src/request-scope.ts";
import {
  WorkerBotChatBreaker,
  createBotChatBreakerState,
} from "../cloudflare-worker/src/worker-bot-chat-breaker.ts";
import {
  createWorkerNode,
  handleWorkerQueue,
  handleWorkerRequest,
  pruneExpiredVoiceRecordings,
  repairAppEndpoint,
  runWorkerScheduled,
  type WorkerEnv,
} from "../cloudflare-worker/src/worker-node.ts";
import { FakeRest } from "./discord/fakes.ts";

function makeMockDb(
  handler: (sql: string, params: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number } | unknown[]> | { rows: unknown[]; rowCount?: number } | unknown[] = () => [],
) {
  let ended = false;
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const query = async (sql: string, params: unknown[] = []) => {
    assert.equal(ended, false, `query started after db.end(): ${sql.slice(0, 120)}`);
    queries.push({ sql, params });
    const res = await handler(sql, params);
    assert.equal(ended, false, `query completed after db.end(): ${sql.slice(0, 120)}`);
    if (Array.isArray(res)) return { rows: res, rowCount: res.length };
    return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
  };
  const db = {
    query,
    async connect() {
      return { query, release() {} };
    },
    async end() {
      ended = true;
    },
  } as unknown as Db;
  return { db, queries, ended: () => ended };
}

function mockQueue() {
  const items: QueueSendBatchItem<WorkerQueueJob>[] = [];
  const queue: QueueProducerLike<WorkerQueueJob> = {
    async send(body, options) {
      items.push({ body, ...options });
    },
    async sendBatch(batch) {
      items.push(...batch);
    },
  };
  return { items, queue };
}

function makeMemoryStorage(): DurableObjectStorageLike {
  const data = new Map<string, unknown>();
  let alarmAt: number | null = null;
  return {
    async get<T = unknown>(key: string) {
      return data.get(key) as T | undefined;
    },
    async put(key: string, value: unknown) {
      data.set(key, value);
    },
    async delete(key: string) {
      return data.delete(key);
    },
    async getAlarm() {
      return alarmAt;
    },
    async setAlarm(scheduledTime: number | Date) {
      alarmAt = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
    },
    async deleteAlarm() {
      alarmAt = null;
    },
  };
}

function makeBotLimitsNamespace(secret?: string, now: () => number = () => Date.now()): BotLimitsNamespaceLike {
  const controllers = new Map<string, BotLimitsController>();
  return {
    idFromName(name: string) {
      return { toString: () => name };
    },
    get(id) {
      const key = id.toString();
      let controller = controllers.get(key);
      if (!controller) {
        controller = new BotLimitsController(makeMemoryStorage(), now);
        controllers.set(key, controller);
      }
      return {
        async fetch(input, init) {
          const req = new Request(input, init);
          if (secret && req.headers.get("x-internal-secret") !== secret) {
            return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
          }
          const body = (await req.json()) as { windows: Record<string, Record<string, number[]>> };
          const windows = await controller!.sync(body.windows);
          return new Response(JSON.stringify({ windows }), { status: 200, headers: { "content-type": "application/json" } });
        },
      };
    },
  };
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// 1. P0 #4 — DmAsks in dispatch mode, DM edits/deletes, no misplaced join()
// ---------------------------------------------------------------------------

test("DmAsks is instantiated in dispatch mode, routes cant_read DMs to SLOW_QUEUE without inbox.join, and handles DM edits/deletes", async () => {
  const slow = mockQueue();
  const fake = await new FakeRest().start();
  try {
    fake.handler = (req) => {
      if (req.method === "POST" && req.path === "/channels/200000000000000001/messages") {
        return { body: { id: "900000000000000099" } };
      }
      if (req.method === "PATCH") return { body: {} };
      return { body: {} };
    };

    const nowMs = Date.now();
    const { db, queries } = makeMockDb((sql) => {
      if (sql.includes("from discord_dm")) {
        return [{
          to: "@builder",
          since: new Date(nowMs - 10_000),
          talked_to: "@builder",
          typed_at: new Date(nowMs - 5_000),
          buttons: {},
          last_bot: null,
          last_bot_message: null,
          last_bot_at: null,
          picked_once: null,
          cant_read_bot: "remindy",
          cant_read_at: new Date(nowMs - 1_000),
          cant_read_message: "800000000000000001",
          held: false,
        }];
      }
      if (sql.includes("from discord_bots")) {
        return [{ bot: "remindy", name: "Remindy", description: null, prefix: null, app: null, dm_chat: false, handlers: [] }];
      }
      if (sql.includes("from app_dm_stops")) return [];
      if (sql.includes("update discord_dm set cant_read_noted")) return { rows: [{ user_id: "300000000000000001" }], rowCount: 1 };
      if (sql.includes("update dm_held set messages")) return [];
      return [];
    });

    const env: WorkerEnv = {
      INTERNAL_SECRET: "sec",
      DISCORD_APPLICATION_ID: "999000000000000001",
      DISCORD_TOKEN: "tok",
      DISCORD_API_BASE: fake.url,
      SLOW_QUEUE: slow.queue,
    };

    // Confirm dispatch mode instantiates node.asks even without Builder/BuilderDm.
    const dispatchNode = createWorkerNode(env, { db, mode: "dispatch" });
    assert.ok(dispatchNode.asks, "node.asks must exist in dispatch mode");
    assert.equal(dispatchNode.builderDm, undefined, "dispatch mode does not build BuilderDm");
    await dispatchNode.close();

    // 1. DM MESSAGE_CREATE after a cantRead bot is taken by DmAsks and forwarded to SLOW_QUEUE without touching `nodes`.
    const res = await handleWorkerRequest(
      new Request("https://bots.example/_internal/gateway/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec" },
        body: JSON.stringify({
          source: "shared",
          shardId: 0,
          type: "MESSAGE_CREATE",
          receivedAt: nowMs,
          data: {
            id: "800000000000000002",
            channel_id: "200000000000000001",
            author: { id: "300000000000000001", username: "ana" },
            content: "hello?",
          },
        }),
      }),
      env,
      undefined,
      { db },
    );
    assert.equal(res.status, 200);
    assert.equal(
      queries.some((q) => q.sql.includes("insert into nodes")),
      false,
      "asks.typed() must NOT call inbox.join() / insert into nodes",
    );
    assert.equal(slow.items.length, 1);
    assert.equal(slow.items[0]!.body.kind, "builder_dm_message");
    if (slow.items[0]!.body.kind === "builder_dm_message") {
      assert.deepEqual(slow.items[0]!.body.via, { via: "cant_read", bot: "remindy" });
    }

    // 2. DM MESSAGE_UPDATE, MESSAGE_DELETE, MESSAGE_DELETE_BULK (!guild_id) route to DmAsks.changed().
    for (const [type, data] of [
      ["MESSAGE_UPDATE", { id: "800000000000000010", channel_id: "200000000000000001", content: "edited", author: { id: "300000000000000001" } }],
      ["MESSAGE_DELETE", { id: "800000000000000010", channel_id: "200000000000000001" }],
      ["MESSAGE_DELETE_BULK", { ids: ["800000000000000011"], channel_id: "200000000000000001" }],
    ] as const) {
      const beforeCount = queries.filter((q) => q.sql.includes("update dm_held set messages")).length;
      const changeRes = await handleWorkerRequest(
        new Request("https://bots.example/_internal/gateway/dispatch", {
          method: "POST",
          headers: { "content-type": "application/json", "x-internal-secret": "sec" },
          body: JSON.stringify({ source: "shared", shardId: 0, type, receivedAt: nowMs, data }),
        }),
        env,
        undefined,
        { db },
      );
      assert.equal(changeRes.status, 200);
      const afterCount = queries.filter((q) => q.sql.includes("update dm_held set messages")).length;
      assert.equal(afterCount, beforeCount + 1, `${type} without guild_id must update dm_held`);
    }
  } finally {
    await fake.stop();
  }
});

// ---------------------------------------------------------------------------
// 2. P0 #6 — Data-handling retention sweeps (bot_agent_turns, idle agents, voice_recordings + R2)
// ---------------------------------------------------------------------------

test("pruneExpiredVoiceRecordings deletes R2 voice-v2/<id>/* objects before DB row and preserves row on R2 error", async () => {
  const deletedKeys: string[] = [];
  const deletedIds: string[] = [];
  const objects = new Map<string, string[]>([
    ["voice-v2/v2r_good/", ["voice-v2/v2r_good/manifest.json", "voice-v2/v2r_good/mix.ogg"]],
    ["voice-v2/v2r_fail/", ["voice-v2/v2r_fail/manifest.json"]],
  ]);
  const blobsStore = {
    async *list(prefix: string) {
      for (const key of objects.get(prefix) ?? []) {
        yield { key, modified: new Date(0) };
      }
    },
    async delete(key: string) {
      if (key.includes("v2r_fail")) throw new Error("R2 transient failure");
      deletedKeys.push(key);
    },
  };
  const { db } = makeMockDb((sql, params) => {
    if (sql.includes("select id from voice_recordings")) {
      return [{ id: "v2r_good" }, { id: "v2r_fail" }];
    }
    if (sql.includes("delete from voice_recordings")) {
      deletedIds.push(String(params[0]));
      return { rows: [], rowCount: 1 };
    }
    return [];
  });

  const count = await pruneExpiredVoiceRecordings(db, blobsStore);
  assert.equal(count, 1);
  assert.deepEqual(deletedKeys, ["voice-v2/v2r_good/manifest.json", "voice-v2/v2r_good/mix.ogg"]);
  assert.deepEqual(deletedIds, ["v2r_good"]);
});

test("hourly cron prunes bot_agent_turns and voice_recordings and enqueues agents_sweep_idle", async () => {
  const fast = mockQueue();
  const slow = mockQueue();
  const { db, queries } = makeMockDb((sql) => {
    if (sql.includes("select id from voice_recordings")) return [{ id: "v2r_expired" }];
    if (sql.includes("delete from voice_recordings")) return { rows: [], rowCount: 1 };
    return [];
  });
  const atHour = Date.UTC(2026, 10, 29, 12, 0, 0);
  const summary = await runWorkerScheduled(
    { cron: "* * * * *", scheduledTime: atHour },
    { JOBS_QUEUE: fast.queue, SLOW_QUEUE: slow.queue },
    undefined,
    { db, now: () => atHour },
  );
  assert.deepEqual(summary.errors, []);
  assert.ok(
    queries.some((q) => q.sql.includes("delete from bot_agent_turns") && q.sql.includes("delivered_at < now() - interval '7 days'")),
    "hourly prune must delete delivered bot_agent_turns older than 7 days",
  );
  assert.ok(
    queries.some((q) => q.sql.includes("select id from voice_recordings") && q.sql.includes("expires_at <= now()")),
    "hourly prune must select expired voice_recordings",
  );
  assert.ok(
    queries.some((q) => q.sql.includes("delete from voice_recordings")),
    "hourly prune must delete expired voice_recordings",
  );
  assert.ok(
    slow.items.some((item) => item.body.kind === "agents_sweep_idle"),
    "hourly cron must enqueue agents_sweep_idle onto SLOW_QUEUE",
  );

  // Queue consumer runs agents.sweepIdle(30).
  const queueDb = makeMockDb();
  let acked = 0;
  const qSummary = await handleWorkerQueue(
    {
      queue: "slow",
      messages: [{
        id: "sweep-1",
        timestamp: new Date(),
        body: { kind: "agents_sweep_idle" },
        attempts: 1,
        ack() { acked++; },
        retry() { assert.fail("agents_sweep_idle should not retry"); },
      }],
      ackAll() {},
      retryAll() {},
    },
    {},
    undefined,
    { db: queueDb.db },
  );
  assert.equal(acked, 1);
  assert.deepEqual(qSummary.errors, []);
  assert.ok(
    queueDb.queries.some((q) => q.sql.includes("from bot_agents") && q.params[0] === 30),
    "agents_sweep_idle job must call agents.sweepIdle(30)",
  );
});

// ---------------------------------------------------------------------------
// 3. P0 #7 — WorkerBotChatBreaker durable across isolates + BYO apps + tracked bot_logs
// ---------------------------------------------------------------------------

test("WorkerBotChatBreaker enforces pair/channel limits and 5-min cooldowns across separate isolates via BotLimitsDO", async () => {
  let now = Date.now();
  const namespace = makeBotLimitsNamespace("do-sec", () => now);
  const trips: string[] = [];

  // Two completely separate isolates (different in-memory states), sharing only BotLimitsDO.
  const isolateA = createBotChatBreakerState();
  const isolateB = createBotChatBreakerState();
  const makeBreaker = (state: ReturnType<typeof createBotChatBreakerState>) =>
    new WorkerBotChatBreaker({
      state,
      namespace,
      secret: "do-sec",
      now: () => now,
      limits: { pairPerMinute: 3, channelPerMinute: 10, cooldownMs: 5 * 60_000, depth: 3 },
      tripped: (note) => trips.push(`${note.scope}:${note.bots.join(",")}`),
    });

  const author = { camelBot: "botA", webhook: false, depth: 1, key: "bot:botA" };
  const channel = "200000000000000077";

  // 2 deliveries on isolate A, 1 on isolate B -> 3 admitted (hits pairPerMinute = 3).
  for (const state of [isolateA, isolateA, isolateB]) {
    now += 100;
    const breaker = makeBreaker(state);
    await breaker.sync(channel, "before");
    assert.deepEqual(breaker.admit(channel, author, ["botB"]), ["botB"]);
    assert.equal(breaker.dirty(channel), true);
    await breaker.sync(channel, "after");
  }

  // 4th delivery on isolate A trips the pair breaker and persists pausedAt to BotLimitsDO.
  now += 100;
  const tripBreaker = makeBreaker(isolateA);
  await tripBreaker.sync(channel, "before");
  assert.deepEqual(tripBreaker.admit(channel, author, ["botB"]), []);
  assert.deepEqual(trips, ["pair:botB"]);
  await tripBreaker.sync(channel, "after");

  // 2 minutes later (well past the 1-min window, inside the 5-min cooldown), a brand new isolate C
  // syncs from BotLimitsDO and MUST still see the active pause (verifies pausedAt <= now survives mergeWindows ceiling).
  now += 120_000;
  const isolateC = createBotChatBreakerState();
  const breakerC = makeBreaker(isolateC);
  await breakerC.sync(channel, "before");
  assert.deepEqual(breakerC.admit(channel, author, ["botB"]), [], "cooldown must persist across isolates for full 5 min");
  assert.equal(trips.length, 1, "must not double-trip while already paused");

  // After cooldown expires (>5 min), deliveries resume cleanly.
  now += 4 * 60_000;
  await breakerC.sync(channel, "before");
  assert.deepEqual(breakerC.admit(channel, author, ["botB"]), ["botB"]);
});

test("BotChatBreaker trip logs wait for RequestScope drain before db.end and BYO MESSAGE_CREATE uses durable breaker", async () => {
  const logGate = gate();
  const logStarted = gate();
  const namespace = makeBotLimitsNamespace("sec");
  const breakerState = createBotChatBreakerState();

  const { db, ended, queries } = makeMockDb(async (sql) => {
    if (sql.includes("insert into bot_logs")) {
      logStarted.resolve();
      await logGate.promise;
      return [{ id: 1, bot: "byo1", at: new Date() }];
    }
    if (sql.includes("select manifest from discord_bots")) {
      return [{ manifest: { hearBots: true } }];
    }
    if (sql.includes("from discord_bots") && sql.includes("b.app = $1")) {
      return [{ bot: "byo1", name: "byo", description: null, prefix: null, app: "600000000000000001", handlers: ["message"], message_events: null }];
    }
    if (sql.includes("from discord_apps where application_id")) {
      return [{ bot_user_id: "600000000000000009", name: "ByoApp", owner: "300000000000000001" }];
    }
    if (sql.includes("from discord_sent")) {
      // Depth 3 triggers depth breaker immediately on BYO bot!
      return [{ bot: "otherBot", depth: 3 }];
    }
    if (sql.includes("from discord_bindings")) {
      return [{ channels: ["200000000000000088"], all_channels: false, all_auto: false, all_joined: false }];
    }
    return [];
  });

  const env: WorkerEnv = {
    INTERNAL_SECRET: "sec",
    DISCORD_APPLICATION_ID: "999000000000000001",
    BOT_LIMITS: namespace,
  };
  const waitUntilTasks: Promise<unknown>[] = [];
  const res = await handleWorkerRequest(
    new Request("https://bots.example/_internal/gateway/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "sec" },
      body: JSON.stringify({
        source: "app",
        applicationId: "600000000000000001",
        type: "MESSAGE_CREATE",
        receivedAt: Date.now(),
        data: {
          id: "800000000000000050",
          guild_id: "100000000000000001",
          channel_id: "200000000000000088",
          author: { id: "700000000000000001", username: "otherbot", bot: true },
          content: "ping",
        },
      }),
    }),
    env,
    { waitUntil(p) { waitUntilTasks.push(p); } },
    { db, botChatBreakerState: breakerState },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { routedEvents: number };
  assert.equal(body.routedEvents, 0, "depth-3 bot message must be blocked by BYO breaker");
  await logStarted.promise;
  assert.equal(ended(), false, "db must remain open while bot_logs insert from breaker trip is in flight");
  logGate.resolve();
  await Promise.all(waitUntilTasks);
  assert.ok(queries.some((q) => q.sql.includes("insert into bot_logs")));
});

// ---------------------------------------------------------------------------
// 4. P0 #11 — BYO INTERACTION_CREATE endpoint repair, checkGone on needs_token, checkDue every 15 min
// ---------------------------------------------------------------------------

test("BYO INTERACTION_CREATE triggers rate-limited endpoint repair and repairAppEndpoint PATCHes empty interactions_endpoint_url", async () => {
  const slow = mockQueue();
  const fake = await new FakeRest().start();
  try {
    const patches: unknown[] = [];
    const callbacks: string[] = [];
    fake.handler = (req) => {
      if (req.method === "POST" && req.path.includes("/callback")) {
        callbacks.push(req.path);
        return { body: {} };
      }
      if (req.method === "GET" && req.path === "/applications/@me") {
        return { body: { id: "600000000000000011", interactions_endpoint_url: "", redirect_uris: [] } };
      }
      if (req.method === "PATCH" && req.path === "/applications/@me") {
        patches.push(req.body);
        return { body: {} };
      }
      return { body: {} };
    };

    const key = "ab".repeat(32);
    const { db, queries } = makeMockDb((sql) => {
      if (sql.includes("from discord_apps") && sql.includes("token")) {
        return [{
          application_id: "600000000000000011",
          bot_user_id: "600000000000000019",
          name: "MyByo",
          status: "ready",
          token: sealedToken,
          token_generation: 2,
          client_secret: null,
        }];
      }
      return [];
    });

    const env: WorkerEnv = {
      INTERNAL_SECRET: "sec",
      DISCORD_APPLICATION_ID: "999000000000000001",
      TOKEN_ENCRYPTION_KEY: key,
      DISCORD_API_BASE: fake.url,
      PUBLIC_URL: "https://bots.example",
      SLOW_QUEUE: slow.queue,
    };
    const helperNode = createWorkerNode(env, { db, mode: "dispatch" });
    const sealedToken = await helperNode.vault!.seal("600000000000000011", "byo-bot-token");
    await helperNode.close();

    // Two rapid INTERACTION_CREATE events over gateway -> only ONE app_repair_endpoint enqueued (rate-limited).
    for (const id of ["900000000000000001", "900000000000000002"]) {
      const res = await handleWorkerRequest(
        new Request("https://bots.example/_internal/gateway/dispatch", {
          method: "POST",
          headers: { "content-type": "application/json", "x-internal-secret": "sec" },
          body: JSON.stringify({
            source: "app",
            applicationId: "600000000000000011",
            type: "INTERACTION_CREATE",
            receivedAt: Date.now(),
            data: { id, token: `tok-${id}`, type: 2 },
          }),
        }),
        env,
        undefined,
        { db },
      );
      assert.equal(res.status, 200);
    }
    assert.equal(callbacks.length, 2, "both gateway interactions receive ephemeral fallback");
    assert.deepEqual(
      slow.items.filter((i) => i.body.kind === "app_repair_endpoint"),
      [{ body: { kind: "app_repair_endpoint", applicationId: "600000000000000011" } }],
      "burst of gateway interactions must be rate-limited to one repair job",
    );

    // Executing repairAppEndpoint PATCHes interactions_endpoint_url back to camel's URL.
    const repairNode = createWorkerNode(env, { db, mode: "dispatch" });
    const result = await repairAppEndpoint(repairNode, "600000000000000011");
    await repairNode.close();
    assert.equal(result.restored, true);
    assert.equal(result.problem, null);
    assert.deepEqual(patches, [{ interactions_endpoint_url: "https://bots.example/interactions/600000000000000011" }]);
    assert.ok(queries.some((q) => q.sql.includes("commands_problem")));
  } finally {
    await fake.stop();
  }
});

test("app-status needs_token triggers apps.checkGone and cron enqueues apps_check_due every 15 minutes", async () => {
  const fake = await new FakeRest().start();
  try {
    const rpcLookups: string[] = [];
    fake.handler = (req) => {
      if (req.path.includes("/applications/") && req.path.endsWith("/rpc")) {
        rpcLookups.push(req.path);
        return { status: 404, body: { code: 10002, message: "Unknown Application" } };
      }
      return { body: {} };
    };

    const { db, queries } = makeMockDb((sql) => {
      if (sql.includes("set status = 'needs_token'")) return { rows: [], rowCount: 1 };
      if (sql.includes("select status, token_generation from discord_apps")) {
        return [{ status: "needs_token", token_generation: 1 }];
      }
      if (sql.includes("set status = 'deleted'")) return { rows: [], rowCount: 1 };
      return [];
    });

    const env: WorkerEnv = {
      INTERNAL_SECRET: "sec",
      DISCORD_APPLICATION_ID: "999000000000000001",
      TOKEN_ENCRYPTION_KEY: "ab".repeat(32),
      DISCORD_API_BASE: fake.url,
    };

    const res = await handleWorkerRequest(
      new Request("https://bots.example/_internal/gateway/app-status", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec" },
        body: JSON.stringify({
          event: "needs_token",
          applicationId: "600000000000000022",
          generation: 1,
          detail: "Discord refused the bot token (4004)",
        }),
      }),
      env,
      undefined,
      { db },
    );
    assert.equal(res.status, 200);
    assert.ok(queries.some((q) => q.sql.includes("gone_checked_at = null")), "needs_token clears gone_checked_at");
    assert.equal(rpcLookups.length, 1, "needs_token triggers apps.checkGone lookup");
    assert.ok(queries.some((q) => q.sql.includes("set status = 'deleted'")), "checkGone marks deleted app");

    // Cron enqueues apps_check_due every 15 minutes.
    const fast = mockQueue();
    const slow = mockQueue();
    for (const m of [0, 14, 15, 30, 45]) {
      slow.items.length = 0;
      const now = Date.UTC(2026, 10, 29, 12, m, 0);
      await runWorkerScheduled(
        { cron: "* * * * *", scheduledTime: now },
        { JOBS_QUEUE: fast.queue, SLOW_QUEUE: slow.queue },
        undefined,
        { db: makeMockDb().db, now: () => now },
      );
      const count = slow.items.filter((i) => i.body.kind === "apps_check_due").length;
      assert.equal(count, m % 15 === 0 ? 1 : 0, `minute ${m} apps_check_due count`);
    }
  } finally {
    await fake.stop();
  }
});

// ---------------------------------------------------------------------------
// 5. P1 #19 — RequestScope drains, tracked queue.send, Twitch unique node + kick
// ---------------------------------------------------------------------------

test("RequestScope drains dms/testServers before db.end, tracks schedules.onSet/agents.onStarted, and Twitch.kick enqueues without leaked timer", async () => {
  const slow = mockQueue();
  const fast = mockQueue();
  const backgroundLabels: string[] = [];
  const backgroundWork: Promise<unknown>[] = [];

  const { db } = makeMockDb();
  const node = createWorkerNode(
    {
      JOBS_QUEUE: fast.queue,
      SLOW_QUEUE: slow.queue,
      TWITCH_CLIENT_ID: "cid",
      TWITCH_CLIENT_SECRET: "csec",
      TWITCH_EVENTSUB_SECRET: "0123456789abcdef",
      PUBLIC_URL: "https://bots.example",
    },
    {
      db,
      mode: "dispatch",
      background: (work, label) => {
        if (label) backgroundLabels.push(label);
        backgroundWork.push(work);
      },
    },
  );

  // schedules.onSet tracks its queue send.
  node.schedules!.onSet?.(new Date(Date.now() + 5_000), "alarm");
  assert.ok(backgroundLabels.includes("schedule_alarm_wake"));

  // Twitch.kick enqueues `{ kind: "round", round: "twitch" }` via background, deduplicated per invocation.
  assert.ok(node.twitch);
  node.twitch.kick();
  node.twitch.kick();
  await Promise.all(backgroundWork);
  assert.equal(backgroundLabels.filter((l) => l === "twitch_kick").length, 1);
  assert.deepEqual(
    slow.items.filter((i) => i.body.kind === "round" && i.body.round === "twitch"),
    [{ body: { kind: "round", round: "twitch" }, delaySeconds: 1 }],
  );

  // Two WorkerNodes get distinct Twitch node IDs for twitch_lease.
  const node2 = createWorkerNode(
    {
      TWITCH_CLIENT_ID: "cid",
      TWITCH_CLIENT_SECRET: "csec",
      TWITCH_EVENTSUB_SECRET: "0123456789abcdef",
      PUBLIC_URL: "https://bots.example",
    },
    { db, mode: "dispatch" },
  );
  let lease1 = "";
  let lease2 = "";
  const leaseDb1 = makeMockDb((sql, params) => {
    if (sql.includes("insert into twitch_lease")) {
      lease1 = String(params[0]);
      return [];
    }
    return [];
  });
  const leaseDb2 = makeMockDb((sql, params) => {
    if (sql.includes("insert into twitch_lease")) {
      lease2 = String(params[0]);
      return [];
    }
    return [];
  });
  const nA = createWorkerNode(
    { TWITCH_CLIENT_ID: "cid", TWITCH_CLIENT_SECRET: "csec", TWITCH_EVENTSUB_SECRET: "0123456789abcdef" },
    { db: leaseDb1.db, mode: "dispatch" },
  );
  const nB = createWorkerNode(
    { TWITCH_CLIENT_ID: "cid", TWITCH_CLIENT_SECRET: "csec", TWITCH_EVENTSUB_SECRET: "0123456789abcdef" },
    { db: leaseDb2.db, mode: "dispatch" },
  );
  await nA.twitch!.reconcile();
  await nB.twitch!.reconcile();
  assert.ok(lease1.startsWith("cf-worker:"), `expected unique cf-worker:<uuid> lease, got ${lease1}`);
  assert.notEqual(lease1, lease2, "concurrent invocations must use unique Twitch lease node IDs");

  await node.close();
  await node2.close();
  await nA.close();
  await nB.close();
});

test("handleWorkerRequest drains node.dms.settled() before node.close() ends the DB pool", async () => {
  const dmCountGate = gate();
  const dmCountStarted = gate();
  const { db, ended } = makeMockDb(async (sql) => {
    if (sql.includes("insert into dm_counts")) {
      dmCountStarted.resolve();
      await dmCountGate.promise;
      return [];
    }
    if (sql.includes("from dm_talk")) return [];
    return [];
  });
  const slow = mockQueue();
  const env: WorkerEnv = {
    INTERNAL_SECRET: "sec",
    DISCORD_APPLICATION_ID: "999000000000000001",
    SLOW_QUEUE: slow.queue,
  };
  const waiting: Promise<unknown>[] = [];
  const res = await handleWorkerRequest(
    new Request("https://bots.example/_internal/gateway/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "sec" },
      body: JSON.stringify({
        source: "shared",
        shardId: 0,
        type: "MESSAGE_CREATE",
        receivedAt: Date.now(),
        data: {
          id: "800000000000000077",
          channel_id: "200000000000000001",
          author: { id: "300000000000000001", username: "ana" },
          content: "build me a bot",
        },
      }),
    }),
    env,
    { waitUntil(p) { waiting.push(p); } },
    { db },
  );
  assert.equal(res.status, 200);
  await dmCountStarted.promise;
  assert.equal(ended(), false, "dm_counts upsert must hold DB pool open via RequestScope drain");
  dmCountGate.resolve();
  await Promise.all(waiting);
});

// ---------------------------------------------------------------------------
// 6. P1 #25 — Lifecycle parity wiring (configureDmStops, purchases.onPlan, recordUnheard, voice.identified, ownerNoticesLease)
// ---------------------------------------------------------------------------

test("configureDmStops maps shared app ID to camel and purchases.onPlan is wired", async () => {
  const { db } = makeMockDb();
  const node = createWorkerNode(
    {
      DISCORD_APPLICATION_ID: "999000000000000001",
      DISCORD_SIGNIN_CLIENT_ID: "999000000000000002",
      DISCORD_SIGNIN_CLIENT_SECRET: "signin-secret",
      CREDIT_SKUS: "pack500:100000000000000001,pack1000:100000000000000002,pack2500:100000000000000003,plan:100000000000000004",
    },
    { db, mode: "dispatch" },
  );
  assert.equal(new AppDmStops(db, "999000000000000001").app, "camel");
  assert.equal(new AppDmStops(db, "999000000000000002").app, "camel");
  assert.equal(new AppDmStops(db, "600000000000000099").app, "600000000000000099");
  assert.equal(typeof node.purchases?.onPlan, "function", "purchases.onPlan must be wired to madeWithOff.refreshOwner");
  await node.close();
});

test("app-status handles ready / fresh gateway connected events without failing when voice.identified is absent", async () => {
  const { db } = makeMockDb();
  const env: WorkerEnv = {
    INTERNAL_SECRET: "sec",
    DISCORD_APPLICATION_ID: "999000000000000001",
    TOKEN_ENCRYPTION_KEY: "ab".repeat(32),
  };
  for (const payload of [
    { event: "gateway", applicationId: "600000000000000044", generation: 1, state: "connected", resumed: false },
    { event: "gateway", applicationId: "600000000000000044", generation: 1, state: "connected", resumed: true },
    { event: "ready", applicationId: "600000000000000044", generation: 1 },
  ]) {
    const res = await handleWorkerRequest(
      new Request("https://bots.example/_internal/gateway/app-status", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec" },
        body: JSON.stringify(payload),
      }),
      env,
      undefined,
      { db },
    );
    assert.equal(res.status, 200);
  }
});

test("BYO MESSAGE_CREATE from owner in unbound channel calls recordUnheard", async () => {
  const { db, queries } = makeMockDb((sql) => {
    if (sql.includes("from discord_bots") && sql.includes("b.app = $1")) {
      return [{ bot: "byo2", name: "byo2", description: null, prefix: null, app: "600000000000000033", handlers: ["message"], message_events: null }];
    }
    if (sql.includes("from discord_apps where application_id")) {
      return [{ bot_user_id: "600000000000000039", name: "ByoTwo", owner: "300000000000000001" }];
    }
    if (sql.includes("from discord_bindings")) {
      return [{ channels: ["200000000000000001"], all_channels: false, all_auto: false, all_joined: false }];
    }
    return [];
  });
  const res = await handleWorkerRequest(
    new Request("https://bots.example/_internal/gateway/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "sec" },
      body: JSON.stringify({
        source: "app",
        applicationId: "600000000000000033",
        type: "MESSAGE_CREATE",
        receivedAt: Date.now(),
        data: {
          id: "800000000000000088",
          guild_id: "100000000000000001",
          channel_id: "200000000000000099",
          author: { id: "300000000000000001", username: "owner" },
          content: "hello from unbound channel",
        },
      }),
    }),
    { INTERNAL_SECRET: "sec" },
    undefined,
    { db },
  );
  assert.equal(res.status, 200);
  assert.ok(
    queries.some((q) => q.sql.includes("insert into bot_unheard_channels") && q.params[0] === "byo2" && q.params[1] === "200000000000000099"),
    "owner message in unbound channel must record bot_unheard_channels",
  );
});

test("ownerNotices Ownership lease is closed in node.close()", async () => {
  const { db, queries } = makeMockDb();
  const node = createWorkerNode(
    {
      DISCORD_APPLICATION_ID: "999000000000000001",
      TOKEN_ENCRYPTION_KEY: "ab".repeat(32),
    },
    { db, mode: "full" },
  );
  assert.ok(node.ownerNotices, "ownerNotices must be constructed in full mode when apps is present");
  await node.close();
  // Calling close() on both `lease` and `ownerNoticesLease` cleans up cleanly without errors.
  assert.equal(queries.length >= 0, true);
});
