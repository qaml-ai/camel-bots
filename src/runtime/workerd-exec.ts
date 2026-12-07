import { WebSocket, type RawData } from "ws";
import type { CodeExecutor, Guest } from "./codemode.ts";
import { errorText, type WireMessage } from "./rpc.ts";
import { applyExecScope, defaultExecScope } from "./cf-workerd-client.ts";
import { reportCapsObserved, type CapReportContext } from "../storage/cap-observed.ts";

export const DEFAULT_WORKERD_MAX_CONCURRENT = 128;
export const DEFAULT_WORKERD_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_WORKERD_HTTP_TIMEOUT_MS = 45_000;
export const DEFAULT_WORKERD_WS_CONNECT_ATTEMPTS = 4;
export const DEFAULT_WORKERD_WS_RETRY_BASE_MS = 250;
export const DEFAULT_WORKERD_WS_ABRUPT_CLOSE_RETRIES = 2;
export const DEFAULT_WORKERD_HTTP_MAX_ATTEMPTS = 5;
export const DEFAULT_WORKERD_HTTP_RETRY_BASE_MS = 200;

/** Execution settings for `/v1/exec` and the host that receives its result. */
export interface WorkerdScopeOptions {
  shard?: string;
  nativeSql?: boolean;
  readOnly?: boolean;
  /** Optional delivery id recorded atomically into `_camel_deliveries` on nativeSql commit. */
  delivery?: string;
  maxDailyRowsWritten?: number;
  maxDailyRowsRead?: number;
  maxEventRowsRead?: number;
  maxStorageBytes?: number;
  enforceCaps?: boolean;
  /** Whether the storage cap blocks, when it differs from enforceCaps. */
  enforceStorage?: boolean;
  capacityLabel?: string;
  /** Host-only reporting context. A server-specific shard reports against its owning bot. */
  capReport?: CapReportContext;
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
  /** Maximum WebSocket connect attempts on transient 502/503/504 or pre-open socket errors (default: 4). */
  maxConnectAttempts?: number;
  /** Base exponential backoff delay in ms between WebSocket connect retries (default: 250). */
  connectRetryBaseMs?: number;
  /** Maximum retries on post-open abrupt 1006 close before any guest RPC or output event has been received (default: 2). */
  maxAbruptCloseRetries?: number;
}

/** Parsed environment configuration for the self-hosted `workerd` runtime. */
export interface WorkerdSettings {
  url: string | undefined;
  authToken: string | undefined;
  max: number;
}

export interface WorkerdClientOptions {
  url: string;
  authToken?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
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
  kind?: "exec" | "query" | "batch";
}

export interface WorkerdSqlResponse {
  results?: Array<{
    rows?: Record<string, unknown>[];
    changes?: number;
    lastInsertRowid?: number | string | null;
  }>;
  databaseSizeBytes?: number;
  [key: string]: unknown;
}

export interface WorkerdWipeResult {
  ok: boolean;
  wiped: boolean;
}

export interface WorkerdMigrateResult {
  ok: boolean;
  shardId: string;
  applied: number;
  total: number;
  databaseSizeBytes: number;
}

export interface WorkerdShardSchema {
  tables: Array<{ name: string; sql: string }>;
  indexes: Array<{ name: string; tableName: string; sql: string }>;
  triggers: Array<{ name: string; tableName: string; sql: string }>;
  views: Array<{ name: string; sql: string }>;
  sequences: Array<{ name: string; seq: number }>;
}

export interface WorkerdExportCursor {
  tableIndex: number;
  afterRowid?: number;
  offset?: number;
}

export interface WorkerdExportChunk {
  table: string;
  columns: string[];
  rows: unknown[][];
}

export interface WorkerdShardStats {
  tables: Record<string, { rowCount: number; sha256: string }>;
  totalRows: number;
  schemaSha256: string;
  databaseSizeBytes: number;
}

export interface WorkerdExportRequest {
  cursor?: WorkerdExportCursor | null;
  maxRowsPerPage?: number;
  maxBytesPerPage?: number;
  includeSchema?: boolean;
  includeChecksums?: boolean;
  statsOnly?: boolean;
}

export interface WorkerdExportResponse {
  ok: boolean;
  shardId: string;
  schema?: WorkerdShardSchema;
  chunks: WorkerdExportChunk[];
  nextCursor: WorkerdExportCursor | null;
  done: boolean;
  stats?: WorkerdShardStats;
}

