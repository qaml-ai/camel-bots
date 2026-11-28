import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createVoiceServer,
  decodeVoiceV2Rpc,
  type CallWorkerSettings,
  type WorkerLike,
} from "../voice-worker/server.ts";

// Provide a lightweight in-process stub for `cloudflare:workers` so we can directly import and test
// the real `VoiceContainerDO` and Worker entrypoint from `voice-worker/src/index.ts` under Node 22.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
      };
    }
    return nextResolve(specifier, context);
  },
});

const voiceWorkerModule = await import("../voice-worker/src/index.ts");
const {
  default: worker,
  VoiceContainerDO,
  DEFAULT_IDLE_SLEEP_MS,
  DEFAULT_ACTIVE_KEEPALIVE_MS,
  DEFAULT_ALARM_INTERVAL_MS,
  containerNameForGuild,
} = voiceWorkerModule;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// Helpers / Fakes for Cloudflare Durable Object + Container runtime
// ---------------------------------------------------------------------------

interface FakeContainerOptions {
  activeCallsRef: { value: number };
  bootDelayProbes?: number;
  onForward?: (request: Request) => Promise<Response> | Response;
}

class FakeContainer {
  running = false;
  startCalls: Array<{ enableInternet?: boolean; env?: Record<string, string> }> = [];
  inactivityTimeouts: number[] = [];
  forwardedRequests: Array<{ url: string; method: string; bodyText: string; headers: Record<string, string> }> = [];
  healthProbes = 0;

  private readonly activeCallsRef: { value: number };
  private remainingBootFailures: number;
  private readonly onForward?: (request: Request) => Promise<Response> | Response;
  private monitorResolve?: () => void;

  constructor(options: FakeContainerOptions) {
    this.activeCallsRef = options.activeCallsRef;
    this.remainingBootFailures = options.bootDelayProbes ?? 0;
    this.onForward = options.onForward;
  }

  start(opts?: { enableInternet?: boolean; env?: Record<string, string> }): void {
    this.running = true;
    this.startCalls.push(opts ?? {});
  }

  async setInactivityTimeout(ms: number): Promise<void> {
    this.inactivityTimeouts.push(ms);
  }

