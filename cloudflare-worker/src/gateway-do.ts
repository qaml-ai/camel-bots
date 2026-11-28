/**
 * Pure Cloudflare Durable Object Discord Gateway client for camel-bots's shared sharded bot.
 *
 * Replaces AWS ECS `camel-bots-gateway` containers with one Durable Object per shard
 * (`shared-shard-0`, `shared-shard-1`, ...):
 *
 * - Holds ONE persistent outbound Discord Gateway WebSocket (`wss://gateway.discord.gg?v=10&encoding=json`).
 * - Persists `session_id`, `resume_gateway_url`, and last `seq` in DO storage (`ctx.storage`) so restarts,
 *   deployments, or evictions can send OP 6 RESUME and receive Discord's replay.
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

import { HIDDEN_CHANNEL_NAME } from "../../src/discord/api.ts";

export const API_VERSION = 10;
export const DEFAULT_GATEWAY_URL = "wss://gateway.discord.gg";
export const DEFAULT_WATCHDOG_INTERVAL_MS = 25_000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
export const DEFAULT_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_RECONNECT_MAX_MS = 30_000;
export const DEFAULT_PRESENCE_REFRESH_MS = 15 * 60_000;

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
 * The shared camel app's intents: the edge's and Server Members, as the Node gateway asked for while the camel app's
 * flags had it (src/discord/apps.ts `sharedIntents`), so its bots hear members join and leave. No presences (the Node
 * gateway asked for them only with SHARED_PRESENCE). A 4014 drops the refused intent for INTENT_RETRY_MS, not the shard.
 */
export const SHARED_INTENTS = EDGE_INTENTS | Intents.GUILD_MEMBERS;
/** How long the shared gateway goes without an intent Discord refused (4014) before a new session asks for it again. */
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

/** Close codes after which reconnecting with the same config cannot succeed. */
export const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
/** Close codes after which Discord invalidates the session and requires a fresh IDENTIFY. */
export const NEW_SESSION_CLOSE_CODES = new Set([4007, 4009]);
/** Non-1000/1001 close code so Discord preserves the session for RESUME. */
export const RECONNECT_CLOSE = 4000;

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
}

export interface PersistedShardConfig {
  shardId: number;
  totalShards: number;
  /** Intents a /start named; without them, the controller's (SHARED_INTENTS, or DISCORD_INTENTS). */
  requestedIntents?: number;
  /**
   * Written by every start until 2026-11-28, named or not (so it kept EDGE_INTENTS after the default changed). Read only
   * as the intents a session from then was made with.
   */
  intents?: number;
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
  /** What a new session asks for: `requestedIntents` without `refusedIntents`. */
  intents: number;
  requestedIntents: number;
  /** Intents Discord refused (4014) in the last INTENT_RETRY_MS, left out until then. */
  refusedIntents: number;
  /** What the current session was made with (it keeps them: other intents take a new session). */
  sessionIntents: number | null;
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
}

export interface SharedIntentRefusal {
  shardId: number;
  /** The intents asked for, and those the shard asks for now. */
  from: number;
  to: number;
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
  /** Disable random jitter on first heartbeat & invalid session backoff (useful in deterministic tests). */
  jitter?: boolean;
  /** Whether to manage internal setInterval heartbeats in addition to alarm() watchdog (default true). */
  useInternalTimers?: boolean;
  now?: () => number;
  createWebSocket?: WebSocketFactory;
  onDispatch?: (envelope: GatewayDispatchEnvelope) => void | Promise<void>;
  /** Discord refused an intent (4014) and the shard connects without it: the Worker records an ops event. */
  onIntentRefused?: (refusal: SharedIntentRefusal) => void | Promise<void>;
  dispatchConcurrency?: number;
  maxQueuedDispatches?: number;
  onError?: (error: unknown) => void;
}

