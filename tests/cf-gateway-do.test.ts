import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BoundedDispatchQueue,
  DEFAULT_WATCHDOG_INTERVAL_MS,
  EDGE_INTENTS,
  GatewayOp,
  INTENT_RETRY_MS,
  Intents,
  SHARED_INTENTS,
  SharedGatewayController,
  SharedGatewayDO,
  WS_OPEN,
  trimGatewayEnvelope,
  type DurableObjectStateLike,
  type DurableObjectStorageLike,
  type FetcherLike,
  type GatewayDispatchEnvelope,
  type GatewayPayload,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from "../cloudflare-worker/src/gateway-do.ts";
import {
  AppGatewayPoolController,
  AppGatewayPoolDO,
  DEFAULT_POOL_COUNT,
  DEFAULT_RECONCILE_INTERVAL_MS,
  appPoolIndex,
  appPoolName,
  partitionAppsByPool,
  type AppIntentRefusedEvent,
  type AppNeedsTokenEvent,
  type PoolAppSpec,
} from "../cloudflare-worker/src/app-gateway-pool-do.ts";
import { HIDDEN_CHANNEL_NAME } from "../src/discord/api.ts";
import { channelVisibility } from "../src/discord/visibility.ts";

class MockWebSocket implements WebSocketLike {
  readonly url: string;
  readyState: number = WS_OPEN;
  readonly sent: GatewayPayload[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    assert.equal(this.readyState, WS_OPEN, "WebSocket must be OPEN when sending");
    this.sent.push(JSON.parse(data) as GatewayPayload);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: WebSocketMessageEventLike) => void): void;
  addEventListener(type: "close", listener: (event: WebSocketCloseEventLike) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: string, listener: (event: any) => void): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  /** Test helper: simulate a Discord gateway message arriving from the server. */
  receive(payload: GatewayPayload): void {
    const event: WebSocketMessageEventLike = { data: JSON.stringify(payload) };
    for (const listener of this.#listeners.get("message") ?? []) {
      listener(event);
    }
  }

  /** Test helper: simulate Discord closing the socket with `code`. */
  simulateClose(code: number, reason = ""): void {
    this.readyState = 3;
    const event: WebSocketCloseEventLike = { code, reason };
    for (const listener of this.#listeners.get("close") ?? []) {
      listener(event);
    }
  }
}

class MockDurableObjectStorage implements DurableObjectStorageLike {
  readonly data = new Map<string, unknown>();
  alarmAt: number | null = null;

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }

  async put<T = unknown>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string | string[]): Promise<boolean | number> {
    if (Array.isArray(key)) {
      let count = 0;
      for (const k of key) {
        if (this.data.delete(k)) count++;
      }
      return count;
    }
    return this.data.delete(key);
  }

  async list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>> {
    const result = new Map<string, T>();
    for (const [k, v] of this.data) {
      if (!options?.prefix || k.startsWith(options.prefix)) {
        result.set(k, v as T);
      }
    }
    return result;
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.alarmAt = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }
}

class MockDurableObjectState implements DurableObjectStateLike {
  readonly storage: MockDurableObjectStorage;
  readonly id: { toString(): string; name?: string };
  readonly pending: Promise<unknown>[] = [];

  constructor(name: string, storage = new MockDurableObjectStorage()) {
    this.storage = storage;
    this.id = { name, toString: () => `do:${name}` };
  }

  waitUntil(promise: Promise<unknown>): void {
    this.pending.push(promise);
  }

  async flush(): Promise<void> {
    while (this.pending.length > 0) {
      const batch = this.pending.splice(0, this.pending.length);
      await Promise.allSettled(batch);
    }
  }
}

function dispatchEnvelope(seq: number, type = "MESSAGE_CREATE", data: unknown = {}): GatewayDispatchEnvelope {
  return { source: "shared", shardId: 0, totalShards: 1, type, data, meta: { session: "test", seq }, receivedAt: 0 };
}

function guildPayload() {
  const heavyFields = Object.fromEntries([
    "members", "presences", "roles", "emojis", "stickers", "threads", "stage_instances",
    "guild_scheduled_events", "soundboard_sounds",
  ].map((field) => [field, [{ id: field, name: "x".repeat(256 * 1024) }]]));
  return {
    ...heavyFields,
    id: "100000000000000001",
    name: "Camel HQ",
    unavailable: false,
    member_count: 123,
    preferred_locale: "en-US",
    features: ["COMMUNITY"],
    premium_tier: 2,
    owner_id: "owner",
    joined_at: "2026-01-01T00:00:00.000Z",
    channels: [
      { id: "100000000000000002", type: 0, flags: 2048, name: "general", permission_overwrites: [{ id: "owner" }] },
      { id: "100000000000000003", type: 0, name: HIDDEN_CHANNEL_NAME },
    ],
  };
}

