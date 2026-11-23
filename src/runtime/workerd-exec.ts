import { WebSocket, type RawData } from "ws";
import type { CodeExecutor, Guest } from "./codemode.ts";
import { errorText, type WireMessage } from "./rpc.ts";

export const DEFAULT_WORKERD_MAX_CONCURRENT = 128;
export const DEFAULT_WORKERD_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_WORKERD_HTTP_TIMEOUT_MS = 15_000;

/** Per-execution routing hints sent as query parameters on `/v1/exec`. */
export interface WorkerdScopeOptions {
  shard?: string;
  nativeSql?: boolean;
  readOnly?: boolean;
}

export interface WorkerdExecOptions extends WorkerdScopeOptions {
  /** Base URL of the self-hosted workerd service (`http://`, `https://`, `ws://`, or `wss://`). */
  url: string;
  /** Optional Bearer token sent in `Authorization: Bearer <token>` on WebSocket upgrades. */
  authToken?: string;
  /** Maximum concurrent executions across this executor and its scoped views (default: 128). */
  max?: number;
  /** WebSocket upgrade handshake timeout in milliseconds (default: 10_000). */
  connectTimeoutMs?: number;
}

/** Parsed environment configuration for Phase 1 workerd canary routing. */
export interface WorkerdRoutingConfig {
  url: string | undefined;
  authToken: string | undefined;
  max: number;
  loadScript: boolean;
  previews: boolean;
  bots: Set<string> | "*";
}

/** Runtime canary configuration passed into `NodeConfig`, `DispatcherOptions`, and `BotsDeps`. */
export interface WorkerdCanary {
  pool: WorkerdExec;
  loadScript?: boolean;
  previews?: boolean;
  bots?: ReadonlySet<string> | "*";
}

export interface WorkerdClientOptions {
  url: string;
  authToken?: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface WorkerdHealth {
  ok: boolean;
  runtime?: string;
  [key: string]: unknown;
}

export interface WorkerdReady {
  ready: boolean;
  [key: string]: unknown;
}

export interface WorkerdShardInfo {
  shardId: string;
  databaseSizeBytes: number;
  maxDatabaseSizeBytes: number;
  alarmAt: number | null;
}

export interface WorkerdSqlStatement {
  sql: string;
  params?: unknown[];
}

export interface WorkerdSqlResponse {
  results?: Array<{
    rows?: Record<string, unknown>[];
    changes?: number;
    lastInsertRowid?: number | string | null;
  }>;
  [key: string]: unknown;
}

export interface WorkerdWipeResult {
  ok: boolean;
  wiped: boolean;
}

export class WorkerdHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message?: string) {
    super(message ?? `Workerd request failed with HTTP ${status}${body ? `: ${body.slice(0, 300)}` : ""}`);
    this.name = "WorkerdHttpError";
    this.status = status;
    this.body = body;
  }
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function parseBaseUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid workerd URL: ${JSON.stringify(raw)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`Workerd URL must use http:, https:, ws:, or wss:, not ${JSON.stringify(parsed.protocol)}`);
  }
  return parsed;
}

/** Build the WebSocket execution URL (`<ws|wss>://.../v1/exec`) with optional shard scope query params. */
export function execWebSocketUrl(baseUrl: string, scope?: WorkerdScopeOptions): string {
  const url = parseBaseUrl(baseUrl);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}/v1/exec`;
  url.hash = "";
  if (scope?.shard) url.searchParams.set("shard", scope.shard);
  if (scope?.nativeSql) url.searchParams.set("nativeSql", "1");
  if (scope?.readOnly) url.searchParams.set("readOnly", "1");
  return url.toString();
}

function httpEndpointUrl(baseUrl: string, path: string): string {
  const url = parseBaseUrl(baseUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  else if (url.protocol === "wss:") url.protocol = "https:";
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}${path.startsWith("/") ? path : `/${path}`}`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** Redact any embedded credentials from a URL before logging it. */
export function safeWorkerdUrl(raw: string): string {
  const url = parseBaseUrl(raw);
  url.username = "";
  url.password = "";
  return url.toString().replace(/\/+$/, "");
}

/**
 * `CodeExecutor` backed by a self-hosted `cloudflare/workerd` service over WebSockets (`/v1/exec`).
 *
 * Matches `V8Exec`'s concurrency cap (`max`) and FIFO wait queue (`guest.dispatched` stays `false` while queued)
 * so `executeCode`'s queue/wall-clock timeout semantics behave identically.
 */
export class WorkerdExec implements CodeExecutor {
  readonly url: string;
  readonly max: number;
  readonly connectTimeoutMs: number;
  running = 0;

