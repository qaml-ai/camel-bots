/**
 * Shared Discord Gateway protocol constants, structural Workers/DO/Workflow interfaces,
 * envelope trimming, bounded dispatch queue, and internal auth/reporting helpers.
 *
 * Kept free of runtime `cloudflare:workers` imports so every gateway module runs identically
 * in Cloudflare Workers (`wrangler`) and Node 22 unit tests (`--experimental-strip-types`).
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { HIDDEN_CHANNEL_NAME } from "../../src/discord/api.ts";
import type { VoiceChange, VoiceOccupant } from "../../src/discord/server-events.ts";
import type { MemberPresence } from "../../src/types.ts";

export const API_VERSION = 10;
export const DEFAULT_GATEWAY_URL = "wss://gateway.discord.gg";
export const DEFAULT_WATCHDOG_INTERVAL_MS = 25_000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
export const DEFAULT_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_RECONNECT_MAX_MS = 30_000;
export const DEFAULT_PRESENCE_REFRESH_MS = 15 * 60_000;
export const DEFAULT_IDENTIFIES_PER_DAY = 50;
export const DEFAULT_SHARED_IDENTIFIES_PER_DAY = DEFAULT_IDENTIFIES_PER_DAY;
export const DEFAULT_RECONNECT_REPORT_DELAY_MS = 5_000;
export const DEFAULT_CONNECT_CONCURRENCY = 4;
export const DEFAULT_CONNECT_WAVE_DELAY_MS = 250;
export const DEFAULT_MAX_PRESENCES_PER_APP = 500;
export const DAY_MS = 86_400_000;
export const INTENT_RETRY_MS = 24 * 60 * 60_000;
/** Presence reads one connection asks Discord for (op 8) a minute: half of Discord's 120 messages, so it stays up. */
export const PRESENCE_ASKS_PER_MINUTE = 60;
/** Default BYO app bucket count for unified GatewayWorkflow pooling (~40 BYO apps/bucket at 2.6k bots). */
export const DEFAULT_GATEWAY_APP_BUCKETS = 64;
/** Default Workflow step hold duration (20 min ±10% -> max 22 min, well under Cloudflare's 30-min step timeout). */
export const DEFAULT_GATEWAY_STEP_HOLD_MS = 20 * 60_000;
/** Periodic durable checkpoint interval (15 min) to keep DO SQLite writes well within the free tier. */
export const DEFAULT_GATEWAY_CHECKPOINT_INTERVAL_MS = 15 * 60_000;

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

export type RefusedIntentName = "GUILD_PRESENCES" | "GUILD_MEMBERS" | "MESSAGE_CONTENT";

export function refusedIntentName(intents: number): RefusedIntentName {
  if ((intents & Intents.GUILD_PRESENCES) !== 0) return "GUILD_PRESENCES";
  if ((intents & Intents.GUILD_MEMBERS) !== 0) return "GUILD_MEMBERS";
  return "MESSAGE_CONTENT";
}

/**
 * The `discord_apps.flags` bits that make `appIntents` ask for a privileged intent.
 * Cleared after a 4014 so the next reconcile asks without it.
 */
export function refusedIntentFlagBits(refusedIntent: RefusedIntentName): number {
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
/** Control WebSocket close code sent by GatewayControlDO when a workflow generation is superseded or stopped. */
export const CONTROL_SUPERSEDED_CLOSE = 4009;

/** What to do about a 4011 (sharding required: a shard may hold at most 2,500 servers). */
export const SHARDING_REQUIRED_ACTION = "raise SHARED_SHARD_COUNT in cloudflare-worker/wrangler.jsonc and deploy";

/** A shard pair as storage, status and the cron name it: "<shard>/<total>". */
export function shardPair(shardId: number, totalShards: number): string {
  return `${shardId}/${totalShards}`;
}

/** The deploy's shard count: SHARED_SHARD_COUNT (wrangler.jsonc), else DISCORD_TOTAL_SHARDS; undefined when neither is 1..64. */
export function configuredShardCount(env: { SHARED_SHARD_COUNT?: unknown; DISCORD_TOTAL_SHARDS?: unknown }): number | undefined {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "");
  const raw = text(env.SHARED_SHARD_COUNT) || text(env.DISCORD_TOTAL_SHARDS);
  const count = Number(raw);
  return raw && Number.isInteger(count) && count >= 1 && count <= 64 ? count : undefined;
}