describe("BoundedDispatchQueue", () => {
  it("caps concurrent dispatches and queued events by default, dropping the oldest waiting events", async () => {
    const ctx = new MockDurableObjectState("test-queue");
    const dispatched: Array<number | null> = [];
    const overflow: Array<ReturnType<BoundedDispatchQueue["stats"]>> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let active = 0;
    let peak = 0;
    const queue = new BoundedDispatchQueue({
      waitUntil: (p) => ctx.waitUntil(p),
      onOverflow: (stats) => overflow.push(stats),
      dispatch: async (envelope) => {
        dispatched.push(envelope.meta.seq);
        peak = Math.max(peak, ++active);
        await gate;
        active--;
      },
    });
    for (let seq = 0; seq < 262; seq++) queue.enqueue(dispatchEnvelope(seq));

    assert.deepEqual(dispatched, [0, 1, 2, 3]);
    assert.equal(ctx.pending.length, 4);
    assert.deepEqual(queue.stats(), { inFlight: 4, queued: 256, dropped: 2 });
    assert.deepEqual(overflow, [
      { inFlight: 4, queued: 256, dropped: 1 },
      { inFlight: 4, queued: 256, dropped: 2 },
    ]);

    release();
    await ctx.flush();
    assert.equal(peak, 4);
    assert.deepEqual(dispatched, [0, 1, 2, 3, ...Array.from({ length: 256 }, (_, i) => i + 6)]);
    assert.deepEqual(queue.stats(), { inFlight: 0, queued: 0, dropped: 2 });
  });

  it("trims guild arrays and unused channel fields at enqueue time", async () => {
    const ctx = new MockDurableObjectState("test-queue");
    const deliveries: GatewayDispatchEnvelope[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const queue = new BoundedDispatchQueue({
      maxConcurrency: 1,
      maxQueued: 2,
      waitUntil: (p) => ctx.waitUntil(p),
      dispatch: (envelope) => {
        deliveries.push(envelope);
        return gate;
      },
    });

    const blocker = dispatchEnvelope(0);
    assert.equal(trimGatewayEnvelope(blocker), blocker);
    queue.enqueue(blocker);
    const guilds = ["GUILD_CREATE", "GUILD_UPDATE"].map((type, i) => dispatchEnvelope(i + 1, type, guildPayload()));
    for (const envelope of guilds) {
      queue.enqueue(envelope);
      const raw = envelope.data as ReturnType<typeof guildPayload>;
      raw.id = "mutated after enqueue";
      raw.channels[0]!.id = "also mutated";
    }
    assert.deepEqual(queue.stats(), { inFlight: 1, queued: 2, dropped: 0 });
    release();
    await ctx.flush();

    assert.equal(deliveries[0], blocker);
    for (const [idx, envelope] of guilds.entries()) {
      assert.deepEqual(deliveries[idx + 1], {
        ...envelope,
        data: {
          id: "100000000000000001",
          name: "Camel HQ",
          unavailable: false,
          member_count: 123,
          preferred_locale: "en-US",
          features: ["COMMUNITY"],
          premium_tier: 2,
          owner_id: "owner",
          joined_at: "2026-01-01T00:00:00.000Z",
          channels: [
            { id: "100000000000000002", type: 0, flags: 2048 },
            { id: "100000000000000003", type: 0, flags: undefined, name: HIDDEN_CHANNEL_NAME },
          ],
        },
      });
    }
    assert.deepEqual(channelVisibility("GUILD_CREATE", deliveries[1]!.data), {
      guild: "100000000000000001",
      complete: true,
      hidden: ["100000000000000003"],
      visible: ["100000000000000002"],
    });
  });

  it("releases its slot and continues draining after thrown and rejected dispatches", async () => {
    const ctx = new MockDurableObjectState("test-queue");
    const deliveries: Array<number | null> = [];
    const errors: unknown[] = [];
    const syncError = new Error("synchronous dispatch error");
    const asyncError = new Error("asynchronous dispatch error");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const queue = new BoundedDispatchQueue({
      maxConcurrency: 1,
      waitUntil: (p) => ctx.waitUntil(p),
      onError: (error) => errors.push(error),
      dispatch: (envelope) => {
        deliveries.push(envelope.meta.seq);
        if (envelope.meta.seq === 0) return gate;
        if (envelope.meta.seq === 1) throw syncError;
        if (envelope.meta.seq === 2) return Promise.reject(asyncError);
      },
    });
    for (let seq = 0; seq < 4; seq++) queue.enqueue(dispatchEnvelope(seq));

    release();
    await ctx.flush();
    assert.deepEqual(deliveries, [0, 1, 2, 3]);
    assert.deepEqual(errors, [syncError, asyncError]);
    assert.deepEqual(queue.stats(), { inFlight: 0, queued: 0, dropped: 0 });
  });
});

describe("SharedGatewayController & SharedGatewayDO", () => {
  it("completes Hello -> Identify -> Ready -> Heartbeat/ACK and forwards dispatch events while persisting session state", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("shared-shard-1", storage);
    const sockets: MockWebSocket[] = [];
    const dispatches: GatewayDispatchEnvelope[] = [];
    let clock = 1_700_000_000_000;

    const controller = new SharedGatewayController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      shardId: 1,
      totalShards: 4,
      token: "shared-bot-token",
      intents: EDGE_INTENTS,
      presence: { activity: "Building bots", status: "online", type: "custom" },
      useInternalTimers: false,
      jitter: false,
      now: () => clock,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onDispatch: (envelope) => {
        dispatches.push(envelope);
      },
    });

    await controller.start();
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0]!.url, "wss://gateway.discord.gg/?v=10&encoding=json");
    assert.equal(storage.alarmAt, clock + DEFAULT_WATCHDOG_INTERVAL_MS);

    // 1. Server sends OP 10 HELLO -> controller sends OP 2 IDENTIFY with shard [1, 4] & presence.
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(sockets[0]!.sent.length, 1);
    assert.equal(sockets[0]!.sent[0]!.op, GatewayOp.IDENTIFY);
    const identifyData = sockets[0]!.sent[0]!.d as Record<string, unknown>;
    assert.equal(identifyData.token, "shared-bot-token");
    assert.equal(identifyData.intents, EDGE_INTENTS);
    assert.deepEqual(identifyData.shard, [1, 4]);
    assert.deepEqual(identifyData.presence, {
      since: null,
      status: "online",
      afk: false,
      activities: [{ name: "Custom Status", type: 4, state: "Building bots" }],
    });

    // 2. Server sends OP 0 READY -> persists session_id, resume_gateway_url, seq.
    sockets[0]!.receive({
      op: GatewayOp.DISPATCH,
      s: 1,
      t: "READY",
      d: {
        session_id: "sess-abc-123",
        resume_gateway_url: "wss://us-east1.gateway.discord.gg",
        user: { id: "999888777666555444" },
      },
    });
    await ctx.flush();

    assert.equal(controller.status().live, true);
    assert.equal(controller.status().state, "connected");
    assert.equal(controller.status().botUserId, "999888777666555444");
    assert.equal(await storage.get("session_id"), "sess-abc-123");
    assert.equal(await storage.get("resume_gateway_url"), "wss://us-east1.gateway.discord.gg");
    assert.equal(await storage.get("seq"), 1);

    // 3. Heartbeat & ACK cycle (with latency calculation) + server-requested heartbeat.
    clock += 41_250;
    await controller.onAlarm();
    assert.equal(sockets[0]!.sent.at(-1)?.op, GatewayOp.HEARTBEAT);
    assert.equal(sockets[0]!.sent.at(-1)?.d, 1);
    assert.equal(controller.status().acked, false);

    clock += 65;
    sockets[0]!.receive({ op: GatewayOp.HEARTBEAT_ACK });
    assert.equal(controller.status().acked, true);
    assert.equal(controller.status().latencyMs, 65);

    // Server requests an immediate OP 1 HEARTBEAT.
    sockets[0]!.receive({ op: GatewayOp.HEARTBEAT });
    assert.equal(sockets[0]!.sent.at(-1)?.op, GatewayOp.HEARTBEAT);

    // 4. Receive multiple Discord dispatch event types and verify forwarding & persisted seq.
    const events: Array<{ s: number; t: string; d: Record<string, unknown> }> = [
      { s: 2, t: "GUILD_CREATE", d: { id: "1001", name: "Camel HQ" } },
      { s: 3, t: "MESSAGE_CREATE", d: { id: "2001", guild_id: "1001", content: "hello" } },
      { s: 4, t: "MESSAGE_UPDATE", d: { id: "2001", guild_id: "1001", content: "hello!" } },
      { s: 5, t: "MESSAGE_DELETE", d: { id: "2001", guild_id: "1001" } },
      { s: 6, t: "MESSAGE_REACTION_ADD", d: { message_id: "2002", emoji: { name: "🔥" } } },
      { s: 7, t: "GUILD_MEMBER_ADD", d: { guild_id: "1001", user: { id: "3001" } } },
      { s: 8, t: "VOICE_STATE_UPDATE", d: { guild_id: "1001", channel_id: "4001", user_id: "3001" } },
      { s: 9, t: "GUILD_DELETE", d: { id: "1001" } },
    ];
    for (const ev of events) {
      sockets[0]!.receive({ op: GatewayOp.DISPATCH, s: ev.s, t: ev.t, d: ev.d });
    }
    await ctx.flush();

    // Seq is checkpointed on alarm (not per-packet) to avoid millions of DO storage writes.
    assert.equal(await storage.get("seq"), 1);
    await controller.onAlarm();
    assert.equal(await storage.get("seq"), 9);
    assert.equal(dispatches.length, 8);
    assert.deepEqual(
      dispatches.map((d) => d.type),
      [
        "GUILD_CREATE",
        "MESSAGE_CREATE",
        "MESSAGE_UPDATE",
        "MESSAGE_DELETE",
        "MESSAGE_REACTION_ADD",
        "GUILD_MEMBER_ADD",
        "VOICE_STATE_UPDATE",
        "GUILD_DELETE",
      ],
    );
    assert.equal(dispatches[1]!.source, "shared");
    assert.equal(dispatches[1]!.shardId, 1);
    assert.equal(dispatches[1]!.totalShards, 4);
    assert.deepEqual(dispatches[1]!.meta, { session: "sess-abc-123", seq: 3 });

    await controller.stop();
    assert.equal(storage.alarmAt, null);
  });

  it("filters ignored events before they can fill the dispatch queue", async (t) => {
    const ctx = new MockDurableObjectState("shared-shard-1");
    const socket = new MockWebSocket("wss://gateway.discord.gg");
    const dispatches: GatewayDispatchEnvelope[] = [];
    const warnings: unknown[] = [];
    t.mock.method(console, "warn", (line: string) => warnings.push(JSON.parse(line)));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const controller = new SharedGatewayController({
      storage: ctx.storage,
      waitUntil: (p) => ctx.waitUntil(p),
      shardId: 1,
      token: "shared-token",
      useInternalTimers: false,
      createWebSocket: () => socket,
      dispatchConcurrency: 1,
      maxQueuedDispatches: 1,
      onDispatch: (envelope) => {
        dispatches.push(envelope);
        return gate;
      },
    });
    await controller.start();
    socket.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "session" } });
    socket.receive({ op: GatewayOp.DISPATCH, s: 2, t: "MESSAGE_CREATE", d: { id: "first" } });
    socket.receive({ op: GatewayOp.DISPATCH, s: 3, t: "MESSAGE_CREATE", d: { id: "drop" } });
    socket.receive({ op: GatewayOp.DISPATCH, s: 4, t: "GUILD_CREATE", d: guildPayload() });
    socket.receive({ op: GatewayOp.DISPATCH, s: 5, t: "PRESENCE_UPDATE", d: {} });
    socket.receive({ op: GatewayOp.DISPATCH, s: 6, t: "TYPING_START", d: {} });
    socket.receive({ op: GatewayOp.DISPATCH, s: 7, t: "RESUMED", d: {} });

    assert.equal(controller.status().live, true);
    assert.equal(controller.status().seq, 7);
    assert.deepEqual(dispatches.map((event) => event.meta.seq), [2]);
    assert.deepEqual(warnings, [{
      type: "cf_gateway_dispatch_queue_overflow", shardId: 1, inFlight: 1, queued: 1, dropped: 1,
    }]);
    release();
    await ctx.flush();

    assert.deepEqual(dispatches.map((event) => event.meta.seq), [2, 4]);
    assert.equal(dispatches[1]?.type, "GUILD_CREATE");
    assert.equal(JSON.stringify(dispatches[1]).length < 1_000, true);
  });

  it("resumes seamlessly with persisted seq & session_id across socket drop and full DO eviction/restart", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx1 = new MockDurableObjectState("shared-shard-0", storage);
    const sockets: MockWebSocket[] = [];
    const dispatches: GatewayDispatchEnvelope[] = [];
    let clock = 1_700_000_000_000;

    const first = new SharedGatewayController({
      storage,
      waitUntil: (p) => ctx1.waitUntil(p),
      shardId: 0,
      totalShards: 2,
      token: "shared-token",
      presence: { activity: "Always online", status: "online", type: "playing" },
      useInternalTimers: false,
      jitter: false,
      now: () => clock,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onDispatch: (env) => {
        dispatches.push(env);
      },
    });

    await first.start({
      shardId: 0,
      totalShards: 2,
      token: "shared-token",
      presence: { activity: "Always online", status: "online", type: "playing" },
    });
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 40_000 } });
    sockets[0]!.receive({
      op: GatewayOp.DISPATCH,
      s: 42,
      t: "READY",
      d: { session_id: "sess-resume-1", resume_gateway_url: "wss://resume-edge.discord.gg", user: { id: "111" } },
    });
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, s: 43, t: "MESSAGE_CREATE", d: { id: "m1" } });
    await ctx1.flush();

    // Simulate Discord sending OP 7 RECONNECT -> closes with 4000 (keeps session) -> alarm reconnects & sends OP 6 RESUME.
    sockets[0]!.receive({ op: GatewayOp.RECONNECT });
    assert.equal(sockets[0]!.closeCalls[0]?.code, 4000);
    assert.equal(first.status().state, "reconnecting");

    await first.onAlarm();
    assert.equal(sockets.length, 2);
    assert.equal(sockets[1]!.url, "wss://resume-edge.discord.gg/?v=10&encoding=json");
    sockets[1]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 40_000 } });
    assert.equal(sockets[1]!.sent[0]!.op, GatewayOp.RESUME);
    assert.deepEqual(sockets[1]!.sent[0]!.d, {
      token: "shared-token",
      session_id: "sess-resume-1",
      seq: 43,
    });

    // Server replays seq 44 then sends RESUMED -> presence is refreshed automatically.
    sockets[1]!.receive({ op: GatewayOp.DISPATCH, s: 44, t: "MESSAGE_CREATE", d: { id: "m2" } });
    sockets[1]!.receive({ op: GatewayOp.DISPATCH, s: 45, t: "RESUMED", d: {} });
    await ctx1.flush();

    assert.equal(sockets[1]!.sent.at(-1)?.op, GatewayOp.PRESENCE_UPDATE);
    await first.onAlarm();
    assert.equal(await storage.get("seq"), 45);

    // Now simulate full Durable Object eviction & cold restart with a brand-new controller on the SAME storage!
    const ctx2 = new MockDurableObjectState("shared-shard-0", storage);
    const restarted = new SharedGatewayController({
      storage,
      waitUntil: (p) => ctx2.waitUntil(p),
      token: "shared-token",
      useInternalTimers: false,
      jitter: false,
      now: () => clock,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onDispatch: (env) => {
        dispatches.push(env);
      },
    });

    // Cold alarm wakes up the evicted DO, hydrates storage, connects to resume_gateway_url, and sends OP 6 RESUME!
    clock += DEFAULT_WATCHDOG_INTERVAL_MS;
    await restarted.onAlarm();
    assert.equal(sockets.length, 3);
    assert.equal(sockets[2]!.url, "wss://resume-edge.discord.gg/?v=10&encoding=json");
    sockets[2]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 40_000 } });
    assert.equal(sockets[2]!.sent[0]!.op, GatewayOp.RESUME);
    assert.deepEqual(sockets[2]!.sent[0]!.d, {
      token: "shared-token",
      session_id: "sess-resume-1",
      seq: 45,
    });
    sockets[2]!.receive({ op: GatewayOp.DISPATCH, s: 46, t: "MESSAGE_CREATE", d: { id: "m3" } });
    sockets[2]!.receive({ op: GatewayOp.DISPATCH, s: 47, t: "RESUMED", d: {} });
    await ctx2.flush();

    const messageIds = dispatches.filter((d) => d.type === "MESSAGE_CREATE").map((d) => (d.data as { id: string }).id);
    assert.deepEqual(messageIds, ["m1", "m2", "m3"]);
    assert.equal(restarted.status().shardId, 0);
    assert.equal(restarted.status().totalShards, 2);
  });

  it("handles zombie heartbeat detection, exponential backoff, and non-resumable INVALID_SESSION", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("shared-shard-0", storage);
    const sockets: MockWebSocket[] = [];
    let clock = 10_000;

    const controller = new SharedGatewayController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      shardId: 0,
      totalShards: 1,
      token: "tok",
      reconnectBaseMs: 1_000,
      useInternalTimers: false,
      jitter: false,
      now: () => clock,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    await controller.start();
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 20_000 } });
    sockets[0]!.receive({
      op: GatewayOp.DISPATCH,
      s: 5,
      t: "READY",
      d: { session_id: "sess-zombie", resume_gateway_url: "wss://resume.discord.gg", user: { id: "1" } },
    });
    await ctx.flush();

    // First overdue alarm sends heartbeat (acked becomes false).
    clock += 20_000;
    await controller.onAlarm();
    assert.equal(controller.status().acked, false);

    // Second overdue alarm with NO ACK -> tears down zombie socket with 4000 and schedules reconnect.
    clock += 20_000;
    await controller.onAlarm();
    assert.equal(sockets[0]!.closeCalls[0]?.code, 4000);
    assert.equal(controller.status().state, "reconnecting");

    // Reconnects on next alarm (attempt 1 had 0ms delay).
    await controller.onAlarm();
    assert.equal(sockets.length, 2);

    // Socket closes immediately -> exponential backoff (1000ms).
    sockets[1]!.simulateClose(1006);
    assert.equal(controller.status().nextReconnectAt, clock + 1_000);

    // Alarm before backoff elapsed does NOT open a new socket yet.
    clock += 500;
    await controller.onAlarm();
    assert.equal(sockets.length, 2);

    // Alarm after backoff opens socket 3.
    clock += 500;
    await controller.onAlarm();
    assert.equal(sockets.length, 3);

    // Non-resumable INVALID_SESSION (d: false) clears persisted session and forces fresh IDENTIFY.
    sockets[2]!.receive({ op: GatewayOp.INVALID_SESSION, d: false });
    await ctx.flush();
    assert.equal(await storage.get("session_id"), undefined);
    assert.equal(await storage.get("seq"), undefined);

    clock += 1_000;
    await controller.onAlarm();
    assert.equal(sockets.length, 4);
    sockets[3]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 20_000 } });
    assert.equal(sockets[3]!.sent[0]!.op, GatewayOp.IDENTIFY);
  });

  it("exposes SharedGatewayDO HTTP endpoints (POST /start, POST /command, GET /status) and service-binding dispatch", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("shared-shard-2", storage);
    const sockets: MockWebSocket[] = [];
    const forwarded: Array<{ url: string; secret: string | null; body: GatewayDispatchEnvelope }> = [];

    const dispatchService: FetcherLike = {
      async fetch(input, init) {
        const headers = new Headers(init?.headers);
        forwarded.push({
          url: String(input),
          secret: headers.get("x-internal-secret"),
          body: JSON.parse(String(init?.body)) as GatewayDispatchEnvelope,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    };

    const gatewayDo = new SharedGatewayDO(
      ctx,
      {
        DISCORD_TOKEN: "env-shared-token",
        DISCORD_TOTAL_SHARDS: "4",
        INTERNAL_SECRET: "super-secret",
        DISPATCH_SERVICE: dispatchService,
      },
      {
        useInternalTimers: false,
        jitter: false,
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      },
    );

    // Rejects unauthorized requests when INTERNAL_SECRET is set.
    const unauth = await gatewayDo.fetch(new Request("https://do/status"));
    assert.equal(unauth.status, 403);

    const authHeaders = { "x-internal-secret": "super-secret", "content-type": "application/json" };

    // POST /start boots shard 2 of 4.
    const startRes = await gatewayDo.fetch(
      new Request("https://do/start", { method: "POST", headers: authHeaders, body: JSON.stringify({}) }),
    );
    assert.equal(startRes.status, 200);
    assert.equal(sockets.length, 1);

    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 45_000 } });
    sockets[0]!.receive({
      op: GatewayOp.DISPATCH,
      s: 1,
      t: "READY",
      d: { session_id: "do-sess", resume_gateway_url: "wss://do-resume.discord.gg", user: { id: "777" } },
    });
    sockets[0]!.receive({
      op: GatewayOp.DISPATCH,
      s: 2,
      t: "MESSAGE_CREATE",
      d: { id: "msg-1", content: "ping" },
    });
    await ctx.flush();

    // Noisy events like READY are filtered inside the DO; actionable events like MESSAGE_CREATE forward through DISPATCH_SERVICE.
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0]!.url, "https://internal/_internal/gateway/dispatch");
    assert.equal(forwarded[0]!.secret, "super-secret");
    assert.equal(forwarded[0]!.body.type, "MESSAGE_CREATE");
    assert.equal(forwarded[0]!.body.shardId, 2);

    // POST /command: presence update, OP 8 guild member chunking, OP 4 voice state update.
    const presRes = await gatewayDo.fetch(
      new Request("https://do/command", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ type: "presence", presence: { activity: "Serving Cloudflare", status: "dnd", type: "watching" } }),
      }),
    );
    assert.equal(presRes.status, 200);
    assert.equal(sockets[0]!.sent.at(-1)?.op, GatewayOp.PRESENCE_UPDATE);

    const chunkRes = await gatewayDo.fetch(
      new Request("https://do/command", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ op: GatewayOp.REQUEST_GUILD_MEMBERS, d: { guild_id: "1001", user_ids: ["2002"], presences: true } }),
      }),
    );
    assert.equal(chunkRes.status, 200);
    assert.equal(sockets[0]!.sent.at(-1)?.op, GatewayOp.REQUEST_GUILD_MEMBERS);

    const voiceRes = await gatewayDo.fetch(
      new Request("https://do/command", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ type: "voice_state", data: { guild_id: "1001", channel_id: "5005", self_mute: false, self_deaf: true } }),
      }),
    );
    assert.equal(voiceRes.status, 200);
    assert.equal(sockets[0]!.sent.at(-1)?.op, GatewayOp.VOICE_STATE_UPDATE);

    // GET /status reflects live shard state.
    const statusRes = await gatewayDo.fetch(new Request("https://do/status", { headers: authHeaders }));
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { shardId: number; totalShards: number; live: boolean; seq: number };
    assert.equal(statusJson.shardId, 2);
    assert.equal(statusJson.totalShards, 4);
    assert.equal(statusJson.live, true);
    assert.equal(statusJson.seq, 2);
  });

  it("asks camelBot's gateway for Server Members; a 4014 drops only that, kept across a restart, and asked for a day later", async (t) => {
    const errors: unknown[] = [];
    t.mock.method(console, "error", (line: string) => errors.push(JSON.parse(line)));
    const storage = new MockDurableObjectStorage();
    const sockets: MockWebSocket[] = [];
    let clock = 1_700_000_000_000;
    const reported: Array<{ url: string; secret: string | null; body: unknown }> = [];
    const worker: FetcherLike = {
      async fetch(input, init) {
        reported.push({ url: String(input), secret: new Headers(init?.headers).get("x-internal-secret"), body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ ok: true }));
      },
    };
    const make = (ctx: MockDurableObjectState) => new SharedGatewayDO(ctx, { DISCORD_TOKEN: "camel-token", INTERNAL_SECRET: "sec", DISPATCH_SERVICE: worker }, {
      useInternalTimers: false,
      jitter: false,
      now: () => clock,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onDispatch: () => {},
    });
    const identified = (ws: MockWebSocket) => {
      ws.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
      assert.equal(ws.sent[0]!.op, GatewayOp.IDENTIFY);
      return (ws.sent[0]!.d as { intents: number }).intents;
    };

    const ctx1 = new MockDurableObjectState("shared-shard-0", storage);
    const first = make(ctx1);
    await first.controller.start({ shardId: 0, totalShards: 1 });
    const asked = identified(sockets[0]!);
    assert.equal(asked, SHARED_INTENTS);
    assert.equal(asked, EDGE_INTENTS | Intents.GUILD_MEMBERS, "members join and leave (GUILD_MEMBER_ADD/REMOVE)");

    // Discord refuses a privileged intent: the shard connects again without Server Members, rather than going dark.
    sockets[0]!.simulateClose(4014);
    await ctx1.flush();
    assert.notEqual(first.controller.status().state, "fatal");
    assert.equal(first.controller.status().refusedIntents, Intents.GUILD_MEMBERS);
    assert.deepEqual(errors, [{ type: "cf_shared_gateway_intent_refused", shardId: 0, from: SHARED_INTENTS, to: EDGE_INTENTS }]);
    // The Worker records it as the Node gateway did (an ops event, gateway_fatal), which the watcher raises.
    assert.deepEqual(reported, [{
      url: "https://internal/_internal/gateway/app-status",
      secret: "sec",
      body: { event: "shared_intent_refused", shardId: 0, from: SHARED_INTENTS, to: EDGE_INTENTS },
    }]);
    await first.controller.onAlarm();
    assert.equal(identified(sockets[1]!), EDGE_INTENTS);
    sockets[1]!.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "sess-edge", resume_gateway_url: "wss://resume.discord.gg", user: { id: "1" } } });
    sockets[1]!.receive({ op: GatewayOp.DISPATCH, s: 2, t: "MESSAGE_CREATE", d: { id: "m1" } });
    await ctx1.flush();
    await first.controller.onAlarm();

    // A restart (a deploy) remembers the refusal, so it resumes that session rather than asking again.
    const ctx2 = new MockDurableObjectState("shared-shard-0", storage);
    const second = make(ctx2);
    clock += 60_000;
    await second.controller.onAlarm();
    assert.equal(sockets[2]!.url, "wss://resume.discord.gg/?v=10&encoding=json");
    sockets[2]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.deepEqual(sockets[2]!.sent[0], { op: GatewayOp.RESUME, d: { token: "camel-token", session_id: "sess-edge", seq: 2 } });
    assert.equal(second.controller.status().intents, EDGE_INTENTS);

    // A day on, the next new session asks for Server Members again.
    clock += INTENT_RETRY_MS;
    sockets[2]!.receive({ op: GatewayOp.INVALID_SESSION, d: false });
    await ctx2.flush();
    clock += 1_000;
    await second.controller.onAlarm();
    assert.equal(identified(sockets[3]!), SHARED_INTENTS);
    assert.equal(second.controller.status().refusedIntents, 0);
    await ctx2.flush();
    assert.equal(await storage.get("refused_intents"), undefined);
  });

  it("lets go of a saved session made with other intents (the cutover's, without Server Members) and identifies", async (t) => {
    t.mock.method(console, "log", () => {});
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("shared-shard-0", storage);
    // What the shard kept before: every /start wrote EDGE_INTENTS into its config, and its session was made with them.
    await storage.put("session_id", "sess-old");
    await storage.put("resume_gateway_url", "wss://old-resume.discord.gg");
    await storage.put("seq", 535_327);
    await storage.put("shard_config", { shardId: 0, totalShards: 1, intents: EDGE_INTENTS, gatewayUrl: "wss://gateway.discord.gg" });
    const sockets: MockWebSocket[] = [];
    const gatewayDo = new SharedGatewayDO(ctx, { DISCORD_TOKEN: "camel-token" }, {
      useInternalTimers: false,
      jitter: false,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onDispatch: () => {},
    });

    await gatewayDo.controller.start({ shardId: 0, totalShards: 1 });
    assert.equal(sockets[0]!.url, "wss://gateway.discord.gg/?v=10&encoding=json", "not the old session's resume URL");
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(sockets[0]!.sent[0]!.op, GatewayOp.IDENTIFY);
    assert.equal((sockets[0]!.sent[0]!.d as { intents: number }).intents, SHARED_INTENTS);
    await ctx.flush();
    assert.equal(await storage.get("session_id"), undefined);

    sockets[0]!.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "sess-new", resume_gateway_url: "wss://new-resume.discord.gg", user: { id: "1" } } });
    await ctx.flush();
    assert.equal(await storage.get("session_id"), "sess-new");
    assert.equal(await storage.get("session_intents"), SHARED_INTENTS);
    assert.deepEqual(await storage.get("shard_config"), { shardId: 0, totalShards: 1, gatewayUrl: "wss://gateway.discord.gg", presence: null });
    assert.equal(gatewayDo.controller.status().sessionIntents, SHARED_INTENTS);
  });

  it("forwards thread events, cut to each thread's id, type and parent", async () => {
    const ctx = new MockDurableObjectState("shared-shard-0");
    const socket = new MockWebSocket("wss://gateway.discord.gg");
    const dispatches: GatewayDispatchEnvelope[] = [];
    const controller = new SharedGatewayController({
      storage: ctx.storage,
      waitUntil: (p) => ctx.waitUntil(p),
      token: "camel-token",
      useInternalTimers: false,
      createWebSocket: () => socket,
      onDispatch: (envelope) => void dispatches.push(envelope),
    });
    await controller.start();
    socket.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "sess" } });
    const heavy = { name: "help", owner_id: "3", member_count: 40, thread_metadata: { archived: false }, member: { id: "1", user_id: "2" } };
    socket.receive({ op: GatewayOp.DISPATCH, s: 2, t: "THREAD_CREATE", d: { id: "11", type: 11, parent_id: "10", guild_id: "1", ...heavy } });
    socket.receive({ op: GatewayOp.DISPATCH, s: 3, t: "THREAD_MEMBERS_UPDATE", d: { id: "11", guild_id: "1" } });
    socket.receive({ op: GatewayOp.DISPATCH, s: 4, t: "THREAD_LIST_SYNC", d: { guild_id: "1", channel_ids: ["10"], threads: [{ id: "12", type: 12, parent_id: "10", ...heavy }], members: [{ id: "12", user_id: "2" }] } });
    socket.receive({ op: GatewayOp.DISPATCH, s: 5, t: "THREAD_DELETE", d: { id: "11", type: 11, parent_id: "10", guild_id: "1" } });
    // A new session's GUILD_CREATE: its open threads stay, cut the same way, so the Worker needn't look them up.
    socket.receive({ op: GatewayOp.DISPATCH, s: 6, t: "GUILD_CREATE", d: { ...guildPayload(), threads: [{ id: "14", type: 11, parent_id: "10", ...heavy }, {}] } });
    await ctx.flush();
    assert.deepEqual(dispatches.slice(0, 3).map((envelope) => [envelope.type, envelope.data]), [
      ["THREAD_CREATE", { id: "11", type: 11, parent_id: "10", guild_id: "1" }],
      ["THREAD_LIST_SYNC", { guild_id: "1", threads: [{ id: "12", type: 12, parent_id: "10" }] }],
      ["THREAD_DELETE", { id: "11", type: 11, parent_id: "10", guild_id: "1" }],
    ]);
    assert.equal(dispatches[3]?.type, "GUILD_CREATE");
    assert.deepEqual((dispatches[3]?.data as { threads?: unknown }).threads, [{ id: "14", type: 11, parent_id: "10" }]);
    assert.equal(JSON.stringify(dispatches[3]).length < 1_000, true);
  });
});

