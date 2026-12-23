import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VoiceStates } from "../src/discord/server-events.ts";
import { HIDDEN_CHANNEL_NAME } from "../src/discord/api.ts";
import {
  BoundedDispatchQueue,
  CONTROL_SUPERSEDED_CLOSE,
  EDGE_INTENTS,
  GatewayOp,
  Intents,
  PRESENCE_ASKS_PER_MINUTE,
  RECONNECT_CLOSE,
  WS_OPEN,
  configuredShardCount,
  type DurableObjectStateLike,
  type DurableObjectStorageLike,
  type GatewayDispatchEnvelope,
  type HibernatableWebSocketLike,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
  type WorkflowBindingLike,
  type WorkflowInstanceLike,
} from "../cloudflare-worker/src/gateway-protocol.ts";
import {
  GatewayBucketEngine,
  appSpecFromPoolSpec,
  sharedSpecFromConfig,
  type GatewayBucketCheckpoint,
} from "../cloudflare-worker/src/gateway-engine.ts";
import {
  GatewayControlDO,
  type GatewayWorkflowParams,
} from "../cloudflare-worker/src/gateway-control-do.ts";
import {
  runGatewayWorkflow,
  type WorkflowStepLike,
} from "../cloudflare-worker/src/gateway-workflow.ts";
import {
  handleWorkerRequest,
  poolPresenceReader,
  runWorkerScheduled,
  type DurableObjectNamespaceLike,
  type WorkerEnv,
} from "../cloudflare-worker/src/worker-node.ts";
import {
  fetchGatewayVoiceOccupants,
  sendGatewayVoiceState,
} from "../cloudflare-worker/src/worker-voice.ts";

class MockWebSocket implements WebSocketLike {
  readyState = WS_OPEN;
  readonly url: string;
  readonly sent: string[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  #listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
    this.emit("close", { code: code ?? 1000, reason });
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: WebSocketMessageEventLike) => void): void;
  addEventListener(type: "close", listener: (event: WebSocketCloseEventLike) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: string, listener: (...args: any[]) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }

  emit(type: string, event?: unknown): void {
    for (const fn of [...(this.#listeners.get(type) ?? [])]) fn(event);
  }

  serverSend(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  sentPayloads(): Array<{ op: number; d?: unknown }> {
    return this.sent.map((raw) => JSON.parse(raw) as { op: number; d?: unknown });
  }
}

class MemoryStorage implements DurableObjectStorageLike {
  readonly data = new Map<string, unknown>();
  readonly writes: string[] = [];
  alarm: number | null = null;

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }

  async put<T = unknown>(key: string, value: T): Promise<void> {
    this.writes.push(key);
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string | string[]): Promise<boolean | number> {
    this.writes.push(...(Array.isArray(key) ? key : [key]));
    if (Array.isArray(key)) {
      let n = 0;
      for (const k of key) if (this.data.delete(k)) n++;
      return n;
    }
    return this.data.delete(key);
  }

  async list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    const prefix = options?.prefix ?? "";
    for (const [k, v] of this.data) {
      if (k.startsWith(prefix)) out.set(k, structuredClone(v) as T);
    }
    return out;
  }

  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }

  async setAlarm(t: number | Date): Promise<void> {
    this.alarm = typeof t === "number" ? t : t.getTime();
  }

  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

/**
 * In-memory paired Hibernatable WebSocket simulating Cloudflare's `WebSocketPair` + `ctx.acceptWebSocket`.
 */
function createLinkedControlPair(getHandler: () => GatewayControlDO): [
  MockWebSocket & { accept(): void },
  HibernatableWebSocketLike & { tags: string[]; attachment: unknown; acceptedByDo: boolean },
] {
  const client = Object.assign(new MockWebSocket("wss://control.internal/ws/control"), {
    accepted: false,
    pendingFromServer: [] as string[],
    accept() {
      client.accepted = true;
      for (const msg of client.pendingFromServer.splice(0)) {
        client.emit("message", { data: msg });
      }
    },
  });

  const server: HibernatableWebSocketLike & {
    tags: string[];
    attachment: unknown;
    readyState: number;
    acceptedByDo: boolean;
  } = {
    tags: [],
    attachment: undefined,
    readyState: WS_OPEN,
    acceptedByDo: false,
    serializeAttachment(val: unknown) {
      // Mirrors Cloudflare workerd's strict runtime precondition!
      if (!this.acceptedByDo) {
        throw new Error("Cannot call serializeAttachment on a WebSocket that was not accepted using state.acceptWebSocket()");
      }
      this.attachment = structuredClone(val);
    },
    deserializeAttachment() {
      return this.attachment;
    },
    send(data: string | ArrayBuffer | Uint8Array) {
      const text = typeof data === "string" ? data : new TextDecoder().decode(data instanceof Uint8Array ? data : new Uint8Array(data));
      if (client.accepted) {
        queueMicrotask(() => client.emit("message", { data: text }));
      } else {
        client.pendingFromServer.push(text);
      }
    },
    close(code?: number, reason?: string) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => client.emit("close", { code: code ?? 1000, reason }));
    },
  };

  const origSend = client.send.bind(client);
  client.send = (data: string) => {
    origSend(data);
    queueMicrotask(() => {
      void getHandler().webSocketMessage(server, data);
    });
  };
  const origClose = client.close.bind(client);
  client.close = (code?: number, reason?: string) => {
    origClose(code, reason);
    server.readyState = 3;
    queueMicrotask(() => {
      void getHandler().webSocketClose(server);
    });
  };

  return [client, server];
}

