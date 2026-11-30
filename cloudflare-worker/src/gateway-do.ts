/**
 * Pure Cloudflare Durable Object Discord Gateway client for camel-bots's shared sharded bot.
 *
 * Replaces AWS ECS `camel-bots-gateway` containers with one Durable Object per shard
 * (`shared-shard-0`, `shared-shard-1`, ...):
 *
 * - Holds ONE persistent outbound Discord Gateway WebSocket (`wss://gateway.discord.gg?v=10&encoding=json`).
 * - Persists `session_id`, `resume_gateway_url`, and last `seq` in DO storage (`ctx.storage`) so restarts,
 *   deployments, or evictions can send OP 6 RESUME and receive Discord's replay.
 * - A session belongs to its shard pair. Changing SHARED_SHARD_COUNT drops it so every shard IDENTIFYs as its new
 *   pair, and shards past the count stop. A fatal close for one pair doesn't hold the shard as another.
 * - Uses DO `alarm()` every 25 s as a watchdog: ensures the WebSocket is alive, sends overdue heartbeats,
 *   detects zombie sockets (unacked heartbeats), reconnects with exponential backoff, and refreshes presence.
 * - Forwards supported Discord dispatch events through a bounded queue to a service binding (`DISPATCH_SERVICE`)
 *   or internal HTTP endpoint (`POST /_internal/gateway/dispatch` authenticated with `INTERNAL_SECRET`).
 * - Exposes `POST /start`, `POST /command` (presence updates, OP 8 guild member chunking, OP 4 voice state),
 *   `POST /reconnect`, `POST /stop`, and `GET /status`.
 *
 * Structural DO interfaces are used instead of a runtime `cloudflare:workers` import so the module runs
 * identically in Cloudflare Workers (`wrangler`) and Node 22 unit tests (`--experimental-strip-types`).
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { HIDDEN_CHANNEL_NAME } from "../../src/discord/api.ts";
import { VoiceStates, type VoiceChange, type VoiceOccupant } from "../../src/discord/server-events.ts";

export const API_VERSION = 10;
export const DEFAULT_GATEWAY_URL = "wss://gateway.discord.gg";
export const DEFAULT_WATCHDOG_INTERVAL_MS = 25_000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
export const DEFAULT_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_RECONNECT_MAX_MS = 30_000;
export const DEFAULT_PRESENCE_REFRESH_MS = 15 * 60_000;
/**
 * IDENTIFYs one shared shard may send in a rolling day. Discord resets a token that identifies 1,000 times in a day;
 * a healthy shard identifies a handful of times, so a shard that reaches this is looping and must wait.
 */
export const DEFAULT_SHARED_IDENTIFIES_PER_DAY = 50;
export const DAY_MS = 86_400_000;

export const GatewayOp = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  PRESENCE_UPDATE: 3,
  VOICE_STATE_UPDATE: 4,
  RESUME: 6,
  RECONNECT: 7,
  REQUEST_GUILD_MEMBERS: 8,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

export const Intents = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1,
  GUILD_MODERATION: 1 << 2,
  GUILD_VOICE_STATES: 1 << 7,
  GUILD_PRESENCES: 1 << 8,
  GUILD_MESSAGES: 1 << 9,
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  DIRECT_MESSAGES: 1 << 12,
  MESSAGE_CONTENT: 1 << 15,
} as const;

export const EDGE_INTENTS =
  Intents.GUILDS |
  Intents.GUILD_MESSAGES |
  Intents.DIRECT_MESSAGES |
  Intents.MESSAGE_CONTENT |
  Intents.GUILD_MESSAGE_REACTIONS |
  Intents.GUILD_VOICE_STATES |
  Intents.GUILD_MODERATION;

/**
 * How long the shared gateway goes without an intent Discord refused (4014) before a new session asks for it again. The
 * cron configures the intents (sharedIntents from the camel app's flags); a refusal leaves the shard up without one.
 */
export const INTENT_RETRY_MS = 24 * 60 * 60_000;

export const AppFlags = {
  GATEWAY_PRESENCE: 1 << 12,
  GATEWAY_PRESENCE_LIMITED: 1 << 13,
  GATEWAY_GUILD_MEMBERS: 1 << 14,
  GATEWAY_GUILD_MEMBERS_LIMITED: 1 << 15,
  GATEWAY_MESSAGE_CONTENT: 1 << 18,
  GATEWAY_MESSAGE_CONTENT_LIMITED: 1 << 19,
} as const;

/** Computes BYO app intents from Discord application flags (mirrors src/discord/apps.ts). */
export function appIntents(flags: number, readsPresence = false): number {
  const content = (flags & (AppFlags.GATEWAY_MESSAGE_CONTENT | AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED)) !== 0;
  const members = (flags & (AppFlags.GATEWAY_GUILD_MEMBERS | AppFlags.GATEWAY_GUILD_MEMBERS_LIMITED)) !== 0;
  const presence = readsPresence && (flags & (AppFlags.GATEWAY_PRESENCE | AppFlags.GATEWAY_PRESENCE_LIMITED)) !== 0;
  return (
    Intents.GUILDS |
    Intents.GUILD_MESSAGES |
    Intents.DIRECT_MESSAGES |
    Intents.GUILD_MESSAGE_REACTIONS |
    Intents.GUILD_VOICE_STATES |
    Intents.GUILD_MODERATION |
    (content ? Intents.MESSAGE_CONTENT : 0) |
    (members ? Intents.GUILD_MEMBERS : 0) |
    (presence ? Intents.GUILD_PRESENCES : 0)
  );
}

/**
 * Drops the most recently added privileged intent after a 4014 close code:
 * Presence -> Server Members -> Message Content (mirrors src/discord/apps.ts).
 */
export function withoutRefusedIntent(intents: number): number {
  if ((intents & Intents.GUILD_PRESENCES) !== 0) return intents & ~Intents.GUILD_PRESENCES;
  if ((intents & Intents.GUILD_MEMBERS) !== 0) return intents & ~Intents.GUILD_MEMBERS;
  return intents & ~Intents.MESSAGE_CONTENT;
}

/**
 * The `discord_apps.flags` bits that make `appIntents` ask for a privileged intent. Cleared after a 4014, so the
 * next reconcile (and every one after an eviction) asks without it; re-reading the app in the web app sets them again.
 */
export function refusedIntentFlagBits(refusedIntent: "GUILD_PRESENCES" | "GUILD_MEMBERS" | "MESSAGE_CONTENT"): number {
  switch (refusedIntent) {
    case "GUILD_PRESENCES":
      return AppFlags.GATEWAY_PRESENCE | AppFlags.GATEWAY_PRESENCE_LIMITED;
    case "GUILD_MEMBERS":
      return AppFlags.GATEWAY_GUILD_MEMBERS | AppFlags.GATEWAY_GUILD_MEMBERS_LIMITED;
    case "MESSAGE_CONTENT":
      return AppFlags.GATEWAY_MESSAGE_CONTENT | AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED;
  }
}

/** Close codes after which reconnecting with the same config cannot succeed. */
export const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
/** Close codes after which Discord invalidates the session and requires a fresh IDENTIFY. */
export const NEW_SESSION_CLOSE_CODES = new Set([4007, 4009]);
/** Non-1000/1001 close code so Discord preserves the session for RESUME. */
export const RECONNECT_CLOSE = 4000;

/** What to do about a 4011 (sharding required: a shard may hold at most 2,500 servers). */
export const SHARDING_REQUIRED_ACTION = "raise SHARED_SHARD_COUNT in cloudflare-worker/wrangler.jsonc and deploy";

/** A shard pair as storage, status and the cron name it: "<shard>/<total>". */
export function shardPair(shardId: number, totalShards: number): string {
  return `${shardId}/${totalShards}`;
}

/** The deploy's shard count: SHARED_SHARD_COUNT (wrangler.jsonc), else DISCORD_TOTAL_SHARDS; undefined when neither is 1..64. */
export function configuredShardCount(env: Pick<SharedGatewayEnv, "SHARED_SHARD_COUNT" | "DISCORD_TOTAL_SHARDS">): number | undefined {
  // A var can be a number (an unquoted wrangler value) or anything else at runtime, whatever its type says.
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "");
  const raw = text(env.SHARED_SHARD_COUNT) || text(env.DISCORD_TOTAL_SHARDS);
  const count = Number(raw);
  return raw && Number.isInteger(count) && count >= 1 && count <= 64 ? count : undefined;
}

export const WS_CONNECTING = 0;
export const WS_OPEN = 1;

export const PRESENCE_STATUSES = ["online", "idle", "dnd", "invisible"] as const;
export type PresenceStatus = (typeof PRESENCE_STATUSES)[number];

export const ACTIVITY_TYPES = {
  playing: 0,
  streaming: 1,
  listening: 2,
  watching: 3,
  custom: 4,
  competing: 5,
} as const;
export type ActivityType = keyof typeof ACTIVITY_TYPES;

export interface Presence {
  activity: string | null;
  status?: PresenceStatus;
  type?: ActivityType;
  url?: string | null;
}

export function presencePayload(presence: Presence): {
  since: null;
  status: PresenceStatus;
  afk: false;
  activities: Array<Record<string, unknown>>;
} {
  const type = presence.type ?? "custom";
  const activity = !presence.activity
    ? null
    : type === "custom"
      ? { name: "Custom Status", type: ACTIVITY_TYPES.custom, state: presence.activity }
      : {
          name: presence.activity,
          type: ACTIVITY_TYPES[type],
          ...(type === "streaming" && presence.url ? { url: presence.url } : {}),
        };
  return {
    since: null,
    status: presence.status ?? "online",
    afk: false,
    activities: activity ? [activity] : [],
  };
}

