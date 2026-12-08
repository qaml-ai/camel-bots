import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createVoiceServer,
  EMPTY_CALL_MS,
  decodeVoiceV2Rpc,
  isBlockedVoiceSourceIp,
  validateVoiceSourceUrl,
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
  DEFAULT_PROBE_RETRY_INTERVAL_MS,
  DEFAULT_MAX_CONSECUTIVE_NULL_PROBES,
  containerNameForGuild,
  isAuthorizedRequest,
} = voiceWorkerModule;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// Helpers / Fakes for Cloudflare Durable Object + Container runtime
// ---------------------------------------------------------------------------

interface FakeContainerOptions {
  activeCallsRef: { value: number };
  bootDelayProbes?: number;
  failHealthProbesRef?: { value: boolean };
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
  private readonly failHealthProbesRef?: { value: boolean };
  private readonly onForward?: (request: Request) => Promise<Response> | Response;
  private readonly onHealthProbe?: () => Promise<Response> | Response;
  private monitorResolve?: () => void;
  private monitorReject?: (error: unknown) => void;

  constructor(options: FakeContainerOptions & { onHealthProbe?: () => Promise<Response> | Response }) {
    this.activeCallsRef = options.activeCallsRef;
    this.remainingBootFailures = options.bootDelayProbes ?? 0;
    this.failHealthProbesRef = options.failHealthProbesRef;
    this.onForward = options.onForward;
    this.onHealthProbe = options.onHealthProbe;
  }

  start(opts?: { enableInternet?: boolean; env?: Record<string, string> }): void {
    this.running = true;
    this.startCalls.push(opts ?? {});
  }

  async setInactivityTimeout(ms: number): Promise<void> {
    this.inactivityTimeouts.push(ms);
  }