/**
 * Deterministic bucket assignment (`application_id % bucketCount`).
 * Uses exact BigInt modulo for Discord Snowflakes and FNV-1a 32-bit for non-numeric IDs.
 */
export function gatewayBucketIndex(applicationId: string, bucketCount = DEFAULT_GATEWAY_APP_BUCKETS): number {
  if (!Number.isInteger(bucketCount) || bucketCount < 1) {
    throw new Error(`bucketCount must be a positive integer, got ${bucketCount}`);
  }
  if (/^\d+$/.test(applicationId)) {
    return Number(BigInt(applicationId) % BigInt(bucketCount));
  }
  let hash = 2166136261;
  for (let i = 0; i < applicationId.length; i++) {
    hash ^= applicationId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % bucketCount;
}

export function sharedBucketName(shardId: number): string {
  return `shared-shard-${shardId}`;
}

export function appBucketName(applicationId: string, bucketCount = DEFAULT_GATEWAY_APP_BUCKETS): string {
  return `app-bucket-${gatewayBucketIndex(applicationId, bucketCount)}`;
}

export function appBucketNameByIndex(bucketIndex: number): string {
  return `app-bucket-${bucketIndex}`;
}

export function partitionAppsByBucket<T extends { applicationId: string }>(
  apps: readonly T[],
  bucketCount = DEFAULT_GATEWAY_APP_BUCKETS,
): Map<number, T[]> {
  const buckets = new Map<number, T[]>();
  for (let i = 0; i < bucketCount; i++) buckets.set(i, []);
  for (const app of apps) {
    buckets.get(gatewayBucketIndex(app.applicationId, bucketCount))!.push(app);
  }
  return buckets;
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

export function presenceSignature(presence: Presence | null | undefined): string {
  if (!presence) return "";
  return JSON.stringify([
    presence.activity ?? null,
    presence.status ?? "online",
    presence.type ?? "custom",
    presence.url ?? null,
  ]);
}

export function exhaustedDetail(until: number): string {
  return `Too many reconnects today; pausing until ${new Date(until).toISOString()}`;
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

/** Minimal structural subset of Cloudflare Hibernatable WebSocket (DO server side). */
export interface HibernatableWebSocketLike {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  readonly readyState?: number;
  serializeAttachment?(value: unknown): void;
  deserializeAttachment?(): unknown;
}

/** Minimal structural subset of Cloudflare DurableObjectState (including Hibernatable WebSockets). */
export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  id?: { toString(): string; name?: string };
  waitUntil(promise: Promise<unknown>): void;
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
  acceptWebSocket?(ws: HibernatableWebSocketLike, tags?: string[]): void;
  getWebSockets?(tag?: string): HibernatableWebSocketLike[];
}

/** Minimal Cloudflare Fetcher / Service Binding shape. */
export interface FetcherLike {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

/** Minimal Cloudflare Workflow instance handle. */
export interface WorkflowInstanceLike {
  id: string;
  status?(): Promise<{ status: string; error?: string | null; output?: unknown }>;
  terminate?(): Promise<void>;
}

/** Minimal Cloudflare Workflow binding shape. */
export interface WorkflowBindingLike<Params = unknown> {
  create(options?: { id?: string; params?: Params }): Promise<WorkflowInstanceLike>;
  get(id: string): Promise<WorkflowInstanceLike>;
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
  accept?(): void;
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
  voiceObserved?: boolean;
  voiceChange?: VoiceChange | null;
  channelOccupants?: VoiceOccupant[];
}

export type GatewayConnectionState =
  | "idle"
  | "connecting"
  | "identifying"
  | "resuming"
  | "connected"
  | "reconnecting"
  | "fatal"
  | "exhausted"
  | "stopped";

export type AppConnectionState = GatewayConnectionState | "needs_token";

export interface PersistedFatal {
  code: number;
  at: number;
  shard?: string;
}

export interface SharedGatewayStatusEvent {
  kind: "closed" | "stalled" | "fatal";
  shardId: number;
  totalShards: number;
  code?: number;
  intents?: number;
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
  refusedIntent: RefusedIntentName;
  code: 4014;
}

export interface AppGatewayStateEvent {
  applicationId: string;
  generation: number;
  state: "connected" | "reconnecting" | "offline";
  detail: string | null;
  resumed?: boolean;
  identified?: boolean;
}

export type PoolPresenceAnswer =
  | { ok: true; presence: MemberPresence }
  | { ok: false; error: string }
  | { notHere: true };

export interface PoolAppSpec {
  applicationId: string;
  token: string;
  generation: number;
  intents?: number;
  flags?: number;
  readsPresence?: boolean;
  botUserId?: string;
  name?: string;
  owner?: string;
  presence?: Presence | null;
  gatewayUrl?: string;
}

export interface PoolAppsSnapshot {
  apps: PoolAppSpec[];
  unresolved?: string[];
  complete?: boolean;
}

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

export function isAuthorizedInternal(request: Request, secret?: string): boolean {
  const provided = request.headers.get("x-internal-secret");
  if (!provided || !secret) return false;
  return timingSafeEqual(
    createHash("sha256").update(provided).digest(),
    createHash("sha256").update(secret).digest(),
  );
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Only Discord Gateway dispatch event types that `camel-bots-worker` actually processes.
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

export function trimThreadEnvelope(envelope: GatewayDispatchEnvelope): GatewayDispatchEnvelope {
  if (!envelope.data || typeof envelope.data !== "object") return envelope;
  const d = envelope.data as Record<string, unknown>;
  const thread = (t: Record<string, unknown>) => ({ id: t.id, type: t.type, parent_id: t.parent_id });
  const data = envelope.type === "THREAD_LIST_SYNC"
    ? { guild_id: d.guild_id, threads: Array.isArray(d.threads) ? (d.threads as Array<Record<string, unknown>>).map(thread) : [] }
    : { ...thread(d), guild_id: d.guild_id };
  return { ...envelope, data };
}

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

export interface GatewayDispatchQueueStats {
  inFlight: number;
  queued: number;
  dropped: number;
  retrying: number;
  failed: number;
}

export const DISPATCH_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000];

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

export interface DispatchQueueOptions {
  dispatch: (envelope: GatewayDispatchEnvelope) => void | Promise<void>;
  maxConcurrency?: number;
  maxQueued?: number;
  waitUntil?: (promise: Promise<unknown>) => void;
  onError?: (error: unknown) => void;
  onOverflow?: (stats: GatewayDispatchQueueStats) => void;
  retryDelaysMs?: readonly number[];
  setTimer?: (callback: () => void, ms: number) => void;
}

interface QueuedDispatch {
  envelope: GatewayDispatchEnvelope;
  tries: number;
}

function defaultSetTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, ms);
  (timer as unknown as { unref?: () => void }).unref?.();
  return timer;
}

export class BoundedDispatchQueue {
  readonly #dispatch: DispatchQueueOptions["dispatch"];
  readonly #maxConcurrency: number;
  readonly #maxQueued: number;
  readonly #waitUntil: NonNullable<DispatchQueueOptions["waitUntil"]>;
  readonly #onError: NonNullable<DispatchQueueOptions["onError"]>;
  readonly #onOverflow: NonNullable<DispatchQueueOptions["onOverflow"]>;
  readonly #retryDelaysMs: readonly number[];
  readonly #setTimer: (callback: () => void, ms: number) => unknown;
  readonly #queued: QueuedDispatch[] = [];
  readonly #drainWaiters: Array<() => void> = [];
  readonly #retryTimers = new Set<ReturnType<typeof setTimeout>>();
  #inFlight = 0;
  #dropped = 0;
  #retrying = 0;
  #failed = 0;
  #closed = false;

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
    if (this.#closed) return;
    this.#push({ envelope: trimGatewayEnvelope(envelope), tries: 0 });
  }

  stats(): GatewayDispatchQueueStats {
    return { inFlight: this.#inFlight, queued: this.#queued.length, dropped: this.#dropped, retrying: this.#retrying, failed: this.#failed };
  }

  /** Waits for currently in-flight & queued dispatches (plus any short retries) to settle, up to `timeoutMs`. */
  async drain(timeoutMs = 3_000): Promise<void> {
    if (this.#inFlight === 0 && this.#queued.length === 0 && this.#retrying === 0) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const idx = this.#drainWaiters.indexOf(finish);
        if (idx >= 0) this.#drainWaiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      (timer as unknown as { unref?: () => void }).unref?.();
      this.#drainWaiters.push(finish);
    });
  }

  /** Cancels any pending retry timers so nothing fires after a Workflow step returns. */
  cancelRetries(): void {
    this.#closed = true;
    for (const handle of this.#retryTimers) {
      clearTimeout(handle);
    }
    this.#retryTimers.clear();
    this.#retrying = 0;
    this.#queued.length = 0;
  }

  #notifyIfDrained(): void {
    if (this.#inFlight === 0 && this.#queued.length === 0 && this.#retrying === 0 && this.#drainWaiters.length > 0) {
      const waiters = this.#drainWaiters.splice(0);
      for (const fn of waiters) fn();
    }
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
      this.#notifyIfDrained();
    }
  }

  #failedOnce(item: QueuedDispatch, error: unknown): void {
    const delayMs = this.#retryDelaysMs[item.tries];
    const retryable = !(error instanceof GatewayForwardError) || error.retryable;
    if (this.#closed || delayMs === undefined || !retryable || this.#retrying >= this.#maxQueued) {
      this.#failed++;
      this.#onError(error);
      return;
    }
    this.#retrying++;
    let handle: ReturnType<typeof setTimeout> | undefined;
    handle = this.#setTimer(() => {
      if (handle !== undefined) this.#retryTimers.delete(handle);
      this.#retrying--;
      if (this.#closed) {
        this.#notifyIfDrained();
        return;
      }
      this.#push({ envelope: item.envelope, tries: item.tries + 1 });
    }, delayMs) as ReturnType<typeof setTimeout> | undefined;
    if (handle !== undefined) this.#retryTimers.add(handle);
  }
}