/** OP 3 payload that clears an active presence on Discord immediately. */
export function clearPresencePayload(): {
  since: null;
  activities: [];
  status: "online";
  afk: false;
} {
  return { since: null, activities: [], status: "online", afk: false };
}

/** Minimal structural subset of Cloudflare DurableObjectStorage (compatible with SQLite & KV DOs). */
export interface DurableObjectStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string | string[]): Promise<boolean | number>;
  list?<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>>;
  getAlarm?(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/** Minimal structural subset of Cloudflare DurableObjectState. */
export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  id?: { toString(): string; name?: string };
  waitUntil(promise: Promise<unknown>): void;
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
}

/** Minimal Cloudflare Fetcher / Service Binding shape. */
export interface FetcherLike {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export interface WebSocketMessageEventLike {
  data: string | ArrayBuffer | Uint8Array;
}

export interface WebSocketCloseEventLike {
  code: number;
  reason?: string;
}

/** Minimal WebSocket interface compatible with Cloudflare Workers, browsers, Node 22, and test mocks. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: WebSocketMessageEventLike) => void): void;
  addEventListener(type: "close", listener: (event: WebSocketCloseEventLike) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface GatewayPayload {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

export interface GatewayDispatchMeta {
  session: string | null;
  seq: number | null;
}

export interface GatewayDispatchEnvelope {
  source: "shared" | "app";
  applicationId?: string;
  shardId: number;
  totalShards: number;
  type: string;
  data: unknown;
  meta: GatewayDispatchMeta;
  receivedAt: number;
  /** True when the gateway DO tracked GUILD_CREATE/GUILD_DELETE/VOICE_STATE_UPDATE in its stateful VoiceStates. */
  voiceObserved?: boolean;
  /** The VoiceChange derived by VoiceStates.observe() (null for non-channel updates like mute/deafen/stream). */
  voiceChange?: VoiceChange | null;
  /** Complete voice channel occupant snapshot from DO VoiceStates when the guild was seeded by GUILD_CREATE. */
  channelOccupants?: VoiceOccupant[];
}

export interface PersistedShardConfig {
  shardId: number;
  totalShards: number;
  intents: number;
  gatewayUrl: string;
  presence?: Presence | null;
}

export type GatewayConnectionState =
  | "idle"
  | "connecting"
  | "identifying"
  | "resuming"
  | "connected"
  | "reconnecting"
  | "fatal"
  /** Out of IDENTIFYs for the day: waits for the oldest to age out, then connects again. */
  | "exhausted"
  | "stopped";

export interface SharedGatewayStatus {
  shardId: number;
  totalShards: number;
  state: GatewayConnectionState;
  live: boolean;
  sessionId: string | null;
  resumeGatewayUrl: string | null;
  seq: number | null;
  botUserId: string | null;
  /** The intents a /start configured (the cron compares them with the camel app's). */
  intents: number;
  /** Of those, intents Discord refused (4014) in the last INTENT_RETRY_MS: a new session asks without them until then. */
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
  /** The pair the current session was made for ("i/N"). */
  sessionShard: string | null;
  /** The close code that made the shard fatal, and when; persisted, so a cron `/start` cannot undo it. */
  fatal: PersistedFatal | null;
  /** IDENTIFYs sent in the last day (persisted). */
  identifiesToday: number;
  /** The forward queue (BoundedDispatchQueue.stats), as each app pool shows it: drops and failures since the DO started. */
  dispatchInFlight: number;
  dispatchQueued: number;
  dispatchDropped: number;
  dispatchRetrying: number;
  dispatchFailed: number;
}

/**
 * Persisted under `fatal`: the shard stays down across evictions and cron starts until `/reconnect {fresh:true}`, or
 * until it runs as another shard pair (a changed SHARED_SHARD_COUNT, what a 4011 asks for).
 */
export interface PersistedFatal {
  code: number;
  at: number;
  /** The pair it closed as ("i/N"); one kept without it was the pair in shard_config. */
  shard?: string;
}

/**
 * What the shared shard tells the control plane of its own health, as the Node gateway wrote `gateway_closed`,
 * `gateway_stalled` and `gateway_fatal` ops events (src/app/node.ts): the watcher's shared-gateway check and the
 * `health` tool read them. `closed`: Discord closed the socket (not fatal); `stalled`: no READY/RESUMED in time, or
 * heartbeats unanswered; `fatal`: a close code the shard will not retry (persisted; see `fatal`), or a 4014 it retries
 * without the refused intent (as Node's gateway_fatal on 4014).
 */
export interface SharedGatewayStatusEvent {
  kind: "closed" | "stalled" | "fatal";
  shardId: number;
  totalShards: number;
  code?: number;
  intents?: number;
}

export interface SharedGatewayControllerOptions {
  storage: DurableObjectStorageLike;
  waitUntil?: (promise: Promise<unknown>) => void;
  shardId?: number;
  totalShards?: number;
  token?: string;
  intents?: number;
  gatewayUrl?: string;
  presence?: Presence | null;
  watchdogIntervalMs?: number;
  handshakeTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  presenceRefreshMs?: number;
  /** IDENTIFYs this shard may send per rolling day before it waits (default 50). */
  identifiesPerDay?: number;
  /** Disable random jitter on first heartbeat & invalid session backoff (useful in deterministic tests). */
  jitter?: boolean;
  /** Whether to manage internal setInterval heartbeats in addition to alarm() watchdog (default true). */
  useInternalTimers?: boolean;
  now?: () => number;
  createWebSocket?: WebSocketFactory;
  onDispatch?: (envelope: GatewayDispatchEnvelope) => void | Promise<void>;
  dispatchConcurrency?: number;
  maxQueuedDispatches?: number;
  /** Each close, stall and fatal close, for the ops events the watcher reads. */
  onStatus?: (event: SharedGatewayStatusEvent) => void | Promise<void>;
  onError?: (error: unknown) => void;
}

const STORAGE_KEYS = {
  SESSION_ID: "session_id",
  RESUME_URL: "resume_gateway_url",
  SEQ: "seq",
  SESSION_SHARD: "session_shard",
  CONFIG: "shard_config",
  PRESENCE: "presence",
  FATAL: "fatal",
  IDENTIFIES: "identify_history",
  REFUSED_INTENTS: "refused_intents",
} as const;

export function buildGatewayUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.searchParams.set("v", String(API_VERSION));
  url.searchParams.set("encoding", "json");
  return url.toString();
}

export function defaultCreateWebSocket(url: string): WebSocketLike {
  const Ctor = (globalThis as unknown as { WebSocket: new (url: string) => WebSocketLike }).WebSocket;
  return new Ctor(url);
}

export function decodeWsData(data: string | ArrayBuffer | Uint8Array): string {
  if (typeof data === "string") return data;
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return new TextDecoder().decode(bytes);
}

/**
 * Pure controller implementing one Discord Gateway shard's full state machine, backed by DO storage.
 * Exported separately so unit tests can drive it with mock storage, mock WebSockets, and fake clocks.
 */
export class SharedGatewayController {
  readonly #storage: DurableObjectStorageLike;
  readonly #waitUntil: (promise: Promise<unknown>) => void;
  readonly #now: () => number;
  readonly #createWebSocket: WebSocketFactory;
  readonly #dispatchQueue?: BoundedDispatchQueue;
  readonly #onStatus?: (event: SharedGatewayStatusEvent) => void | Promise<void>;
  readonly #onError: (error: unknown) => void;
  readonly #watchdogIntervalMs: number;
  readonly #handshakeTimeoutMs: number;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  readonly #presenceRefreshMs: number;
  readonly #identifiesPerDay: number;
  readonly #jitter: boolean;
  readonly #useInternalTimers: boolean;
  /** The deploy's SHARED_SHARD_COUNT, when given to the constructor. It wins over the count a /start saved. */
  readonly #pinnedTotalShards: number | undefined;

  #shardId: number;
  #totalShards: number;
  #token: string;
  #intents: number;
  /** Intents Discord refused (4014), and when: left out of new sessions for INTENT_RETRY_MS. */
  #refused: { intents: number; at: number } | null = null;
  #gatewayUrl: string;
  #presence: Presence | null;
  #presenceUnsent = false;

  #loaded = false;
  #ws: WebSocketLike | null = null;
  #state: GatewayConnectionState = "idle";
  #live = false;
  #stopped = false;

  #sessionId: string | null = null;
  #resumeGatewayUrl: string | null = null;
  #seq: number | null = null;
  #persistedSeq: number | null = null;
  #botUserId: string | null = null;
  /** The pair the session was made for. A session can't resume as another pair because RESUME carries none. */
  #sessionShard: string | null = null;

  #heartbeatIntervalMs: number | null = null;
  #heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #acked = true;
  #latencyMs: number | null = null;
  #lastHeartbeatSentAt: number | null = null;
  #lastHeartbeatAckAt: number | null = null;
  #lastDispatchAt: number | null = null;
  #lastPresenceSentAt: number | null = null;
  #handshakeStartedAt: number | null = null;
  #dispatchCount = 0;

  #reconnectAttempts = 0;
  #nextReconnectAt: number | null = null;
  #lastCloseCode: number | null = null;
  #alarmScheduledAt: number | null = null;
  #fatal: PersistedFatal | null = null;
  /** IDENTIFY timestamps in the last day, oldest first; persisted so an eviction does not refill the budget. */
  #identifyHistory: number[] = [];
  readonly #pendingStatusReports: Array<{ event: SharedGatewayStatusEvent; tries: number; nextRetryAt: number }> = [];
  #statusReportInFlight = false;
  #statusReportTimer: ReturnType<typeof setTimeout> | null = null;
  /** Per-shard voice channel occupancy, seeded by raw GUILD_CREATE before envelope trimming. */
  readonly #voiceStates = new VoiceStates();

