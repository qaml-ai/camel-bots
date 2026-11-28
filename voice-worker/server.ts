/**
 * Minimal Node 22 HTTP server running inside each on-demand Cloudflare Container (`basic`: 1/4 vCPU, 1 GiB RAM).
 *
 * Isolates ONLY Discord Voice UDP/SRTP/DAVE + OpenAI WebRTC (`werift`) + ElevenLabs realtime audio +
 * Opus/MP3 audio decoding (`src/app/voice-v2/call-worker.ts`) while 100% of the rest of camel-bots runs on
 * pure Cloudflare Workers + Durable Objects.
 *
 * Endpoints:
 *   GET  /healthz                     -> { ok, activeCalls, draining, uptimeSec, memoryMb }
 *   GET  /metrics                     -> { ok, activeCalls, sessions, totals, memory }
 *   POST /voice/v2/sessions           -> start a CallWorker thread for (app, guild, session)
 *   POST /voice/v2/rpc                -> execute voiceV2Rpc command against active CallWorker
 *   POST /internal/voice-v2           -> alias for /voice/v2/rpc (compatible with VoiceService.command)
 *   DELETE /voice/v2/sessions/:id     -> close an active session
 *   POST /voice/v2/drain              -> mark draining and close all active calls
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const CALL_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
/** Matches src/app/node.ts: 10 MiB audio upload base64-encoded + JSON envelope headroom. */
const MAX_AUDIO_FILE_BYTES = 10 << 20;
const MAX_RPC_BODY_BYTES = Math.ceil(MAX_AUDIO_FILE_BYTES / 3) * 4 + 65_536;
const DEFAULT_BODY_BYTES = 1 << 20;

export const INTERNAL_SECRET_HEADER = "x-internal-secret";
export const LEGACY_INTERNAL_SECRET_HEADER = "x-camel-internal";

export interface CallWorkerSettings {
  speak: boolean;
  bargeIn: boolean;
  speakers: Record<string, string>;
  ignore: string[];
  session?: string;
  provider?: "openai" | "elevenlabs";
}

export interface VoiceRpcCommand {
  op: string;
  pcm?: Uint8Array | { voiceBytes: string };
  audio?: Uint8Array | { voiceBytes: string };
  source?: { url: string } | { bytes: Uint8Array | { voiceBytes: string } };
  reason?: string;
  ended?: boolean;
  session?: string;
  timeoutMs?: number;
  [key: string]: unknown;
}

export interface VoiceRpcRequest {
  session: string;
  app: string;
  guild: string;
  command: VoiceRpcCommand;
}

export interface StartSessionRequest {
  session: string;
  app: string;
  guild: string;
  botUserId?: string;
  channelId?: string;
  settings: CallWorkerSettings;
  callbackUrl?: string;
}

export interface WorkerLike {
  on(event: "message", listener: (message: any) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "exit", listener: (code: number) => void): this;
  postMessage(message: unknown): void;
  terminate(): Promise<number>;
}

export type WorkerFactory = (settings: CallWorkerSettings) => WorkerLike;