  private readonly authToken: string | undefined;
  private readonly defaultScope: WorkerdScopeOptions;
  private readonly waiting: Array<{ admit: () => void; abort: (reason: string) => void }> = [];
  private readonly active = new Set<(reason: string) => void>();
  private poolClosed = false;

  constructor(options: WorkerdExecOptions) {
    // Validate URL upfront so misconfiguration fails fast.
    parseBaseUrl(options.url);
    this.url = options.url;
    this.authToken = options.authToken?.trim() || undefined;
    this.max = options.max ?? DEFAULT_WORKERD_MAX_CONCURRENT;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_WORKERD_CONNECT_TIMEOUT_MS;
    if (!Number.isInteger(this.max) || this.max < 1) {
      throw new Error("Invalid workerd concurrency limit");
    }
    if (!Number.isInteger(this.connectTimeoutMs) || this.connectTimeoutMs < 1) {
      throw new Error("Invalid workerd connect timeout");
    }
    this.defaultScope = {
      ...(options.shard !== undefined ? { shard: options.shard } : {}),
      ...(options.nativeSql !== undefined ? { nativeSql: options.nativeSql } : {}),
      ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    };
  }

  /** Number of executions currently waiting for a concurrency slot. */
  get queued(): number {
    return this.waiting.length;
  }

  /**
   * Return a `CodeExecutor` view sharing this executor's concurrency pool, URL, and auth token
   * while attaching per-execution shard query parameters.
   */
  scoped(options: WorkerdScopeOptions): CodeExecutor {
    const merged: WorkerdScopeOptions = {
      ...this.defaultScope,
      ...options,
    };
    return {
      open: () => this.openWithScope(merged),
    };
  }

  open(): Guest {
    return this.openWithScope(this.defaultScope);
  }