  monitor(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.monitorResolve = resolve;
      this.monitorReject = reject;
    });
  }

  simulateExit(): void {
    this.running = false;
    this.monitorResolve?.();
  }

  simulateCrash(error: Error = new Error("container OOM")): void {
    this.running = false;
    this.monitorReject?.(error);
  }

  getTcpPort(port: number) {
    assert.equal(port, 8080, "VoiceContainerDO must connect to container port 8080");
    return {
      fetch: async (input: RequestInfo | URL): Promise<Response> => {
        const req = input instanceof Request ? input : new Request(String(input));
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/healthz") {
          this.healthProbes++;
          if (this.onHealthProbe) {
            return this.onHealthProbe();
          }
          if (this.remainingBootFailures > 0) {
            this.remainingBootFailures--;
            throw new Error("ECONNREFUSED");
          }
          if (this.failHealthProbesRef?.value) {
            throw new Error("ETIMEDOUT transient TCP hiccup");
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

  // An unset, empty or blank configured secret fails closed (503), whatever header the request sends.
  for (const configured of [undefined, "", "   "]) {
    for (const sent of ["", "   ", "anything"]) {
      const unconfigured = await worker.fetch(
        new Request("https://voice.example.com/voice/v2/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-internal-secret": sent,
            "x-voice-guild-id": "123456789012345678",
          },
          body: JSON.stringify({ session: "vc_1", app: "1", guild: "123456789012345678", command: { op: "stop" } }),
        }),
        { VOICE_CONTAINER: namespace, INTERNAL_SECRET: configured as unknown as string },
      );
      assert.equal(unconfigured.status, 503, `configured=${JSON.stringify(configured)} sent=${JSON.stringify(sent)}`);
    }
  }
  assert.equal(isAuthorizedRequest(new Request("https://voice.example.com/", { headers: { "x-internal-secret": "" } }), { INTERNAL_SECRET: "" }), false);
  assert.equal(isAuthorizedRequest(new Request("https://voice.example.com/"), { INTERNAL_SECRET: undefined as unknown as string }), false);
  assert.equal(isAuthorizedRequest(new Request("https://voice.example.com/", { headers: { "x-internal-secret": "s" } }), { INTERNAL_SECRET: "s" }), true);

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
  assert.match(dockerfileInstructions, /node:24-bookworm-slim/);
  assert.match(dockerfileInstructions, /EXPOSE 8080/);
  for (const forbidden of ["fontconfig", "librsvg", "agent-launcher", "apt-get install", "COPY web", "dist/web"]) {
    assert.ok(!dockerfileInstructions.includes(forbidden), `Minimal voice Dockerfile must not include ${forbidden}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "voice-worker/package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  for (const heavyDep of ["sharp", "esbuild", "typescript", "zod"]) {
    assert.equal(pkg.dependencies[heavyDep], undefined, `Runtime dependencies must exclude ${heavyDep}`);
  }
  for (const voiceDep of ["@discordjs/voice", "@snazzah/davey", "werift", "opusscript", "minimp3-wasm"]) {
    assert.ok(pkg.dependencies[voiceDep], `Runtime dependencies must include ${voiceDep}`);
  }
});

// ---------------------------------------------------------------------------
// 6. Wave 3A hardening tests (P0 #9, P1 #16, P1 #18)
// ---------------------------------------------------------------------------

test("VoiceContainerDO does not drop keepalive on transient probeHealth() === null and retries on 15s alarm until exhausted", async () => {
  const activeCallsRef = { value: 1 };
  const failHealthProbesRef = { value: false };
  const container = new FakeContainer({ activeCallsRef, failHealthProbesRef });
  const state = new FakeDurableObjectState(container);
  const doInstance = new VoiceContainerDO(state, {
    VOICE_CONTAINER: createMockNamespace().namespace,
    INTERNAL_SECRET: "transient-secret",
  });

  // 1) Initial RPC with healthy probe establishes 3m keepalive + 60s alarm.
  const startRes = await doInstance.fetch(
    new Request("https://voice.example.com/voice/v2/sessions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "transient-secret",
        "x-cf-voice-guild-id": "111000222000333000",
      },
      body: JSON.stringify({ session: "vc_transient", app: "1", guild: "111000222000333000" }),
    }),
  );
  assert.equal(startRes.status, 200);
  assert.equal(container.inactivityTimeouts.at(-1), DEFAULT_ACTIVE_KEEPALIVE_MS);
  assert.ok(state.alarmAt !== null);

  // 2) Transient probeHealth() === null on a mutating RPC must NOT set idleSleepMs or deleteAlarm!
  failHealthProbesRef.value = true;
  const beforeTransientRpc = Date.now();
  const rpcRes = await doInstance.fetch(
    new Request("https://voice.example.com/voice/v2/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "transient-secret",
        "x-cf-voice-guild-id": "111000222000333000",
      },
      body: JSON.stringify({ session: "vc_transient", app: "1", guild: "111000222000333000", command: { op: "stop" } }),
    }),
  );
  assert.equal(rpcRes.status, 200);
  assert.equal(
    container.inactivityTimeouts.at(-1),
    DEFAULT_ACTIVE_KEEPALIVE_MS,
    "1st null health probe must keep activeKeepaliveMs instead of dropping to idleSleepMs",
  );
  assert.ok(state.alarmAt !== null, "1st null health probe must not delete keepalive alarm");
  assert.ok(
    state.alarmAt! <= beforeTransientRpc + DEFAULT_PROBE_RETRY_INTERVAL_MS + 1000,
    "Transient probe failure should schedule shorter 15s retry alarm",
  );

  // 3) Next 2 alarms also fail transiently -> still keeps activeKeepaliveMs and reschedules 15s alarm.
  for (let i = 0; i < DEFAULT_MAX_CONSECUTIVE_NULL_PROBES - 2; i++) {
    state.alarmAt = null;
    await doInstance.alarm();
    assert.equal(container.inactivityTimeouts.at(-1), DEFAULT_ACTIVE_KEEPALIVE_MS);
    assert.ok(state.alarmAt !== null, `Retry ${i + 2} must still schedule retry alarm`);
  }

  // 4) Recovery before hitting limit resets consecutive counter and resumes 60s alarm.
  failHealthProbesRef.value = false;
  const beforeRecovery = Date.now();
  state.alarmAt = null;
  await doInstance.alarm();
  assert.equal(container.inactivityTimeouts.at(-1), DEFAULT_ACTIVE_KEEPALIVE_MS);
  assert.ok(state.alarmAt! >= beforeRecovery + DEFAULT_ALARM_INTERVAL_MS - 50);

  // 5) Genuine outage: DEFAULT_MAX_CONSECUTIVE_NULL_PROBES consecutive null probes finally falls back to idleSleepMs.
  failHealthProbesRef.value = true;
  for (let i = 1; i < DEFAULT_MAX_CONSECUTIVE_NULL_PROBES; i++) {
    state.alarmAt = null;
    await doInstance.alarm();
    assert.equal(container.inactivityTimeouts.at(-1), DEFAULT_ACTIVE_KEEPALIVE_MS);
    assert.ok(state.alarmAt !== null);
  }
  state.alarmAt = null;
  await doInstance.alarm();
  assert.equal(
    container.inactivityTimeouts.at(-1),
    DEFAULT_IDLE_SLEEP_MS,
    "After consecutive null probe limit is reached, DO should fall back to idleSleepMs",
  );
  assert.equal(state.alarmAt, null, "After consecutive null probe limit is reached, alarm should stop rescheduling");
});

test("voice-worker/server.ts tracks speaker names, ignores other Discord bots, and auto-leaves on empty channel with reason='empty'", async () => {
  assert.equal(EMPTY_CALL_MS, 60_000, "Preserve the legacy 60-second grace period");
  const createdWorkers: FakeCallWorker[] = [];
  const emittedEvents: Array<{ type: string; session: string; guild: string; payload: any }> = [];

  const handle = createVoiceServer({
    internalSecret: "people-secret",
    host: "127.0.0.1",
    port: 0,
    emptyCallMs: 60,
    workerFactory: (settings) => {
      const w = new FakeCallWorker(settings);
      createdWorkers.push(w);
      return w;
    },
    onEvent: (event) => {
      emittedEvents.push(event);
    },
  });
  const { port } = await handle.listen();
  const base = `http://127.0.0.1:${port}`;
  const guild = "444555666777888999";
  const channel = "111222333444555000";
  const botUserId = "999888777666555000";
  const headers = { "content-type": "application/json", "x-internal-secret": "people-secret" };

  try {
    // 1) Start session seeded with initial human occupant (solo auto-join snapshot).
    const startRes = await fetch(`${base}/voice/v2/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "vc_people_1",
        app: "app_a",
        guild,
        botUserId,
        channelId: channel,
        occupants: [{ userId: "u_alice", channelId: channel, name: "Alice", bot: false }],
        occupantsComplete: true,
        settings: { speak: true, bargeIn: true, speakers: {}, ignore: ["u_manual_ignore"] },
      }),
    });
    assert.equal(startRes.status, 200);
    assert.deepEqual(createdWorkers[0]!.settings.speakers, { u_alice: "Alice" });
    assert.deepEqual(createdWorkers[0]!.settings.ignore, ["u_manual_ignore"]);

    // Connect the bot so empty-channel timer logic becomes active.
    const waitPromise = fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "vc_people_1",
        app: "app_a",
        guild,
        command: { op: "wait_connect", timeoutMs: 2_000 },
      }),
    });
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild,
        data: { guild_id: guild, channel_id: channel, user_id: botUserId, session_id: "disc_s_1" },
      }),
    });
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_SERVER_UPDATE",
        app: "app_a",
        guild,
        data: { guild_id: guild, endpoint: "us-east.discord.media:443", token: "tok_1" },
      }),
    });
    assert.equal((await waitPromise).status, 200);

    // 2) Another Discord bot joins the channel -> pushed to CallWorker `people.ignore`, NOT `speakers`!
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild,
        data: {
          guild_id: guild,
          channel_id: channel,
          user_id: "u_other_bot",
          member: { nick: "MusicBot", user: { id: "u_other_bot", username: "musicbot", bot: true } },
        },
      }),
    });

    // 3) Second human joins with nick -> pushed to CallWorker `people.speakers`!
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild,
        data: {
          guild_id: guild,
          channel_id: channel,
          user_id: "u_bob",
          member: { nick: "Bobby [VIP]", user: { id: "u_bob", global_name: "Bob Global", username: "bob", bot: false } },
        },
      }),
    });

    const peopleCmds = createdWorkers[0]!.receivedCommands
      .filter((m) => m.command?.op === "people")
      .map((m) => m.command);
    assert.ok(peopleCmds.length >= 2, "VOICE_STATE_UPDATE for non-bot and bot users must push op:'people'");
    const latestPeople = peopleCmds.at(-1)!;
    assert.deepEqual(latestPeople.speakers, { u_alice: "Alice", u_bob: "Bobby VIP" });
    assert.ok(latestPeople.ignore.includes("u_manual_ignore"));
    assert.ok(latestPeople.ignore.includes("u_other_bot"), "Other Discord bots must be added to ignore list");

    // 4) Both humans leave (leaving only the bot + u_other_bot) -> empty timer arms; Bob rejoins within 30ms -> timer cancels!
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild,
        data: { guild_id: guild, channel_id: null, user_id: "u_alice" },
      }),
    });
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild,
        data: { guild_id: guild, channel_id: null, user_id: "u_bob" },
      }),
    });
    await new Promise((r) => setTimeout(r, 25));
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild,
        data: {
          guild_id: guild,
          channel_id: channel,
          user_id: "u_bob",
          member: { user: { id: "u_bob", global_name: "Bob Rejoined", username: "bob", bot: false } },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(handle.activeCalls(), 1, "Human rejoining within EMPTY_CALL_MS must cancel auto-leave timer");

    // 5) Bob leaves again and nobody rejoins -> auto-leaves after emptyCallMs with reason='empty' (even though u_other_bot is still there!)
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild,
        data: { guild_id: guild, channel_id: null, user_id: "u_bob" },
      }),
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(handle.activeCalls(), 0, "Empty channel (0 humans) must auto-leave after EMPTY_CALL_MS");
    const lost = emittedEvents.find((e) => e.type === "lost");
    assert.ok(lost, "Empty channel auto-leave must emit lost event");
    assert.equal(lost.payload.reason, "empty");
  } finally {
    await handle.close();
  }
});

test("voice-worker/server.ts never falsely disconnects on partial occupant lists (occupantsComplete: false/omitted), and only disconnects once all humans leave a complete snapshot", async (t) => {
  const logLines: string[] = [];
  t.mock.method(console, "log", (line: string) => { logLines.push(line); });
  const skippedChecks = () => logLines
    .filter((line) => line.includes('"voice_v2_empty_check_skipped"'))
    .map((line) => JSON.parse(line));
  const createdWorkers: FakeCallWorker[] = [];
  const emittedEvents: Array<{ type: string; session: string; payload: any }> = [];
  const handle = createVoiceServer({
    internalSecret: "occ-secret",
    host: "127.0.0.1",
    port: 0,
    emptyCallMs: 60,
    workerFactory: (settings) => {
      const w = new FakeCallWorker(settings);
      createdWorkers.push(w);
      return w;
    },
    onEvent: (event) => {
      emittedEvents.push(event);
    },
  });
  const { port } = await handle.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "content-type": "application/json", "x-internal-secret": "occ-secret" };
  const botUserId = "999888777666555001";

  const connectSession = async (session: string, app: string, guild: string, channel: string) => {
    const waitPromise = fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session, app, guild, command: { op: "wait_connect", timeoutMs: 2_000 } }),
    });
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app,
        guild,
        data: { guild_id: guild, channel_id: channel, user_id: botUserId, session_id: `disc_${session}` },
      }),
    });
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_SERVER_UPDATE",
        app,
        guild,
        data: { guild_id: guild, endpoint: "us-east.discord.media:443", token: `tok_${session}` },
      }),
    });
    assert.equal((await waitPromise).status, 200);
  };

  try {
    // (a) Partial occupant list (`occupantsComplete: false`): Bob triggers auto-join while Alice is unseen.
    //     When Bob leaves, the call MUST stay alive past emptyCallMs while still tracking speakers/bots!
    const guildPartial = "444555666777888001";
    const channelPartial = "111222333444555001";
    const startPartial = await fetch(`${base}/voice/v2/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "vc_partial_1",
        app: "app_a",
        guild: guildPartial,
        botUserId,
        channelId: channelPartial,
        occupants: [{ userId: "u_bob", channelId: channelPartial, name: "Bob", bot: false }],
        occupantsComplete: false,
        settings: { speak: true, bargeIn: true, speakers: { u_bob: "Bob" }, ignore: [] },
      }),
    });
    assert.equal(startPartial.status, 200);
    assert.deepEqual(skippedChecks(), [], "an unconnected call must not log a skipped empty check");
    await connectSession("vc_partial_1", "app_a", guildPartial, channelPartial);
    const expectedSkip = {
      type: "voice_v2_empty_check_skipped",
      session: "vc_partial_1",
      guild: guildPartial,
      snapshotComplete: false,
    };
    assert.deepEqual(skippedChecks(), [expectedSkip], "connection logs only the safe fields for the skipped check");

    // Another bot joins (still tracked in ignore) and Bob leaves.
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild: guildPartial,
        data: {
          guild_id: guildPartial,
          channel_id: channelPartial,
          user_id: "u_bot2",
          member: { user: { id: "u_bot2", username: "helperbot", bot: true } },
        },
      }),
    });
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild: guildPartial,
        data: { guild_id: guildPartial, channel_id: null, user_id: "u_bob" },
      }),
    });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(handle.activeCalls(), 1, "Partial occupant list (occupantsComplete: false) must never falsely disconnect after emptyCallMs");
    assert.equal(emittedEvents.filter((e) => e.type === "lost" && e.session === "vc_partial_1").length, 0);
    assert.deepEqual(skippedChecks(), [expectedSkip], "subsequent voice updates must not repeat the skipped check log");
    const partialPeople = createdWorkers[0]!.receivedCommands
      .filter((m) => m.command?.op === "people")
      .map((m) => m.command)
      .at(-1);
    assert.ok(partialPeople?.ignore?.includes("u_bot2"), "Partial mode must still track ignored bots from VOICE_STATE_UPDATE");

    // Clean up partial session before testing complete snapshot.
    await fetch(`${base}/voice/v2/sessions/vc_partial_1`, { method: "DELETE", headers });
    assert.equal(handle.activeCalls(), 0);

    // (b) Complete occupant snapshot (`[Alice, Bob]`, `occupantsComplete: true`):
    //     Bob leaving keeps the call alive past emptyCallMs; ONLY after Alice also leaves does it disconnect!
    const guildComplete = "444555666777888002";
    const channelComplete = "111222333444555002";
    const startComplete = await fetch(`${base}/voice/v2/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "vc_complete_1",
        app: "app_a",
        guild: guildComplete,
        botUserId,
        channelId: channelComplete,
        occupants: [
          { userId: "u_alice", channelId: channelComplete, name: "Alice", bot: false },
          { userId: "u_bob", channelId: channelComplete, name: "Bob", bot: false },
        ],
        occupantsComplete: true,
        settings: { speak: true, bargeIn: true, speakers: { u_alice: "Alice", u_bob: "Bob" }, ignore: [] },
      }),
    });
    assert.equal(startComplete.status, 200);
    await connectSession("vc_complete_1", "app_a", guildComplete, channelComplete);

    // Bob leaves -> Alice is still present, so call stays alive well past emptyCallMs.
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild: guildComplete,
        data: { guild_id: guildComplete, channel_id: null, user_id: "u_bob" },
      }),
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(handle.activeCalls(), 1, "Complete snapshot must stay alive while Alice remains after Bob leaves");
    assert.equal(emittedEvents.filter((e) => e.type === "lost" && e.session === "vc_complete_1").length, 0);

    // Now Alice leaves too -> emptyCallMs timer fires and disconnects cleanly!
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_a",
        guild: guildComplete,
        data: { guild_id: guildComplete, channel_id: null, user_id: "u_alice" },
      }),
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(handle.activeCalls(), 0, "Complete snapshot must disconnect after emptyCallMs once Alice also leaves");
    const completeLost = emittedEvents.find((e) => e.type === "lost" && e.session === "vc_complete_1");
    assert.ok(completeLost);
    assert.equal(completeLost.payload.reason, "empty");
    assert.deepEqual(skippedChecks(), [expectedSkip], "a complete snapshot must not produce a skipped check log");
  } finally {
    await handle.close();
  }
});

test("voice-worker/server.ts blocks cross-app gateway hijack when app is specified, while preserving guild-only lookup when app is omitted", async () => {
  const createdWorkers: FakeCallWorker[] = [];
  const handle = createVoiceServer({
    internalSecret: "iso-secret",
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
  const guild = "777888999000111222";
  const channel = "333444555666777888";
  const headers = { "content-type": "application/json", "x-internal-secret": "iso-secret" };

  try {
    // Start active call for app_A in guild.
    await fetch(`${base}/voice/v2/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "vc_app_a",
        app: "app_A",
        guild,
        botUserId: "bot_A",
        channelId: channel,
        settings: { speak: true, bargeIn: true, speakers: {}, ignore: [] },
      }),
    });

    // Gateway event for app_B in the SAME guild must be ignored, NOT routed to app_A!
    const hijackRes = await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_SERVER_UPDATE",
        app: "app_B",
        guild,
        data: { guild_id: guild, endpoint: "evil.discord.media:443", token: "hijacked_token" },
      }),
    });
    assert.equal(hijackRes.status, 200);
    assert.deepEqual(await hijackRes.json(), { ok: true, ignored: true });

    // Kick attempt from app_B must NOT affect app_A!
    const kickHijackRes = await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_B",
        guild,
        data: { guild_id: guild, channel_id: null, user_id: "bot_A" },
      }),
    });
    assert.equal(kickHijackRes.status, 200);
    assert.deepEqual(await kickHijackRes.json(), { ok: true, ignored: true });
    assert.equal(handle.activeCalls(), 1, "Cross-app event must never close another app's call");

    // Event with NO app still resolves by guild for backward compatibility.
    const noAppRes = await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        guild,
        data: { guild_id: guild, channel_id: channel, user_id: "u_human", member: { user: { id: "u_human", username: "Sam", bot: false } } },
      }),
    });
    assert.equal(noAppRes.status, 200);
    assert.deepEqual(await noAppRes.json(), { ok: true, delivered: true });
  } finally {
    await handle.close();
  }
});