  monitor(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.monitorResolve = resolve;
    });
  }

  simulateExit(): void {
    this.running = false;
    this.monitorResolve?.();
  }

  getTcpPort(port: number) {
    assert.equal(port, 8080, "VoiceContainerDO must connect to container port 8080");
    return {
      fetch: async (input: RequestInfo | URL): Promise<Response> => {
        const req = input instanceof Request ? input : new Request(String(input));
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/healthz") {
          this.healthProbes++;
          if (this.remainingBootFailures > 0) {
            this.remainingBootFailures--;
            throw new Error("ECONNREFUSED");
          }
          return new Response(
            JSON.stringify({ ok: true, activeCalls: this.activeCallsRef.value }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        const bodyText = req.method === "GET" || req.method === "HEAD" ? "" : await req.clone().text();
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k] = v;
        });
        this.forwardedRequests.push({ url: req.url, method: req.method, bodyText, headers });

        if (this.onForward) {
          return this.onForward(req);
        }
        return new Response(JSON.stringify({ ok: true, forwarded: url.pathname }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    };
  }
}

class FakeDurableObjectState {
  readonly container: FakeContainer;
  alarmAt: number | null = null;
  alarmHistory: Array<number | null> = [];
  waitUntilPromises: Promise<unknown>[] = [];

  readonly storage = {
    setAlarm: async (scheduledTime: number | Date): Promise<void> => {
      const ts = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
      this.alarmAt = ts;
      this.alarmHistory.push(ts);
    },
    getAlarm: async (): Promise<number | null> => this.alarmAt,
    deleteAlarm: async (): Promise<void> => {
      this.alarmAt = null;
      this.alarmHistory.push(null);
    },
  };

  constructor(container: FakeContainer) {
    this.container = container;
  }

  waitUntil(promise: Promise<unknown>): void {
    this.waitUntilPromises.push(promise);
  }
}

function createMockNamespace() {
  const routedCalls: Array<{ name: string; url: string; method: string; guildHeader: string | null; body: string }> = [];
  const namespace = {
    idFromName(name: string) {
      return { name, toString: () => name };
    },
    get(id: { toString(): string }) {
      const name = (id as unknown as { name: string }).name;
      return {
        async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const request = input instanceof Request ? input : new Request(input, init);
          const body = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
          routedCalls.push({
            name,
            url: request.url,
            method: request.method,
            guildHeader: request.headers.get("x-cf-voice-guild-id"),
            body,
          });
          return new Response(JSON.stringify({ ok: true, doName: name }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      };
    },
  };
  return { namespace, routedCalls };
}

class FakeCallWorker extends EventEmitter implements WorkerLike {
  readonly settings: CallWorkerSettings;
  readonly receivedCommands: Array<{ id: number; command: any }> = [];
  terminated = false;

  constructor(settings: CallWorkerSettings) {
    super();
    this.settings = settings;
  }

  postMessage(message: any): void {
    this.receivedCommands.push(message);
    if ("command" in message) {
      const { id, command } = message;
      queueMicrotask(() => {
        if (command.op === "offer") {
          this.emit("message", { type: "result", id, result: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" });
        } else if (command.op === "say") {
          this.emit("message", {
            type: "result",
            id,
            result: { queued: 1, pcmBytes: Buffer.isBuffer(command.pcm) ? command.pcm.byteLength : -1 },
          });
        } else if (command.op === "play") {
          this.emit("message", {
            type: "result",
            id,
            result: {
              track: "t_1",
              position: 1,
              audioBytes:
                "bytes" in command.source && Buffer.isBuffer(command.source.bytes)
                  ? command.source.bytes.byteLength
                  : -1,
            },
          });
        } else if (command.op === "close") {
          this.emit("message", { type: "result", id, result: undefined });
        } else {
          this.emit("message", { type: "result", id, result: { op: command.op, ok: true } });
        }
      });
    }
  }

  emitLost(reason: string): void {
    this.emit("message", { type: "lost", reason });
  }

  async terminate(): Promise<number> {
    this.terminated = true;
    return 0;
  }
}

// ---------------------------------------------------------------------------
// 1. Auth enforcement tests
// ---------------------------------------------------------------------------

test("Worker enforces x-internal-secret on all RPC requests without waking DOs", async () => {
  const { namespace, routedCalls } = createMockNamespace();
  const env = {
    VOICE_CONTAINER: namespace,
    INTERNAL_SECRET: "super-secret-voice-token",
  };

  // Missing secret -> 403
  const missing = await worker.fetch(
    new Request("https://voice.example.com/voice/v2/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", "x-voice-guild-id": "123456789012345678" },
      body: JSON.stringify({ session: "vc_1", app: "1", guild: "123456789012345678", command: { op: "stop" } }),
    }),
    env,
  );
  assert.equal(missing.status, 403);

  // Wrong secret -> 403
  const wrong = await worker.fetch(
    new Request("https://voice.example.com/voice/v2/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "wrong-secret",
        "x-voice-guild-id": "123456789012345678",
      },
      body: JSON.stringify({ session: "vc_1", app: "1", guild: "123456789012345678", command: { op: "stop" } }),
    }),
    env,
  );
  assert.equal(wrong.status, 403);

  // Empty configured secret fails closed -> 403
  const emptyEnv = await worker.fetch(
    new Request("https://voice.example.com/voice/v2/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "",
        "x-voice-guild-id": "123456789012345678",
      },
      body: JSON.stringify({ session: "vc_1", app: "1", guild: "123456789012345678", command: { op: "stop" } }),
    }),
    { VOICE_CONTAINER: namespace, INTERNAL_SECRET: "" },
  );
  assert.equal(emptyEnv.status, 403);

  // Edge /healthz works without waking any DO/container ($0 idle)
  const edgeHealth = await worker.fetch(new Request("https://voice.example.com/healthz"), env);
  assert.equal(edgeHealth.status, 200);
  const edgeJson = (await edgeHealth.json()) as { ok: boolean; instanceType: string; maxInstances: number };
  assert.equal(edgeJson.ok, true);
  assert.equal(edgeJson.instanceType, "basic");
  assert.equal(edgeJson.maxInstances, 32);

  assert.equal(routedCalls.length, 0, "Unauthorized requests and edge /healthz must never wake a DO");
});

