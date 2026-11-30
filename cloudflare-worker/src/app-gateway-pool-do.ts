/**
 * Sharded Durable Object pool for bring-your-own (BYO) Discord application Gateways.
 *
 * Replaces AWS ECS leased gateway nodes for ~2,887 BYO Discord apps with a fixed pool of
 * Durable Objects (`app-pool-0` .. `app-pool-15`, ~180 outbound WebSockets per DO):
 *
 * - Deterministic sharding: `appPoolIndex(applicationId, poolCount)` hashes `application_id % poolCount`
 *   so every BYO app maps to exactly one pool DO with zero database lease coordination.
 * - Uses DO `alarm()` every 60 s to reconcile its owned slice of ready BYO apps (pulled via a configured
 *   fetch hook / control-plane endpoint, or pushed via `POST /reconcile` from a Cloudflare Cron Trigger).
 * - Connects new apps, disconnects removed/unready apps, updates presence in-place on `OP 3`, reconnects
 *   on token/generation/intent changes, and persists per-app resume state (`session_id`, `resume_gateway_url`,
 *   `seq`) in DO storage so evictions resume seamlessly.
 * - Handles Discord close codes:
 *   - `4004` (invalid token): stops retrying, clears session, marks `needs_token`, invokes status callback/hook.
 *   - `4014` (disallowed privileged intent): drops the refused intent (`GUILD_PRESENCES` -> `GUILD_MEMBERS` ->
 *     `MESSAGE_CONTENT`), notifies callback/hook, and schedules a reconnect without it.
 * - Exposes `POST /reconcile`, `POST /presence`, `POST /presence/read` (ctx.discord.getPresence), `POST /command`,
 *   `POST /stop`, and `GET /status`.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { PresenceFeed, Presences, presencesOff } from "../../src/discord/presences.ts";
import { VoiceStates, type VoiceChange, type VoiceOccupant } from "../../src/discord/server-events.ts";
import { HostError } from "../../src/discord/manage.ts";
import { limitHit } from "../../src/ops/limit-hits.ts";
import type { MemberPresence } from "../../src/types.ts";
import {
  BoundedDispatchQueue,
  DAY_MS,
  DEFAULT_GATEWAY_URL,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  EDGE_INTENTS,
  FATAL_CLOSE_CODES,
  FORWARDED_GATEWAY_EVENTS,
  GatewayOp,
  Intents,
  NEW_SESSION_CLOSE_CODES,
  RECONNECT_CLOSE,
  WS_CONNECTING,
  WS_OPEN,
  appIntents,
  buildGatewayUrl,
  clearPresencePayload,
  createDispatchForwarder,
  decodeWsData,
  defaultCreateWebSocket,
  presencePayload,
  withoutRefusedIntent,
  type DurableObjectStateLike,
  type DurableObjectStorageLike,
  type FetcherLike,
  type GatewayConnectionState,
  type GatewayDispatchEnvelope,
  type GatewayPayload,
  type Presence,
  type WebSocketFactory,
  type WebSocketLike,
} from "./gateway-do.ts";

export const DEFAULT_POOL_COUNT = 16;
export const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;
export const DEFAULT_CONNECT_CONCURRENCY = 4;
export const DEFAULT_IDENTIFIES_PER_DAY = 50;
export const DEFAULT_RECONNECT_REPORT_DELAY_MS = 5_000;
const DEFAULT_CONNECT_WAVE_DELAY_MS = 250;
const MAX_ALARM_RECONNECTS = 32;
const DEFAULT_MAX_PRESENCES_PER_APP = 500;
const LOGGED_APP_IDS = 10;
/** Presence reads one connection asks Discord for (op 8) a minute: half of Discord's 120 messages, so it stays up. */
export const PRESENCE_ASKS_PER_MINUTE = 60;

/**
 * Deterministic pool assignment (`application_id % poolCount`).
 * Uses exact BigInt modulo for Discord Snowflakes (decimal unsigned 64-bit integers) and falls back to
 * FNV-1a 32-bit hashing for any non-numeric identifier.
 */