  constructor(options: SharedGatewayControllerOptions) {
    this.#storage = options.storage;
    this.#waitUntil = options.waitUntil ?? ((p) => { void p.catch(() => {}); });
    this.#now = options.now ?? (() => Date.now());
    this.#createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.#onError = options.onError ?? ((err) => console.error(JSON.stringify({ type: "cf_shared_gateway_error", shardId: this.#shardId, error: err instanceof Error ? err.message : String(err) })));
    this.#onStatus = options.onStatus;
    if (options.onDispatch) {
      this.#dispatchQueue = new BoundedDispatchQueue({
        dispatch: options.onDispatch,
        maxConcurrency: options.dispatchConcurrency,
        maxQueued: options.maxQueuedDispatches,
        waitUntil: this.#waitUntil,
        onError: this.#onError,
        onOverflow: (stats) => console.warn(JSON.stringify({
          type: "cf_gateway_dispatch_queue_overflow",
          shardId: this.#shardId,
          ...stats,
        })),
      });
    }
    this.#watchdogIntervalMs = options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.#reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.#reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.#presenceRefreshMs = options.presenceRefreshMs ?? DEFAULT_PRESENCE_REFRESH_MS;
    this.#identifiesPerDay = options.identifiesPerDay ?? DEFAULT_SHARED_IDENTIFIES_PER_DAY;
    if (!Number.isSafeInteger(this.#identifiesPerDay) || this.#identifiesPerDay < 1) {
      throw new RangeError("identifiesPerDay must be a positive integer");
    }
    this.#jitter = options.jitter ?? true;
    this.#useInternalTimers = options.useInternalTimers ?? true;

    this.#shardId = options.shardId ?? 0;
    this.#totalShards = options.totalShards ?? 1;
    this.#pinnedTotalShards = options.totalShards;
    this.#token = options.token ?? "";
    this.#intents = options.intents ?? EDGE_INTENTS;
    this.#gatewayUrl = options.gatewayUrl ?? DEFAULT_GATEWAY_URL;
    this.#presence = options.presence ?? null;
  }

  /** Hydrates persisted session & shard config from DO storage (idempotent). */
  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    const [sessionId, resumeUrl, seq, savedConfig, savedPresence, savedFatal, savedIdentifies] = await Promise.all([
      this.#storage.get<string>(STORAGE_KEYS.SESSION_ID),
      this.#storage.get<string>(STORAGE_KEYS.RESUME_URL),
      this.#storage.get<number>(STORAGE_KEYS.SEQ),
      this.#storage.get<PersistedShardConfig>(STORAGE_KEYS.CONFIG),
      this.#storage.get<Presence | null>(STORAGE_KEYS.PRESENCE),
      this.#storage.get<PersistedFatal>(STORAGE_KEYS.FATAL),
      this.#storage.get<number[]>(STORAGE_KEYS.IDENTIFIES),
    ]);
    const refused = await this.#storage.get<{ intents: number; at: number }>(STORAGE_KEYS.REFUSED_INTENTS);
    if (typeof refused?.intents === "number" && typeof refused.at === "number") this.#refused = refused;
    if (savedFatal && typeof savedFatal.code === "number") {
      this.#fatal = { code: savedFatal.code, at: typeof savedFatal.at === "number" ? savedFatal.at : 0 };
      this.#state = "fatal";
      this.#lastCloseCode = savedFatal.code;
    }
    if (Array.isArray(savedIdentifies)) {
      this.#identifyHistory = savedIdentifies.filter((t) => typeof t === "number" && Number.isFinite(t)).sort((a, b) => a - b);
    }
    if (typeof sessionId === "string" && sessionId.length > 0) this.#sessionId = sessionId;
    if (typeof resumeUrl === "string" && resumeUrl.length > 0) this.#resumeGatewayUrl = resumeUrl;
    if (typeof seq === "number" && Number.isFinite(seq)) {
      this.#seq = seq;
      this.#persistedSeq = seq;
    }
    if (savedConfig) {
      if (this.#shardId === 0 && savedConfig.shardId !== 0) this.#shardId = savedConfig.shardId;
      if (this.#totalShards === 1 && savedConfig.totalShards !== 1) this.#totalShards = savedConfig.totalShards;
      if (savedConfig.intents) this.#intents = savedConfig.intents;
      if (savedConfig.gatewayUrl) this.#gatewayUrl = savedConfig.gatewayUrl;
    }
    if (savedPresence !== undefined && this.#presence === null) {
      this.#presence = savedPresence;
    }
    const sessionShard = await this.#storage.get<string>(STORAGE_KEYS.SESSION_SHARD);
    // The deploy's count wins over the saved one.
    if (this.#pinnedTotalShards !== undefined) this.#totalShards = this.#pinnedTotalShards;
    // The pair every /start saved: what a fatal close kept before it named its pair was made as (a fatal shard's
    // /start saves no config, so this one holds).
    const savedPair = typeof savedConfig?.shardId === "number" && typeof savedConfig.totalShards === "number"
      ? shardPair(savedConfig.shardId, savedConfig.totalShards)
      : null;
    if (this.#sessionId !== null) {
      if (typeof sessionShard === "string") {
        this.#sessionShard = sessionShard;
      } else {
        // Saved before session_shard: its pair is unknown. shard_config doesn't say it, since a /start on the code before
        // this one rewrote the config (say to 0/3, during a deploy's rollout) and kept its 0/1 session; resumed, that
        // session would keep every server's events while the other shards got theirs. So it goes, and the shard
        // identifies as its pair.
        console.log(JSON.stringify({ type: "cf_shared_gateway_reshard", shardId: this.#shardId, from: "unknown", to: this.#shardPair() }));
        await this.#clearSession();
      }
    }
    if (this.#fatal) {
      if (typeof savedFatal?.shard === "string") this.#fatal.shard = savedFatal.shard;
      else if (savedPair) this.#fatal.shard = savedPair;
    }
    await this.#clearFatalOfOtherShard();
    await this.#dropSessionOfOtherShard();
  }

  /**
   * Configures (or reconfigures) the shard, persists config, starts connection, and arms the 25 s watchdog alarm.
   * Returns false, connecting nothing, while the shard is fatal: the cron calls this every minute, and re-IDENTIFYing
   * after a 4004/4010-4014 close only burns the token's daily IDENTIFY allowance. `reconnect({ fresh: true })` clears it.
   */
  async start(config?: {
    shardId?: number;
    totalShards?: number;
    token?: string;
    intents?: number;
    gatewayUrl?: string;
    presence?: Presence | null;
  }): Promise<boolean> {
    await this.load();
    // The deploy's count (SHARED_SHARD_COUNT) wins over a /start's: during a rollout, a cron on the code before can
    // still send the old count.
    const totalShards = this.#pinnedTotalShards ?? config?.totalShards;
    // A fatal close as the old pair doesn't hold a /start that names a new one (the count raised after a 4011).
    if (config && this.#fatal) {
      await this.#clearFatalOfOtherShard(shardPair(config.shardId ?? this.#shardId, totalShards ?? this.#totalShards));
    }
    if (this.#fatal) {
      console.error(
        JSON.stringify({
          type: "cf_shared_gateway_start_refused_fatal",
          shardId: this.#shardId,
          totalShards: this.#totalShards,
          code: this.#fatal.code,
          fatalAt: new Date(this.#fatal.at).toISOString(),
        }),
      );
      return false;
    }
    this.#stopped = false;
    const pairBefore = this.#shardPair();
    if (config) {
      const hadPresence = this.#presence !== null;
      if (config.shardId !== undefined) this.#shardId = config.shardId;
      if (totalShards !== undefined) this.#totalShards = totalShards;
      if (config.token !== undefined) this.#token = config.token;
      if (config.intents !== undefined && config.intents !== this.#intents && this.#refused) {
        // New intents (the camel app's flags changed): a refusal of the old ones says nothing of these, so ask afresh.
        this.#refused = null;
        await this.#storage.delete(STORAGE_KEYS.REFUSED_INTENTS);
      }
      if (config.intents !== undefined) this.#intents = config.intents;
      if (config.gatewayUrl !== undefined) this.#gatewayUrl = config.gatewayUrl;
      if (config.presence !== undefined) this.#presence = config.presence;
      await this.#storage.put<PersistedShardConfig>(STORAGE_KEYS.CONFIG, {
        shardId: this.#shardId,
        totalShards: this.#totalShards,
        intents: this.#intents,
        gatewayUrl: this.#gatewayUrl,
        presence: this.#presence,
      });
      if (config.presence !== undefined) {
        await this.#storage.put(STORAGE_KEYS.PRESENCE, this.#presence);
        if (config.presence === null && hadPresence && this.#live && this.#ws?.readyState === WS_OPEN) {
          this.#send({ op: GatewayOp.PRESENCE_UPDATE, d: clearPresencePayload() });
          this.#presenceUnsent = false;
          this.#lastPresenceSentAt = this.#now();
        }
      }
    }
    // A live or saved session (or a socket still identifying) gets its original pair's servers: let it go.
    await this.#dropSessionOfOtherShard(pairBefore);
    await this.#armWatchdogAlarm();
    if (!this.#ws || (this.#ws.readyState !== WS_OPEN && this.#ws.readyState !== WS_CONNECTING)) {
      // An exhausted shard waits for its IDENTIFY budget; the alarm connects it once `nextReconnectAt` passes.
      if (this.#state !== "exhausted" || this.#nextReconnectAt === null || this.#now() >= this.#nextReconnectAt) {
        this.connect();
      }
    }
    return true;
  }

  /** Opens a new outbound WebSocket to Discord (resuming when session_id & seq are persisted). No-op while fatal. */
  connect(): void {
    if (!this.#token) {
      throw new Error("SharedGatewayController cannot connect without a Discord bot token");
    }
    if (this.#fatal) return;
    this.#stopped = false;
    this.#clearReconnectTimer();
    this.#stopHeartbeat();
    this.#live = false;
    this.#acked = true;
    this.#nextReconnectAt = null;

    const resuming = this.#canResume();
    if (!resuming) this.#retryRefusedIntents();
    const base = (resuming && this.#resumeGatewayUrl) || this.#gatewayUrl;
    const url = buildGatewayUrl(base);

    const ws = this.#createWebSocket(url);
    this.#ws = ws;
    this.#state = "connecting";
    this.#handshakeStartedAt = this.#now();

    ws.addEventListener("message", (event) => {
      if (this.#ws !== ws) return;
      let payload: GatewayPayload;
      try {
        payload = JSON.parse(decodeWsData(event.data)) as GatewayPayload;
      } catch {
        return;
      }
      this.#onPayload(payload);
    });

    ws.addEventListener("close", (event) => {
      if (this.#ws === ws) this.#onClose(event.code);
    });

    ws.addEventListener("error", (event) => {
      if (this.#ws !== ws) return;
      this.#onError(event);
    });
  }

  /**
   * DO `alarm()` watchdog (every 25 s):
   * 1. Ensures the WebSocket is alive (reconnects with backoff if closed or stalled in handshake).
   * 2. Sends an overdue heartbeat or tears down a zombie connection if the previous heartbeat was never ACKed.
   * 3. Refreshes gateway presence when due.
   */
  async onAlarm(): Promise<void> {
    await this.load();
    this.#flushStatusReports();
    if (this.#stopped || this.#fatal) {
      // Fatal: nothing to watch, and re-arming would only wake the DO every 25 s. `/reconnect {fresh:true}` re-arms.
      this.#alarmScheduledAt = null;
      return;
    }

    const now = this.#now();
    await this.#armWatchdogAlarm();

    // Checkpoint seq to DO storage periodically (every 25s alarm) instead of on every incoming WS packet (~99% fewer DO writes!).
    if (this.#seq !== null && this.#seq !== this.#persistedSeq) {
      this.#persistedSeq = this.#seq;
      await this.#storage.put(STORAGE_KEYS.SEQ, this.#seq);
    }

    if (this.#state === "fatal" || !this.#token) return;

    // 1. Socket absent or closed -> reconnect once backoff window has elapsed.
    if (!this.#ws || (this.#ws.readyState !== WS_OPEN && this.#ws.readyState !== WS_CONNECTING)) {
      if (this.#nextReconnectAt === null || now >= this.#nextReconnectAt) {
        this.connect();
      }
      return;
    }

    // 2. Stalled handshake (no HELLO / READY / RESUMED within handshakeTimeoutMs).
    if (!this.#live && this.#handshakeStartedAt !== null && now - this.#handshakeStartedAt >= this.#handshakeTimeoutMs) {
      this.#reportStatus({ kind: "stalled" });
      this.#reconnect(this.#canResume());
      return;
    }

    // 3. Overdue heartbeat / zombie detection.
    if (this.#heartbeatIntervalMs !== null && this.#ws.readyState === WS_OPEN) {
      const lastSent = this.#lastHeartbeatSentAt ?? 0;
      const elapsed = now - lastSent;
      if (elapsed >= this.#heartbeatIntervalMs) {
        if (!this.#acked) {
          // Missed ACK for a full heartbeat interval -> zombie socket.
          this.#reportStatus({ kind: "stalled" });
          this.#reconnect(true);
          return;
        }
        this.sendHeartbeat();
      }
    }

    // 4. Periodic presence refresh (and flush any presence updated while offline).
    if (this.#live && this.#presence) {
      const due =
        this.#presenceUnsent ||
        this.#lastPresenceSentAt === null ||
        now - this.#lastPresenceSentAt >= this.#presenceRefreshMs;
      if (due) {
        this.#sendPresence(this.#presence);
      }
    }
  }

  /** Complete voice channel occupant snapshot from stateful VoiceStates, or null when the guild is unseeded. */
  channelOccupants(guild: string, channel: string): VoiceOccupant[] | null {
    return this.#voiceStates.channelOccupants(guild, channel);
  }

  /** Sends OP 1 HEARTBEAT with the current sequence number. */
  sendHeartbeat(): boolean {
    if (!this.#ws || this.#ws.readyState !== WS_OPEN) return false;
    this.#acked = false;
    this.#lastHeartbeatSentAt = this.#now();
    this.#send({ op: GatewayOp.HEARTBEAT, d: this.#seq });
    return true;
  }

  /** Updates bot presence immediately when live, or queues it for READY/RESUMED, and persists to storage. */
  async setPresence(presence: Presence | null): Promise<boolean> {
    await this.load();
    const hadPresence = this.#presence !== null;
    this.#presence = presence;
    await this.#storage.put(STORAGE_KEYS.PRESENCE, presence);
    if (!presence) {
      this.#presenceUnsent = false;
      if (hadPresence && this.#live && this.#ws?.readyState === WS_OPEN) {
        this.#send({ op: GatewayOp.PRESENCE_UPDATE, d: clearPresencePayload() });
        this.#lastPresenceSentAt = this.#now();
      }
      return true;
    }
    if (this.#live && this.#ws?.readyState === WS_OPEN) {
      this.#sendPresence(presence);
      return true;
    }
    this.#presenceUnsent = true;
    return false;
  }

  /**
   * Sends a gateway command (e.g. OP 3 presence, OP 4 voice state update, OP 8 guild member chunking).
   * Returns false if the shard is not currently live and open.
   */
  sendCommand(op: number, d: unknown): boolean {
    if (!this.#live || this.#ws?.readyState !== WS_OPEN) return false;
    this.#send({ op, d });
    return true;
  }

  /**
   * Forces a reconnect. With `fresh: true`, clears the persisted session so it IDENTIFYs afresh, and clears a fatal
   * state (the only thing that does). Without `fresh`, a fatal shard stays fatal and this returns false.
   */
  async reconnect(options?: { fresh?: boolean }): Promise<boolean> {
    await this.load();
    if (this.#fatal) {
      if (!options?.fresh) return false;
      console.error(
        JSON.stringify({
          type: "cf_shared_gateway_fatal_cleared",
          shardId: this.#shardId,
          totalShards: this.#totalShards,
          code: this.#fatal.code,
        }),
      );
      this.#fatal = null;
      this.#state = "idle";
      this.#reconnectAttempts = 0;
      await this.#storage.delete(STORAGE_KEYS.FATAL);
      await this.#armWatchdogAlarm();
    }
    if (options?.fresh) {
      await this.#clearSession();
    }
    this.#reconnect(!options?.fresh, 0);
    return true;
  }

  /** Stops the shard permanently (closes with 1000 and deletes the watchdog alarm). */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#live = false;
    this.#state = "stopped";
    this.#stopHeartbeat();
    this.#clearReconnectTimer();
    this.#clearStatusReportTimer();
    const ws = this.#ws;
    this.#ws = null;
    try {
      ws?.close(1000, "stopped");
    } catch {}
    this.#alarmScheduledAt = null;
    await this.#storage.deleteAlarm();
  }

  status(): SharedGatewayStatus {
    const dispatch = this.#dispatchQueue?.stats();
    return {
      shardId: this.#shardId,
      totalShards: this.#totalShards,
      state: this.#state,
      live: this.#live,
      sessionId: this.#sessionId,
      resumeGatewayUrl: this.#resumeGatewayUrl,
      seq: this.#seq,
      botUserId: this.#botUserId,
      intents: this.#intents,
      refusedIntents: this.#refused?.intents ?? 0,
      heartbeatIntervalMs: this.#heartbeatIntervalMs,
      acked: this.#acked,
      latencyMs: this.#latencyMs,
      reconnectAttempts: this.#reconnectAttempts,
      nextReconnectAt: this.#nextReconnectAt,
      lastCloseCode: this.#lastCloseCode,
      lastHeartbeatSentAt: this.#lastHeartbeatSentAt,
      lastHeartbeatAckAt: this.#lastHeartbeatAckAt,
      lastDispatchAt: this.#lastDispatchAt,
      dispatchCount: this.#dispatchCount,
      presence: this.#presence,
      alarmScheduledAt: this.#alarmScheduledAt,
      sessionShard: this.#sessionId !== null ? this.#sessionShard : null,
      fatal: this.#fatal,
      identifiesToday: this.#pruneIdentifyHistory(this.#now()),
      dispatchInFlight: dispatch?.inFlight ?? 0,
      dispatchQueued: dispatch?.queued ?? 0,
      dispatchDropped: dispatch?.dropped ?? 0,
      dispatchRetrying: dispatch?.retrying ?? 0,
      dispatchFailed: dispatch?.failed ?? 0,
    };
  }

  /** What a new session asks for: the configured intents without those Discord refused (4014) lately. */
  #effectiveIntents(): number {
    return this.#intents & ~(this.#refused?.intents ?? 0);
  }

  /** Before an IDENTIFY: an intent Discord refused INTENT_RETRY_MS ago is asked for again. */
  #retryRefusedIntents(): void {
    if (this.#refused && this.#now() - this.#refused.at >= INTENT_RETRY_MS) {
      this.#refused = null;
      this.#track(this.#storage.delete(STORAGE_KEYS.REFUSED_INTENTS));
    }
  }

  #canResume(): boolean {
    return this.#sessionId !== null && this.#seq !== null;
  }

  #shardPair(): string { return shardPair(this.#shardId, this.#totalShards); }

  /**
   * A fatal close belongs to the shard pair it closed as. Running as another (SHARED_SHARD_COUNT changed, what a 4011
   * asks for), the shard may IDENTIFY again as the new pair; a close then makes it fatal again, as that pair.
   */
  async #clearFatalOfOtherShard(pair = this.#shardPair()): Promise<void> {
    if (!this.#fatal?.shard || this.#fatal.shard === pair) return;
    console.error(JSON.stringify({
      type: "cf_shared_gateway_fatal_cleared",
      shardId: this.#shardId,
      code: this.#fatal.code,
      from: this.#fatal.shard,
      to: pair,
      reason: "shard_count_changed",
    }));
    this.#fatal = null;
    if (this.#state === "fatal") this.#state = "idle";
    this.#reconnectAttempts = 0;
    await this.#storage.delete(STORAGE_KEYS.FATAL);
  }

  /**
   * A session made for another shard pair (the shard count changed) is let go: resumed, it would still get the old
   * pair's servers, so their events would come twice. Ends a live socket with 1000 (Discord drops the session) and
   * clears the saved session, so the next connect IDENTIFYs as this pair. `identifyingAs`: the pair a socket with no
   * session yet was opened for (start() passes the pair it had before its config), so a socket still between IDENTIFY
   * and READY when the count changes is let go too, instead of its READY being taken for the new pair.
   */
  async #dropSessionOfOtherShard(identifyingAs?: string): Promise<void> {
    const madeFor = this.#sessionId !== null ? this.#sessionShard : this.#ws ? identifyingAs ?? null : null;
    if (madeFor === null || madeFor === this.#shardPair()) return;
    console.log(JSON.stringify({ type: "cf_shared_gateway_reshard", shardId: this.#shardId, from: madeFor, to: this.#shardPair() }));
    const ws = this.#ws;
    if (ws) {
      this.#ws = null;
      this.#live = false;
      this.#handshakeStartedAt = null;
      this.#stopHeartbeat();
      this.#clearReconnectTimer();
      try { ws.close(1000, "resharding"); } catch {}
    }
    this.#sessionShard = null;
    await this.#clearSession();
  }

  #send(payload: GatewayPayload): void {
    if (this.#ws?.readyState === WS_OPEN) {
      this.#ws.send(JSON.stringify(payload));
    }
  }

  #sendPresence(presence: Presence): void {
    this.#send({ op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(presence) });
    this.#presenceUnsent = false;
    this.#lastPresenceSentAt = this.#now();
  }

  #onPayload(payload: GatewayPayload): void {
    if (typeof payload.s === "number") {
      this.#seq = payload.s;
    }

    switch (payload.op) {
      case GatewayOp.HELLO: {
        const d = payload.d as { heartbeat_interval?: number } | undefined;
        const interval = typeof d?.heartbeat_interval === "number" && d.heartbeat_interval > 0 ? d.heartbeat_interval : 41_250;
        this.#heartbeatIntervalMs = interval;
        this.#handshakeStartedAt = this.#now();
        this.#startHeartbeat(interval);
        this.#authenticate();
        return;
      }
      case GatewayOp.HEARTBEAT: {
        this.#send({ op: GatewayOp.HEARTBEAT, d: this.#seq });
        this.#lastHeartbeatSentAt = this.#now();
        return;
      }
      case GatewayOp.HEARTBEAT_ACK: {
        const now = this.#now();
        this.#acked = true;
        this.#lastHeartbeatAckAt = now;
        if (this.#lastHeartbeatSentAt !== null) {
          this.#latencyMs = Math.max(0, now - this.#lastHeartbeatSentAt);
        }
        return;
      }
      case GatewayOp.RECONNECT: {
        this.#reconnect(true, 0);
        return;
      }
      case GatewayOp.INVALID_SESSION: {
        const resumable = payload.d === true;
        if (!resumable) {
          this.#track(this.#clearSession());
        }
        const delayMs = resumable ? 0 : this.#jitter ? 1_000 + Math.floor(Math.random() * 4_000) : this.#reconnectBaseMs;
        this.#reconnect(resumable, delayMs);
        return;
      }
      case GatewayOp.DISPATCH: {
        this.#reconnectAttempts = 0;
        this.#lastDispatchAt = this.#now();
        this.#dispatchCount++;

        if (payload.t === "READY") {
          this.#voiceStates.clear();
          const d = (payload.d ?? {}) as {
            session_id?: string;
            resume_gateway_url?: string;
            user?: { id?: string };
          };
          if (typeof d.session_id === "string") this.#sessionId = d.session_id;
          if (typeof d.resume_gateway_url === "string") this.#resumeGatewayUrl = d.resume_gateway_url;
          if (typeof d.user?.id === "string") this.#botUserId = d.user.id;
          this.#live = true;
          this.#state = "connected";
          this.#handshakeStartedAt = null;
          this.#track(this.#persistSession());
          this.#sessionShard = this.#shardPair();
          this.#track(this.#storage.put(STORAGE_KEYS.SESSION_SHARD, this.#sessionShard));
          if (this.#presence && this.#presenceUnsent) {
            this.#sendPresence(this.#presence);
          } else if (this.#presence) {
            this.#lastPresenceSentAt = this.#now();
          }
        } else if (payload.t === "RESUMED") {
          this.#live = true;
          this.#state = "connected";
          this.#handshakeStartedAt = null;
          // RESUME does not carry presence; always refresh if configured.
          if (this.#presence) {
            this.#sendPresence(this.#presence);
          }
        }

        let voiceObserved = false;
        let voiceChange: VoiceChange | null = null;
        let channelOccupants: VoiceOccupant[] | null = null;
        if (payload.t === "GUILD_CREATE" || payload.t === "GUILD_DELETE" || payload.t === "VOICE_STATE_UPDATE") {
          voiceChange = this.#voiceStates.observe(payload.t, payload.d);
          voiceObserved = payload.t === "VOICE_STATE_UPDATE";
          if (voiceObserved && payload.d && typeof payload.d === "object") {
            const vs = payload.d as { guild_id?: unknown; channel_id?: unknown };
            if (typeof vs.guild_id === "string" && typeof vs.channel_id === "string" && vs.channel_id) {
              channelOccupants = this.#voiceStates.channelOccupants(vs.guild_id, vs.channel_id);
            }
          }
        }

        if (payload.t && this.#dispatchQueue && FORWARDED_GATEWAY_EVENTS.has(payload.t)) {
          this.#dispatchQueue.enqueue({
            source: "shared",
            shardId: this.#shardId,
            totalShards: this.#totalShards,
            type: payload.t,
            data: payload.d,
            meta: { session: this.#sessionId, seq: typeof payload.s === "number" ? payload.s : this.#seq },
            receivedAt: this.#lastDispatchAt,
            ...(voiceObserved ? { voiceObserved: true, voiceChange } : {}),
            ...(channelOccupants ? { channelOccupants } : {}),
          });
        }
        return;
      }
    }
  }

  #authenticate(): void {
    if (this.#canResume()) {
      this.#state = "resuming";
      this.#send({
        op: GatewayOp.RESUME,
        d: {
          token: this.#token,
          session_id: this.#sessionId,
          seq: this.#seq,
        },
      });
      return;
    }

    // Discord resets a token that IDENTIFYs 1,000 times in a day. A shard looping through INVALID_SESSION or closes
    // without ever reaching READY identifies on every attempt, so it stops at the budget and waits for room.
    const now = this.#now();
    if (this.#pruneIdentifyHistory(now) >= this.#identifiesPerDay) {
      const until = this.#identifyHistory[0]! + DAY_MS;
      const ws = this.#ws;
      this.#ws = null;
      this.#stopHeartbeat();
      this.#live = false;
      this.#handshakeStartedAt = null;
      try {
        ws?.close(1000, "identify_budget_exhausted");
      } catch {}
      this.#state = "exhausted";
      this.#nextReconnectAt = until;
      console.error(
        JSON.stringify({
          type: "cf_shared_gateway_identify_budget",
          shardId: this.#shardId,
          totalShards: this.#totalShards,
          identifies: this.#identifyHistory.length,
          until: new Date(until).toISOString(),
        }),
      );
      return;
    }
    this.#identifyHistory.push(now);
    this.#track(this.#storage.put(STORAGE_KEYS.IDENTIFIES, this.#identifyHistory));

    this.#state = "identifying";
    this.#presenceUnsent = false;
    this.#send({
      op: GatewayOp.IDENTIFY,
      d: {
        token: this.#token,
        intents: this.#effectiveIntents(),
        properties: { os: "cloudflare-workers", browser: "camel-bots", device: "camel-bots" },
        shard: [this.#shardId, this.#totalShards],
        ...(this.#presence ? { presence: presencePayload(this.#presence) } : {}),
      },
    });
  }

  /** Drops IDENTIFYs older than a day; returns how many remain. */
  #pruneIdentifyHistory(now: number): number {
    while (this.#identifyHistory.length > 0 && this.#identifyHistory[0]! <= now - DAY_MS) this.#identifyHistory.shift();
    return this.#identifyHistory.length;
  }

  #startHeartbeat(intervalMs: number): void {
    this.#stopHeartbeat();
    this.#acked = true;
    if (!this.#useInternalTimers) return;
    const ws = this.#ws;
    if (!ws) return;

    const beat = () => {
      if (this.#ws !== ws || ws.readyState !== WS_OPEN) return;
      if (!this.#acked) {
        this.#reportStatus({ kind: "stalled" });
        this.#reconnect(true);
        return;
      }
      this.sendHeartbeat();
    };

    const firstDelay = this.#jitter ? Math.max(10, Math.floor(intervalMs * Math.random())) : intervalMs;
    this.#heartbeatTimer = setTimeout(() => {
      if (this.#ws !== ws) return;
      beat();
      if (this.#ws === ws && !this.#stopped) {
        this.#heartbeatTimer = setInterval(beat, intervalMs);
      }
    }, firstDelay);
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer !== null) {
      clearTimeout(this.#heartbeatTimer);
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  #reconnect(resume: boolean, delayOverrideMs?: number): void {
    this.#live = false;
    this.#handshakeStartedAt = null;
    this.#stopHeartbeat();
    const ws = this.#ws;
    this.#ws = null;
    try {
      ws?.close(RECONNECT_CLOSE, "reconnecting");
    } catch {}
    if (!resume) {
      this.#sessionId = null;
      this.#resumeGatewayUrl = null;
      this.#seq = null;
      this.#persistedSeq = null;
      this.#track(this.#clearSession());
    } else if (this.#seq !== null && this.#seq !== this.#persistedSeq) {
      this.#persistedSeq = this.#seq;
      this.#track(this.#storage.put(STORAGE_KEYS.SEQ, this.#seq));
    }
    this.#scheduleReconnect(delayOverrideMs);
  }

  #onClose(code: number): void {
    this.#live = false;
    this.#handshakeStartedAt = null;
    this.#ws = null;
    this.#stopHeartbeat();
    this.#lastCloseCode = code;

    if (this.#stopped) {
      this.#state = "stopped";
      return;
    }
    // 4014: Discord refused a privileged intent (it doesn't say which). As the Node gateway did, connect again without
    // the newest one asked for (withoutRefusedIntent), so bots keep hearing mentions, DMs and reactions rather than the
    // shard staying down; each refusal asks for fewer, so this ends, and only an empty choice is fatal.
    if (code === 4014) {
      const from = this.#effectiveIntents();
      const to = withoutRefusedIntent(from);
      if (to !== from) {
        this.#refused = { intents: (this.#refused?.intents ?? 0) | (from & ~to), at: this.#now() };
        console.error(JSON.stringify({ type: "cf_shared_gateway_intent_refused", shardId: this.#shardId, from, to }));
        this.#track(this.#storage.put(STORAGE_KEYS.REFUSED_INTENTS, this.#refused));
        // Recorded as the Node gateway did on a 4014: gateway_fatal with the code and the intents refused.
        this.#reportStatus({ kind: "fatal", code, intents: from });
        this.#track(this.#clearSession());
        this.#scheduleReconnect(0);
        return;
      }
    }
    if (FATAL_CLOSE_CODES.has(code)) {
      // Persisted: `start()` (the cron, every minute) and a fresh isolate must not IDENTIFY again with the same token
      // and intents. Only `reconnect({ fresh: true })` clears it, or running as another shard pair (#clearFatalOfOtherShard).
      this.#state = "fatal";
      this.#fatal = { code, at: this.#now(), shard: this.#shardPair() };
      console.error(
        JSON.stringify({
          type: "cf_shared_gateway_fatal",
          shardId: this.#shardId,
          totalShards: this.#totalShards,
          code,
          intents: this.#intents,
          ...(code === 4011 ? { action: SHARDING_REQUIRED_ACTION } : {}),
        }),
      );
      this.#track(Promise.all([this.#storage.put(STORAGE_KEYS.FATAL, this.#fatal), this.#clearSession()]));
      this.#reportStatus({ kind: "fatal", code, intents: this.#intents });
      return;
    }
    if (NEW_SESSION_CLOSE_CODES.has(code)) {
      this.#sessionId = null;
      this.#resumeGatewayUrl = null;
      this.#seq = null;
      this.#track(this.#clearSession());
    }
    // Our own reconnect closes (RECONNECT_CLOSE) are not Discord closing on us.
    if (code !== RECONNECT_CLOSE) this.#reportStatus({ kind: "closed", code });
    this.#scheduleReconnect();
  }

  #scheduleReconnect(delayOverrideMs?: number): void {
    if (this.#stopped) return;
    // The override (OP 7, INVALID_SESSION's 1-5 s) is a floor, not a replacement: `reconnectAttempts` only resets on a
    // dispatch, so a shard that never reaches READY backs off to `reconnectMaxMs` instead of retrying every few seconds.
    const backoffMs =
      this.#reconnectAttempts === 0
        ? 0
        : Math.min(this.#reconnectMaxMs, this.#reconnectBaseMs * 2 ** (this.#reconnectAttempts - 1));
    const delayMs = Math.max(delayOverrideMs ?? 0, backoffMs);
    this.#reconnectAttempts++;
    this.#state = "reconnecting";
    this.#nextReconnectAt = this.#now() + delayMs;

    if (!this.#useInternalTimers) return;
    this.#clearReconnectTimer();
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (!this.#stopped && !this.#ws && this.#state !== "fatal") {
        this.connect();
      }
    }, delayMs);
  }

  async #persistSession(): Promise<void> {
    const writes: Promise<void>[] = [];
    if (this.#sessionId !== null) writes.push(this.#storage.put(STORAGE_KEYS.SESSION_ID, this.#sessionId));
    if (this.#resumeGatewayUrl !== null) writes.push(this.#storage.put(STORAGE_KEYS.RESUME_URL, this.#resumeGatewayUrl));
    if (this.#seq !== null) {
      this.#persistedSeq = this.#seq;
      writes.push(this.#storage.put(STORAGE_KEYS.SEQ, this.#seq));
    }
    await Promise.all(writes);
  }

  async #clearSession(): Promise<void> {
    this.#sessionId = null;
    this.#resumeGatewayUrl = null;
    this.#seq = null;
    this.#persistedSeq = null;
    await this.#storage.delete([STORAGE_KEYS.SESSION_ID, STORAGE_KEYS.RESUME_URL, STORAGE_KEYS.SEQ]);
  }

  async #armWatchdogAlarm(): Promise<void> {
    const at = this.#now() + this.#watchdogIntervalMs;
    this.#alarmScheduledAt = at;
    await this.#storage.setAlarm(at);
  }

  #track(promise: Promise<unknown>): void {
    this.#waitUntil(promise.catch((err) => this.#onError(err)));
  }

  #clearStatusReportTimer(): void {
    if (this.#statusReportTimer !== null) {
      clearTimeout(this.#statusReportTimer);
      this.#statusReportTimer = null;
    }
  }

  #armStatusReportTimer(delayMs: number): void {
    this.#clearStatusReportTimer();
    if (!this.#useInternalTimers) return;
    this.#statusReportTimer = setTimeout(() => {
      this.#statusReportTimer = null;
      this.#flushStatusReports();
    }, Math.max(0, delayMs));
  }

  #reportStatus(event: Omit<SharedGatewayStatusEvent, "shardId" | "totalShards">): void {
    if (!this.#onStatus) return;
    if (this.#pendingStatusReports.length >= 32) {
      this.#pendingStatusReports.shift();
    }
    this.#pendingStatusReports.push({
      event: { ...event, shardId: this.#shardId, totalShards: this.#totalShards },
      tries: 0,
      nextRetryAt: this.#now(),
    });
    this.#flushStatusReports();
  }

  #flushStatusReports(): void {
    if (!this.#onStatus || this.#statusReportInFlight || this.#pendingStatusReports.length === 0) return;
    const head = this.#pendingStatusReports[0]!;
    const remaining = head.nextRetryAt - this.#now();
    if (remaining > 0) {
      this.#armStatusReportTimer(remaining);
      return;
    }
    this.#clearStatusReportTimer();
    this.#statusReportInFlight = true;
    this.#track(this.#drainStatusReports());
  }

  async #drainStatusReports(): Promise<void> {
    try {
      while (this.#onStatus && this.#pendingStatusReports.length > 0) {
        const item = this.#pendingStatusReports[0]!;
        const remaining = item.nextRetryAt - this.#now();
        if (remaining > 0) {
          this.#armStatusReportTimer(remaining);
          break;
        }
        try {
          await this.#onStatus(item.event);
          this.#pendingStatusReports.shift();
        } catch (error) {
          const delayMs = DISPATCH_RETRY_DELAYS_MS[item.tries];
          const retryable = !(error instanceof GatewayForwardError) || error.retryable;
          if (delayMs === undefined || !retryable) {
            this.#pendingStatusReports.shift();
            this.#onError(error);
            continue;
          }
          item.tries++;
          item.nextRetryAt = this.#now() + delayMs;
          this.#armStatusReportTimer(delayMs);
          break;
        }
      }
    } finally {
      this.#statusReportInFlight = false;
    }
  }
}

export interface SharedGatewayEnv {
  DISCORD_TOKEN?: string;
  DISCORD_GATEWAY_URL?: string;
  DISCORD_INTENTS?: string;
  DISCORD_TOTAL_SHARDS?: string;
  /** The deploy's shard count in wrangler.jsonc. DISCORD_TOTAL_SHARDS is the older name, read when this is unset. */
  SHARED_SHARD_COUNT?: string;
  INTERNAL_SECRET?: string;
  WORKER_ORIGIN?: string;
  DISPATCH_URL?: string;
  APP_STATUS_URL?: string;
  DISPATCH_SERVICE?: FetcherLike;
  [key: string]: unknown;
}

/**
 * Only Discord Gateway dispatch event types that `camel-bots-worker` actually processes.
 * Filtering noisy/ignored events (`READY`, `RESUMED`, `PRESENCE_UPDATE`, `TYPING_START`, etc.)
 * inside the DO avoids thousands of wasted Worker invocations and Hyperdrive PG connections.
 */
export const FORWARDED_GATEWAY_EVENTS = new Set([
  "MESSAGE_CREATE",
  "MESSAGE_UPDATE",
  "MESSAGE_DELETE",
  "MESSAGE_DELETE_BULK",
  "MESSAGE_REACTION_ADD",
  "MESSAGE_REACTION_REMOVE",
  "GUILD_MEMBER_ADD",
  "GUILD_MEMBER_REMOVE",
  "GUILD_CREATE",
  "GUILD_UPDATE",
  "GUILD_DELETE",
  "CHANNEL_CREATE",
  "CHANNEL_UPDATE",
  // Threads' parents, for the Worker's ThreadMap (src/discord/threads.ts): a bot bound to a channel hears its threads.
  "THREAD_CREATE",
  "THREAD_UPDATE",
  "THREAD_DELETE",
  "THREAD_LIST_SYNC",
  "VOICE_STATE_UPDATE",
  "VOICE_SERVER_UPDATE",
  "GUILD_AUDIT_LOG_ENTRY_CREATE",
  "ENTITLEMENT_CREATE",
  "ENTITLEMENT_UPDATE",
  "ENTITLEMENT_DELETE",
  "SUBSCRIPTION_CREATE",
  "SUBSCRIPTION_UPDATE",
  "SUBSCRIPTION_DELETE",
  "INTERACTION_CREATE",
  "PRESENCE_CHANGE",
]);

/**
 * Keeps the guild and channel fields used by dispatch, and a GUILD_CREATE's active threads as id, type and parent (the
 * Worker's ThreadMap reads them, so a new session's open threads need no lookup). The allowlist excludes heavy arrays
 * such as members, presences, roles, emojis, stickers, stage instances, scheduled events, and sounds.
 */
export function trimGatewayEnvelope(envelope: GatewayDispatchEnvelope): GatewayDispatchEnvelope {
  if (envelope.type.startsWith("THREAD_")) return trimThreadEnvelope(envelope);
  if ((envelope.type !== "GUILD_CREATE" && envelope.type !== "GUILD_UPDATE") || !envelope.data || typeof envelope.data !== "object") {
    return envelope;
  }
  const d = envelope.data as Record<string, unknown>;
  const channels = Array.isArray(d.channels)
    ? (d.channels as Array<Record<string, unknown>>).map((c) => ({
        id: c.id,
        type: c.type,
        flags: c.flags,
        ...(c.name === HIDDEN_CHANNEL_NAME ? { name: c.name } : {}),
      }))
    : undefined;
  const threads = envelope.type === "GUILD_CREATE" && Array.isArray(d.threads)
    ? (d.threads as Array<Record<string, unknown>>)
        .filter((t) => typeof t.id === "string" && typeof t.parent_id === "string")
        .map((t) => ({ id: t.id, type: t.type, parent_id: t.parent_id }))
    : [];
  return {
    ...envelope,
    data: {
      id: d.id,
      name: d.name,
      unavailable: d.unavailable,
      member_count: d.member_count,
      preferred_locale: d.preferred_locale,
      features: d.features,
      premium_tier: d.premium_tier,
      owner_id: d.owner_id,
      joined_at: d.joined_at,
      ...(channels ? { channels } : {}),
      ...(threads.length ? { threads } : {}),
    },
  };
}

/** A thread event, cut to what ThreadMap reads: each thread's id, type and parent (a THREAD_LIST_SYNC's many). */
export function trimThreadEnvelope(envelope: GatewayDispatchEnvelope): GatewayDispatchEnvelope {
  if (!envelope.data || typeof envelope.data !== "object") return envelope;
  const d = envelope.data as Record<string, unknown>;
  const thread = (t: Record<string, unknown>) => ({ id: t.id, type: t.type, parent_id: t.parent_id });
  const data = envelope.type === "THREAD_LIST_SYNC"
    ? { guild_id: d.guild_id, threads: Array.isArray(d.threads) ? (d.threads as Array<Record<string, unknown>>).map(thread) : [] }
    : { ...thread(d), guild_id: d.guild_id };
  return { ...envelope, data };
}

export interface GatewayDispatchQueueStats {
  inFlight: number;
  queued: number;
  /** Waiting events pushed out by newer ones when the queue was full. */
  dropped: number;
  /** Failed forwards waiting to be sent again. */
  retrying: number;
  /** Forwards that failed for good: refused (4xx but 429), or still failing after their retries. */
  failed: number;
}

/**
 * Waits before each new try of a failed forward. Sending one again is safe: the Worker writes each event to its inbox
 * under the event's key first (WorkerInbox), so a forward that landed after all runs nothing twice.
 */
export const DISPATCH_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000];

/** A forward the Worker answered with an error status: a 4xx other than 429 is for good, anything else worth another try. */
export class GatewayForwardError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "GatewayForwardError";
    this.status = status;
  }
  get retryable(): boolean {
    return this.status >= 500 || this.status === 429;
  }
}