describe("AppGatewayPoolController & AppGatewayPoolDO", () => {
  function poolApps(count: number, intents = EDGE_INTENTS): PoolAppSpec[] {
    return Array.from({ length: count }, (_, i) => ({ applicationId: String(i + 1), token: "tok", generation: 1, intents }));
  }

  it("bounds dispatches across apps and the presence feed, drops the oldest queued event, and trims guild data", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
    const warn = t.mock.method(console, "warn", () => {});
    const ctx = new MockDurableObjectState("app-pool-0");
    const sockets: MockWebSocket[] = [];
    const dispatches: GatewayDispatchEnvelope[] = [];
    let release!: () => void;
    const block = new Promise<void>((resolve) => { release = resolve; });
    const pool = new AppGatewayPoolController({
      storage: ctx.storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      useInternalTimers: false,
      dispatchConcurrency: 2,
      maxQueuedDispatches: 2,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onDispatch: async (envelope) => {
        dispatches.push(envelope);
        await block;
      },
    });
    await pool.reconcile(poolApps(2, EDGE_INTENTS | Intents.GUILD_PRESENCES));
    const [a, b] = sockets as [MockWebSocket, MockWebSocket];
    a.receive({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "session-a" } });
    a.receive({
      op: GatewayOp.DISPATCH, t: "GUILD_CREATE", s: 2,
      d: { id: "guild-a", presences: [{ user: { id: "user-a" }, status: "online" }] },
    });
    b.receive({ op: GatewayOp.DISPATCH, t: "MESSAGE_CREATE", s: 1, d: { id: "running" } });
    b.receive({ op: GatewayOp.DISPATCH, t: "MESSAGE_CREATE", s: 2, d: { id: "dropped" } });
    b.receive({
      op: GatewayOp.DISPATCH, t: "GUILD_CREATE", s: 3,
      d: {
        id: "guild-b", name: "Guild B", channels: [{ id: "channel", type: 0, name: "unused" }],
        members: [{}], presences: [{}], roles: [{}], emojis: [{}], stickers: [{}], threads: [{}],
        stage_instances: [{}], guild_scheduled_events: [{}], soundboard_sounds: [{}],
      },
    });
    a.receive({
      op: GatewayOp.DISPATCH, t: "PRESENCE_UPDATE", s: 3,
      d: { guild_id: "guild-a", user: { id: "user-a" }, status: "offline" },
    });
    t.mock.timers.tick(10_000);

    assert.deepEqual(dispatches.map((envelope) => envelope.type), ["GUILD_CREATE", "MESSAGE_CREATE"]);
    assert.equal(pool.status().dispatchInFlight, 2);
    assert.equal(pool.status().dispatchQueued, 2);
    assert.equal(pool.status().dispatchDropped, 1);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0]?.arguments[0]), /"type":"cf_gateway_dispatch_queue_overflow"/);

    release();
    await ctx.flush();
    const [, , guild, presence] = dispatches;
    assert.equal(guild?.applicationId, "2");
    assert.deepEqual(JSON.parse(JSON.stringify(guild?.data)), {
      id: "guild-b", name: "Guild B", channels: [{ id: "channel", type: 0 }],
    });
    assert.deepEqual(presence, {
      source: "app", applicationId: "1", shardId: 0, totalShards: 1, type: "PRESENCE_CHANGE",
      data: {
        key: "1:PRESENCE:guild-a:user-a:170000000",
        change: {
          guild: "guild-a", user: "user-a",
          before: { status: "online", activities: [], customStatus: null },
          after: { status: "offline", activities: [], customStatus: null },
        },
      },
      meta: { session: "session-a", seq: 3 }, receivedAt: 1_700_000_010_000,
    });
    assert.equal(pool.status().dispatchInFlight, 0);
    assert.equal(pool.status().dispatchQueued, 0);
    assert.equal(pool.status().dispatchDropped, 1);
  });

  it("opens four sockets per 250 ms wave on reconcile and after simultaneous closes", async (t) => {
    const start = 1_700_000_000_000;
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    const sockets: MockWebSocket[] = [];
    const openedAt: number[] = [];
    const pool = new AppGatewayPoolController({
      storage: new MockDurableObjectStorage(),
      poolCount: 1,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        openedAt.push(Date.now() - start);
        return ws;
      },
    });
    const reconciled = pool.reconcile(poolApps(9));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(openedAt, [0, 0, 0, 0]);
    t.mock.timers.tick(249);
    assert.equal(openedAt.length, 4);
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.deepEqual(openedAt.slice(4), [250, 250, 250, 250]);
    t.mock.timers.tick(250);
    await reconciled;
    assert.deepEqual(openedAt.slice(8), [500]);

    for (const ws of sockets.slice()) ws.simulateClose(1006);
    t.mock.timers.tick(0);
    assert.equal(openedAt.length, 9);
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(250);
      await Promise.resolve();
    }
    assert.deepEqual(openedAt.slice(9), [750, 750, 750, 750, 1000, 1000, 1000, 1000, 1250]);
    await pool.stop();
  });

  it("paces alarm reconnects and leaves more than 32 sockets to the next alarm", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
    const sockets: MockWebSocket[] = [];
    const pool = new AppGatewayPoolController({
      storage: new MockDurableObjectStorage(),
      poolCount: 1,
      connectBatchSize: 16,
      connectWaveDelayMs: 25,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const reconciled = pool.reconcile(poolApps(33));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sockets.length, 16);
    t.mock.timers.tick(25);
    await Promise.resolve();
    assert.equal(sockets.length, 32);
    t.mock.timers.tick(25);
    await reconciled;
    assert.equal(sockets.length, 33);

    // Let the watchdog find dropped sockets with no close callbacks or per-app reconnect timers.
    for (const ws of sockets) ws.readyState = 3;
    t.mock.timers.tick(DEFAULT_RECONCILE_INTERVAL_MS);
    const alarm = pool.onAlarm();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sockets.length, 33 + 16);
    t.mock.timers.tick(24);
    assert.equal(sockets.length, 33 + 16);
    t.mock.timers.tick(1);
    await alarm;
    assert.equal(sockets.length, 33 + 32);
    t.mock.timers.tick(DEFAULT_RECONCILE_INTERVAL_MS);
    await pool.onAlarm();
    assert.equal(sockets.length, 33 + 33);
    await pool.stop();
  });

  it("cancels pending waves and leaves the alarm off when stopped during reconcile", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
    const storage = new MockDurableObjectStorage();
    const sockets: MockWebSocket[] = [];
    const pool = new AppGatewayPoolController({
      storage,
      poolCount: 1,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const reconciled = pool.reconcile(poolApps(5));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sockets.length, 4);
    await pool.stop();
    await reconciled;
    t.mock.timers.tick(250);
    await Promise.resolve();
    assert.equal(sockets.length, 4);
    assert.ok(sockets.every((ws) => ws.closeCalls[0]?.reason === "pool_stopped"));
    assert.equal(storage.alarmAt, null);
  });

  it("does not open a second socket when an alarm connects an app during reconcile", async () => {
    let release!: () => void;
    const block = new Promise<void>((resolve) => { release = resolve; });
    class DelayedStorage extends MockDurableObjectStorage {
      override async get<T>(key: string): Promise<T | undefined> {
        if (key === "app_session:2") await block;
        return super.get<T>(key);
      }
    }
    const sockets: MockWebSocket[] = [];
    const pool = new AppGatewayPoolController({
      storage: new DelayedStorage(),
      poolCount: 1,
      useInternalTimers: false,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const reconciled = pool.reconcile(poolApps(2));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await pool.onAlarm();
    assert.equal(sockets.length, 1);
    release();
    await reconciled;
    assert.equal(sockets.length, 2);
    await pool.stop();
  });

  for (const maxPresencesPerApp of [undefined, 1]) {
    const cap = maxPresencesPerApp ?? 500;
    it(`keeps ${cap} cached presences per app and releases queued changes when connections stop`, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
      const sockets: MockWebSocket[] = [];
      const presenceApps: Array<string | undefined> = [];
      const pool = new AppGatewayPoolController({
        storage: new MockDurableObjectStorage(),
        poolCount: 1,
        useInternalTimers: false,
        maxPresencesPerApp,
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url);
          sockets.push(ws);
          return ws;
        },
        onDispatch: (envelope) => {
          if (envelope.type === "PRESENCE_CHANGE") presenceApps.push(envelope.applicationId);
        },
      });
      const apps = poolApps(2, EDGE_INTENTS | Intents.GUILD_PRESENCES);
      await pool.reconcile(apps);
      const seed = (ws: MockWebSocket, id: string, count: number) => ws.receive({
        op: GatewayOp.DISPATCH, t: "GUILD_CREATE",
        d: {
          id,
          presences: Array.from({ length: count }, (_, i) => ({ user: { id: String(i) }, status: "online" })),
        },
      });
      const update = (ws: MockWebSocket, guild: string, status: string) => ws.receive({
        op: GatewayOp.DISPATCH, t: "PRESENCE_UPDATE",
        d: { guild_id: guild, user: { id: "0" }, status },
      });
      const [a, b] = sockets as [MockWebSocket, MockWebSocket];
      seed(a, "oversized", cap + 1);
      update(a, "oversized", "offline");
      a.receive({ op: GatewayOp.DISPATCH, t: "GUILD_DELETE", d: { id: "oversized" } });
      seed(a, "fits", cap);
      update(a, "fits", "offline");
      seed(b, "fits", cap);
      update(b, "fits", "offline");
      await Promise.resolve();
      t.mock.timers.tick(10_000);
      assert.deepEqual(presenceApps, ["1", "2"]);

      update(a, "fits", "online");
      update(b, "fits", "online");
      await pool.reconcile([apps[1]!]);
      t.mock.timers.tick(10_000);
      assert.deepEqual(presenceApps, ["1", "2", "2"]);

      update(b, "fits", "offline");
      await pool.stop();
      t.mock.timers.tick(10_000);
      assert.deepEqual(presenceApps, ["1", "2", "2"]);
    });
  }

  it("shards BYO apps deterministically across 16 pools", () => {
    const sampleApps: Array<{ applicationId: string }> = [];
    for (let i = 0; i < 320; i++) {
      // Realistic 18-digit Discord snowflakes spaced across all mod-16 residues.
      sampleApps.push({ applicationId: String(120000000000000000n + BigInt(i * 17 + 3)) });
    }

    // Deterministic across repeated calls.
    for (const app of sampleApps) {
      const idx1 = appPoolIndex(app.applicationId, DEFAULT_POOL_COUNT);
      const idx2 = appPoolIndex(app.applicationId, DEFAULT_POOL_COUNT);
      assert.equal(idx1, idx2);
      assert.ok(idx1 >= 0 && idx1 < DEFAULT_POOL_COUNT);
      assert.equal(appPoolName(app.applicationId, DEFAULT_POOL_COUNT), `app-pool-${idx1}`);
    }

    const buckets = partitionAppsByPool(sampleApps, DEFAULT_POOL_COUNT);
    assert.equal(buckets.size, 16);
    let total = 0;
    for (let i = 0; i < 16; i++) {
      const count = buckets.get(i)!.length;
      assert.equal(count, 20, `expected even distribution in pool ${i}`);
      total += count;
    }
    assert.equal(total, 320);

    // Non-numeric fallback IDs also hash deterministically into 0..15.
    const nonNumeric = appPoolIndex("custom-app-id-xyz", 16);
    assert.equal(nonNumeric, appPoolIndex("custom-app-id-xyz", 16));
    assert.ok(nonNumeric >= 0 && nonNumeric < 16);
  });

  it("reconciles add, remove, token/generation change, and in-place presence updates while ignoring other pools", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("app-pool-3", storage);
    const socketsByApp: MockWebSocket[] = [];
    const dispatches: GatewayDispatchEnvelope[] = [];
    let clock = 2_000_000_000_000;

    // Pick snowflakes that deterministically land in pool 3 (mod 16 === 3) and pool 4 (mod 16 === 4).
    const appA = String(160000000000000003n); // % 16 === 3
    const appB = String(160000000000000019n); // % 16 === 3
    const appOtherPool = String(160000000000000004n); // % 16 === 4
    assert.equal(appPoolIndex(appA, 16), 3);
    assert.equal(appPoolIndex(appB, 16), 3);
    assert.equal(appPoolIndex(appOtherPool, 16), 4);

    const pool = new AppGatewayPoolController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolIndex: 3,
      poolCount: 16,
      useInternalTimers: false,
      jitter: false,
      now: () => clock,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        socketsByApp.push(ws);
        return ws;
      },
      onDispatch: (env) => {
        dispatches.push(env);
      },
    });

    // 1. Initial reconcile adds appA & appB and ignores appOtherPool.
    const r1 = await pool.reconcile([
      {
        applicationId: appA,
        token: "tok-a-1",
        generation: 1,
        intents: EDGE_INTENTS,
        presence: { activity: "App A v1", status: "online", type: "custom" },
      },
      {
        applicationId: appB,
        token: "tok-b-1",
        generation: 1,
        intents: EDGE_INTENTS,
      },
      {
        applicationId: appOtherPool,
        token: "tok-other",
        generation: 1,
        intents: EDGE_INTENTS,
      },
    ]);

    assert.deepEqual(r1.added.sort(), [appA, appB].sort());
    assert.equal(r1.ignoredOtherPool, 1);
    assert.equal(r1.total, 2);
    assert.equal(socketsByApp.length, 2);
    assert.equal(storage.alarmAt, clock + DEFAULT_RECONCILE_INTERVAL_MS);

    // Complete handshake for both apps.
    const wsA = socketsByApp[0]!;
    const wsB = socketsByApp[1]!;
    wsA.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    wsA.receive({
      op: GatewayOp.DISPATCH,
      s: 1,
      t: "READY",
      d: { session_id: "sess-a", resume_gateway_url: "wss://a-resume.discord.gg", user: { id: "uA" } },
    });
    wsB.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    wsB.receive({
      op: GatewayOp.DISPATCH,
      s: 1,
      t: "READY",
      d: { session_id: "sess-b", resume_gateway_url: "wss://b-resume.discord.gg", user: { id: "uB" } },
    });
    wsA.receive({ op: GatewayOp.DISPATCH, s: 2, t: "MESSAGE_CREATE", d: { id: "app-msg-1" } });
    await ctx.flush();

    assert.equal(pool.status().connectedCount, 2);
    const appMsg = dispatches.find((d) => d.type === "MESSAGE_CREATE");
    assert.equal(appMsg?.source, "app");
    assert.equal(appMsg?.applicationId, appA);
    assert.deepEqual(appMsg?.meta, { session: "sess-a", seq: 2 });

    // 2. Reconcile with:
    //    - appA presence updated (in-place OP 3, NO reconnect!)
    //    - appB token/generation changed (disconnect old, reconnect fresh!)
    const r2 = await pool.reconcile([
      {
        applicationId: appA,
        token: "tok-a-1",
        generation: 1,
        intents: EDGE_INTENTS,
        presence: { activity: "App A v2", status: "idle", type: "watching" },
      },
      {
        applicationId: appB,
        token: "tok-b-2",
        generation: 2,
        intents: EDGE_INTENTS,
      },
    ]);

    assert.deepEqual(r2.presenceUpdated, [appA]);
    assert.deepEqual(r2.reconnected, [appB]);
    assert.equal(wsA.closeCalls.length, 0);
    assert.equal(wsA.sent.at(-1)?.op, GatewayOp.PRESENCE_UPDATE);
    assert.equal(wsB.closeCalls[0]?.code, 1000);
    assert.equal(socketsByApp.length, 3);

    // New socket for appB does fresh IDENTIFY with tok-b-2 (old session deleted!).
    const wsB2 = socketsByApp[2]!;
    wsB2.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(wsB2.sent[0]!.op, GatewayOp.IDENTIFY);
    assert.equal((wsB2.sent[0]!.d as { token: string }).token, "tok-b-2");

    // 3. Reconcile removing appB completely.
    const r3 = await pool.reconcile([
      {
        applicationId: appA,
        token: "tok-a-1",
        generation: 1,
        intents: EDGE_INTENTS,
        presence: { activity: "App A v2", status: "idle", type: "watching" },
      },
    ]);
    assert.deepEqual(r3.removed, [appB]);
    assert.equal(wsB2.closeCalls[0]?.code, 1000);
    assert.equal(pool.status().totalApps, 1);

    // 4. Cold pool restart with the same DO storage resumes appA using OP 6 RESUME!
    // Checkpoint updated seq via periodic alarm before simulating DO eviction.
    await pool.onAlarm();
    await ctx.flush();

    const resumedSockets: MockWebSocket[] = [];
    const restartedPool = new AppGatewayPoolController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolIndex: 3,
      poolCount: 16,
      useInternalTimers: false,
      jitter: false,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        resumedSockets.push(ws);
        return ws;
      },
    });
    await restartedPool.reconcile([
      {
        applicationId: appA,
        token: "tok-a-1",
        generation: 1,
        intents: EDGE_INTENTS,
        presence: { activity: "App A v2", status: "idle", type: "watching" },
      },
    ]);
    assert.equal(resumedSockets.length, 1);
    assert.equal(resumedSockets[0]!.url, "wss://a-resume.discord.gg/?v=10&encoding=json");
    resumedSockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(resumedSockets[0]!.sent[0]!.op, GatewayOp.RESUME);
    assert.deepEqual(resumedSockets[0]!.sent[0]!.d, {
      token: "tok-a-1",
      session_id: "sess-a",
      seq: 2,
    });
  });

  it("handles 4004 (invalid token -> needs_token) and 4014 (disallowed intent -> retries without refused intent)", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("app-pool-0", storage);
    const sockets: MockWebSocket[] = [];
    const needsTokenEvents: AppNeedsTokenEvent[] = [];
    const intentRefusedEvents: AppIntentRefusedEvent[] = [];

    const appBadToken = String(160000000000000000n); // % 16 === 0
    const appBadIntent = String(160000000000000016n); // % 16 === 0

    const pool = new AppGatewayPoolController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolIndex: 0,
      poolCount: 16,
      useInternalTimers: false,
      jitter: false,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onNeedsToken: (ev) => {
        needsTokenEvents.push(ev);
      },
      onIntentRefused: (ev) => {
        intentRefusedEvents.push(ev);
      },
    });

    await pool.reconcile([
      { applicationId: appBadToken, token: "expired-tok", generation: 7, intents: EDGE_INTENTS },
      {
        applicationId: appBadIntent,
        token: "valid-tok",
        generation: 3,
        intents: EDGE_INTENTS | Intents.GUILD_MEMBERS | Intents.GUILD_PRESENCES,
      },
    ]);
    assert.equal(sockets.length, 2);

    // 1. 4004 on appBadToken -> marks needs_token, stops reconnecting, triggers callback.
    sockets[0]!.simulateClose(4004, "Authentication failed");
    await ctx.flush();

    assert.equal(needsTokenEvents.length, 1);
    assert.deepEqual(needsTokenEvents[0], {
      applicationId: appBadToken,
      generation: 7,
      code: 4004,
      detail: "Discord refused the bot token (4004)",
    });
    const statusAfter4004 = pool.status();
    assert.equal(statusAfter4004.needsTokenCount, 1);
    assert.equal(statusAfter4004.apps[appBadToken]!.state, "needs_token");
    assert.equal(statusAfter4004.apps[appBadToken]!.lastCloseCode, 4004);

    // Alarm must NOT reconnect an app in needs_token state.
    await pool.onAlarm();
    assert.equal(sockets.length, 2);

    // 2. 4014 on appBadIntent -> drops GUILD_PRESENCES first, invokes callback, and retries without it.
    sockets[1]!.simulateClose(4014, "Disallowed intent");
    await ctx.flush();

    assert.equal(intentRefusedEvents.length, 1);
    assert.equal(intentRefusedEvents[0]!.refusedIntent, "GUILD_PRESENCES");
    assert.equal(intentRefusedEvents[0]!.nextIntents & Intents.GUILD_PRESENCES, 0);
    assert.notEqual(intentRefusedEvents[0]!.nextIntents & Intents.GUILD_MEMBERS, 0);

    // Alarm immediately opens the retry socket with reduced intents.
    await pool.onAlarm();
    assert.equal(sockets.length, 3);
    sockets[2]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(sockets[2]!.sent[0]!.op, GatewayOp.IDENTIFY);
    assert.equal(
      (sockets[2]!.sent[0]!.d as { intents: number }).intents,
      EDGE_INTENTS | Intents.GUILD_MEMBERS,
    );

    // A second 4014 drops GUILD_MEMBERS next.
    sockets[2]!.simulateClose(4014, "Disallowed intent");
    await ctx.flush();
    assert.equal(intentRefusedEvents.length, 2);
    assert.equal(intentRefusedEvents[1]!.refusedIntent, "GUILD_MEMBERS");
    assert.equal(intentRefusedEvents[1]!.nextIntents, EDGE_INTENTS);

    await pool.onAlarm();
    assert.equal(sockets.length, 4);
    sockets[3]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal((sockets[3]!.sent[0]!.d as { intents: number }).intents, EDGE_INTENTS);
  });

  it("exposes AppGatewayPoolDO HTTP endpoints (POST /reconcile, POST /presence, GET /status) and 60s alarm pull", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("app-pool-5", storage);
    const sockets: MockWebSocket[] = [];
    const statusReports: Array<Record<string, unknown>> = [];

    const appId = String(160000000000000005n); // % 16 === 5
    const pulledApps: PoolAppSpec[] = [
      { applicationId: appId, token: "pull-tok", generation: 1, intents: EDGE_INTENTS },
    ];

    const dispatchService: FetcherLike = {
      async fetch(input, init) {
        const url = new URL(String(input));
        if (url.pathname === "/_internal/gateway/apps") {
          return new Response(JSON.stringify({ apps: pulledApps }), { status: 200 });
        }
        if (url.pathname === "/_internal/gateway/app-status") {
          statusReports.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    };

    const poolDo = new AppGatewayPoolDO(
      ctx,
      {
        APP_POOL_COUNT: "16",
        INTERNAL_SECRET: "pool-secret",
        DISPATCH_SERVICE: dispatchService,
      },
      {
        useInternalTimers: false,
        jitter: false,
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      },
    );

    const authHeaders = { "x-internal-secret": "pool-secret", "content-type": "application/json" };

    // Alarm pulls apps from DISPATCH_SERVICE and reconciles pool 5.
    await poolDo.alarm();
    assert.equal(sockets.length, 1);

    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[0]!.receive({
      op: GatewayOp.DISPATCH,
      s: 1,
      t: "READY",
      d: { session_id: "pool5-sess", resume_gateway_url: "wss://p5.discord.gg", user: { id: "u5" } },
    });
    await ctx.flush();

    // POST /presence updates app presence immediately on the live socket.
    const presRes = await poolDo.fetch(
      new Request("https://do/presence", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          applicationId: appId,
          presence: { activity: "Live on CF DO", status: "online", type: "playing" },
        }),
      }),
    );
    assert.equal(presRes.status, 200);
    assert.equal(sockets[0]!.sent.at(-1)?.op, GatewayOp.PRESENCE_UPDATE);

    // POST /reconcile pushes an update cleanly.
    const recRes = await poolDo.fetch(
      new Request("https://do/reconcile", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ apps: pulledApps }),
      }),
    );
    assert.equal(recRes.status, 200);
    const recJson = (await recRes.json()) as { ok: boolean; poolIndex: number; total: number };
    assert.equal(recJson.ok, true);
    assert.equal(recJson.poolIndex, 5);
    assert.equal(recJson.total, 1);

    // 4004 triggers status report over DISPATCH_SERVICE.
    sockets[0]!.simulateClose(4004);
    await ctx.flush();
    assert.equal(statusReports.length, 1);
    assert.equal(statusReports[0]!.event, "needs_token");
    assert.equal(statusReports[0]!.applicationId, appId);

    // GET /status returns pool overview.
    const statusRes = await poolDo.fetch(new Request("https://do/status", { headers: authHeaders }));
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { poolIndex: number; needsTokenCount: number; totalApps: number };
    assert.equal(statusJson.poolIndex, 5);
    assert.equal(statusJson.totalApps, 1);
    assert.equal(statusJson.needsTokenCount, 1);
  });
});
