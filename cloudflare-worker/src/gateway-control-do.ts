/**
 * Hibernating Cloudflare Durable Object (`GatewayControlDO`) acting as the zero-idle-cost
 * control plane, durable session/budget store, and single-active-workflow fencer for ONE
 * gateway bucket (`shared-shard-i` or `app-bucket-k`).
 *
 * Key properties:
 * - Uses Cloudflare Hibernatable WebSockets (`ctx.acceptWebSocket` -> `serializeAttachment` ->
 *   `webSocketMessage`) so idle DO wall-time is 0 ms.
 * - Holds NO plaintext BYO bot tokens in DO storage or Workflow history.
 * - Stores `VoiceStates` snapshots separately in chunked keys (<=90 KiB/chunk) so `conn:<id>`
 *   never exceeds Cloudflare DO KV's 128 KiB per-value limit, and dirty-diffs `conn:<id>`
 *   checkpoints to stay well inside the free DO SQLite write tier.
 * - Carries `Presences` snapshots purely in memory across 20-min Workflow step rotations
 *   (never written to DO storage).
 * - Enforces single-active-workflow fencing via monotonic `workflowGeneration` and self-retires
 *   if stopped or shrunk out of the active shard/bucket range.
 */

import { VoiceStates, type VoiceStatesSnapshot } from "../../src/discord/server-events.ts";
import type { PresencesSnapshot } from "../../src/discord/presences.ts";
import {
  CONTROL_SUPERSEDED_CLOSE,
  DAY_MS,
  DEFAULT_GATEWAY_APP_BUCKETS,
  DEFAULT_GATEWAY_URL,
  EDGE_INTENTS,
  GatewayOp,
  WS_OPEN,
  configuredShardCount,
  createAppsFetcher,
  gatewayBucketIndex,
  isAuthorizedInternal,
  jsonResponse,
  shardPair,
  type DurableObjectStateLike,
  type FetcherLike,
  type HibernatableWebSocketLike,
  type PoolAppSpec,
  type PoolAppsSnapshot,
  type PoolPresenceAnswer,
  type Presence,
  type WorkflowBindingLike,
} from "./gateway-protocol.ts";
import {
  appSpecFromPoolSpec,
  sharedSpecFromConfig,
  type GatewayAppBucketStatusView,
  type GatewayAppConnectionStatusView,
  type GatewayBucketCheckpoint,
  type GatewayBucketKind,
  type GatewayConnectionSpec,
  type GatewayPersistedConnection,
  type GatewaySharedStatusView,
} from "./gateway-engine.ts";

export interface GatewayWorkflowParams {
  bucketName: string;
  kind: GatewayBucketKind;
  workflowGeneration: number;
  shardId?: number;
  totalShards?: number;
  bucketIndex?: number;
  bucketCount?: number;
}

export interface GatewayControlEnv {
  DISCORD_TOKEN?: string;
  DISCORD_GATEWAY_URL?: string;
  DISCORD_INTENTS?: string;
  DISCORD_TOTAL_SHARDS?: string;
  SHARED_SHARD_COUNT?: string;
  GATEWAY_APP_BUCKETS?: string;
  INTERNAL_SECRET?: string;
  DISPATCH_SERVICE?: FetcherLike;
  GATEWAY_WORKFLOW?: WorkflowBindingLike<GatewayWorkflowParams>;
  [key: string]: unknown;
}

export interface PersistedBucketMeta {
  bucketName: string;
  kind: GatewayBucketKind;
  shardId?: number;
  totalShards?: number;
  bucketIndex?: number;
  bucketCount?: number;
  stopped: boolean;
  sharedIntents?: number;
  sharedGatewayUrl?: string;
  sharedPresence?: Presence | null;
  lastReconcileAt?: number | null;
}

export interface PersistedWorkflowState {
  activeWorkflowId: string | null;
  workflowGeneration: number;
  spawnedAt: number | null;
  lastConnectedAt: number | null;
  lastCheckpointAt: number | null;
  rolloverFromId?: string | null;
  rolloverCount: number;
}

export interface ControlSocketAttachment {
  gen: number;
  wfId: string;
  cycle: number;
  connectedAt: number;
}

export type ControlMessageFromWorkflow =
  | { kind: "ready"; gen: number; wfId: string; cycle: number; bootstrapped?: boolean }
  | { kind: "checkpoint"; checkpoint: GatewayBucketCheckpoint }
  | { kind: "reply"; reqId: string; ok: boolean; data?: unknown; error?: string }
  | { kind: "stopping"; reason: string; checkpoint?: GatewayBucketCheckpoint };

export type ControlMessageToWorkflow =
  | {
      kind: "bootstrap";
      meta: PersistedBucketMeta;
      specs: GatewayConnectionSpec[];
      unresolved: string[];
      complete: boolean;
      persisted: Record<string, GatewayPersistedConnection>;
      voiceSnapshots?: Record<string, { seq: number | null; snapshot: VoiceStatesSnapshot }>;
      presenceSnapshots?: Record<string, PresencesSnapshot>;
    }
  | { kind: "reattached" }
  | { kind: "bootstrap_error"; error: string }
  | {
      kind: "rpc";
      reqId: string;
      method:
        | "reconcile"
        | "command"
        | "presence"
        | "presence_read"
        | "voice_occupants"
        | "reconnect"
        | "status"
        | "stop";
      payload: unknown;
    };

interface VoiceChunkMeta {
  seq: number | null;
  chunks: number;
}

const META_KEY = "bucket_meta";
const WF_KEY = "workflow_state";
const CONN_PREFIX = "conn:";
const VOICE_META_PREFIX = "vmeta:";
const VOICE_CHUNK_PREFIX = "vchunk:";
const VOICE_CHUNK_CHARS = 90_000;
const STALE_WORKFLOW_GRACE_MS = 90_000;
const DEFAULT_RPC_TIMEOUT_MS = 5_000;
const PRESENCE_READ_TIMEOUT_MS = 10_000;
const ROTATION_WAIT_MS = 2_000;

function connKey(id: string): string {
  return `${CONN_PREFIX}${id}`;
}

function voiceMetaKey(id: string): string {
  return `${VOICE_META_PREFIX}${id}`;
}

function voiceChunkKey(id: string, index: number): string {
  return `${VOICE_CHUNK_PREFIX}${id}:${index}`;
}

// Reconcile time is diagnostic only. Status uses the in-memory value between durable changes.
function durableMetaSignature(meta: PersistedBucketMeta): string {
  return JSON.stringify({ ...meta, lastReconcileAt: undefined });
}

/** Canonical durable fields used for dirty-diffing `conn:<id>` writes so unchanged connections perform 0 SQLite writes. */
function durableConnSignature(conn: GatewayPersistedConnection): string {
  return JSON.stringify([
    conn.generation,
    conn.intents,
    conn.requestedIntents,
    conn.sessionId,
    conn.resumeGatewayUrl,
    conn.seq,
    conn.sessionShard,
    conn.botUserId,
    conn.refusedIntents,
    conn.refusedAt,
    conn.fatal,
    conn.identifies,
    conn.exhaustedUntil,
    conn.presence,
    conn.lastCloseCode,
    conn.statusDetail,
    conn.state,
    conn.reportedState,
    conn.voiceSeq ?? null,
  ]);
}

function parseBucketIdentity(name?: string): {
  bucketName: string;
  kind: GatewayBucketKind;
  shardId?: number;
  bucketIndex?: number;
} {
  if (name) {
    const sharedMatch = name.match(/^shared-shard-(\d+)$/);
    if (sharedMatch) {
      return { bucketName: name, kind: "shared", shardId: Number(sharedMatch[1]) };
    }
    const appMatch = name.match(/^app-(?:bucket|pool)-(\d+)$/);
    if (appMatch) {
      return { bucketName: name, kind: "app", bucketIndex: Number(appMatch[1]) };
    }
  }
  return { bucketName: name || "shared-shard-0", kind: "shared", shardId: 0 };
}

