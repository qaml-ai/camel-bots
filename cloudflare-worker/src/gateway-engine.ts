/**
 * Unified Discord Gateway connection engine for BOTH shared shards (`shared-shard-i`)
 * and BYO app buckets (`app-bucket-k`), designed to run inside `GatewayWorkflow` steps
 * and communicate with `GatewayControlDO` over a hibernated control WebSocket.
 *
 * One single code path handles:
 * - HELLO, jittered HEARTBEAT, HEARTBEAT_ACK, zombie detection, 15s handshake timeout
 * - OP 2 IDENTIFY (with durable 50/day rolling budget) and OP 6 RESUME (`resume_gateway_url`)
 * - OP 7 RECONNECT, OP 9 INVALID_SESSION, 4000/4004/4007/4009/4011/4014 close codes
 * - OP 3 presence (set, clear, 15m shared refresh, re-send on RESUMED, in-place BYO updates)
 * - OP 4 voice state commands + stateful `VoiceStates` with snapshot/restore across step rotations
 * - OP 8 live presence reads (60/min sliding-window cap) + `Presences` + 10s debounced `PresenceFeed`
 * - 28-event allowlist + `trimGatewayEnvelope` + `BoundedDispatchQueue` with retries
 * - Graceful `4000` step rotation preserving sessions & voice occupancy with zero ops noise
 */

import { PresenceFeed, Presences, presencesOff, type PresencesSnapshot } from "../../src/discord/presences.ts";
import {
  VoiceStates,
  type VoiceChange,
  type VoiceOccupant,
  type VoiceStatesSnapshot,
} from "../../src/discord/server-events.ts";
import { HostError } from "../../src/discord/manage.ts";
import { limitHit } from "../../src/ops/limit-hits.ts";
import {
  BoundedDispatchQueue,
  DAY_MS,
  DEFAULT_CONNECT_CONCURRENCY,
  DEFAULT_CONNECT_WAVE_DELAY_MS,
  DEFAULT_GATEWAY_CHECKPOINT_INTERVAL_MS,
  DEFAULT_GATEWAY_URL,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_IDENTIFIES_PER_DAY,
  DEFAULT_MAX_PRESENCES_PER_APP,
  DEFAULT_PRESENCE_REFRESH_MS,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  DEFAULT_RECONNECT_REPORT_DELAY_MS,
  DEFAULT_WATCHDOG_INTERVAL_MS,
  DISPATCH_RETRY_DELAYS_MS,
  EDGE_INTENTS,
  FATAL_CLOSE_CODES,
  FORWARDED_GATEWAY_EVENTS,
  GatewayForwardError,
  GatewayOp,
  INTENT_RETRY_MS,
  Intents,
  NEW_SESSION_CLOSE_CODES,
  PRESENCE_ASKS_PER_MINUTE,
  RECONNECT_CLOSE,
  SHARDING_REQUIRED_ACTION,
  WS_CONNECTING,
  WS_OPEN,
  appIntents,
  buildGatewayUrl,
  clearPresencePayload,
  decodeWsData,
  defaultCreateWebSocket,
  exhaustedDetail,
  presencePayload,
  presenceSignature,
  refusedIntentName,
  shardPair,
  withoutRefusedIntent,
  type AppConnectionState,
  type AppGatewayStateEvent,
  type AppIntentRefusedEvent,
  type AppNeedsTokenEvent,
  type GatewayDispatchEnvelope,
  type GatewayDispatchQueueStats,
  type GatewayPayload,
  type PersistedFatal,
  type PoolAppSpec,
  type PoolPresenceAnswer,
  type Presence,
  type SharedGatewayStatusEvent,
  type WebSocketFactory,
  type WebSocketLike,
} from "./gateway-protocol.ts";

export type GatewayBucketKind = "shared" | "app";

export interface GatewayConnectionSpec {
  /** Stable key inside the bucket: `"shared:<shardId>"` or `"app:<applicationId>"`. */
  id: string;
  kind: GatewayBucketKind;
  shardId: number;
  totalShards: number;
  applicationId?: string;
  token: string;
  generation: number;
  intents: number;
  readsPresence?: boolean;
  botUserId?: string;
  presence?: Presence | null;
  gatewayUrl?: string;
}

/**
 * Durable, non-secret state for one gateway connection (persisted in `GatewayControlDO`
 * and passed between `GatewayWorkflow` steps; NEVER contains bot tokens).
 */
export interface GatewayPersistedConnection {
  id: string;
  kind: GatewayBucketKind;
  shardId: number;
  totalShards: number;
  applicationId?: string;
  generation: number;
  intents: number;
  requestedIntents: number;
  sessionId: string | null;
  resumeGatewayUrl: string | null;
  seq: number | null;
  sessionShard: string | null;
  botUserId: string | null;
  refusedIntents: number;
  refusedAt: number | null;
  fatal: PersistedFatal | null;
  identifies: number[];
  exhaustedUntil: number | null;
  presence: Presence | null;
  lastCloseCode: number | null;
  statusDetail: string | null;
  state: AppConnectionState;
  live: boolean;
  reconnectAttempts: number;
  nextReconnectAt: number | null;
  dispatchCount: number;
  lastDispatchAt: number | null;
  heartbeatIntervalMs: number | null;
  acked: boolean;
  latencyMs: number | null;
  lastHeartbeatSentAt: number | null;
  lastHeartbeatAckAt: number | null;
  /** Last BYO gateway state key reported to PG (`state\0detail`), carried across rotations to prevent redundant POSTs. */
  reportedState: string | null;
  /** The Discord `seq` at which the separately persisted `voiceSnapshot` was captured (for atomic recovery check). */
  voiceSeq?: number | null;
  updatedAt: number;
}

export interface GatewayBucketCheckpoint {
  bucketName: string;
  kind: GatewayBucketKind;
  at: number;
  /** True once `reconcile()` has run at least once with valid specs; prevents pruning storage on unbootstrapped ticks. */
  bootstrapped: boolean;
  connections: Record<string, GatewayPersistedConnection>;
  /** Populated ONLY on rotation/stop checkpoints and persisted separately from `conn:<id>` to avoid 128 KiB KV limits. */
  voiceSnapshots?: Record<string, { seq: number | null; snapshot: VoiceStatesSnapshot }>;
  /** Populated ONLY on clean rotation and held purely in memory on `GatewayControlDO` (never written to DO storage). */
  presenceSnapshots?: Record<string, PresencesSnapshot>;
  dispatch: GatewayDispatchQueueStats;
}

export interface GatewaySharedStatusView {
  shardId: number;
  totalShards: number;
  state: AppConnectionState;
  live: boolean;
  sessionId: string | null;
  resumeGatewayUrl: string | null;
  seq: number | null;
  botUserId: string | null;
  intents: number;
  refusedIntents: number;
  heartbeatIntervalMs: number | null;
  acked: boolean;
  latencyMs: number | null;
  reconnectAttempts: number;
  nextReconnectAt: number | null;
  lastCloseCode: number | null;
  lastHeartbeatSentAt: number | null;
  lastHeartbeatAckAt: number | null;
  lastDispatchAt: number | null;
  dispatchCount: number;
  presence: Presence | null;
  alarmScheduledAt: number | null;
  sessionShard: string | null;
  fatal: PersistedFatal | null;
  identifiesToday: number;
  dispatchInFlight: number;
  dispatchQueued: number;
  dispatchDropped: number;
  dispatchRetrying: number;
  dispatchFailed: number;
  backend: "workflow";
}

export interface GatewayAppConnectionStatusView {
  applicationId: string;
  generation: number;
  intents: number;
  state: AppConnectionState;
  live: boolean;
  sessionId: string | null;
  seq: number | null;
  botUserId: string | null;
  lastCloseCode: number | null;
  statusDetail: string | null;
  reconnectAttempts: number;
  nextReconnectAt: number | null;
  identifiesToday: number;
  dispatchCount: number;
  lastDispatchAt: number | null;
  presence: Presence | null;
}

export interface GatewayAppBucketStatusView {
  poolIndex: number;
  poolCount: number;
  totalApps: number;
  connectedCount: number;
  reconnectingCount: number;
  needsTokenCount: number;
  fatalCount: number;
  lastReconcileAt: number | null;
  alarmScheduledAt: number | null;
  dispatchInFlight: number;
  dispatchQueued: number;
  dispatchDropped: number;
  dispatchRetrying: number;
  dispatchFailed: number;
  apps: Record<string, GatewayAppConnectionStatusView>;
  backend: "workflow";
}

export interface GatewayReconcileResult {
  added: string[];
  removed: string[];
  reconnected: string[];
  presenceUpdated: string[];
  unchanged: string[];
  kept: string[];
  total: number;
  skipped: boolean;
}

export function sharedSpecFromConfig(config: {
  shardId: number;
  totalShards: number;
  token: string;
  intents?: number;
  gatewayUrl?: string;
  presence?: Presence | null;
}): GatewayConnectionSpec {
  return {
    id: `shared:${config.shardId}`,
    kind: "shared",
    shardId: config.shardId,
    totalShards: config.totalShards,
    token: config.token,
    generation: 1,
    intents: config.intents ?? EDGE_INTENTS,
    gatewayUrl: config.gatewayUrl ?? DEFAULT_GATEWAY_URL,
    presence: config.presence ?? null,
  };
}

export function appSpecFromPoolSpec(spec: PoolAppSpec): GatewayConnectionSpec {
  const intents =
    typeof spec.intents === "number"
      ? spec.intents
      : appIntents(spec.flags ?? 0, spec.readsPresence === true);
  return {
    id: `app:${spec.applicationId}`,
    kind: "app",
    shardId: 0,
    totalShards: 1,
    applicationId: spec.applicationId,
    token: spec.token,
    generation: spec.generation,
    intents,
    readsPresence: spec.readsPresence === true,
    botUserId: spec.botUserId,
    presence: spec.presence ?? null,
    gatewayUrl: spec.gatewayUrl ?? DEFAULT_GATEWAY_URL,
  };
}

export interface GatewayBucketEngineOptions {
  bucketName: string;
  kind: GatewayBucketKind;
  bucketIndex?: number;
  bucketCount?: number;
  watchdogIntervalMs?: number;
  checkpointIntervalMs?: number;
  handshakeTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  presenceRefreshMs?: number;
  identifiesPerDay?: number;
  reconnectReportDelayMs?: number;
  connectConcurrency?: number;
  connectWaveDelayMs?: number;
  maxPresencesPerApp?: number;
  jitter?: boolean;
  useInternalTimers?: boolean;
  now?: () => number;
  createWebSocket?: WebSocketFactory;
  waitUntil?: (promise: Promise<unknown>) => void;
  onDispatch?: (envelope: GatewayDispatchEnvelope) => void | Promise<void>;
  dispatchConcurrency?: number;
  maxQueuedDispatches?: number;
  onSharedStatus?: (event: SharedGatewayStatusEvent) => void | Promise<void>;
  onAppGatewayState?: (event: AppGatewayStateEvent) => void | Promise<void>;
  onAppNeedsToken?: (event: AppNeedsTokenEvent) => void | Promise<void>;
  onAppIntentRefused?: (event: AppIntentRefusedEvent) => void | Promise<void>;
  onCheckpoint?: (checkpoint: GatewayBucketCheckpoint) => void | Promise<void>;
  onError?: (error: unknown) => void;
}