interface DispatchQueueOptions {
  dispatch: (envelope: GatewayDispatchEnvelope) => void | Promise<void>;
  maxConcurrency?: number;
  maxQueued?: number;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** A forward that failed for good (after its retries). */
  onError?: (error: unknown) => void;
  onOverflow?: (stats: GatewayDispatchQueueStats) => void;
  /** DISPATCH_RETRY_DELAYS_MS by default; [] never retries. */
  retryDelaysMs?: readonly number[];
  /** Runs a retry later (setTimeout). */
  setTimer?: (callback: () => void, ms: number) => void;
}

interface QueuedDispatch {
  envelope: GatewayDispatchEnvelope;
  /** Tries made before this one. */
  tries: number;
}

function defaultSetTimer(callback: () => void, ms: number): void {
  const timer = setTimeout(callback, ms) as unknown as { unref?: () => void };
  timer.unref?.();
}

/**
 * Holds only trimmed envelopes and replaces the oldest waiting dispatch on overflow. A forward that fails (the Worker
 * threw or was unreachable) is sent again after DISPATCH_RETRY_DELAYS_MS, without holding its slot meanwhile; before
 * 2026-11-28 it was logged and lost. At most `maxQueued` wait for a retry at once: past that, a failure is final.
 */
export class BoundedDispatchQueue {
  readonly #dispatch: DispatchQueueOptions["dispatch"];
  readonly #maxConcurrency: number;
  readonly #maxQueued: number;
  readonly #waitUntil: NonNullable<DispatchQueueOptions["waitUntil"]>;
  readonly #onError: NonNullable<DispatchQueueOptions["onError"]>;
  readonly #onOverflow: NonNullable<DispatchQueueOptions["onOverflow"]>;
  readonly #retryDelaysMs: readonly number[];
  readonly #setTimer: NonNullable<DispatchQueueOptions["setTimer"]>;
  readonly #queued: QueuedDispatch[] = [];
  #inFlight = 0;
  #dropped = 0;
  #retrying = 0;
  #failed = 0;