  private openWithScope(scope: WorkerdScopeOptions): Guest {
    let socket: WebSocket | undefined;
    const outbound: WireMessage[] = [];
    let deliver: (message: unknown) => void = () => {};
    let onClose: (reason: string) => void = () => {};
    let listened = false;
    let earlyCloseReason: string | undefined;
    let ended = false;
    let closed = false;
    let started = false;
    let released = false;
    let terminateTimer: ReturnType<typeof setTimeout> | undefined;
    let startPerf: number | undefined;
    let connectMs: number | null = null;
    let executeRequestId: string | undefined;
    let logged = false;

    const clearTerminateTimer = () => {
      if (terminateTimer) {
        clearTimeout(terminateTimer);
        terminateTimer = undefined;
      }
    };

    const notifyClose = (reason: string, isError = false) => {
      if (closed) return;
      closed = true;
      if (isError && !logged) {
        logged = true;
        const ms = startPerf !== undefined ? Math.round(performance.now() - startPerf) : 0;
        console.error(JSON.stringify({
          type: "workerd_exec_error",
          ms,
          shard: scope.shard ?? null,
          error: reason.slice(0, 200),
        }));
      }
      if (listened) onClose(reason);
      else earlyCloseReason = reason;
    };

    const shutdownSocket = (ws: WebSocket) => {
      clearTerminateTimer();
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.close(1000);
        } catch {
          try { ws.terminate(); } catch {}
          return;
        }
        terminateTimer = setTimeout(() => {
          terminateTimer = undefined;
          if (ws.readyState !== WebSocket.CLOSED) {
            try { ws.terminate(); } catch {}
          }
        }, 250);
        terminateTimer.unref?.();
      } else if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.CLOSING) {
        try { ws.terminate(); } catch {}
      }
    };

    const release = () => {
      if (released || !started) return;
      released = true;
      this.running--;
      this.active.delete(abortActive);
      while (!this.poolClosed && this.running < this.max && this.waiting.length > 0) {
        const next = this.waiting.shift()!;
        next.admit();
      }
    };

    const abortActive = (reason: string) => {
      if (ended) return;
      ended = true;
      outbound.length = 0;
      const ws = socket;
      release();
      if (ws) shutdownSocket(ws);
      notifyClose(reason);
    };

    const start = () => {
      started = true;
      startPerf = performance.now();
      this.running++;
      this.active.add(abortActive);

      const wsUrl = execWebSocketUrl(this.url, scope);
      const headers: Record<string, string> = {};
      if (this.authToken) headers.Authorization = `Bearer ${this.authToken}`;

      let ws: WebSocket;
      try {
        ws = socket = new WebSocket(wsUrl, { headers, handshakeTimeout: this.connectTimeoutMs });
      } catch (error) {
        release();
        notifyClose(`Workerd sandbox connection could not start (${errorText(error)})`, true);
        return;
      }

      ws.on("open", () => {
        if (startPerf !== undefined) {
          connectMs = Math.round(performance.now() - startPerf);
        }
        if (ended || closed) {
          shutdownSocket(ws);
          return;
        }
        for (const message of outbound.splice(0)) {
          if (ws.readyState !== WebSocket.OPEN) break;
          try {
            ws.send(JSON.stringify(message));
          } catch (error) {
            release();
            shutdownSocket(ws);
            notifyClose(`Workerd sandbox send failed (${errorText(error)})`, true);
            return;
          }
        }
      });

      ws.on("message", (data: RawData) => {
        if (ended || closed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawDataToString(data));
        } catch {
          release();
          shutdownSocket(ws);
          notifyClose("Workerd sandbox sent invalid JSON", true);
          return;
        }
        if (
          !logged
          && executeRequestId !== undefined
          && parsed !== null
          && typeof parsed === "object"
          && (parsed as { type?: unknown }).type === "response"
          && (parsed as { id?: unknown }).id === executeRequestId
        ) {
          logged = true;
          const ms = startPerf !== undefined ? Math.round(performance.now() - startPerf) : 0;
          console.log(JSON.stringify({
            type: "workerd_exec_done",
            ms,
            connectMs,
            shard: scope.shard ?? null,
          }));
        }
        deliver(parsed);
      });

      ws.on("unexpected-response", (_req, res) => {
        res.resume();
        clearTerminateTimer();
        release();
        if (!ended) {
          notifyClose(`Workerd sandbox rejected WebSocket upgrade (HTTP ${res.statusCode ?? "unknown"})`, true);
        }
        try { ws.terminate(); } catch {}
      });

      ws.on("error", (error: Error) => {
        clearTerminateTimer();
        release();
        if (!ended) {
          notifyClose(`Workerd sandbox connection error (${error.message || "unknown"})`, true);
        }
      });

      ws.on("close", (code: number, reasonBuf: Buffer) => {
        clearTerminateTimer();
        release();
        if (!ended) {
          const reasonText = reasonBuf.length ? reasonBuf.toString("utf8") : "";
          notifyClose(reasonText
            ? `Workerd sandbox connection closed (${code}: ${reasonText})`
            : `Workerd sandbox connection closed (${code})`, true);
        }
      });
    };

    const guest: Guest = {
      dispatched: false,
      send(message: WireMessage) {
        if (ended || closed) return;
        if (message.type === "request" && message.method === "execute") {
          executeRequestId = message.id;
        }
        if (!socket || socket.readyState === WebSocket.CONNECTING) {
          outbound.push(message);
          return;
        }
        if (socket.readyState !== WebSocket.OPEN) return;
        try {
          socket.send(JSON.stringify(message));
        } catch (error) {
          release();
          shutdownSocket(socket);
          notifyClose(`Workerd sandbox send failed (${errorText(error)})`, true);
        }
      },
      listen(onMessage, onClosed) {
        deliver = onMessage;
        onClose = onClosed;
        listened = true;
        if (earlyCloseReason !== undefined) {
          const reason = earlyCloseReason;
          earlyCloseReason = undefined;
          queueMicrotask(() => onClose(reason));
        }
      },
      end: () => {
        if (ended) return;
        ended = true;
        outbound.length = 0;
        if (started) {
          const ws = socket;
          release();
          if (ws) shutdownSocket(ws);
        } else {
          const idx = this.waiting.indexOf(entry);
          if (idx !== -1) this.waiting.splice(idx, 1);
        }
      },
    };

    const entry = {
      admit: () => {
        if (ended || this.poolClosed) return;
        (guest as { dispatched: boolean }).dispatched = true;
        start();
      },
      abort: (reason: string) => {
        if (ended) return;
        ended = true;
        outbound.length = 0;
        notifyClose(reason);
      },
    };

    if (this.poolClosed) {
      ended = true;
      notifyClose("Workerd executor closed");
      return guest;
    }
    if (this.running < this.max) entry.admit();
    else this.waiting.push(entry);
    return guest;
  }

  /** Abort all queued and in-flight guests cleanly (e.g. during graceful drain). */
  close(): void {
    this.poolClosed = true;
    for (const entry of this.waiting.splice(0)) entry.abort("Workerd executor closed");
    for (const abort of [...this.active]) abort("Workerd executor closed");
  }
}