test("VoiceContainerDO enforces x-internal-secret directly (defense-in-depth)", async () => {
  const container = new FakeContainer({ activeCallsRef: { value: 0 } });
  const state = new FakeDurableObjectState(container);
  const doInstance = new VoiceContainerDO(state, {
    VOICE_CONTAINER: createMockNamespace().namespace,
    INTERNAL_SECRET: "do-secret",
  });

  const denied = await doInstance.fetch(
    new Request("https://voice.example.com/voice/v2/rpc", {
      method: "POST",
      headers: { "x-internal-secret": "bad" },
    }),
  );
  assert.equal(denied.status, 403);
  assert.equal(container.startCalls.length, 0, "Denied DO fetch must not start the container");
});

// ---------------------------------------------------------------------------
// 2. Guild-based linear scaling routing tests
// ---------------------------------------------------------------------------

test("Worker routes /voice/v2/* and /internal/voice-v2 by guildId (header, body.guild, body.guildId, query) to 1 DO per guild", async () => {
  const { namespace, routedCalls } = createMockNamespace();
  const env = {
    VOICE_CONTAINER: namespace,
    INTERNAL_SECRET: "route-secret",
  };

  // 1) Header routing (`x-voice-guild-id`)
  const res1 = await worker.fetch(
    new Request("https://voice.example.com/voice/v2/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "route-secret",
        "x-voice-guild-id": "111111111111111111",
      },
      body: JSON.stringify({ session: "vc_a", app: "app1", guild: "111111111111111111", command: { op: "stop" } }),
    }),
    env,
  );
  assert.equal(res1.status, 200);
  assert.equal(routedCalls[0]!.name, containerNameForGuild("111111111111111111"));
  assert.equal(routedCalls[0]!.name, "voice-guild-111111111111111111");

  // 2) Body `guild` routing (no header) — preserves full JSON body for downstream container
  const rpcPayload = JSON.stringify({
    session: "vc_b",
    app: "app1",
    guild: "222222222222222222",
    command: { op: "prompt", instructions: "hello" },
  });
  const res2 = await worker.fetch(
    new Request("https://voice.example.com/internal/voice-v2", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "route-secret",
      },
      body: rpcPayload,
    }),
    env,
  );
  assert.equal(res2.status, 200);
  assert.equal(routedCalls[1]!.name, "voice-guild-222222222222222222");
  assert.equal(routedCalls[1]!.body, rpcPayload, "Forwarded JSON body must remain intact after guild extraction");

  // 3) Body `guildId` routing
  const res3 = await worker.fetch(
    new Request("https://voice.example.com/voice/v2/sessions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "route-secret",
      },
      body: JSON.stringify({ session: "vc_c", app: "app1", guildId: "333333333333333333", settings: { speak: true } }),
    }),
    env,
  );
  assert.equal(res3.status, 200);
  assert.equal(routedCalls[2]!.name, "voice-guild-333333333333333333");

  // 4) Query param routing (`?guildId=...`) for per-guild /metrics
  const res4 = await worker.fetch(
    new Request("https://voice.example.com/metrics?guildId=111111111111111111", {
      method: "GET",
      headers: { "x-internal-secret": "route-secret" },
    }),
    env,
  );
  assert.equal(res4.status, 200);
  assert.equal(routedCalls[3]!.name, "voice-guild-111111111111111111");

  // 5) Missing guildId -> 400
  const missingGuild = await worker.fetch(
    new Request("https://voice.example.com/voice/v2/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "route-secret",
      },
      body: JSON.stringify({ session: "vc_d", app: "app1", command: { op: "stop" } }),
    }),
    env,
  );
  assert.equal(missingGuild.status, 400);
});

// ---------------------------------------------------------------------------
// 3. Active-call alarm keepalive vs idle auto-sleep tests
// ---------------------------------------------------------------------------