  constructor(options: DispatchQueueOptions) {
    this.#dispatch = options.dispatch;
    this.#maxConcurrency = options.maxConcurrency ?? 4;
    this.#maxQueued = options.maxQueued ?? 256;
    if (!Number.isSafeInteger(this.#maxConcurrency) || this.#maxConcurrency < 1) {
      throw new RangeError("maxConcurrency must be a positive integer");
    }
    if (!Number.isSafeInteger(this.#maxQueued) || this.#maxQueued < 0) {
      throw new RangeError("maxQueued must be a non-negative integer");
    }
    this.#onError = options.onError ?? ((error) => console.error("Gateway dispatch failed:", error));
    this.#waitUntil = options.waitUntil ?? ((promise) => { void promise.catch(this.#onError); });
    this.#onOverflow = options.onOverflow ?? ((stats) => console.warn(JSON.stringify({
      type: "cf_gateway_dispatch_queue_overflow",
      ...stats,
    })));
    this.#retryDelaysMs = options.retryDelaysMs ?? DISPATCH_RETRY_DELAYS_MS;
    this.#setTimer = options.setTimer ?? defaultSetTimer;
  }

  enqueue(envelope: GatewayDispatchEnvelope): void {
    this.#push({ envelope: trimGatewayEnvelope(envelope), tries: 0 });
  }

  stats(): GatewayDispatchQueueStats {
    return { inFlight: this.#inFlight, queued: this.#queued.length, dropped: this.#dropped, retrying: this.#retrying, failed: this.#failed };
  }

  #push(item: QueuedDispatch): void {
    if (this.#inFlight < this.#maxConcurrency) {
      this.#waitUntil(this.#drain(item));
      return;
    }

    const overflow = this.#queued.length >= this.#maxQueued;
    if (overflow) {
      this.#queued.shift();
      this.#dropped++;
    }
    if (this.#maxQueued > 0) this.#queued.push(item);
    if (overflow) this.#onOverflow(this.stats());
  }

  async #drain(item: QueuedDispatch | undefined): Promise<void> {
    this.#inFlight++;
    try {
      while (item) {
        try {
          await this.#dispatch(item.envelope);
        } catch (error) {
          this.#failedOnce(item, error);
        }
        item = this.#queued.shift();
      }
    } finally {
      this.#inFlight--;
    }
  }

  #failedOnce(item: QueuedDispatch, error: unknown): void {
    const delayMs = this.#retryDelaysMs[item.tries];
    const retryable = !(error instanceof GatewayForwardError) || error.retryable;
    if (delayMs === undefined || !retryable || this.#retrying >= this.#maxQueued) {
      this.#failed++;
      this.#onError(error);
      return;
    }
    this.#retrying++;
    this.#setTimer(() => {
      this.#retrying--;
      this.#push({ envelope: item.envelope, tries: item.tries + 1 });
    }, delayMs);
  }
}