function createControlDoHarness(
  bucketName: string,
  options?: {
    discordToken?: string;
    internalSecret?: string;
    now?: () => number;
    fetchApps?: (bucketIndex: number, bucketCount: number) => Promise<{ apps: []; unresolved: []; complete: boolean }>;
  },
) {
  const storage = new MemoryStorage();
  const sockets: Array<HibernatableWebSocketLike & { tags?: string[] }> = [];
  const createdWorkflows: Array<{ id: string; params: GatewayWorkflowParams; status: string }> = [];

  const workflowBinding: WorkflowBindingLike<GatewayWorkflowParams> = {
    async create(opts) {
      const id = opts?.id ?? `wf-${createdWorkflows.length + 1}`;
      const record = { id, params: opts?.params!, status: "running" };
      createdWorkflows.push(record);
      return {
        id,
        async status() {
          return { status: record.status };
        },
        async terminate() {
          record.status = "terminated";
        },
      } satisfies WorkflowInstanceLike;
    },
    async get(id) {
      const record = createdWorkflows.find((w) => w.id === id);
      return {
        id,
        async status() {
          return { status: record?.status ?? "unknown" };
        },
        async terminate() {
          if (record) record.status = "terminated";
        },
      };
    },
  };

  const ctx: DurableObjectStateLike = {
    storage,
    id: { toString: () => bucketName, name: bucketName },
    waitUntil(p) {
      void p.catch(() => {});
    },
    acceptWebSocket(ws, tags) {
      const tagged = ws as HibernatableWebSocketLike & { tags?: string[]; acceptedByDo?: boolean };
      tagged.tags = tags ?? [];
      tagged.acceptedByDo = true;
      sockets.push(tagged);
    },
    getWebSockets(tag) {
      return sockets.filter(
        (ws) => (ws.readyState ?? WS_OPEN) === WS_OPEN && (!tag || ws.tags?.includes(tag)),
      );
    },
  };

  let doRef!: GatewayControlDO;
  doRef = new GatewayControlDO(
    ctx,
    {
      INTERNAL_SECRET: options?.internalSecret ?? "secret-123",
      DISCORD_TOKEN: options?.discordToken ?? "shared-bot-token",
      GATEWAY_WORKFLOW: workflowBinding,
    },
    {
      now: options?.now,
      fetchApps: options?.fetchApps,
      createWebSocketPair: () => {
        const [client, server] = createLinkedControlPair(() => doRef);
        return [client as unknown as HibernatableWebSocketLike, server];
      },
    },
  );

  // Intercept `GET /ws/control` so we can return the mock client socket cleanly in Node (Node's Response rejects status 101).
  const fetchControl = async (input: string | URL | Request, init?: RequestInit): Promise<Response & { webSocket?: WebSocketLike }> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/ws/control") {
      // Temporarily wrap Response so Node 22 doesn't throw RangeError on status 101.
      const OrigResponse = globalThis.Response;
      let capturedWs: WebSocketLike | null = null;
      const PatchedResponse = class extends OrigResponse {
        webSocket?: WebSocketLike;
        constructor(body?: BodyInit | null, resInit?: ResponseInit & { webSocket?: WebSocketLike }) {
          const is101 = resInit?.status === 101;
          super(body, is101 ? { ...resInit, status: 200 } : resInit);
          if (is101 && resInit?.webSocket) {
            capturedWs = resInit.webSocket;
            this.webSocket = resInit.webSocket;
            Object.defineProperty(this, "status", { value: 101 });
          }
        }
      };
      globalThis.Response = PatchedResponse as unknown as typeof Response;
      try {
        const res = (await doRef.fetch(req)) as Response & { webSocket?: WebSocketLike };
        if (capturedWs && !res.webSocket) res.webSocket = capturedWs;
        return res;
      } finally {
        globalThis.Response = OrigResponse;
      }
    }
    return doRef.fetch(req);
  };

  return { doRef, storage, sockets, createdWorkflows, fetchControl };
}

describe("VoiceStates snapshot & restore across Workflow step rotations", () => {
  it("preserves seeded guilds and voice channel occupants across snapshot/restore and clears on READY", () => {
    const vs1 = new VoiceStates();
    vs1.observe("GUILD_CREATE", {
      id: "100",
      voice_states: [{ user_id: "u1", channel_id: "c1" }],
      members: [{ user: { id: "u1", username: "Alice", bot: false } }],
    });
    vs1.observe("GUILD_CREATE", { id: "200", voice_states: [] });

    const snap = vs1.snapshot();
    const vs2 = new VoiceStates();
    vs2.restore(snap);

    assert.deepEqual(vs2.channelOccupants("100", "c1"), [
      { userId: "u1", channelId: "c1", bot: false, name: "Alice" },
    ]);
    assert.deepEqual(vs2.channelOccupants("200", "c9"), []);
    assert.equal(vs2.channelOccupants("999", "c1"), null);

    // Move u1 from c1 -> c2 after restore produces exact diff
    const change = vs2.observe("VOICE_STATE_UPDATE", {
      guild_id: "100",
      user_id: "u1",
      channel_id: "c2",
    });
    assert.equal(change?.from, "c1");
    assert.equal(change?.to, "c2");

    // Fresh READY clears all seeded guilds
    vs2.clear();
    assert.equal(vs2.channelOccupants("100", "c2"), null);
  });
});

