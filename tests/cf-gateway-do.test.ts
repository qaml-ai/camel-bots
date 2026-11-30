import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BoundedDispatchQueue,
  DAY_MS,
  DEFAULT_WATCHDOG_INTERVAL_MS,
  DISPATCH_RETRY_DELAYS_MS,
  GatewayForwardError,
  EDGE_INTENTS,
  GatewayOp,
  INTENT_RETRY_MS,
  Intents,
  SharedGatewayController,
  SharedGatewayDO,
  type SharedGatewayStatusEvent,
  WS_OPEN,
  configuredShardCount,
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
  DEFAULT_RECONNECT_REPORT_DELAY_MS,
  PRESENCE_ASKS_PER_MINUTE,
  appPoolIndex,
  appPoolName,
  partitionAppsByPool,
  type AppGatewayStateEvent,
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

  constructor(name?: string, storage = new MockDurableObjectStorage()) {
    this.storage = storage;
    this.id = { ...(name !== undefined ? { name } : {}), toString: () => `do:${name ?? "anonymous"}` };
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
    assert.deepEqual(queue.stats(), { inFlight: 4, queued: 256, dropped: 2, retrying: 0, failed: 0 });
    assert.deepEqual(overflow, [
      { inFlight: 4, queued: 256, dropped: 1, retrying: 0, failed: 0 },
      { inFlight: 4, queued: 256, dropped: 2, retrying: 0, failed: 0 },
    ]);

    release();
    await ctx.flush();
    assert.equal(peak, 4);
    assert.deepEqual(dispatched, [0, 1, 2, 3, ...Array.from({ length: 256 }, (_, i) => i + 6)]);
    assert.deepEqual(queue.stats(), { inFlight: 0, queued: 0, dropped: 2, retrying: 0, failed: 0 });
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
    assert.deepEqual(queue.stats(), { inFlight: 1, queued: 2, dropped: 0, retrying: 0, failed: 0 });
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
      retryDelaysMs: [],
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
    assert.deepEqual(queue.stats(), { inFlight: 0, queued: 0, dropped: 0, retrying: 0, failed: 2 });
  });

  it("sends a failed forward again after its delays without holding its slot, and never one the Worker refused", async () => {
    const ctx = new MockDurableObjectState("test-queue");
    const timers: Array<{ ms: number; run: () => void }> = [];
    const errors: unknown[] = [];
    const tries = new Map<number | null, number>();
    const queue = new BoundedDispatchQueue({
      maxConcurrency: 1,
      waitUntil: (p) => ctx.waitUntil(p),
      onError: (error) => errors.push(error),
      setTimer: (run, ms) => { timers.push({ ms, run }); },
      dispatch: async (envelope) => {
        const seq = envelope.meta.seq;
        const n = (tries.get(seq) ?? 0) + 1;
        tries.set(seq, n);
        // 0: the Worker threw twice (500), then took it. 1: unreachable, every time. 2: refused for good (400).
        if (seq === 0 && n <= 2) throw new GatewayForwardError("DISPATCH_SERVICE rejected MESSAGE_CREATE (500)", 500);
        if (seq === 1) throw new TypeError("Network connection lost.");
        if (seq === 2) throw new GatewayForwardError("DISPATCH_SERVICE rejected MESSAGE_CREATE (400)", 400);
      },
    });
    for (let seq = 0; seq < 4; seq++) queue.enqueue(dispatchEnvelope(seq));
    await ctx.flush();
    // The slot went on to the next events while 0 and 1 wait: before, a failed forward was logged and lost.
    assert.deepEqual([...tries.entries()], [[0, 1], [1, 1], [2, 1], [3, 1]]);
    assert.deepEqual(queue.stats(), { inFlight: 0, queued: 0, dropped: 0, retrying: 2, failed: 1 });
    assert.deepEqual(timers.map((t) => t.ms), [DISPATCH_RETRY_DELAYS_MS[0], DISPATCH_RETRY_DELAYS_MS[0]]);
    assert.equal((errors[0] as GatewayForwardError).status, 400);

    for (let round = 0; round < DISPATCH_RETRY_DELAYS_MS.length; round++) {
      const due = timers.splice(0, timers.length);
      for (const timer of due) timer.run();
      await ctx.flush();
    }
    assert.equal(tries.get(0), 3);
    assert.equal(tries.get(1), 1 + DISPATCH_RETRY_DELAYS_MS.length);
    assert.equal(tries.get(2), 1);
    assert.deepEqual(queue.stats(), { inFlight: 0, queued: 0, dropped: 0, retrying: 0, failed: 2 });
    assert.equal(errors.length, 2);
    assert.ok(errors[1] instanceof TypeError);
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
      type: "cf_gateway_dispatch_queue_overflow", shardId: 1, inFlight: 1, queued: 1, dropped: 1, retrying: 0, failed: 0,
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

    // Non-resumable INVALID_SESSION (d: false) clears persisted session and forces fresh IDENTIFY. Its 1 s floor
    // stacks with the backoff (this is attempt 3 without a READY -> 2 s), so a shard that never reaches READY slows.
    sockets[2]!.receive({ op: GatewayOp.INVALID_SESSION, d: false });
    await ctx.flush();
    assert.equal(await storage.get("session_id"), undefined);
    assert.equal(await storage.get("seq"), undefined);
    assert.equal(controller.status().nextReconnectAt, clock + 2_000);

    clock += 1_000;
    await controller.onAlarm();
    assert.equal(sockets.length, 3);
    clock += 1_000;
    await controller.onAlarm();
    assert.equal(sockets.length, 4);
    sockets[3]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 20_000 } });
    assert.equal(sockets[3]!.sent[0]!.op, GatewayOp.IDENTIFY);
  });

  it("keeps a fatal shard down across cron /start calls and evictions until /reconnect {fresh:true}", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const storage = new MockDurableObjectStorage();
    const sockets: MockWebSocket[] = [];
    let clock = 1_700_000_000_000;
    const authHeaders = { "x-internal-secret": "s", "content-type": "application/json" };
    const makeDo = (ctx: MockDurableObjectState) =>
      new SharedGatewayDO(
        ctx,
        { DISCORD_TOKEN: "shared-tok", INTERNAL_SECRET: "s" },
        {
          useInternalTimers: false,
          jitter: false,
          now: () => clock,
          createWebSocket: (url) => {
            const ws = new MockWebSocket(url);
            sockets.push(ws);
            return ws;
          },
        },
      );
    const start = (gateway: SharedGatewayDO) =>
      gateway.fetch(
        new Request("https://do/start", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ shardId: 0, totalShards: 1 }),
        }),
      );

    const ctx1 = new MockDurableObjectState("shared-shard-0", storage);
    const do1 = makeDo(ctx1);
    assert.equal((await start(do1)).status, 200);
    assert.equal(sockets.length, 1);
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(sockets[0]!.sent[0]!.op, GatewayOp.IDENTIFY);

    // Discord refuses the token: fatal, persisted, logged once with its code.
    sockets[0]!.simulateClose(4004, "Authentication failed");
    await ctx1.flush();
    assert.deepEqual(await storage.get("fatal"), { code: 4004, at: clock, shard: "0/1" });
    assert.equal(await storage.get("session_id"), undefined);
    const fatalLogs = errors.mock.calls
      .map((c) => JSON.parse(String(c.arguments[0])) as { type: string; code?: number })
      .filter((e) => e.type === "cf_shared_gateway_fatal");
    assert.deepEqual(fatalLogs.map((e) => e.code), [4004]);

    // The cron's /start every minute: refused, nothing connects, and the watchdog alarm goes quiet.
    const refused = await start(do1);
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { error: string }).error, "fatal");
    assert.equal(sockets.length, 1);
    clock += 25_000;
    await do1.alarm();
    assert.equal(sockets.length, 1);
    assert.equal(do1.controller.status().alarmScheduledAt, null);

    // A fresh isolate on the same storage (eviction) reads the fatal back: still refused.
    const ctx2 = new MockDurableObjectState("shared-shard-0", storage);
    const do2 = makeDo(ctx2);
    assert.equal((await start(do2)).status, 409);
    assert.equal(sockets.length, 1);
    assert.equal(do2.controller.status().state, "fatal");
    assert.deepEqual(do2.controller.status().fatal, { code: 4004, at: clock - 25_000, shard: "0/1" });

    // /reconnect without fresh does not clear it; with fresh it does, and a new socket opens.
    const plain = await do2.fetch(new Request("https://do/reconnect", { method: "POST", headers: authHeaders, body: "{}" }));
    assert.equal(plain.status, 409);
    assert.equal(sockets.length, 1);
    const fresh = await do2.fetch(
      new Request("https://do/reconnect", { method: "POST", headers: authHeaders, body: JSON.stringify({ fresh: true }) }),
    );
    assert.equal(fresh.status, 200);
    await ctx2.flush();
    assert.equal(await storage.get("fatal"), undefined);
    assert.equal(do2.controller.status().state, "reconnecting");
    assert.equal(storage.alarmAt, clock + DEFAULT_WATCHDOG_INTERVAL_MS);
    await do2.alarm();
    assert.equal(sockets.length, 2);
    assert.equal((await start(do2)).status, 200);
  });

  it("backs off, stops IDENTIFYing at the daily budget, and keeps the budget across eviction", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const storage = new MockDurableObjectStorage();
    const sockets: MockWebSocket[] = [];
    let clock = 1_700_000_000_000;
    const makeController = (ctx: MockDurableObjectState) =>
      new SharedGatewayController({
        storage,
        waitUntil: (p) => ctx.waitUntil(p),
        token: "tok",
        identifiesPerDay: 3,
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

    const ctx1 = new MockDurableObjectState("shared-shard-0", storage);
    const c1 = makeController(ctx1);
    await c1.start();
    const firstIdentifyAt = clock;
    const delays: number[] = [];
    // Three INVALID_SESSION loops: each IDENTIFY counts and the wait grows (1 s floor, then the backoff).
    for (let i = 0; i < 3; i++) {
      const ws = sockets.at(-1)!;
      ws.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
      assert.equal(ws.sent[0]!.op, GatewayOp.IDENTIFY, `attempt ${i + 1} identifies`);
      ws.receive({ op: GatewayOp.INVALID_SESSION, d: false });
      const next = c1.status().nextReconnectAt!;
      delays.push(next - clock);
      clock = next;
      await c1.onAlarm();
      assert.equal(sockets.length, i + 2);
    }
    assert.deepEqual(delays, [1_000, 1_000, 2_000]);
    await ctx1.flush();
    assert.equal((await storage.get<number[]>("identify_history"))!.length, 3);

    // The fourth HELLO finds the budget spent: no IDENTIFY, the socket closes, and the shard waits for the oldest to age.
    sockets[3]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(sockets[3]!.sent.length, 0);
    assert.deepEqual(sockets[3]!.closeCalls, [{ code: 1000, reason: "identify_budget_exhausted" }]);
    assert.equal(c1.status().state, "exhausted");
    assert.equal(c1.status().nextReconnectAt, firstIdentifyAt + 86_400_000);
    assert.equal(c1.status().identifiesToday, 3);
    const budgetLogs = errors.mock.calls
      .map((c) => JSON.parse(String(c.arguments[0])) as { type: string; identifies?: number })
      .filter((e) => e.type === "cf_shared_gateway_identify_budget");
    assert.deepEqual(budgetLogs.map((e) => e.identifies), [3]);
    clock += 25_000;
    await c1.onAlarm();
    assert.equal(sockets.length, 4);

    // Evicted and restarted by the cron: the persisted history still says no.
    const ctx2 = new MockDurableObjectState("shared-shard-0", storage);
    const c2 = makeController(ctx2);
    await c2.start();
    assert.equal(sockets.length, 5);
    sockets[4]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(sockets[4]!.sent.length, 0);
    assert.equal(c2.status().state, "exhausted");
    clock += 25_000;
    await c2.onAlarm();
    assert.equal(sockets.length, 5);

    // A day after the first IDENTIFY there is room again.
    clock = firstIdentifyAt + 86_400_000;
    await c2.onAlarm();
    assert.equal(sockets.length, 6);
    sockets[5]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(sockets[5]!.sent[0]!.op, GatewayOp.IDENTIFY);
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

  it("a 4014 on camelBot's gateway drops only the refused intent, kept across a restart and asked for a day later; its configured intents stay the cron's", async (t) => {
    // What the cron configures from the camel app's flags (sharedIntents) when Discord lets it have Server Members.
    const WITH_MEMBERS = EDGE_INTENTS | Intents.GUILD_MEMBERS;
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
    await first.controller.start({ shardId: 0, totalShards: 1, intents: WITH_MEMBERS });
    assert.equal(identified(sockets[0]!), WITH_MEMBERS);

    // Discord refuses a privileged intent: the shard connects again without Server Members, rather than going dark.
    sockets[0]!.simulateClose(4014);
    await ctx1.flush();
    assert.notEqual(first.controller.status().state, "fatal");
    assert.equal(first.controller.status().refusedIntents, Intents.GUILD_MEMBERS);
    assert.deepEqual(errors, [{ type: "cf_shared_gateway_intent_refused", shardId: 0, from: WITH_MEMBERS, to: EDGE_INTENTS }]);
    // The configured intents are still the cron's, so it doesn't configure the shard again each minute.
    assert.equal(first.controller.status().intents, WITH_MEMBERS);
    // The Worker records it as the Node gateway did (gateway_fatal, code 4014, the intents refused), which the watcher raises.
    assert.deepEqual(reported, [{
      url: "https://internal/_internal/gateway/app-status",
      secret: "sec",
      body: { event: "shared", kind: "fatal", code: 4014, intents: WITH_MEMBERS, shardId: 0, totalShards: 1 },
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
    assert.equal(second.controller.status().intents, WITH_MEMBERS);
    assert.equal(second.controller.status().refusedIntents, Intents.GUILD_MEMBERS);

    // A day on, the next new session asks for Server Members again.
    clock += INTENT_RETRY_MS;
    sockets[2]!.receive({ op: GatewayOp.INVALID_SESSION, d: false });
    await ctx2.flush();
    clock += 1_000;
    await second.controller.onAlarm();
    assert.equal(identified(sockets[3]!), WITH_MEMBERS);
    assert.equal(second.controller.status().refusedIntents, 0);
    await ctx2.flush();
    assert.equal(await storage.get("refused_intents"), undefined);
  });

  it("new intents from a /start (the camel app's flags changed) ask afresh: a refusal of the old ones is let go", async (t) => {
    t.mock.method(console, "error", () => {});
    const storage = new MockDurableObjectStorage();
    const sockets: MockWebSocket[] = [];
    const controller = new SharedGatewayController({
      storage, token: "tok", useInternalTimers: false, jitter: false,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
    });
    const withMembers = EDGE_INTENTS | Intents.GUILD_MEMBERS;
    await controller.start({ shardId: 0, totalShards: 1, intents: withMembers });
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[0]!.simulateClose(4014);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(controller.status().refusedIntents, Intents.GUILD_MEMBERS);

    await controller.start({ shardId: 0, totalShards: 1, intents: withMembers });
    assert.equal(controller.status().refusedIntents, Intents.GUILD_MEMBERS, "the same intents keep the refusal");
    await controller.start({ shardId: 0, totalShards: 1, intents: withMembers | Intents.GUILD_PRESENCES });
    assert.equal(controller.status().refusedIntents, 0);
    assert.equal(await storage.get("refused_intents"), undefined);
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

describe("SharedGatewayController status events", () => {
  it("tells the control plane of each close, stall and fatal close, never of its own reconnect close", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("shared-shard-0", storage);
    const sockets: MockWebSocket[] = [];
    const status: SharedGatewayStatusEvent[] = [];
    let clock = 10_000;
    const controller = new SharedGatewayController({
      storage, waitUntil: (p) => ctx.waitUntil(p), shardId: 0, totalShards: 1, token: "tok", intents: EDGE_INTENTS,
      reconnectBaseMs: 1_000, useInternalTimers: false, jitter: false, now: () => clock,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
      onStatus: (event) => { status.push(event); },
      onError: () => {},
    });
    await controller.start();
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 20_000 } });
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "s1", resume_gateway_url: "wss://r", user: { id: "1" } } });
    await ctx.flush();
    assert.deepEqual(status, []);
    // Discord closes: `closed` with the code.
    sockets[0]!.simulateClose(1006);
    await ctx.flush();
    assert.deepEqual(status, [{ kind: "closed", code: 1006, shardId: 0, totalShards: 1 }]);
    // The reconnect goes through; a zombie socket (heartbeat never acked) is a stall, and our own 4000 close is not a close of Discord's.
    await controller.onAlarm();
    assert.equal(sockets.length, 2);
    sockets[1]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 20_000 } });
    sockets[1]!.receive({ op: GatewayOp.DISPATCH, s: 2, t: "RESUMED", d: {} });
    clock += 20_000;
    await controller.onAlarm();
    clock += 20_000;
    await controller.onAlarm();
    await ctx.flush();
    assert.equal(sockets[1]!.closeCalls[0]?.code, 4000);
    assert.deepEqual(status.slice(1), [{ kind: "stalled", shardId: 0, totalShards: 1 }]);
    // A fatal close carries the code and the intents it was refused with.
    clock += 1_000;
    await controller.onAlarm();
    const last = sockets.at(-1)!;
    const errors = console.error;
    console.error = () => {};
    try { last.simulateClose(4004); await ctx.flush(); } finally { console.error = errors; }
    assert.deepEqual(status.slice(2), [{ kind: "fatal", code: 4004, intents: EDGE_INTENTS, shardId: 0, totalShards: 1 }]);
    assert.equal(controller.status().state, "fatal");
  });

  it("emits gateway_stalled on internal-timer zombie reconnect and retries failed status reports with backoff", async (t) => {
    const start = 1_700_000_000_000;
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("shared-shard-0", storage);
    const sockets: MockWebSocket[] = [];
    const delivered: SharedGatewayStatusEvent[] = [];
    const errors: unknown[] = [];
    let attempts = 0;
    let failuresRemaining = 2;

    const controller = new SharedGatewayController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      shardId: 0,
      totalShards: 1,
      token: "tok",
      intents: EDGE_INTENTS,
      reconnectBaseMs: 1_000,
      useInternalTimers: true,
      jitter: false,
      now: () => Date.now(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onStatus: async (event) => {
        attempts++;
        if (failuresRemaining > 0) {
          failuresRemaining--;
          throw new GatewayForwardError("DISPATCH_SERVICE rejected shared status (503)", 503);
        }
        delivered.push(event);
      },
      onError: (err) => { errors.push(err); },
    });

    await controller.start();
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 10_000 } });
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "s1", resume_gateway_url: "wss://r" } });

    // First interval sends heartbeat; second interval without ACK detects zombie socket via internal timer.
    t.mock.timers.tick(10_000);
    assert.equal(sockets[0]!.sent.at(-1)?.op, GatewayOp.HEARTBEAT);
    t.mock.timers.tick(10_000);
    await ctx.flush();

    assert.equal(sockets[0]!.closeCalls[0]?.code, 4000);
    assert.equal(attempts, 1, "first attempt tried immediately on internal-timer zombie detection");
    assert.equal(delivered.length, 0, "transient 503 failed attempt 1");
    assert.equal(errors.length, 0, "transient failures do not surface until retries exhaust");

    // Retry 1 after 1_000 ms fails transiently with 503; retry 2 after 5_000 ms succeeds.
    t.mock.timers.tick(999);
    await ctx.flush();
    assert.equal(attempts, 1);
    t.mock.timers.tick(1);
    await ctx.flush();
    assert.equal(attempts, 2);
    assert.equal(delivered.length, 0);

    t.mock.timers.tick(4_999);
    await ctx.flush();
    assert.equal(attempts, 2);
    t.mock.timers.tick(1);
    await ctx.flush();
    assert.equal(attempts, 3);
    assert.deepEqual(delivered, [{ kind: "stalled", shardId: 0, totalShards: 1 }]);
    assert.equal(errors.length, 0);

    // No further retries once delivered.
    t.mock.timers.tick(60_000);
    await ctx.flush();
    assert.equal(attempts, 3);

    // Non-retryable 400 fails immediately without retrying.
    await controller.stop();

    const storage2 = new MockDurableObjectStorage();
    const ctx2 = new MockDurableObjectState("shared-shard-0", storage2);
    const sockets2: MockWebSocket[] = [];
    const delivered2: SharedGatewayStatusEvent[] = [];
    const errors2: unknown[] = [];
    let clock = start;
    let alarmAttempts = 0;
    const c2 = new SharedGatewayController({
      storage: storage2,
      waitUntil: (p) => ctx2.waitUntil(p),
      shardId: 0,
      totalShards: 1,
      token: "tok",
      intents: EDGE_INTENTS,
      useInternalTimers: false,
      jitter: false,
      now: () => clock,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets2.push(ws); return ws; },
      onStatus: async (event) => {
        alarmAttempts++;
        if (event.kind === "closed" && alarmAttempts === 1) {
          throw new GatewayForwardError("502 Bad Gateway", 502);
        }
        if (event.kind === "fatal") {
          throw new GatewayForwardError("400 Bad Request", 400);
        }
        delivered2.push(event);
      },
      onError: (err) => { errors2.push(err); },
    });
    await c2.start();
    sockets2[0]!.simulateClose(1006);
    await ctx2.flush();
    assert.equal(alarmAttempts, 1);
    assert.equal(delivered2.length, 0);

    // With internal timers off, onAlarm() retries once the 1 s backoff window passes.
    clock += 1_000;
    await c2.onAlarm();
    await ctx2.flush();
    assert.equal(alarmAttempts, 2);
    assert.deepEqual(delivered2, [{ kind: "closed", code: 1006, shardId: 0, totalShards: 1 }]);

    // 400 is non-retryable: surfaced once and dropped.
    t.mock.method(console, "error", () => {});
    sockets2[1]!.simulateClose(4004);
    await ctx2.flush();
    assert.equal(alarmAttempts, 3);
    assert.equal(errors2.length, 1);
    clock += 30_000;
    await c2.onAlarm();
    await ctx2.flush();
    assert.equal(alarmAttempts, 3);
  });

  it("clears active presence on Discord via OP 3 when setPresence(null) is called while connected", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("shared-shard-0", storage);
    const sockets: MockWebSocket[] = [];
    const controller = new SharedGatewayController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      token: "tok",
      presence: { activity: "Playing games", status: "dnd", type: "playing" },
      useInternalTimers: false,
      jitter: false,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
    });

    await controller.start();
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "s1" } });
    const beforeCount = sockets[0]!.sent.length;

    const cleared = await controller.setPresence(null);
    assert.equal(cleared, true);
    assert.equal(sockets[0]!.sent.length, beforeCount + 1);
    assert.deepEqual(sockets[0]!.sent.at(-1), {
      op: GatewayOp.PRESENCE_UPDATE,
      d: { since: null, activities: [], status: "online", afk: false },
    });

    // Calling setPresence(null) again when already null does not emit a redundant OP 3.
    await controller.setPresence(null);
    assert.equal(sockets[0]!.sent.length, beforeCount + 1);
  });
});

