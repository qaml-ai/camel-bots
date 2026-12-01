/**
 * Unified Cloudflare Workflow runner (`runGatewayWorkflow`) for BOTH shared Discord Gateway shards
 * (`shared-shard-i`) and BYO app buckets (`app-bucket-k`).
 *
 * Each Workflow instance loops through `step.do("gateway-cycle-N")` cycles (up to 48 cycles ≈ 16h,
 * or earlier if cumulative subrequests reach `MAX_SUBREQUESTS_BEFORE_ROLLOVER` so an instance never
 * exhausts its `limits.subrequests` budget):
 * - Opens a fresh control DO stub on every connect/reconnect attempt (never reusing a broken stub).
 * - Attaches all listeners BEFORE `ws.accept()`, sends `ready { bootstrapped }`, and handles
 *   `reattached` on mid-deploy DO restarts without triggering a Postgres thundering herd.
 * - Holds 1 (shared shard) or ~40 (BYO bucket) outbound Discord WebSockets via `GatewayBucketEngine`
 *   for ~20 min ±10% (max 22 min, comfortably below Cloudflare's 30-min `step.do` timeout).
 * - Closes Discord sockets cleanly with `4000`, drains in-flight dispatches/reports, awaits
 *   `POST /checkpoint` on `GatewayControlDO` BEFORE closing the control socket (eliminating WS close
 *   races), and always resolves `cycleDone` inside `try/finally`.
 * - Rolls over cleanly via idempotent `continue-as-new` (`POST /rollover`).
 */

import {
  CONTROL_SUPERSEDED_CLOSE,
  DEFAULT_GATEWAY_STEP_HOLD_MS,
  createAppStatusReporter,
  createDispatchForwarder,
  createStatusReporter,
  decodeWsData,
  type FetcherLike,
  type Presence,
  type WebSocketFactory,
  type WebSocketLike,
} from "./gateway-protocol.ts";
import {
  GatewayBucketEngine,
  type GatewayBucketCheckpoint,
  type GatewayConnectionSpec,
} from "./gateway-engine.ts";
import type {
  ControlMessageFromWorkflow,
  ControlMessageToWorkflow,
  GatewayWorkflowParams,
} from "./gateway-control-do.ts";

/** Default steps per Workflow instance (~16 hours at 20 min/step): tiny state + daily deploy pickup. */
export const DEFAULT_WORKFLOW_MAX_CYCLES = 48;
/** Minimum hold ms floor so misconfigured env vars cannot spin tight step loops. */
const MIN_STEP_HOLD_MS = 1_000;
/** Hard hold ms ceiling so a step with +10% jitter never approaches Cloudflare's 30-minute step timeout. */
const MAX_STEP_HOLD_MS = 25 * 60_000;
/** Roll over proactively via continue-as-new before approaching `limits.subrequests` (1,000,000). */
export const MAX_SUBREQUESTS_BEFORE_ROLLOVER = 750_000;
/** Timeout waiting for initial `bootstrap` payload from `GatewayControlDO` after opening control WS. */
const BOOTSTRAP_TIMEOUT_MS = 15_000;

export interface WorkflowStepConfigLike {
  retries?: {
    limit: number;
    delay: string | number;
    backoff?: "constant" | "linear" | "exponential";
  };
  timeout?: string | number;
}

export interface WorkflowStepLike {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(name: string, config: WorkflowStepConfigLike, callback: () => Promise<T>): Promise<T>;
}

export interface DurableObjectNamespaceLikeForControl {
  idFromName(name: string): unknown;
  get(id: unknown): FetcherLike;
}

export interface GatewayWorkflowEnv {
  GATEWAY_CONTROL?: DurableObjectNamespaceLikeForControl;
  DISPATCH_SERVICE?: FetcherLike;
  INTERNAL_SECRET?: string;
  WORKER_ORIGIN?: string;
  DISPATCH_URL?: string;
  APP_STATUS_URL?: string;
  GATEWAY_STEP_HOLD_MS?: string;
  GATEWAY_MAX_CYCLES?: string;
  [key: string]: unknown;
}

export interface GatewayCycleResult {
  action: "continue" | "stop";
  reason: string;
  cycle: number;
  connectedCount?: number;
  totalConnections?: number;
  subrequestsUsed: number;
  rotatedAt: number;
}