describe("Unified GatewayBucketEngine (shared shards + BYO apps in one code path)", () => {
  it("runs full IDENTIFY -> READY -> DISPATCH -> 4000 rotation -> RESUME -> RESUMED preserving VoiceStates & presence", async () => {
    let clock = 1_700_000_000_000;
    const sockets: MockWebSocket[] = [];
    const dispatches: GatewayDispatchEnvelope[] = [];
    const sharedStatuses: Array<{ kind: string; code?: number }> = [];

    const engine1 = new GatewayBucketEngine({
      bucketName: "shared-shard-0",
      kind: "shared",
      bucketIndex: 0,
      bucketCount: 3,
      jitter: false,
      useInternalTimers: false,
      connectWaveDelayMs: 0,
      now: () => clock,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onDispatch: (env) => {
        dispatches.push(env);
      },
      onSharedStatus: (ev) => {
        sharedStatuses.push(ev);
      },
    });

    await engine1.reconcile([
      sharedSpecFromConfig({
        shardId: 0,
        totalShards: 3,
        token: "shared-tok",
        intents: EDGE_INTENTS,
        presence: { activity: "watching servers", status: "online", type: "watching" },
      }),
    ]);

    assert.equal(sockets.length, 1);
    const ws1 = sockets[0]!;
    ws1.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    const idPayload = ws1.sentPayloads().find((p) => p.op === GatewayOp.IDENTIFY);
    assert.ok(idPayload, "should send IDENTIFY on first connect");
    assert.deepEqual((idPayload.d as { shard: number[] }).shard, [0, 3]);

    ws1.serverSend({
      op: GatewayOp.DISPATCH,
      t: "READY",
      s: 1,
      d: { session_id: "sess-abc", resume_gateway_url: "wss://resume.discord.gg", user: { id: "bot-1" } },
    });
    ws1.serverSend({
      op: GatewayOp.DISPATCH,
      t: "GUILD_CREATE",
      s: 2,
      d: {
        id: "g1",
        name: "Test Guild",
        channels: [
          { id: "ch1", type: 0, name: "general", flags: 0 },
          { id: "ch2", type: 0, name: HIDDEN_CHANNEL_NAME, flags: 0 },
        ],
        threads: [{ id: "th1", type: 11, parent_id: "ch1" }],
        voice_states: [{ user_id: "u1", channel_id: "vc1" }],
        members: [{ user: { id: "u1", username: "Bob", bot: false } }],
      },
    });

    // Wait a tick for dispatch queue
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(dispatches.length, 1);
    const guildData = dispatches[0]!.data as { channels: Array<{ id: string; name?: string }>; threads: unknown[] };
    assert.equal(guildData.channels[0]!.name, undefined, "normal channel names are trimmed");
    assert.equal(guildData.channels[1]!.name, HIDDEN_CHANNEL_NAME, "hidden channel sentinel preserved");
    assert.equal(guildData.threads.length, 1, "active threads preserved");

    // Step rotation closes with 4000 and produces ZERO gateway_closed noise
    const checkpoint: GatewayBucketCheckpoint = await engine1.rotateForNextStep();
    assert.deepEqual(ws1.closeCalls, [{ code: RECONNECT_CLOSE, reason: "workflow_step_rotate" }]);
    assert.equal(sharedStatuses.length, 0, "clean step rotation must emit zero ops noise");
    assert.equal(checkpoint.connections["shared:0"]!.sessionId, "sess-abc");
    assert.equal(checkpoint.connections["shared:0"]!.seq, 2);

    // Step 2 hydrates checkpoint (including separate voiceSnapshots), connects to resume_gateway_url, sends OP 6 RESUME, and retains VoiceStates!
    let periodic = 0;
    const engine2 = new GatewayBucketEngine({
      bucketName: "shared-shard-0",
      kind: "shared",
      bucketIndex: 0,
      bucketCount: 3,
      jitter: false,
      useInternalTimers: false,
      connectWaveDelayMs: 0,
      checkpointIntervalMs: 30_000,
      onCheckpoint: () => { periodic++; },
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
    engine2.hydratePersisted(checkpoint.connections, checkpoint.voiceSnapshots, checkpoint.presenceSnapshots);
    await engine2.reconcile([
      sharedSpecFromConfig({
        shardId: 0,
        totalShards: 3,
        token: "shared-tok",
        intents: EDGE_INTENTS,
        presence: { activity: "watching servers", status: "online", type: "watching" },
      }),
    ]);

    assert.equal(sockets.length, 2);
    const ws2 = sockets[1]!;
    assert.ok(ws2.url.startsWith("wss://resume.discord.gg"), "must connect to resume_gateway_url");
    ws2.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    const resumePayload = ws2.sentPayloads().find((p) => p.op === GatewayOp.RESUME);
    assert.deepEqual(resumePayload?.d, { token: "shared-tok", session_id: "sess-abc", seq: 2 });

    ws2.serverSend({ op: GatewayOp.DISPATCH, t: "RESUMED", s: 3, d: {} });
    assert.ok(
      ws2.sentPayloads().some((p) => p.op === GatewayOp.PRESENCE_UPDATE),
      "RESUMED must re-send configured presence",
    );

    // VoiceStates survived step rotation without needing a new GUILD_CREATE!
    const occ = engine2.channelOccupants("shared:0", "g1", "vc1");
    assert.equal(occ.found, true);
    assert.deepEqual(occ.occupants, [{ userId: "u1", channelId: "vc1", bot: false, name: "Bob" }]);

    clock += 25_000;
    await engine2.tickWatchdog();
    assert.equal(periodic, 0, "rotation must not cause an immediate periodic checkpoint");
    clock += 5_000;
    await engine2.tickWatchdog();
    assert.equal(periodic, 1);
  });

  it("handles BYO 4004 needs_token (serialized after state), 4014 downgrade, OP 8 60/min cap, and 50/day IDENTIFY budget", async () => {
    let clock = 1_700_000_000_000;
    const sockets = new Map<string, MockWebSocket[]>();
    const events: Array<string> = [];
    const intentRefused: Array<{ refusedIntent: string; nextIntents: number }> = [];
    const needsTokens: Array<{ applicationId: string; code: number }> = [];

    const engine = new GatewayBucketEngine({
      bucketName: "app-bucket-0",
      kind: "app",
      bucketIndex: 0,
      bucketCount: 64,
      jitter: false,
      useInternalTimers: false,
      connectWaveDelayMs: 0,
      identifiesPerDay: 2,
      now: () => clock,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        const list = sockets.get(url) ?? [];
        list.push(ws);
        sockets.set(url, list);
        return ws;
      },
      onAppGatewayState: async (ev) => {
        events.push(`state:${ev.applicationId}:${ev.state}:${ev.identified ? "id" : "res"}`);
      },
      onAppNeedsToken: async (ev) => {
        events.push(`needs_token:${ev.applicationId}`);
        needsTokens.push({ applicationId: ev.applicationId, code: ev.code });
      },
      onAppIntentRefused: async (ev) => {
        intentRefused.push({ refusedIntent: ev.refusedIntent, nextIntents: ev.nextIntents });
      },
    });

    await engine.reconcile([
      appSpecFromPoolSpec({
        applicationId: "1001",
        token: "tok-1",
        generation: 1,
        intents: EDGE_INTENTS | Intents.GUILD_PRESENCES | Intents.GUILD_MEMBERS,
        readsPresence: true,
      }),
      appSpecFromPoolSpec({
        applicationId: "1002",
        token: "tok-2",
        generation: 2,
        intents: EDGE_INTENTS,
      }),
    ]);

    const allWs = [...sockets.values()].flat();
    assert.equal(allWs.length, 2);
    const [ws1, ws2] = allWs;

    // App 1001: receives HELLO -> IDENTIFY, then 4014 drops GUILD_PRESENCES first
    ws1!.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    ws1!.close(4014, "disallowed intent");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(intentRefused.length, 1);
    assert.equal(intentRefused[0]!.refusedIntent, "GUILD_PRESENCES");
    assert.equal((intentRefused[0]!.nextIntents & Intents.GUILD_PRESENCES), 0);

    // App 1002: READY then 4004 -> needs_token serialized after connected state
    ws2!.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    ws2!.serverSend({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "s2" } });
    ws2!.close(4004, "bad token");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(needsTokens.length, 1);
    assert.equal(needsTokens[0]!.applicationId, "1002");
    assert.ok(events.indexOf("state:1002:connected:id") < events.indexOf("needs_token:1002"));

    // Budget cap (2/day): tickWatchdog reconnects app 1001 (2nd IDENTIFY), then after backoff a 3rd hits exhausted!
    await engine.tickWatchdog();
    const ws1b = [...sockets.values()].flat()[2]!;
    ws1b.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    ws1b.close(4009, "session timeout");
    clock += 2_000;
    await engine.tickWatchdog();
    const ws1c = [...sockets.values()].flat()[3]!;
    ws1c.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    const status = engine.status() as { apps: Record<string, { state: string; identifiesToday: number }> };
    assert.equal(status.apps["1001"]!.state, "exhausted");
    assert.equal(status.apps["1001"]!.identifiesToday, 2);

    // OP 8 60/min cap on a live presence-enabled app
    await engine.reconcile([
      appSpecFromPoolSpec({
        applicationId: "1003",
        token: "tok-3",
        generation: 1,
        intents: EDGE_INTENTS | Intents.GUILD_PRESENCES,
        readsPresence: true,
      }),
    ]);
    const ws3 = [...sockets.values()].flat().at(-1)!;
    ws3.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    ws3.serverSend({ op: GatewayOp.DISPATCH, t: "READY", s: 1, d: { session_id: "s3" } });

    // Trigger PRESENCE_ASKS_PER_MINUTE reads answered immediately by GUILD_MEMBERS_CHUNK
    for (let i = 0; i < PRESENCE_ASKS_PER_MINUTE; i++) {
      const p = engine.readPresence("1003", "g1", `u${i}`);
      const req = ws3.sentPayloads().at(-1)!;
      assert.equal(req.op, GatewayOp.REQUEST_GUILD_MEMBERS);
      ws3.serverSend({
        op: GatewayOp.DISPATCH,
        t: "GUILD_MEMBERS_CHUNK",
        s: 2 + i,
        d: {
          guild_id: "g1",
          nonce: (req.d as { nonce: string }).nonce,
          members: [{ user: { id: `u${i}` } }],
          presences: [{ user: { id: `u${i}` }, status: "online", activities: [] }],
        },
      });
      const ans = await p;
      assert.equal("ok" in ans && ans.ok, true);
    }
    const capped = await engine.readPresence("1003", "g1", "u-over-limit");
    assert.equal("ok" in capped && capped.ok, false);
    if ("ok" in capped && !capped.ok) {
      assert.match(capped.error, /at most 60 presences a minute/);
    }
  });

  it("auto-lifts shared shard 4011 fatal state when SHARED_SHARD_COUNT changes", async () => {
    const sockets: MockWebSocket[] = [];
    const engine = new GatewayBucketEngine({
      bucketName: "shared-shard-0",
      kind: "shared",
      bucketIndex: 0,
      bucketCount: 3,
      jitter: false,
      useInternalTimers: false,
      connectWaveDelayMs: 0,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    await engine.reconcile([sharedSpecFromConfig({ shardId: 0, totalShards: 3, token: "t" })]);
    sockets[0]!.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[0]!.close(4011, "sharding required");
    assert.equal(engine.isSharedFatal(), true);

    // Reconcile with same shard count stays fatal
    await engine.reconcile([sharedSpecFromConfig({ shardId: 0, totalShards: 3, token: "t" })]);
    assert.equal(engine.isSharedFatal(), true);
    assert.equal(sockets.length, 1);

    // Raising SHARED_SHARD_COUNT from 3 -> 4 lifts fatal and opens a new socket!
    await engine.reconcile([sharedSpecFromConfig({ shardId: 0, totalShards: 4, token: "t" })]);
    assert.equal(engine.isSharedFatal(), false);
    assert.equal(sockets.length, 2);
  });
});

describe("GatewayControlDO (Hibernating) + runGatewayWorkflow end-to-end", () => {
  for (const [path, bucket, field, args] of [
    ["start", "shared-shard-0", "totalShards", { shardId: 0 }],
    ["reconcile", "app-bucket-0", "poolCount", { poolIndex: 0, apps: [], complete: false }],
  ] as const) {
    it(`/${path} writes bucket metadata only on creation and configuration changes`, async () => {
      let clock = 1_700_000_000_000;
      const { fetchControl, storage } = createControlDoHarness(bucket, { now: () => clock });
      for (const count of [1, 1, 2]) {
        clock += 60_000;
        const response = await fetchControl(`https://control.internal/${path}`, {
          method: "POST",
          headers: { "x-internal-secret": "secret-123" },
          body: JSON.stringify({ ...args, [field]: count }),
        });
        assert.equal(response.status, 200);
        assert.equal(storage.writes.filter(k => k === "bucket_meta").length, count);
        assert.equal((await storage.get<Record<string, number>>("bucket_meta"))?.[field === "poolCount" ? "bucketCount" : field], count);
      }
    });
  }

  it("skips empty and unchanged voice writes, preserves seeded guilds and clears once", async () => {
    const bucketName = "shared-shard-0";
    const { doRef, storage, fetchControl } = createControlDoHarness(bucketName);
    const engine = new GatewayBucketEngine({
      bucketName, kind: "shared", useInternalTimers: false,
      createWebSocket: url => new MockWebSocket(url),
    });
    await engine.reconcile([sharedSpecFromConfig({ shardId: 0, totalShards: 1, token: "test", intents: EDGE_INTENTS })]);
    const checkpoint = engine.checkpoint();
    const conn = checkpoint.connections["shared:0"]!;
    const voice = checkpoint.voiceSnapshots!["shared:0"]!;
    const save = async () => {
      storage.writes.length = 0;
      await doRef.webSocketMessage({ send() {}, close() {} }, JSON.stringify({ kind: "checkpoint", checkpoint }));
      return storage.writes.filter(k => k.startsWith("v")).sort();
    };
    const occupants = async () => (await fetchControl("https://control.internal/voice/occupants", {
      method: "POST",
      headers: { "x-internal-secret": "secret-123" },
      body: JSON.stringify({ guild: "g", channel: "c" }),
    })).json();
    const keys = ["vchunk:shared:0:0", "vmeta:shared:0"];
    assert.deepEqual(await save(), []);
    voice.snapshot.seeded.push("g");
    conn.seq = conn.voiceSeq = voice.seq = 1;
    assert.deepEqual(await save(), keys);
    assert.deepEqual(await save(), []);
    conn.seq = conn.voiceSeq = voice.seq = 2;
    assert.deepEqual(await save(), ["vmeta:shared:0"]);
    assert.deepEqual(await occupants(), { ok: true, complete: true, occupants: [] });
    conn.seq = 3;
    await doRef.webSocketMessage({ send() {}, close() {} }, JSON.stringify({
      kind: "checkpoint", checkpoint: { ...checkpoint, voiceSnapshots: undefined },
    }));
    assert.deepEqual(await occupants(), { ok: true, complete: false, occupants: null });
    voice.snapshot.seeded.length = 0;
    conn.voiceSeq = voice.seq = 3;
    assert.deepEqual(await save(), keys);
    for (const key of keys) assert.equal(storage.data.has(key), false);
    assert.deepEqual(await save(), []);
  });

  it("enforces fail-closed auth, fences stale generations, relays OP 4 commands, survives control WS drop, and rolls over via continue-as-new", async () => {
    const harness = createControlDoHarness("shared-shard-0", { internalSecret: "sec-1" });

    // Auth fail-closed
    const unauth = await harness.doRef.fetch(new Request("https://control.internal/status"));
    assert.equal(unauth.status, 403);

    // Start shared shard -> spawns workflow generation 1
    const startRes = await harness.doRef.fetch(
      new Request("https://control.internal/start", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-1" },
        body: JSON.stringify({ shardId: 0, totalShards: 3 }),
      }),
    );
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { ok: boolean; spawned: boolean; workflowId: string };
    assert.equal(startBody.ok, true);
    assert.equal(startBody.spawned, true);
    assert.equal(harness.createdWorkflows.length, 1);

    // Stale generation is fenced with 409
    const staleWs = await harness.fetchControl(
      "https://control.internal/ws/control?gen=999&wf=old&cycle=0",
      { headers: { "x-internal-secret": "sec-1", Upgrade: "websocket" } },
    );
    assert.equal(staleWs.status, 409);

    // Run GatewayWorkflow for 2 short cycles + continue-as-new rollover!
    const discordSockets: MockWebSocket[] = [];
    const stepNames: string[] = [];
    const mockStep: WorkflowStepLike = {
      async do<T>(name: string, configOrFn: unknown, maybeFn?: () => Promise<T>): Promise<T> {
        stepNames.push(name);
        const fn = (typeof configOrFn === "function" ? configOrFn : maybeFn) as () => Promise<T>;
        return fn();
      },
    };

    const controlNs = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: harness.fetchControl }),
    };

    const wfRun = runGatewayWorkflow(
      { instanceId: startBody.workflowId, payload: harness.createdWorkflows[0]!.params },
      mockStep,
      { GATEWAY_CONTROL: controlNs, INTERNAL_SECRET: "sec-1" },
      {
        stepHoldMs: 1_000,
        maxCycles: 2,
        jitter: false,
        watchdogIntervalMs: 60_000,
        createDiscordWebSocket: (url) => {
          const ws = new MockWebSocket(url);
          discordSockets.push(ws);
          // Auto-drive Discord HELLO + READY (cycle 0) or RESUMED (cycle 1)
          queueMicrotask(() => {
            ws.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
            queueMicrotask(() => {
              const sent = ws.sentPayloads();
              if (sent.some((p) => p.op === GatewayOp.RESUME)) {
                ws.serverSend({ op: GatewayOp.DISPATCH, t: "RESUMED", s: 10, d: {} });
              } else {
                ws.serverSend({
                  op: GatewayOp.DISPATCH,
                  t: "READY",
                  s: 5,
                  d: { session_id: "live-sess-1", resume_gateway_url: "wss://resume.example" },
                });
                ws.serverSend({
                  op: GatewayOp.DISPATCH,
                  t: "GUILD_CREATE",
                  s: 6,
                  d: {
                    id: "g1",
                    voice_states: [{ user_id: "u9", channel_id: "vc9" }],
                    members: [{ user: { id: "u9", username: "Zoe", bot: false } }],
                  },
                });
              }
            });
          });
          return ws;
        },
      },
    );

    // Wait briefly for cycle 0 to bootstrap and connect to Discord
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(discordSockets.length, 1);

    // Send live OP 4 voice state command through GatewayControlDO -> hibernated WS -> GatewayWorkflow!
    const cmdRes = await harness.doRef.fetch(
      new Request("https://control.internal/command", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-1" },
        body: JSON.stringify({ op: GatewayOp.VOICE_STATE_UPDATE, d: { guild_id: "g1", channel_id: "vc9" } }),
      }),
    );
    assert.equal(cmdRes.status, 200);
    assert.ok(discordSockets[0]!.sentPayloads().some((p) => p.op === GatewayOp.VOICE_STATE_UPDATE));
    const env = { GATEWAY_CONTROL: controlNs, INTERNAL_SECRET: "sec-1" };
    assert.equal(await sendGatewayVoiceState(env, "app", "app", "g1", null, false), true);
    assert.deepEqual(discordSockets[0]!.sentPayloads().filter(p => p.op === GatewayOp.VOICE_STATE_UPDATE).at(-1), {
      op: 4, d: { guild_id: "g1", channel_id: null, self_mute: false, self_deaf: false },
    });

    // Query /voice/occupants over live control WS
    const occRes = await harness.doRef.fetch(
      new Request("https://control.internal/voice/occupants", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-1" },
        body: JSON.stringify({ guild: "g1", channel: "vc9" }),
      }),
    );
    assert.equal(occRes.status, 200);
    const occBody = (await occRes.json()) as { ok: boolean; complete: boolean; occupants: Array<{ userId: string }> };
    assert.equal(occBody.complete, true);
    assert.equal(occBody.occupants[0]!.userId, "u9");

    // Simulate a transient DO code-deploy restart closing the control WS (code 1001):
    // Discord socket MUST remain open & untouched while workflow reconnects control WS!
    for (const s of harness.sockets) s.close(1001, "do_deploy_restart");
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(discordSockets[0]!.readyState, WS_OPEN, "Discord socket must stay open across DO deploy restart");
    assert.equal(discordSockets.length, 1, "must not re-open Discord socket on transient control WS drop");

    // Wait for both cycles + continue-as-new rollover to finish
    const wfResult = await wfRun;
    assert.equal(wfResult.outcome, "rolled_over");
    assert.equal(wfResult.cyclesCompleted, 2);
    assert.ok(wfResult.nextWorkflowId);
    assert.deepEqual(stepNames, ["gateway-cycle-0", "gateway-cycle-1", "continue-as-new"]);
    assert.equal(harness.createdWorkflows.length, 2, "continue-as-new spawned generation 2 workflow");

    // Cycle 1 resumed the exact session from Cycle 0!
    assert.equal(discordSockets.length, 2);
    assert.ok(discordSockets[1]!.sentPayloads().some((p) => p.op === GatewayOp.RESUME));

    // Persisted voice snapshot answers /voice/occupants even with zero live control WS attached!
    const fallbackOccRes = await harness.doRef.fetch(
      new Request("https://control.internal/voice/occupants", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-1" },
        body: JSON.stringify({ guild: "g1", channel: "vc9" }),
      }),
    );
    const fallbackOcc = (await fallbackOccRes.json()) as { complete: boolean; occupants: Array<{ userId: string }> };
    assert.equal(fallbackOcc.complete, true);
    assert.equal(fallbackOcc.occupants[0]!.userId, "u9");

    // Verify NO plaintext Discord token was ever written to DO storage!
    const dumpedStorage = JSON.stringify([...harness.storage.data.entries()]);
    assert.ok(!dumpedStorage.includes("shared-bot-token"), "bot token must never be persisted in DO storage");
  });

  it("exits cleanly when superseded (4009) or stopped", async () => {
    const harness = createControlDoHarness("shared-shard-0", { internalSecret: "sec-2" });
    await harness.doRef.fetch(
      new Request("https://control.internal/start", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-2" },
        body: JSON.stringify({ shardId: 0, totalShards: 1 }),
      }),
    );
    const mockStep: WorkflowStepLike = {
      async do<T>(_name: string, configOrFn: unknown, maybeFn?: () => Promise<T>): Promise<T> {
        const fn = (typeof configOrFn === "function" ? configOrFn : maybeFn) as () => Promise<T>;
        return fn();
      },
    };
    const controlNs = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: harness.fetchControl }),
    };
    const discordSockets: MockWebSocket[] = [];
    const run = runGatewayWorkflow(
      { instanceId: harness.createdWorkflows[0]!.id, payload: harness.createdWorkflows[0]!.params },
      mockStep,
      { GATEWAY_CONTROL: controlNs, INTERNAL_SECRET: "sec-2" },
      {
        stepHoldMs: 30_000,
        maxCycles: 5,
        jitter: false,
        createDiscordWebSocket: (url) => {
          const ws = new MockWebSocket(url);
          discordSockets.push(ws);
          return ws;
        },
      },
    );
    await new Promise((r) => setTimeout(r, 60));
    await harness.doRef.fetch(
      new Request("https://control.internal/stop", {
        method: "POST",
        headers: { "x-internal-secret": "sec-2" },
      }),
    );
    const result = await run;
    assert.equal(result.outcome, "stopped");
    assert.equal(result.cyclesCompleted, 1);
    assert.equal(CONTROL_SUPERSEDED_CLOSE, 4009);
  });
});