export type WorkerdImportRequest =
  | {
      mode: "reset";
      schema: Pick<WorkerdShardSchema, "tables">;
      maxStorageBytes?: number;
    }
  | {
      mode: "append";
      chunks: WorkerdExportChunk[];
      replace?: boolean;
      maxStorageBytes?: number;
    }
  | {
      mode: "finalize";
      schema?: Partial<Pick<WorkerdShardSchema, "indexes" | "triggers" | "views" | "sequences">>;
      maxStorageBytes?: number;
    };

export interface WorkerdImportResponse {
  ok: boolean;
  shardId: string;
  mode: "reset" | "append" | "finalize";
  tablesCreated?: number;
  rowsInserted?: number;
  databaseSizeBytes?: number;
  stats?: WorkerdShardStats;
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
  applyExecScope(url, scope);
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
 * Enforces a concurrency cap (`max`) and FIFO wait queue (`guest.dispatched` stays `false` while queued)
 * so `executeCode`'s queue/wall-clock timeout semantics behave consistently.
 */
export class WorkerdExec implements CodeExecutor {
  readonly url: string;
  readonly max: number;
  readonly connectTimeoutMs: number;
  readonly maxConnectAttempts: number;
  readonly connectRetryBaseMs: number;
  readonly maxAbruptCloseRetries: number;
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
    this.maxConnectAttempts = options.maxConnectAttempts ?? DEFAULT_WORKERD_WS_CONNECT_ATTEMPTS;
    this.connectRetryBaseMs = options.connectRetryBaseMs ?? DEFAULT_WORKERD_WS_RETRY_BASE_MS;
    this.maxAbruptCloseRetries = options.maxAbruptCloseRetries ?? DEFAULT_WORKERD_WS_ABRUPT_CLOSE_RETRIES;
    if (!Number.isInteger(this.max) || this.max < 1) {
      throw new Error("Invalid workerd concurrency limit");
    }
    if (!Number.isInteger(this.connectTimeoutMs) || this.connectTimeoutMs < 1) {
      throw new Error("Invalid workerd connect timeout");
    }
    if (!Number.isInteger(this.maxConnectAttempts) || this.maxConnectAttempts < 1) {
      throw new Error("Invalid workerd maxConnectAttempts");
    }
    if (!Number.isFinite(this.connectRetryBaseMs) || this.connectRetryBaseMs < 0) {
      throw new Error("Invalid workerd connectRetryBaseMs");
    }
    if (!Number.isInteger(this.maxAbruptCloseRetries) || this.maxAbruptCloseRetries < 0) {
      throw new Error("Invalid workerd maxAbruptCloseRetries");
    }
    this.defaultScope = defaultExecScope(options);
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

  /** Return a `WorkerdClient` targeting this executor's workerd service. */
  async client(): Promise<WorkerdClient> {
    return new WorkerdClient({
      url: this.url,
      ...(this.authToken ? { authToken: this.authToken } : {}),
    });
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
    let everOpened = false;
    let connectAttempt = 0;
    let abruptCloseRetries = 0;
    let receivedGuestActivity = false;
    let initialExecute: WireMessage | undefined;
    let terminateTimer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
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

    const clearRetryTimer = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const isRetryableUpgradeStatus = (status: number | undefined): boolean =>
      status === 502 || status === 503 || status === 504;

    const isRetryableConnectError = (error: Error): boolean => {
      const code = (error as { code?: unknown }).code;
      if (
        code === "ECONNRESET" ||
        code === "ECONNREFUSED" ||
        code === "EPIPE" ||
        code === "ETIMEDOUT" ||
        code === "EHOSTUNREACH" ||
        code === "ENETUNREACH"
      ) {
        return true;
      }
      return /socket hang up|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|Opening handshake has timed out|Unexpected server response: 50[234]/i.test(
        error.message || "",
      );
    };

    const notifyClose = (reason: string, isError = false) => {
      if (closed) return;
      closed = true;
      clearRetryTimer();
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
      clearRetryTimer();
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
      clearRetryTimer();
      outbound.length = 0;
      const ws = socket;
      socket = undefined;
      release();
      if (ws) shutdownSocket(ws);
      notifyClose(reason);
    };

    const wsUrl = execWebSocketUrl(this.url, scope);
    const headers: Record<string, string> = {};
    if (this.authToken) headers.Authorization = `Bearer ${this.authToken}`;

    const connectSocket = () => {
      if (ended || closed || this.poolClosed) return;
      connectAttempt++;

      let ws: WebSocket;
      try {
        ws = socket = new WebSocket(wsUrl, { headers, handshakeTimeout: this.connectTimeoutMs });
      } catch (error) {
        release();
        notifyClose(`Workerd sandbox connection could not start (${errorText(error)})`, true);
        return;
      }

      let retryingThisSocket = false;
      const schedulePreOpenRetry = (): boolean => {
        if (everOpened || ended || closed || this.poolClosed || connectAttempt >= this.maxConnectAttempts) {
          return false;
        }
        retryingThisSocket = true;
        if (socket === ws) socket = undefined;
        try { ws.terminate(); } catch {}
        const delayMs = Math.min(2_000, Math.round(this.connectRetryBaseMs * 2 ** (connectAttempt - 1)));
        clearRetryTimer();
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          connectSocket();
        }, delayMs);
        retryTimer.unref?.();
        return true;
      };