/**
 * Posts a shard's status event to the control plane's `POST /_internal/gateway/app-status` as `{ event: "shared", ... }`
 * (DISPATCH_SERVICE, or the HTTP endpoint), which records the matching `gateway_*` ops event.
 */
export function createStatusReporter(
  env: { INTERNAL_SECRET?: string; APP_STATUS_URL?: string; WORKER_ORIGIN?: string; DISPATCH_SERVICE?: FetcherLike },
  fetchImpl: typeof fetch = fetch,
): (event: SharedGatewayStatusEvent) => Promise<void> {
  return async (event) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
    const body = JSON.stringify({ event: "shared", ...event });
    if (env.DISPATCH_SERVICE) {
      const res = await env.DISPATCH_SERVICE.fetch("https://internal/_internal/gateway/app-status", { method: "POST", headers, body });
      await res.arrayBuffer().catch(() => {});
      if (!res.ok) throw new GatewayForwardError(`DISPATCH_SERVICE rejected shared status ${event.kind} (${res.status})`, res.status);
      return;
    }
    const endpoint =
      env.APP_STATUS_URL ||
      (env.WORKER_ORIGIN ? `${env.WORKER_ORIGIN.replace(/\/+$/, "")}/_internal/gateway/app-status` : null);
    if (!endpoint) return;
    const res = await fetchImpl(endpoint, { method: "POST", headers, body });
    await res.arrayBuffer().catch(() => {});
    if (!res.ok) throw new GatewayForwardError(`App status endpoint ${endpoint} rejected shared status ${event.kind} (${res.status})`, res.status);
  };
}