function makeWorkflowId(bucketName: string, generation: number, now: number): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `gw-${bucketName}-g${generation}-${now.toString(36)}-${rand}`.slice(0, 64);
}

interface PendingRpc {
  resolve: (value: { ok: boolean; data?: unknown; error?: string }) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface GatewayControlDOOptions {
  now?: () => number;
  fetchApps?: (bucketIndex: number, bucketCount: number) => Promise<PoolAppsSnapshot>;
  createWebSocketPair?: () => [WebSocketLikePairEnd, WebSocketLikePairEnd];
}

interface WebSocketLikePairEnd extends HibernatableWebSocketLike {
  accept?(): void;
}

export class GatewayControlDO {
  readonly #ctx: DurableObjectStateLike;
  readonly #env: GatewayControlEnv;
  readonly #now: () => number;
  readonly #fetchApps?: (bucketIndex: number, bucketCount: number) => Promise<PoolAppsSnapshot>;
  readonly #createWebSocketPair: () => [WebSocketLikePairEnd, WebSocketLikePairEnd];

  #loaded = false;
  #loadPromise: Promise<void> | null = null;
  #spawnInFlight: Promise<{ spawned: boolean; workflowId: string | null }> | null = null;
  #meta!: PersistedBucketMeta;
  #persistedMetaSig?: string;
  #wf!: PersistedWorkflowState;
  readonly #persistedConns = new Map<string, GatewayPersistedConnection>();
  readonly #persistedConnSigs = new Map<string, string>();
  /** In-memory specs cache (never persisted to DO SQLite so BYO tokens stay off disk). */
  #cachedAppSpecs: PoolAppSpec[] | null = null;
  #cachedAppUnresolved: string[] = [];
  /** In-memory presence cache snapshots carried across Workflow rotations (never written to DO storage). */
  readonly #cachedPresences = new Map<string, PresencesSnapshot>();
  readonly #pendingRpc = new Map<string, PendingRpc>();
  readonly #wsWaiters: Array<() => void> = [];
  #rpcSeq = 0;

  constructor(ctx: DurableObjectStateLike, env: GatewayControlEnv, options?: GatewayControlDOOptions) {
    this.#ctx = ctx;
    this.#env = env;
    this.#now = options?.now ?? (() => Date.now());
    this.#fetchApps = options?.fetchApps ?? createAppsFetcher(env);
    this.#createWebSocketPair =
      options?.createWebSocketPair ??
      (() => {
        const PairCtor = (globalThis as unknown as { WebSocketPair: new () => Record<0 | 1, WebSocketLikePairEnd> })
          .WebSocketPair;
        const pair = new PairCtor();
        return [pair[0], pair[1]];
      });
    // Serialize initial storage hydration in Cloudflare Workers to prevent concurrent cold-wake clobbering.
    if (typeof this.#ctx.blockConcurrencyWhile === "function") {
      void this.#ctx.blockConcurrencyWhile(() => this.#load()).catch(() => {});
    }
  }