      const schedulePostOpenRetry = (reason: string): boolean => {
        // Safe to replay ONLY when zero guest messages (host tool RPCs, streamed output events, or responses)
        // have been received yet — guarantees zero duplicate Discord sends, AI calls, or external side effects.
        if (
          !everOpened
          || receivedGuestActivity
          || initialExecute === undefined
          || ended
          || closed
          || this.poolClosed
          || abruptCloseRetries >= this.maxAbruptCloseRetries
        ) {
          return false;
        }
        abruptCloseRetries++;
        retryingThisSocket = true;
        everOpened = false;
        connectAttempt = 0;
        if (socket === ws) socket = undefined;
        try { ws.terminate(); } catch {}
        if (!outbound.includes(initialExecute)) {
          outbound.unshift(initialExecute);
        }
        const ms = startPerf !== undefined ? Math.round(performance.now() - startPerf) : 0;
        console.warn(JSON.stringify({
          type: "workerd_exec_retry",
          attempt: abruptCloseRetries,
          ms,
          shard: scope.shard ?? null,
          reason: reason.slice(0, 120),
        }));
        const delayMs = Math.min(2_000, Math.round(this.connectRetryBaseMs * 2 ** (abruptCloseRetries - 1)));
        clearRetryTimer();
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          connectSocket();
        }, delayMs);
        retryTimer.unref?.();
        return true;
      };

      ws.on("open", () => {
        if (retryingThisSocket) {
          shutdownSocket(ws);
          return;
        }
        everOpened = true;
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
        if (retryingThisSocket || ended || closed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawDataToString(data));
        } catch {
          release();
          shutdownSocket(ws);
          notifyClose("Workerd sandbox sent invalid JSON", true);
          return;
        }
        receivedGuestActivity = true;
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
          const msgObj = parsed as Record<string, unknown>;
          const res = msgObj.result;
          const resObj = res && typeof res === "object" ? (res as Record<string, unknown>) : undefined;
          const sqlStatsRaw = resObj?.sqlStats;
          const sqlStats = sqlStatsRaw && typeof sqlStatsRaw === "object"
            ? (sqlStatsRaw as Record<string, unknown>)
            : undefined;
          reportCapsObserved(scope.shard, resObj?.capsObserved ?? msgObj.capsObserved, resObj?.warningObserved ?? msgObj.warningObserved, scope.capReport);
          const cpuMs = typeof resObj?.cpuMs === "number" ? resObj.cpuMs : undefined;
          const dbBytes = typeof resObj?.databaseSizeBytes === "number" ? resObj.databaseSizeBytes : undefined;
          console.log(JSON.stringify({
            type: "workerd_exec_done",
            ms,
            connectMs,
            shard: scope.shard ?? null,
            ...(cpuMs !== undefined ? { cpuMs } : {}),
            ...(dbBytes !== undefined ? { dbBytes } : {}),
            ...(sqlStats
              ? {
                  sqlStmts: typeof sqlStats.stmts === "number" ? sqlStats.stmts : 0,
                  sqlRowsRead: typeof sqlStats.rowsRead === "number" ? sqlStats.rowsRead : 0,
                  sqlRowsWritten: typeof sqlStats.rowsWritten === "number" ? sqlStats.rowsWritten : 0,
                  sqlDryRowsWritten: typeof sqlStats.dryRowsWritten === "number" ? sqlStats.dryRowsWritten : 0,
                  sqlDeliveryRowsWritten: typeof sqlStats.deliveryRowsWritten === "number" ? sqlStats.deliveryRowsWritten : 0,
                }
              : {}),
          }));
        }
        deliver(parsed);
      });

      ws.on("unexpected-response", (_req, res) => {
        res.resume();
        clearTerminateTimer();
        if (retryingThisSocket) return;
        if (isRetryableUpgradeStatus(res.statusCode) && schedulePreOpenRetry()) {
          return;
        }
        release();
        if (!ended) {
          notifyClose(`Workerd sandbox rejected WebSocket upgrade (HTTP ${res.statusCode ?? "unknown"})`, true);
        }
        try { ws.terminate(); } catch {}
      });

      ws.on("error", (error: Error) => {
        clearTerminateTimer();
        if (retryingThisSocket) return;
        if (!everOpened && isRetryableConnectError(error) && schedulePreOpenRetry()) {
          return;
        }
        if (everOpened && isRetryableConnectError(error) && schedulePostOpenRetry(`error: ${error.message || "unknown"}`)) {
          return;
        }
        release();
        if (!ended) {
          notifyClose(`Workerd sandbox connection error (${error.message || "unknown"})`, true);
        }
      });

      ws.on("close", (code: number, reasonBuf: Buffer) => {
        clearTerminateTimer();
        if (retryingThisSocket) return;
        if (code === 1006 && schedulePostOpenRetry("close 1006")) {
          return;
        }
        release();
        if (!ended) {
          const reasonText = reasonBuf.length ? reasonBuf.toString("utf8") : "";
          notifyClose(reasonText
            ? `Workerd sandbox connection closed (${code}: ${reasonText})`
            : `Workerd sandbox connection closed (${code})`, true);
        }
      });
    };

    const start = () => {
      started = true;
      startPerf = performance.now();
      this.running++;
      this.active.add(abortActive);
      connectSocket();
    };

    const guest: Guest = {
      dispatched: false,
      send(message: WireMessage) {
        if (ended || closed) return;
        if (message.type === "request" && message.method === "execute") {
          executeRequestId = message.id;
          initialExecute = message;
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
  readonly maxAttempts: number;
  readonly retryBaseMs: number;
  private readonly authToken: string | undefined;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: WorkerdClientOptions) {
    parseBaseUrl(options.url);
    this.url = options.url;
    this.authToken = options.authToken?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_WORKERD_HTTP_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_WORKERD_HTTP_MAX_ATTEMPTS;
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_WORKERD_HTTP_RETRY_BASE_MS;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error("Invalid workerd HTTP timeout");
    }
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1) {
      throw new Error("Invalid workerd HTTP maxAttempts");
    }
    if (!Number.isFinite(this.retryBaseMs) || this.retryBaseMs < 0) {
      throw new Error("Invalid workerd HTTP retryBaseMs");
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
    const maxAttempts = this.maxAttempts;
    const waitBackoff = async (attempt: number) => {
      const delayMs = Math.min(1_500, Math.round(this.retryBaseMs * 2 ** (attempt - 1)));
      if (delayMs <= 0) return;
      await new Promise<void>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(options.signal.reason ?? new Error("Aborted"));
          return;
        }
        const timer = setTimeout(() => {
          options.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(options.signal?.reason ?? new Error("Aborted"));
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
    };
    for (let attempt = 1; ; attempt++) {
      const timeoutSignal = AbortSignal.timeout(timeout);
      const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
      try {
        const response = await this.fetchImpl(endpoint, {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          signal,
        });
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          if ((response.status === 502 || response.status === 503 || response.status === 504) && attempt < maxAttempts) {
            await waitBackoff(attempt);
            continue;
          }
          throw new WorkerdHttpError(response.status, text);
        }
        return await response.json() as T;
      } catch (err) {
        if (err instanceof WorkerdHttpError || options.signal?.aborted || attempt >= maxAttempts) {
          throw err;
        }
        if ((err as { name?: string })?.name === "TimeoutError" || (err as { name?: string })?.name === "AbortError") {
          throw err;
        }
        await waitBackoff(attempt);
      }
    }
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
    options?: { trusted?: boolean; dryRun?: boolean; maxStorageBytes?: number; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<WorkerdSqlResponse> {
    const { trusted, dryRun, maxStorageBytes, ...reqOpts } = options ?? {};
    return this.request<WorkerdSqlResponse>("POST", `/v1/shards/${encodeURIComponent(shardId)}/sql`, {
      ...reqOpts,
      auth: true,
      body: {
        statements,
        ...(readOnly !== undefined ? { readOnly } : {}),
        ...(trusted !== undefined ? { trusted } : {}),
        ...(dryRun !== undefined ? { dryRun } : {}),
        ...(maxStorageBytes !== undefined ? { maxStorageBytes } : {}),
      },
    });
  }

  wipeShard(shardId: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<WorkerdWipeResult> {
    return this.request<WorkerdWipeResult>("DELETE", `/v1/shards/${encodeURIComponent(shardId)}`, { ...options, auth: true });
  }

  shardMigrate(
    shardId: string,
    sqls: readonly string[],
    options?: { maxStorageBytes?: number; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<WorkerdMigrateResult> {
    const { maxStorageBytes, ...reqOpts } = options ?? {};
    return this.request<WorkerdMigrateResult>("POST", `/v1/shards/${encodeURIComponent(shardId)}/migrate`, {
      ...reqOpts,
      auth: true,
      body: {
        sqls: [...sqls],
        ...(maxStorageBytes !== undefined ? { maxStorageBytes } : {}),
      },
    });
  }

  shardExport(
    shardId: string,
    request: WorkerdExportRequest = {},
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<WorkerdExportResponse> {
    return this.request<WorkerdExportResponse>("POST", `/v1/shards/${encodeURIComponent(shardId)}/export`, {
      ...options,
      auth: true,
      body: request,
    });
  }

  shardImport(
    shardId: string,
    request: WorkerdImportRequest,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<WorkerdImportResponse> {
    return this.request<WorkerdImportResponse>("POST", `/v1/shards/${encodeURIComponent(shardId)}/import`, {
      timeoutMs: 120_000,
      ...options,
      auth: true,
      body: request,
    });
  }
}

/** Parse a comma-separated shard/bot routing list (`*` matches all shards). */
export function parseWorkerdShardRoutes(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

/** Return true if `shardId` (or its base bot ID) is selected by `routes`. */
export function matchesWorkerdShardRoute(shardId: string | undefined, routes: ReadonlySet<string>): boolean {
  if (routes.size === 0) return false;
  if (routes.has("*")) return true;
  if (!shardId) return false;
  if (routes.has(shardId)) return true;
  let botId = shardId;
  if (botId.startsWith("preview:")) {
    botId = botId.slice("preview:".length).split(":")[0] ?? botId;
  }
  const dashIdx = botId.indexOf("--");
  if (dashIdx > 0) botId = botId.slice(0, dashIdx);
  return routes.has(botId);
}

/**
 * `WorkerdClient` proxy that routes per-shard calls matching `routes` to `secondary` (e.g. Cloudflare DOs)
 * while leaving all other shards on `primary` (e.g. self-hosted workerd).
 */
export function createRoutedWorkerdClient(
  primary: WorkerdClient,
  secondary: WorkerdClient,
  routes: ReadonlySet<string>,
): WorkerdClient {
  const SHARD_METHODS = new Set(["shardInfo", "shardSql", "wipeShard", "shardMigrate", "shardExport", "shardImport"]);
  return new Proxy(primary, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && SHARD_METHODS.has(prop)) {
        return (shardId: string, ...rest: unknown[]) => {
          const chosen = matchesWorkerdShardRoute(shardId, routes) ? secondary : target;
          return (chosen as unknown as Record<string, (...args: unknown[]) => unknown>)[prop]!(shardId, ...rest);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

/**
 * `CodeExecutor` wrapper that routes canary (or `*` all) shards to a secondary `WorkerdExec` (e.g. Cloudflare DOs)
 * while keeping remaining shards on `primary`.
 */
export class RoutedWorkerdExec implements CodeExecutor {
  readonly primary: WorkerdExec;
  readonly secondary: WorkerdExec;
  readonly routes: ReadonlySet<string>;

  constructor(primary: WorkerdExec, secondary: WorkerdExec, routes: ReadonlySet<string>) {
    this.primary = primary;
    this.secondary = secondary;
    this.routes = routes;
  }

  get running(): number {
    return this.primary.running + this.secondary.running;
  }

  get queued(): number {
    return this.primary.queued + this.secondary.queued;
  }

  open(): Guest {
    return this.routes.has("*") ? this.secondary.open() : this.primary.open();
  }

  scoped(options: WorkerdScopeOptions): CodeExecutor {
    const target = matchesWorkerdShardRoute(options.shard, this.routes) ? this.secondary : this.primary;
    return target.scoped(options);
  }

  async client(): Promise<WorkerdClient> {
    const [p, s] = await Promise.all([this.primary.client(), this.secondary.client()]);
    return createRoutedWorkerdClient(p, s, this.routes);
  }

  close(): void {
    this.primary.close();
    this.secondary.close();
  }
}

/**
 * Parse `workerd` settings from environment variables
 * (`WORKERD_URL`, `WORKERD_AUTH_TOKEN`, `WORKERD_MAX_CONCURRENT`).
 */
export function workerdSettings(env: NodeJS.ProcessEnv = process.env): WorkerdSettings {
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
    };
  }
  // Validate URL syntax when set.
  parseBaseUrl(url);
  return {
    url,
    authToken: env.WORKERD_AUTH_TOKEN?.trim() || undefined,
    max,
  };
}