describe("shared gateway shard count", () => {
  // A session saved before session_shard, as production's shard 0 has it: only its shard pair decides here.
  async function oldSession(shardId = 0, totalShards = 1) {
    const storage = new MockDurableObjectStorage();
    await storage.put("session_id", "s1");
    await storage.put("resume_gateway_url", "wss://resume.example");
    await storage.put("seq", 900);
    await storage.put("shard_config", { shardId, totalShards, intents: EDGE_INTENTS, gatewayUrl: "wss://gateway.discord.gg" });
    return storage;
  }

  function mockSockets() {
    const sockets: MockWebSocket[] = [];
    const options = {
      useInternalTimers: false, jitter: false,
      createWebSocket(url: string) {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    };
    return { sockets, options };
  }

  function hello(ws: MockWebSocket) {
    ws.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
  }

  function ready(ws: MockWebSocket, session: string) {
    ws.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: session, resume_gateway_url: "wss://resume.example" } });
  }

  function assertIdentifies(ws: MockWebSocket, shard: [number, number]) {
    assert.equal(ws.sent[0]?.op, GatewayOp.IDENTIFY);
    assert.deepEqual((ws.sent[0]!.d as { shard: number[] }).shard, shard);
  }

  it("a session saved for one shard is dropped when the count goes to 3: the shard identifies as 0 of 3", async () => {
    const storage = await oldSession();
    const ctx = new MockDurableObjectState("shared-shard-0", storage);
    const { sockets, options } = mockSockets();
    const env = { DISCORD_TOKEN: "tok", SHARED_SHARD_COUNT: "3" };
    const gatewayDo = new SharedGatewayDO(ctx, env, options);
    await gatewayDo.alarm();
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0]!.url, "wss://gateway.discord.gg/?v=10&encoding=json");
    hello(sockets[0]!);
    assertIdentifies(sockets[0]!, [0, 3]);
    assert.equal(await storage.get("session_id"), undefined);

    ready(sockets[0]!, "s3");
    await ctx.flush();
    assert.equal(await storage.get("session_shard"), "0/3");
    const restarted = new SharedGatewayDO(new MockDurableObjectState("shared-shard-0", storage), env, options);
    await restarted.alarm();
    assert.equal(sockets.length, 2);
    hello(sockets[1]!);
    assert.deepEqual(sockets[1]!.sent[0], { op: GatewayOp.RESUME, d: { token: "tok", session_id: "s3", seq: 1 } });
  });

  it("a session saved before session_shard is dropped whatever shard_config says: the old code's /start may have rewritten it", async () => {
    // The rollout's mix: the new cron's /start {0, 3} reached shard 0 still on the old code, which saved 0/3 and kept
    // its 0/1 session; then shard 0 restarted on this code. Resumed, that session would get every server's events.
    for (const [saved, count] of [[3, "3"], [1, "1"]] as const) {
      const storage = await oldSession(0, saved);
      const { sockets, options } = mockSockets();
      const gatewayDo = new SharedGatewayDO(new MockDurableObjectState("shared-shard-0", storage),
        { DISCORD_TOKEN: "tok", SHARED_SHARD_COUNT: count }, options);
      await gatewayDo.alarm();
      assert.equal(sockets.length, 1);
      assert.equal(sockets[0]!.url, "wss://gateway.discord.gg/?v=10&encoding=json", "not the old session's resume URL");
      hello(sockets[0]!);
      assertIdentifies(sockets[0]!, [0, Number(count)]);
      assert.equal(await storage.get("session_id"), undefined);
    }
  });

  it("the deploy's SHARED_SHARD_COUNT wins over a /start's count (a cron on the code before, during the rollout)", async () => {
    const { sockets, options } = mockSockets();
    const gatewayDo = new SharedGatewayDO(
      new MockDurableObjectState("shared-shard-0"),
      { DISCORD_TOKEN: "tok", SHARED_SHARD_COUNT: "3", INTERNAL_SECRET: "sec" },
      options,
    );
    const res = await gatewayDo.fetch(
      new Request("https://do/start", {
        method: "POST",
        headers: { "x-internal-secret": "sec", "content-type": "application/json" },
        body: JSON.stringify({ shardId: 0, totalShards: 1 }),
      }),
    );
    assert.equal(res.status, 200);
    hello(sockets[0]!);
    assertIdentifies(sockets[0]!, [0, 3]);
    assert.equal(gatewayDo.controller.status().totalShards, 3);
  });

  it("fails closed with 503 when SharedGatewayDO has no INTERNAL_SECRET and rejects wrong secret with 403", async () => {
    const unconfigured = new SharedGatewayDO(new MockDurableObjectState("shared-shard-0"), { DISCORD_TOKEN: "tok" });
    assert.equal((await unconfigured.fetch(new Request("https://do/status"))).status, 503);

    const configured = new SharedGatewayDO(new MockDurableObjectState("shared-shard-0"), {
      DISCORD_TOKEN: "tok",
      INTERNAL_SECRET: "shared-sec",
    });
    assert.equal((await configured.fetch(new Request("https://do/status"))).status, 403);
    assert.equal(
      (await configured.fetch(new Request("https://do/status", { headers: { "x-internal-secret": "wrong" } }))).status,
      403,
    );
    assert.equal(
      (await configured.fetch(new Request("https://do/status", { headers: { "x-internal-secret": "shared-sec" } }))).status,
      200,
    );
  });

  it("configuredShardCount reads a number or a string, and anything else as unset", () => {
    assert.equal(configuredShardCount({ SHARED_SHARD_COUNT: " 3 " }), 3);
    assert.equal(configuredShardCount({ SHARED_SHARD_COUNT: 2 as unknown as string }), 2);
    assert.equal(configuredShardCount({ SHARED_SHARD_COUNT: {} as unknown as string, DISCORD_TOTAL_SHARDS: "4" }), 4);
    assert.equal(configuredShardCount({ SHARED_SHARD_COUNT: "", DISCORD_TOTAL_SHARDS: "4" }), 4);
    assert.equal(configuredShardCount({ SHARED_SHARD_COUNT: "0" }), undefined);
    assert.equal(configuredShardCount({}), undefined);
  });

  it("a /start with a new count ends the live session and identifies afresh", async () => {
    const storage = new MockDurableObjectStorage();
    const { sockets, options } = mockSockets();
    const controller = new SharedGatewayController({ storage, token: "tok", now: () => 1_700_000_000_000, ...options });
    await controller.start({ shardId: 0, totalShards: 1 });
    hello(sockets[0]!);
    ready(sockets[0]!, "s1");

    await controller.start({ shardId: 0, totalShards: 2 });
    assert.equal(sockets[0]!.closeCalls[0]?.code, 1000);
    assert.equal(sockets.length, 2);
    hello(sockets[1]!);
    assertIdentifies(sockets[1]!, [0, 2]);
    ready(sockets[1]!, "s2");
    await controller.start({ shardId: 0, totalShards: 2 });
    assert.equal(sockets.length, 2);
  });

  it("a socket still between IDENTIFY and READY when the count changes is let go, so its READY isn't taken for the new pair", async () => {
    const storage = new MockDurableObjectStorage();
    const { sockets, options } = mockSockets();
    const controller = new SharedGatewayController({ storage, token: "tok", now: () => 1_700_000_000_000, ...options });
    await controller.start({ shardId: 0, totalShards: 1 });
    hello(sockets[0]!);
    assertIdentifies(sockets[0]!, [0, 1]);

    await controller.start({ shardId: 0, totalShards: 2 });
    assert.equal(sockets[0]!.closeCalls[0]?.code, 1000);
    assert.equal(sockets.length, 2);
    hello(sockets[1]!);
    assertIdentifies(sockets[1]!, [0, 2]);
    ready(sockets[1]!, "s2");
    assert.equal(controller.status().sessionShard, "0/2");
  });

  it("a 4011 keeps the shard down as its pair and names the fix; a /start with a raised count identifies at once", async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    const storage = new MockDurableObjectStorage();
    const { sockets, options } = mockSockets();
    const clock = 1_700_000_000_000;
    const config = { storage, token: "tok", now: () => clock, ...options };
    const pair = { shardId: 0, totalShards: 1 };
    const controller = new SharedGatewayController(config);
    await controller.start(pair);
    hello(sockets[0]!);
    sockets[0]!.simulateClose(4011);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(controller.status().state, "fatal");
    assert.deepEqual(controller.status().fatal, { code: 4011, at: clock, shard: "0/1" });
    const line = logged.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))).find((l) => l.type === "cf_shared_gateway_fatal");
    assert.equal(line?.code, 4011);
    assert.match(line?.action, /SHARED_SHARD_COUNT/);

    // The cron's /start each minute and a restart don't IDENTIFY again as the same pair.
    assert.equal(await controller.start(pair), false);
    await controller.onAlarm();
    const restarted = new SharedGatewayController(config);
    assert.equal(await restarted.start(pair), false);
    await restarted.onAlarm();
    assert.equal(sockets.length, 1);

    // The raised count's /start is another pair: it identifies as that pair.
    assert.equal(await restarted.start({ shardId: 0, totalShards: 2 }), true);
    assert.equal(sockets.length, 2);
    hello(sockets[1]!);
    assertIdentifies(sockets[1]!, [0, 2]);
    assert.equal(restarted.status().fatal, null);
    assert.equal(await storage.get("fatal"), undefined);
  });

  it("a deploy that raises SHARED_SHARD_COUNT brings back a shard a 4011 kept down (one kept before fatal named its pair too)", async () => {
    const storage = await oldSession();
    await storage.delete(["session_id", "resume_gateway_url", "seq"]);
    // A fatal close as kept before it named its pair: shard_config says which.
    await storage.put("fatal", { code: 4011, at: 1_700_000_000_000 });
    const { sockets, options } = mockSockets();
    const held = new SharedGatewayDO(new MockDurableObjectState("shared-shard-0", storage), { DISCORD_TOKEN: "tok", SHARED_SHARD_COUNT: "1" }, options);
    await held.alarm();
    assert.equal(sockets.length, 0, "the same count stays down");

    const raised = new SharedGatewayDO(new MockDurableObjectState("shared-shard-0", storage), { DISCORD_TOKEN: "tok", SHARED_SHARD_COUNT: "3" }, options);
    await raised.alarm();
    assert.equal(sockets.length, 1);
    hello(sockets[0]!);
    assertIdentifies(sockets[0]!, [0, 3]);
    assert.equal(await storage.get("fatal"), undefined);
  });

  it("a shard past SHARED_SHARD_COUNT stops itself", async () => {
    const storage = await oldSession(2, 3);
    await storage.setAlarm(1_700_000_000_000);
    const { sockets, options } = mockSockets();
    const env = { DISCORD_TOKEN: "tok", SHARED_SHARD_COUNT: "2" };
    const retired = new SharedGatewayDO(new MockDurableObjectState("shared-shard-2", storage), env, options);
    await retired.alarm();
    assert.equal(sockets.length, 0);
    assert.equal(storage.alarmAt, null);
    const active = new SharedGatewayDO(new MockDurableObjectState("shared-shard-1", await oldSession(1, 3)), env, options);
    await active.alarm();
    assert.equal(sockets.length, 1);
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

  it("reports each app's gateway state once per change: connected, reconnecting with why, offline when it stops trying", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
    t.mock.method(console, "error", () => {});
    const ctx = new MockDurableObjectState("app-pool-0");
    const sockets: MockWebSocket[] = [];
    const states: AppGatewayStateEvent[] = [];
    const pool = new AppGatewayPoolController({
      storage: ctx.storage, waitUntil: (p) => ctx.waitUntil(p), poolCount: 1, useInternalTimers: false,
      reconnectBaseMs: 1_000,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
      onGatewayState: (event) => { states.push(event); },
    });
    await pool.reconcile([{ applicationId: "100000000000000001", token: "tok", generation: 3, intents: EDGE_INTENTS }]);
    const a = sockets[0]!;
    a.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    a.receive({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "sa", resume_gateway_url: "wss://r", user: { id: "9" } } });
    await ctx.flush();
    assert.deepEqual(states, [{ applicationId: "100000000000000001", generation: 3, state: "connected", detail: null }]);
    // Discord closes: reconnecting, with the code. The same state again (a second close before READY) is not repeated.
    a.simulateClose(1006);
    await ctx.flush();
    assert.deepEqual(states.slice(1), [{ applicationId: "100000000000000001", generation: 3, state: "reconnecting", detail: "Discord closed the connection (1006)" }]);
    t.mock.timers.tick(1);
    await pool.onAlarm();
    await ctx.flush();
    assert.equal(sockets.length, 2);
    const b = sockets[1]!;
    b.simulateClose(1006);
    await ctx.flush();
    assert.equal(states.length, 2, "the same (state, detail) is reported once");
    // Back: connected again (RESUMED counts as connected).
    t.mock.timers.tick(5_000);
    await pool.onAlarm();
    await ctx.flush();
    const c = sockets[2]!;
    c.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    c.receive({ op: GatewayOp.DISPATCH, t: "RESUMED", s: 2, d: {} });
    await ctx.flush();
    assert.deepEqual(states.at(-1), { applicationId: "100000000000000001", generation: 3, state: "connected", detail: null });
    // A fatal close (4010: invalid shard) stops the app: offline, with the code.
    c.simulateClose(4010);
    await ctx.flush();
    assert.deepEqual(states.at(-1), { applicationId: "100000000000000001", generation: 3, state: "offline", detail: "Discord closed the connection with fatal code 4010" });
    assert.equal(states.length, 4);
  });

  it("serializes per-connection gateway state reports and coalesces transitions so a slow reconnecting POST never overtakes connected", async () => {
    const ctx = new MockDurableObjectState("app-pool-0");
    const sockets: MockWebSocket[] = [];
    const started: AppGatewayStateEvent[] = [];
    const committed: AppGatewayStateEvent[] = [];
    let activeForApp1 = 0;
    let peakForApp1 = 0;
    let releaseSlowReconnect!: () => void;
    const slowReconnectGate = new Promise<void>((resolve) => { releaseSlowReconnect = resolve; });

    const pool = new AppGatewayPoolController({
      storage: ctx.storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      useInternalTimers: false,
      reconnectBaseMs: 1_000,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
      onGatewayState: async (event) => {
        started.push(event);
        if (event.applicationId === "1") {
          peakForApp1 = Math.max(peakForApp1, ++activeForApp1);
          try {
            if (event.state === "reconnecting") await slowReconnectGate;
            committed.push(event);
          } finally {
            activeForApp1--;
          }
          return;
        }
        committed.push(event);
      },
    });

    await pool.reconcile([
      { applicationId: "1", token: "tok-1", generation: 1, intents: EDGE_INTENTS },
      { applicationId: "2", token: "tok-2", generation: 1, intents: EDGE_INTENTS },
    ]);
    const [ws1, ws2] = sockets as [MockWebSocket, MockWebSocket];
    ws1.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    ws1.receive({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "s1", resume_gateway_url: "wss://r1" } });
    await ctx.flush();
    assert.deepEqual(committed.map((e) => [e.applicationId, e.state]), [["1", "connected"]]);

    // Trigger reconnecting (slow POST stays in flight), then immediately resume to connected + bounce again before it finishes.
    ws1.receive({ op: GatewayOp.RECONNECT });
    assert.equal(activeForApp1, 1);
    assert.deepEqual(started.map((e) => [e.applicationId, e.state]), [["1", "connected"], ["1", "reconnecting"]]);

    // App 2 is independent and must not be blocked by app 1's slow POST.
    ws2.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    ws2.receive({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "s2", resume_gateway_url: "wss://r2" } });
    await Promise.resolve();
    assert.ok(committed.some((e) => e.applicationId === "2" && e.state === "connected"));

    // App 1 opens replacement socket and completes RESUMED while reconnecting POST is still in flight.
    await pool.onAlarm();
    const ws1b = sockets[2]!;
    ws1b.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    ws1b.receive({ op: GatewayOp.DISPATCH, t: "RESUMED", s: 2, d: {} });
    // Even if another close + resume occurs before the first POST settles, intermediate states coalesce to connected.
    ws1b.simulateClose(1006);
    await pool.onAlarm();
    const ws1c = sockets[3]!;
    ws1c.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    ws1c.receive({ op: GatewayOp.DISPATCH, t: "RESUMED", s: 3, d: {} });

    // No concurrent call was started for app 1 while the first reconnecting POST was in flight.
    assert.equal(activeForApp1, 1);
    assert.equal(peakForApp1, 1);
    assert.deepEqual(
      started.filter((e) => e.applicationId === "1").map((e) => e.state),
      ["connected", "reconnecting"],
    );

    // Release the slow reconnecting POST: connected flushes strictly afterward, never inverted.
    releaseSlowReconnect();
    await ctx.flush();
    assert.equal(peakForApp1, 1);
    assert.deepEqual(
      committed.filter((e) => e.applicationId === "1").map((e) => [e.state, e.detail]),
      [
        ["connected", null],
        ["reconnecting", "Discord asked for a reconnect"],
        ["connected", null],
      ],
    );
  });

  it("does not update reportedState optimistically on failure, retries drifted state on onAlarm(), and guards stale/4004 connections", async () => {
    const ctx = new MockDurableObjectState("app-pool-0");
    const sockets: MockWebSocket[] = [];
    const reported: AppGatewayStateEvent[] = [];
    const errors: unknown[] = [];
    const needsToken: AppNeedsTokenEvent[] = [];
    let failCount = 2;
    let clock = 1_700_000_000_000;

    const pool = new AppGatewayPoolController({
      storage: ctx.storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      useInternalTimers: false,
      now: () => clock,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
      onError: (err) => { errors.push(err); },
      onNeedsToken: (ev) => { needsToken.push(ev); },
      onGatewayState: async (event) => {
        if (failCount > 0) {
          failCount--;
          throw new Error("503 Hyperdrive unavailable");
        }
        reported.push(event);
      },
    });

    await pool.reconcile([{ applicationId: "1", token: "tok-1", generation: 1, intents: EDGE_INTENTS }]);
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "s1" } });
    await ctx.flush();

    // First attempt failed -> nothing persisted, error surfaced, no tight retry loop.
    assert.equal(reported.length, 0);
    assert.equal(errors.length, 1);

    // First alarm retries and fails again; second alarm retries and succeeds.
    await pool.onAlarm();
    await ctx.flush();
    assert.equal(reported.length, 0);
    assert.equal(errors.length, 2);

    await pool.onAlarm();
    await ctx.flush();
    assert.deepEqual(reported, [{ applicationId: "1", generation: 1, state: "connected", detail: null }]);

    // Once acknowledged, subsequent alarms do not re-report the same state.
    await pool.onAlarm();
    await ctx.flush();
    assert.equal(reported.length, 1);

    // Fatal close (offline) also retries on onAlarm() if its first POST fails transiently.
    failCount = 1;
    sockets[0]!.simulateClose(4010);
    await ctx.flush();
    assert.equal(reported.length, 1);
    assert.equal(errors.length, 3);
    await pool.onAlarm();
    await ctx.flush();
    assert.deepEqual(reported.at(-1), {
      applicationId: "1",
      generation: 1,
      state: "offline",
      detail: "Discord closed the connection with fatal code 4010",
    });

    // Stale connection guard: if generation bumps while a failed state is pending, old connection stops retrying.
    failCount = 1;
    await pool.reconcile([{ applicationId: "1", token: "tok-2", generation: 2, intents: EDGE_INTENTS }]);
    const gen2Ws = sockets[1]!;
    gen2Ws.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    gen2Ws.receive({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "s2" } });
    await ctx.flush();
    assert.equal(reported.length, 2); // gen 2 READY failed transiently

    // Bump to gen 3 before alarm runs: gen 2 must never retry or report after replacement.
    await pool.reconcile([{ applicationId: "1", token: "tok-3", generation: 3, intents: EDGE_INTENTS }]);
    await pool.onAlarm();
    await ctx.flush();
    assert.equal(reported.length, 2);
    assert.ok(reported.every((e) => e.generation !== 2));

    // If 4004 arrives while a reconnecting POST is in flight, needs_token waits for it so offline is never overwritten.
    const order: string[] = [];
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => { releaseInFlight = resolve; });
    const ctx2 = new MockDurableObjectState("app-pool-0");
    const sockets2: MockWebSocket[] = [];
    const pool2 = new AppGatewayPoolController({
      storage: ctx2.storage,
      waitUntil: (p) => ctx2.waitUntil(p),
      poolCount: 1,
      useInternalTimers: false,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets2.push(ws); return ws; },
      onGatewayState: async (ev) => {
        order.push(`gateway:start:${ev.state}`);
        if (ev.state === "reconnecting") await inFlightGate;
        order.push(`gateway:done:${ev.state}`);
      },
      onNeedsToken: async () => {
        order.push("needs_token");
      },
    });
    await pool2.reconcile([{ applicationId: "1", token: "tok", generation: 1, intents: EDGE_INTENTS }]);
    sockets2[0]!.simulateClose(1006);
    await pool2.onAlarm();
    sockets2[1]!.simulateClose(4004);
    await Promise.resolve();
    assert.deepEqual(order, ["gateway:start:reconnecting"]);
    releaseInFlight();
    await ctx2.flush();
    assert.deepEqual(order, ["gateway:start:reconnecting", "gateway:done:reconnecting", "needs_token"]);
    assert.equal(needsToken.length, 0);
  });

  it("skips noisy reconnecting reports on fast 0 ms OP 7 reconnects and flushes reconnecting if stalled or backed off", async (t) => {
    const start = 1_700_000_000_000;
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    const ctx = new MockDurableObjectState("app-pool-0");
    const sockets: MockWebSocket[] = [];
    const states: AppGatewayStateEvent[] = [];

    const pool = new AppGatewayPoolController({
      storage: ctx.storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      jitter: false,
      connectWaveDelayMs: 0,
      reconnectBaseMs: 1_000,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
      onGatewayState: (ev) => { states.push(ev); },
    });

    await pool.reconcile([{ applicationId: "1", token: "tok", generation: 1, intents: EDGE_INTENTS }]);
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "s1", resume_gateway_url: "wss://r" } });
    await ctx.flush();
    assert.deepEqual(states, [{ applicationId: "1", generation: 1, state: "connected", detail: null }]);

    // 1. Routine OP 7 RECONNECT resumes in 150 ms -> zero noisy reconnecting/connected writes!
    sockets[0]!.receive({ op: GatewayOp.RECONNECT });
    t.mock.timers.tick(0);
    await Promise.resolve();
    assert.equal(sockets.length, 2);
    t.mock.timers.tick(150);
    sockets[1]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[1]!.receive({ op: GatewayOp.DISPATCH, t: "RESUMED", s: 2, d: {} });
    t.mock.timers.tick(DEFAULT_RECONNECT_REPORT_DELAY_MS + 1_000);
    await ctx.flush();
    assert.equal(states.length, 1, "fast 0 ms OP 7 resume emits no transient reconnecting or redundant connected");

    // 2. Stalled 0 ms OP 7 reconnect -> grace timer flushes reconnecting after DEFAULT_RECONNECT_REPORT_DELAY_MS (5 s).
    sockets[1]!.receive({ op: GatewayOp.RECONNECT });
    t.mock.timers.tick(0);
    await Promise.resolve();
    assert.equal(sockets.length, 3);
    t.mock.timers.tick(DEFAULT_RECONNECT_REPORT_DELAY_MS - 1);
    await ctx.flush();
    assert.equal(states.length, 1, "still inside grace period");
    t.mock.timers.tick(1);
    await ctx.flush();
    assert.deepEqual(states.slice(1), [
      { applicationId: "1", generation: 1, state: "reconnecting", detail: "Discord asked for a reconnect" },
    ]);

    // Once it later resumes, connected is reported.
    sockets[2]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[2]!.receive({ op: GatewayOp.DISPATCH, t: "RESUMED", s: 3, d: {} });
    await ctx.flush();
    assert.deepEqual(states.at(-1), { applicationId: "1", generation: 1, state: "connected", detail: null });

    // 3. Fast 0 ms reconnect followed immediately by a second close (backoff > 0) reports reconnecting right away.
    sockets[2]!.receive({ op: GatewayOp.RECONNECT });
    t.mock.timers.tick(0);
    await Promise.resolve();
    assert.equal(sockets.length, 4);
    t.mock.timers.tick(200);
    sockets[3]!.simulateClose(1006);
    await ctx.flush();
    assert.deepEqual(states.at(-1), {
      applicationId: "1",
      generation: 1,
      state: "reconnecting",
      detail: "Discord closed the connection (1006)",
    });

    await pool.stop();

    // 4. Even with internal timers disabled, onAlarm() flushes a deferred reconnecting report once its grace elapses.
    let clock = start;
    const ctx2 = new MockDurableObjectState("app-pool-0");
    const sockets2: MockWebSocket[] = [];
    const states2: AppGatewayStateEvent[] = [];
    const pool2 = new AppGatewayPoolController({
      storage: ctx2.storage,
      waitUntil: (p) => ctx2.waitUntil(p),
      poolCount: 1,
      useInternalTimers: false,
      reconnectReportDelayMs: DEFAULT_RECONNECT_REPORT_DELAY_MS,
      now: () => clock,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets2.push(ws); return ws; },
      onGatewayState: (ev) => { states2.push(ev); },
    });
    await pool2.reconcile([{ applicationId: "1", token: "tok", generation: 1, intents: EDGE_INTENTS }]);
    sockets2[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets2[0]!.receive({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "s1" } });
    await ctx2.flush();
    sockets2[0]!.receive({ op: GatewayOp.RECONNECT });
    clock += DEFAULT_RECONNECT_REPORT_DELAY_MS - 1;
    await pool2.onAlarm();
    await ctx2.flush();
    assert.equal(states2.length, 1);
    clock += 1;
    await pool2.onAlarm();
    await ctx2.flush();
    assert.deepEqual(states2.slice(1), [
      { applicationId: "1", generation: 1, state: "reconnecting", detail: "Discord asked for a reconnect" },
    ]);
  });

  it("sets a descriptive statusDetail on OP 9 INVALID_SESSION so reconnecting events never log detail: null", async () => {
    const ctx = new MockDurableObjectState("app-pool-0");
    const sockets: MockWebSocket[] = [];
    const states: AppGatewayStateEvent[] = [];

    const pool = new AppGatewayPoolController({
      storage: ctx.storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      useInternalTimers: false,
      jitter: false,
      reconnectBaseMs: 1_000,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
      onGatewayState: (ev) => { states.push(ev); },
    });

    await pool.reconcile([{ applicationId: "1", token: "tok", generation: 1, intents: EDGE_INTENTS }]);
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "s1" } });
    await ctx.flush();

    sockets[0]!.receive({ op: GatewayOp.INVALID_SESSION, d: false });
    await ctx.flush();
    assert.deepEqual(states.at(-1), {
      applicationId: "1",
      generation: 1,
      state: "reconnecting",
      detail: "Discord invalidated the session",
    });
    assert.equal(pool.status().apps["1"]!.statusDetail, "Discord invalidated the session");
  });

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

    // READY reported the app connected; 4004 triggers the needs_token report, both over DISPATCH_SERVICE.
    sockets[0]!.simulateClose(4004);
    await ctx.flush();
    assert.deepEqual(statusReports.map((r) => [r.event, r.applicationId, r.state ?? null]), [["gateway", appId, "connected"], ["needs_token", appId, null]]);

    // GET /status returns pool overview.
    const statusRes = await poolDo.fetch(new Request("https://do/status", { headers: authHeaders }));
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { poolIndex: number; needsTokenCount: number; totalApps: number };
    assert.equal(statusJson.poolIndex, 5);
    assert.equal(statusJson.totalApps, 1);
    assert.equal(statusJson.needsTokenCount, 1);
  });

  it("refuses an empty list that is not complete, keeps unresolved apps, and disconnects all only on complete:true", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("app-pool-0", storage);
    const sockets: MockWebSocket[] = [];
    const appA = String(160000000000000000n); // % 16 === 0
    const appB = String(160000000000000016n); // % 16 === 0
    const poolDo = new AppGatewayPoolDO(
      ctx,
      { APP_POOL_COUNT: "16", INTERNAL_SECRET: "pool-secret" },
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
    const pool = poolDo.controller;
    const specA: PoolAppSpec = { applicationId: appA, token: "tok-a", generation: 1, intents: EDGE_INTENTS };
    const specB: PoolAppSpec = { applicationId: appB, token: "tok-b", generation: 1, intents: EDGE_INTENTS };
    await pool.reconcile([specA, specB], { complete: true });
    assert.equal(sockets.length, 2);
    for (const ws of sockets) {
      ws.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: `s-${ws.url.length}` } });
    }
    await ctx.flush();
    assert.equal((await storage.list({ prefix: "app_session:" })).size, 2);

    // 1. What a failed load looks like: an empty list, not said to be complete. Nothing changes, and it is logged.
    const authHeaders = { "x-internal-secret": "pool-secret", "content-type": "application/json" };
    const emptyRes = await poolDo.fetch(
      new Request("https://do/reconcile", { method: "POST", headers: authHeaders, body: JSON.stringify({ apps: [] }) }),
    );
    assert.equal(emptyRes.status, 200);
    const empty = (await emptyRes.json()) as { ok: boolean; skipped: boolean; removed: string[]; total: number };
    assert.equal(empty.skipped, true);
    assert.deepEqual(empty.removed, []);
    assert.equal(empty.total, 2);
    assert.deepEqual(sockets.map((ws) => ws.closeCalls), [[], []]);
    assert.equal((await storage.list({ prefix: "app_session:" })).size, 2);
    assert.equal(pool.status().connectedCount, 2);
    const suspect = errors.mock.calls
      .map((c) => JSON.parse(String(c.arguments[0])) as { type: string; connections?: number })
      .filter((e) => e.type === "cf_app_gateway_pool_reconcile_suspect");
    assert.deepEqual(suspect.map((e) => e.connections), [2]);
    // A bare array body never counts as complete either.
    const bareRes = await poolDo.fetch(
      new Request("https://do/reconcile", { method: "POST", headers: authHeaders, body: "[]" }),
    );
    assert.equal(((await bareRes.json()) as { skipped: boolean }).skipped, true);
    assert.equal(pool.status().connectedCount, 2);

    // 2. App B's token would not open this time: it is `unresolved`, and keeps its connection and session.
    const kept = await pool.reconcile([specA], { unresolved: [appB], complete: true });
    assert.deepEqual(kept.kept, [appB]);
    assert.deepEqual(kept.removed, []);
    assert.deepEqual(kept.unchanged, [appA]);
    assert.deepEqual(sockets.map((ws) => ws.closeCalls), [[], []]);
    assert.equal(pool.status().connectedCount, 2);
    assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes('"type":"cf_app_gateway_pool_apps_unresolved"')));

    // 3. A complete empty list is the real "no ready apps left": everything goes.
    const all = await pool.reconcile([], { complete: true });
    assert.equal(all.skipped, false);
    assert.deepEqual(all.removed.sort(), [appA, appB].sort());
    assert.deepEqual(sockets.map((ws) => ws.closeCalls), [[{ code: 1000, reason: "removed" }], [{ code: 1000, reason: "removed" }]]);
    assert.equal((await storage.list({ prefix: "app_session:" })).size, 0);
    assert.equal(pool.status().totalApps, 0);
  });

  it("runs the heartbeat loop when the alarm's app fetch fails, and keeps apps when it answers incomplete", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("app-pool-0", storage);
    const sockets: MockWebSocket[] = [];
    let clock = 1_700_000_000_000;
    let fetchMode: "throw" | "incomplete" | "complete" = "throw";
    let fetches = 0;
    const pool = new AppGatewayPoolController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      useInternalTimers: false,
      jitter: false,
      now: () => clock,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      fetchApps: async () => {
        fetches++;
        if (fetchMode === "throw") throw new Error("hyperdrive: connection reset");
        return { apps: [], unresolved: [], complete: fetchMode === "complete" };
      },
    });
    await pool.reconcile([{ applicationId: "1", token: "tok", generation: 1, intents: EDGE_INTENTS }]);
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 20_000 } });
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "s1" } });
    assert.equal(sockets[0]!.sent.length, 1); // the IDENTIFY

    // Two reconcile intervals later the alarm pulls, the pull fails, and the heartbeat still goes out.
    clock += 2 * DEFAULT_RECONCILE_INTERVAL_MS;
    await pool.onAlarm();
    assert.equal(fetches, 1);
    assert.equal(sockets[0]!.sent.at(-1)?.op, GatewayOp.HEARTBEAT);
    assert.equal(pool.status().connectedCount, 1);
    assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes('"type":"cf_app_gateway_pool_fetch_apps_failed"')));

    // An answer without a database (`complete: false`) leaves the app alone too.
    fetchMode = "incomplete";
    sockets[0]!.receive({ op: GatewayOp.HEARTBEAT_ACK });
    clock += 2 * DEFAULT_RECONCILE_INTERVAL_MS;
    await pool.onAlarm();
    assert.equal(fetches, 2);
    assert.equal(pool.status().connectedCount, 1);
    assert.deepEqual(sockets[0]!.closeCalls, []);

    // A complete empty answer is authoritative.
    fetchMode = "complete";
    clock += 2 * DEFAULT_RECONCILE_INTERVAL_MS;
    await pool.onAlarm();
    assert.equal(pool.status().totalApps, 0);
    assert.deepEqual(sockets[0]!.closeCalls, [{ code: 1000, reason: "removed" }]);
  });

  it("persists each app's IDENTIFY budget across eviction and connects again when it frees", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const storage = new MockDurableObjectStorage();
    const sockets: MockWebSocket[] = [];
    let clock = 1_700_000_000_000;
    const spec: PoolAppSpec = { applicationId: "7", token: "tok", generation: 1, intents: EDGE_INTENTS };
    const makePool = (ctx: MockDurableObjectState) =>
      new AppGatewayPoolController({
        storage,
        waitUntil: (p) => ctx.waitUntil(p),
        poolCount: 1,
        identifiesPerDay: 2,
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

    const ctx1 = new MockDurableObjectState("app-pool-0", storage);
    const p1 = makePool(ctx1);
    await p1.reconcile([spec]);
    const firstIdentifyAt = clock;
    for (let i = 0; i < 2; i++) {
      const ws = sockets.at(-1)!;
      ws.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
      assert.equal(ws.sent[0]!.op, GatewayOp.IDENTIFY, `attempt ${i + 1} identifies`);
      ws.simulateClose(1006);
      clock = p1.status().apps["7"]!.nextReconnectAt ?? clock;
      await p1.onAlarm();
      assert.equal(sockets.length, i + 2);
    }
    await ctx1.flush();
    assert.deepEqual(await storage.get("app_budget:7"), { identifies: [firstIdentifyAt, firstIdentifyAt], exhaustedUntil: null });

    // The third HELLO has no budget: closed, exhausted until the oldest IDENTIFY ages, persisted and logged.
    sockets[2]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(sockets[2]!.sent.length, 0);
    assert.deepEqual(sockets[2]!.closeCalls, [{ code: 1000, reason: "identify_budget_exhausted" }]);
    await ctx1.flush();
    const until = firstIdentifyAt + 86_400_000;
    assert.equal(p1.status().apps["7"]!.state, "exhausted");
    assert.equal(p1.status().fatalCount, 1);
    assert.deepEqual(await storage.get("app_budget:7"), { identifies: [firstIdentifyAt, firstIdentifyAt], exhaustedUntil: until });
    assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes('"type":"cf_app_gateway_identify_budget"')));
    clock += 60_000;
    await p1.onAlarm();
    assert.equal(sockets.length, 3);

    // Evicted: the new instance reads the budget back and does not open a socket for the app.
    const ctx2 = new MockDurableObjectState("app-pool-0", storage);
    const p2 = makePool(ctx2);
    const result = await p2.reconcile([spec]);
    assert.deepEqual(result.added, ["7"]);
    assert.equal(sockets.length, 3);
    assert.equal(p2.status().apps["7"]!.state, "exhausted");
    assert.match(p2.status().apps["7"]!.statusDetail ?? "", /connects again after/);
    clock += 60_000;
    await p2.onAlarm();
    assert.equal(sockets.length, 3);

    // Once the oldest IDENTIFY is a day old, the alarm connects it and the IDENTIFY goes out.
    clock = until;
    await p2.onAlarm();
    assert.equal(sockets.length, 4);
    sockets[3]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal(sockets[3]!.sent[0]!.op, GatewayOp.IDENTIFY);
    await ctx2.flush();
    assert.deepEqual(await storage.get("app_budget:7"), { identifies: [until], exhaustedUntil: null });
  });

  it("adopts a record that caught up with a 4014 downgrade without another IDENTIFY", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("app-pool-0", storage);
    const sockets: MockWebSocket[] = [];
    const pool = new AppGatewayPoolController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      useInternalTimers: false,
      jitter: false,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const withPresence: PoolAppSpec = {
      applicationId: "9", token: "tok", generation: 1, intents: EDGE_INTENTS | Intents.GUILD_PRESENCES,
    };
    await pool.reconcile([withPresence]);
    sockets[0]!.simulateClose(4014, "Disallowed intent");
    await pool.onAlarm();
    assert.equal(sockets.length, 2);
    sockets[1]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal((sockets[1]!.sent[0]!.d as { intents: number }).intents, EDGE_INTENTS);
    sockets[1]!.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "s9" } });

    // The app-status callback cleared the presence flag, so the next cron sends the lower intents: no reconnect.
    const caughtUp = await pool.reconcile([{ ...withPresence, intents: EDGE_INTENTS }]);
    assert.deepEqual(caughtUp.unchanged, ["9"]);
    assert.deepEqual(caughtUp.reconnected, []);
    assert.equal(sockets.length, 2);
    assert.deepEqual(sockets[1]!.closeCalls, []);
    assert.equal(pool.status().apps["9"]!.state, "connected");

    // The owner switches it on in the portal and the record is re-read: a real change, so it reconnects with it.
    const restored = await pool.reconcile([withPresence]);
    assert.deepEqual(restored.reconnected, ["9"]);
    assert.equal(sockets.length, 3);
    sockets[2]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    assert.equal((sockets[2]!.sent[0]!.d as { intents: number }).intents, EDGE_INTENTS | Intents.GUILD_PRESENCES);
  });

  it("a pull answered with a bare empty list disconnects nothing (a bare list never says it is complete)", async () => {
    const ctx = new MockDurableObjectState("app-pool-0");
    const sockets: MockWebSocket[] = [];
    let body: unknown = [];
    const dispatchService: FetcherLike = { async fetch() { return new Response(JSON.stringify(body), { status: 200 }); } };
    const poolDo = new AppGatewayPoolDO(ctx, { APP_POOL_COUNT: "1", DISPATCH_SERVICE: dispatchService }, {
      useInternalTimers: false,
      jitter: false,
      reconcileIntervalMs: 0,
      onDispatch: () => {},
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    await poolDo.controller.reconcile(poolApps(2));
    await poolDo.controller.onAlarm();
    assert.equal(poolDo.controller.status().totalApps, 2);
    assert.deepEqual(sockets.map((ws) => ws.closeCalls.length), [0, 0]);
    // A bare list with apps in it still reconciles: app 2 is no longer given.
    body = poolApps(1);
    await poolDo.controller.onAlarm();
    assert.equal(poolDo.controller.status().totalApps, 1);
    assert.equal(sockets[1]!.closeCalls.length, 1);
  });

  it("reads a member's presence for ctx.discord.getPresence: as kept, else by asking Discord over op 8", async () => {
    const ctx = new MockDurableObjectState("app-pool-0");
    const sockets: MockWebSocket[] = [];
    const poolDo = new AppGatewayPoolDO(ctx, { APP_POOL_COUNT: "1", INTERNAL_SECRET: "pool-sec" }, {
      useInternalTimers: false,
      jitter: false,
      onDispatch: () => {},
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const read = async (applicationId: string, guild: string, user: string) => (await (await poolDo.fetch(new Request("https://do/presence/read", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "pool-sec" },
      body: JSON.stringify({ applicationId, guild, user }),
    }))).json()) as { ok?: boolean; presence?: { status: string }; error?: string; notHere?: boolean };

    await poolDo.controller.reconcile([
      { applicationId: "1", token: "tok", generation: 1, intents: EDGE_INTENTS | Intents.GUILD_PRESENCES, readsPresence: true },
      { applicationId: "2", token: "tok", generation: 1, intents: EDGE_INTENTS, readsPresence: true },
    ]);
    assert.deepEqual(await read("1", "10", "20"), { notHere: true }, "not live yet");
    const [withPresences, without] = sockets as [MockWebSocket, MockWebSocket];
    for (const ws of sockets) {
      ws.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
      ws.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "s", resume_gateway_url: "wss://r.discord.gg" } });
    }
    withPresences.receive({ op: GatewayOp.DISPATCH, s: 2, t: "GUILD_CREATE", d: { id: "10", presences: [{ user: { id: "20" }, status: "idle" }] } });

    // Kept from GUILD_CREATE.
    const kept = await read("1", "10", "20");
    assert.equal(kept.ok, true);
    assert.equal(kept.presence?.status, "idle");

    // A server not kept whole: asked over op 8, answered by the chunk with its nonce.
    const asking = read("1", "11", "21");
    for (let i = 0; i < 20 && withPresences.sent.at(-1)?.op !== GatewayOp.REQUEST_GUILD_MEMBERS; i++) await new Promise((resolve) => setImmediate(resolve));
    const ask = withPresences.sent.at(-1)!;
    assert.equal(ask.op, GatewayOp.REQUEST_GUILD_MEMBERS);
    const { nonce } = ask.d as { nonce: string; guild_id: string; presences: boolean };
    withPresences.receive({
      op: GatewayOp.DISPATCH, s: 3, t: "GUILD_MEMBERS_CHUNK",
      d: { guild_id: "11", nonce, members: [{ user: { id: "21" } }], presences: [{ user: { id: "21" }, status: "dnd" }] },
    });
    const asked = await asking;
    assert.equal(asked.ok, true);
    assert.equal(asked.presence?.status, "dnd");

    // At most PRESENCE_ASKS_PER_MINUTE asks a minute on one connection (Discord closes one sent 120 messages a minute):
    // one asked above, these fill the minute, the next is refused without sending anything. What's kept still answers.
    const filling = Array.from({ length: PRESENCE_ASKS_PER_MINUTE - 1 }, (_, i) => poolDo.controller.readPresence("1", "12", String(30 + i)));
    const asks = () => withPresences.sent.filter((payload) => payload.op === GatewayOp.REQUEST_GUILD_MEMBERS).length;
    assert.equal(asks(), PRESENCE_ASKS_PER_MINUTE);
    const capped = await poolDo.controller.readPresence("1", "12", "99");
    assert.equal("ok" in capped && capped.ok, false);
    assert.match("error" in capped ? capped.error : "", new RegExp(`at most ${PRESENCE_ASKS_PER_MINUTE} presences a minute`));
    assert.equal(asks(), PRESENCE_ASKS_PER_MINUTE);
    assert.equal((await read("1", "10", "20")).presence?.status, "idle");
    for (const payload of withPresences.sent.filter((sent) => sent.op === GatewayOp.REQUEST_GUILD_MEMBERS && (sent.d as { guild_id: string }).guild_id === "12")) {
      const { nonce: asked12 } = payload.d as { nonce: string };
      withPresences.receive({ op: GatewayOp.DISPATCH, s: 4, t: "GUILD_MEMBERS_CHUNK", d: { guild_id: "12", nonce: asked12, members: [], presences: [] } });
    }
    for (const answered of await Promise.all(filling)) assert.equal("ok" in answered && answered.ok && answered.presence.status, "offline");

    // An app connected without the Presence intent says what to switch on, and how camel picks it up.
    const refused = await read("2", "10", "20");
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /Presence Intent/);
    assert.match(refused.error ?? "", /press Check again/);
    assert.doesNotMatch(refused.error ?? "", /within 5 minutes/);
    assert.equal(without.sent.some((payload) => payload.op === GatewayOp.REQUEST_GUILD_MEMBERS), false);
    assert.deepEqual(await read("3", "10", "20"), { notHere: true });
  });

  it("persists POOL_CONFIG_KEY even when ctx.id.name matches poolIndex so post-eviction alarm pulls the right pool", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx1 = new MockDurableObjectState("app-pool-5", storage);
    const sockets: MockWebSocket[] = [];
    const appInPool5 = String(160000000000000005n); // % 16 === 5
    assert.equal(appPoolIndex(appInPool5, 16), 5);

    const poolDo1 = new AppGatewayPoolDO(
      ctx1,
      { APP_POOL_COUNT: "16", INTERNAL_SECRET: "pool-sec" },
      {
        useInternalTimers: false,
        jitter: false,
        createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
      },
    );

    // POST /reconcile with { poolIndex: 5, poolCount: 16 } matches ctx.id.name ("app-pool-5") — must still persist!
    const res = await poolDo1.fetch(
      new Request("https://do/reconcile", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "pool-sec" },
        body: JSON.stringify({
          poolIndex: 5,
          poolCount: 16,
          apps: [{ applicationId: appInPool5, token: "tok", generation: 1, intents: EDGE_INTENTS }],
        }),
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await storage.get("pool_config"), { poolIndex: 5, poolCount: 16 });

    // Simulate DO eviction + alarm wakeup where Cloudflare does not populate ctx.id.name (undefined).
    const fetchedPools: Array<[number, number]> = [];
    const ctx2 = new MockDurableObjectState(undefined, storage);
    assert.equal(ctx2.id.name, undefined);
    const poolDo2 = new AppGatewayPoolDO(
      ctx2,
      { APP_POOL_COUNT: "16" },
      {
        useInternalTimers: false,
        jitter: false,
        createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
        fetchApps: async (poolIndex, poolCount) => {
          fetchedPools.push([poolIndex, poolCount]);
          return { apps: [{ applicationId: appInPool5, token: "tok", generation: 1, intents: EDGE_INTENTS }], complete: true };
        },
      },
    );

    await poolDo2.alarm();
    assert.deepEqual(fetchedPools, [[5, 16]]);
    assert.equal(poolDo2.controller.status().poolIndex, 5);
    assert.equal(poolDo2.controller.status().totalApps, 1);
  });

  it("serializes overlapping reconcile() calls so only one WebSocket exists per app with zero duplicate dispatches", async () => {
    let releaseGet!: () => void;
    let firstGet = true;
    const gate = new Promise<void>((resolve) => { releaseGet = resolve; });
    class SlowFirstSessionStorage extends MockDurableObjectStorage {
      override async get<T>(key: string): Promise<T | undefined> {
        if (key === "app_session:1" && firstGet) {
          firstGet = false;
          await gate;
        }
        return super.get<T>(key);
      }
    }

    const storage = new SlowFirstSessionStorage();
    const ctx = new MockDurableObjectState("app-pool-0", storage);
    const sockets: MockWebSocket[] = [];
    const dispatches: GatewayDispatchEnvelope[] = [];
    const spec: PoolAppSpec = { applicationId: "1", token: "tok", generation: 1, intents: EDGE_INTENTS };

    const pool = new AppGatewayPoolController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      useInternalTimers: false,
      jitter: false,
      reconcileIntervalMs: 0,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
      fetchApps: async () => ({ apps: [spec], complete: true }),
      onDispatch: (env) => { dispatches.push(env); },
    });

    // Trigger overlapping POST /reconcile + onAlarm() reconcile while storage.get("app_session:1") is pending.
    const r1 = pool.reconcile([spec]);
    const r2 = pool.reconcile([spec]);
    const alarm = pool.onAlarm();
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseGet();
    const [res1, res2] = await Promise.all([r1, r2, alarm]);

    assert.equal(sockets.length, 1, "only ONE WebSocket opened despite 3 overlapping reconciles");
    assert.deepEqual(res1.added, ["1"]);
    assert.deepEqual(res2.unchanged, ["1"]);
    assert.equal(pool.status().totalApps, 1);

    // Receiving a dispatch on the single live socket dispatches exactly once.
    sockets[0]!.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "s1" } });
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, s: 2, t: "MESSAGE_CREATE", d: { id: "m1" } });
    await ctx.flush();
    assert.equal(dispatches.length, 1);

    // After replacing the connection (generation bump), any stray event from the old socket is ignored.
    await pool.reconcile([{ ...spec, generation: 2, token: "tok-2" }]);
    assert.equal(sockets.length, 2);
    sockets[0]!.receive({ op: GatewayOp.DISPATCH, s: 3, t: "MESSAGE_CREATE", d: { id: "stale-msg" } });
    sockets[0]!.simulateClose(4004);
    await ctx.flush();
    assert.equal(dispatches.length, 1, "stale socket messages are ignored");
    assert.notEqual(pool.status().apps["1"]!.state, "needs_token", "stale socket close is ignored");
  });

  it("retries failed 4004 onNeedsToken and 4014 onIntentRefused reports on onAlarm() and stops once acknowledged", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("app-pool-0", storage);
    const sockets: MockWebSocket[] = [];
    const needsTokenDelivered: AppNeedsTokenEvent[] = [];
    const intentRefusedDelivered: AppIntentRefusedEvent[] = [];
    const errors: unknown[] = [];
    let needsTokenCalls = 0;
    let intentRefusedCalls = 0;

    const pool = new AppGatewayPoolController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      useInternalTimers: false,
      jitter: false,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
      onError: (err) => { errors.push(err); },
      onNeedsToken: async (ev) => {
        needsTokenCalls++;
        if (needsTokenCalls === 1) throw new Error("503 control plane unavailable");
        needsTokenDelivered.push(ev);
      },
      onIntentRefused: async (ev) => {
        intentRefusedCalls++;
        if (intentRefusedCalls === 1) throw new Error("503 control plane unavailable");
        intentRefusedDelivered.push(ev);
      },
    });

    await pool.reconcile([
      { applicationId: "1", token: "bad-tok", generation: 1, intents: EDGE_INTENTS },
      { applicationId: "2", token: "good-tok", generation: 1, intents: EDGE_INTENTS | Intents.GUILD_PRESENCES },
    ]);

    // First attempts fail transiently.
    sockets[0]!.simulateClose(4004);
    sockets[1]!.simulateClose(4014);
    await ctx.flush();

    assert.equal(needsTokenCalls, 1);
    assert.equal(needsTokenDelivered.length, 0);
    assert.equal(intentRefusedCalls, 1);
    assert.equal(intentRefusedDelivered.length, 0);
    assert.equal(errors.length, 2);
    assert.equal(pool.status().apps["1"]!.state, "needs_token");

    // Alarm retries both (including app 1 even though state === "needs_token") and succeeds!
    await pool.onAlarm();
    await ctx.flush();

    assert.equal(needsTokenCalls, 2);
    assert.equal(needsTokenDelivered.length, 1);
    assert.equal(needsTokenDelivered[0]!.applicationId, "1");
    assert.equal(intentRefusedCalls, 2);
    assert.equal(intentRefusedDelivered.length, 1);
    assert.equal(intentRefusedDelivered[0]!.applicationId, "2");
    assert.equal(intentRefusedDelivered[0]!.refusedIntent, "GUILD_PRESENCES");

    // Subsequent alarms do NOT re-fire already acknowledged callbacks.
    await pool.onAlarm();
    await ctx.flush();
    assert.equal(needsTokenCalls, 2);
    assert.equal(intentRefusedCalls, 2);

    // If a connection is replaced before a failed 4004 retry runs, the old generation stops retrying.
    needsTokenCalls = 0; // force failure on next call
    await pool.reconcile([
      { applicationId: "1", token: "bad-tok-2", generation: 2, intents: EDGE_INTENTS },
      { applicationId: "2", token: "good-tok", generation: 1, intents: EDGE_INTENTS },
    ]);
    const gen2Socket = sockets.at(-1)!;
    gen2Socket.simulateClose(4004);
    await ctx.flush();
    assert.equal(needsTokenCalls, 1);

    await pool.reconcile([
      { applicationId: "1", token: "good-tok-3", generation: 3, intents: EDGE_INTENTS },
      { applicationId: "2", token: "good-tok", generation: 1, intents: EDGE_INTENTS },
    ]);
    await pool.onAlarm();
    await ctx.flush();
    assert.equal(needsTokenCalls, 1, "replaced generation does not retry stale 4004 report");
  });

  it("escalates exponential backoff on repeated OP 7 / OP 9 without DISPATCH while keeping first OP 7 fast", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("app-pool-0", storage);
    const sockets: MockWebSocket[] = [];
    let clock = 1_700_000_000_000;

    const pool = new AppGatewayPoolController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      reconnectBaseMs: 1_000,
      reconnectMaxMs: 4_000,
      useInternalTimers: false,
      jitter: false,
      now: () => clock,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
    });

    await pool.reconcile([
      { applicationId: "1", token: "tok-1", generation: 1, intents: EDGE_INTENTS },
      { applicationId: "2", token: "tok-2", generation: 1, intents: EDGE_INTENTS },
    ]);

    // Repeated OP 7 RECONNECT on app 1 without DISPATCH: 0 ms -> 1000 ms -> 2000 ms -> 4000 ms -> 4000 ms.
    const op7Delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      const app1Ws = i === 0 ? sockets[0]! : sockets.at(-1)!;
      app1Ws.receive({ op: GatewayOp.RECONNECT });
      const nextAt = pool.status().apps["1"]!.nextReconnectAt!;
      op7Delays.push(nextAt - clock);
      clock = nextAt;
      await pool.onAlarm();
    }
    assert.deepEqual(op7Delays, [0, 1_000, 2_000, 4_000, 4_000]);

    // Once app 1 receives a DISPATCH (READY), reconnectAttempts resets so the next OP 7 is 0 ms again.
    sockets.at(-1)!.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "s1" } });
    sockets.at(-1)!.receive({ op: GatewayOp.RECONNECT });
    assert.equal(pool.status().apps["1"]!.nextReconnectAt! - clock, 0);

    // Repeated OP 9 INVALID_SESSION (non-resumable) on app 2 without DISPATCH: 1000 ms floor -> 1000 ms -> 2000 ms -> 4000 ms.
    const op9Delays: number[] = [];
    let app2Ws = sockets[1]!;
    for (let i = 0; i < 4; i++) {
      app2Ws.receive({ op: GatewayOp.INVALID_SESSION, d: false });
      const nextAt = pool.status().apps["2"]!.nextReconnectAt!;
      op9Delays.push(nextAt - clock);
      clock = nextAt;
      const countBefore = sockets.length;
      await pool.onAlarm();
      assert.ok(sockets.length > countBefore);
      app2Ws = sockets.at(-1)!;
    }
    assert.deepEqual(op9Delays, [1_000, 1_000, 2_000, 4_000]);
  });

  it("clears presence on Discord when transitioning to null and retains pruned app_budget:<id> on app removal until expired", async () => {
    const storage = new MockDurableObjectStorage();
    const ctx = new MockDurableObjectState("app-pool-0", storage);
    const sockets: MockWebSocket[] = [];
    let clock = 1_700_000_000_000;
    const pool = new AppGatewayPoolController({
      storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolCount: 1,
      identifiesPerDay: 2,
      now: () => clock,
      useInternalTimers: false,
      jitter: false,
      createWebSocket: (url) => { const ws = new MockWebSocket(url); sockets.push(ws); return ws; },
    });

    const specA: PoolAppSpec = {
      applicationId: "1",
      token: "tok-a",
      generation: 1,
      intents: EDGE_INTENTS,
      presence: { activity: "Playing", status: "dnd", type: "playing" },
    };
    const specB: PoolAppSpec = {
      applicationId: "2",
      token: "tok-b",
      generation: 1,
      intents: EDGE_INTENTS,
      presence: { activity: "Watching", status: "idle", type: "watching" },
    };

    await pool.reconcile([specA, specB]);
    const [wsA, wsB] = sockets as [MockWebSocket, MockWebSocket];
    wsA.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    wsA.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "sa" } });
    wsB.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    wsB.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "sb" } });
    await ctx.flush();

    // Verify app_budget keys were persisted during IDENTIFY.
    assert.ok(await storage.get("app_budget:1"));
    assert.deepEqual(await storage.get("app_budget:2"), { identifies: [clock], exhaustedUntil: null });

    // 1. Clearing presence via reconcile() sends OP 3 clear payload on live socket.
    const sentBeforeA = wsA.sent.length;
    await pool.reconcile([{ ...specA, presence: null }, specB]);
    assert.equal(wsA.sent.length, sentBeforeA + 1);
    assert.deepEqual(wsA.sent.at(-1), {
      op: GatewayOp.PRESENCE_UPDATE,
      d: { since: null, activities: [], status: "online", afk: false },
    });

    // Reconciling again with null presence does not resend OP 3.
    await pool.reconcile([{ ...specA, presence: null }, specB]);
    assert.equal(wsA.sent.length, sentBeforeA + 1);

    // 2. Clearing presence via setPresence(appId, null) sends OP 3 clear payload on live socket.
    const sentBeforeB = wsB.sent.length;
    const setRes = pool.setPresence("2", null);
    assert.deepEqual(setRes, { found: true, sent: true });
    assert.equal(wsB.sent.length, sentBeforeB + 1);
    assert.deepEqual(wsB.sent.at(-1), {
      op: GatewayOp.PRESENCE_UPDATE,
      d: { since: null, activities: [], status: "online", afk: false },
    });

    // Calling setPresence(appId, null) again when already null does not resend OP 3.
    pool.setPresence("2", null);
    assert.equal(wsB.sent.length, sentBeforeB + 1);

    // 3. Removing app 2 deletes app_session:2, but RETAINS recent app_budget:2 so flapping cannot reset the daily cap!
    const firstIdentifyAt = clock;
    const removed = await pool.reconcile([{ ...specA, presence: null }], { complete: true });
    assert.deepEqual(removed.removed, ["2"]);
    assert.equal(await storage.get("app_session:2"), undefined);
    assert.deepEqual(
      await storage.get("app_budget:2"),
      { identifies: [firstIdentifyAt], exhaustedUntil: null },
      "recent app_budget must be retained across app removal to prevent flapping budget reset",
    );
    assert.ok(await storage.get("app_session:1"), "remaining app session preserved");
    assert.ok(await storage.get("app_budget:1"), "remaining app budget preserved");

    // 4. Re-adding app 2 preserves its prior IDENTIFY count; spending the 2nd IDENTIFY and flapping again exhausts it.
    clock += 1_000;
    const secondIdentifyAt = clock;
    await pool.reconcile([{ ...specA, presence: null }, specB], { complete: true });
    const wsB2 = sockets.at(-1)!;
    wsB2.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    await ctx.flush();
    assert.deepEqual(await storage.get("app_budget:2"), {
      identifies: [firstIdentifyAt, secondIdentifyAt],
      exhaustedUntil: null,
    });

    // 5. After >24h with no recent entries, removing app 2 deletes app_budget:2 cleanly.
    clock += DAY_MS + 1_000;
    await pool.reconcile([{ ...specA, presence: null }], { complete: true });
    assert.equal(await storage.get("app_budget:2"), undefined, "expired app_budget is deleted when empty");
  });

  it("fails closed with 503 when AppGatewayPoolDO has no INTERNAL_SECRET and rejects wrong secret with 403", async () => {
    const unconfigured = new AppGatewayPoolDO(new MockDurableObjectState("app-pool-0"), { APP_POOL_COUNT: "1" });
    assert.equal((await unconfigured.fetch(new Request("https://do/status"))).status, 503);

    const configured = new AppGatewayPoolDO(new MockDurableObjectState("app-pool-0"), {
      APP_POOL_COUNT: "1",
      INTERNAL_SECRET: "pool-sec",
    });
    assert.equal((await configured.fetch(new Request("https://do/status"))).status, 403);
    assert.equal(
      (await configured.fetch(new Request("https://do/status", { headers: { "x-internal-secret": "wrong" } }))).status,
      403,
    );
    assert.equal(
      (await configured.fetch(new Request("https://do/status", { headers: { "x-internal-secret": "pool-sec" } }))).status,
      200,
    );
  });

  it("honors downsized APP_POOL_COUNT (32 -> 16) instead of restoring persisted 32 and stops obsolete pools >= count", async () => {
    // 1) Obsolete pool app-pool-20 previously ran with poolCount=32.
    const obsoleteStorage = new MockDurableObjectStorage();
    await obsoleteStorage.put("pool_config", { poolIndex: 20, poolCount: 32 });
    await obsoleteStorage.setAlarm(Date.now() + 60_000);

    let obsoleteFetchCalls = 0;
    const obsoleteCtx = new MockDurableObjectState(undefined, obsoleteStorage);
    const obsoleteDo = new AppGatewayPoolDO(
      obsoleteCtx,
      { APP_POOL_COUNT: "16" },
      {
        useInternalTimers: false,
        jitter: false,
        fetchApps: async () => {
          obsoleteFetchCalls++;
          return { apps: [], complete: true };
        },
      },
    );

    await obsoleteDo.alarm();
    assert.equal(obsoleteFetchCalls, 0, "obsolete pool >= deployed poolCount must NOT fetch or reconnect old partition");
    assert.equal(obsoleteDo.controller.status().poolIndex, 20);
    assert.equal(obsoleteDo.controller.status().poolCount, 16);
    assert.equal(await obsoleteStorage.getAlarm(), null, "obsolete pool alarm must be deleted");

    // 2) Surviving pool app-pool-5 previously ran with poolCount=32; after downsizing to 16 (DEFAULT_POOL_COUNT),
    //    it must fetch with poolCount=16 (not persisted 32) and update storage to 16.
    const survivingStorage = new MockDurableObjectStorage();
    await survivingStorage.put("pool_config", { poolIndex: 5, poolCount: 32 });

    const fetched: Array<[number, number]> = [];
    const survivingCtx = new MockDurableObjectState(undefined, survivingStorage);
    const survivingDo = new AppGatewayPoolDO(
      survivingCtx,
      { APP_POOL_COUNT: "16" },
      {
        useInternalTimers: false,
        jitter: false,
        fetchApps: async (poolIndex, poolCount) => {
          fetched.push([poolIndex, poolCount]);
          return { apps: [], complete: true };
        },
      },
    );

    await survivingDo.alarm();
    assert.deepEqual(fetched, [[5, 16]], "surviving pool must use deployed poolCount=16, not stale persisted 32");
    assert.deepEqual(await survivingStorage.get("pool_config"), { poolIndex: 5, poolCount: 16 });
  });

  it("honors APP_GATEWAY_POOLS env precedence over APP_POOL_COUNT and preserves persisted poolCount when env is unset", async () => {
    // 1) APP_GATEWAY_POOLS takes precedence over APP_POOL_COUNT and overrides persisted pool_config.
    const precedenceStorage = new MockDurableObjectStorage();
    await precedenceStorage.put("pool_config", { poolIndex: 5, poolCount: 32 });

    const precedenceFetched: Array<[number, number]> = [];
    const precedenceDo = new AppGatewayPoolDO(
      new MockDurableObjectState(undefined, precedenceStorage),
      { APP_GATEWAY_POOLS: "16", APP_POOL_COUNT: "32" },
      {
        useInternalTimers: false,
        jitter: false,
        fetchApps: async (poolIndex, poolCount) => {
          precedenceFetched.push([poolIndex, poolCount]);
          return { apps: [], complete: true };
        },
      },
    );

    await precedenceDo.alarm();
    assert.deepEqual(precedenceFetched, [[5, 16]], "APP_GATEWAY_POOLS must take precedence over APP_POOL_COUNT");
    assert.deepEqual(await precedenceStorage.get("pool_config"), { poolIndex: 5, poolCount: 16 });

    // 2) When neither APP_GATEWAY_POOLS nor APP_POOL_COUNT is set, wake/alarm must preserve persisted poolCount (e.g. 8).
    const persistedStorage = new MockDurableObjectStorage();
    await persistedStorage.put("pool_config", { poolIndex: 3, poolCount: 8 });

    const persistedFetched: Array<[number, number]> = [];
    const persistedDo = new AppGatewayPoolDO(
      new MockDurableObjectState(undefined, persistedStorage),
      {},
      {
        useInternalTimers: false,
        jitter: false,
        fetchApps: async (poolIndex, poolCount) => {
          persistedFetched.push([poolIndex, poolCount]);
          return { apps: [], complete: true };
        },
      },
    );

    await persistedDo.alarm();
    assert.deepEqual(persistedFetched, [[3, 8]], "unset env must preserve persisted poolCount=8 instead of overwriting with default 16");
    assert.equal(persistedDo.controller.status().poolCount, 8);
    assert.deepEqual(await persistedStorage.get("pool_config"), { poolIndex: 3, poolCount: 8 });
  });
});