export interface VoiceServerOptions {
  internalSecret: string;
  host?: string;
  port?: number;
  callTimeoutMs?: number;
  workerFactory?: WorkerFactory;
  fetchImpl?: typeof globalThis.fetch;
  onEvent?: (event: {
    type: "lost" | "transcript" | "recording" | "turn";
    session: string;
    app: string;
    guild: string;
    payload: unknown;
  }) => void | Promise<void>;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class VoiceHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Exact wire decoder matching `voiceV2Rpc` in `src/app/voice-v2/index.ts`. */
export function decodeVoiceV2Rpc<T extends VoiceRpcRequest>(body: T): T {
  if (body.command?.op === "say") {
    const wire = body.command.pcm as unknown;
    if (wire && typeof wire === "object" && "voiceBytes" in wire && typeof (wire as { voiceBytes?: unknown }).voiceBytes === "string") {
      body.command.pcm = Buffer.from((wire as { voiceBytes: string }).voiceBytes, "base64");
    }
    const audioWire = body.command.audio as unknown;
    if (audioWire && typeof audioWire === "object" && "voiceBytes" in audioWire && typeof (audioWire as { voiceBytes?: unknown }).voiceBytes === "string") {
      body.command.audio = Buffer.from((audioWire as { voiceBytes: string }).voiceBytes, "base64");
    }
  }
  if (body.command?.op === "play" && body.command.source && "bytes" in body.command.source) {
    const wire = body.command.source.bytes as unknown;
    if (wire && typeof wire === "object" && "voiceBytes" in wire && typeof (wire as { voiceBytes?: unknown }).voiceBytes === "string") {
      body.command.source.bytes = Buffer.from((wire as { voiceBytes: string }).voiceBytes, "base64");
    }
  }
  return body;
}

/** Serialize binary Uint8Array / Buffer fields cleanly across HTTP JSON boundaries. */
export function serializeVoiceJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof Uint8Array) {
      return { voiceBytes: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString("base64") };
    }
    if (item && typeof item === "object" && item.type === "Buffer" && Array.isArray(item.data)) {
      return { voiceBytes: Buffer.from(item.data as number[]).toString("base64") };
    }
    return item;
  });
}

export function sameSecret(provided: string | string[] | undefined, expected: string): boolean {
  if (!expected || typeof provided !== "string" || provided.length === 0) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const keyOf = (app: string, guild: string) => `${app}:${guild}`;
const log = (type: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ type, ...fields }));

function defaultWorkerFactory(settings: CallWorkerSettings): WorkerLike {
  const workerUrl = new URL("../src/app/voice-v2/call-worker.ts", import.meta.url);
  return new Worker(workerUrl, { workerData: settings }) as unknown as WorkerLike;
}

class ManagedCallWorker {
  session: string;
  readonly app: string;
  readonly guild: string;
  readonly botUserId?: string;
  readonly channelId?: string;
  readonly provider: "openai" | "elevenlabs";
  readonly startedAt: number;
  readonly callbackUrl?: string;
  lastRpcAt: number;
  connected = false;
  readonly credentials: {
    guildId: string;
    channelId: string;
    userId: string;
    sessionId?: string;
    endpoint?: string | null;
    token?: string;
  };
  private readonly credentialsReady = createDeferred<void>();
  private credentialsSettled = false;
  private readonly onLostHandler: (reason: string) => void;

  private readonly worker: WorkerLike;
  private readonly pending = new Map<number, Deferred<unknown>>();
  private readonly callTimeoutMs: number;
  private sequence = 0;
  private closed = false;
  private closingPromise?: Promise<{ left: boolean; recording?: unknown }>;