test("VoiceContainerDO keeps container alive via 60s alarm while activeCalls > 0 and auto-sleeps after 2m when activeCalls === 0", async () => {
  const activeCallsRef = { value: 0 };
  const container = new FakeContainer({
    activeCallsRef,
    bootDelayProbes: 1, // Simulate brief Node cold-boot delay before /healthz returns 200
    onForward: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/voice/v2/sessions") {
        activeCallsRef.value = 1;
        return new Response(JSON.stringify({ ok: true, activeCalls: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/voice/v2/rpc") {
        const body = (await req.json()) as { command?: { op?: string } };
        if (body.command?.op === "leave") {
          activeCallsRef.value = 0;
        }
        return new Response(JSON.stringify({ result: { ok: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const state = new FakeDurableObjectState(container);
  const doInstance = new VoiceContainerDO(state, {
    VOICE_CONTAINER: createMockNamespace().namespace,
    INTERNAL_SECRET: "keepalive-secret",
    CAMELRUN_URL: "https://run.camelai.com",
  });

  // 1) Start a voice call: container cold-boots, polls /healthz, forwards request, sets 3m keepalive + 60s alarm.
  const beforeStart = Date.now();
  const startRes = await doInstance.fetch(
    new Request("https://voice.example.com/voice/v2/sessions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "keepalive-secret",
        "x-cf-voice-guild-id": "999888777666555444",
      },
      body: JSON.stringify({ session: "vc_live", app: "1", guild: "999888777666555444" }),
    }),
  );
  assert.equal(startRes.status, 200);
  assert.equal(container.startCalls.length, 1);
  assert.equal(container.startCalls[0]!.enableInternet, true);
  assert.equal(container.startCalls[0]!.env?.VOICE_GUILD_ID, "999888777666555444");
  assert.equal(container.startCalls[0]!.env?.INTERNAL_SECRET, "keepalive-secret");
  assert.equal(container.startCalls[0]!.env?.VOICE_CONTAINER, undefined, "Worker bindings must not be forwarded to container env");

  assert.equal(
    container.inactivityTimeouts.at(-1),
    DEFAULT_ACTIVE_KEEPALIVE_MS,
    "Active call must extend inactivity timeout to 3 minutes",
  );
  assert.ok(state.alarmAt !== null, "Active call must schedule a keepalive alarm");
  assert.ok(
    state.alarmAt! >= beforeStart + DEFAULT_ALARM_INTERVAL_MS - 50,
    "Keepalive alarm should be scheduled ~60s ahead",
  );

  // 2) Alarm fires while call is still active (`activeCalls === 1`): extends timeout to 3m and reschedules alarm!
  const alarmCountBefore = state.alarmHistory.length;
  state.alarmAt = null;
  await doInstance.alarm();
  assert.equal(container.inactivityTimeouts.at(-1), DEFAULT_ACTIVE_KEEPALIVE_MS);
  assert.ok(state.alarmAt !== null, "Alarm must reschedule itself while activeCalls > 0");
  assert.equal(state.alarmHistory.length, alarmCountBefore + 1);

  // 3) Call ends spontaneously inside the container (e.g., Discord kick or empty channel -> activeCalls becomes 0).
  activeCallsRef.value = 0;
  state.alarmAt = null;
  const timeoutsBeforeIdleAlarm = container.inactivityTimeouts.length;
  await doInstance.alarm();

  assert.equal(
    container.inactivityTimeouts.length,
    timeoutsBeforeIdleAlarm + 1,
    "Idle alarm must explicitly set inactivity timeout for auto-sleep",
  );
  assert.equal(
    container.inactivityTimeouts.at(-1),
    DEFAULT_IDLE_SLEEP_MS,
    "When activeCalls === 0, inactivity timeout must drop to 2 minutes (auto-sleep)",
  );
  assert.equal(
    state.alarmAt,
    null,
    "When activeCalls === 0, alarm must NOT reschedule itself ($0 idle)",
  );

  // 4) If container already stopped, alarm() is a clean no-op without probing or rescheduling.
  container.simulateExit();
  const probesBeforeStopped = container.healthProbes;
  await doInstance.alarm();
  assert.equal(container.healthProbes, probesBeforeStopped);
  assert.equal(state.alarmAt, null);
});

// ---------------------------------------------------------------------------
// 4. Node 22 voice-worker/server.ts HTTP + voiceV2Rpc contract tests
// ---------------------------------------------------------------------------

test("voice-worker/server.ts handles session lifecycle, voiceV2Rpc wire bytes, /healthz, /metrics, and auth", async () => {
  const createdWorkers: FakeCallWorker[] = [];
  const emittedEvents: Array<{ type: string; session: string; guild: string }> = [];

  const handle = createVoiceServer({
    internalSecret: "server-secret",
    host: "127.0.0.1",
    port: 0,
    workerFactory: (settings) => {
      const worker = new FakeCallWorker(settings);
      createdWorkers.push(worker);
      return worker;
    },
    onEvent: (event) => {
      emittedEvents.push({ type: event.type, session: event.session, guild: event.guild });
    },
  });

  const { port } = await handle.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1) Initial /healthz -> activeCalls: 0
    const h0 = await fetch(`${base}/healthz`);
    assert.equal(h0.status, 200);
    const h0Json = (await h0.json()) as { ok: boolean; activeCalls: number };
    assert.equal(h0Json.ok, true);
    assert.equal(h0Json.activeCalls, 0);

    // 2) Unauthorized RPC -> 403
    const unauth = await fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: "vc_1", app: "a1", guild: "g1", command: { op: "stop" } }),
    });
    assert.equal(unauth.status, 403);

    // 3) Start session -> activeCalls: 1
    const start = await fetch(`${base}/voice/v2/sessions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "server-secret",
      },
      body: JSON.stringify({
        session: "vc_1",
        app: "a1",
        guild: "g1",
        settings: { speak: true, bargeIn: true, speakers: { u1: "Alice" }, ignore: [] },
      }),
    });
    assert.equal(start.status, 200);
    const startJson = (await start.json()) as { ok: boolean; activeCalls: number };
    assert.equal(startJson.ok, true);
    assert.equal(startJson.activeCalls, 1);

    // 4) Duplicate guild session with different ID -> 409
    const dup = await fetch(`${base}/voice/v2/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "server-secret" },
      body: JSON.stringify({
        session: "vc_other",
        app: "a1",
        guild: "g1",
        settings: { speak: true, bargeIn: true, speakers: {}, ignore: [] },
      }),
    });
    assert.equal(dup.status, 409);

    // 5) voiceV2Rpc `say` decodes base64 voiceBytes to Buffer
    const pcmBytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const sayRes = await fetch(`${base}/internal/voice-v2`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "server-secret" },
      body: JSON.stringify({
        session: "vc_1",
        app: "a1",
        guild: "g1",
        command: { op: "say", text: "hi", pcm: { voiceBytes: pcmBytes.toString("base64") } },
      }),
    });
    assert.equal(sayRes.status, 200);
    const sayJson = (await sayRes.json()) as { result: { queued: number; pcmBytes: number } };
    assert.equal(sayJson.result.pcmBytes, 8);

    // 6) voiceV2Rpc `play` decodes base64 source.bytes.voiceBytes to Buffer
    const mp3Bytes = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x11, 0x22]);
    const playRes = await fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "server-secret" },
      body: JSON.stringify({
        session: "vc_1",
        app: "a1",
        guild: "g1",
        command: {
          op: "play",
          source: { bytes: { voiceBytes: mp3Bytes.toString("base64") } },
          options: { title: "beep" },
        },
      }),
    });
    assert.equal(playRes.status, 200);
    const playJson = (await playRes.json()) as { result: { audioBytes: number } };
    assert.equal(playJson.result.audioBytes, 6);

    // 7) /metrics reports active call + counters
    const metricsRes = await fetch(`${base}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metrics = (await metricsRes.json()) as {
      activeCalls: number;
      totalCallsStarted: number;
      totalRpcRequests: number;
      sessions: Array<{ session: string; guild: string }>;
    };
    assert.equal(metrics.activeCalls, 1);
    assert.equal(metrics.totalCallsStarted, 1);
    assert.equal(metrics.totalRpcRequests, 2);
    assert.equal(metrics.sessions.length, 1);
    assert.equal(metrics.sessions[0]!.session, "vc_1");

    // 8) Leave RPC terminates worker and brings activeCalls back to 0
    const leaveRes = await fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "server-secret" },
      body: JSON.stringify({
        session: "vc_1",
        app: "a1",
        guild: "g1",
        command: { op: "leave", reason: "requested" },
      }),
    });
    assert.equal(leaveRes.status, 200);
    assert.equal(createdWorkers[0]!.terminated, true);

    const h1 = (await (await fetch(`${base}/healthz`)).json()) as { ok: boolean; activeCalls: number };
    assert.equal(h1.ok, true);
    assert.equal(h1.activeCalls, 0);

    // 9) Missing-session best-effort vs non-best-effort semantics match VoiceService.handle
    const bestEffort = await fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "server-secret" },
      body: JSON.stringify({ session: "vc_gone", app: "a1", guild: "g1", command: { op: "metrics" } }),
    });
    assert.equal(bestEffort.status, 200);
    assert.deepEqual(await bestEffort.json(), { result: null });

    const missingStop = await fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "server-secret" },
      body: JSON.stringify({ session: "vc_gone", app: "a1", guild: "g1", command: { op: "stop" } }),
    });
    assert.equal(missingStop.status, 409);

    // 10) Worker `lost` event automatically cleans up activeCalls
    await fetch(`${base}/voice/v2/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "server-secret" },
      body: JSON.stringify({
        session: "vc_2",
        app: "a1",
        guild: "g2",
        settings: { speak: false, bargeIn: false, speakers: {}, ignore: [] },
      }),
    });
    assert.equal(handle.activeCalls(), 1);
    createdWorkers[1]!.emitLost("idle");
    assert.equal(handle.activeCalls(), 0);
    assert.equal(emittedEvents.length, 1);
    assert.equal(emittedEvents[0]!.type, "lost");
    assert.equal(emittedEvents[0]!.session, "vc_2");
  } finally {
    await handle.close();
  }
});