export interface GatewayWorkflowRunResult {
  bucketName: string;
  workflowGeneration: number;
  cyclesCompleted: number;
  totalSubrequests: number;
  outcome: "stopped" | "fatal" | "superseded" | "rolled_over";
  nextWorkflowId?: string | null;
}

export interface GatewayWorkflowRunnerOptions {
  /** Overrides `GATEWAY_STEP_HOLD_MS` env var (for deterministic tests). */
  stepHoldMs?: number;
  /** Overrides `GATEWAY_MAX_CYCLES` env var (for deterministic tests). */
  maxCycles?: number;
  /** Overrides rollover subrequest threshold (for deterministic tests). */
  maxSubrequestsBeforeRollover?: number;
  /** Disable ±10% step-hold jitter, control reconnect jitter, and Discord heartbeat jitter (for tests). */
  jitter?: boolean;
  watchdogIntervalMs?: number;
  checkpointIntervalMs?: number;
  now?: () => number;
  createDiscordWebSocket?: WebSocketFactory;
  /** Opens a client WebSocket to `GatewayControlDO`'s `/ws/control` endpoint. */
  openControlWebSocket?: (stub: FetcherLike, url: string, headers: Record<string, string>) => Promise<{
    status: number;
    ws: WebSocketLike | null;
  }>;
  fetchImpl?: typeof fetch;
}

async function defaultOpenControlWebSocket(
  stub: FetcherLike,
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; ws: WebSocketLike | null }> {
  const res = await stub.fetch(url, {
    method: "GET",
    headers: {
      ...headers,
      Upgrade: "websocket",
    },
  });
  const ws = (res as Response & { webSocket?: WebSocketLike | null }).webSocket ?? null;
  if (res.status !== 101 || !ws) {
    await res.arrayBuffer().catch(() => {});
    return { status: res.status, ws: null };
  }
  return { status: 101, ws };
}

function parseEnvPositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

function computeHoldMs(baseMs: number, jitter: boolean): number {
  const clamped = Math.min(MAX_STEP_HOLD_MS, Math.max(MIN_STEP_HOLD_MS, baseMs));
  if (!jitter || clamped <= MIN_STEP_HOLD_MS) return clamped;
  const factor = 0.9 + Math.random() * 0.2;
  return Math.min(MAX_STEP_HOLD_MS, Math.max(MIN_STEP_HOLD_MS, Math.floor(clamped * factor)));
}