  constructor(
    input: StartSessionRequest,
    factory: WorkerFactory,
    callTimeoutMs: number,
    handlers: {
      onLost(reason: string): void;
      onTranscript(utterance: unknown): void;
      onRecording(recording: unknown): void;
      onTurn(turn: unknown): void;
      onSource(url: string): Promise<Uint8Array>;
    },
  ) {
    this.session = input.session;
    this.app = input.app;
    this.guild = input.guild;
    this.botUserId = input.botUserId;
    this.channelId = input.channelId;
    this.provider = input.settings.provider ?? "openai";
    this.startedAt = Date.now();
    this.lastRpcAt = this.startedAt;
    this.callbackUrl = input.callbackUrl;
    this.callTimeoutMs = callTimeoutMs;
    this.onLostHandler = handlers.onLost;
    this.credentials = {
      guildId: input.guild,
      channelId: input.channelId ?? "",
      userId: input.botUserId ?? "",
    };
    void this.credentialsReady.promise.catch(() => {});

    this.worker = factory({
      ...input.settings,
      session: input.settings.session ?? input.session,
      provider: this.provider,
    });

    this.worker.on("error", (error) => {
      this.handleFailure(error instanceof Error ? error.message : String(error), handlers.onLost);
    });
    this.worker.on("exit", (code) => {
      this.handleFailure(`Voice worker exited (${code})`, handlers.onLost);
    });
    this.worker.on("message", (message: any) => {
      if (!message || typeof message !== "object") return;
      if (message.type === "lost") {
        this.handleFailure(String(message.reason ?? "error"), handlers.onLost);
        return;
      }
      if (message.type === "transcript") {
        handlers.onTranscript(message.utterance);
        return;
      }
      if (message.type === "recording") {
        handlers.onRecording(message.recording);
        return;
      }
      if (message.type === "turn" && message.turn) {
        handlers.onTurn(message.turn);
        return;
      }
      if (message.type === "result") {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        if (message.error) {
          pending.reject(new VoiceHttpError(409, String(message.detail ?? `Voice worker: ${message.error}`)));
        } else {
          pending.resolve(message.result);
        }
        return;
      }
      if (message.type === "source" && typeof message.url === "string") {
        void handlers.onSource(message.url).then(
          (bytes) => {
            if (!this.closed) this.worker.postMessage({ source: message.id, bytes });
          },
          (error) => {
            if (!this.closed) {
              this.worker.postMessage({
                source: message.id,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          },
        );
      }
    });
  }

  private resolveCredentialsReady(): void {
    if (this.credentialsSettled) return;
    this.credentialsSettled = true;
    this.credentialsReady.resolve();
  }

  private rejectCredentialsReady(error: unknown): void {
    if (this.credentialsSettled) return;
    this.credentialsSettled = true;
    this.credentialsReady.reject(error);
  }

  onGatewayEvent(type: string, data: Record<string, unknown>): void {
    if (this.closed) return;
    this.lastRpcAt = Date.now();
    if (type === "VOICE_SERVER_UPDATE") {
      if (typeof data.token !== "string") return;
      this.credentials.endpoint = typeof data.endpoint === "string" ? data.endpoint : null;
      this.credentials.token = data.token;
    } else if (type === "VOICE_STATE_UPDATE") {
      const userId = typeof data.user_id === "string" ? data.user_id : "";
      if (!userId || (this.botUserId && userId !== this.botUserId)) return;
      if (!this.credentials.userId) this.credentials.userId = userId;
      const channelId = typeof data.channel_id === "string" ? data.channel_id : null;
      if (this.channelId && channelId !== this.channelId) {
        if (this.connected) {
          this.handleFailure("kicked", this.onLostHandler);
          void this.close();
        } else {
          this.rejectCredentialsReady(new VoiceHttpError(409, "Discord moved the bot out of the voice channel"));
        }
        return;
      }
      if (typeof data.session_id === "string" && data.session_id) {
        this.credentials.sessionId = data.session_id;
      }
    } else {
      return;
    }

    if (this.credentials.sessionId && this.credentials.endpoint && this.credentials.token) {
      if (this.connected) {
        void this.send({ op: "update", credentials: this.credentials }).catch(() => {});
      } else {
        this.resolveCredentialsReady();
      }
    }
  }

  async waitAndConnect(timeoutMs = 12_000): Promise<{ sessionId: string }> {
    if (this.closed) throw new VoiceHttpError(409, "The voice worker has ended");
    if (!(this.credentials.sessionId && this.credentials.endpoint && this.credentials.token)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.credentialsReady.promise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new VoiceHttpError(504, "Discord did not answer the voice join")), timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (this.closed) throw new VoiceHttpError(409, "The voice call was cancelled");
    await this.send({ op: "connect", credentials: this.credentials });
    this.connected = true;
    return { sessionId: this.credentials.sessionId! };
  }

  private handleFailure(reason: string, onLost: (reason: string) => void) {
    if (this.closed) return;
    this.closed = true;
    this.rejectCredentialsReady(new VoiceHttpError(409, reason));
    for (const pending of this.pending.values()) {
      pending.reject(new VoiceHttpError(409, reason));
    }
    this.pending.clear();
    onLost(reason);
  }

  async send<T = unknown>(command: VoiceRpcCommand, timeoutMs = this.callTimeoutMs): Promise<T> {
    if (this.closed) throw new VoiceHttpError(409, "The voice worker has ended");
    this.lastRpcAt = Date.now();
    const id = ++this.sequence;
    const pending = createDeferred<unknown>();
    this.pending.set(id, pending);
    const timer = setTimeout(() => {
      pending.reject(new VoiceHttpError(504, `Voice worker timed out during ${command.op}`));
    }, timeoutMs);
    timer.unref?.();
    try {
      this.worker.postMessage({ id, command });
      return (await pending.promise) as T;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  close(): Promise<{ left: boolean; recording?: unknown }> {
    if (this.closingPromise) return this.closingPromise;
    this.closingPromise = (async () => {
      let recording: unknown;
      if (!this.closed) {
        try {
          recording = await this.send({ op: "close" }, CLOSE_TIMEOUT_MS);
        } catch {
          // Best-effort graceful close before terminating the worker thread.
        }
      }
      this.closed = true;
      for (const pending of this.pending.values()) {
        pending.reject(new VoiceHttpError(409, "The voice worker has ended"));
      }
      this.pending.clear();
      try {
        await this.worker.terminate();
      } catch {
        // Worker may already have exited.
      }
      return recording !== undefined ? { left: true, recording } : { left: true };
    })();
    return this.closingPromise;
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new VoiceHttpError(413, "Request body too large");
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  const raw = Buffer.concat(chunks, total).toString("utf8");
  try {
    return JSON.parse(raw);
  } catch {
    throw new VoiceHttpError(400, "Invalid JSON body");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = serializeVoiceJson(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

export interface VoiceServerHandle {
  readonly server: Server;
  readonly activeCalls: () => number;
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

export function createVoiceServer(options: VoiceServerOptions): VoiceServerHandle {
  const host = options.host ?? "0.0.0.0";
  const port = options.port ?? 8080;
  const callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const workerFactory = options.workerFactory ?? defaultWorkerFactory;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const startedAt = Date.now();
  const sessions = new Map<string, ManagedCallWorker>();
  const bySessionId = new Map<string, ManagedCallWorker>();
  let draining = false;
  let totalCallsStarted = 0;
  let totalCallsEnded = 0;
  let totalRpcRequests = 0;

  function removeSession(managed: ManagedCallWorker): boolean {
    const key = keyOf(managed.app, managed.guild);
    let removed = false;
    if (sessions.get(key) === managed) {
      sessions.delete(key);
      removed = true;
    }
    if (bySessionId.get(managed.session) === managed) {
      bySessionId.delete(managed.session);
      removed = true;
    }
    if (removed) totalCallsEnded++;
    return removed;
  }

  async function emitCallback(
    managed: ManagedCallWorker,
    type: "lost" | "transcript" | "recording" | "turn",
    payload: unknown,
  ): Promise<void> {
    if (options.onEvent) {
      await options.onEvent({ type, session: managed.session, app: managed.app, guild: managed.guild, payload });
    }
    if (!managed.callbackUrl) return;
    try {
      await fetchImpl(managed.callbackUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [INTERNAL_SECRET_HEADER]: options.internalSecret,
        },
        body: serializeVoiceJson({
          type,
          session: managed.session,
          app: managed.app,
          guild: managed.guild,
          payload,
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      log("voice_worker_callback_failed", {
        type,
        session: managed.session,
        guild: managed.guild,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function downloadSource(url: string): Promise<Uint8Array> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new VoiceHttpError(400, "Voice audio needs a valid HTTPS URL");
    }
    if (parsed.protocol !== "https:") {
      throw new VoiceHttpError(400, "Voice audio needs an HTTPS URL");
    }
    const response = await fetchImpl(parsed.toString(), {
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new VoiceHttpError(502, `Audio URL answered ${response.status}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_AUDIO_FILE_BYTES) {
      throw new VoiceHttpError(413, "Audio file exceeds maximum allowed size");
    }
    return bytes;
  }

  function isAuthorized(req: IncomingMessage): boolean {
    const primary = req.headers[INTERNAL_SECRET_HEADER];
    const legacy = req.headers[LEGACY_INTERNAL_SECRET_HEADER];
    return sameSecret(primary, options.internalSecret) || sameSecret(legacy, options.internalSecret);
  }

  async function handleStartSession(body: unknown): Promise<Record<string, unknown>> {
    if (draining) throw new VoiceHttpError(503, "Voice container is draining");
    const input = body as Partial<StartSessionRequest>;
    if (!input || typeof input.session !== "string" || !input.session.trim()) {
      throw new VoiceHttpError(400, "session is required");
    }
    if (typeof input.app !== "string" || !input.app.trim()) {
      throw new VoiceHttpError(400, "app is required");
    }
    if (typeof input.guild !== "string" || !input.guild.trim()) {
      throw new VoiceHttpError(400, "guild is required");
    }
    const key = keyOf(input.app, input.guild);
    const existing = sessions.get(key);
    if (existing) {
      if (existing.session === input.session) {
        return {
          ok: true,
          session: existing.session,
          app: existing.app,
          guild: existing.guild,
          activeCalls: sessions.size,
        };
      }
      throw new VoiceHttpError(409, "A voice call is already active for this guild");
    }

    const settings: CallWorkerSettings = {
      speak: input.settings?.speak === true,
      bargeIn: input.settings?.bargeIn !== false,
      speakers: input.settings?.speakers ?? {},
      ignore: Array.isArray(input.settings?.ignore) ? input.settings.ignore : [],
      ...(input.settings?.provider ? { provider: input.settings.provider } : {}),
      session: input.session,
    };

    const managed = new ManagedCallWorker(
      {
        session: input.session,
        app: input.app,
        guild: input.guild,
        ...(typeof input.botUserId === "string" ? { botUserId: input.botUserId } : {}),
        ...(typeof input.channelId === "string" ? { channelId: input.channelId } : {}),
        settings,
        ...(typeof input.callbackUrl === "string" ? { callbackUrl: input.callbackUrl } : {}),
      },
      workerFactory,
      callTimeoutMs,
      {
        onLost: (reason) => {
          const removed = removeSession(managed);
          if (removed) {
            log("voice_worker_session_lost", { session: managed.session, guild: managed.guild, reason });
            void emitCallback(managed, "lost", { reason });
          }
        },
        onTranscript: (utterance) => {
          void emitCallback(managed, "transcript", utterance);
        },
        onRecording: (recording) => {
          void emitCallback(managed, "recording", recording);
        },
        onTurn: (turn) => {
          void emitCallback(managed, "turn", turn);
        },
        onSource: (url) => downloadSource(url),
      },
    );

    sessions.set(key, managed);
    bySessionId.set(managed.session, managed);
    totalCallsStarted++;
    log("voice_worker_session_started", {
      session: managed.session,
      app: managed.app,
      guild: managed.guild,
      activeCalls: sessions.size,
    });
    return {
      ok: true,
      session: managed.session,
      app: managed.app,
      guild: managed.guild,
      activeCalls: sessions.size,
    };
  }

  async function handleRpc(rawBody: unknown): Promise<unknown> {
    totalRpcRequests++;
    const body = rawBody as Partial<VoiceRpcRequest>;
    if (!body || typeof body.session !== "string" || typeof body.app !== "string" || typeof body.guild !== "string" || !body.command || typeof body.command.op !== "string") {
      throw new VoiceHttpError(400, "Invalid voice RPC payload (requires session, app, guild, command.op)");
    }
    const decoded = decodeVoiceV2Rpc(body as VoiceRpcRequest);
    const held = sessions.get(keyOf(decoded.app, decoded.guild));
    const op = decoded.command.op;
    const bestEffort = op === "attribution" || op === "metrics" || op === "note";

    if (!held || held.session !== decoded.session) {
      if (bestEffort) return null;
      if (op === "leave" && decoded.command.ended === true) return { left: false };
      throw new VoiceHttpError(409, "The node is no longer holding this voice call");
    }

    if (op === "leave" || op === "close") {
      try {
        return await held.close();
      } finally {
        removeSession(held);
        log("voice_worker_session_ended", {
          session: held.session,
          guild: held.guild,
          reason: decoded.command.reason ?? op,
          activeCalls: sessions.size,
        });
      }
    }

    if (op === "identify" && typeof decoded.command.session === "string" && decoded.command.session.trim()) {
      const nextSession = decoded.command.session.trim();
      if (nextSession !== held.session) {
        bySessionId.delete(held.session);
        held.session = nextSession;
        bySessionId.set(nextSession, held);
      }
      return held.send(decoded.command);
    }

    if (op === "wait_connect") {
      const timeoutMs = typeof decoded.command.timeoutMs === "number" && decoded.command.timeoutMs > 0
        ? Math.min(decoded.command.timeoutMs, 30_000)
        : 12_000;
      return held.waitAndConnect(timeoutMs);
    }

    if (op === "say" && decoded.command.audio instanceof Uint8Array && !(decoded.command.pcm instanceof Uint8Array)) {
      const { decodeAudio } = await import("../src/app/voice-v2/media/audio-decode.ts");
      const rawBytes = new Uint8Array(
        decoded.command.audio.buffer,
        decoded.command.audio.byteOffset,
        decoded.command.audio.byteLength,
      );
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(rawBytes);
          controller.close();
        },
      });
      const frames: Uint8Array[] = [];
      for await (const chunk of decodeAudio(stream)) frames.push(chunk);
      const { audio: _ignored, ...rest } = decoded.command;
      return held.send({ ...rest, pcm: Uint8Array.from(Buffer.concat(frames)) });
    }

    return held.send(decoded.command);
  }

  function handleGatewayEvent(rawBody: unknown): { ok: true; delivered: boolean } {
    const body = (rawBody ?? {}) as {
      type?: unknown;
      app?: unknown;
      applicationId?: unknown;
      guild?: unknown;
      data?: Record<string, unknown>;
    };
    const type = typeof body.type === "string" ? body.type : "";
    const data = body.data && typeof body.data === "object" ? body.data : null;
    if (!data || (type !== "VOICE_STATE_UPDATE" && type !== "VOICE_SERVER_UPDATE")) {
      return { ok: true, delivered: false };
    }
    const guild =
      (typeof body.guild === "string" && body.guild) ||
      (typeof data.guild_id === "string" && data.guild_id) ||
      "";
    const app =
      (typeof body.app === "string" && body.app) ||
      (typeof body.applicationId === "string" && body.applicationId) ||
      "";
    let managed = app && guild ? sessions.get(keyOf(app, guild)) : undefined;
    if (!managed && guild) {
      for (const candidate of sessions.values()) {
        if (candidate.guild === guild) {
          managed = candidate;
          break;
        }
      }
    }
    if (!managed) return { ok: true, delivered: false };
    managed.onGatewayEvent(type, data);
    return { ok: true, delivered: true };
  }

  async function closeAllSessions(): Promise<number> {
    const active = [...sessions.values()];
    await Promise.allSettled(
      active.map(async (managed) => {
        try {
          await managed.close();
        } finally {
          removeSession(managed);
        }
      }),
    );
    return active.length;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const method = req.method ?? "GET";
      const path = url.pathname;

      // Health check: intentionally accessible on container loopback without auth for VoiceContainerDO probes.
      if (method === "GET" && path === "/healthz") {
        const mem = process.memoryUsage();
        sendJson(res, draining ? 503 : 200, {
          ok: !draining,
          activeCalls: sessions.size,
          draining,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          memoryMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
        });
        return;
      }

      if (method === "GET" && path === "/metrics") {
        const mem = process.memoryUsage();
        sendJson(res, 200, {
          ok: !draining,
          activeCalls: sessions.size,
          draining,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          totalCallsStarted,
          totalCallsEnded,
          totalRpcRequests,
          sessions: [...sessions.values()].map((s) => ({
            session: s.session,
            app: s.app,
            guild: s.guild,
            provider: s.provider,
            startedAt: s.startedAt,
            lastRpcAt: s.lastRpcAt,
          })),
          memory: {
            rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
            heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
            heapTotalMb: Math.round((mem.heapTotal / (1024 * 1024)) * 10) / 10,
          },
        });
        return;
      }

      // All RPC & lifecycle endpoints require shared internal secret.
      if (!isAuthorized(req)) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }

      if (method === "POST" && (path === "/voice/v2/sessions" || path === "/voice/v2/start")) {
        const body = await readJsonBody(req, DEFAULT_BODY_BYTES);
        sendJson(res, 200, await handleStartSession(body));
        return;
      }

      if (method === "POST" && (path === "/voice/v2/rpc" || path === "/internal/voice-v2")) {
        const body = await readJsonBody(req, MAX_RPC_BODY_BYTES);
        const result = await handleRpc(body);
        sendJson(res, 200, { result });
        return;
      }

      if (method === "POST" && (path === "/voice/v2/gateway-event" || path === "/_internal/voice/gateway-event")) {
        const body = await readJsonBody(req, DEFAULT_BODY_BYTES);
        sendJson(res, 200, handleGatewayEvent(body));
        return;
      }

      const deleteMatch = method === "DELETE" ? path.match(/^\/voice\/v2\/sessions\/([^/]+)$/) : null;
      if (deleteMatch) {
        const sessionId = decodeURIComponent(deleteMatch[1]!);
        const managed = bySessionId.get(sessionId);
        if (!managed) {
          sendJson(res, 200, { ok: true, closed: false, activeCalls: sessions.size });
          return;
        }
        try {
          await managed.close();
        } finally {
          removeSession(managed);
        }
        sendJson(res, 200, { ok: true, closed: true, activeCalls: sessions.size });
        return;
      }

      if (method === "POST" && path === "/voice/v2/drain") {
        draining = true;
        const closedCount = await closeAllSessions();
        sendJson(res, 200, { ok: true, draining: true, closedCount, activeCalls: sessions.size });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof VoiceHttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      log("voice_worker_http_error", { error: message });
      sendJson(res, 500, { error: message });
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  return {
    server,
    activeCalls: () => sessions.size,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          const addr = server.address() as AddressInfo;
          resolve({ host: addr.address, port: addr.port });
        });
      }),
    close: async () => {
      draining = true;
      await closeAllSessions();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const internalSecret = process.env.INTERNAL_SECRET ?? "";
  if (!internalSecret) {
    console.error(JSON.stringify({ type: "voice_worker_fatal", error: "INTERNAL_SECRET is required" }));
    process.exit(1);
  }
  const host = process.env.HOST ?? "0.0.0.0";
  const port = Number(process.env.PORT ?? 8080);
  const voiceServer = createVoiceServer({ internalSecret, host, port });

  const shutdown = async (signal: string) => {
    log("voice_worker_shutdown", { signal, activeCalls: voiceServer.activeCalls() });
    await voiceServer.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  const bound = await voiceServer.listen();
  log("voice_worker_listening", { host: bound.host, port: bound.port, guild: process.env.VOICE_GUILD_ID ?? null });
}