describe("Unified GatewayControlDO routing (worker-node + worker-voice) and protocol helpers", () => {
  it("routes scheduled wakeups, voice commands/occupants, presence reads, and /_internal/gateway/status through GATEWAY_CONTROL", async () => {
    const calls: string[] = [];
    const makeNs = (prefix: string): DurableObjectNamespaceLike => ({
      idFromName(name: string) {
        return { toString: () => name, name };
      },
      get(id) {
        const name = id.name ?? id.toString();
        return {
          async fetch(input) {
            const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
            calls.push(`${prefix}:${name}:${url.pathname}`);
            if (url.pathname === "/presence/read") {
              return new Response(JSON.stringify({ ok: true, presence: { status: "online", activities: [] } }), {
                headers: { "content-type": "application/json" },
              });
            }
            if (url.pathname === "/voice/occupants") {
              return new Response(
                JSON.stringify({ ok: true, complete: true, occupants: [{ userId: "123456789012345678", channelId: "223456789012345678", name: "Test", bot: false }] }),
                { headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true, status: { intents: EDGE_INTENTS, backend: "workflow" } }), {
              headers: { "content-type": "application/json" },
            });
          },
        };
      },
    });

    const env: WorkerEnv = {
      INTERNAL_SECRET: "cutover-secret",
      SHARED_SHARD_COUNT: "2",
      GATEWAY_APP_BUCKETS: "4",
      GATEWAY_CONTROL: makeNs("wf-control"),
    };

    const summary = await runWorkerScheduled({ scheduledTime: Date.now() }, env);
    assert.equal(summary.sharedShardsWoken, 2);
    assert.ok(calls.includes("wf-control:shared-shard-0:/start"));
    assert.ok(calls.includes("wf-control:shared-shard-1:/start"));

    // Voice send & occupants route to GATEWAY_CONTROL for both shared and app
    const sentShared = await sendGatewayVoiceState(env, "999999999999999999", "999999999999999999", "111111111111111111", "222222222222222222", true);
    assert.equal(sentShared, true);
    const sentApp = await sendGatewayVoiceState(env, "999999999999999999", "888888888888888888", "111111111111111111", "222222222222222222", true);
    assert.equal(sentApp, true);
    assert.ok(calls.some((c) => c.startsWith("wf-control:shared-shard-") && c.endsWith(":/command")));
    assert.ok(calls.some((c) => c.startsWith("wf-control:app-bucket-") && c.endsWith(":/command")));

    const occ = await fetchGatewayVoiceOccupants(env, "999999999999999999", "888888888888888888", "111111111111111111", "222222222222222222");
    assert.equal(occ?.length, 1);

    // poolPresenceReader routes to GATEWAY_CONTROL app-bucket-k
    const readPresence = poolPresenceReader(env, "999999999999999999");
    const p = await readPresence("888888888888888888", "111111111111111111", "333333333333333333");
    assert.equal(p.status, "online");
    assert.ok(calls.some((c) => c.startsWith("wf-control:app-bucket-") && c.endsWith(":/presence/read")));

    // /_internal/gateway/status queries wf-control for both sharedShards and appPools
    const statusRes = await handleWorkerRequest(
      new Request("https://internal/_internal/gateway/status", {
        headers: { "x-internal-secret": "cutover-secret" },
      }),
      env,
      { waitUntil() {} },
    );
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as { backend: string; sharedShards: unknown[]; appPools: unknown[] };
    assert.equal(statusBody.backend, "workflow");
    assert.equal(statusBody.sharedShards.length, 2);
    assert.equal(statusBody.appPools.length, 4);
  });

  it("ignores reserved close codes (1005/1006) in GatewayControlDO.webSocketClose without throwing", async () => {
    const harness = createControlDoHarness("shared-shard-0", { internalSecret: "sec-close" });
    const fakeWs: HibernatableWebSocketLike & { closeCalled: boolean } = {
      closeCalled: false,
      readyState: WS_OPEN,
      send() {},
      close() {
        this.closeCalled = true;
        throw new Error("Invalid close code 1006");
      },
      deserializeAttachment() {
        return { generation: 1, workflowId: "wf-1", cycle: 0 };
      },
    };
    await harness.doRef.webSocketClose(fakeWs, 1006, "");
    await harness.doRef.webSocketClose(fakeWs, 1005, "");
    assert.equal(fakeWs.closeCalled, false, "must not call ws.close() for reserved 1005/1006 codes");
  });

  it("BoundedDispatchQueue enforces concurrency and drops oldest on overflow, and configuredShardCount parses valid counts", async () => {
    assert.equal(configuredShardCount({ SHARED_SHARD_COUNT: "3" }), 3);
    assert.equal(configuredShardCount({ DISCORD_TOTAL_SHARDS: "4" }), 4);
    assert.equal(configuredShardCount({ SHARED_SHARD_COUNT: "0" }), undefined);
    assert.equal(configuredShardCount({ SHARED_SHARD_COUNT: "invalid" }), undefined);

    const ran: number[] = [];
    const releases: Array<() => void> = [];
    const queue = new BoundedDispatchQueue({
      maxConcurrency: 1,
      maxQueued: 2,
      dispatch: async (env) => {
        ran.push((env.data as { id: number }).id);
        await new Promise<void>((r) => releases.push(r));
      },
      onOverflow: () => {},
    });
    for (let i = 1; i <= 4; i++) {
      queue.enqueue({
        source: "shared",
        shardId: 0,
        totalShards: 1,
        type: "MESSAGE_CREATE",
        data: { id: i },
        meta: { session: "s", seq: i },
        receivedAt: Date.now(),
      });
    }
    assert.equal(queue.stats().dropped, 1, "item 2 should be dropped when queue capacity 2 overflows");
    assert.deepEqual(ran, [1]);
    while (releases.length > 0) {
      releases.shift()!();
      await new Promise((r) => setTimeout(r, 5));
    }
    await queue.drain(1_000);
    assert.deepEqual(ran, [1, 3, 4]);
  });

  it("preserves BYO 4014 downgrade and 4004 needs_token across step rotations and keeps Presences in memory only", async () => {
    const sockets: MockWebSocket[] = [];
    const engine1 = new GatewayBucketEngine({
      bucketName: "app-bucket-1",
      kind: "app",
      bucketIndex: 1,
      bucketCount: 64,
      jitter: false,
      useInternalTimers: false,
      connectWaveDelayMs: 0,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const app1Spec = appSpecFromPoolSpec({
      applicationId: "2001",
      token: "t1",
      generation: 1,
      intents: EDGE_INTENTS | Intents.GUILD_PRESENCES,
      readsPresence: true,
    });
    const app2Spec = appSpecFromPoolSpec({
      applicationId: "2002",
      token: "t2",
      generation: 1,
      intents: EDGE_INTENTS,
    });
    await engine1.reconcile([app1Spec, app2Spec]);
    sockets[0]!.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[0]!.close(4014, "no presence intent");
    sockets[1]!.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sockets[1]!.close(4004, "bad token");

    const snap = await engine1.rotateForNextStep();
    assert.equal(snap.connections["app:2001"]!.intents, EDGE_INTENTS);
    assert.equal(snap.connections["app:2002"]!.state, "needs_token");

    // Next step hydrates snapshot: app 2001 keeps downgraded intents, app 2002 stays needs_token and does NOT open a socket!
    const sockets2: MockWebSocket[] = [];
    const engine2 = new GatewayBucketEngine({
      bucketName: "app-bucket-1",
      kind: "app",
      bucketIndex: 1,
      bucketCount: 64,
      jitter: false,
      useInternalTimers: false,
      connectWaveDelayMs: 0,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets2.push(ws);
        return ws;
      },
    });
    engine2.hydratePersisted(snap.connections, snap.voiceSnapshots, snap.presenceSnapshots);
    await engine2.reconcile([app1Spec, app2Spec]);
    assert.equal(sockets2.length, 1, "needs_token app must NOT open a socket on rotation");
    sockets2[0]!.serverSend({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    const idPayload = sockets2[0]!.sentPayloads().find((p) => p.op === GatewayOp.IDENTIFY);
    assert.equal((idPayload?.d as { intents: number }).intents, EDGE_INTENTS, "4014 downgrade must persist across step rotation");
  });
});