interface ManagedConnection {
  id: string;
  kind: GatewayBucketKind;
  shardId: number;
  totalShards: number;
  applicationId?: string;
  token: string;
  generation: number;
  intents: number;
  requestedIntents: number;
  refused: { intents: number; at: number } | null;
  gatewayUrl: string;
  presence: Presence | null;
  presenceKey: string;
  presenceUnsent: boolean;
  lastPresenceSentAt: number | null;
  presences: Presences | null;
  voiceStates: VoiceStates;
  readsPresence: boolean;
  presenceAsks: number[];
  botUserId: string | null;
  ws: WebSocketLike | null;
  state: AppConnectionState;
  live: boolean;
  stopped: boolean;
  sessionId: string | null;
  resumeGatewayUrl: string | null;
  seq: number | null;
  sessionShard: string | null;
  fatal: PersistedFatal | null;
  heartbeatIntervalMs: number | null;
  heartbeatTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  acked: boolean;
  latencyMs: number | null;
  lastHeartbeatSentAt: number | null;
  lastHeartbeatAckAt: number | null;
  handshakeStartedAt: number | null;
  reconnectAttempts: number;
  nextReconnectAt: number | null;
  lastCloseCode: number | null;
  statusDetail: string | null;
  reportedState: string | null;
  desiredState: { state: AppGatewayStateEvent["state"]; detail: string | null; key: string; resumed?: boolean; identified?: boolean } | null;
  reportInFlight: boolean;
  reportPromise: Promise<void> | null;
  reportDueAt: number | null;
  stateReportTimer: ReturnType<typeof setTimeout> | null;
  pendingNeedsToken: AppNeedsTokenEvent | null;
  needsTokenInFlight: boolean;
  pendingIntentRefused: AppIntentRefusedEvent[];
  intentRefusedInFlight: boolean;
  dispatchCount: number;
  lastDispatchAt: number | null;
  identifies: number[];
  exhaustedUntil: number | null;
}

interface PendingSocketOpen {
  promise: Promise<void>;
  complete: () => void;
}

export class GatewayBucketEngine {
  readonly #bucketName: string;
  readonly #kind: GatewayBucketKind;
  #bucketIndex: number;
  #bucketCount: number;
  readonly #watchdogIntervalMs: number;
  readonly #checkpointIntervalMs: number;
  readonly #handshakeTimeoutMs: number;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  readonly #presenceRefreshMs: number;
  readonly #identifiesPerDay: number;
  readonly #reconnectReportDelayMs: number;
  readonly #connectBatchSize: number;
  readonly #connectWaveDelayMs: number;
  readonly #maxPresencesPerApp: number;
  readonly #jitter: boolean;
  readonly #useInternalTimers: boolean;
  readonly #now: () => number;
  readonly #createWebSocket: WebSocketFactory;
  readonly #waitUntil: (promise: Promise<unknown>) => void;
  readonly #dispatchQueue?: BoundedDispatchQueue;
  readonly #onSharedStatus?: (event: SharedGatewayStatusEvent) => void | Promise<void>;
  readonly #onAppGatewayState?: (event: AppGatewayStateEvent) => void | Promise<void>;
  readonly #onAppNeedsToken?: (event: AppNeedsTokenEvent) => void | Promise<void>;
  readonly #onAppIntentRefused?: (event: AppIntentRefusedEvent) => void | Promise<void>;
  readonly #onCheckpoint?: (checkpoint: GatewayBucketCheckpoint) => void | Promise<void>;
  readonly #onError: (error: unknown) => void;

  readonly #connections = new Map<string, ManagedConnection>();
  readonly #persistedStates = new Map<string, GatewayPersistedConnection>();
  readonly #persistedVoices = new Map<string, { seq: number | null; snapshot: VoiceStatesSnapshot }>();
  readonly #persistedPresences = new Map<string, PresencesSnapshot>();
  readonly #pendingSocketOpens = new Map<ManagedConnection, PendingSocketOpen>();
  readonly #pendingSharedReports: Array<{ event: SharedGatewayStatusEvent; tries: number; nextRetryAt: number }> = [];
  readonly #inFlightReports = new Set<Promise<unknown>>();
  readonly #presenceFeed: PresenceFeed;

  #sharedReportInFlight = false;
  #sharedReportTimer: ReturnType<typeof setTimeout> | null = null;
  #watchdogTimer: ReturnType<typeof setInterval> | null = null;
  #openingSockets = false;
  #nextConnectWaveAt = 0;
  #lastReconcileAt: number | null = null;
  #lastCheckpointAt: number;
  #durableDirty = false;
  #bootstrapped = false;
  #stopped = false;
  #rotating = false;