test("decodeVoiceV2Rpc decodes both say.pcm and play.source.bytes wire envelopes", () => {
  const say = decodeVoiceV2Rpc({
    session: "s",
    app: "a",
    guild: "g",
    command: { op: "say", text: "yo", pcm: { voiceBytes: Buffer.from("abcd").toString("base64") } },
  });
  assert.ok(Buffer.isBuffer(say.command.pcm));
  assert.equal((say.command.pcm as Buffer).toString("utf8"), "abcd");

  const sayAudio = decodeVoiceV2Rpc({
    session: "s",
    app: "a",
    guild: "g",
    command: { op: "say", text: "yo", audio: { voiceBytes: Buffer.from("mp3!").toString("base64") } },
  });
  assert.ok(Buffer.isBuffer(sayAudio.command.audio));
  assert.equal((sayAudio.command.audio as Buffer).toString("utf8"), "mp3!");

  const play = decodeVoiceV2Rpc({
    session: "s",
    app: "a",
    guild: "g",
    command: {
      op: "play",
      source: { bytes: { voiceBytes: Buffer.from("wxyz").toString("base64") } },
    },
  });
  assert.ok("bytes" in play.command.source! && Buffer.isBuffer(play.command.source.bytes));
  assert.equal((play.command.source!.bytes as Buffer).toString("utf8"), "wxyz");
});