export interface GatewayReporterEnv {
  INTERNAL_SECRET?: string;
  WORKER_ORIGIN?: string;
  DISPATCH_URL?: string;
  APP_STATUS_URL?: string;
  APPS_RECONCILE_URL?: string;
  DISPATCH_SERVICE?: FetcherLike;
}

export function createStatusReporter(
  env: GatewayReporterEnv,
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

export function createAppStatusReporter(
  env: GatewayReporterEnv,
  fetchImpl: typeof fetch = fetch,
): (payload: Record<string, unknown>) => Promise<void> {
  return async (payload) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
    const body = JSON.stringify(payload);
    if (env.DISPATCH_SERVICE) {
      const res = await env.DISPATCH_SERVICE.fetch("https://internal/_internal/gateway/app-status", { method: "POST", headers, body });
      await res.arrayBuffer().catch(() => {});
      if (!res.ok) throw new GatewayForwardError(`DISPATCH_SERVICE rejected app-status (${res.status})`, res.status);
      return;
    }
    const endpoint =
      env.APP_STATUS_URL ||
      (env.WORKER_ORIGIN ? `${env.WORKER_ORIGIN.replace(/\/+$/, "")}/_internal/gateway/app-status` : null);
    if (!endpoint) return;
    const res = await fetchImpl(endpoint, { method: "POST", headers, body });
    await res.arrayBuffer().catch(() => {});
    if (!res.ok) throw new GatewayForwardError(`App status endpoint ${endpoint} rejected update (${res.status})`, res.status);
  };
}