  constructor(options: GatewayBucketEngineOptions) {
    this.#bucketName = options.bucketName;
    this.#kind = options.kind;
    this.#bucketIndex = options.bucketIndex ?? 0;
    this.#bucketCount = options.bucketCount ?? 1;
    this.#watchdogIntervalMs = options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.#checkpointIntervalMs = options.checkpointIntervalMs ?? DEFAULT_GATEWAY_CHECKPOINT_INTERVAL_MS;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.#reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.#reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.#presenceRefreshMs = options.presenceRefreshMs ?? DEFAULT_PRESENCE_REFRESH_MS;
    this.#identifiesPerDay = options.identifiesPerDay ?? DEFAULT_IDENTIFIES_PER_DAY;
    this.#reconnectReportDelayMs = options.reconnectReportDelayMs ?? DEFAULT_RECONNECT_REPORT_DELAY_MS;
    this.#connectBatchSize = options.connectConcurrency ?? DEFAULT_CONNECT_CONCURRENCY;
    this.#connectWaveDelayMs = options.connectWaveDelayMs ?? DEFAULT_CONNECT_WAVE_DELAY_MS;
    this.#maxPresencesPerApp = options.maxPresencesPerApp ?? DEFAULT_MAX_PRESENCES_PER_APP;
    this.#jitter = options.jitter ?? true;
    this.#useInternalTimers = options.useInternalTimers ?? true;
    this.#now = options.now ?? (() => Date.now());
    this.#lastCheckpointAt = this.#now();
    this.#createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.#onError =
      options.onError ??
      ((err) =>
        console.error(
          JSON.stringify({
            type: "cf_gateway_engine_error",
            bucket: this.#bucketName,
            error: err instanceof Error ? err.message : String(err),
          }),
        ));
    this.#waitUntil = options.waitUntil ?? ((p) => { void p.catch(this.#onError); });
    this.#onSharedStatus = options.onSharedStatus;
    this.#onAppGatewayState = options.onAppGatewayState;
    this.#onAppNeedsToken = options.onAppNeedsToken;
    this.#onAppIntentRefused = options.onAppIntentRefused;
    this.#onCheckpoint = options.onCheckpoint;

    if (options.onDispatch) {
      this.#dispatchQueue = new BoundedDispatchQueue({
        dispatch: options.onDispatch,
        maxConcurrency: options.dispatchConcurrency,
        maxQueued: options.maxQueuedDispatches,
        waitUntil: this.#waitUntil,
        onError: this.#onError,
        onOverflow: (stats) =>
          console.warn(
            JSON.stringify({
              type: "cf_gateway_dispatch_queue_overflow",
              bucket: this.#bucketName,
              ...stats,
            }),
          ),
      });
    }

    this.#presenceFeed = new PresenceFeed({
      deliver: async (change, key) => {
        if (!this.#dispatchQueue) return;
        const appId = key.split(":")[0] ?? "";
        if (!appId) return;
        const conn = this.#connections.get(`app:${appId}`);
        this.#dispatchQueue.enqueue({
          source: "app",
          applicationId: appId,
          shardId: 0,
          totalShards: 1,
          type: "PRESENCE_CHANGE",
          data: { change, key },
          meta: { session: conn?.sessionId ?? null, seq: conn?.seq ?? null },
          receivedAt: this.#now(),
        });
      },
      onError: (err) => this.#onError(err),
    });
  }

  /** Hydrates durable non-secret state, voice snapshots, and in-memory presence caches before `reconcile()`. */
  hydratePersisted(
    states: Record<string, GatewayPersistedConnection> | null | undefined,
    voiceSnapshots?: Record<string, { seq: number | null; snapshot: VoiceStatesSnapshot }> | null,
    presenceSnapshots?: Record<string, PresencesSnapshot> | null,
  ): void {
    if (states && typeof states === "object") {
      for (const [id, snap] of Object.entries(states)) {
        if (snap && typeof snap === "object") {
          this.#persistedStates.set(id, snap);
        }
      }
    }
    if (voiceSnapshots && typeof voiceSnapshots === "object") {
      for (const [id, entry] of Object.entries(voiceSnapshots)) {
        if (entry && typeof entry === "object" && entry.snapshot) {
          this.#persistedVoices.set(id, entry);
        }
      }
    }
    if (presenceSnapshots && typeof presenceSnapshots === "object") {
      for (const [id, snap] of Object.entries(presenceSnapshots)) {
        if (snap && typeof snap === "object") {
          this.#persistedPresences.set(id, snap);
        }
      }
    }
  }

  /** Starts the periodic internal watchdog timer (every 25s by default). */
  startWatchdog(): void {
    if (!this.#useInternalTimers || this.#watchdogTimer !== null || this.#stopped) return;
    this.#watchdogTimer = setInterval(() => {
      void this.tickWatchdog();
    }, this.#watchdogIntervalMs);
    (this.#watchdogTimer as unknown as { unref?: () => void }).unref?.();
  }

  /** Reconciles the bucket's live connections against the desired specs. */
  async reconcile(
    specs: readonly GatewayConnectionSpec[],
    options?: {
      bucketIndex?: number;
      bucketCount?: number;
      unresolved?: readonly string[];
      complete?: boolean;
    },
  ): Promise<GatewayReconcileResult> {
    if (options?.bucketIndex !== undefined) this.#bucketIndex = options.bucketIndex;
    if (options?.bucketCount !== undefined) this.#bucketCount = options.bucketCount;

    const added: string[] = [];
    const removed: string[] = [];
    const reconnected: string[] = [];
    const presenceUpdated: string[] = [];
    const unchanged: string[] = [];
    const kept: string[] = [];

    const makeResult = (skipped: boolean): GatewayReconcileResult => ({
      added,
      removed,
      reconnected,
      presenceUpdated,
      unchanged,
      kept,
      total: this.#connections.size,
      skipped,
    });

    if (this.#stopped || this.#rotating) return makeResult(true);

    const desired = new Map<string, GatewayConnectionSpec>();
    for (const spec of specs) desired.set(spec.id, spec);

    const unresolvedIds = new Set<string>();
    for (const id of options?.unresolved ?? []) {
      unresolvedIds.add(id.startsWith("app:") || id.startsWith("shared:") ? id : `app:${id}`);
    }

    // Safety rail: never disconnect live connections on an empty non-complete snapshot.
    if (desired.size === 0 && unresolvedIds.size === 0 && this.#connections.size > 0 && options?.complete !== true) {
      console.error(
        JSON.stringify({
          type: "cf_gateway_reconcile_suspect",
          bucket: this.#bucketName,
          connections: this.#connections.size,
          reason: "empty_list_not_complete",
        }),
      );
      return makeResult(true);
    }

    const now = this.#now();

    // 1. Remove connections no longer desired (keeping unresolved ones intact).
    for (const [id, conn] of [...this.#connections.entries()]) {
      if (desired.has(id)) continue;
      if (unresolvedIds.has(id)) {
        kept.push(id);
        continue;
      }
      this.#teardownConnection(conn, 1000, "removed");
      this.#connections.delete(id);
      // Retain pruned daily IDENTIFY budget so flapping apps cannot bypass the 50/day cap.
      const recentIdentifies = conn.identifies.filter((t) => t > now - DAY_MS);
      const exhaustedUntil = conn.exhaustedUntil !== null && conn.exhaustedUntil > now ? conn.exhaustedUntil : null;
      if (recentIdentifies.length > 0 || exhaustedUntil !== null) {
        this.#persistedStates.set(id, {
          ...this.#serializeConnection(conn),
          sessionId: null,
          resumeGatewayUrl: null,
          seq: null,
          identifies: recentIdentifies,
          exhaustedUntil,
          voiceSeq: null,
        });
      } else {
        this.#persistedStates.delete(id);
      }
      this.#persistedVoices.delete(id);
      this.#persistedPresences.delete(id);
      removed.push(id);
    }

    // 2. Add / reconfigure / update desired connections.
    const toConnect: ManagedConnection[] = [];
    for (const [id, spec] of desired) {
      if (this.#stopped || this.#rotating) break;
      const existing = this.#connections.get(id);
      const desiredPresence = spec.presence ?? null;
      const desiredPresenceKey = presenceSignature(desiredPresence);

      if (!existing) {
        const conn = this.#createConnection(spec);
        this.#connections.set(id, conn);
        if (
          !conn.stopped &&
          !conn.fatal &&
          conn.state !== "needs_token" &&
          conn.state !== "fatal" &&
          (conn.exhaustedUntil === null || now >= conn.exhaustedUntil)
        ) {
          toConnect.push(conn);
        }
        added.push(id);
        continue;
      }

      // Check shared fatal auto-lift on shard count change.
      const newPair = shardPair(spec.shardId, spec.totalShards);
      if (existing.kind === "shared" && existing.fatal?.shard && existing.fatal.shard !== newPair) {
        console.error(
          JSON.stringify({
            type: "cf_shared_gateway_fatal_cleared",
            shardId: spec.shardId,
            code: existing.fatal.code,
            from: existing.fatal.shard,
            to: newPair,
            reason: "shard_count_changed",
          }),
        );
        existing.fatal = null;
        if (existing.state === "fatal") existing.state = "idle";
        existing.reconnectAttempts = 0;
        this.#durableDirty = true;
      }

      if (existing.kind === "shared" && existing.fatal) {
        unchanged.push(id);
        continue;
      }

      const tokenOrGenChanged = existing.generation !== spec.generation || existing.token !== spec.token;
      const shardChanged = existing.shardId !== spec.shardId || existing.totalShards !== spec.totalShards;
      let requestedIntentsChanged = existing.requestedIntents !== spec.intents;
      if (existing.kind === "app" && requestedIntentsChanged && !tokenOrGenChanged && spec.intents === existing.intents) {
        // Record caught up with a 4014 downgrade; adopt without re-IDENTIFYing.
        existing.requestedIntents = spec.intents;
        requestedIntentsChanged = false;
      }
      existing.readsPresence = spec.readsPresence === true;

      if (tokenOrGenChanged || shardChanged || requestedIntentsChanged) {
        if (shardChanged && existing.kind === "shared") {
          console.log(
            JSON.stringify({
              type: "cf_shared_gateway_reshard",
              shardId: spec.shardId,
              from: shardPair(existing.shardId, existing.totalShards),
              to: newPair,
            }),
          );
        }
        // Clear persisted session before recreating so the replacement does a fresh IDENTIFY.
        const preservedBudget = {
          identifies: existing.identifies.filter((t) => t > now - DAY_MS),
          exhaustedUntil: existing.exhaustedUntil !== null && existing.exhaustedUntil > now ? existing.exhaustedUntil : null,
        };
        this.#teardownConnection(existing, 1000, shardChanged ? "resharding" : "reconfigured");
        this.#persistedStates.set(id, {
          ...this.#serializeConnection(existing),
          sessionId: null,
          resumeGatewayUrl: null,
          seq: null,
          sessionShard: null,
          refusedIntents: 0,
          refusedAt: null,
          fatal: null,
          state: "idle",
          identifies: preservedBudget.identifies,
          exhaustedUntil: preservedBudget.exhaustedUntil,
          voiceSeq: null,
        });
        this.#persistedVoices.delete(id);
        this.#persistedPresences.delete(id);
        const fresh = this.#createConnection(spec);
        this.#connections.set(id, fresh);
        if (
          !fresh.stopped &&
          !fresh.fatal &&
          fresh.state !== "needs_token" &&
          fresh.state !== "fatal" &&
          (fresh.exhaustedUntil === null || now >= fresh.exhaustedUntil)
        ) {
          toConnect.push(fresh);
        }
        reconnected.push(id);
        continue;
      }

      if (existing.presenceKey !== desiredPresenceKey) {
        const hadPresence = existing.presence !== null;
        existing.presence = desiredPresence;
        existing.presenceKey = desiredPresenceKey;
        if (desiredPresence) {
          if (existing.live && existing.ws?.readyState === WS_OPEN) {
            this.#send(existing, { op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(desiredPresence) });
            existing.presenceUnsent = false;
            existing.lastPresenceSentAt = now;
          } else {
            existing.presenceUnsent = true;
          }
        } else {
          if (hadPresence) {
            if (existing.live && existing.ws?.readyState === WS_OPEN) {
              this.#send(existing, { op: GatewayOp.PRESENCE_UPDATE, d: clearPresencePayload() });
              existing.lastPresenceSentAt = now;
              existing.presenceUnsent = false;
            } else {
              existing.presenceUnsent = true;
            }
          } else {
            existing.presenceUnsent = false;
          }
        }
        presenceUpdated.push(id);
      } else {
        unchanged.push(id);
      }

      // If existing connection is idle/closed and eligible to reconnect now, ensure it connects.
      if (
        !existing.stopped &&
        existing.state !== "needs_token" &&
        existing.state !== "fatal" &&
        (!existing.ws || (existing.ws.readyState !== WS_OPEN && existing.ws.readyState !== WS_CONNECTING)) &&
        (existing.exhaustedUntil === null || now >= existing.exhaustedUntil) &&
        (existing.nextReconnectAt === null || now >= existing.nextReconnectAt)
      ) {
        toConnect.push(existing);
      }
    }

    this.#bootstrapped = true;
    await this.#connectBatch(toConnect);
    this.#lastReconcileAt = this.#now();
    return makeResult(false);
  }

  /** Periodic watchdog (25s): handshake stalls, zombie heartbeats, shared presence refresh, retries, and checkpoint. */
  async tickWatchdog(): Promise<void> {
    if (this.#stopped || this.#rotating) return;
    const now = this.#now();
    this.#flushSharedStatusReports();

    const dueReconnects: ManagedConnection[] = [];
    for (const conn of this.#connections.values()) {
      if (conn.kind === "app") {
        this.#flushAppState(conn);
        this.#flushNeedsToken(conn);
        this.#flushIntentRefused(conn);
      }
      if (conn.stopped || conn.state === "needs_token" || conn.state === "fatal") continue;
      if (conn.state === "exhausted" && conn.exhaustedUntil !== null && now < conn.exhaustedUntil) continue;

      if (!conn.ws || (conn.ws.readyState !== WS_OPEN && conn.ws.readyState !== WS_CONNECTING)) {
        if (
          !this.#pendingSocketOpens.has(conn) &&
          (conn.nextReconnectAt === null || now >= conn.nextReconnectAt)
        ) {
          dueReconnects.push(conn);
        }
        continue;
      }

      if (!conn.live && conn.handshakeStartedAt !== null && now - conn.handshakeStartedAt >= this.#handshakeTimeoutMs) {
        if (conn.kind === "shared") {
          this.#reportSharedStatus(conn, { kind: "stalled" });
        } else {
          conn.statusDetail = "Discord didn't finish connecting in time";
        }
        this.#reconnectConnection(conn, this.#canResume(conn));
        continue;
      }

      if (conn.heartbeatIntervalMs !== null && conn.ws.readyState === WS_OPEN) {
        const elapsed = now - (conn.lastHeartbeatSentAt ?? 0);
        if (elapsed >= conn.heartbeatIntervalMs) {
          if (!conn.acked) {
            if (conn.kind === "shared") {
              this.#reportSharedStatus(conn, { kind: "stalled" });
            } else {
              conn.statusDetail = "Discord stopped answering heartbeats";
            }
            this.#reconnectConnection(conn, true);
            continue;
          }
          this.#sendHeartbeat(conn);
        }
      }

      if (conn.kind === "shared" && conn.live && conn.presence) {
        const due =
          conn.presenceUnsent ||
          conn.lastPresenceSentAt === null ||
          now - conn.lastPresenceSentAt >= this.#presenceRefreshMs;
        if (due) {
          this.#send(conn, { op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(conn.presence) });
          conn.presenceUnsent = false;
          conn.lastPresenceSentAt = now;
        }
      }
    }

    if (dueReconnects.length > 0) {
      await this.#connectBatch(dueReconnects);
    }

    if (
      this.#onCheckpoint &&
      this.#bootstrapped &&
      (this.#durableDirty || now - this.#lastCheckpointAt >= this.#checkpointIntervalMs)
    ) {
      this.#lastCheckpointAt = now;
      this.#durableDirty = false;
      try {
        await this.#onCheckpoint(this.checkpoint(false, false));
      } catch (error) {
        this.#durableDirty = true;
        this.#onError(error);
      }
    }
  }

  /** Sends an OP command (e.g. OP 4 voice state, OP 3 presence, OP 8 members) on a live connection. */
  sendCommand(connId: string, op: number, d: unknown): { found: boolean; sent: boolean } {
    const conn = this.#connections.get(connId);
    if (!conn) return { found: false, sent: false };
    if (!conn.live || conn.ws?.readyState !== WS_OPEN) return { found: true, sent: false };
    this.#send(conn, { op, d });
    return { found: true, sent: true };
  }

  /** Updates presence immediately if live, or queues for READY/RESUMED. */
  setPresence(connId: string, presence: Presence | null): { found: boolean; sent: boolean } {
    const conn = this.#connections.get(connId);
    if (!conn) return { found: false, sent: false };
    const hadPresence = conn.presence !== null;
    conn.presence = presence;
    conn.presenceKey = presenceSignature(presence);
    if (!presence) {
      if (!hadPresence) {
        conn.presenceUnsent = false;
        return { found: true, sent: false };
      }
      if (conn.live && conn.ws?.readyState === WS_OPEN) {
        this.#send(conn, { op: GatewayOp.PRESENCE_UPDATE, d: clearPresencePayload() });
        conn.lastPresenceSentAt = this.#now();
        conn.presenceUnsent = false;
        return { found: true, sent: true };
      }
      conn.presenceUnsent = true;
      return { found: true, sent: false };
    }
    if (conn.live && conn.ws?.readyState === WS_OPEN) {
      this.#send(conn, { op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(presence) });
      conn.presenceUnsent = false;
      conn.lastPresenceSentAt = this.#now();
      return { found: true, sent: true };
    }
    conn.presenceUnsent = true;
    return { found: true, sent: false };
  }

  /** Reads a member's presence from cache or via OP 8 (60/min cap). */
  async readPresence(applicationId: string, guild: string, user: string): Promise<PoolPresenceAnswer> {
    const conn = this.#connections.get(`app:${applicationId}`);
    if (!conn || !conn.live || conn.ws?.readyState !== WS_OPEN) return { notHere: true };
    if (!conn.presences) return { ok: false, error: presencesOff(applicationId, conn.readsPresence) };
    const known = conn.presences.get(guild, user);
    if (known) return { ok: true, presence: known };

    const now = this.#now();
    const asks = (conn.presenceAsks = conn.presenceAsks.filter((at) => at > now - 60_000));
    if (asks.length >= PRESENCE_ASKS_PER_MINUTE) {
      limitHit("rate:presence reads", null, null, PRESENCE_ASKS_PER_MINUTE);
      return {
        ok: false,
        error: `slow down: camel asks Discord for at most ${PRESENCE_ASKS_PER_MINUTE} presences a minute for one app, since Discord disconnects an app that sends it too much. Try again in ${Math.max(1, Math.ceil((asks[0]! + 60_000 - now) / 1000))} s, or keep what the bot's \`presence\` handler hears`,
      };
    }
    asks.push(now);
    try {
      const presence = await conn.presences.read(guild, user, (op, d) => {
        if (conn.ws?.readyState !== WS_OPEN) return false;
        this.#send(conn, { op, d });
        return true;
      });
      return { ok: true, presence };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: error.message };
      throw error;
    }
  }

  /** Returns stateful voice channel occupants for a connection. */
  channelOccupants(
    connId: string,
    guild: string,
    channel: string,
  ): { found: boolean; occupants: VoiceOccupant[] | null } {
    const conn = this.#connections.get(connId);
    if (!conn) return { found: false, occupants: null };
    return { found: true, occupants: conn.voiceStates.channelOccupants(guild, channel) };
  }

  /** Forces a reconnect on one connection; `fresh: true` clears fatal and session. */
  reconnect(connId: string, options?: { fresh?: boolean }): { found: boolean; ok: boolean } {
    const conn = this.#connections.get(connId);
    if (!conn) return { found: false, ok: false };
    if (conn.fatal) {
      if (!options?.fresh) return { found: true, ok: false };
      console.error(
        JSON.stringify({
          type: "cf_shared_gateway_fatal_cleared",
          shardId: conn.shardId,
          totalShards: conn.totalShards,
          code: conn.fatal.code,
        }),
      );
      conn.fatal = null;
      conn.stopped = false;
      conn.state = "idle";
      conn.reconnectAttempts = 0;
    }
    if (options?.fresh) {
      this.#clearSession(conn);
    }
    this.#reconnectConnection(conn, !options?.fresh, 0);
    return { found: true, ok: true };
  }

  /** Returns true when a shared bucket's shard is in a persisted fatal state and cannot continue. */
  isSharedFatal(): boolean {
    if (this.#kind !== "shared") return false;
    for (const conn of this.#connections.values()) {
      if (conn.fatal !== null) return true;
    }
    return false;
  }

  /** Builds a durable checkpoint of all connections in this bucket (optionally including voice & in-memory presence snapshots). */
  checkpoint(includeVoice = true, includePresences = false): GatewayBucketCheckpoint {
    const connections: Record<string, GatewayPersistedConnection> = {};
    const voiceSnapshots: Record<string, { seq: number | null; snapshot: VoiceStatesSnapshot }> = {};
    const presenceSnapshots: Record<string, PresencesSnapshot> = {};

    for (const [id, conn] of this.#connections) {
      const serialized = this.#serializeConnection(conn);
      if (includeVoice) {
        serialized.voiceSeq = conn.seq;
        voiceSnapshots[id] = { seq: conn.seq, snapshot: conn.voiceStates.snapshot() };
      }
      connections[id] = serialized;
      if (includePresences && conn.presences) {
        presenceSnapshots[id] = conn.presences.snapshot();
      }
    }
    const dispatch = this.#dispatchQueue?.stats() ?? {
      inFlight: 0,
      queued: 0,
      dropped: 0,
      retrying: 0,
      failed: 0,
    };
    return {
      bucketName: this.#bucketName,
      kind: this.#kind,
      at: this.#now(),
      bootstrapped: this.#bootstrapped,
      connections,
      ...(includeVoice ? { voiceSnapshots } : {}),
      ...(includePresences && Object.keys(presenceSnapshots).length > 0 ? { presenceSnapshots } : {}),
      dispatch,
    };
  }

  /** Returns legacy-compatible status view for `GET /status`. */
  status(): GatewaySharedStatusView | GatewayAppBucketStatusView {
    const dispatch = this.#dispatchQueue?.stats();
    if (this.#kind === "shared") {
      const conn = this.#connections.values().next().value as ManagedConnection | undefined;
      const now = this.#now();
      return {
        shardId: conn?.shardId ?? this.#bucketIndex,
        totalShards: conn?.totalShards ?? this.#bucketCount,
        state: conn?.state ?? "idle",
        live: conn?.live ?? false,
        sessionId: conn?.sessionId ?? null,
        resumeGatewayUrl: conn?.resumeGatewayUrl ?? null,
        seq: conn?.seq ?? null,
        botUserId: conn?.botUserId ?? null,
        intents: conn?.intents ?? EDGE_INTENTS,
        refusedIntents: conn?.refused?.intents ?? 0,
        heartbeatIntervalMs: conn?.heartbeatIntervalMs ?? null,
        acked: conn?.acked ?? true,
        latencyMs: conn?.latencyMs ?? null,
        reconnectAttempts: conn?.reconnectAttempts ?? 0,
        nextReconnectAt: conn?.nextReconnectAt ?? null,
        lastCloseCode: conn?.lastCloseCode ?? null,
        lastHeartbeatSentAt: conn?.lastHeartbeatSentAt ?? null,
        lastHeartbeatAckAt: conn?.lastHeartbeatAckAt ?? null,
        lastDispatchAt: conn?.lastDispatchAt ?? null,
        dispatchCount: conn?.dispatchCount ?? 0,
        presence: conn?.presence ?? null,
        alarmScheduledAt: null,
        sessionShard: conn?.sessionId !== null && conn ? conn.sessionShard : null,
        fatal: conn?.fatal ?? null,
        identifiesToday: conn ? this.#pruneIdentifyHistory(conn, now) : 0,
        dispatchInFlight: dispatch?.inFlight ?? 0,
        dispatchQueued: dispatch?.queued ?? 0,
        dispatchDropped: dispatch?.dropped ?? 0,
        dispatchRetrying: dispatch?.retrying ?? 0,
        dispatchFailed: dispatch?.failed ?? 0,
        backend: "workflow",
      };
    }

    const apps: Record<string, GatewayAppConnectionStatusView> = {};
    let connectedCount = 0;
    let reconnectingCount = 0;
    let needsTokenCount = 0;
    let fatalCount = 0;
    const now = this.#now();

    for (const conn of this.#connections.values()) {
      const appId = conn.applicationId ?? conn.id.replace(/^app:/, "");
      if (conn.state === "connected") connectedCount++;
      else if (
        conn.state === "reconnecting" ||
        conn.state === "connecting" ||
        conn.state === "identifying" ||
        conn.state === "resuming"
      ) {
        reconnectingCount++;
      } else if (conn.state === "needs_token") needsTokenCount++;
      else if (conn.state === "fatal" || conn.state === "exhausted") fatalCount++;

      apps[appId] = {
        applicationId: appId,
        generation: conn.generation,
        intents: conn.intents,
        state: conn.state,
        live: conn.live,
        sessionId: conn.sessionId,
        seq: conn.seq,
        botUserId: conn.botUserId,
        lastCloseCode: conn.lastCloseCode,
        statusDetail: conn.statusDetail,
        reconnectAttempts: conn.reconnectAttempts,
        nextReconnectAt: conn.nextReconnectAt,
        identifiesToday: this.#pruneIdentifyHistory(conn, now),
        dispatchCount: conn.dispatchCount,
        lastDispatchAt: conn.lastDispatchAt,
        presence: conn.presence,
      };
    }

    return {
      poolIndex: this.#bucketIndex,
      poolCount: this.#bucketCount,
      totalApps: this.#connections.size,
      connectedCount,
      reconnectingCount,
      needsTokenCount,
      fatalCount,
      lastReconcileAt: this.#lastReconcileAt,
      alarmScheduledAt: null,
      dispatchInFlight: dispatch?.inFlight ?? 0,
      dispatchQueued: dispatch?.queued ?? 0,
      dispatchDropped: dispatch?.dropped ?? 0,
      dispatchRetrying: dispatch?.retrying ?? 0,
      dispatchFailed: dispatch?.failed ?? 0,
      apps,
      backend: "workflow",
    };
  }

  /**
   * Gracefully closes all Discord WebSockets with code `4000` (keeping every session resumable!),
   * flushes pending debounced presence changes, suppresses reconnecting/closed ops noise,
   * drains in-flight dispatches & status reports, cancels retry timers, and returns the final checkpoint.
   */
  async rotateForNextStep(drainTimeoutMs = 3_000): Promise<GatewayBucketCheckpoint> {
    this.#rotating = true;
    this.#stopWatchdog();
    this.#clearSharedReportTimer();

    // Flush any pending debounced presence changes into the dispatch queue before closing.
    await this.#presenceFeed.flush().catch(() => {});
    this.#presenceFeed.stop();

    for (const conn of this.#connections.values()) {
      this.#clearTimers(conn);
      this.#clearStateReportTimer(conn);
      this.#pendingSocketOpens.get(conn)?.complete();
      this.#pendingSocketOpens.delete(conn);
      const ws = conn.ws;
      conn.ws = null;
      if (ws) {
        try {
          ws.close(RECONNECT_CLOSE, "workflow_step_rotate");
        } catch {}
      }
    }

    await this.#drainAllInFlight(drainTimeoutMs);
    this.#dispatchQueue?.cancelRetries();

    return this.checkpoint(true, true);
  }

  /** Permanently stops every connection with close code `1000` (or `4000` when superseded by a newer workflow). */
  async stop(options?: { preserveSessions?: boolean; reason?: string; drainTimeoutMs?: number }): Promise<GatewayBucketCheckpoint> {
    const preserve = options?.preserveSessions === true;
    this.#stopped = true;
    this.#rotating = preserve;
    this.#stopWatchdog();
    this.#clearSharedReportTimer();
    this.#presenceFeed.stop();

    const closeCode = preserve ? RECONNECT_CLOSE : 1000;
    const reason = options?.reason ?? (preserve ? "workflow_superseded" : "stopped");
    for (const conn of this.#connections.values()) {
      this.#teardownConnection(conn, closeCode, reason);
    }
    await this.#drainAllInFlight(options?.drainTimeoutMs ?? 1_500);
    this.#dispatchQueue?.cancelRetries();
    const snap = this.checkpoint(preserve, preserve);
    if (!preserve) this.#connections.clear();
    return snap;
  }

  async #drainAllInFlight(timeoutMs: number): Promise<void> {
    const tasks: Array<Promise<unknown>> = [];
    if (this.#dispatchQueue) tasks.push(this.#dispatchQueue.drain(timeoutMs));
    if (this.#inFlightReports.size > 0) {
      tasks.push(
        Promise.race([
          Promise.allSettled([...this.#inFlightReports]),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, Math.max(0, timeoutMs));
            (t as unknown as { unref?: () => void }).unref?.();
          }),
        ]),
      );
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }

  #trackReport(task: Promise<unknown>): void {
    this.#inFlightReports.add(task);
    const wrapped = task.finally(() => {
      this.#inFlightReports.delete(task);
    });
    this.#waitUntil(wrapped);
  }

  #stopWatchdog(): void {
    if (this.#watchdogTimer !== null) {
      clearInterval(this.#watchdogTimer);
      this.#watchdogTimer = null;
    }
  }

  #createConnection(spec: GatewayConnectionSpec): ManagedConnection {
    const saved = this.#persistedStates.get(spec.id);
    const now = this.#now();
    const pair = shardPair(spec.shardId, spec.totalShards);

    const identifies = Array.isArray(saved?.identifies)
      ? saved.identifies.filter((t) => typeof t === "number" && Number.isFinite(t) && t > now - DAY_MS).sort((a, b) => a - b)
      : [];
    const exhaustedUntil =
      typeof saved?.exhaustedUntil === "number" && saved.exhaustedUntil > now ? saved.exhaustedUntil : null;

    let fatal: PersistedFatal | null = null;
    if (spec.kind === "shared" && saved?.fatal && typeof saved.fatal.code === "number") {
      if (!saved.fatal.shard || saved.fatal.shard === pair) {
        fatal = { ...saved.fatal, shard: saved.fatal.shard ?? pair };
      }
    }

    let refused: { intents: number; at: number } | null = null;
    if (
      spec.kind === "shared" &&
      saved &&
      typeof saved.refusedIntents === "number" &&
      saved.refusedIntents !== 0 &&
      typeof saved.refusedAt === "number" &&
      saved.intents === spec.intents
    ) {
      refused = { intents: saved.refusedIntents, at: saved.refusedAt };
    }

    // Preserve BYO 4014-downgraded intents across step rotations until PG adopts the cleared flag.
    const effectiveIntents =
      spec.kind === "app" &&
      saved &&
      saved.generation === spec.generation &&
      saved.requestedIntents === spec.intents
        ? saved.intents
        : spec.intents;

    // Restore BYO terminal states (`needs_token` / `fatal`) for the same token generation so bad-token
    // bots never burn Discord's invalid-request IP ban limit on every 20-min step rotation.
    const restoredAppTerminal: "needs_token" | "fatal" | null =
      spec.kind === "app" &&
      saved &&
      saved.generation === spec.generation &&
      (saved.state === "needs_token" || saved.state === "fatal")
        ? saved.state
        : null;

    const canRestoreSession =
      !restoredAppTerminal &&
      saved !== undefined &&
      saved.generation === spec.generation &&
      saved.intents === effectiveIntents &&
      typeof saved.sessionId === "string" &&
      saved.sessionId.length > 0 &&
      typeof saved.seq === "number" &&
      (spec.kind === "app" || saved.sessionShard === pair);

    const voiceStates = new VoiceStates();
    const savedVoice = this.#persistedVoices.get(spec.id);
    if (canRestoreSession && savedVoice && savedVoice.seq === saved!.seq) {
      voiceStates.restore(savedVoice.snapshot);
    }

    const presences =
      spec.kind === "app" && (effectiveIntents & Intents.GUILD_PRESENCES) !== 0
        ? new Presences({ max: this.#maxPresencesPerApp })
        : null;
    if (presences && canRestoreSession) {
      const savedPres = this.#persistedPresences.get(spec.id);
      if (savedPres) presences.restore(savedPres);
    }

    const presence = spec.presence ?? (spec.kind === "shared" ? saved?.presence ?? null : null);

    return {
      id: spec.id,
      kind: spec.kind,
      shardId: spec.shardId,
      totalShards: spec.totalShards,
      applicationId: spec.applicationId,
      token: spec.token,
      generation: spec.generation,
      intents: effectiveIntents,
      requestedIntents: spec.intents,
      refused,
      gatewayUrl: spec.gatewayUrl ?? DEFAULT_GATEWAY_URL,
      presence,
      presenceKey: presenceSignature(presence),
      presenceUnsent: false,
      lastPresenceSentAt: null,
      presences,
      voiceStates,
      readsPresence: spec.readsPresence === true,
      presenceAsks: [],
      botUserId: spec.botUserId ?? saved?.botUserId ?? null,
      ws: null,
      state: fatal
        ? "fatal"
        : restoredAppTerminal
          ? restoredAppTerminal
          : exhaustedUntil !== null
            ? "exhausted"
            : "idle",
      live: false,
      stopped: restoredAppTerminal !== null,
      sessionId: canRestoreSession ? saved!.sessionId : null,
      resumeGatewayUrl: canRestoreSession ? saved!.resumeGatewayUrl : null,
      seq: canRestoreSession ? saved!.seq : null,
      sessionShard: canRestoreSession ? (saved!.sessionShard ?? pair) : null,
      fatal,
      heartbeatIntervalMs: null,
      heartbeatTimer: null,
      reconnectTimer: null,
      acked: true,
      latencyMs: saved?.latencyMs ?? null,
      lastHeartbeatSentAt: null,
      lastHeartbeatAckAt: null,
      handshakeStartedAt: null,
      reconnectAttempts: 0,
      nextReconnectAt: exhaustedUntil,
      lastCloseCode: fatal ? fatal.code : restoredAppTerminal ? saved?.lastCloseCode ?? null : null,
      statusDetail:
        restoredAppTerminal
          ? saved?.statusDetail ?? null
          : exhaustedUntil !== null
            ? exhaustedDetail(exhaustedUntil)
            : null,
      reportedState: saved?.generation === spec.generation ? saved.reportedState ?? null : null,
      desiredState: null,
      reportInFlight: false,
      reportPromise: null,
      reportDueAt: null,
      stateReportTimer: null,
      pendingNeedsToken: null,
      needsTokenInFlight: false,
      pendingIntentRefused: [],
      intentRefusedInFlight: false,
      dispatchCount: saved?.dispatchCount ?? 0,
      lastDispatchAt: saved?.lastDispatchAt ?? null,
      identifies,
      exhaustedUntil,
    };
  }

  #serializeConnection(conn: ManagedConnection): GatewayPersistedConnection {
    const now = this.#now();
    this.#pruneIdentifyHistory(conn, now);
    return {
      id: conn.id,
      kind: conn.kind,
      shardId: conn.shardId,
      totalShards: conn.totalShards,
      ...(conn.applicationId ? { applicationId: conn.applicationId } : {}),
      generation: conn.generation,
      intents: conn.intents,
      requestedIntents: conn.requestedIntents,
      sessionId: conn.sessionId,
      resumeGatewayUrl: conn.resumeGatewayUrl,
      seq: conn.seq,
      sessionShard: conn.sessionShard,
      botUserId: conn.botUserId,
      refusedIntents: conn.refused?.intents ?? 0,
      refusedAt: conn.refused?.at ?? null,
      fatal: conn.fatal,
      identifies: [...conn.identifies],
      exhaustedUntil: conn.exhaustedUntil !== null && conn.exhaustedUntil > now ? conn.exhaustedUntil : null,
      presence: conn.presence,
      lastCloseCode: conn.lastCloseCode,
      statusDetail: conn.statusDetail,
      state: conn.state,
      live: conn.live,
      reconnectAttempts: conn.reconnectAttempts,
      nextReconnectAt: conn.nextReconnectAt,
      dispatchCount: conn.dispatchCount,
      lastDispatchAt: conn.lastDispatchAt,
      heartbeatIntervalMs: conn.heartbeatIntervalMs,
      acked: conn.acked,
      latencyMs: conn.latencyMs,
      lastHeartbeatSentAt: conn.lastHeartbeatSentAt,
      lastHeartbeatAckAt: conn.lastHeartbeatAckAt,
      reportedState: conn.reportedState,
      updatedAt: now,
    };
  }

  async #connectBatch(list: readonly ManagedConnection[]): Promise<void> {
    if (list.length === 0 || this.#stopped || this.#rotating) return;
    // Prioritize connections that already hold active voice guilds so voice commands resume in wave 1 (<250 ms).
    const sorted =
      list.length > 1
        ? [...list].sort((a, b) => {
            const aVoice = Object.keys(a.voiceStates.snapshot().guilds).length > 0 ? 1 : 0;
            const bVoice = Object.keys(b.voiceStates.snapshot().guilds).length > 0 ? 1 : 0;
            return bVoice - aVoice;
          })
        : list;
    const attempts: Promise<void>[] = [];
    const now = this.#now();
    for (const conn of sorted) {
      if (conn.stopped || conn.fatal || conn.ws?.readyState === WS_OPEN || conn.ws?.readyState === WS_CONNECTING) {
        continue;
      }
      if (conn.exhaustedUntil !== null && now < conn.exhaustedUntil) continue;
      let pending = this.#pendingSocketOpens.get(conn);
      if (!pending) {
        let complete!: () => void;
        const promise = new Promise<void>((resolve) => {
          complete = resolve;
        });
        pending = { promise, complete };
        this.#pendingSocketOpens.set(conn, pending);
      }
      attempts.push(pending.promise);
    }
    if (!this.#openingSockets && this.#pendingSocketOpens.size > 0) {
      this.#waitUntil(this.#openSocketWaves());
    }
    await Promise.all(attempts);
  }

  async #openSocketWaves(): Promise<void> {
    this.#openingSockets = true;
    try {
      while (this.#pendingSocketOpens.size > 0 && !this.#stopped && !this.#rotating) {
        const delay = this.#nextConnectWaveAt - this.#now();
        if (this.#connectWaveDelayMs > 0 && delay > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
        }
        if (this.#stopped || this.#rotating) break;
        let opened = 0;
        for (const [conn, pending] of this.#pendingSocketOpens) {
          this.#pendingSocketOpens.delete(conn);
          try {
            this.#openSocket(conn);
          } catch (error) {
            this.#scheduleReconnect(conn);
            this.#onError(error);
          } finally {
            pending.complete();
          }
          if (++opened >= this.#connectBatchSize) break;
        }
        if (opened > 0) this.#nextConnectWaveAt = this.#now() + this.#connectWaveDelayMs;
      }
    } finally {
      // Complete any remaining waiters if stopped/rotating mid-wave.
      if (this.#stopped || this.#rotating) {
        for (const [conn, pending] of this.#pendingSocketOpens) {
          this.#pendingSocketOpens.delete(conn);
          pending.complete();
        }
      }
      this.#openingSockets = false;
    }
  }

  #openSocket(conn: ManagedConnection): void {
    if (conn.stopped || conn.fatal || this.#stopped || this.#rotating || this.#connections.get(conn.id) !== conn) return;
    if (!conn.token) {
      throw new Error(`GatewayBucketEngine cannot connect ${conn.id} without a Discord bot token`);
    }
    this.#clearTimers(conn);
    conn.live = false;
    conn.acked = true;
    conn.nextReconnectAt = null;

    const resuming = this.#canResume(conn);
    if (!resuming && conn.kind === "shared") this.#retrySharedRefusedIntents(conn);
    const base = (resuming && conn.resumeGatewayUrl) || conn.gatewayUrl;
    const ws = this.#createWebSocket(buildGatewayUrl(base));
    conn.ws = ws;
    conn.state = "connecting";
    conn.handshakeStartedAt = this.#now();

    // Attach all listeners BEFORE calling ws.accept?.() so synchronous HELLO frames are never dropped.
    ws.addEventListener("message", (event) => {
      if (this.#connections.get(conn.id) !== conn || conn.ws !== ws) return;
      let payload: GatewayPayload;
      try {
        payload = JSON.parse(decodeWsData(event.data)) as GatewayPayload;
      } catch {
        return;
      }
      this.#onPayload(conn, payload);
    });

    ws.addEventListener("close", (event) => {
      if (this.#connections.get(conn.id) !== conn || conn.ws !== ws) return;
      this.#onClose(conn, event.code);
    });

    ws.addEventListener("error", (event) => {
      if (this.#connections.get(conn.id) !== conn || conn.ws !== ws) return;
      this.#onError(event);
    });

    if (typeof ws.accept === "function") {
      try {
        ws.accept();
      } catch {}
    }
  }

  #onPayload(conn: ManagedConnection, payload: GatewayPayload): void {
    if (typeof payload.s === "number") {
      conn.seq = payload.s;
    }

    switch (payload.op) {
      case GatewayOp.HELLO: {
        const d = payload.d as { heartbeat_interval?: number } | undefined;
        const interval = typeof d?.heartbeat_interval === "number" && d.heartbeat_interval > 0 ? d.heartbeat_interval : 41_250;
        conn.heartbeatIntervalMs = interval;
        conn.handshakeStartedAt = this.#now();
        this.#startHeartbeat(conn, interval);
        this.#authenticate(conn);
        return;
      }
      case GatewayOp.HEARTBEAT: {
        this.#send(conn, { op: GatewayOp.HEARTBEAT, d: conn.seq });
        conn.lastHeartbeatSentAt = this.#now();
        return;
      }
      case GatewayOp.HEARTBEAT_ACK: {
        const now = this.#now();
        conn.acked = true;
        conn.lastHeartbeatAckAt = now;
        if (conn.lastHeartbeatSentAt !== null) {
          conn.latencyMs = Math.max(0, now - conn.lastHeartbeatSentAt);
        }
        return;
      }
      case GatewayOp.RECONNECT: {
        if (conn.kind === "app") conn.statusDetail = "Discord asked for a reconnect";
        this.#reconnectConnection(conn, true, 0);
        return;
      }
      case GatewayOp.INVALID_SESSION: {
        const resumable = payload.d === true;
        if (!resumable) this.#clearSession(conn);
        if (conn.kind === "app") conn.statusDetail = "Discord invalidated the session";
        const delayMs = resumable ? 0 : this.#jitter ? 1_000 + Math.floor(Math.random() * 4_000) : this.#reconnectBaseMs;
        this.#reconnectConnection(conn, resumable, delayMs);
        return;
      }
      case GatewayOp.DISPATCH: {
        const now = this.#now();
        conn.reconnectAttempts = 0;
        conn.lastDispatchAt = now;
        conn.dispatchCount++;

        if (payload.t === "READY") {
          conn.voiceStates.clear();
          const d = (payload.d ?? {}) as {
            session_id?: string;
            resume_gateway_url?: string;
            user?: { id?: string };
          };
          if (typeof d.session_id === "string") conn.sessionId = d.session_id;
          if (typeof d.resume_gateway_url === "string") conn.resumeGatewayUrl = d.resume_gateway_url;
          if (typeof d.user?.id === "string") conn.botUserId = d.user.id;
          conn.sessionShard = shardPair(conn.shardId, conn.totalShards);
          conn.live = true;
          conn.state = "connected";
          conn.statusDetail = null;
          conn.handshakeStartedAt = null;
          if (conn.kind === "app") {
            // Fresh READY: mark identified=true/resumed=false so voice calls clean up stale sessions.
            this.#reportAppState(conn, "connected", null, 0, { resumed: false, identified: true });
          }
          if (conn.presence && conn.presenceUnsent) {
            this.#send(conn, { op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(conn.presence) });
            conn.presenceUnsent = false;
            conn.lastPresenceSentAt = now;
          } else if (conn.presence) {
            conn.lastPresenceSentAt = now;
          }
        } else if (payload.t === "RESUMED") {
          conn.live = true;
          conn.state = "connected";
          conn.statusDetail = null;
          conn.handshakeStartedAt = null;
          if (conn.kind === "app") {
            this.#reportAppState(conn, "connected", null, 0, { resumed: true, identified: false });
          }
          if (conn.presence) {
            this.#send(conn, { op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(conn.presence) });
            conn.presenceUnsent = false;
            conn.lastPresenceSentAt = now;
          } else if (conn.presenceUnsent) {
            this.#send(conn, { op: GatewayOp.PRESENCE_UPDATE, d: clearPresencePayload() });
            conn.presenceUnsent = false;
            conn.lastPresenceSentAt = now;
          }
        }

        if (payload.t && conn.presences && conn.applicationId) {
          if (payload.t === "PRESENCE_UPDATE") {
            const change = conn.presences.observe(payload.t, payload.d);
            if (change && this.#dispatchQueue) this.#presenceFeed.push(conn.applicationId, change, conn.presences);
            return;
          }
          if (
            payload.t === "READY" ||
            payload.t === "GUILD_CREATE" ||
            payload.t === "GUILD_DELETE" ||
            payload.t === "GUILD_MEMBERS_CHUNK" ||
            payload.t === "RATE_LIMITED"
          ) {
            conn.presences.observe(payload.t, payload.d);
          }
        }

        let voiceObserved = false;
        let voiceChange: VoiceChange | null = null;
        let channelOccupants: VoiceOccupant[] | null = null;
        if (payload.t === "GUILD_CREATE" || payload.t === "GUILD_DELETE" || payload.t === "VOICE_STATE_UPDATE") {
          voiceChange = conn.voiceStates.observe(payload.t, payload.d);
          voiceObserved = payload.t === "VOICE_STATE_UPDATE";
          if (voiceObserved && payload.d && typeof payload.d === "object") {
            const vs = payload.d as { guild_id?: unknown; channel_id?: unknown };
            if (typeof vs.guild_id === "string" && typeof vs.channel_id === "string" && vs.channel_id) {
              channelOccupants = conn.voiceStates.channelOccupants(vs.guild_id, vs.channel_id);
            }
          }
        }

        if (payload.t && this.#dispatchQueue && FORWARDED_GATEWAY_EVENTS.has(payload.t)) {
          this.#dispatchQueue.enqueue({
            source: conn.kind,
            ...(conn.applicationId ? { applicationId: conn.applicationId } : {}),
            shardId: conn.shardId,
            totalShards: conn.totalShards,
            type: payload.t,
            data: payload.d,
            meta: { session: conn.sessionId, seq: typeof payload.s === "number" ? payload.s : conn.seq },
            receivedAt: now,
            ...(voiceObserved ? { voiceObserved: true, voiceChange } : {}),
            ...(channelOccupants ? { channelOccupants } : {}),
          });
        }
        return;
      }
    }
  }

  #authenticate(conn: ManagedConnection): void {
    if (this.#canResume(conn)) {
      conn.state = "resuming";
      this.#send(conn, {
        op: GatewayOp.RESUME,
        d: {
          token: conn.token,
          session_id: conn.sessionId,
          seq: conn.seq,
        },
      });
      return;
    }

    if (!this.#consumeIdentifyBudget(conn)) {
      const until = conn.exhaustedUntil!;
      this.#clearTimers(conn);
      const ws = conn.ws;
      conn.ws = null;
      conn.live = false;
      conn.handshakeStartedAt = null;
      try {
        ws?.close(1000, "identify_budget_exhausted");
      } catch {}
      conn.state = "exhausted";
      conn.nextReconnectAt = until;
      conn.statusDetail = exhaustedDetail(until);
      if (conn.kind === "app") {
        this.#reportAppState(conn, "offline", conn.statusDetail);
      }
      console.error(
        JSON.stringify({
          type: conn.kind === "shared" ? "cf_shared_gateway_identify_budget" : "cf_app_gateway_identify_budget",
          bucket: this.#bucketName,
          ...(conn.kind === "shared"
            ? { shardId: conn.shardId, totalShards: conn.totalShards }
            : { applicationId: conn.applicationId }),
          identifies: conn.identifies.length,
          until: new Date(until).toISOString(),
        }),
      );
      return;
    }

    conn.state = "identifying";
    conn.presenceUnsent = false;
    const intents = conn.kind === "shared" ? this.#sharedEffectiveIntents(conn) : conn.intents;
    this.#send(conn, {
      op: GatewayOp.IDENTIFY,
      d: {
        token: conn.token,
        intents,
        properties: { os: "cloudflare-workers", browser: "camel-bots", device: "camel-bots" },
        shard: [conn.shardId, conn.totalShards],
        ...(conn.presence ? { presence: presencePayload(conn.presence) } : {}),
      },
    });
  }

  #onClose(conn: ManagedConnection, code: number): void {
    conn.live = false;
    conn.handshakeStartedAt = null;
    conn.ws = null;
    this.#clearTimers(conn);
    conn.lastCloseCode = code;

    if (this.#rotating) {
      return;
    }
    if (conn.stopped || this.#stopped) {
      conn.state = "stopped";
      return;
    }

    // 4004 for BYO apps: invalid token -> needs_token, stop retrying.
    if (code === 4004 && conn.kind === "app" && conn.applicationId) {
      conn.stopped = true;
      this.#clearStateReportTimer(conn);
      conn.desiredState = null;
      conn.reportDueAt = null;
      conn.pendingIntentRefused = [];
      this.#releasePresences(conn);
      conn.state = "needs_token";
      conn.statusDetail = "Discord refused the bot token (4004)";
      this.#clearSession(conn);
      if (this.#onAppNeedsToken) {
        conn.pendingNeedsToken = {
          applicationId: conn.applicationId,
          generation: conn.generation,
          code: 4004,
          detail: conn.statusDetail,
        };
        this.#flushNeedsToken(conn);
      }
      return;
    }

    // 4014: disallowed privileged intent -> drop refused intent and retry immediately.
    if (code === 4014) {
      if (conn.kind === "shared") {
        const from = this.#sharedEffectiveIntents(conn);
        const to = withoutRefusedIntent(from);
        if (to !== from) {
          conn.refused = { intents: (conn.refused?.intents ?? 0) | (from & ~to), at: this.#now() };
          console.error(JSON.stringify({ type: "cf_shared_gateway_intent_refused", shardId: conn.shardId, from, to }));
          this.#reportSharedStatus(conn, { kind: "fatal", code, intents: from });
          this.#clearSession(conn);
          this.#scheduleReconnect(conn, 0);
          return;
        }
      } else {
        const nextIntents = withoutRefusedIntent(conn.intents);
        if (nextIntents !== conn.intents) {
          const refusedIntent = refusedIntentName(conn.intents);
          const previousIntents = conn.intents;
          conn.intents = nextIntents;
          if (refusedIntent === "GUILD_PRESENCES") this.#releasePresences(conn);
          conn.statusDetail = `Discord refused ${refusedIntent} (4014); retrying without it`;
          this.#clearSession(conn);
          if (this.#onAppIntentRefused && conn.applicationId) {
            const event: AppIntentRefusedEvent = {
              applicationId: conn.applicationId,
              generation: conn.generation,
              previousIntents,
              nextIntents,
              refusedIntent,
              code: 4014,
            };
            const existingIdx = conn.pendingIntentRefused.findIndex((e) => e.refusedIntent === refusedIntent);
            if (existingIdx >= 0) conn.pendingIntentRefused[existingIdx] = event;
            else conn.pendingIntentRefused.push(event);
            this.#flushIntentRefused(conn);
          }
          conn.reconnectAttempts = 0;
          this.#scheduleReconnect(conn, 0);
          return;
        }
      }
    }

    if (FATAL_CLOSE_CODES.has(code)) {
      conn.stopped = true;
      this.#releasePresences(conn);
      conn.state = "fatal";
      this.#clearSession(conn);
      if (conn.kind === "shared") {
        conn.fatal = { code, at: this.#now(), shard: shardPair(conn.shardId, conn.totalShards) };
        console.error(
          JSON.stringify({
            type: "cf_shared_gateway_fatal",
            shardId: conn.shardId,
            totalShards: conn.totalShards,
            code,
            intents: conn.intents,
            ...(code === 4011 ? { action: SHARDING_REQUIRED_ACTION } : {}),
          }),
        );
        this.#reportSharedStatus(conn, { kind: "fatal", code, intents: conn.intents });
      } else {
        conn.statusDetail =
          code === 4014
            ? "Discord refused all remaining gateway intents (4014)"
            : `Discord closed the connection with fatal code ${code}`;
        this.#reportAppState(conn, "offline", conn.statusDetail);
      }
      return;
    }

    if (NEW_SESSION_CLOSE_CODES.has(code)) {
      this.#clearSession(conn);
    }

    if (conn.kind === "shared") {
      if (code !== RECONNECT_CLOSE) {
        this.#reportSharedStatus(conn, { kind: "closed", code });
      }
    } else {
      conn.statusDetail = `Discord closed the connection (${code})`;
    }
    this.#scheduleReconnect(conn);
  }

  #startHeartbeat(conn: ManagedConnection, intervalMs: number): void {
    this.#clearHeartbeatTimer(conn);
    conn.acked = true;
    if (!this.#useInternalTimers) return;
    const ws = conn.ws;
    if (!ws) return;

    const beat = () => {
      if (this.#connections.get(conn.id) !== conn || conn.ws !== ws || ws.readyState !== WS_OPEN) return;
      if (!conn.acked) {
        if (conn.kind === "shared") {
          this.#reportSharedStatus(conn, { kind: "stalled" });
        } else {
          conn.statusDetail = "Discord stopped answering heartbeats";
        }
        this.#reconnectConnection(conn, true);
        return;
      }
      this.#sendHeartbeat(conn);
    };

    const firstDelay = this.#jitter ? Math.max(10, Math.floor(intervalMs * Math.random())) : intervalMs;
    conn.heartbeatTimer = setTimeout(() => {
      if (this.#connections.get(conn.id) !== conn || conn.ws !== ws) return;
      beat();
      if (this.#connections.get(conn.id) === conn && conn.ws === ws && !conn.stopped && !this.#rotating) {
        conn.heartbeatTimer = setInterval(beat, intervalMs);
        (conn.heartbeatTimer as unknown as { unref?: () => void }).unref?.();
      }
    }, firstDelay);
    (conn.heartbeatTimer as unknown as { unref?: () => void }).unref?.();
  }

  #sendHeartbeat(conn: ManagedConnection): void {
    if (!conn.ws || conn.ws.readyState !== WS_OPEN) return;
    conn.acked = false;
    conn.lastHeartbeatSentAt = this.#now();
    this.#send(conn, { op: GatewayOp.HEARTBEAT, d: conn.seq });
  }

  #reconnectConnection(conn: ManagedConnection, resume: boolean, delayOverrideMs?: number): void {
    conn.live = false;
    conn.handshakeStartedAt = null;
    this.#clearTimers(conn);
    const ws = conn.ws;
    conn.ws = null;
    try {
      ws?.close(RECONNECT_CLOSE, "reconnecting");
    } catch {}
    if (!resume) this.#clearSession(conn);
    this.#scheduleReconnect(conn, delayOverrideMs);
  }

  #scheduleReconnect(conn: ManagedConnection, delayOverrideMs?: number): void {
    if (conn.stopped || conn.fatal || this.#stopped || this.#rotating) return;
    const attempts = conn.reconnectAttempts;
    const backoffMs =
      attempts === 0 ? 0 : Math.min(this.#reconnectMaxMs, this.#reconnectBaseMs * 2 ** (attempts - 1));
    const delayMs = Math.max(delayOverrideMs ?? 0, backoffMs);
    conn.reconnectAttempts++;
    conn.state = "reconnecting";
    conn.nextReconnectAt = this.#now() + delayMs;
    if (conn.kind === "app") {
      const reportDelayMs = delayMs === 0 && attempts === 0 ? this.#reconnectReportDelayMs : 0;
      this.#reportAppState(conn, "reconnecting", conn.statusDetail, reportDelayMs);
    }

    if (!this.#useInternalTimers) return;
    this.#clearReconnectTimer(conn);
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      if (
        this.#connections.get(conn.id) === conn &&
        !conn.stopped &&
        !conn.fatal &&
        !this.#stopped &&
        !this.#rotating &&
        !conn.ws
      ) {
        void this.#connectBatch([conn]);
      }
    }, delayMs);
    (conn.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  #teardownConnection(conn: ManagedConnection, code: number, reason: string): void {
    conn.stopped = true;
    conn.live = false;
    // Preserve terminal diagnostic states (`fatal`, `needs_token`) so fallback status & rotations never mislabel them as `stopped`.
    if (conn.state !== "fatal" && conn.state !== "needs_token") {
      conn.state = "stopped";
    }
    this.#clearStateReportTimer(conn);
    conn.desiredState = null;
    conn.reportDueAt = null;
    conn.pendingNeedsToken = null;
    conn.pendingIntentRefused = [];
    this.#releasePresences(conn);
    this.#pendingSocketOpens.get(conn)?.complete();
    this.#pendingSocketOpens.delete(conn);
    this.#clearTimers(conn);
    const ws = conn.ws;
    conn.ws = null;
    try {
      ws?.close(code, reason);
    } catch {}
  }

  #releasePresences(conn: ManagedConnection): void {
    if (!conn.presences) return;
    conn.presences = null;
    if (conn.applicationId) this.#presenceFeed.stop(conn.applicationId);
  }

  #sharedEffectiveIntents(conn: ManagedConnection): number {
    return conn.intents & ~(conn.refused?.intents ?? 0);
  }

  #retrySharedRefusedIntents(conn: ManagedConnection): void {
    if (conn.refused && this.#now() - conn.refused.at >= INTENT_RETRY_MS) {
      conn.refused = null;
    }
  }

  #pruneIdentifyHistory(conn: ManagedConnection, now: number): number {
    while (conn.identifies.length > 0 && conn.identifies[0]! <= now - DAY_MS) conn.identifies.shift();
    return conn.identifies.length;
  }

  #consumeIdentifyBudget(conn: ManagedConnection): boolean {
    const now = this.#now();
    this.#pruneIdentifyHistory(conn, now);
    if (conn.identifies.length >= this.#identifiesPerDay) {
      conn.exhaustedUntil = conn.identifies[0]! + DAY_MS;
      this.#durableDirty = true;
      return false;
    }
    conn.identifies.push(now);
    conn.exhaustedUntil = null;
    this.#durableDirty = true;
    // Persist IDENTIFY budget promptly so a crash before the 3-min periodic checkpoint never forgets the attempt.
    if (this.#onCheckpoint && this.#bootstrapped) {
      this.#lastCheckpointAt = now;
      this.#durableDirty = false;
      this.#waitUntil(Promise.resolve(this.#onCheckpoint(this.checkpoint(false, false))).catch((err) => {
        this.#durableDirty = true;
        this.#onError(err);
      }));
    }
    return true;
  }

  #canResume(conn: ManagedConnection): boolean {
    return conn.sessionId !== null && conn.seq !== null;
  }

  #clearSession(conn: ManagedConnection): void {
    conn.sessionId = null;
    conn.resumeGatewayUrl = null;
    conn.seq = null;
    conn.sessionShard = null;
  }

  #send(conn: ManagedConnection, payload: GatewayPayload): void {
    if (conn.ws?.readyState === WS_OPEN) {
      conn.ws.send(JSON.stringify(payload));
    }
  }

  #clearHeartbeatTimer(conn: ManagedConnection): void {
    if (conn.heartbeatTimer !== null) {
      clearTimeout(conn.heartbeatTimer);
      clearInterval(conn.heartbeatTimer);
      conn.heartbeatTimer = null;
    }
  }

  #clearReconnectTimer(conn: ManagedConnection): void {
    if (conn.reconnectTimer !== null) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
  }

  #clearTimers(conn: ManagedConnection): void {
    this.#clearHeartbeatTimer(conn);
    this.#clearReconnectTimer(conn);
  }

  // --- Shared status reporting (serialized with retries) ---

  #clearSharedReportTimer(): void {
    if (this.#sharedReportTimer !== null) {
      clearTimeout(this.#sharedReportTimer);
      this.#sharedReportTimer = null;
    }
  }

  #armSharedReportTimer(delayMs: number): void {
    this.#clearSharedReportTimer();
    if (!this.#useInternalTimers) return;
    this.#sharedReportTimer = setTimeout(() => {
      this.#sharedReportTimer = null;
      this.#flushSharedStatusReports();
    }, Math.max(0, delayMs));
    (this.#sharedReportTimer as unknown as { unref?: () => void }).unref?.();
  }

  #reportSharedStatus(conn: ManagedConnection, event: Omit<SharedGatewayStatusEvent, "shardId" | "totalShards">): void {
    if (!this.#onSharedStatus) return;
    if (this.#pendingSharedReports.length >= 32) this.#pendingSharedReports.shift();
    this.#pendingSharedReports.push({
      event: { ...event, shardId: conn.shardId, totalShards: conn.totalShards },
      tries: 0,
      nextRetryAt: this.#now(),
    });
    this.#flushSharedStatusReports();
  }

  #flushSharedStatusReports(): void {
    if (!this.#onSharedStatus || this.#sharedReportInFlight || this.#pendingSharedReports.length === 0) return;
    const head = this.#pendingSharedReports[0]!;
    const remaining = head.nextRetryAt - this.#now();
    if (remaining > 0) {
      this.#armSharedReportTimer(remaining);
      return;
    }
    this.#clearSharedReportTimer();
    this.#sharedReportInFlight = true;
    this.#trackReport(this.#drainSharedStatusReports());
  }

  async #drainSharedStatusReports(): Promise<void> {
    try {
      while (this.#onSharedStatus && this.#pendingSharedReports.length > 0) {
        const item = this.#pendingSharedReports[0]!;
        const remaining = item.nextRetryAt - this.#now();
        if (remaining > 0) {
          this.#armSharedReportTimer(remaining);
          break;
        }
        try {
          await this.#onSharedStatus(item.event);
          this.#pendingSharedReports.shift();
        } catch (error) {
          const delayMs = DISPATCH_RETRY_DELAYS_MS[item.tries];
          const retryable = !(error instanceof GatewayForwardError) || error.retryable;
          if (delayMs === undefined || !retryable) {
            this.#pendingSharedReports.shift();
            this.#onError(error);
            continue;
          }
          item.tries++;
          item.nextRetryAt = this.#now() + delayMs;
          this.#armSharedReportTimer(delayMs);
          break;
        }
      }
    } finally {
      this.#sharedReportInFlight = false;
    }
  }

  // --- BYO app state / needs_token / intent_refused reporting (serialized per connection) ---

  #clearStateReportTimer(conn: ManagedConnection): void {
    if (conn.stateReportTimer !== null) {
      clearTimeout(conn.stateReportTimer);
      conn.stateReportTimer = null;
    }
  }

  #isActiveAppConnection(conn: ManagedConnection): boolean {
    return (
      !this.#stopped &&
      conn.kind === "app" &&
      Boolean(conn.applicationId) &&
      conn.state !== "stopped" &&
      conn.state !== "needs_token" &&
      this.#connections.get(conn.id) === conn
    );
  }

  #armStateReportTimer(conn: ManagedConnection, delayMs: number): void {
    this.#clearStateReportTimer(conn);
    if (!this.#useInternalTimers) return;
    conn.stateReportTimer = setTimeout(() => {
      conn.stateReportTimer = null;
      if (!this.#isActiveAppConnection(conn) || !conn.desiredState) return;
      if (conn.reportDueAt !== null) {
        const remaining = conn.reportDueAt - this.#now();
        if (remaining > 0) {
          this.#armStateReportTimer(conn, remaining);
          return;
        }
        conn.reportDueAt = null;
      }
      this.#flushAppState(conn);
    }, delayMs);
    (conn.stateReportTimer as unknown as { unref?: () => void }).unref?.();
  }

  #reportAppState(
    conn: ManagedConnection,
    state: AppGatewayStateEvent["state"],
    detail: string | null,
    delayMs = 0,
    meta?: { resumed?: boolean; identified?: boolean },
  ): void {
    if (!this.#onAppGatewayState || !this.#isActiveAppConnection(conn)) return;
    const key = `${state}\0${detail ?? ""}`;
    // Always post fresh IDENTIFY (`identified: true`) even if previously reported `connected`, so voice cleans up stale calls.
    const forceSend = meta?.identified === true;
    conn.desiredState = { state, detail, key: forceSend ? `${key}\0id:${this.#now()}` : key, ...meta };
    this.#clearStateReportTimer(conn);
    conn.reportDueAt = null;

    if (delayMs > 0) {
      if (!forceSend && conn.reportedState === key && !conn.reportInFlight) return;
      conn.reportDueAt = this.#now() + delayMs;
      this.#armStateReportTimer(conn, delayMs);
      return;
    }

    this.#flushAppState(conn);
  }

  #flushAppState(conn: ManagedConnection): void {
    if (!this.#onAppGatewayState || conn.reportInFlight) return;
    if (!this.#isActiveAppConnection(conn) || !conn.desiredState) return;
    if (conn.reportDueAt !== null) {
      if (this.#now() < conn.reportDueAt) return;
      conn.reportDueAt = null;
      this.#clearStateReportTimer(conn);
    }
    const normalizedKey = `${conn.desiredState.state}\0${conn.desiredState.detail ?? ""}`;
    if (conn.desiredState.identified !== true && conn.reportedState === normalizedKey) return;

    conn.reportInFlight = true;
    const task = this.#drainAppStateReports(conn);
    conn.reportPromise = task;
    this.#trackReport(task);
  }

  async #drainAppStateReports(conn: ManagedConnection): Promise<void> {
    try {
      while (this.#isActiveAppConnection(conn) && this.#onAppGatewayState) {
        const target = conn.desiredState;
        if (!target) break;
        if (conn.reportDueAt !== null) {
          if (this.#now() < conn.reportDueAt) break;
          conn.reportDueAt = null;
          this.#clearStateReportTimer(conn);
        }
        const normalizedKey = `${target.state}\0${target.detail ?? ""}`;
        if (target.identified !== true && conn.reportedState === normalizedKey) break;
        try {
          await this.#onAppGatewayState({
            applicationId: conn.applicationId!,
            generation: conn.generation,
            state: target.state,
            detail: target.detail,
            ...(target.resumed !== undefined ? { resumed: target.resumed } : {}),
            ...(target.identified !== undefined ? { identified: target.identified } : {}),
          });
        } catch (error) {
          conn.reportedState = null;
          this.#onError(error);
          if (!conn.desiredState || conn.desiredState.key === target.key) break;
          continue;
        }
        if (!this.#isActiveAppConnection(conn)) break;
        conn.reportedState = normalizedKey;
        if (conn.desiredState?.key === target.key) {
          conn.desiredState = { ...target, identified: false };
          break;
        }
      }
    } finally {
      conn.reportInFlight = false;
      conn.reportPromise = null;
    }
  }

  #flushNeedsToken(conn: ManagedConnection): void {
    if (!this.#onAppNeedsToken || conn.needsTokenInFlight || !conn.pendingNeedsToken) return;
    if (this.#stopped || this.#connections.get(conn.id) !== conn || conn.state !== "needs_token") return;
    conn.needsTokenInFlight = true;
    const event = conn.pendingNeedsToken;
    const pendingReport = conn.reportPromise;
    this.#trackReport(
      (async () => {
        try {
          if (pendingReport) await pendingReport.catch(() => {});
          if (
            this.#stopped ||
            this.#connections.get(conn.id) !== conn ||
            conn.state !== "needs_token" ||
            conn.pendingNeedsToken !== event
          ) {
            return;
          }
          await this.#onAppNeedsToken!(event);
          if (conn.pendingNeedsToken === event) conn.pendingNeedsToken = null;
        } catch (error) {
          this.#onError(error);
        } finally {
          conn.needsTokenInFlight = false;
        }
      })(),
    );
  }

  #flushIntentRefused(conn: ManagedConnection): void {
    if (!this.#onAppIntentRefused || conn.intentRefusedInFlight || conn.pendingIntentRefused.length === 0) return;
    if (this.#stopped || this.#connections.get(conn.id) !== conn || conn.state === "stopped") return;
    conn.intentRefusedInFlight = true;
    this.#trackReport(
      (async () => {
        try {
          while (
            !this.#stopped &&
            this.#connections.get(conn.id) === conn &&
            conn.state !== "stopped" &&
            conn.pendingIntentRefused.length > 0 &&
            this.#onAppIntentRefused
          ) {
            const event = conn.pendingIntentRefused[0]!;
            try {
              await this.#onAppIntentRefused(event);
            } catch (error) {
              this.#onError(error);
              break;
            }
            if (conn.pendingIntentRefused[0] === event) conn.pendingIntentRefused.shift();
          }
        } finally {
          conn.intentRefusedInFlight = false;
        }
      })(),
    );
  }
}