export function appPoolIndex(applicationId: string, poolCount = DEFAULT_POOL_COUNT): number {
  if (!Number.isInteger(poolCount) || poolCount < 1) {
    throw new Error(`poolCount must be a positive integer, got ${poolCount}`);
  }
  if (/^\d+$/.test(applicationId)) {
    return Number(BigInt(applicationId) % BigInt(poolCount));
  }
  let hash = 2166136261;
  for (let i = 0; i < applicationId.length; i++) {
    hash ^= applicationId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % poolCount;
}

export function appPoolName(applicationId: string, poolCount = DEFAULT_POOL_COUNT): string {
  return `app-pool-${appPoolIndex(applicationId, poolCount)}`;
}

/** Partitions a list of apps into their deterministic pool buckets (`0 .. poolCount - 1`). */
export function partitionAppsByPool<T extends { applicationId: string }>(
  apps: readonly T[],
  poolCount = DEFAULT_POOL_COUNT,
): Map<number, T[]> {
  const buckets = new Map<number, T[]>();
  for (let i = 0; i < poolCount; i++) buckets.set(i, []);
  for (const app of apps) {
    buckets.get(appPoolIndex(app.applicationId, poolCount))!.push(app);
  }
  return buckets;
}

export interface PoolAppSpec {
  applicationId: string;
  token: string;
  generation: number;
  /** Explicit gateway intents bitmask; derived from `flags` + `readsPresence` if omitted. */
  intents?: number;
  flags?: number;
  readsPresence?: boolean;
  botUserId?: string;
  name?: string;
  owner?: string;
  presence?: Presence | null;
  gatewayUrl?: string;
}

/** POST /presence/read's answer (src/app/presence.ts's shape): `error` is words for the bot, `notHere` not held live. */
export type PoolPresenceAnswer = { ok: true; presence: MemberPresence } | { ok: false; error: string } | { notHere: true };

/**
 * What a reconcile is told, beyond the specs it could build. `unresolved` names apps that are ready but whose token
 * could not be opened this time: their connections are kept as they are. `complete: true` says the list is the whole
 * truth, so an empty list may disconnect everything; without it an empty list against live connections is refused
 * (a failed load must not look like "no apps").
 */
export interface PoolAppsSnapshot {
  apps: PoolAppSpec[];
  unresolved?: string[];
  complete?: boolean;
}

export interface AppPoolReconcileOptions {
  poolIndex?: number;
  poolCount?: number;
  unresolved?: readonly string[];
  complete?: boolean;
}

export interface PersistedAppSession {
  sessionId: string;
  resumeGatewayUrl: string;
  seq: number;
  generation: number;
  intents: number;
  updatedAt: number;
}

/** Per-app IDENTIFY budget, persisted so an eviction cannot refill it (Discord resets a token at 1,000 IDENTIFYs/day). */
export interface PersistedAppBudget {
  /** IDENTIFY timestamps in the last day, oldest first. */
  identifies: number[];
  /** When the app may IDENTIFY again after exhausting its budget, or null. */
  exhaustedUntil: number | null;
}

export type AppConnectionState = GatewayConnectionState | "needs_token" | "exhausted";

export interface AppConnectionStatus {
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
  /** When the next connect may happen (backoff, or the end of an exhausted IDENTIFY budget). */
  nextReconnectAt: number | null;
  /** IDENTIFYs in the last day (persisted across evictions). */
  identifiesToday: number;
  dispatchCount: number;
  lastDispatchAt: number | null;
  presence: Presence | null;
}

export interface AppPoolReconcileResult {
  poolIndex: number;
  poolCount: number;
  added: string[];
  removed: string[];
  reconnected: string[];
  presenceUpdated: string[];
  unchanged: string[];
  /** Apps named `unresolved` whose existing connection was left as it was. */
  kept: string[];
  ignoredOtherPool: number;
  total: number;
  /** True when the reconcile changed nothing because an empty list arrived without `complete: true`. */
  skipped: boolean;
}

export interface AppPoolStatus {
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
  apps: Record<string, AppConnectionStatus>;
}

export interface AppNeedsTokenEvent {
  applicationId: string;
  generation: number;
  code: number;
  detail: string;
}

export interface AppIntentRefusedEvent {
  applicationId: string;
  generation: number;
  previousIntents: number;
  nextIntents: number;
  refusedIntent: "GUILD_PRESENCES" | "GUILD_MEMBERS" | "MESSAGE_CONTENT";
  code: 4014;
}

/**
 * One app's gateway as its record says it (`discord_apps.gateway_state`, DiscordApps.setGateway): `connected` on READY
 * and RESUMED, `reconnecting` on a close, a stall or a zombie socket (with why), `offline` when it stops trying (the
 * IDENTIFY budget, a fatal close). What the Node gateways recorded on every transition (src/discord/app-gateways.ts),
 * and what bot pages, owner notices and the watcher read. 4004 goes as `needs_token` (AppNeedsTokenEvent).
 */
export interface AppGatewayStateEvent {
  applicationId: string;
  generation: number;
  state: "connected" | "reconnecting" | "offline";
  detail: string | null;
}

export interface AppGatewayPoolControllerOptions {
  storage: DurableObjectStorageLike;
  waitUntil?: (promise: Promise<unknown>) => void;
  poolIndex?: number;
  poolCount?: number;
  reconcileIntervalMs?: number;
  handshakeTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Grace period before reporting `reconnecting` on an immediate (0 ms) reconnect, skipping noise from fast resumes. */
  reconnectReportDelayMs?: number;
  /** Legacy name for connectBatchSize. */
  connectConcurrency?: number;
  connectBatchSize?: number;
  connectWaveDelayMs?: number;
  dispatchConcurrency?: number;
  maxQueuedDispatches?: number;
  maxPresencesPerApp?: number;
  identifiesPerDay?: number;
  jitter?: boolean;
  useInternalTimers?: boolean;
  now?: () => number;
  createWebSocket?: WebSocketFactory;
  /**
   * Optional pull-based source of ready BYO apps for this pool, invoked from the alarm. A bare array is treated as a
   * complete list; a `PoolAppsSnapshot` says so itself.
   */
  fetchApps?: (poolIndex: number, poolCount: number) => Promise<PoolAppSpec[] | PoolAppsSnapshot>;
  onDispatch?: (envelope: GatewayDispatchEnvelope) => void | Promise<void>;
  onNeedsToken?: (event: AppNeedsTokenEvent) => void | Promise<void>;
  onIntentRefused?: (event: AppIntentRefusedEvent) => void | Promise<void>;
  /** Each change of an app's gateway state (deduplicated per connection): recorded on the app by the control plane. */
  onGatewayState?: (event: AppGatewayStateEvent) => void | Promise<void>;
  onError?: (error: unknown) => void;
}

interface DesiredGatewayState {
  state: AppGatewayStateEvent["state"];
  detail: string | null;
  key: string;
}

interface ManagedAppConnection {
  applicationId: string;
  token: string;
  generation: number;
  intents: number;
  /** Original requested intents before any 4014 downgrade, so reconcile doesn't undo a 4014 retry. */
  requestedIntents: number;
  gatewayUrl: string;
  presence: Presence | null;
  presenceKey: string;
  presenceUnsent: boolean;
  presences: Presences | null;
  /** Per-app voice channel occupancy, seeded by raw GUILD_CREATE before envelope trimming. */
  voiceStates: VoiceStates;
  /** The bot's released version asks for presences (its manifest's `presence`): what a presence read refusal says. */
  readsPresence: boolean;
  /** When this connection last asked Discord for a presence (op 8), within the last minute. */
  presenceAsks: number[];
  botUserId: string | null;

  ws: WebSocketLike | null;
  state: AppConnectionState;
  live: boolean;
  stopped: boolean;

  sessionId: string | null;
  resumeGatewayUrl: string | null;
  seq: number | null;
  persistedSeq: number | null;

  heartbeatIntervalMs: number | null;
  heartbeatTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  acked: boolean;
  lastHeartbeatSentAt: number | null;
  lastHeartbeatAckAt: number | null;
  handshakeStartedAt: number | null;

  reconnectAttempts: number;
  nextReconnectAt: number | null;
  lastCloseCode: number | null;
  statusDetail: string | null;
  /** The last (state, detail) acknowledged by onGatewayState, so the same state is not reported twice. */
  reportedState: string | null;
  /** Latest state waiting to be reported to the control plane (coalesced and serialized per connection). */
  desiredState: DesiredGatewayState | null;
  /** True while a single serialized onGatewayState call is in flight for this connection. */
  reportInFlight: boolean;
  /** Active state-report drain promise, awaited before 4004 needs_token so it cannot overwrite offline. */
  reportPromise: Promise<void> | null;
  /** Earliest timestamp a deferred `reconnecting` report may flush (grace period for fast 0 ms reconnects). */
  reportDueAt: number | null;
  /** Timer that flushes a deferred `reconnecting` report once its grace period expires. */
  stateReportTimer: ReturnType<typeof setTimeout> | null;
  /** Pending 4004 `needs_token` report waiting to be acknowledged by `onNeedsToken` (retried in `onAlarm()`). */
  pendingNeedsToken: AppNeedsTokenEvent | null;
  needsTokenInFlight: boolean;
  /** Pending 4014 `intent_refused` reports waiting to be acknowledged by `onIntentRefused` (retried in `onAlarm()`). */
  pendingIntentRefused: AppIntentRefusedEvent[];
  intentRefusedInFlight: boolean;
  dispatchCount: number;
  lastDispatchAt: number | null;

  /** IDENTIFYs in the last day, oldest first (persisted under `app_budget:<id>`). */
  identifies: number[];
  /** Set while the app waits for IDENTIFY budget; the alarm reconnects it once this passes. */
  exhaustedUntil: number | null;
}

interface PendingSocketOpen {
  promise: Promise<void>;
  complete: () => void;
}

const POOL_CONFIG_KEY = "pool_config";
const SESSION_PREFIX = "app_session:";
const BUDGET_PREFIX = "app_budget:";

function sessionStorageKey(applicationId: string): string {
  return `${SESSION_PREFIX}${applicationId}`;
}

function budgetStorageKey(applicationId: string): string {
  return `${BUDGET_PREFIX}${applicationId}`;
}

function normalizeAppsSnapshot(result: PoolAppSpec[] | PoolAppsSnapshot): Required<PoolAppsSnapshot> {
  if (Array.isArray(result)) return { apps: result, unresolved: [], complete: true };
  return {
    apps: Array.isArray(result.apps) ? result.apps : [],
    unresolved: Array.isArray(result.unresolved) ? result.unresolved : [],
    complete: result.complete === true,
  };
}

function resolveIntents(spec: PoolAppSpec): number {
  if (typeof spec.intents === "number") return spec.intents;
  if (typeof spec.flags === "number") return appIntents(spec.flags, spec.readsPresence === true);
  return EDGE_INTENTS;
}

function presenceSignature(presence: Presence | null | undefined): string {
  return JSON.stringify(presence ?? null);
}

function exhaustedDetail(until: number): string {
  return `Daily IDENTIFY budget exhausted for this app; connects again after ${new Date(until).toISOString()}`;
}

function refusedIntentName(previousIntents: number): "GUILD_PRESENCES" | "GUILD_MEMBERS" | "MESSAGE_CONTENT" {
  if ((previousIntents & Intents.GUILD_PRESENCES) !== 0) return "GUILD_PRESENCES";
  if ((previousIntents & Intents.GUILD_MEMBERS) !== 0) return "GUILD_MEMBERS";
  return "MESSAGE_CONTENT";
}

/**
 * Pure controller managing one shard (`app-pool-N`) of BYO Discord application Gateways.
 */
export class AppGatewayPoolController {
  readonly #storage: DurableObjectStorageLike;
  readonly #waitUntil: (promise: Promise<unknown>) => void;
  readonly #now: () => number;
  readonly #createWebSocket: WebSocketFactory;
  readonly #fetchApps?: (poolIndex: number, poolCount: number) => Promise<PoolAppSpec[] | PoolAppsSnapshot>;
  readonly #dispatchQueue?: BoundedDispatchQueue;
  readonly #onNeedsToken?: (event: AppNeedsTokenEvent) => void | Promise<void>;
  readonly #onIntentRefused?: (event: AppIntentRefusedEvent) => void | Promise<void>;
  readonly #onGatewayState?: (event: AppGatewayStateEvent) => void | Promise<void>;
  readonly #onError: (error: unknown) => void;

  readonly #reconcileIntervalMs: number;
  readonly #handshakeTimeoutMs: number;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  readonly #reconnectReportDelayMs: number;
  readonly #connectBatchSize: number;
  readonly #connectWaveDelayMs: number;
  readonly #maxPresencesPerApp: number;
  readonly #identifiesPerDay: number;
  readonly #jitter: boolean;
  readonly #useInternalTimers: boolean;

  #poolIndex: number;
  #poolCount: number;
  readonly #explicitPoolCount: boolean;
  #loaded = false;
  #loadPromise: Promise<void> | null = null;
  #configPersisted = false;
  #stopped = false;
  #stopGeneration = 0;
  #reconcileLock: Promise<unknown> | null = null;
  #lastReconcileAt: number | null = null;
  #lastBudgetSweepAt: number | null = null;
  #alarmScheduledAt: number | null = null;

  readonly #connections = new Map<string, ManagedAppConnection>();
  // Reconcile, the watchdog, and retry timers share the same socket-open waves.
  readonly #pendingSocketOpens = new Map<ManagedAppConnection, PendingSocketOpen>();
  #openingSockets = false;
  #nextConnectWaveAt = 0;
  readonly #presenceFeed: PresenceFeed;

  constructor(options: AppGatewayPoolControllerOptions) {
    this.#storage = options.storage;
    this.#waitUntil = options.waitUntil ?? ((p) => { void p.catch(() => {}); });
    this.#now = options.now ?? (() => Date.now());
    this.#createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.#fetchApps = options.fetchApps;
    this.#onNeedsToken = options.onNeedsToken;
    this.#onIntentRefused = options.onIntentRefused;
    this.#onGatewayState = options.onGatewayState;
    this.#onError =
      options.onError ??
      ((err) => {
        const msg =
          err instanceof Error
            ? err.message
            : typeof err === "object" && err !== null
              ? ("message" in err && typeof (err as { message?: unknown }).message === "string" && (err as { message: string }).message) ||
                ("error" in err && (err as { error?: unknown }).error instanceof Error && (err as { error: Error }).error.message) ||
                ("type" in err && typeof (err as { type?: unknown }).type === "string" ? `event:${(err as { type: string }).type}` : String(err))
              : String(err);
        console.error(
          JSON.stringify({
            type: "cf_app_gateway_pool_error",
            poolIndex: this.#poolIndex,
            error: msg,
          }),
        );
      });

    this.#poolIndex = options.poolIndex ?? 0;
    this.#poolCount = options.poolCount ?? DEFAULT_POOL_COUNT;
    this.#explicitPoolCount = options.poolCount !== undefined;
    this.#reconcileIntervalMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.#reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.#reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.#identifiesPerDay = options.identifiesPerDay ?? DEFAULT_IDENTIFIES_PER_DAY;
    this.#jitter = options.jitter ?? true;
    this.#useInternalTimers = options.useInternalTimers ?? true;
    this.#connectBatchSize = options.connectBatchSize ?? options.connectConcurrency ?? DEFAULT_CONNECT_CONCURRENCY;
    this.#connectWaveDelayMs = this.#useInternalTimers ? options.connectWaveDelayMs ?? DEFAULT_CONNECT_WAVE_DELAY_MS : 0;
    this.#reconnectReportDelayMs =
      options.reconnectReportDelayMs ?? (this.#useInternalTimers ? DEFAULT_RECONNECT_REPORT_DELAY_MS : 0);
    this.#maxPresencesPerApp = options.maxPresencesPerApp ?? DEFAULT_MAX_PRESENCES_PER_APP;
    if (!Number.isSafeInteger(this.#connectBatchSize) || this.#connectBatchSize < 1) {
      throw new RangeError("connectBatchSize must be a positive integer");
    }
    if (!Number.isFinite(this.#connectWaveDelayMs) || this.#connectWaveDelayMs < 0) {
      throw new RangeError("connectWaveDelayMs must be a non-negative number");
    }
    if (!Number.isFinite(this.#reconnectReportDelayMs) || this.#reconnectReportDelayMs < 0) {
      throw new RangeError("reconnectReportDelayMs must be a non-negative number");
    }
    if (!Number.isSafeInteger(this.#maxPresencesPerApp) || this.#maxPresencesPerApp < 0) {
      throw new RangeError("maxPresencesPerApp must be a non-negative integer");
    }
    if (options.onDispatch) {
      this.#dispatchQueue = new BoundedDispatchQueue({
        dispatch: options.onDispatch,
        maxConcurrency: options.dispatchConcurrency,
        maxQueued: options.maxQueuedDispatches,
        waitUntil: this.#waitUntil,
        onError: this.#onError,
        onOverflow: (stats) => {
          console.warn(JSON.stringify({ type: "cf_gateway_dispatch_queue_overflow", poolIndex: this.#poolIndex, ...stats }));
        },
      });
    }
    this.#presenceFeed = new PresenceFeed({
      deliver: async (change, key) => {
        if (!this.#dispatchQueue) return;
        const appId = key.split(":")[0] ?? "";
        if (!appId) return;
        const conn = this.#connections.get(appId);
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

  async load(): Promise<void> {
    if (this.#loaded) return;
    if (!this.#loadPromise) {
      this.#loadPromise = (async () => {
        const saved = await this.#storage.get<{ poolIndex: number; poolCount: number }>(POOL_CONFIG_KEY);
        if (saved) {
          this.#configPersisted = true;
          if (this.#poolIndex === 0 && saved.poolIndex !== 0) this.#poolIndex = saved.poolIndex;
          if (!this.#explicitPoolCount && this.#poolCount === DEFAULT_POOL_COUNT && saved.poolCount !== DEFAULT_POOL_COUNT) {
            this.#poolCount = saved.poolCount;
          } else if (this.#explicitPoolCount && saved.poolCount !== this.#poolCount) {
            await this.#storage.put(POOL_CONFIG_KEY, { poolIndex: this.#poolIndex, poolCount: this.#poolCount });
          }
        }
        this.#loaded = true;
      })().finally(() => {
        this.#loadPromise = null;
      });
    }
    await this.#loadPromise;
  }

  /**
   * Reconciles active connections against the desired ready BYO apps list.
   * Automatically filters to apps owned by `this.#poolIndex` (`appPoolIndex(id, poolCount) === poolIndex`).
   *
   * Serialized via `#reconcileLock` so overlapping `POST /reconcile` and `onAlarm()` calls never race and leak
   * duplicate WebSockets.
   *
   * Two guards keep a failed load from reading as "no apps": an app in `options.unresolved` keeps whatever connection it
   * has, and an empty list against live connections changes nothing unless `options.complete` is true.
   */
  async reconcile(
    apps: readonly PoolAppSpec[],
    options?: AppPoolReconcileOptions,
  ): Promise<AppPoolReconcileResult> {
    const stopGen = this.#stopGeneration;
    const run = () => this.#runReconcile(apps, options, stopGen);
    const prev = this.#reconcileLock;
    const current = prev ? prev.then(run, run) : run();
    const tracked = current.finally(() => {
      if (this.#reconcileLock === tracked) this.#reconcileLock = null;
    });
    this.#reconcileLock = tracked;
    return current;
  }

  async #runReconcile(
    apps: readonly PoolAppSpec[],
    options: AppPoolReconcileOptions | undefined,
    stopGen: number,
  ): Promise<AppPoolReconcileResult> {
    const emptyResult = (skipped: boolean): AppPoolReconcileResult => ({
      poolIndex: this.#poolIndex,
      poolCount: this.#poolCount,
      added: [],
      removed: [],
      reconnected: [],
      presenceUpdated: [],
      unchanged: [],
      kept: [],
      ignoredOtherPool: 0,
      total: this.#connections.size,
      skipped,
    });
    if (this.#stopGeneration !== stopGen) return emptyResult(true);

    this.#stopped = false;
    await this.load();
    if (this.#stopGeneration !== stopGen) return emptyResult(true);

    const hasPoolConfig = options?.poolIndex !== undefined || options?.poolCount !== undefined;
    if (hasPoolConfig || (!this.#configPersisted && (this.#poolIndex !== 0 || this.#poolCount !== DEFAULT_POOL_COUNT))) {
      const nextIndex = options?.poolIndex ?? this.#poolIndex;
      const nextCount = options?.poolCount ?? this.#poolCount;
      if (!this.#configPersisted || nextIndex !== this.#poolIndex || nextCount !== this.#poolCount) {
        this.#poolIndex = nextIndex;
        this.#poolCount = nextCount;
        await this.#storage.put(POOL_CONFIG_KEY, { poolIndex: this.#poolIndex, poolCount: this.#poolCount });
        this.#configPersisted = true;
      }
    }

    if (this.#poolIndex >= this.#poolCount) {
      await this.stop();
      return emptyResult(true);
    }

    const owned = new Map<string, PoolAppSpec>();
    let ignoredOtherPool = 0;
    for (const app of apps) {
      if (appPoolIndex(app.applicationId, this.#poolCount) !== this.#poolIndex) {
        ignoredOtherPool++;
        continue;
      }
      owned.set(app.applicationId, app);
    }

    const unresolved = new Set<string>();
    for (const appId of options?.unresolved ?? []) {
      if (appPoolIndex(appId, this.#poolCount) === this.#poolIndex) unresolved.add(appId);
    }

    const added: string[] = [];
    const removed: string[] = [];
    const reconnected: string[] = [];
    const presenceUpdated: string[] = [];
    const unchanged: string[] = [];
    const kept: string[] = [];

    const result = (skipped: boolean): AppPoolReconcileResult => ({
      poolIndex: this.#poolIndex,
      poolCount: this.#poolCount,
      added,
      removed,
      reconnected,
      presenceUpdated,
      unchanged,
      kept,
      ignoredOtherPool,
      total: this.#connections.size,
      skipped,
    });

    // 0. An empty list while apps are connected is what a failed load looks like. Only a caller that says the list is
    //    complete may disconnect every app (the legitimate "no ready apps left" case).
    if (owned.size === 0 && unresolved.size === 0 && this.#connections.size > 0 && options?.complete !== true) {
      console.error(
        JSON.stringify({
          type: "cf_app_gateway_pool_reconcile_suspect",
          poolIndex: this.#poolIndex,
          connections: this.#connections.size,
          reason: "empty_list_not_complete",
        }),
      );
      if (!this.#stopped) await this.#armAlarm();
      return result(true);
    }

    // 1. Disconnect apps no longer owned / ready. An unresolved app (its token could not be opened this time) keeps
    //    its connection and the spec it was connected with.
    for (const [appId, conn] of [...this.#connections.entries()]) {
      if (owned.has(appId)) continue;
      if (unresolved.has(appId)) {
        kept.push(appId);
        continue;
      }
      this.#teardownConnection(conn, 1000, "removed");
      this.#connections.delete(appId);
      await this.#storage.delete(sessionStorageKey(appId));
      // Retain pruned daily IDENTIFY budget so flapping apps (removed and re-added) cannot reset their 50/day cap.
      const now = this.#now();
      const recentIdentifies = conn.identifies.filter((t) => t > now - DAY_MS);
      const exhaustedUntil = conn.exhaustedUntil !== null && conn.exhaustedUntil > now ? conn.exhaustedUntil : null;
      if (recentIdentifies.length > 0 || exhaustedUntil !== null) {
        await this.#storage.put(budgetStorageKey(appId), {
          identifies: recentIdentifies,
          exhaustedUntil,
        } satisfies PersistedAppBudget);
      } else {
        await this.#storage.delete(budgetStorageKey(appId));
      }
      removed.push(appId);
    }
    if (unresolved.size > 0) {
      console.error(
        JSON.stringify({
          type: "cf_app_gateway_pool_apps_unresolved",
          poolIndex: this.#poolIndex,
          unresolved: unresolved.size,
          kept: kept.length,
          applicationIds: [...unresolved].slice(0, LOGGED_APP_IDS),
        }),
      );
    }

    // 2. Compare desired apps against existing connections.
    const toConnect: ManagedAppConnection[] = [];
    for (const [appId, spec] of owned) {
      if (this.#stopped) break;
      const desiredIntents = resolveIntents(spec);
      const desiredPresence = spec.presence ?? null;
      const desiredPresenceKey = presenceSignature(desiredPresence);
      const existing = this.#connections.get(appId);

      if (!existing) {
        const conn = await this.#createConnection(spec, desiredIntents);
        if (this.#stopped) break;
        this.#setConnection(appId, conn);
        toConnect.push(conn);
        added.push(appId);
        continue;
      }

      const tokenOrGenChanged = existing.generation !== spec.generation || existing.token !== spec.token;
      let requestedIntentsChanged = existing.requestedIntents !== desiredIntents;
      if (requestedIntentsChanged && !tokenOrGenChanged && desiredIntents === existing.intents) {
        // The record caught up with a 4014 downgrade (`refusedIntentFlagBits` cleared the flag): the connection already
        // runs without that intent, so adopt the request rather than IDENTIFY again for the same intents.
        existing.requestedIntents = desiredIntents;
        requestedIntentsChanged = false;
      }
      existing.readsPresence = spec.readsPresence === true;

      if (tokenOrGenChanged || requestedIntentsChanged) {
        this.#teardownConnection(existing, 1000, "reconfigured");
        await this.#storage.delete(sessionStorageKey(appId));
        const fresh = await this.#createConnection(spec, desiredIntents);
        if (this.#stopped) break;
        this.#setConnection(appId, fresh);
        toConnect.push(fresh);
        reconnected.push(appId);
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
          } else {
            existing.presenceUnsent = true;
          }
        } else {
          if (hadPresence && existing.live && existing.ws?.readyState === WS_OPEN) {
            this.#send(existing, { op: GatewayOp.PRESENCE_UPDATE, d: clearPresencePayload() });
          }
          existing.presenceUnsent = false;
        }
        presenceUpdated.push(appId);
      } else {
        unchanged.push(appId);
      }
    }

    // 3. Connect new / reconfigured apps in paced waves.
    await this.#connectBatch(toConnect);

    this.#lastReconcileAt = this.#now();
    if (!this.#stopped) await this.#armAlarm();

    return result(false);
  }

  /**
   * DO `alarm()` every 60 s:
   * 1. Pulls and reconciles this pool's slice of ready BYO apps if `fetchApps` is configured.
   * 2. Runs a health & heartbeat watchdog across every managed connection.
   */
  async onAlarm(): Promise<void> {
    await this.load();
    if (this.#poolIndex >= this.#poolCount) {
      await this.stop();
      return;
    }
    if (this.#stopped) {
      this.#alarmScheduledAt = null;
      return;
    }

    await this.#armAlarm();

    const now = this.#now();
    if (
      this.#fetchApps &&
      (this.#lastReconcileAt === null || now - this.#lastReconcileAt >= this.#reconcileIntervalMs * 2)
    ) {
      // A database or control-plane error must not skip the heartbeat and zombie loop below: the connections are
      // fine, the list is not. The next alarm pulls again.
      let snapshot: Required<PoolAppsSnapshot> | null = null;
      try {
        snapshot = normalizeAppsSnapshot(await this.#fetchApps(this.#poolIndex, this.#poolCount));
      } catch (error) {
        console.error(
          JSON.stringify({
            type: "cf_app_gateway_pool_fetch_apps_failed",
            poolIndex: this.#poolIndex,
            connections: this.#connections.size,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      if (this.#stopped) return;
      if (snapshot) {
        await this.reconcile(snapshot.apps, { unresolved: snapshot.unresolved, complete: snapshot.complete });
      }
    }

    if (
      typeof this.#storage.list === "function" &&
      (this.#lastBudgetSweepAt === null || now - this.#lastBudgetSweepAt >= 60 * 60_000)
    ) {
      this.#lastBudgetSweepAt = now;
      await this.#sweepExpiredBudgets(now).catch(() => {});
    }

    const dueReconnects: ManagedAppConnection[] = [];
    for (const conn of this.#connections.values()) {
      // Retry any state / 4004 / 4014 report that previously failed transiently, or flush a deferred reconnecting report once due.
      this.#flushState(conn);
      this.#flushNeedsToken(conn);
      this.#flushIntentRefused(conn);
      if (conn.stopped || conn.state === "needs_token" || conn.state === "fatal") {
        continue;
      }
      // Exhausted: waits for the oldest IDENTIFY to age out, then falls through to the reconnect branch below.
      if (conn.state === "exhausted" && conn.exhaustedUntil !== null && now < conn.exhaustedUntil) {
        continue;
      }

      if (!conn.ws || (conn.ws.readyState !== WS_OPEN && conn.ws.readyState !== WS_CONNECTING)) {
        if (
          dueReconnects.length < MAX_ALARM_RECONNECTS &&
          !this.#pendingSocketOpens.has(conn) &&
          (conn.nextReconnectAt === null || now >= conn.nextReconnectAt)
        ) {
          dueReconnects.push(conn);
        }
        continue;
      }

      if (!conn.live && conn.handshakeStartedAt !== null && now - conn.handshakeStartedAt >= this.#handshakeTimeoutMs) {
        conn.statusDetail = "Discord didn't finish connecting in time";
        this.#reconnectConnection(conn, this.#canResume(conn));
        continue;
      }

      if (conn.sessionId && conn.seq !== null && conn.seq !== conn.persistedSeq) {
        this.#track(this.#persistSession(conn));
      }

      if (conn.heartbeatIntervalMs !== null && conn.ws.readyState === WS_OPEN) {
        const elapsed = now - (conn.lastHeartbeatSentAt ?? 0);
        if (elapsed >= conn.heartbeatIntervalMs) {
          if (!conn.acked) {
            conn.statusDetail = "Discord stopped answering heartbeats";
            this.#reconnectConnection(conn, true);
          } else {
            this.#sendHeartbeat(conn);
          }
        }
      }
    }
    await this.#connectBatch(dueReconnects);
  }

  /** Updates a single BYO app's presence immediately when live, or queues it for READY/RESUMED. */
  setPresence(applicationId: string, presence: Presence | null): { found: boolean; sent: boolean } {
    const conn = this.#connections.get(applicationId);
    if (!conn) return { found: false, sent: false };
    const hadPresence = conn.presence !== null;
    conn.presence = presence;
    conn.presenceKey = presenceSignature(presence);
    if (!presence) {
      conn.presenceUnsent = false;
      if (hadPresence && conn.live && conn.ws?.readyState === WS_OPEN) {
        this.#send(conn, { op: GatewayOp.PRESENCE_UPDATE, d: clearPresencePayload() });
      }
      return { found: true, sent: true };
    }
    if (conn.live && conn.ws?.readyState === WS_OPEN) {
      this.#send(conn, { op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(presence) });
      conn.presenceUnsent = false;
      return { found: true, sent: true };
    }
    conn.presenceUnsent = true;
    return { found: true, sent: false };
  }

  /**
   * A member's presence, for ctx.discord.getPresence (src/discord/presences.ts): as this pool's connection keeps it, else
   * as Discord answers an op 8 on it, at most PRESENCE_ASKS_PER_MINUTE a minute per connection. `notHere`: this pool
   * doesn't hold the app's connection live.
   */
  async readPresence(applicationId: string, guild: string, user: string): Promise<PoolPresenceAnswer> {
    const conn = this.#connections.get(applicationId);
    if (!conn || !conn.live || conn.ws?.readyState !== WS_OPEN) return { notHere: true };
    if (!conn.presences) return { ok: false, error: presencesOff(applicationId, conn.readsPresence) };
    const known = conn.presences.get(guild, user);
    if (known) return { ok: true, presence: known };
    // Discord closes a connection sent more than 120 messages a minute (4008), heartbeats and presence updates
    // included: one bot reading many members it doesn't know mustn't take its own app offline.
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

  /** Complete voice channel occupant snapshot from an app's stateful VoiceStates, or null when unseeded. */
  channelOccupants(
    applicationId: string,
    guild: string,
    channel: string,
  ): { found: boolean; occupants: VoiceOccupant[] | null } {
    const conn = this.#connections.get(applicationId);
    if (!conn) return { found: false, occupants: null };
    return { found: true, occupants: conn.voiceStates.channelOccupants(guild, channel) };
  }

  /** Sends a gateway command (e.g. OP 4 voice state or OP 8 guild members) on a BYO app's live socket. */
  sendCommand(applicationId: string, op: number, d: unknown): { found: boolean; sent: boolean } {
    const conn = this.#connections.get(applicationId);
    if (!conn) return { found: false, sent: false };
    if (!conn.live || conn.ws?.readyState !== WS_OPEN) return { found: true, sent: false };
    this.#send(conn, { op, d });
    return { found: true, sent: true };
  }

  /** Stops every managed app connection and cancels the pool alarm. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#stopGeneration++;
    this.#presenceFeed.stop();
    for (const conn of this.#connections.values()) {
      this.#teardownConnection(conn, 1000, "pool_stopped");
    }
    this.#connections.clear();
    this.#alarmScheduledAt = null;
    await this.#storage.deleteAlarm();
  }

  status(): AppPoolStatus {
    const apps: Record<string, AppConnectionStatus> = {};
    let connectedCount = 0;
    let reconnectingCount = 0;
    let needsTokenCount = 0;
    let fatalCount = 0;

    for (const [appId, conn] of this.#connections) {
      if (conn.state === "connected") connectedCount++;
      else if (conn.state === "reconnecting" || conn.state === "connecting" || conn.state === "identifying" || conn.state === "resuming") {
        reconnectingCount++;
      } else if (conn.state === "needs_token") needsTokenCount++;
      else if (conn.state === "fatal" || conn.state === "exhausted") fatalCount++;

      apps[appId] = {
        applicationId: conn.applicationId,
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
        identifiesToday: conn.identifies.length,
        dispatchCount: conn.dispatchCount,
        lastDispatchAt: conn.lastDispatchAt,
        presence: conn.presence,
      };
    }

    const dispatch = this.#dispatchQueue?.stats();
    return {
      poolIndex: this.#poolIndex,
      poolCount: this.#poolCount,
      totalApps: this.#connections.size,
      connectedCount,
      reconnectingCount,
      needsTokenCount,
      fatalCount,
      lastReconcileAt: this.#lastReconcileAt,
      alarmScheduledAt: this.#alarmScheduledAt,
      dispatchInFlight: dispatch?.inFlight ?? 0,
      dispatchQueued: dispatch?.queued ?? 0,
      dispatchDropped: dispatch?.dropped ?? 0,
      dispatchRetrying: dispatch?.retrying ?? 0,
      dispatchFailed: dispatch?.failed ?? 0,
      apps,
    };
  }

  async #createConnection(spec: PoolAppSpec, intents: number): Promise<ManagedAppConnection> {
    const [saved, savedBudget] = await Promise.all([
      this.#storage.get<PersistedAppSession>(sessionStorageKey(spec.applicationId)),
      this.#storage.get<PersistedAppBudget>(budgetStorageKey(spec.applicationId)),
    ]);
    const now = this.#now();
    const identifies = Array.isArray(savedBudget?.identifies)
      ? savedBudget.identifies.filter((t) => typeof t === "number" && t > now - DAY_MS).sort((a, b) => a - b)
      : [];
    const exhaustedUntil =
      typeof savedBudget?.exhaustedUntil === "number" && savedBudget.exhaustedUntil > now ? savedBudget.exhaustedUntil : null;
    const canRestore =
      saved !== undefined &&
      saved.generation === spec.generation &&
      saved.intents === intents &&
      typeof saved.sessionId === "string" &&
      typeof saved.seq === "number";

    const presence = spec.presence ?? null;
    return {
      applicationId: spec.applicationId,
      token: spec.token,
      generation: spec.generation,
      intents,
      requestedIntents: intents,
      gatewayUrl: spec.gatewayUrl ?? DEFAULT_GATEWAY_URL,
      presence,
      presenceKey: presenceSignature(presence),
      presenceUnsent: false,
      presences: (intents & Intents.GUILD_PRESENCES) !== 0 ? new Presences({ max: this.#maxPresencesPerApp }) : null,
      voiceStates: new VoiceStates(),
      readsPresence: spec.readsPresence === true,
      presenceAsks: [],
      botUserId: spec.botUserId ?? null,
      ws: null,
      state: exhaustedUntil !== null ? "exhausted" : "idle",
      live: false,
      stopped: false,
      sessionId: canRestore ? saved.sessionId : null,
      resumeGatewayUrl: canRestore ? saved.resumeGatewayUrl : null,
      seq: canRestore ? saved.seq : null,
      persistedSeq: canRestore ? saved.seq : null,
      heartbeatIntervalMs: null,
      heartbeatTimer: null,
      reconnectTimer: null,
      acked: true,
      lastHeartbeatSentAt: null,
      lastHeartbeatAckAt: null,
      handshakeStartedAt: null,
      reconnectAttempts: 0,
      nextReconnectAt: exhaustedUntil,
      lastCloseCode: null,
      statusDetail: exhaustedUntil !== null ? exhaustedDetail(exhaustedUntil) : null,
      reportedState: null,
      desiredState: null,
      reportInFlight: false,
      reportPromise: null,
      reportDueAt: null,
      stateReportTimer: null,
      pendingNeedsToken: null,
      needsTokenInFlight: false,
      pendingIntentRefused: [],
      intentRefusedInFlight: false,
      dispatchCount: 0,
      lastDispatchAt: null,
      identifies,
      exhaustedUntil,
    };
  }

  async #connectBatch(list: readonly ManagedAppConnection[]): Promise<void> {
    if (list.length === 0 || this.#stopped) return;
    const attempts: Promise<void>[] = [];
    const now = this.#now();
    for (const conn of list) {
      if (conn.stopped || conn.ws?.readyState === WS_OPEN || conn.ws?.readyState === WS_CONNECTING) continue;
      if (conn.exhaustedUntil !== null && now < conn.exhaustedUntil) continue;
      let pending = this.#pendingSocketOpens.get(conn);
      if (!pending) {
        let complete!: () => void;
        const promise = new Promise<void>((resolve) => { complete = resolve; });
        pending = { promise, complete };
        this.#pendingSocketOpens.set(conn, pending);
      }
      attempts.push(pending.promise);
    }
    if (!this.#openingSockets && this.#pendingSocketOpens.size) {
      this.#track(this.#openSocketWaves());
    }
    await Promise.all(attempts);
  }

  async #openSocketWaves(): Promise<void> {
    this.#openingSockets = true;
    try {
      while (this.#pendingSocketOpens.size && !this.#stopped) {
        const delay = this.#nextConnectWaveAt - this.#now();
        if (this.#connectWaveDelayMs > 0 && delay > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
        }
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
      this.#openingSockets = false;
    }
  }

  #setConnection(appId: string, conn: ManagedAppConnection): void {
    const previous = this.#connections.get(appId);
    if (previous && previous !== conn) {
      this.#teardownConnection(previous, 1000, "replaced");
    }
    this.#connections.set(appId, conn);
  }

  #openSocket(conn: ManagedAppConnection): void {
    if (conn.stopped || this.#stopped || this.#connections.get(conn.applicationId) !== conn) return;
    this.#clearTimers(conn);
    conn.live = false;
    conn.acked = true;
    conn.nextReconnectAt = null;

    const resuming = this.#canResume(conn);
    const base = (resuming && conn.resumeGatewayUrl) || conn.gatewayUrl;
    const ws = this.#createWebSocket(buildGatewayUrl(base));
    conn.ws = ws;
    conn.state = "connecting";
    conn.handshakeStartedAt = this.#now();

    ws.addEventListener("message", (event) => {
      if (this.#connections.get(conn.applicationId) !== conn || conn.ws !== ws) return;
      let payload: GatewayPayload;
      try {
        payload = JSON.parse(decodeWsData(event.data)) as GatewayPayload;
      } catch {
        return;
      }
      this.#onPayload(conn, payload);
    });

    ws.addEventListener("close", (event) => {
      if (this.#connections.get(conn.applicationId) !== conn || conn.ws !== ws) return;
      this.#onClose(conn, event.code);
    });

    ws.addEventListener("error", (event) => {
      if (this.#connections.get(conn.applicationId) !== conn || conn.ws !== ws) return;
      this.#onError(event);
    });
  }

  #onPayload(conn: ManagedAppConnection, payload: GatewayPayload): void {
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
        conn.acked = true;
        conn.lastHeartbeatAckAt = this.#now();
        return;
      }
      case GatewayOp.RECONNECT: {
        conn.statusDetail = "Discord asked for a reconnect";
        this.#reconnectConnection(conn, true, 0);
        return;
      }
      case GatewayOp.INVALID_SESSION: {
        const resumable = payload.d === true;
        if (!resumable) this.#clearSession(conn);
        conn.statusDetail = "Discord invalidated the session";
        const delayMs = resumable ? 0 : this.#jitter ? 1_000 + Math.floor(Math.random() * 4_000) : this.#reconnectBaseMs;
        this.#reconnectConnection(conn, resumable, delayMs);
        return;
      }
      case GatewayOp.DISPATCH: {
        conn.reconnectAttempts = 0;
        conn.lastDispatchAt = this.#now();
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
          conn.live = true;
          conn.state = "connected";
          conn.statusDetail = null;
          conn.handshakeStartedAt = null;
          this.#reportState(conn, "connected", null);
          this.#track(this.#persistSession(conn));
          if (conn.presence && conn.presenceUnsent) {
            this.#send(conn, { op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(conn.presence) });
            conn.presenceUnsent = false;
          }
        } else if (payload.t === "RESUMED") {
          conn.live = true;
          conn.state = "connected";
          conn.statusDetail = null;
          conn.handshakeStartedAt = null;
          this.#reportState(conn, "connected", null);
          if (conn.presence) {
            this.#send(conn, { op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(conn.presence) });
            conn.presenceUnsent = false;
          }
        }

        if (payload.t && conn.presences) {
          if (payload.t === "PRESENCE_UPDATE") {
            const change = conn.presences.observe(payload.t, payload.d);
            if (change && this.#dispatchQueue) this.#presenceFeed.push(conn.applicationId, change, conn.presences);
            return;
          }
          // GUILD_MEMBERS_CHUNK and RATE_LIMITED answer a presence read's op 8 (readPresence).
          if (
            payload.t === "READY" || payload.t === "GUILD_CREATE" || payload.t === "GUILD_DELETE" ||
            payload.t === "GUILD_MEMBERS_CHUNK" || payload.t === "RATE_LIMITED"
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
          const envelope: GatewayDispatchEnvelope = {
            source: "app",
            applicationId: conn.applicationId,
            shardId: 0,
            totalShards: 1,
            type: payload.t,
            data: payload.d,
            meta: { session: conn.sessionId, seq: typeof payload.s === "number" ? payload.s : conn.seq },
            receivedAt: conn.lastDispatchAt,
            ...(voiceObserved ? { voiceObserved: true, voiceChange } : {}),
            ...(channelOccupants ? { channelOccupants } : {}),
          };
          this.#dispatchQueue.enqueue(envelope);
        }
        return;
      }
    }
  }

  #authenticate(conn: ManagedAppConnection): void {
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

    // Protect against Discord's 1,000 IDENTIFY/day token reset limit. The app is not stopped: it waits until the
    // oldest IDENTIFY ages out (`exhaustedUntil`, persisted), and the alarm connects it again then.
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
      this.#reportState(conn, "offline", conn.statusDetail);
      console.error(
        JSON.stringify({
          type: "cf_app_gateway_identify_budget",
          poolIndex: this.#poolIndex,
          applicationId: conn.applicationId,
          identifies: conn.identifies.length,
          until: new Date(until).toISOString(),
        }),
      );
      return;
    }

    conn.state = "identifying";
    conn.presenceUnsent = false;
    this.#send(conn, {
      op: GatewayOp.IDENTIFY,
      d: {
        token: conn.token,
        intents: conn.intents,
        properties: { os: "cloudflare-workers", browser: "camel-bots", device: "camel-bots" },
        shard: [0, 1],
        ...(conn.presence ? { presence: presencePayload(conn.presence) } : {}),
      },
    });
  }

  #onClose(conn: ManagedAppConnection, code: number): void {
    conn.live = false;
    conn.handshakeStartedAt = null;
    conn.ws = null;
    this.#clearTimers(conn);
    conn.lastCloseCode = code;

    if (conn.stopped || this.#stopped) {
      conn.state = "stopped";
      return;
    }

    // 4004: invalid / reset bot token -> mark needs_token and stop retrying.
    if (code === 4004) {
      conn.stopped = true;
      this.#clearStateReportTimer(conn);
      conn.desiredState = null;
      conn.reportDueAt = null;
      conn.pendingIntentRefused = [];
      this.#releasePresences(conn);
      conn.state = "needs_token";
      conn.statusDetail = "Discord refused the bot token (4004)";
      this.#clearSession(conn);
      if (this.#onNeedsToken) {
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
      const nextIntents = withoutRefusedIntent(conn.intents);
      if (nextIntents !== conn.intents) {
        const refusedIntent = refusedIntentName(conn.intents);
        const previousIntents = conn.intents;
        conn.intents = nextIntents;
        if (refusedIntent === "GUILD_PRESENCES") this.#releasePresences(conn);
        conn.statusDetail = `Discord refused ${refusedIntent} (4014); retrying without it`;
        this.#clearSession(conn);
        if (this.#onIntentRefused) {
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
      conn.stopped = true;
      this.#releasePresences(conn);
      conn.state = "fatal";
      conn.statusDetail = "Discord refused all remaining gateway intents (4014)";
      this.#reportState(conn, "offline", conn.statusDetail);
      this.#clearSession(conn);
      return;
    }

    if (FATAL_CLOSE_CODES.has(code)) {
      conn.stopped = true;
      this.#releasePresences(conn);
      conn.state = "fatal";
      conn.statusDetail = `Discord closed the connection with fatal code ${code}`;
      this.#reportState(conn, "offline", conn.statusDetail);
      this.#clearSession(conn);
      return;
    }

    if (NEW_SESSION_CLOSE_CODES.has(code)) {
      this.#clearSession(conn);
    }

    conn.statusDetail = `Discord closed the connection (${code})`;
    this.#scheduleReconnect(conn);
  }

  #startHeartbeat(conn: ManagedAppConnection, intervalMs: number): void {
    this.#clearHeartbeatTimer(conn);
    conn.acked = true;
    if (!this.#useInternalTimers) return;
    const ws = conn.ws;
    if (!ws) return;

    const beat = () => {
      if (this.#connections.get(conn.applicationId) !== conn || conn.ws !== ws || ws.readyState !== WS_OPEN) return;
      if (!conn.acked) {
        conn.statusDetail = "Discord stopped answering heartbeats";
        this.#reconnectConnection(conn, true);
        return;
      }
      this.#sendHeartbeat(conn);
    };

    const firstDelay = this.#jitter ? Math.max(10, Math.floor(intervalMs * Math.random())) : intervalMs;
    conn.heartbeatTimer = setTimeout(() => {
      if (this.#connections.get(conn.applicationId) !== conn || conn.ws !== ws) return;
      beat();
      if (this.#connections.get(conn.applicationId) === conn && conn.ws === ws && !conn.stopped) {
        conn.heartbeatTimer = setInterval(beat, intervalMs);
      }
    }, firstDelay);
  }

  #sendHeartbeat(conn: ManagedAppConnection): void {
    if (!conn.ws || conn.ws.readyState !== WS_OPEN) return;
    conn.acked = false;
    conn.lastHeartbeatSentAt = this.#now();
    this.#send(conn, { op: GatewayOp.HEARTBEAT, d: conn.seq });
  }

  #reconnectConnection(conn: ManagedAppConnection, resume: boolean, delayOverrideMs?: number): void {
    conn.live = false;
    conn.handshakeStartedAt = null;
    this.#clearTimers(conn);
    const ws = conn.ws;
    conn.ws = null;
    try {
      ws?.close(RECONNECT_CLOSE, "reconnecting");
    } catch {}
    if (!resume) this.#clearSession(conn);
    else if (conn.sessionId && conn.seq !== null && conn.seq !== conn.persistedSeq) {
      this.#track(this.#persistSession(conn));
    }
    this.#scheduleReconnect(conn, delayOverrideMs);
  }

  #scheduleReconnect(conn: ManagedAppConnection, delayOverrideMs?: number): void {
    if (conn.stopped || this.#stopped) return;
    const attempts = conn.reconnectAttempts;
    // The override (OP 7, INVALID_SESSION's 1-5 s) is a floor, not a replacement: `reconnectAttempts` only resets on
    // a DISPATCH, so repeated OP 7 / OP 9 loops escalate exponentially instead of spinning at 0 ms / 1 s.
    const backoffMs =
      attempts === 0
        ? 0
        : Math.min(this.#reconnectMaxMs, this.#reconnectBaseMs * 2 ** (attempts - 1));
    const delayMs = Math.max(delayOverrideMs ?? 0, backoffMs);
    conn.reconnectAttempts++;
    conn.state = "reconnecting";
    conn.nextReconnectAt = this.#now() + delayMs;
    const reportDelayMs = delayMs === 0 && attempts === 0 ? this.#reconnectReportDelayMs : 0;
    this.#reportState(conn, "reconnecting", conn.statusDetail, reportDelayMs);

    if (!this.#useInternalTimers) return;
    this.#clearReconnectTimer(conn);
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      if (this.#connections.get(conn.applicationId) === conn && !conn.stopped && !this.#stopped && !conn.ws) {
        void this.#connectBatch([conn]);
      }
    }, delayMs);
  }

  #teardownConnection(conn: ManagedAppConnection, code: number, reason: string): void {
    conn.stopped = true;
    conn.live = false;
    conn.state = "stopped";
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

  #releasePresences(conn: ManagedAppConnection): void {
    if (!conn.presences) return;
    conn.presences = null;
    this.#presenceFeed.stop(conn.applicationId);
  }

  #clearHeartbeatTimer(conn: ManagedAppConnection): void {
    if (conn.heartbeatTimer !== null) {
      clearTimeout(conn.heartbeatTimer);
      clearInterval(conn.heartbeatTimer);
      conn.heartbeatTimer = null;
    }
  }

  #clearReconnectTimer(conn: ManagedAppConnection): void {
    if (conn.reconnectTimer !== null) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
  }

  #clearTimers(conn: ManagedAppConnection): void {
    this.#clearHeartbeatTimer(conn);
    this.#clearReconnectTimer(conn);
  }

  #canResume(conn: ManagedAppConnection): boolean {
    return conn.sessionId !== null && conn.seq !== null;
  }

  #send(conn: ManagedAppConnection, payload: GatewayPayload): void {
    if (conn.ws?.readyState === WS_OPEN) {
      conn.ws.send(JSON.stringify(payload));
    }
  }

  async #sweepExpiredBudgets(now: number): Promise<void> {
    if (typeof this.#storage.list !== "function") return;
    const entries = await this.#storage.list<PersistedAppBudget>({ prefix: BUDGET_PREFIX });
    const expiredKeys: string[] = [];
    for (const [key, value] of entries) {
      if (!key.startsWith(BUDGET_PREFIX)) continue;
      const appId = key.slice(BUDGET_PREFIX.length);
      if (this.#connections.has(appId)) continue;
      const hasRecent =
        Array.isArray(value?.identifies) && value.identifies.some((t) => typeof t === "number" && t > now - DAY_MS);
      const stillExhausted = typeof value?.exhaustedUntil === "number" && value.exhaustedUntil > now;
      if (!hasRecent && !stillExhausted) {
        expiredKeys.push(key);
      }
    }
    if (expiredKeys.length > 0) {
      await this.#storage.delete(expiredKeys);
    }
  }

  /** Spends one IDENTIFY of the app's daily budget, or marks it exhausted until the oldest one ages out. Persisted. */
  #consumeIdentifyBudget(conn: ManagedAppConnection): boolean {
    const now = this.#now();
    const list = conn.identifies;
    while (list.length > 0 && list[0]! <= now - DAY_MS) list.shift();
    let allowed: boolean;
    if (list.length >= this.#identifiesPerDay) {
      conn.exhaustedUntil = list[0]! + DAY_MS;
      allowed = false;
    } else {
      list.push(now);
      conn.exhaustedUntil = null;
      allowed = true;
    }
    const data: PersistedAppBudget = { identifies: [...list], exhaustedUntil: conn.exhaustedUntil };
    this.#track(this.#storage.put(budgetStorageKey(conn.applicationId), data));
    return allowed;
  }

  async #persistSession(conn: ManagedAppConnection): Promise<void> {
    if (!conn.sessionId || conn.seq === null) return;
    conn.persistedSeq = conn.seq;
    const data: PersistedAppSession = {
      sessionId: conn.sessionId,
      resumeGatewayUrl: conn.resumeGatewayUrl ?? conn.gatewayUrl,
      seq: conn.seq,
      generation: conn.generation,
      intents: conn.intents,
      updatedAt: this.#now(),
    };
    await this.#storage.put(sessionStorageKey(conn.applicationId), data);
  }

  #clearSession(conn: ManagedAppConnection): void {
    conn.sessionId = null;
    conn.resumeGatewayUrl = null;
    conn.seq = null;
    conn.persistedSeq = null;
    this.#track(this.#storage.delete(sessionStorageKey(conn.applicationId)));
  }

  async #armAlarm(): Promise<void> {
    const at = this.#now() + this.#reconcileIntervalMs;
    this.#alarmScheduledAt = at;
    await this.#storage.setAlarm(at);
  }

  #track(promise: Promise<unknown>): void {
    this.#waitUntil(promise.catch((err) => this.#onError(err)));
  }

  #clearStateReportTimer(conn: ManagedAppConnection): void {
    if (conn.stateReportTimer !== null) {
      clearTimeout(conn.stateReportTimer);
      conn.stateReportTimer = null;
    }
  }

  #isActiveConnection(conn: ManagedAppConnection): boolean {
    return (
      !this.#stopped &&
      conn.state !== "stopped" &&
      conn.state !== "needs_token" &&
      this.#connections.get(conn.applicationId) === conn
    );
  }

  #armStateReportTimer(conn: ManagedAppConnection, delayMs: number): void {
    this.#clearStateReportTimer(conn);
    if (!this.#useInternalTimers) return;
    conn.stateReportTimer = setTimeout(() => {
      conn.stateReportTimer = null;
      if (!this.#isActiveConnection(conn) || !conn.desiredState) return;
      if (conn.reportDueAt !== null) {
        const remaining = conn.reportDueAt - this.#now();
        if (remaining > 0) {
          this.#armStateReportTimer(conn, remaining);
          return;
        }
        conn.reportDueAt = null;
      }
      this.#flushState(conn);
    }, delayMs);
  }

  /**
   * Queues the latest gateway state for `conn` and flushes at most one serialized `#onGatewayState` call at a time.
   * Intermediate transitions while a request is in flight coalesce into the newest desired state, preventing a slow
   * `reconnecting` POST from overtaking a newer `connected` POST. `reportedState` is updated only after a call
   * succeeds; transient failures are retried by `onAlarm()`.
   */
  #reportState(
    conn: ManagedAppConnection,
    state: AppGatewayStateEvent["state"],
    detail: string | null,
    delayMs = 0,
  ): void {
    if (!this.#onGatewayState || !this.#isActiveConnection(conn)) return;
    const key = `${state}\0${detail ?? ""}`;
    conn.desiredState = { state, detail, key };
    this.#clearStateReportTimer(conn);
    conn.reportDueAt = null;

    if (delayMs > 0) {
      if (conn.reportedState === key && !conn.reportInFlight) return;
      conn.reportDueAt = this.#now() + delayMs;
      this.#armStateReportTimer(conn, delayMs);
      return;
    }

    this.#flushState(conn);
  }

  #flushState(conn: ManagedAppConnection): void {
    if (!this.#onGatewayState || conn.reportInFlight) return;
    if (!this.#isActiveConnection(conn)) return;
    if (!conn.desiredState) return;
    if (conn.reportDueAt !== null) {
      if (this.#now() < conn.reportDueAt) return;
      conn.reportDueAt = null;
      this.#clearStateReportTimer(conn);
    }
    if (conn.reportedState === conn.desiredState.key) return;

    conn.reportInFlight = true;
    const task = this.#drainStateReports(conn);
    conn.reportPromise = task;
    this.#track(task);
  }

  async #drainStateReports(conn: ManagedAppConnection): Promise<void> {
    try {
      while (this.#isActiveConnection(conn) && this.#onGatewayState) {
        const target = conn.desiredState;
        if (!target) break;
        if (conn.reportDueAt !== null) {
          if (this.#now() < conn.reportDueAt) break;
          conn.reportDueAt = null;
          this.#clearStateReportTimer(conn);
        }
        if (conn.reportedState === target.key) break;
        try {
          await this.#onGatewayState({
            applicationId: conn.applicationId,
            generation: conn.generation,
            state: target.state,
            detail: target.detail,
          });
        } catch (error) {
          // Clear reportedState so a newer transition or the next alarm reconciles Postgres; never hot-loop on the same target.
          conn.reportedState = null;
          this.#onError(error);
          if (!conn.desiredState || conn.desiredState.key === target.key) break;
          continue;
        }
        if (!this.#isActiveConnection(conn)) break;
        conn.reportedState = target.key;
      }
    } finally {
      conn.reportInFlight = false;
      conn.reportPromise = null;
    }
  }

  #flushNeedsToken(conn: ManagedAppConnection): void {
    if (!this.#onNeedsToken || conn.needsTokenInFlight || !conn.pendingNeedsToken) return;
    if (this.#stopped || this.#connections.get(conn.applicationId) !== conn || conn.state !== "needs_token") return;
    conn.needsTokenInFlight = true;
    const event = conn.pendingNeedsToken;
    const pendingReport = conn.reportPromise;
    const task = (async () => {
      try {
        if (pendingReport) await pendingReport.catch(() => {});
        if (
          this.#stopped ||
          this.#connections.get(conn.applicationId) !== conn ||
          conn.state !== "needs_token" ||
          conn.pendingNeedsToken !== event
        ) {
          return;
        }
        await this.#onNeedsToken!(event);
        if (conn.pendingNeedsToken === event) {
          conn.pendingNeedsToken = null;
        }
      } catch (error) {
        this.#onError(error);
      } finally {
        conn.needsTokenInFlight = false;
      }
    })();
    this.#track(task);
  }

  #flushIntentRefused(conn: ManagedAppConnection): void {
    if (!this.#onIntentRefused || conn.intentRefusedInFlight || conn.pendingIntentRefused.length === 0) return;
    if (this.#stopped || this.#connections.get(conn.applicationId) !== conn || conn.state === "stopped") return;
    conn.intentRefusedInFlight = true;
    const task = (async () => {
      try {
        while (
          !this.#stopped &&
          this.#connections.get(conn.applicationId) === conn &&
          conn.state !== "stopped" &&
          conn.pendingIntentRefused.length > 0 &&
          this.#onIntentRefused
        ) {
          const event = conn.pendingIntentRefused[0]!;
          try {
            await this.#onIntentRefused(event);
          } catch (error) {
            this.#onError(error);
            break;
          }
          if (conn.pendingIntentRefused[0] === event) {
            conn.pendingIntentRefused.shift();
          }
        }
      } finally {
        conn.intentRefusedInFlight = false;
      }
    })();
    this.#track(task);
  }
}

export interface AppGatewayPoolEnv {
  APP_GATEWAY_POOLS?: string;
  APP_POOL_COUNT?: string;
  INTERNAL_SECRET?: string;
  WORKER_ORIGIN?: string;
  DISPATCH_URL?: string;
  APP_STATUS_URL?: string;
  APPS_RECONCILE_URL?: string;
  DISPATCH_SERVICE?: FetcherLike;
  [key: string]: unknown;
}

function parsePoolIndexFromName(name?: string): number {
  if (!name) return 0;
  const match = name.match(/app-pool-(\d+)$/);
  return match ? Number(match[1]) : 0;
}

function createAppStatusReporter(
  env: AppGatewayPoolEnv,
  fetchImpl: typeof fetch = fetch,
): (payload: Record<string, unknown>) => Promise<void> {
  return async (payload) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
    const body = JSON.stringify(payload);

    if (env.DISPATCH_SERVICE) {
      const res = await env.DISPATCH_SERVICE.fetch("https://internal/_internal/gateway/app-status", {
        method: "POST",
        headers,
        body,
      });
      await res.arrayBuffer().catch(() => {});
      if (!res.ok) throw new Error(`DISPATCH_SERVICE rejected app-status (${res.status})`);
      return;
    }

    const endpoint =
      env.APP_STATUS_URL ||
      (env.WORKER_ORIGIN ? `${env.WORKER_ORIGIN.replace(/\/+$/, "")}/_internal/gateway/app-status` : null);
    if (!endpoint) return;

    const res = await fetchImpl(endpoint, { method: "POST", headers, body });
    await res.arrayBuffer().catch(() => {});
    if (!res.ok) throw new Error(`App status endpoint ${endpoint} rejected update (${res.status})`);
  };
}

function createAppsFetcher(
  env: AppGatewayPoolEnv,
  fetchImpl: typeof fetch = fetch,
): ((poolIndex: number, poolCount: number) => Promise<PoolAppSpec[] | PoolAppsSnapshot>) | undefined {
  if (!env.DISPATCH_SERVICE && !env.APPS_RECONCILE_URL) return undefined;
  return async (poolIndex, poolCount) => {
    const headers: Record<string, string> = {};
    if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
    const query = `pool=${poolIndex}&poolCount=${poolCount}`;

    const res = env.DISPATCH_SERVICE
      ? await env.DISPATCH_SERVICE.fetch(`https://internal/_internal/gateway/apps?${query}`, { method: "GET", headers })
      : await fetchImpl(`${env.APPS_RECONCILE_URL!}?${query}`, { method: "GET", headers });

    if (!res.ok) throw new Error(`Failed to fetch apps for pool ${poolIndex} (${res.status})`);
    const body = (await res.json()) as PoolAppSpec[] | PoolAppsSnapshot;
    // `/_internal/gateway/apps` answers `{ apps, unresolved, complete }`; `complete` is false when it had no database.
    // A bare list (an older answer) never says it is complete, as at POST /reconcile, so an empty one disconnects
    // nothing.
    if (Array.isArray(body)) return { apps: body, unresolved: [], complete: false };
    return { apps: body.apps ?? [], unresolved: body.unresolved, complete: body.complete };
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function isAuthorized(request: Request, secret?: string): boolean {
  const provided = request.headers.get("x-internal-secret");
  if (!provided || !secret) return false;
  return timingSafeEqual(
    createHash("sha256").update(provided).digest(),
    createHash("sha256").update(secret).digest(),
  );
}

/**
 * Cloudflare Durable Object hosting one shard (`app-pool-0` .. `app-pool-15`) of BYO Discord app Gateways.
 */
export class AppGatewayPoolDO {
  readonly #ctx: DurableObjectStateLike;
  readonly #env: AppGatewayPoolEnv;
  readonly controller: AppGatewayPoolController;

  constructor(
    ctx: DurableObjectStateLike,
    env: AppGatewayPoolEnv,
    options?: Partial<AppGatewayPoolControllerOptions>,
  ) {
    this.#ctx = ctx;
    this.#env = env;

    const rawCount = env.APP_GATEWAY_POOLS ?? env.APP_POOL_COUNT;
    const parsedCount = rawCount ? Number(rawCount) : NaN;
    const envPoolCount = Number.isInteger(parsedCount) && parsedCount >= 1 ? parsedCount : undefined;
    const explicitCount = options?.poolCount ?? envPoolCount;
    const reportStatus = createAppStatusReporter(env);

    this.controller = new AppGatewayPoolController({
      storage: ctx.storage,
      waitUntil: (p) => ctx.waitUntil(p),
      poolIndex: options?.poolIndex ?? parsePoolIndexFromName(ctx.id?.name),
      fetchApps: options?.fetchApps ?? createAppsFetcher(env),
      onDispatch: options?.onDispatch ?? createDispatchForwarder(env),
      onNeedsToken:
        options?.onNeedsToken ??
        (async (event) => {
          await reportStatus({ event: "needs_token", ...event });
        }),
      onIntentRefused:
        options?.onIntentRefused ??
        (async (event) => {
          await reportStatus({ event: "intent_refused", ...event });
        }),
      onGatewayState:
        options?.onGatewayState ??
        (async (event) => {
          await reportStatus({ event: "gateway", ...event });
        }),
      ...options,
      ...(explicitCount !== undefined ? { poolCount: explicitCount } : {}),
    });
  }

  async alarm(): Promise<void> {
    await this.controller.onAlarm();
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.#env.INTERNAL_SECRET) {
      return jsonResponse({ error: "gateway_unavailable" }, 503);
    }
    if (!isAuthorized(request, this.#env.INTERNAL_SECRET)) {
      return jsonResponse({ error: "forbidden" }, 403);
    }

    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === "GET" && (pathname === "/status" || pathname === "/")) {
      await this.controller.load();
      return jsonResponse(this.controller.status());
    }

    if (request.method === "POST" && pathname === "/reconcile") {
      const body = (await request.json().catch(() => null)) as
        | ({ poolIndex?: number; poolCount?: number } & PoolAppsSnapshot)
        | PoolAppSpec[]
        | null;
      if (!body) return jsonResponse({ ok: false, error: "invalid_json" }, 400);

      const apps = Array.isArray(body) ? body : body.apps;
      if (!Array.isArray(apps)) return jsonResponse({ ok: false, error: "missing_apps" }, 400);

      // A bare array never says it is complete, so an empty one cannot disconnect a live pool.
      const result = await this.controller.reconcile(
        apps,
        Array.isArray(body)
          ? undefined
          : {
              poolIndex: body.poolIndex,
              poolCount: body.poolCount,
              unresolved: Array.isArray(body.unresolved) ? body.unresolved : [],
              complete: body.complete === true,
            },
      );
      return jsonResponse({ ok: true, ...result });
    }

    if (request.method === "POST" && pathname === "/presence") {
      await this.controller.load();
      const body = (await request.json().catch(() => null)) as
        | {
            applicationId?: string;
            presence?: Presence | null;
            updates?: Array<{ applicationId: string; presence: Presence | null }>;
          }
        | null;
      if (!body || typeof body !== "object") return jsonResponse({ ok: false, error: "invalid_json" }, 400);

      if (Array.isArray(body.updates)) {
        const results = body.updates.map((u) => ({
          applicationId: u.applicationId,
          ...this.controller.setPresence(u.applicationId, u.presence),
        }));
        return jsonResponse({ ok: true, results });
      }

      if (typeof body.applicationId === "string") {
        const res = this.controller.setPresence(body.applicationId, body.presence ?? null);
        return jsonResponse({ ok: res.found, ...res }, res.found ? 200 : 404);
      }

      return jsonResponse({ ok: false, error: "missing_application_id" }, 400);
    }

    if (request.method === "POST" && pathname === "/presence/read") {
      await this.controller.load();
      const body = (await request.json().catch(() => null)) as { applicationId?: unknown; guild?: unknown; user?: unknown } | null;
      if (typeof body?.applicationId !== "string" || typeof body.guild !== "string" || typeof body.user !== "string") {
        return jsonResponse({ ok: false, error: "a presence read takes an app, a server and a user" }, 400);
      }
      return jsonResponse(await this.controller.readPresence(body.applicationId, body.guild, body.user));
    }

    if (request.method === "POST" && pathname === "/voice/occupants") {
      await this.controller.load();
      const body = (await request.json().catch(() => null)) as {
        applicationId?: unknown;
        guild?: unknown;
        channel?: unknown;
      } | null;
      if (
        typeof body?.applicationId !== "string" ||
        typeof body.guild !== "string" ||
        typeof body.channel !== "string"
      ) {
        return jsonResponse({ ok: false, error: "invalid_voice_occupants_query" }, 400);
      }
      const res = this.controller.channelOccupants(body.applicationId, body.guild, body.channel);
      if (!res.found) return jsonResponse({ ok: false, error: "app_not_found" }, 404);
      return jsonResponse({
        ok: true,
        complete: res.occupants !== null,
        ...(res.occupants !== null ? { occupants: res.occupants } : {}),
      });
    }

    if (request.method === "POST" && pathname === "/command") {
      await this.controller.load();
      const body = (await request.json().catch(() => null)) as
        | { applicationId?: string; op?: number; d?: unknown }
        | null;
      if (!body || typeof body.applicationId !== "string" || typeof body.op !== "number") {
        return jsonResponse({ ok: false, error: "invalid_command" }, 400);
      }
      const res = this.controller.sendCommand(body.applicationId, body.op, body.d);
      if (!res.found) return jsonResponse({ ok: false, error: "app_not_found" }, 404);
      if (!res.sent) return jsonResponse({ ok: false, error: "not_live" }, 503);
      return jsonResponse({ ok: true, sent: true });
    }

    if (request.method === "POST" && pathname === "/stop") {
      await this.controller.stop();
      return jsonResponse({ ok: true, status: this.controller.status() });
    }

    return jsonResponse({ error: "not_found", path: pathname }, 404);
  }
}