test("VoiceContainerDO ignores /voice/v2/gateway-event when container is sleeping ($0 idle)", async () => {
  const container = new FakeContainer({ activeCallsRef: { value: 0 } });
  const state = new FakeDurableObjectState(container);
  const doInstance = new VoiceContainerDO(state, {
    VOICE_CONTAINER: createMockNamespace().namespace,
    INTERNAL_SECRET: "idle-secret",
  });

  const res = await doInstance.fetch(
    new Request("https://voice.example.com/voice/v2/gateway-event", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "idle-secret",
        "x-cf-voice-guild-id": "777666555444333222",
      },
      body: JSON.stringify({ type: "VOICE_STATE_UPDATE", app: "1", guild: "777666555444333222", data: {} }),
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, ignored: true });
  assert.equal(container.startCalls.length, 0, "Gateway events must not cold-start a sleeping voice container");
  assert.equal(state.alarmAt, null);
});

test("voice-worker/server.ts supports identify re-keying, gateway-event credentials, and wait_connect", async () => {
  const createdWorkers: FakeCallWorker[] = [];
  const handle = createVoiceServer({
    internalSecret: "gw-secret",
    host: "127.0.0.1",
    port: 0,
    workerFactory: (settings) => {
      const w = new FakeCallWorker(settings);
      createdWorkers.push(w);
      return w;
    },
  });
  const { port } = await handle.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const startRes = await fetch(`${base}/voice/v2/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "gw-secret" },
      body: JSON.stringify({
        session: "pending_temp_1",
        app: "app_1",
        guild: "111222333444555666",
        botUserId: "999000111222333444",
        channelId: "888777666555444333",
        settings: { speak: true, bargeIn: true, speakers: {}, ignore: [] },
      }),
    });
    assert.equal(startRes.status, 200);

    // Re-key temp session -> real CamelRun session via `identify`
    const idRes = await fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "gw-secret" },
      body: JSON.stringify({
        session: "pending_temp_1",
        app: "app_1",
        guild: "111222333444555666",
        command: { op: "identify", session: "vc_real_42", provider: "openai" },
      }),
    });
    assert.equal(idRes.status, 200);

    // Kick off wait_connect while delivering Discord VOICE_STATE_UPDATE + VOICE_SERVER_UPDATE
    const waitPromise = fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "gw-secret" },
      body: JSON.stringify({
        session: "vc_real_42",
        app: "app_1",
        guild: "111222333444555666",
        command: { op: "wait_connect", timeoutMs: 5_000 },
      }),
    });

    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "gw-secret" },
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_1",
        guild: "111222333444555666",
        data: {
          guild_id: "111222333444555666",
          channel_id: "888777666555444333",
          user_id: "999000111222333444",
          session_id: "discord_sess_xyz",
        },
      }),
    });
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "gw-secret" },
      body: JSON.stringify({
        type: "VOICE_SERVER_UPDATE",
        app: "app_1",
        guild: "111222333444555666",
        data: {
          guild_id: "111222333444555666",
          endpoint: "us-east123.discord.media:443",
          token: "voice_token_abc",
        },
      }),
    });

    const waitRes = await waitPromise;
    assert.equal(waitRes.status, 200);
    const waitJson = (await waitRes.json()) as { result: { sessionId: string } };
    assert.equal(waitJson.result.sessionId, "discord_sess_xyz");

    const connectCmd = createdWorkers[0]!.receivedCommands.find((c) => c.command?.op === "connect");
    assert.ok(connectCmd, "wait_connect must send { op: 'connect', credentials } to CallWorker");
    assert.equal(connectCmd.command.credentials.endpoint, "us-east123.discord.media:443");
    assert.equal(connectCmd.command.credentials.token, "voice_token_abc");
    assert.equal(connectCmd.command.credentials.sessionId, "discord_sess_xyz");
  } finally {
    await handle.close();
  }
});

// ---------------------------------------------------------------------------
// 5. Right-sizing & minimal Dockerfile invariants
// ---------------------------------------------------------------------------

test("voice-worker/wrangler.jsonc and Dockerfile enforce right-sized minimal container invariants", () => {
  const wranglerRaw = fs.readFileSync(path.join(repoRoot, "voice-worker/wrangler.jsonc"), "utf8");
  const wrangler = JSON.parse(wranglerRaw) as {
    containers: Array<{ class_name: string; instance_type: string; max_instances: number; image: string }>;
    durable_objects: { bindings: Array<{ name: string; class_name: string }> };
    triggers?: { crons?: string[] };
  };

  assert.equal(wrangler.containers.length, 1);
  assert.equal(wrangler.containers[0]!.class_name, "VoiceContainerDO");
  assert.equal(wrangler.containers[0]!.instance_type, "basic");
  assert.equal(wrangler.containers[0]!.max_instances, 32);
  assert.equal(wrangler.durable_objects.bindings[0]!.class_name, "VoiceContainerDO");
  assert.equal(wrangler.triggers?.crons, undefined, "Voice worker must not have always-warm crons ($0 idle)");

  const dockerfile = fs.readFileSync(path.join(repoRoot, "voice-worker/Dockerfile"), "utf8");
  const dockerfileInstructions = dockerfile
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  assert.match(dockerfileInstructions, /node:22-bookworm-slim/);
  assert.match(dockerfileInstructions, /EXPOSE 8080/);
  for (const forbidden of ["fontconfig", "librsvg", "agent-launcher", "apt-get install", "COPY web", "dist/web"]) {
    assert.ok(!dockerfileInstructions.includes(forbidden), `Minimal voice Dockerfile must not include ${forbidden}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "voice-worker/package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  for (const heavyDep of ["sharp", "esbuild", "typescript", "@aws-sdk/client-s3", "zod"]) {
    assert.equal(pkg.dependencies[heavyDep], undefined, `Runtime dependencies must exclude ${heavyDep}`);
  }
  for (const voiceDep of ["@discordjs/voice", "@snazzah/davey", "werift", "opusscript", "minimp3-wasm"]) {
    assert.ok(pkg.dependencies[voiceDep], `Runtime dependencies must include ${voiceDep}`);
  }
});