export async function runGatewayWorkflow(
  event: { instanceId: string; payload: GatewayWorkflowParams },
  step: WorkflowStepLike,
  env: GatewayWorkflowEnv,
  options?: GatewayWorkflowRunnerOptions,
): Promise<GatewayWorkflowRunResult> {
  const params = event.payload;
  const maxCycles =
    options?.maxCycles ?? parseEnvPositiveInt(env.GATEWAY_MAX_CYCLES, DEFAULT_WORKFLOW_MAX_CYCLES, 1, 2_000);
  const baseHoldMs =
    options?.stepHoldMs ??
    parseEnvPositiveInt(env.GATEWAY_STEP_HOLD_MS, DEFAULT_GATEWAY_STEP_HOLD_MS, MIN_STEP_HOLD_MS, MAX_STEP_HOLD_MS);
  const maxSubrequests = options?.maxSubrequestsBeforeRollover ?? MAX_SUBREQUESTS_BEFORE_ROLLOVER;
  const jitter = options?.jitter ?? true;
  const now = options?.now ?? (() => Date.now());

  let cyclesCompleted = 0;
  let totalSubrequests = 0;

  for (let cycle = 0; cycle < maxCycles; cycle++) {
    const result = await step.do<GatewayCycleResult>(
      `gateway-cycle-${cycle}`,
      {
        retries: { limit: 10, delay: "2 seconds", backoff: "exponential" },
        timeout: "30 minutes",
      },
      async () =>
        runSingleGatewayCycle({
          instanceId: event.instanceId,
          params,
          cycle,
          holdMs: computeHoldMs(baseHoldMs, jitter),
          env,
          options,
          now,
        }),
    );

    cyclesCompleted++;
    totalSubrequests += result.subrequestsUsed ?? 0;

    if (result.action === "stop") {
      const outcome =
        result.reason === "fatal"
          ? "fatal"
          : result.reason === "superseded"
            ? "superseded"
            : "stopped";
      return {
        bucketName: params.bucketName,
        workflowGeneration: params.workflowGeneration,
        cyclesCompleted,
        totalSubrequests,
        outcome,
      };
    }

    if (totalSubrequests >= maxSubrequests) {
      break;
    }
  }

  // Reached maxCycles or subrequest rollover threshold -> hand off via idempotent continue-as-new.
  const rollover = await step.do<{ ok: boolean; nextWorkflowId?: string | null; reason?: string }>(
    "continue-as-new",
    {
      retries: { limit: 5, delay: "2 seconds", backoff: "exponential" },
      timeout: "30 seconds",
    },
    async () => {
      if (!env.GATEWAY_CONTROL) {
        return { ok: false, reason: "no_control_binding" };
      }
      const stub = env.GATEWAY_CONTROL.get(env.GATEWAY_CONTROL.idFromName(params.bucketName));
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
      const res = await stub.fetch("https://control.internal/rollover", {
        method: "POST",
        headers,
        body: JSON.stringify({
          workflowGeneration: params.workflowGeneration,
          workflowId: event.instanceId,
        }),
      });
      if (res.status === 409) {
        await res.arrayBuffer().catch(() => {});
        return { ok: false, reason: "superseded" };
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`GatewayControlDO /rollover failed (${res.status}): ${text.slice(0, 200)}`);
      }
      const data = (await res.json().catch(() => ({}))) as { nextWorkflowId?: string | null };
      return { ok: true, nextWorkflowId: data.nextWorkflowId ?? null };
    },
  );

  return {
    bucketName: params.bucketName,
    workflowGeneration: params.workflowGeneration,
    cyclesCompleted,
    totalSubrequests,
    outcome: rollover.ok ? "rolled_over" : "superseded",
    nextWorkflowId: rollover.nextWorkflowId ?? null,
  };
}