test("voice-worker/server.ts guards downloadSource against SSRF across schemes, private/metadata IPs, and redirect hops", async () => {
  // 1) Direct CIDR / IP blocklist coverage
  for (const blocked of [
    "169.254.169.254",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "127.0.0.1",
    "0.0.0.0",
    "100.64.0.1",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "::ffff:169.254.169.254",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.5",
  ]) {
    assert.ok(isBlockedVoiceSourceIp(blocked), `${blocked} must be blocked`);
  }
  for (const allowed of ["93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946"]) {
    assert.equal(isBlockedVoiceSourceIp(allowed), undefined, `${allowed} must be allowed`);
  }

  // 2) Scheme & credential checks
  for (const badUrl of [
    "http://cdn.example.com/sound.mp3",
    "file:///etc/passwd",
    "ftp://cdn.example.com/sound.mp3",
    "gopher://127.0.0.1:6379/_INFO",
    "https://user:pass@cdn.example.com/sound.mp3",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/secret",
  ]) {
    await assert.rejects(() => validateVoiceSourceUrl(badUrl));
  }

  // 3) End-to-end `source` download via CallWorker: blocks redirect to metadata/private IP, allows public redirect chain.
  const fetchedUrls: string[] = [];
  const createdWorkers: FakeCallWorker[] = [];
  const handle = createVoiceServer({
    internalSecret: "ssrf-secret",
    host: "127.0.0.1",
    port: 0,
    workerFactory: (settings) => {
      const w = new FakeCallWorker(settings);
      createdWorkers.push(w);
      return w;
    },
    resolveHost: async (hostname) => {
      if (hostname === "public.example.com" || hostname === "cdn.example.com") {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      if (hostname === "internal.corp") {
        return [{ address: "10.0.0.42", family: 4 }];
      }
      return [{ address: "169.254.169.254", family: 4 }];
    },
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === "https://public.example.com/redirect-metadata") {
        return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data" } });
      }
      if (url === "https://public.example.com/redirect-private-dns") {
        return new Response(null, { status: 302, headers: { location: "https://internal.corp/secret.mp3" } });
      }
      if (url === "https://public.example.com/redirect-ok") {
        return new Response(null, { status: 302, headers: { location: "https://cdn.example.com/audio.mp3" } });
      }
      if (url === "https://cdn.example.com/audio.mp3") {
        return new Response(Uint8Array.from([1, 2, 3, 4]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch,
  });

  const { port } = await handle.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    await fetch(`${base}/voice/v2/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "ssrf-secret" },
      body: JSON.stringify({
        session: "vc_ssrf_1",
        app: "a1",
        guild: "g_ssrf",
        settings: { speak: true, bargeIn: true, speakers: {}, ignore: [] },
      }),
    });
    const fakeWorker = createdWorkers[0]!;

    const requestSource = (id: number, url: string) =>
      new Promise<{ bytes?: Uint8Array; error?: string }>((resolve) => {
        const origPost = fakeWorker.postMessage.bind(fakeWorker);
        fakeWorker.postMessage = (msg: any) => {
          origPost(msg);
          if (msg && msg.source === id) {
            fakeWorker.postMessage = origPost;
            resolve(msg);
          }
        };
        fakeWorker.emit("message", { type: "source", id, url });
      });

    // Direct metadata IP blocked BEFORE fetch is called
    const directMeta = await requestSource(1, "https://169.254.169.254/latest/meta-data");
    assert.ok(directMeta.error, "Direct metadata IP must fail");
    assert.equal(fetchedUrls.length, 0, "Blocked IP must never reach fetchImpl");

    // Redirect from public host -> 169.254.169.254 blocked on hop 2
    const redirMeta = await requestSource(2, "https://public.example.com/redirect-metadata");
    assert.ok(redirMeta.error, "Redirect to metadata IP must fail");
    assert.ok(!fetchedUrls.some((u) => u.includes("169.254.169.254")));

    // Redirect from public host -> private DNS host blocked on hop 2
    const redirDns = await requestSource(3, "https://public.example.com/redirect-private-dns");
    assert.ok(redirDns.error, "Redirect to private-IP hostname must fail");
    assert.ok(!fetchedUrls.some((u) => u.includes("internal.corp")));

    // Valid public redirect -> public CDN succeeds
    const valid = await requestSource(4, "https://public.example.com/redirect-ok");
    assert.equal(valid.error, undefined);
    assert.deepEqual([...(valid.bytes ?? [])], [1, 2, 3, 4]);
  } finally {
    await handle.close();
  }
});

test("voice-worker/server.ts sync_occupants reconciles mid-autojoin users while preserving live gateway events", async () => {
  const createdWorkers: FakeCallWorker[] = [];
  const emittedEvents: Array<{ type: string; session: string; payload: any }> = [];
  const handle = createVoiceServer({
    internalSecret: "sync-secret",
    host: "127.0.0.1",
    port: 0,
    emptyCallMs: 50,
    workerFactory: (settings) => {
      const w = new FakeCallWorker(settings);
      createdWorkers.push(w);
      return w;
    },
    onEvent: (event) => {
      emittedEvents.push(event);
    },
  });
  const { port } = await handle.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "content-type": "application/json", "x-internal-secret": "sync-secret" };
  const guild = "444555666777888099";
  const channel = "111222333444555099";
  const botUserId = "999888777666555099";

  try {
    // 1. Start session with only Alice (pre-insert snapshot) and occupantsComplete: false.
    const startRes = await fetch(`${base}/voice/v2/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "vc_sync_1",
        app: "app_sync",
        guild,
        botUserId,
        channelId: channel,
        occupants: [{ userId: "u_alice", channelId: channel, name: "Alice", bot: false }],
        occupantsComplete: false,
        settings: { speak: true, bargeIn: true, speakers: { u_alice: "Alice" }, ignore: [] },
      }),
    });
    assert.equal(startRes.status, 200);

    // 2. Before sync_occupants arrives, Dave joins and Eve leaves via live VOICE_STATE_UPDATE.
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_sync",
        guild,
        data: {
          guild_id: guild,
          channel_id: channel,
          user_id: "u_dave",
          member: { nick: "Dave", user: { id: "u_dave", username: "dave", bot: false } },
        },
      }),
    });
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_sync",
        guild,
        data: { guild_id: guild, channel_id: null, user_id: "u_eve" },
      }),
    });

    // 3. Reconcile post-insert snapshot [Alice, Bob, Eve] (Bob joined during autojoin awaits; Eve left after snapshot).
    const syncRes = await fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "vc_sync_1",
        app: "app_sync",
        guild,
        command: {
          op: "sync_occupants",
          occupants: [
            { userId: "u_alice", channelId: channel, name: "Alice", bot: false },
            { userId: "u_bob", channelId: channel, name: "Bob", bot: false },
            { userId: "u_eve", channelId: channel, name: "Eve", bot: false },
          ],
          occupantsComplete: true,
        },
      }),
    });
    assert.equal(syncRes.status, 200);

    // Connect session.
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_sync",
        guild,
        data: { guild_id: guild, channel_id: channel, user_id: botUserId, session_id: "sess_sync" },
      }),
    });
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_SERVER_UPDATE",
        app: "app_sync",
        guild,
        data: { guild_id: guild, endpoint: "voice.discord.media:443", token: "tok_sync" },
      }),
    });
    const waitRes = await fetch(`${base}/voice/v2/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session: "vc_sync_1", app: "app_sync", guild, command: { op: "wait_connect", timeoutMs: 2000 } }),
    });
    assert.equal(waitRes.status, 200);

    // Verify Eve was NOT resurrected, and Alice + Bob + Dave are tracked!
    const lastPeople = createdWorkers[0]!.receivedCommands
      .filter((m) => m.command?.op === "people")
      .map((m) => m.command.speakers)
      .at(-1);
    assert.deepEqual(lastPeople, { u_alice: "Alice", u_bob: "Bob", u_dave: "Dave" });

    // 4. Alice leaves -> Bob and Dave still remain, so call MUST stay alive past emptyCallMs!
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_sync",
        guild,
        data: { guild_id: guild, channel_id: null, user_id: "u_alice" },
      }),
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(handle.activeCalls(), 1, "call must stay alive while Bob and Dave remain");

    // 5. Bob leaves -> Dave still remains!
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_sync",
        guild,
        data: { guild_id: guild, channel_id: null, user_id: "u_bob" },
      }),
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(handle.activeCalls(), 1, "call must stay alive while live-joined Dave remains");

    // 6. Dave leaves -> now empty, disconnects cleanly after emptyCallMs!
    await fetch(`${base}/voice/v2/gateway-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "VOICE_STATE_UPDATE",
        app: "app_sync",
        guild,
        data: { guild_id: guild, channel_id: null, user_id: "u_dave" },
      }),
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(handle.activeCalls(), 0, "call must disconnect once Alice, Bob, and Dave have all left");
    assert.ok(emittedEvents.some((e) => e.type === "lost" && e.session === "vc_sync_1" && e.payload.reason === "empty"));
  } finally {
    await handle.close();
  }
});