/** Creates a dispatch forwarder that posts GatewayDispatchEnvelope to DISPATCH_SERVICE or the HTTP endpoint. */
export function createDispatchForwarder(
  env: { INTERNAL_SECRET?: string; DISPATCH_URL?: string; WORKER_ORIGIN?: string; DISPATCH_SERVICE?: FetcherLike },
  fetchImpl: typeof fetch = fetch,
): (envelope: GatewayDispatchEnvelope) => Promise<void> {
  return async (envelope) => {
    if (!FORWARDED_GATEWAY_EVENTS.has(envelope.type)) return;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
    const body = JSON.stringify(trimGatewayEnvelope(envelope));

    if (env.DISPATCH_SERVICE) {
      const res = await env.DISPATCH_SERVICE.fetch("https://internal/_internal/gateway/dispatch", {
        method: "POST",
        headers,
        body,
      });
      await res.arrayBuffer().catch(() => {});
      if (!res.ok) {
        throw new GatewayForwardError(`DISPATCH_SERVICE rejected ${envelope.type} (${res.status})`, res.status);
      }
      return;
    }

    const endpoint =
      env.DISPATCH_URL ||
      (env.WORKER_ORIGIN ? `${env.WORKER_ORIGIN.replace(/\/+$/, "")}/_internal/gateway/dispatch` : null);
    if (!endpoint) return;

    const res = await fetchImpl(endpoint, { method: "POST", headers, body });
    await res.arrayBuffer().catch(() => {});
    if (!res.ok) {
      throw new GatewayForwardError(`Dispatch endpoint ${endpoint} rejected ${envelope.type} (${res.status})`, res.status);
    }
  };
}