/** HTTP admin and health client for the self-hosted `workerd` fleet. */
export class WorkerdClient {
  readonly url: string;
  readonly timeoutMs: number;
  private readonly authToken: string | undefined;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: WorkerdClientOptions) {
    parseBaseUrl(options.url);
    this.url = options.url;
    this.authToken = options.authToken?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_WORKERD_HTTP_TIMEOUT_MS;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error("Invalid workerd HTTP timeout");
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private async request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: { auth?: boolean; body?: unknown; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T> {
    const endpoint = httpEndpointUrl(this.url, path);
    const headers: Record<string, string> = {};
    if (options.auth && this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const timeout = options.timeoutMs ?? this.timeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeout);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const response = await this.fetchImpl(endpoint, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new WorkerdHttpError(response.status, text);
    }
    return await response.json() as T;
  }

  health(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<WorkerdHealth> {
    return this.request<WorkerdHealth>("GET", "/health", options);
  }

  ready(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<WorkerdReady> {
    return this.request<WorkerdReady>("GET", "/ready", options);
  }

  shardInfo(shardId: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<WorkerdShardInfo> {
    return this.request<WorkerdShardInfo>("GET", `/v1/shards/${encodeURIComponent(shardId)}`, { ...options, auth: true });
  }

  shardSql(
    shardId: string,
    statements: readonly WorkerdSqlStatement[],
    readOnly?: boolean,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<WorkerdSqlResponse> {
    return this.request<WorkerdSqlResponse>("POST", `/v1/shards/${encodeURIComponent(shardId)}/sql`, {
      ...options,
      auth: true,
      body: { statements, ...(readOnly !== undefined ? { readOnly } : {}) },
    });
  }

  wipeShard(shardId: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<WorkerdWipeResult> {
    return this.request<WorkerdWipeResult>("DELETE", `/v1/shards/${encodeURIComponent(shardId)}`, { ...options, auth: true });
  }
}

function parseEnvBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new Error(`${name} must be a boolean ("on"/"off", "true"/"false", "1"/"0"), not ${JSON.stringify(raw)}`);
}

function parseEnvBots(raw: string | undefined): Set<string> | "*" {
  const trimmed = raw?.trim();
  if (!trimmed) return new Set();
  if (trimmed === "*") return "*";
  const tokens = trimmed.split(",").map(part => part.trim()).filter(Boolean);
  if (tokens.includes("*")) return "*";
  return new Set(tokens);
}

/**
 * Parse workerd Phase 1 routing settings from environment variables.
 *
 * When `WORKERD_URL` is unset or empty, all feature flags default safely to OFF
 * so existing production behavior and tests remain completely unaffected.
 */
export function workerdSettings(env: NodeJS.ProcessEnv = process.env): WorkerdRoutingConfig {
  const url = env.WORKERD_URL?.trim() || undefined;
  const maxRaw = env.WORKERD_MAX_CONCURRENT?.trim();
  const max = maxRaw ? Number(maxRaw) : DEFAULT_WORKERD_MAX_CONCURRENT;
  if (!Number.isInteger(max) || max < 1) {
    throw new Error(`WORKERD_MAX_CONCURRENT must be a positive integer, not ${JSON.stringify(maxRaw)}`);
  }
  if (!url) {
    return {
      url: undefined,
      authToken: undefined,
      max,
      loadScript: false,
      previews: false,
      bots: new Set(),
    };
  }
  // Validate URL syntax when enabled.
  parseBaseUrl(url);
  return {
    url,
    authToken: env.WORKERD_AUTH_TOKEN?.trim() || undefined,
    max,
    loadScript: parseEnvBool(env, "WORKERD_EXEC_LOAD_SCRIPT", false),
    previews: parseEnvBool(env, "WORKERD_EXEC_PREVIEWS", false),
    bots: parseEnvBots(env.WORKERD_EXEC_BOTS),
  };
}

type WorkerdRoutingInput = {
  url?: string;
  pool?: CodeExecutor;
  loadScript?: boolean;
  previews?: boolean;
  bots?: ReadonlySet<string> | "*";
};

function isWorkerdEnabled(settings: WorkerdRoutingInput | undefined): settings is WorkerdRoutingInput {
  return Boolean(settings && (settings.pool || settings.url));
}

/** Whether live events for `botId` should execute on `workerd`. */
export function shouldUseWorkerdForBot(settings: WorkerdRoutingInput | undefined, botId: string): boolean {
  if (!isWorkerdEnabled(settings)) return false;
  if (settings.bots === "*") return true;
  return Boolean(settings.bots && settings.bots.has(botId));
}

/** Whether preview events for `botId` should execute on `workerd`. */
export function shouldUseWorkerdForPreview(settings: WorkerdRoutingInput | undefined, botId: string): boolean {
  if (!isWorkerdEnabled(settings)) return false;
  if (settings.previews === true) return true;
  return shouldUseWorkerdForBot(settings, botId);
}

/** Whether `loadScript` / `bundleBot` validation should execute on `workerd`. */
export function shouldUseWorkerdForLoadScript(settings: WorkerdRoutingInput | undefined): boolean {
  if (!isWorkerdEnabled(settings)) return false;
  return settings.loadScript === true;
}