const STORAGE_KEYS = {
  SESSION_ID: "session_id",
  RESUME_URL: "resume_gateway_url",
  SEQ: "seq",
  CONFIG: "shard_config",
  PRESENCE: "presence",
  SESSION_INTENTS: "session_intents",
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
  readonly #onError: (error: unknown) => void;
  readonly #onIntentRefused?: (refusal: SharedIntentRefusal) => void | Promise<void>;
  readonly #watchdogIntervalMs: number;
  readonly #handshakeTimeoutMs: number;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  readonly #presenceRefreshMs: number;
  readonly #jitter: boolean;
  readonly #useInternalTimers: boolean;

  #shardId: number;
  #totalShards: number;
  #token: string;
  #intents: number;
  /** Whether a /start named `#intents` (kept in the config, so a restart asks for them too). */
  #intentsNamed = false;
  /** Intents Discord refused (4014), and when: left out of new sessions for INTENT_RETRY_MS. */
  #refused: { intents: number; at: number } | null = null;
  /** The intents the session was made with (READY), and those the last IDENTIFY asked for. */
  #sessionIntents: number | null = null;
  #identifiedIntents: number | null = null;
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

  constructor(options: SharedGatewayControllerOptions) {
    this.#storage = options.storage;
    this.#waitUntil = options.waitUntil ?? ((p) => { void p.catch(() => {}); });
    this.#now = options.now ?? (() => Date.now());
    this.#createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.#onError = options.onError ?? ((err) => console.error(JSON.stringify({ type: "cf_shared_gateway_error", shardId: this.#shardId, error: err instanceof Error ? err.message : String(err) })));
    this.#onIntentRefused = options.onIntentRefused;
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
    this.#jitter = options.jitter ?? true;
    this.#useInternalTimers = options.useInternalTimers ?? true;

    this.#shardId = options.shardId ?? 0;
    this.#totalShards = options.totalShards ?? 1;
    this.#token = options.token ?? "";
    this.#intents = options.intents ?? SHARED_INTENTS;
    this.#gatewayUrl = options.gatewayUrl ?? DEFAULT_GATEWAY_URL;
    this.#presence = options.presence ?? null;
  }

  /** Hydrates persisted session & shard config from DO storage (idempotent). */
  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    const [sessionId, resumeUrl, seq, savedConfig, savedPresence, sessionIntents, refused] = await Promise.all([
      this.#storage.get<string>(STORAGE_KEYS.SESSION_ID),
      this.#storage.get<string>(STORAGE_KEYS.RESUME_URL),
      this.#storage.get<number>(STORAGE_KEYS.SEQ),
      this.#storage.get<PersistedShardConfig>(STORAGE_KEYS.CONFIG),
      this.#storage.get<Presence | null>(STORAGE_KEYS.PRESENCE),
      this.#storage.get<number>(STORAGE_KEYS.SESSION_INTENTS),
      this.#storage.get<{ intents: number; at: number }>(STORAGE_KEYS.REFUSED_INTENTS),
    ]);
    if (typeof sessionId === "string" && sessionId.length > 0) this.#sessionId = sessionId;
    if (typeof resumeUrl === "string" && resumeUrl.length > 0) this.#resumeGatewayUrl = resumeUrl;
    if (typeof seq === "number" && Number.isFinite(seq)) {
      this.#seq = seq;
      this.#persistedSeq = seq;
    }
    if (savedConfig) {
      if (this.#shardId === 0 && savedConfig.shardId !== 0) this.#shardId = savedConfig.shardId;
      if (this.#totalShards === 1 && savedConfig.totalShards !== 1) this.#totalShards = savedConfig.totalShards;
      if (typeof savedConfig.requestedIntents === "number") {
        this.#intents = savedConfig.requestedIntents;
        this.#intentsNamed = true;
      }
      if (savedConfig.gatewayUrl) this.#gatewayUrl = savedConfig.gatewayUrl;
    }
    // A session saved before session_intents was made with the intents its start wrote into the config.
    const madeWith = typeof sessionIntents === "number" ? sessionIntents : savedConfig?.intents;
    if (this.#sessionId !== null && typeof madeWith === "number") this.#sessionIntents = madeWith;
    if (typeof refused?.intents === "number" && typeof refused.at === "number") this.#refused = refused;
    if (savedPresence !== undefined && this.#presence === null) {
      this.#presence = savedPresence;
    }
  }

  /** Configures (or reconfigures) the shard, persists config, starts connection, and arms the 25 s watchdog alarm. */
  async start(config?: {
    shardId?: number;
    totalShards?: number;
    token?: string;
    intents?: number;
    gatewayUrl?: string;
    presence?: Presence | null;
  }): Promise<void> {
    await this.load();
    this.#stopped = false;
    if (config) {
      if (config.shardId !== undefined) this.#shardId = config.shardId;
      if (config.totalShards !== undefined) this.#totalShards = config.totalShards;
      if (config.token !== undefined) this.#token = config.token;
      if (config.intents !== undefined) {
        this.#intents = config.intents;
        this.#intentsNamed = true;
      }
      if (config.gatewayUrl !== undefined) this.#gatewayUrl = config.gatewayUrl;
      if (config.presence !== undefined) this.#presence = config.presence;
      await this.#storage.put<PersistedShardConfig>(STORAGE_KEYS.CONFIG, {
        shardId: this.#shardId,
        totalShards: this.#totalShards,
        ...(this.#intentsNamed ? { requestedIntents: this.#intents } : {}),
        gatewayUrl: this.#gatewayUrl,
        presence: this.#presence,
      });
      if (config.presence !== undefined) {
        await this.#storage.put(STORAGE_KEYS.PRESENCE, this.#presence);
      }
    }
    await this.#armWatchdogAlarm();
    if (!this.#ws || (this.#ws.readyState !== WS_OPEN && this.#ws.readyState !== WS_CONNECTING)) {
      this.connect();
    } else if (this.#sessionIntents !== null && this.#sessionIntents !== this.#effectiveIntents()) {
      // A live session made with other intents than these (a /start that named new ones) keeps them: a new one.
      this.#reconnect(false, 0);
    }
  }

  /** Opens a new outbound WebSocket to Discord (resuming when session_id & seq are persisted). */
  connect(): void {
    if (!this.#token) {
      throw new Error("SharedGatewayController cannot connect without a Discord bot token");
    }
    this.#stopped = false;
    this.#clearReconnectTimer();
    this.#stopHeartbeat();
    this.#live = false;
    this.#acked = true;
    this.#nextReconnectAt = null;

    const resuming = this.#canResume();
    if (!resuming) this.#beforeNewSession();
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
    if (this.#stopped) {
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
    this.#presence = presence;
    await this.#storage.put(STORAGE_KEYS.PRESENCE, presence);
    if (!presence) {
      this.#presenceUnsent = false;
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

  /** Forces a reconnect. With `fresh: true`, clears persisted session so it IDENTIFYs afresh. */
  async reconnect(options?: { fresh?: boolean }): Promise<void> {
    await this.load();
    if (options?.fresh) {
      await this.#clearSession();
    }
    this.#reconnect(!options?.fresh, 0);
  }

  /** Stops the shard permanently (closes with 1000 and deletes the watchdog alarm). */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#live = false;
    this.#state = "stopped";
    this.#stopHeartbeat();
    this.#clearReconnectTimer();
    const ws = this.#ws;
    this.#ws = null;
    try {
      ws?.close(1000, "stopped");
    } catch {}
    this.#alarmScheduledAt = null;
    await this.#storage.deleteAlarm();
  }

  status(): SharedGatewayStatus {
    return {
      shardId: this.#shardId,
      totalShards: this.#totalShards,
      state: this.#state,
      live: this.#live,
      sessionId: this.#sessionId,
      resumeGatewayUrl: this.#resumeGatewayUrl,
      seq: this.#seq,
      botUserId: this.#botUserId,
      intents: this.#effectiveIntents(),
      requestedIntents: this.#intents,
      refusedIntents: this.#refused?.intents ?? 0,
      sessionIntents: this.#sessionIntents,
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
    };
  }

  #effectiveIntents(): number {
    return this.#intents & ~(this.#refused?.intents ?? 0);
  }

  /** A session resumes only with the intents it was made with (unknown for one saved without them: it tries). */
  #canResume(): boolean {
    return this.#sessionId !== null && this.#seq !== null &&
      (this.#sessionIntents === null || this.#sessionIntents === this.#effectiveIntents());
  }

  /**
   * Before an IDENTIFY: an intent Discord refused INTENT_RETRY_MS ago is asked for again, and a saved session that
   * can't resume with these intents is let go, so nothing waits on it.
   */
  #beforeNewSession(): void {
    if (this.#refused && this.#now() - this.#refused.at >= INTENT_RETRY_MS) {
      this.#refused = null;
      this.#track(this.#storage.delete(STORAGE_KEYS.REFUSED_INTENTS));
    }
    if (this.#sessionId === null) return;
    console.log(JSON.stringify({
      type: "cf_shared_gateway_new_session",
      shardId: this.#shardId,
      sessionIntents: this.#sessionIntents,
      intents: this.#effectiveIntents(),
    }));
    this.#track(this.#clearSession());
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
          const d = (payload.d ?? {}) as {
            session_id?: string;
            resume_gateway_url?: string;
            user?: { id?: string };
          };
          if (typeof d.session_id === "string") this.#sessionId = d.session_id;
          if (typeof d.resume_gateway_url === "string") this.#resumeGatewayUrl = d.resume_gateway_url;
          if (typeof d.user?.id === "string") this.#botUserId = d.user.id;
          this.#sessionIntents = this.#identifiedIntents ?? this.#effectiveIntents();
          this.#live = true;
          this.#state = "connected";
          this.#handshakeStartedAt = null;
          this.#track(this.#persistSession());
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

        if (payload.t && this.#dispatchQueue && FORWARDED_GATEWAY_EVENTS.has(payload.t)) {
          this.#dispatchQueue.enqueue({
            source: "shared",
            shardId: this.#shardId,
            totalShards: this.#totalShards,
            type: payload.t,
            data: payload.d,
            meta: { session: this.#sessionId, seq: typeof payload.s === "number" ? payload.s : this.#seq },
            receivedAt: this.#lastDispatchAt,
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

    this.#state = "identifying";
    this.#presenceUnsent = false;
    this.#identifiedIntents = this.#effectiveIntents();
    this.#send({
      op: GatewayOp.IDENTIFY,
      d: {
        token: this.#token,
        intents: this.#identifiedIntents,
        properties: { os: "cloudflare-workers", browser: "camel-bots", device: "camel-bots" },
        shard: [this.#shardId, this.#totalShards],
        ...(this.#presence ? { presence: presencePayload(this.#presence) } : {}),
      },
    });
  }

  #startHeartbeat(intervalMs: number): void {
    this.#stopHeartbeat();
    this.#acked = true;
    if (!this.#useInternalTimers) return;

    const beat = () => {
      if (!this.#ws || this.#ws.readyState !== WS_OPEN) return;
      if (!this.#acked) {
        this.#reconnect(true);
        return;
      }
      this.sendHeartbeat();
    };

    const firstDelay = this.#jitter ? Math.max(10, Math.floor(intervalMs * Math.random())) : intervalMs;
    this.#heartbeatTimer = setTimeout(() => {
      beat();
      if (this.#ws && !this.#stopped) {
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
    // the newest one asked for (withoutRefusedIntent), so bots keep hearing mentions, DMs and reactions; each refusal
    // asks for fewer, so this ends, and only an empty choice is fatal.
    if (code === 4014) {
      const from = this.#effectiveIntents();
      const to = withoutRefusedIntent(from);
      if (to !== from) {
        this.#refused = { intents: (this.#refused?.intents ?? 0) | (from & ~to), at: this.#now() };
        console.error(JSON.stringify({ type: "cf_shared_gateway_intent_refused", shardId: this.#shardId, from, to }));
        this.#track(this.#storage.put(STORAGE_KEYS.REFUSED_INTENTS, this.#refused));
        const report = this.#onIntentRefused;
        if (report) this.#track(Promise.resolve().then(() => report({ shardId: this.#shardId, from, to })));
        this.#track(this.#clearSession());
        this.#scheduleReconnect(0);
        return;
      }
    }
    if (FATAL_CLOSE_CODES.has(code)) {
      this.#state = "fatal";
      this.#track(this.#clearSession());
      return;
    }
    if (NEW_SESSION_CLOSE_CODES.has(code)) {
      this.#sessionId = null;
      this.#resumeGatewayUrl = null;
      this.#seq = null;
      this.#track(this.#clearSession());
    }
    this.#scheduleReconnect();
  }

  #scheduleReconnect(delayOverrideMs?: number): void {
    if (this.#stopped) return;
    const delayMs =
      delayOverrideMs ??
      (this.#reconnectAttempts === 0
        ? 0
        : Math.min(this.#reconnectMaxMs, this.#reconnectBaseMs * 2 ** (this.#reconnectAttempts - 1)));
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
    if (this.#sessionIntents !== null) writes.push(this.#storage.put(STORAGE_KEYS.SESSION_INTENTS, this.#sessionIntents));
    await Promise.all(writes);
  }

  async #clearSession(): Promise<void> {
    this.#sessionId = null;
    this.#resumeGatewayUrl = null;
    this.#seq = null;
    this.#persistedSeq = null;
    this.#sessionIntents = null;
    await this.#storage.delete([STORAGE_KEYS.SESSION_ID, STORAGE_KEYS.RESUME_URL, STORAGE_KEYS.SEQ, STORAGE_KEYS.SESSION_INTENTS]);
  }

  async #armWatchdogAlarm(): Promise<void> {
    const at = this.#now() + this.#watchdogIntervalMs;
    this.#alarmScheduledAt = at;
    await this.#storage.setAlarm(at);
  }

  #track(promise: Promise<unknown>): void {
    this.#waitUntil(promise.catch((err) => this.#onError(err)));
  }
}

export interface SharedGatewayEnv {
  DISCORD_TOKEN?: string;
  DISCORD_GATEWAY_URL?: string;
  DISCORD_INTENTS?: string;
  DISCORD_TOTAL_SHARDS?: string;
  INTERNAL_SECRET?: string;
  WORKER_ORIGIN?: string;
  DISPATCH_URL?: string;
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
  dropped: number;
}

interface DispatchQueueOptions {
  dispatch: (envelope: GatewayDispatchEnvelope) => void | Promise<void>;
  maxConcurrency?: number;
  maxQueued?: number;
  waitUntil?: (promise: Promise<unknown>) => void;
  onError?: (error: unknown) => void;
  onOverflow?: (stats: GatewayDispatchQueueStats) => void;
}

/** Holds only trimmed envelopes and replaces the oldest waiting dispatch on overflow. */
export class BoundedDispatchQueue {
  readonly #dispatch: DispatchQueueOptions["dispatch"];
  readonly #maxConcurrency: number;
  readonly #maxQueued: number;
  readonly #waitUntil: NonNullable<DispatchQueueOptions["waitUntil"]>;
  readonly #onError: NonNullable<DispatchQueueOptions["onError"]>;
  readonly #onOverflow: NonNullable<DispatchQueueOptions["onOverflow"]>;
  readonly #queued: GatewayDispatchEnvelope[] = [];
  #inFlight = 0;
  #dropped = 0;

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
  }

  enqueue(envelope: GatewayDispatchEnvelope): void {
    const trimmed = trimGatewayEnvelope(envelope);
    if (this.#inFlight < this.#maxConcurrency) {
      this.#waitUntil(this.#drain(trimmed));
      return;
    }

    const overflow = this.#queued.length >= this.#maxQueued;
    if (overflow) {
      this.#queued.shift();
      this.#dropped++;
    }
    if (this.#maxQueued > 0) this.#queued.push(trimmed);
    if (overflow) this.#onOverflow(this.stats());
  }

  stats(): GatewayDispatchQueueStats {
    return { inFlight: this.#inFlight, queued: this.#queued.length, dropped: this.#dropped };
  }

  async #drain(envelope: GatewayDispatchEnvelope | undefined): Promise<void> {
    this.#inFlight++;
    try {
      while (envelope) {
        try {
          await this.#dispatch(envelope);
        } catch (error) {
          this.#onError(error);
        }
        envelope = this.#queued.shift();
      }
    } finally {
      this.#inFlight--;
    }
  }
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
        throw new Error(`DISPATCH_SERVICE rejected ${envelope.type} (${res.status})`);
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
      throw new Error(`Dispatch endpoint ${endpoint} rejected ${envelope.type} (${res.status})`);
    }
  };
}

/**
 * Tells the Worker a shard's intent was refused (`/_internal/gateway/app-status`, `shared_intent_refused`), over
 * DISPATCH_SERVICE or the HTTP endpoint, as the app pools report theirs.
 */
export function createSharedStatusReporter(
  env: { INTERNAL_SECRET?: string; WORKER_ORIGIN?: string; DISPATCH_SERVICE?: FetcherLike },
  fetchImpl: typeof fetch = fetch,
): (refusal: SharedIntentRefusal) => Promise<void> {
  return async (refusal) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
    const body = JSON.stringify({ event: "shared_intent_refused", ...refusal });
    const res = env.DISPATCH_SERVICE
      ? await env.DISPATCH_SERVICE.fetch("https://internal/_internal/gateway/app-status", { method: "POST", headers, body })
      : env.WORKER_ORIGIN
        ? await fetchImpl(`${env.WORKER_ORIGIN.replace(/\/+$/, "")}/_internal/gateway/app-status`, { method: "POST", headers, body })
        : null;
    if (!res) return;
    await res.arrayBuffer().catch(() => {});
    if (!res.ok) throw new Error(`The Worker rejected shared_intent_refused (${res.status})`);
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
  if (!secret) return true;
  return request.headers.get("x-internal-secret") === secret;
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

    const parsedTotal = env.DISCORD_TOTAL_SHARDS ? Number(env.DISCORD_TOTAL_SHARDS) : 1;
    const parsedIntents = env.DISCORD_INTENTS ? Number(env.DISCORD_INTENTS) : SHARED_INTENTS;

    this.controller = new SharedGatewayController({
      storage: ctx.storage,
      waitUntil: (p) => ctx.waitUntil(p),
      shardId: options?.shardId ?? parseShardIdFromName(ctx.id?.name),
      totalShards: options?.totalShards ?? (Number.isInteger(parsedTotal) && parsedTotal >= 1 ? parsedTotal : 1),
      token: options?.token ?? env.DISCORD_TOKEN ?? "",
      intents: options?.intents ?? (Number.isInteger(parsedIntents) ? parsedIntents : SHARED_INTENTS),
      gatewayUrl: options?.gatewayUrl ?? env.DISCORD_GATEWAY_URL ?? DEFAULT_GATEWAY_URL,
      onDispatch: options?.onDispatch ?? createDispatchForwarder(env),
      onIntentRefused: options?.onIntentRefused ?? createSharedStatusReporter(env),
      ...options,
    });
  }

  async alarm(): Promise<void> {
    await this.controller.onAlarm();
  }

  async fetch(request: Request): Promise<Response> {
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
      await this.controller.start({
        ...body,
        token: body.token ?? this.#env.DISCORD_TOKEN,
      });
      return jsonResponse({ ok: true, status: this.controller.status() });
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
      await this.controller.reconnect({ fresh: body.fresh === true });
      return jsonResponse({ ok: true, status: this.controller.status() });
    }

    if (request.method === "POST" && pathname === "/stop") {
      await this.controller.stop();
      return jsonResponse({ ok: true, status: this.controller.status() });
    }

    return jsonResponse({ error: "not_found", path: pathname }, 404);
  }
}