function parseShardIdFromName(name?: string): number {
  if (!name) return 0;
  const match = name.match(/shared-shard-(\d+)$/);
  return match ? Number(match[1]) : 0;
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
 * Cloudflare Durable Object hosting a single shard (`shared-shard-N`) of camel-bots's shared Discord Gateway.
 */
export class SharedGatewayDO {
  readonly #ctx: DurableObjectStateLike;
  readonly #env: SharedGatewayEnv;
  readonly controller: SharedGatewayController;

  constructor(
    ctx: DurableObjectStateLike,
    env: SharedGatewayEnv,
    options?: Partial<SharedGatewayControllerOptions>,
  ) {
    this.#ctx = ctx;
    this.#env = env;

    const parsedIntents = env.DISCORD_INTENTS ? Number(env.DISCORD_INTENTS) : EDGE_INTENTS;

    this.controller = new SharedGatewayController({
      storage: ctx.storage,
      waitUntil: (p) => ctx.waitUntil(p),
      shardId: options?.shardId ?? parseShardIdFromName(ctx.id?.name),
      totalShards: options?.totalShards ?? configuredShardCount(env),
      token: options?.token ?? env.DISCORD_TOKEN ?? "",
      intents: options?.intents ?? (Number.isInteger(parsedIntents) ? parsedIntents : EDGE_INTENTS),
      gatewayUrl: options?.gatewayUrl ?? env.DISCORD_GATEWAY_URL ?? DEFAULT_GATEWAY_URL,
      onDispatch: options?.onDispatch ?? createDispatchForwarder(env),
      onStatus: options?.onStatus ?? createStatusReporter(env),
      ...options,
    });
  }

  async alarm(): Promise<void> {
    if (await this.#retired()) return;
    await this.controller.onAlarm();
  }

  /**
   * A shard at or past the deploy's count (SHARED_SHARD_COUNT was lowered) stops itself on its next alarm: the cron
   * no longer starts it, and left running, its servers' events would come twice (they're also on a lower shard now).
   */
  async #retired(): Promise<boolean> {
    const count = configuredShardCount(this.#env);
    if (count === undefined) return false;
    await this.controller.load();
    const { shardId } = this.controller.status();
    if (shardId < count) return false;
    console.log(JSON.stringify({ type: "cf_shared_gateway_retired", shardId, shardCount: count }));
    await this.controller.stop();
    return true;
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

    if (request.method === "POST" && (pathname === "/start" || pathname === "/configure")) {
      const body = (await request.json().catch(() => ({}))) as {
        shardId?: number;
        totalShards?: number;
        token?: string;
        intents?: number;
        gatewayUrl?: string;
        presence?: Presence | null;
      };
      const started = await this.controller.start({
        ...body,
        token: body.token ?? this.#env.DISCORD_TOKEN,
      });
      if (!started) {
        return jsonResponse({ ok: false, error: "fatal", status: this.controller.status() }, 409);
      }
      return jsonResponse({ ok: true, status: this.controller.status() });
    }

    if (request.method === "POST" && pathname === "/voice/occupants") {
      await this.controller.load();
      const body = (await request.json().catch(() => null)) as { guild?: unknown; channel?: unknown } | null;
      if (typeof body?.guild !== "string" || typeof body.channel !== "string") {
        return jsonResponse({ ok: false, error: "invalid_voice_occupants_query" }, 400);
      }
      const occupants = this.controller.channelOccupants(body.guild, body.channel);
      return jsonResponse({
        ok: true,
        complete: occupants !== null,
        ...(occupants !== null ? { occupants } : {}),
      });
    }

    if (request.method === "POST" && pathname === "/command") {
      await this.controller.load();
      const body = (await request.json().catch(() => null)) as
        | { type?: string; op?: number; d?: unknown; data?: unknown; presence?: Presence | null }
        | null;
      if (!body || typeof body !== "object") {
        return jsonResponse({ ok: false, error: "invalid_json" }, 400);
      }

      if (body.type === "presence" || body.op === GatewayOp.PRESENCE_UPDATE) {
        if (body.presence !== undefined) {
          const sent = await this.controller.setPresence(body.presence);
          return jsonResponse({ ok: true, sent, queued: !sent && body.presence !== null });
        }
        const sent = this.controller.sendCommand(GatewayOp.PRESENCE_UPDATE, body.d ?? body.data);
        return jsonResponse({ ok: sent, ...(sent ? {} : { error: "not_live" }) }, sent ? 200 : 503);
      }

      if (body.type === "guild_members" || body.op === GatewayOp.REQUEST_GUILD_MEMBERS) {
        const sent = this.controller.sendCommand(GatewayOp.REQUEST_GUILD_MEMBERS, body.d ?? body.data);
        return jsonResponse({ ok: sent, ...(sent ? {} : { error: "not_live" }) }, sent ? 200 : 503);
      }

      if (body.type === "voice_state" || body.op === GatewayOp.VOICE_STATE_UPDATE) {
        const sent = this.controller.sendCommand(GatewayOp.VOICE_STATE_UPDATE, body.d ?? body.data);
        return jsonResponse({ ok: sent, ...(sent ? {} : { error: "not_live" }) }, sent ? 200 : 503);
      }

      if (typeof body.op === "number") {
        const sent = this.controller.sendCommand(body.op, body.d ?? body.data);
        return jsonResponse({ ok: sent, ...(sent ? {} : { error: "not_live" }) }, sent ? 200 : 503);
      }

      return jsonResponse({ ok: false, error: "unsupported_command" }, 400);
    }

    if (request.method === "POST" && pathname === "/reconnect") {
      const body = (await request.json().catch(() => ({}))) as { fresh?: boolean };
      const reconnected = await this.controller.reconnect({ fresh: body.fresh === true });
      if (!reconnected) {
        return jsonResponse({ ok: false, error: "fatal_needs_fresh", status: this.controller.status() }, 409);
      }
      return jsonResponse({ ok: true, status: this.controller.status() });
    }

    if (request.method === "POST" && pathname === "/stop") {
      await this.controller.stop();
      return jsonResponse({ ok: true, status: this.controller.status() });
    }

    return jsonResponse({ error: "not_found", path: pathname }, 404);
  }
}