  async #load(): Promise<void> {
    if (this.#loaded) return;
    if (!this.#loadPromise) {
      this.#loadPromise = this.#doLoad().catch((error) => {
        this.#loadPromise = null;
        throw error;
      });
    }
    return this.#loadPromise;
  }

  async #doLoad(): Promise<void> {
    const identity = parseBucketIdentity(this.#ctx.id?.name);
    const [savedMeta, savedWf] = await Promise.all([
      this.#ctx.storage.get<PersistedBucketMeta>(META_KEY),
      this.#ctx.storage.get<PersistedWorkflowState>(WF_KEY),
    ]);

    const envShardCount = configuredShardCount(this.#env);
    const rawBuckets = Number(this.#env.GATEWAY_APP_BUCKETS);
    const envBucketCount =
      Number.isInteger(rawBuckets) && rawBuckets >= 1 && rawBuckets <= 256 ? rawBuckets : DEFAULT_GATEWAY_APP_BUCKETS;

    if (savedMeta) this.#persistedMetaSig = durableMetaSignature(savedMeta);
    this.#meta = savedMeta ?? {
      bucketName: identity.bucketName,
      kind: identity.kind,
      ...(identity.kind === "shared"
        ? {
            shardId: identity.shardId ?? 0,
            totalShards: envShardCount ?? 1,
            sharedIntents:
              typeof this.#env.DISCORD_INTENTS === "string" && /^\d+$/.test(this.#env.DISCORD_INTENTS)
                ? Number(this.#env.DISCORD_INTENTS)
                : EDGE_INTENTS,
            sharedGatewayUrl: this.#env.DISCORD_GATEWAY_URL || DEFAULT_GATEWAY_URL,
            sharedPresence: null,
          }
        : {
            bucketIndex: identity.bucketIndex ?? 0,
            bucketCount: envBucketCount,
          }),
      stopped: false,
      lastReconcileAt: null,
    };

    if (this.#meta.kind === "shared" && envShardCount !== undefined) {
      this.#meta.totalShards = envShardCount;
    }

    this.#wf = savedWf ?? {
      activeWorkflowId: null,
      workflowGeneration: 0,
      spawnedAt: null,
      lastConnectedAt: null,
      lastCheckpointAt: null,
      rolloverFromId: null,
      rolloverCount: 0,
    };

    if (typeof this.#ctx.storage.list === "function") {
      const entries = await this.#ctx.storage.list<GatewayPersistedConnection>({ prefix: CONN_PREFIX });
      for (const [key, val] of entries) {
        if (!key.startsWith(CONN_PREFIX) || !val || typeof val !== "object") continue;
        const id = key.slice(CONN_PREFIX.length);
        this.#persistedConns.set(id, val);
        this.#persistedConnSigs.set(id, durableConnSignature(val));
      }
    }
    this.#loaded = true;
  }

  /** Returns true when this bucket is retired by a shard/bucket count reduction. */
  #isRetiredByEnv(): boolean {
    if (this.#meta.kind === "shared") {
      const envShardCount = configuredShardCount(this.#env);
      if (envShardCount !== undefined && (this.#meta.shardId ?? 0) >= envShardCount) return true;
      return false;
    }
    const rawBuckets = Number(this.#env.GATEWAY_APP_BUCKETS);
    if (Number.isInteger(rawBuckets) && rawBuckets >= 1 && rawBuckets <= 256) {
      if ((this.#meta.bucketIndex ?? 0) >= rawBuckets) return true;
    }
    return false;
  }

  async #saveMeta(): Promise<void> {
    const sig = durableMetaSignature(this.#meta);
    if (sig === this.#persistedMetaSig) return;
    await this.#ctx.storage.put(META_KEY, this.#meta);
    this.#persistedMetaSig = sig;
  }

  async #saveWf(): Promise<void> {
    await this.#ctx.storage.put(WF_KEY, this.#wf);
  }

  #getActiveControlSocket(exclude?: HibernatableWebSocketLike): HibernatableWebSocketLike | null {
    if (typeof this.#ctx.getWebSockets !== "function") return null;
    const sockets = this.#ctx.getWebSockets("control");
    for (const ws of sockets) {
      if (ws === exclude) continue;
      if (ws.readyState !== undefined && ws.readyState !== WS_OPEN) continue;
      const att = ws.deserializeAttachment?.() as ControlSocketAttachment | undefined;
      if (att && att.gen === this.#wf.workflowGeneration) {
        return ws;
      }
    }
    return null;
  }

  #closeControlSockets(code: number, reason: string, keep?: HibernatableWebSocketLike): void {
    if (typeof this.#ctx.getWebSockets !== "function") return;
    for (const ws of this.#ctx.getWebSockets("control")) {
      if (ws === keep) continue;
      try {
        ws.close(code, reason);
      } catch {}
    }
  }

  #notifyWsWaiters(): void {
    if (this.#wsWaiters.length === 0) return;
    const list = this.#wsWaiters.splice(0);
    for (const fn of list) fn();
  }

  async #waitForControlSocket(timeoutMs = ROTATION_WAIT_MS): Promise<HibernatableWebSocketLike | null> {
    const existing = this.#getActiveControlSocket();
    if (existing) return existing;
    if (this.#meta.stopped || timeoutMs <= 0) return null;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const idx = this.#wsWaiters.indexOf(finish);
        if (idx >= 0) this.#wsWaiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.#wsWaiters.push(finish);
    });
    return this.#getActiveControlSocket();
  }

  async #sendRpc(
    ws: HibernatableWebSocketLike,
    method: Extract<ControlMessageToWorkflow, { kind: "rpc" }>["method"],
    payload: unknown,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    const reqId = `r-${++this.#rpcSeq}-${this.#now().toString(36)}`;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingRpc.delete(reqId);
        reject(new Error(`Control RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.#pendingRpc.set(reqId, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ kind: "rpc", reqId, method, payload } satisfies ControlMessageToWorkflow));
      } catch (error) {
        clearTimeout(timer);
        this.#pendingRpc.delete(reqId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  // --- Chunked VoiceStates storage (always <= 90 KiB per DO KV key) ---

  async #saveVoiceSnapshot(id: string, entry: { seq: number | null; snapshot: VoiceStatesSnapshot }): Promise<void> {
    const { seeded, guilds } = entry.snapshot;
    // A seeded guild with no occupants is a known-empty channel, not an unknown one.
    if (!seeded.length && !Object.keys(guilds).length) return this.#deleteVoiceSnapshot(id);

    const encoded = JSON.stringify(entry.snapshot);
    const totalChunks = Math.ceil(encoded.length / VOICE_CHUNK_CHARS);
    const prevMeta = await this.#ctx.storage.get<VoiceChunkMeta>(voiceMetaKey(id));
    const previous = prevMeta ? await this.#readVoiceChunks(id, prevMeta.chunks) : [];
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < totalChunks; i++) {
      const chunk = encoded.slice(i * VOICE_CHUNK_CHARS, (i + 1) * VOICE_CHUNK_CHARS);
      if (chunk !== previous[i]) writes.push(this.#ctx.storage.put(voiceChunkKey(id, i), chunk));
    }
    // Non-voice dispatches can advance seq without changing any chunks. Restore requires an exact match.
    if (prevMeta?.seq !== entry.seq || prevMeta.chunks !== totalChunks) {
      writes.push(this.#ctx.storage.put(voiceMetaKey(id), { seq: entry.seq, chunks: totalChunks } satisfies VoiceChunkMeta));
    }
    if (prevMeta && prevMeta.chunks > totalChunks) {
      const stale: string[] = [];
      for (let i = totalChunks; i < prevMeta.chunks; i++) stale.push(voiceChunkKey(id, i));
      writes.push(this.#ctx.storage.delete(stale));
    }
    await Promise.all(writes);
  }

  #readVoiceChunks(id: string, chunks: number) {
    return Promise.all(Array.from({ length: chunks }, (_, i) => this.#ctx.storage.get<string>(voiceChunkKey(id, i))));
  }

  async #loadVoiceSnapshot(id: string): Promise<{ seq: number | null; snapshot: VoiceStatesSnapshot } | null> {
    const meta = await this.#ctx.storage.get<VoiceChunkMeta>(voiceMetaKey(id));
    if (!meta || !Number.isInteger(meta.chunks) || meta.chunks < 1) return null;
    const parts = await this.#readVoiceChunks(id, meta.chunks);
    if (parts.some((p) => typeof p !== "string")) return null;
    try {
      const snapshot = JSON.parse(parts.join("")) as VoiceStatesSnapshot;
      return { seq: meta.seq ?? null, snapshot };
    } catch {
      return null;
    }
  }

  async #deleteVoiceSnapshot(id: string): Promise<void> {
    const meta = await this.#ctx.storage.get<VoiceChunkMeta>(voiceMetaKey(id));
    if (!meta) return;
    const keys = [voiceMetaKey(id)];
    if (Number.isInteger(meta.chunks)) {
      for (let i = 0; i < meta.chunks; i++) keys.push(voiceChunkKey(id, i));
    }
    await this.#ctx.storage.delete(keys);
  }

  async #loadAllVoiceSnapshots(ids: Iterable<string>): Promise<Record<string, { seq: number | null; snapshot: VoiceStatesSnapshot }>> {
    const out: Record<string, { seq: number | null; snapshot: VoiceStatesSnapshot }> = {};
    const list = [...ids];
    await Promise.all(
      list.map(async (id) => {
        const snap = await this.#loadVoiceSnapshot(id);
        if (snap) out[id] = snap;
      }),
    );
    return out;
  }

  async #persistCheckpoint(checkpoint: GatewayBucketCheckpoint): Promise<void> {
    const writes: Promise<unknown>[] = [];
    const seen = new Set<string>();
    let anyConnChanged = false;

    for (const [id, next] of Object.entries(checkpoint.connections)) {
      seen.add(id);
      const prev = this.#persistedConns.get(id);
      const merged: GatewayPersistedConnection = {
        ...next,
        voiceSeq: next.voiceSeq !== undefined ? next.voiceSeq : prev?.voiceSeq ?? null,
      };
      this.#persistedConns.set(id, merged);
      const sig = durableConnSignature(merged);
      if (this.#persistedConnSigs.get(id) !== sig) {
        this.#persistedConnSigs.set(id, sig);
        writes.push(this.#ctx.storage.put(connKey(id), merged));
        anyConnChanged = true;
      }
    }

    if (checkpoint.voiceSnapshots) {
      for (const [id, voiceEntry] of Object.entries(checkpoint.voiceSnapshots)) {
        writes.push(this.#saveVoiceSnapshot(id, voiceEntry));
      }
    }

    if (checkpoint.presenceSnapshots) {
      for (const [id, presSnap] of Object.entries(checkpoint.presenceSnapshots)) {
        this.#cachedPresences.set(id, presSnap);
      }
    }

    // Only prune missing connections when the engine was genuinely bootstrapped (never wipe on cold-fetch failure).
    if (checkpoint.bootstrapped) {
      const now = this.#now();
      for (const [id, prev] of [...this.#persistedConns.entries()]) {
        if (seen.has(id)) continue;
        const recent = prev.identifies.filter((t) => t > now - DAY_MS);
        const stillExhausted = prev.exhaustedUntil !== null && prev.exhaustedUntil > now;
        if (recent.length === 0 && !stillExhausted) {
          this.#persistedConns.delete(id);
          this.#persistedConnSigs.delete(id);
          this.#cachedPresences.delete(id);
          writes.push(this.#ctx.storage.delete(connKey(id)));
          writes.push(this.#deleteVoiceSnapshot(id));
          anyConnChanged = true;
        }
      }
    }

    this.#wf.lastCheckpointAt = checkpoint.at;
    if (anyConnChanged || checkpoint.voiceSnapshots) {
      writes.push(this.#saveWf());
    }
    if (writes.length > 0) {
      await Promise.all(writes);
    }
  }

  async #resolveBootstrapSpecs(): Promise<{
    ok: boolean;
    specs: GatewayConnectionSpec[];
    unresolved: string[];
    complete: boolean;
    error?: string;
  }> {
    if (this.#meta.kind === "shared") {
      if (!this.#env.DISCORD_TOKEN) {
        return { ok: false, specs: [], unresolved: [], complete: false, error: "missing_discord_token" };
      }
      return {
        ok: true,
        specs: [
          sharedSpecFromConfig({
            shardId: this.#meta.shardId ?? 0,
            totalShards: this.#meta.totalShards ?? 1,
            token: this.#env.DISCORD_TOKEN,
            intents: this.#meta.sharedIntents ?? EDGE_INTENTS,
            gatewayUrl: this.#meta.sharedGatewayUrl || this.#env.DISCORD_GATEWAY_URL || DEFAULT_GATEWAY_URL,
            presence: this.#meta.sharedPresence ?? null,
          }),
        ],
        unresolved: [],
        complete: true,
      };
    }

    if (this.#cachedAppSpecs === null) {
      if (!this.#fetchApps) {
        return { ok: true, specs: [], unresolved: [], complete: false };
      }
      try {
        const snapshot = await this.#fetchApps(
          this.#meta.bucketIndex ?? 0,
          this.#meta.bucketCount ?? DEFAULT_GATEWAY_APP_BUCKETS,
        );
        if (snapshot.complete === false && (snapshot.apps?.length ?? 0) === 0) {
          return { ok: false, specs: [], unresolved: [], complete: false, error: "incomplete_apps_snapshot" };
        }
        this.#cachedAppSpecs = snapshot.apps ?? [];
        this.#cachedAppUnresolved = snapshot.unresolved ?? [];
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(
          JSON.stringify({
            type: "cf_gateway_control_bootstrap_fetch_failed",
            bucket: this.#meta.bucketName,
            error: msg,
          }),
        );
        return { ok: false, specs: [], unresolved: [], complete: false, error: msg };
      }
    }

    const bucketIndex = this.#meta.bucketIndex ?? 0;
    const bucketCount = this.#meta.bucketCount ?? DEFAULT_GATEWAY_APP_BUCKETS;
    const specs = (this.#cachedAppSpecs ?? [])
      .filter((spec) => gatewayBucketIndex(spec.applicationId, bucketCount) === bucketIndex)
      .map(appSpecFromPoolSpec);
    return {
      ok: true,
      specs,
      unresolved: [...this.#cachedAppUnresolved],
      complete: true,
    };
  }

  async #ensureWorkflowRunning(forceSpawn = false, rolloverFromId?: string | null): Promise<{ spawned: boolean; workflowId: string | null }> {
    if (this.#spawnInFlight) {
      return this.#spawnInFlight;
    }
    const task = this.#doEnsureWorkflowRunning(forceSpawn, rolloverFromId).finally(() => {
      this.#spawnInFlight = null;
    });
    this.#spawnInFlight = task;
    return task;
  }

  async #doEnsureWorkflowRunning(
    forceSpawn: boolean,
    rolloverFromId?: string | null,
  ): Promise<{ spawned: boolean; workflowId: string | null }> {
    if (this.#meta.stopped || this.#isRetiredByEnv()) {
      return { spawned: false, workflowId: this.#wf.activeWorkflowId };
    }
    if (!this.#env.GATEWAY_WORKFLOW) return { spawned: false, workflowId: null };

    if (!forceSpawn) {
      const liveWs = this.#getActiveControlSocket();
      if (liveWs) return { spawned: false, workflowId: this.#wf.activeWorkflowId };

      if (this.#wf.activeWorkflowId) {
        let shouldRespawn = false;
        try {
          const handle = await this.#env.GATEWAY_WORKFLOW.get(this.#wf.activeWorkflowId);
          const st = await handle.status?.();
          const statusName = st?.status;
          if (statusName === "running" || statusName === "queued" || statusName === "waiting") {
            const refTime = Math.max(this.#wf.spawnedAt ?? 0, this.#wf.lastConnectedAt ?? 0, this.#wf.lastCheckpointAt ?? 0);
            if (this.#now() - refTime < STALE_WORKFLOW_GRACE_MS) {
              return { spawned: false, workflowId: this.#wf.activeWorkflowId };
            }
            shouldRespawn = true;
          } else {
            shouldRespawn = true;
          }
        } catch {
          shouldRespawn = true;
        }
        if (!shouldRespawn) return { spawned: false, workflowId: this.#wf.activeWorkflowId };
      }
    }

    const now = this.#now();
    const prevWorkflowId = this.#wf.activeWorkflowId;
    const prevGen = this.#wf.workflowGeneration;
    const nextGen = prevGen + 1;
    const wfId = makeWorkflowId(this.#meta.bucketName, nextGen, now);

    // Tentatively advance workflowGeneration in memory/storage BEFORE create() so the new workflow
    // is accepted immediately if it connects while create() resolves, and roll back cleanly if create() throws!
    this.#wf.workflowGeneration = nextGen;
    this.#wf.activeWorkflowId = wfId;
    this.#wf.spawnedAt = now;
    await this.#saveWf();

    const params: GatewayWorkflowParams = {
      bucketName: this.#meta.bucketName,
      kind: this.#meta.kind,
      workflowGeneration: nextGen,
      ...(this.#meta.kind === "shared"
        ? { shardId: this.#meta.shardId ?? 0, totalShards: this.#meta.totalShards ?? 1 }
        : { bucketIndex: this.#meta.bucketIndex ?? 0, bucketCount: this.#meta.bucketCount ?? DEFAULT_GATEWAY_APP_BUCKETS }),
    };

    try {
      await this.#env.GATEWAY_WORKFLOW.create({ id: wfId, params });
    } catch (error) {
      // Roll back so a retry (including /rollover retry) never treats a failed create() as an idempotent success.
      this.#wf.workflowGeneration = prevGen;
      this.#wf.activeWorkflowId = prevWorkflowId;
      await this.#saveWf();
      throw error;
    }

    if (rolloverFromId) {
      this.#wf.rolloverFromId = rolloverFromId;
      this.#wf.rolloverCount++;
      await this.#saveWf();
    }

    // Supersede any stale lingering socket and terminate superseded workflow instance best-effort.
    this.#closeControlSockets(CONTROL_SUPERSEDED_CLOSE, "superseded");
    if (prevWorkflowId && prevWorkflowId !== wfId && prevWorkflowId !== rolloverFromId) {
      this.#ctx.waitUntil(
        this.#env.GATEWAY_WORKFLOW
          .get(prevWorkflowId)
          .then((h) => h.terminate?.())
          .catch(() => {}),
      );
    }

    return { spawned: true, workflowId: wfId };
  }

  #buildFallbackStatus(): GatewaySharedStatusView | GatewayAppBucketStatusView {
    const now = this.#now();
    const activeWs = this.#getActiveControlSocket();
    if (this.#meta.kind === "shared") {
      const shardId = this.#meta.shardId ?? 0;
      const totalShards = this.#meta.totalShards ?? 1;
      const conn = this.#persistedConns.get(`shared:${shardId}`);
      const identifiesToday = conn ? conn.identifies.filter((t) => t > now - DAY_MS).length : 0;
      const state = conn?.fatal
        ? "fatal"
        : this.#meta.stopped
          ? "stopped"
          : (conn?.state ?? "idle");
      return {
        shardId,
        totalShards,
        state,
        live: Boolean(!this.#meta.stopped && activeWs && conn?.live),
        sessionId: conn?.sessionId ?? null,
        resumeGatewayUrl: conn?.resumeGatewayUrl ?? null,
        seq: conn?.seq ?? null,
        botUserId: conn?.botUserId ?? null,
        intents: this.#meta.sharedIntents ?? conn?.intents ?? EDGE_INTENTS,
        refusedIntents: conn?.refusedIntents ?? 0,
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
        presence: this.#meta.sharedPresence ?? conn?.presence ?? null,
        alarmScheduledAt: null,
        sessionShard: conn?.sessionId ? conn.sessionShard : null,
        fatal: conn?.fatal ?? null,
        identifiesToday,
        dispatchInFlight: 0,
        dispatchQueued: 0,
        dispatchDropped: 0,
        dispatchRetrying: 0,
        dispatchFailed: 0,
        backend: "workflow",
      };
    }

    const apps: Record<string, GatewayAppConnectionStatusView> = {};
    let connectedCount = 0;
    let reconnectingCount = 0;
    let needsTokenCount = 0;
    let fatalCount = 0;
    for (const conn of this.#persistedConns.values()) {
      if (conn.kind !== "app") continue;
      const appId = conn.applicationId ?? conn.id.replace(/^app:/, "");
      const state = this.#meta.stopped ? "stopped" : conn.state;
      const live = Boolean(!this.#meta.stopped && activeWs && conn.live);
      if (state === "connected" && live) connectedCount++;
      else if (
        state === "reconnecting" ||
        state === "connecting" ||
        state === "identifying" ||
        state === "resuming" ||
        (state === "connected" && !live)
      ) {
        reconnectingCount++;
      } else if (state === "needs_token") needsTokenCount++;
      else if (state === "fatal" || state === "exhausted") fatalCount++;

      apps[appId] = {
        applicationId: appId,
        generation: conn.generation,
        intents: conn.intents,
        state,
        live,
        sessionId: conn.sessionId,
        seq: conn.seq,
        botUserId: conn.botUserId,
        lastCloseCode: conn.lastCloseCode,
        statusDetail: conn.statusDetail,
        reconnectAttempts: conn.reconnectAttempts,
        nextReconnectAt: conn.nextReconnectAt,
        identifiesToday: conn.identifies.filter((t) => t > now - DAY_MS).length,
        dispatchCount: conn.dispatchCount,
        lastDispatchAt: conn.lastDispatchAt,
        presence: conn.presence,
      };
    }
    return {
      poolIndex: this.#meta.bucketIndex ?? 0,
      poolCount: this.#meta.bucketCount ?? DEFAULT_GATEWAY_APP_BUCKETS,
      totalApps: Object.keys(apps).length,
      connectedCount,
      reconnectingCount,
      needsTokenCount,
      fatalCount,
      lastReconcileAt: this.#meta.lastReconcileAt ?? null,
      alarmScheduledAt: null,
      dispatchInFlight: 0,
      dispatchQueued: 0,
      dispatchDropped: 0,
      dispatchRetrying: 0,
      dispatchFailed: 0,
      apps,
      backend: "workflow",
    };
  }

  /** Hibernatable WebSocket handler: called by Cloudflare Workers runtime when the Workflow sends a message. */
  async webSocketMessage(ws: HibernatableWebSocketLike, message: string | ArrayBuffer): Promise<void> {
    await this.#load();
    const text =
      typeof message === "string" ? message : new TextDecoder().decode(new Uint8Array(message));
    let msg: ControlMessageFromWorkflow;
    try {
      msg = JSON.parse(text) as ControlMessageFromWorkflow;
    } catch {
      return;
    }

    // Always let an in-flight RPC reply settle even if stop just began.
    if (msg.kind === "reply") {
      const pending = this.#pendingRpc.get(msg.reqId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.#pendingRpc.delete(msg.reqId);
      pending.resolve({ ok: msg.ok, data: msg.data, error: msg.error });
      return;
    }

    const att = ws.deserializeAttachment?.() as ControlSocketAttachment | undefined;
    if (att && (att.gen !== this.#wf.workflowGeneration || this.#meta.stopped || this.#isRetiredByEnv())) {
      try {
        ws.close(CONTROL_SUPERSEDED_CLOSE, this.#meta.stopped || this.#isRetiredByEnv() ? "stopped" : "superseded");
      } catch {}
      return;
    }

    switch (msg.kind) {
      case "ready": {
        this.#wf.lastConnectedAt = this.#now();
        await this.#saveWf();

        // Mid-deploy DO restart optimization: if the Workflow is already bootstrapped with live
        // Discord connections and this cold DO doesn't have `#cachedAppSpecs` yet, ack without
        // causing a 64x Postgres thundering herd (the <=60s cron reconcile will repopulate specs).
        if (msg.bootstrapped === true && this.#meta.kind === "app" && this.#cachedAppSpecs === null) {
          try {
            ws.send(JSON.stringify({ kind: "reattached" } satisfies ControlMessageToWorkflow));
          } catch {}
          this.#notifyWsWaiters();
          return;
        }

        const resolved = await this.#resolveBootstrapSpecs();
        if (!resolved.ok) {
          try {
            ws.send(
              JSON.stringify({
                kind: "bootstrap_error",
                error: resolved.error ?? "bootstrap_failed",
              } satisfies ControlMessageToWorkflow),
            );
          } catch {}
          return;
        }

        const persisted: Record<string, GatewayPersistedConnection> = {};
        for (const [id, conn] of this.#persistedConns) persisted[id] = conn;
        const voiceSnapshots = await this.#loadAllVoiceSnapshots(this.#persistedConns.keys());
        const presenceSnapshots: Record<string, PresencesSnapshot> = {};
        for (const [id, snap] of this.#cachedPresences) presenceSnapshots[id] = snap;

        try {
          ws.send(
            JSON.stringify({
              kind: "bootstrap",
              meta: this.#meta,
              specs: resolved.specs,
              unresolved: resolved.unresolved,
              complete: resolved.complete,
              persisted,
              ...(Object.keys(voiceSnapshots).length > 0 ? { voiceSnapshots } : {}),
              ...(Object.keys(presenceSnapshots).length > 0 ? { presenceSnapshots } : {}),
            } satisfies ControlMessageToWorkflow),
          );
        } catch {}
        this.#notifyWsWaiters();
        return;
      }
      case "checkpoint": {
        await this.#persistCheckpoint(msg.checkpoint);
        return;
      }
      case "stopping": {
        if (msg.checkpoint) {
          await this.#persistCheckpoint(msg.checkpoint);
        }
        return;
      }
    }
  }

  /** Hibernatable WebSocket close handler. */
  async webSocketClose(ws: HibernatableWebSocketLike, code?: number, reason?: string): Promise<void> {
    await this.#load();
    // Only echo close on RFC 6455 sendable codes when still open (never echo reserved 1005/1006/1015, which throws in workerd!).
    const canEchoClose = code !== undefined && (code === 1000 || (code >= 3000 && code <= 4999));
    if (canEchoClose && ws.readyState === WS_OPEN) {
      try {
        ws.close(code, reason);
      } catch {}
    }
    if (this.#getActiveControlSocket(ws) === null) {
      for (const [reqId, pending] of [...this.#pendingRpc.entries()]) {
        clearTimeout(pending.timer);
        this.#pendingRpc.delete(reqId);
        pending.reject(new Error("Control WebSocket closed before reply"));
      }
    }
  }

  /** Hibernatable WebSocket error handler. */
  async webSocketError(ws: HibernatableWebSocketLike): Promise<void> {
    await this.webSocketClose(ws, 1006);
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.#env.INTERNAL_SECRET) {
      return jsonResponse({ error: "gateway_unavailable" }, 503);
    }
    if (!isAuthorizedInternal(request, this.#env.INTERNAL_SECRET)) {
      return jsonResponse({ error: "forbidden" }, 403);
    }

    await this.#load();
    const url = new URL(request.url);

    // 1. Control WebSocket upgrade from `GatewayWorkflow`
    if (request.method === "GET" && url.pathname === "/ws/control") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return jsonResponse({ ok: false, error: "upgrade_required" }, 426);
      }
      if (this.#isRetiredByEnv()) {
        await this.#stopBucket();
        return jsonResponse({ ok: false, error: "stopped" }, 409);
      }
      const gen = Number(url.searchParams.get("gen") ?? "0");
      const wfId = url.searchParams.get("wf") ?? "";
      const cycle = Number(url.searchParams.get("cycle") ?? "0");
      if (this.#meta.stopped) {
        return jsonResponse({ ok: false, error: "stopped" }, 409);
      }
      if (!Number.isInteger(gen) || gen !== this.#wf.workflowGeneration) {
        return jsonResponse({ ok: false, error: "superseded", expectedGen: this.#wf.workflowGeneration }, 409);
      }
      const [client, server] = this.#createWebSocketPair();
      this.#closeControlSockets(CONTROL_SUPERSEDED_CLOSE, "superseded", server);
      // CRITICAL Cloudflare workerd rule: `acceptWebSocket()` MUST precede `serializeAttachment()`!
      this.#ctx.acceptWebSocket?.(server, ["control", `gen:${gen}`]);
      server.serializeAttachment?.({
        gen,
        wfId,
        cycle,
        connectedAt: this.#now(),
      } satisfies ControlSocketAttachment);
      this.#wf.lastConnectedAt = this.#now();
      await this.#saveWf();
      return new Response(null, { status: 101, webSocket: client } as ResponseInit & { webSocket: unknown });
    }

    // 2. Awaited final checkpoint from `GatewayWorkflow` before step return (eliminates WS close race!)
    if (request.method === "POST" && url.pathname === "/checkpoint") {
      const body = (await request.json().catch(() => null)) as {
        workflowGeneration?: number;
        checkpoint?: GatewayBucketCheckpoint;
      } | null;
      if (!body?.checkpoint || typeof body.workflowGeneration !== "number") {
        return jsonResponse({ ok: false, error: "invalid_checkpoint" }, 400);
      }
      if (body.workflowGeneration !== this.#wf.workflowGeneration) {
        return jsonResponse({ ok: false, error: "superseded" }, 409);
      }
      await this.#persistCheckpoint(body.checkpoint);
      return jsonResponse({ ok: true });
    }

    // 3. Continue-as-new rollover from `GatewayWorkflow`
    if (request.method === "POST" && url.pathname === "/rollover") {
      if (this.#isRetiredByEnv()) {
        await this.#stopBucket();
        return jsonResponse({ ok: false, error: "stopped" }, 409);
      }
      const body = (await request.json().catch(() => null)) as {
        workflowGeneration?: number;
        workflowId?: string;
      } | null;
      if (this.#meta.stopped) {
        return jsonResponse({ ok: false, error: "stopped" }, 409);
      }
      if (body?.workflowId && this.#wf.rolloverFromId === body.workflowId && this.#wf.activeWorkflowId) {
        // Idempotent retry of a previously committed continue-as-new step.
        return jsonResponse({
          ok: true,
          nextWorkflowId: this.#wf.activeWorkflowId,
          workflowGeneration: this.#wf.workflowGeneration,
          idempotent: true,
        });
      }
      if (body?.workflowGeneration !== this.#wf.workflowGeneration) {
        return jsonResponse({ ok: false, error: "superseded" }, 409);
      }
      const spawned = await this.#ensureWorkflowRunning(true, body.workflowId ?? null);
      return jsonResponse({
        ok: true,
        nextWorkflowId: spawned.workflowId,
        workflowGeneration: this.#wf.workflowGeneration,
      });
    }

    // 4. Status (`GET /status` or `GET /`)
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/status")) {
      const ws = this.#getActiveControlSocket();
      if (ws) {
        try {
          const reply = await this.#sendRpc(ws, "status", {}, 1_500);
          if (reply.ok && reply.data) {
            return jsonResponse(reply.data);
          }
        } catch {}
      }
      return jsonResponse(this.#buildFallbackStatus());
    }

    // 5. Shared shard start/configure (`POST /start` or `POST /configure`)
    if (request.method === "POST" && (url.pathname === "/start" || url.pathname === "/configure")) {
      const body = (await request.json().catch(() => ({}))) as {
        shardId?: number;
        totalShards?: number;
        intents?: number;
        gatewayUrl?: string;
        presence?: Presence | null;
      };
      this.#meta.kind = "shared";
      const envShardCount = configuredShardCount(this.#env);
      const nextShardId = typeof body.shardId === "number" ? body.shardId : (this.#meta.shardId ?? 0);
      const nextTotalShards = envShardCount ?? (typeof body.totalShards === "number" ? body.totalShards : (this.#meta.totalShards ?? 1));
      const nextPair = shardPair(nextShardId, nextTotalShards);

      if (nextShardId >= nextTotalShards) {
        await this.#stopBucket();
        return jsonResponse({ ok: true, retired: true, status: this.#buildFallbackStatus() });
      }

      const connId = `shared:${nextShardId}`;
      const existingConn = this.#persistedConns.get(connId);
      if (existingConn?.fatal) {
        if (existingConn.fatal.shard && existingConn.fatal.shard !== nextPair) {
          existingConn.fatal = null;
          if (existingConn.state === "fatal") existingConn.state = "idle";
          this.#persistedConnSigs.set(connId, durableConnSignature(existingConn));
          await this.#ctx.storage.put(connKey(connId), existingConn);
        } else {
          return jsonResponse({ ok: false, error: "fatal", status: this.#buildFallbackStatus() }, 409);
        }
      }

      this.#meta.stopped = false;
      this.#meta.shardId = nextShardId;
      this.#meta.totalShards = nextTotalShards;
      if (typeof body.intents === "number") {
        if (existingConn && existingConn.intents !== body.intents && existingConn.refusedIntents) {
          existingConn.refusedIntents = 0;
          existingConn.refusedAt = null;
          this.#persistedConnSigs.set(connId, durableConnSignature(existingConn));
          await this.#ctx.storage.put(connKey(connId), existingConn);
        }
        this.#meta.sharedIntents = body.intents;
      }
      if (typeof body.gatewayUrl === "string" && body.gatewayUrl) {
        this.#meta.sharedGatewayUrl = body.gatewayUrl;
      }
      if (body.presence !== undefined) {
        this.#meta.sharedPresence = body.presence;
      }
      await this.#saveMeta();

      const ws = this.#getActiveControlSocket();
      if (ws) {
        const resolved = await this.#resolveBootstrapSpecs();
        try {
          const rec = await this.#sendRpc(ws, "reconcile", { specs: resolved.specs, complete: true });
          if (!rec.ok) throw new Error(rec.error ?? "reconcile_failed");
          const statusReply = await this.#sendRpc(ws, "status", {}, 1_500).catch(() => null);
          return jsonResponse({
            ok: true,
            status: statusReply?.ok && statusReply.data ? statusReply.data : this.#buildFallbackStatus(),
          });
        } catch {
          // Zombie control socket: drop it and ensure a healthy Workflow is running.
          try {
            ws.close(1011, "rpc_timeout");
          } catch {}
          const spawned = await this.#ensureWorkflowRunning(false);
          return jsonResponse(
            { ok: false, error: "control_socket_unresponsive", spawned: spawned.spawned, status: this.#buildFallbackStatus() },
            503,
          );
        }
      }

      const spawned = await this.#ensureWorkflowRunning(false);
      return jsonResponse({
        ok: true,
        spawned: spawned.spawned,
        workflowId: spawned.workflowId,
        status: this.#buildFallbackStatus(),
      });
    }

    // 6. BYO app bucket reconcile (`POST /reconcile`)
    if (request.method === "POST" && url.pathname === "/reconcile") {
      const body = (await request.json().catch(() => null)) as {
        apps?: PoolAppSpec[];
        poolIndex?: number;
        poolCount?: number;
        unresolved?: string[];
        complete?: boolean;
      } | null;
      if (!body || !Array.isArray(body.apps)) {
        return jsonResponse({ ok: false, error: "invalid_apps_payload" }, 400);
      }

      this.#meta.kind = "app";
      const bucketIndex = typeof body.poolIndex === "number" ? body.poolIndex : (this.#meta.bucketIndex ?? 0);
      const bucketCount =
        typeof body.poolCount === "number" ? body.poolCount : (this.#meta.bucketCount ?? DEFAULT_GATEWAY_APP_BUCKETS);
      this.#meta.bucketIndex = bucketIndex;
      this.#meta.bucketCount = bucketCount;

      if (bucketIndex >= bucketCount) {
        await this.#stopBucket();
        return jsonResponse({
          ok: true,
          result: {
            poolIndex: bucketIndex,
            poolCount: bucketCount,
            added: [],
            removed: [],
            reconnected: [],
            presenceUpdated: [],
            unchanged: [],
            kept: [],
            ignoredOtherPool: 0,
            total: 0,
            skipped: true,
          },
        });
      }

      const ownedApps = body.apps.filter((app) => gatewayBucketIndex(app.applicationId, bucketCount) === bucketIndex);
      const unresolved = Array.isArray(body.unresolved)
        ? body.unresolved.filter((id) => gatewayBucketIndex(id, bucketCount) === bucketIndex)
        : [];
      const complete = body.complete === true;

      const hadApps = (this.#cachedAppSpecs?.length ?? 0) > 0 || this.#persistedConns.size > 0;
      if (ownedApps.length === 0 && unresolved.length === 0 && hadApps && !complete) {
        return jsonResponse({
          ok: true,
          result: {
            poolIndex: bucketIndex,
            poolCount: bucketCount,
            added: [],
            removed: [],
            reconnected: [],
            presenceUpdated: [],
            unchanged: [],
            kept: [],
            ignoredOtherPool: body.apps.length,
            total: this.#persistedConns.size,
            skipped: true,
          },
        });
      }

      this.#meta.lastReconcileAt = this.#now();
      this.#cachedAppSpecs = ownedApps;
      this.#cachedAppUnresolved = unresolved;

      // Empty bucket with `complete: true`: stop any running Workflow cleanly so empty buckets consume 0 steps!
      if (ownedApps.length === 0 && unresolved.length === 0 && complete) {
        await this.#stopBucket();
        return jsonResponse({
          ok: true,
          result: {
            poolIndex: bucketIndex,
            poolCount: bucketCount,
            added: [],
            removed: [],
            reconnected: [],
            presenceUpdated: [],
            unchanged: [],
            kept: [],
            ignoredOtherPool: body.apps.length,
            total: 0,
            skipped: false,
          },
        });
      }

      this.#meta.stopped = false;
      await this.#saveMeta();

      const specs = ownedApps.map(appSpecFromPoolSpec);
      const ws = this.#getActiveControlSocket();
      if (ws) {
        try {
          const reply = await this.#sendRpc(
            ws,
            "reconcile",
            { specs, unresolved, complete, bucketIndex, bucketCount },
            10_000,
          );
          if (!reply.ok) throw new Error(reply.error ?? "reconcile_failed");
          return jsonResponse({
            ok: true,
            result: {
              poolIndex: bucketIndex,
              poolCount: bucketCount,
              ...(reply.data && typeof reply.data === "object" ? reply.data : {}),
              ignoredOtherPool: body.apps.length - ownedApps.length,
            },
          });
        } catch {
          try {
            ws.close(1011, "rpc_timeout");
          } catch {}
          const spawned = await this.#ensureWorkflowRunning(false);
          return jsonResponse(
            { ok: false, error: "control_socket_unresponsive", spawned: spawned.spawned },
            503,
          );
        }
      }

      const spawned = await this.#ensureWorkflowRunning(false);
      return jsonResponse({
        ok: true,
        spawned: spawned.spawned,
        workflowId: spawned.workflowId,
        result: {
          poolIndex: bucketIndex,
          poolCount: bucketCount,
          added: ownedApps.map((a) => a.applicationId),
          removed: [],
          reconnected: [],
          presenceUpdated: [],
          unchanged: [],
          kept: unresolved,
          ignoredOtherPool: body.apps.length - ownedApps.length,
          total: ownedApps.length,
          skipped: false,
        },
      });
    }

    // 7. Voice channel occupants (`POST /voice/occupants`)
    if (request.method === "POST" && url.pathname === "/voice/occupants") {
      const body = (await request.json().catch(() => null)) as {
        applicationId?: string;
        guild?: string;
        channel?: string;
      } | null;
      if (!body || typeof body.guild !== "string" || typeof body.channel !== "string") {
        return jsonResponse({ ok: false, error: "invalid_voice_occupants_query" }, 400);
      }
      const connId =
        this.#meta.kind === "shared"
          ? `shared:${this.#meta.shardId ?? 0}`
          : typeof body.applicationId === "string"
            ? `app:${body.applicationId}`
            : "";
      if (!connId) {
        return jsonResponse({ ok: false, error: "invalid_voice_occupants_query" }, 400);
      }

      const ws = this.#getActiveControlSocket();
      if (ws) {
        try {
          const reply = await this.#sendRpc(
            ws,
            "voice_occupants",
            { connId, guild: body.guild, channel: body.channel },
            2_000,
          );
          if (reply.ok && reply.data && typeof reply.data === "object") {
            const data = reply.data as { found?: boolean; occupants?: unknown[] | null };
            if (this.#meta.kind === "app" && data.found === false) {
              return jsonResponse({ ok: false, error: "app_not_found" }, 404);
            }
            return jsonResponse({
              ok: true,
              complete: data.occupants !== null && data.occupants !== undefined,
              occupants: data.occupants ?? null,
            });
          }
        } catch {}
      }

      // Fallback directly to chunked voice snapshot (verified against matching seq so stale crash snapshots are never served).
      const persisted = this.#persistedConns.get(connId);
      if (this.#meta.kind === "app" && !persisted) {
        return jsonResponse({ ok: false, error: "app_not_found" }, 404);
      }
      const voice = await this.#loadVoiceSnapshot(connId);
      if (!voice || (persisted && voice.seq !== persisted.seq)) {
        return jsonResponse({ ok: true, complete: false, occupants: null });
      }
      const vs = new VoiceStates();
      vs.restore(voice.snapshot);
      const occupants = vs.channelOccupants(body.guild, body.channel);
      return jsonResponse({ ok: true, complete: occupants !== null, occupants });
    }

    // 8. Presence update (`POST /presence`)
    if (request.method === "POST" && url.pathname === "/presence") {
      const body = (await request.json().catch(() => null)) as {
        applicationId?: string;
        presence?: Presence | null;
      } | null;
      if (!body) return jsonResponse({ ok: false, error: "invalid_payload" }, 400);
      const connId =
        this.#meta.kind === "shared"
          ? `shared:${this.#meta.shardId ?? 0}`
          : typeof body.applicationId === "string"
            ? `app:${body.applicationId}`
            : "";
      if (!connId) return jsonResponse({ ok: false, error: "invalid_presence_payload" }, 400);
      if (this.#meta.kind === "shared") {
        this.#meta.sharedPresence = body.presence ?? null;
        await this.#saveMeta();
      } else if (this.#cachedAppSpecs && body.applicationId) {
        // Keep in-memory BYO spec cache in sync so a step rotation before next cron tick doesn't revert presence.
        const idx = this.#cachedAppSpecs.findIndex((s) => s.applicationId === body.applicationId);
        if (idx >= 0) {
          this.#cachedAppSpecs[idx] = { ...this.#cachedAppSpecs[idx]!, presence: body.presence ?? null };
        }
      }
      const ws = await this.#waitForControlSocket(ROTATION_WAIT_MS);
      if (!ws) return jsonResponse({ ok: true, sent: false }, 200);
      const reply = await this.#sendRpc(ws, "presence", { connId, presence: body.presence ?? null }).catch(() => null);
      const data = (reply?.data ?? {}) as { found?: boolean; sent?: boolean };
      if (this.#meta.kind === "app" && data.found === false) {
        return jsonResponse({ ok: false, error: "app_not_found" }, 404);
      }
      return jsonResponse({ ok: true, sent: Boolean(data.sent) });
    }

    // 9. Live presence read (`POST /presence/read`)
    if (request.method === "POST" && url.pathname === "/presence/read") {
      const body = (await request.json().catch(() => null)) as {
        applicationId?: string;
        guild?: string;
        user?: string;
      } | null;
      if (!body || typeof body.applicationId !== "string" || typeof body.guild !== "string" || typeof body.user !== "string") {
        return jsonResponse({ ok: false, error: "invalid_presence_read_payload" }, 400);
      }
      const ws = await this.#waitForControlSocket(ROTATION_WAIT_MS);
      if (!ws) {
        return jsonResponse({ notHere: true } satisfies PoolPresenceAnswer);
      }
      try {
        const reply = await this.#sendRpc(
          ws,
          "presence_read",
          { applicationId: body.applicationId, guild: body.guild, user: body.user },
          PRESENCE_READ_TIMEOUT_MS,
        );
        if (reply.ok && reply.data) {
          return jsonResponse(reply.data);
        }
      } catch {}
      return jsonResponse({ notHere: true } satisfies PoolPresenceAnswer);
    }

    // 10. Gateway command (`POST /command`: OP 4 voice state, OP 3 presence, OP 8)
    if (request.method === "POST" && url.pathname === "/command") {
      const body = (await request.json().catch(() => null)) as {
        applicationId?: string;
        type?: string;
        op?: number;
        d?: unknown;
        data?: unknown;
        presence?: Presence | null;
      } | null;
      if (!body) return jsonResponse({ ok: false, error: "invalid_payload" }, 400);

      if (this.#meta.kind === "shared" && body.type === "presence") {
        this.#meta.sharedPresence = body.presence ?? null;
        await this.#saveMeta();
        const ws = await this.#waitForControlSocket(ROTATION_WAIT_MS);
        if (!ws) return jsonResponse({ ok: true, sent: false });
        const reply = await this.#sendRpc(ws, "presence", {
          connId: `shared:${this.#meta.shardId ?? 0}`,
          presence: body.presence ?? null,
        }).catch(() => null);
        const data = (reply?.data ?? {}) as { sent?: boolean };
        return jsonResponse({ ok: true, sent: Boolean(data.sent) });
      }

      if (typeof body.op !== "number") {
        return jsonResponse({ ok: false, error: "missing_op" }, 400);
      }
      const connId =
        this.#meta.kind === "shared"
          ? `shared:${this.#meta.shardId ?? 0}`
          : typeof body.applicationId === "string"
            ? `app:${body.applicationId}`
            : "";
      if (!connId) return jsonResponse({ ok: false, error: "invalid_command_payload" }, 400);

      // Retry briefly across step-rotation/RESUME windows (up to ROTATION_WAIT_MS) so voice joins don't blip.
      const deadline = this.#now() + ROTATION_WAIT_MS;
      while (true) {
        const remaining = Math.max(0, deadline - this.#now());
        const ws = await this.#waitForControlSocket(remaining);
        if (!ws) {
          return jsonResponse({ ok: false, error: "not_live" }, 503);
        }
        try {
          const reply = await this.#sendRpc(ws, "command", {
            connId,
            op: body.op,
            d: body.d !== undefined ? body.d : body.data,
          });
          const data = (reply.data ?? {}) as { found?: boolean; sent?: boolean };
          if (this.#meta.kind === "app" && data.found === false) {
            return jsonResponse({ ok: false, error: "app_not_found" }, 404);
          }
          if (data.sent) {
            return jsonResponse({ ok: true }, 200);
          }
        } catch {
          // Control socket closed mid-rotation; retry if budget remains.
        }
        if (this.#now() + 250 > deadline) {
          return jsonResponse({ ok: false, error: "not_live" }, 503);
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    // 11. Reconnect (`POST /reconnect`)
    if (request.method === "POST" && url.pathname === "/reconnect") {
      const body = (await request.json().catch(() => ({}))) as { fresh?: boolean; applicationId?: string };
      const fresh = body.fresh === true;
      const connId =
        this.#meta.kind === "shared"
          ? `shared:${this.#meta.shardId ?? 0}`
          : typeof body.applicationId === "string"
            ? `app:${body.applicationId}`
            : "";
      const existing = connId ? this.#persistedConns.get(connId) : undefined;
      if (this.#meta.kind === "shared" && existing?.fatal && !fresh) {
        return jsonResponse({ ok: false, error: "fatal", status: this.#buildFallbackStatus() }, 409);
      }

      if (existing && fresh) {
        existing.fatal = null;
        existing.sessionId = null;
        existing.resumeGatewayUrl = null;
        existing.seq = null;
        existing.sessionShard = null;
        if (existing.state === "fatal") existing.state = "idle";
        this.#persistedConnSigs.set(connId, durableConnSignature(existing));
        await this.#ctx.storage.put(connKey(connId), existing);
      }

      const ws = this.#getActiveControlSocket();
      if (ws && connId) {
        const reply = await this.#sendRpc(ws, "reconnect", { connId, fresh }).catch(() => null);
        const data = (reply?.data ?? {}) as { found?: boolean; ok?: boolean };
        if (this.#meta.kind === "app" && data.found === false) {
          return jsonResponse({ ok: false, error: "app_not_found" }, 404);
        }
        if (data.ok === false) {
          return jsonResponse({ ok: false, error: "fatal", status: this.#buildFallbackStatus() }, 409);
        }
        return jsonResponse({ ok: true, status: this.#buildFallbackStatus() });
      }

      this.#meta.stopped = false;
      await this.#saveMeta();
      await this.#ensureWorkflowRunning(false);
      return jsonResponse({ ok: true, status: this.#buildFallbackStatus() });
    }

    // 12. Stop (`POST /stop`)
    if (request.method === "POST" && url.pathname === "/stop") {
      await this.#stopBucket();
      return jsonResponse({ ok: true, status: this.#buildFallbackStatus() });
    }

    return jsonResponse({ error: "not_found" }, 404);
  }

  async #stopBucket(): Promise<void> {
    const liveWs = this.#getActiveControlSocket();
    if (this.#meta.stopped && this.#wf.activeWorkflowId === null && !liveWs) {
      return;
    }
    // Capture live control WS and send graceful stop RPC BEFORE bumping generation so the RPC actually executes!
    if (liveWs) {
      await this.#sendRpc(liveWs, "stop", {}, 1_500).catch(() => null);
    }

    this.#meta.stopped = true;
    const prevWorkflowId = this.#wf.activeWorkflowId;
    this.#wf.workflowGeneration++;
    this.#wf.activeWorkflowId = null;
    await Promise.all([this.#saveMeta(), this.#saveWf()]);

    this.#closeControlSockets(CONTROL_SUPERSEDED_CLOSE, "stopped");

    if (prevWorkflowId && this.#env.GATEWAY_WORKFLOW) {
      this.#ctx.waitUntil(
        this.#env.GATEWAY_WORKFLOW
          .get(prevWorkflowId)
          .then((h) => h.terminate?.())
          .catch(() => {}),
      );
    }
  }
}

export { GatewayOp };