async function runSingleGatewayCycle(ctx: {
  instanceId: string;
  params: GatewayWorkflowParams;
  cycle: number;
  holdMs: number;
  env: GatewayWorkflowEnv;
  options?: GatewayWorkflowRunnerOptions;
  now: () => number;
}): Promise<GatewayCycleResult> {
  const { instanceId, params, cycle, holdMs, env, options, now } = ctx;
  if (!env.GATEWAY_CONTROL) {
    throw new Error("GATEWAY_CONTROL binding is missing");
  }

  // Acquire a fresh DO stub on every connect/HTTP call so a transport error never permanently wedges retries.
  const getControlStub = (): FetcherLike =>
    env.GATEWAY_CONTROL!.get(env.GATEWAY_CONTROL!.idFromName(params.bucketName));

  const openControlWs = options?.openControlWebSocket ?? defaultOpenControlWebSocket;
  const authHeaders: Record<string, string> = {};
  if (env.INTERNAL_SECRET) authHeaders["x-internal-secret"] = env.INTERNAL_SECRET;

  let subrequestsUsed = 0;
  const rawDispatchForwarder = createDispatchForwarder(env, options?.fetchImpl);
  const rawSharedStatusReporter = createStatusReporter(env, options?.fetchImpl);
  const rawAppStatusReporter = createAppStatusReporter(env, options?.fetchImpl);

  const dispatchForwarder = async (envelope: Parameters<typeof rawDispatchForwarder>[0]) => {
    subrequestsUsed++;
    return rawDispatchForwarder(envelope);
  };
  const sharedStatusReporter = async (ev: Parameters<typeof rawSharedStatusReporter>[0]) => {
    subrequestsUsed++;
    return rawSharedStatusReporter(ev);
  };
  const appStatusReporter = async (payload: Record<string, unknown>) => {
    subrequestsUsed++;
    return rawAppStatusReporter(payload);
  };

  let activeControlWs: WebSocketLike | null = null;
  let cycleEnded = false;
  let controlReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let fatalCheckTimer: ReturnType<typeof setInterval> | null = null;
  let resolveCycle!: (result: GatewayCycleResult) => void;
  const cycleDone = new Promise<GatewayCycleResult>((resolve) => {
    resolveCycle = resolve;
  });

  const sendToControl = (msg: ControlMessageFromWorkflow): boolean => {
    if (!activeControlWs) return false;
    try {
      activeControlWs.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  };

  const postFinalCheckpoint = async (checkpoint: GatewayBucketCheckpoint): Promise<void> => {
    subrequestsUsed++;
    const stub = getControlStub();
    const res = await stub.fetch("https://control.internal/checkpoint", {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        workflowGeneration: params.workflowGeneration,
        checkpoint,
      }),
    });
    await res.arrayBuffer().catch(() => {});
  };

  const engine = new GatewayBucketEngine({
    bucketName: params.bucketName,
    kind: params.kind,
    bucketIndex: params.kind === "shared" ? (params.shardId ?? 0) : (params.bucketIndex ?? 0),
    bucketCount: params.kind === "shared" ? (params.totalShards ?? 1) : (params.bucketCount ?? 1),
    watchdogIntervalMs: options?.watchdogIntervalMs,
    checkpointIntervalMs: options?.checkpointIntervalMs,
    jitter: options?.jitter ?? true,
    now,
    createWebSocket: options?.createDiscordWebSocket,
    onDispatch: dispatchForwarder,
    onSharedStatus: sharedStatusReporter,
    onAppGatewayState: async (ev) => {
      await appStatusReporter({ event: "gateway", ...ev });
    },
    onAppNeedsToken: async (ev) => {
      await appStatusReporter({ event: "needs_token", ...ev });
    },
    onAppIntentRefused: async (ev) => {
      await appStatusReporter({ event: "intent_refused", ...ev });
    },
    onCheckpoint: (checkpoint: GatewayBucketCheckpoint) => {
      sendToControl({ kind: "checkpoint", checkpoint });
    },
  });

  const clearCycleTimers = () => {
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    if (controlReconnectTimer !== null) {
      clearTimeout(controlReconnectTimer);
      controlReconnectTimer = null;
    }
    if (fatalCheckTimer !== null) {
      clearInterval(fatalCheckTimer);
      fatalCheckTimer = null;
    }
  };

  const finishCycle = async (action: "continue" | "stop", reason: string, preserveSessions: boolean) => {
    if (cycleEnded) return;
    cycleEnded = true;
    clearCycleTimers();

    let checkpoint: GatewayBucketCheckpoint | null = null;
    try {
      checkpoint =
        action === "continue"
          ? await engine.rotateForNextStep()
          : await engine.stop({ preserveSessions, reason });

      // Await durable HTTP POST /checkpoint BEFORE closing WS and resolving step.do (zero close race!).
      try {
        await postFinalCheckpoint(checkpoint);
      } catch {
        // Fallback over WS if HTTP checkpoint fails transiently.
        sendToControl({ kind: "stopping", reason, checkpoint });
      }
    } catch {
      try {
        await engine.stop({ preserveSessions: false, reason: "finish_cycle_error" });
      } catch {}
    } finally {
      const ws = activeControlWs;
      activeControlWs = null;
      if (ws) {
        try {
          ws.close(1000, reason);
        } catch {}
      }
      const totalConnections = checkpoint ? Object.keys(checkpoint.connections).length : 0;
      const connectedCount = checkpoint
        ? Object.values(checkpoint.connections).filter((c) => c.state === "connected").length
        : 0;
      resolveCycle({
        action,
        reason,
        cycle,
        connectedCount,
        totalConnections,
        subrequestsUsed,
        rotatedAt: now(),
      });
    }
  };

  const handleControlRpc = async (msg: Extract<ControlMessageToWorkflow, { kind: "rpc" }>) => {
    try {
      switch (msg.method) {
        case "reconcile": {
          const payload = (msg.payload ?? {}) as {
            specs?: GatewayConnectionSpec[];
            unresolved?: string[];
            complete?: boolean;
            bucketIndex?: number;
            bucketCount?: number;
          };
          const res = await engine.reconcile(payload.specs ?? [], {
            unresolved: payload.unresolved,
            complete: payload.complete,
            bucketIndex: payload.bucketIndex,
            bucketCount: payload.bucketCount,
          });
          sendToControl({ kind: "reply", reqId: msg.reqId, ok: true, data: res });
          return;
        }
        case "command": {
          const payload = (msg.payload ?? {}) as { connId?: string; op?: number; d?: unknown };
          const res = engine.sendCommand(payload.connId ?? "", payload.op ?? -1, payload.d);
          sendToControl({ kind: "reply", reqId: msg.reqId, ok: true, data: res });
          return;
        }
        case "presence": {
          const payload = (msg.payload ?? {}) as { connId?: string; presence?: Presence | null };
          const res = engine.setPresence(payload.connId ?? "", payload.presence ?? null);
          sendToControl({ kind: "reply", reqId: msg.reqId, ok: true, data: res });
          return;
        }
        case "presence_read": {
          const payload = (msg.payload ?? {}) as { applicationId?: string; guild?: string; user?: string };
          const answer = await engine.readPresence(
            payload.applicationId ?? "",
            payload.guild ?? "",
            payload.user ?? "",
          );
          sendToControl({ kind: "reply", reqId: msg.reqId, ok: true, data: answer });
          return;
        }
        case "voice_occupants": {
          const payload = (msg.payload ?? {}) as { connId?: string; guild?: string; channel?: string };
          const res = engine.channelOccupants(payload.connId ?? "", payload.guild ?? "", payload.channel ?? "");
          sendToControl({ kind: "reply", reqId: msg.reqId, ok: true, data: res });
          return;
        }
        case "reconnect": {
          const payload = (msg.payload ?? {}) as { connId?: string; fresh?: boolean };
          const res = engine.reconnect(payload.connId ?? "", { fresh: payload.fresh === true });
          sendToControl({ kind: "reply", reqId: msg.reqId, ok: true, data: res });
          return;
        }
        case "status": {
          sendToControl({ kind: "reply", reqId: msg.reqId, ok: true, data: engine.status() });
          return;
        }
        case "stop": {
          sendToControl({ kind: "reply", reqId: msg.reqId, ok: true, data: { stopped: true } });
          await finishCycle("stop", "stopped", false);
          return;
        }
      }
    } catch (error) {
      sendToControl({
        kind: "reply",
        reqId: msg.reqId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  let bootstrapped = false;
  let resolveBootstrap!: () => void;
  let rejectBootstrap!: (err: Error) => void;
  const bootstrapReady = new Promise<void>((resolve, reject) => {
    resolveBootstrap = resolve;
    rejectBootstrap = reject;
  });

  const attachControlSocket = async (isInitial: boolean): Promise<"connected" | "superseded" | "retry"> => {
    subrequestsUsed++;
    const qs = new URLSearchParams({
      gen: String(params.workflowGeneration),
      wf: instanceId,
      cycle: String(cycle),
    });
    const opened = await openControlWs(
      getControlStub(),
      `https://control.internal/ws/control?${qs.toString()}`,
      authHeaders,
    );
    if (opened.status === 409) {
      return "superseded";
    }
    if (opened.status !== 101 || !opened.ws) {
      if (isInitial) {
        throw new Error(`Failed to open control WebSocket to ${params.bucketName} (HTTP ${opened.status})`);
      }
      return "retry";
    }

    const ws = opened.ws;
    activeControlWs = ws;

    // Attach all listeners BEFORE calling ws.accept?.() so zero frames are dropped.
    ws.addEventListener("message", (ev) => {
      if (activeControlWs !== ws || cycleEnded) return;
      let msg: ControlMessageToWorkflow;
      try {
        msg = JSON.parse(decodeWsData(ev.data)) as ControlMessageToWorkflow;
      } catch {
        return;
      }
      if (msg.kind === "bootstrap_error") {
        if (!bootstrapped) {
          rejectBootstrap(new Error(`GatewayControlDO bootstrap failed on ${params.bucketName}: ${msg.error}`));
        }
        return;
      }
      if (msg.kind === "reattached") {
        return;
      }
      if (msg.kind === "bootstrap") {
        if (!bootstrapped) {
          bootstrapped = true;
          engine.hydratePersisted(msg.persisted, msg.voiceSnapshots, msg.presenceSnapshots);
          void engine.reconcile(msg.specs, {
            unresolved: msg.unresolved,
            complete: msg.complete,
            bucketIndex: msg.meta.kind === "shared" ? msg.meta.shardId : msg.meta.bucketIndex,
            bucketCount: msg.meta.kind === "shared" ? msg.meta.totalShards : msg.meta.bucketCount,
          });
          engine.startWatchdog();
          resolveBootstrap();
        } else {
          // Control DO restarted mid-step and already has fresh specs cached: reconcile preserving unresolved apps.
          void engine.reconcile(msg.specs, {
            unresolved: msg.unresolved,
            complete: false,
            bucketIndex: msg.meta.kind === "shared" ? msg.meta.shardId : msg.meta.bucketIndex,
            bucketCount: msg.meta.kind === "shared" ? msg.meta.totalShards : msg.meta.bucketCount,
          });
        }
        return;
      }
      if (msg.kind === "rpc") {
        void handleControlRpc(msg);
      }
    });

    ws.addEventListener("close", (ev) => {
      if (activeControlWs === ws) activeControlWs = null;
      if (cycleEnded) return;
      if (ev.code === CONTROL_SUPERSEDED_CLOSE) {
        const isStopped = ev.reason === "stopped";
        if (!bootstrapped) resolveBootstrap();
        void finishCycle("stop", isStopped ? "stopped" : "superseded", !isStopped);
        return;
      }
      // Transient DO restart (e.g., wrangler deploy): keep Discord sockets 100% open & reconnect with jitter!
      const jitterMs = options?.jitter === false ? 500 : 500 + Math.floor(Math.random() * 3_000);
      scheduleControlReconnect(jitterMs);
    });

    ws.addEventListener("error", () => {
      // Close event handles reconnect.
    });

    if (typeof ws.accept === "function") {
      ws.accept();
    }

    sendToControl({ kind: "ready", gen: params.workflowGeneration, wfId: instanceId, cycle, bootstrapped });
    return "connected";
  };

  let reconnectAttempt = 0;
  const scheduleControlReconnect = (delayMs: number) => {
    if (cycleEnded || controlReconnectTimer !== null) return;
    controlReconnectTimer = setTimeout(() => {
      controlReconnectTimer = null;
      if (cycleEnded) return;
      void (async () => {
        try {
          const outcome = await attachControlSocket(false);
          if (outcome === "superseded") {
            await finishCycle("stop", "superseded", true);
            return;
          }
          if (outcome === "connected") {
            reconnectAttempt = 0;
            return;
          }
        } catch {}
        reconnectAttempt++;
        const base = Math.min(10_000, 500 * 2 ** Math.min(reconnectAttempt, 5));
        const jittered = options?.jitter === false ? base : base + Math.floor(Math.random() * 1_000);
        scheduleControlReconnect(jittered);
      })();
    }, delayMs);
    (controlReconnectTimer as unknown as { unref?: () => void }).unref?.();
  };

  const initial = await attachControlSocket(true);
  if (initial === "superseded") {
    return {
      action: "stop",
      reason: "superseded",
      cycle,
      subrequestsUsed,
      rotatedAt: now(),
    };
  }

  const bootstrapTimeout = setTimeout(() => {
    if (!bootstrapped && !cycleEnded) {
      rejectBootstrap(new Error(`Timed out waiting for GatewayControlDO bootstrap on ${params.bucketName}`));
    }
  }, BOOTSTRAP_TIMEOUT_MS);
  (bootstrapTimeout as unknown as { unref?: () => void }).unref?.();
  try {
    await bootstrapReady;
  } catch (error) {
    clearCycleTimers();
    const ws = activeControlWs as WebSocketLike | null;
    activeControlWs = null;
    try {
      ws?.close(1000, "bootstrap_failed");
    } catch {}
    throw error;
  } finally {
    clearTimeout(bootstrapTimeout);
  }

  if (cycleEnded) {
    return await cycleDone;
  }

  if (params.kind === "shared") {
    if (engine.isSharedFatal()) {
      await finishCycle("stop", "fatal", true);
      return await cycleDone;
    }
    fatalCheckTimer = setInterval(() => {
      if (!cycleEnded && engine.isSharedFatal()) {
        void finishCycle("stop", "fatal", true);
      }
    }, 5_000);
    (fatalCheckTimer as unknown as { unref?: () => void }).unref?.();
  }

  holdTimer = setTimeout(() => {
    holdTimer = null;
    void finishCycle("continue", "step_rotate", true);
  }, holdMs);
  (holdTimer as unknown as { unref?: () => void }).unref?.();

  return await cycleDone;
}