export function createDispatchForwarder(
  env: GatewayReporterEnv,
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

export function createAppsFetcher(
  env: GatewayReporterEnv,
  fetchImpl: typeof fetch = fetch,
): ((bucketIndex: number, bucketCount: number) => Promise<PoolAppsSnapshot>) | undefined {
  if (!env.DISPATCH_SERVICE && !env.APPS_RECONCILE_URL) return undefined;
  return async (bucketIndex, bucketCount) => {
    const headers: Record<string, string> = {};
    if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
    const query = `pool=${bucketIndex}&poolCount=${bucketCount}`;

    const res = env.DISPATCH_SERVICE
      ? await env.DISPATCH_SERVICE.fetch(`https://internal/_internal/gateway/apps?${query}`, { method: "GET", headers })
      : await fetchImpl(`${env.APPS_RECONCILE_URL!}?${query}`, { method: "GET", headers });

    if (!res.ok) throw new Error(`Failed to fetch apps for bucket ${bucketIndex} (${res.status})`);
    const body = (await res.json()) as PoolAppSpec[] | PoolAppsSnapshot;
    if (Array.isArray(body)) return { apps: body, unresolved: [], complete: false };
    return { apps: body.apps ?? [], unresolved: body.unresolved, complete: body.complete };
  };
}