test("VoiceContainerDO does not delete keepalive alarm or clobber activeKeepaliveMs when gateway-event races with startSession", async () => {
  const activeCallsRef = { value: 0 };
  let releaseGatewayProbe!: () => void;
  const gatewayProbeHeld = new Promise<void>((resolve) => { releaseGatewayProbe = resolve; });
  let gatewayProbeStarted!: () => void;
  const gatewayProbeEntered = new Promise<void>((resolve) => { gatewayProbeStarted = resolve; });
  let probeCall = 0;

  const container = new FakeContainer({
    activeCallsRef,
    onForward: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/voice/v2/sessions") {
        activeCallsRef.value = 1;
        return new Response(JSON.stringify({ ok: true, activeCalls: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    onHealthProbe: async () => {
      probeCall++;
      // Probe 1 is container boot readiness during startAndWait().
      // Probe 2 is from the racing /voice/v2/gateway-event: hold it returning stale activeCalls: 0
      // until after /voice/v2/sessions finishes with activeCalls: 1!
      if (probeCall === 2) {
        gatewayProbeStarted();
        await gatewayProbeHeld;
        return new Response(JSON.stringify({ ok: true, activeCalls: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, activeCalls: activeCallsRef.value }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  container.running = true; // Container is warm from a recently ended call.
  const state = new FakeDurableObjectState(container);
  const doInstance = new VoiceContainerDO(state, {
    VOICE_CONTAINER: createMockNamespace().namespace,
    INTERNAL_SECRET: "race-secret",
  });

  const headers = {
    "content-type": "application/json",
    "x-internal-secret": "race-secret",
    "x-cf-voice-guild-id": "555444333222111000",
  };

  // Start gateway-event first; its health probe stalls while activeCalls was 0.
  const gwPromise = doInstance.fetch(
    new Request("https://voice.example.com/voice/v2/gateway-event", {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "VOICE_STATE_UPDATE", app: "1", guild: "555444333222111000", data: {} }),
    }),
  );
  await gatewayProbeEntered;

  // Concurrent startSession starts a live call, sets 3m keepalive and 60s alarm.
  const startRes = await doInstance.fetch(
    new Request("https://voice.example.com/voice/v2/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ session: "vc_race", app: "1", guild: "555444333222111000" }),
    }),
  );
  assert.equal(startRes.status, 200);
  assert.equal(container.inactivityTimeouts.at(-1), DEFAULT_ACTIVE_KEEPALIVE_MS);
  const alarmAfterStart = state.alarmAt;
  assert.ok(alarmAfterStart !== null, "startSession must arm keepalive alarm");

  // Release the stale gateway-event probe (activeCalls: 0): it must NOT delete the alarm or shrink timeout!
  releaseGatewayProbe();
  const gwRes = await gwPromise;
  assert.equal(gwRes.status, 200);
  assert.equal(state.alarmAt, alarmAfterStart, "stale gateway-event probe must not delete active call alarm");
  assert.equal(
    container.inactivityTimeouts.at(-1),
    DEFAULT_ACTIVE_KEEPALIVE_MS,
    "stale gateway-event probe must not downgrade activeKeepaliveMs to idleSleepMs",
  );
});

test("Voice Worker returns HTTP 400 (not 500) on malformed percent-encoding in /voice/v2/guilds/:guildId", async () => {
  const { namespace } = createMockNamespace();
  const res = await voiceWorkerModule.default.fetch(
    new Request("https://voice.example.com/voice/v2/guilds/%E0%A4%A/rpc", {
      method: "POST",
      headers: { "x-internal-secret": "route-secret" },
    }),
    { VOICE_CONTAINER: namespace, INTERNAL_SECRET: "route-secret" },
  );
  assert.equal(res.status, 400);
});

test("VoiceContainerDO notifies callbackUrl once with lost on container crash for tracked active sessions (after identify re-key), and not after clean idle", async (t) => {
  const callbacks: Array<{ url: string; secret: string | null; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    callbacks.push({
      url: String(input),
      secret: headers.get("x-internal-secret"),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  t.mock.method(console, "error", () => {});

  const activeCallsRef = { value: 1 };
  const container = new FakeContainer({ activeCallsRef });
  const state = new FakeDurableObjectState(container);
  const doInstance = new VoiceContainerDO(state, {
    VOICE_CONTAINER: createMockNamespace().namespace,
    INTERNAL_SECRET: "crash-secret",
  });
  const headers = {
    "content-type": "application/json",
    "x-internal-secret": "crash-secret",
    "x-cf-voice-guild-id": "888777666555444333",
  };

  await doInstance.fetch(
    new Request("https://voice.example.com/voice/v2/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "pending_crash_1",
        app: "app_1",
        guild: "888777666555444333",
        callbackUrl: "https://bots.camelai.com/_internal/voice/callback",
      }),
    }),
  );
  // Identify re-keys pending_crash_1 -> vc_crash_1.
  await doInstance.fetch(
    new Request("https://voice.example.com/voice/v2/rpc", {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "pending_crash_1",
        app: "app_1",
        guild: "888777666555444333",
        command: { op: "identify", session: "vc_crash_1" },
      }),
    }),
  );

  // Crash container while active: monitor() rejects -> sends exactly one lost callback for vc_crash_1.
  container.simulateCrash(new Error("SIGKILL OOM"));
  await Promise.allSettled(state.waitUntilPromises);
  // Drain any nested waitUntil scheduled by handleSettle.
  await Promise.allSettled(state.waitUntilPromises);

  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0]!.url, "https://bots.camelai.com/_internal/voice/callback");
  assert.equal(callbacks[0]!.secret, "crash-secret");
  assert.deepEqual(callbacks[0]!.body, {
    type: "lost",
    session: "vc_crash_1",
    app: "app_1",
    guild: "888777666555444333",
    payload: { reason: "container_crashed" },
  });

  // Start a second session, end it cleanly (activeCalls -> 0), then exit container -> zero spurious lost callbacks.
  activeCallsRef.value = 1;
  await doInstance.fetch(
    new Request("https://voice.example.com/voice/v2/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "vc_clean_2",
        app: "app_1",
        guild: "888777666555444333",
        callbackUrl: "https://bots.camelai.com/_internal/voice/callback",
      }),
    }),
  );
  activeCallsRef.value = 0;
  await doInstance.alarm();
  container.simulateExit();
  await Promise.allSettled(state.waitUntilPromises);
  await Promise.allSettled(state.waitUntilPromises);
  assert.equal(callbacks.length, 1, "clean idle exit must not emit a duplicate lost callback");
});
