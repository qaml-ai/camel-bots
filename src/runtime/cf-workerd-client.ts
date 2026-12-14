import type { CodeExecutor, Guest } from "./codemode.ts";
import type { WireMessage } from "./rpc.ts";
import { reportCapsObserved, type CapObservation } from "../storage/cap-observed.ts";
import type {
  WorkerdExportRequest,
  WorkerdExportResponse,
  WorkerdHealth,
  WorkerdImportRequest,
  WorkerdImportResponse,
  WorkerdMigrateResult,
  WorkerdReady,
  WorkerdScopeOptions,
  WorkerdShardInfo,
  WorkerdSqlResponse,
  WorkerdSqlStatement,
  WorkerdWipeResult,
} from "./workerd-exec.ts";

export const DEFAULT_CF_WORKERD_BASE_URL = "https://workerd.internal";
export const DEFAULT_CF_WORKERD_MAX_CONCURRENT = 128;
export const DEFAULT_CF_WORKERD_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_CF_WORKERD_HTTP_TIMEOUT_MS = 45_000;
export const DEFAULT_CF_WORKERD_WS_CONNECT_ATTEMPTS = 4;
export const DEFAULT_CF_WORKERD_WS_RETRY_BASE_MS = 250;
export const DEFAULT_CF_WORKERD_WS_ABRUPT_CLOSE_RETRIES = 2;
export const DEFAULT_CF_WORKERD_HTTP_MAX_ATTEMPTS = 5;
export const DEFAULT_CF_WORKERD_HTTP_RETRY_BASE_MS = 200;

/** Structural interface matching a Cloudflare Workers Service Binding (`Fetcher`). */
export interface ServiceBindingFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** Structural interface matching both Cloudflare Workers `WebSocket` and standard WHATWG `WebSocket`. */
export interface CfWebSocketLike {
  readonly readyState?: number;
  accept?(): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: (event: unknown) => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code?: number; reason?: string }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

/** Cloudflare Workers `Response` carrying an accepted client `webSocket` after a 101 upgrade. */
interface CfWebSocketResponse extends Response {
  readonly webSocket?: CfWebSocketLike | null;
}

export interface CfWorkerdClientOptions {
  /** Cloudflare Workers Service Binding (`env.WORKERD`) for zero-hop Worker-to-Worker RPC. */
  fetcher?: ServiceBindingFetcher;
  /** Base URL of the workerd service (optional when `fetcher` is provided; defaults to `https://workerd.internal`). */
  baseUrl?: string;
  /** Alias for `baseUrl` matching `WorkerdClientOptions`. */
  url?: string;
  /** Optional Bearer token sent in `Authorization: Bearer <token>` on `/v1/*` requests and WebSocket upgrades. */
  authToken?: string;
  /** Default HTTP request timeout in milliseconds (default: 45_000). */
  timeoutMs?: number;
  /** Maximum HTTP request attempts on transient 502/503/504 or network errors (default: 5). */
  maxAttempts?: number;
  /** Base exponential backoff delay in ms between HTTP retries (default: 200). */
  retryBaseMs?: number;
  /** Custom `fetch` implementation when not using a Service Binding `fetcher`. */
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** WebSocket transport override for `open()` / `exec()` (default: `"auto"`). */
  transport?: "auto" | "fetch" | "websocket";
  /** Optional per-request sink for observe-only SQLite cap crossings reported by BotShardDO (`capsObserved`). */
  onCapObserved?: (bot: string, observation: CapObservation) => void;
}

export interface CfWorkerdExecOptions extends WorkerdScopeOptions {
  /** Cloudflare Workers Service Binding (`env.WORKERD`). */
  fetcher?: ServiceBindingFetcher;
  /** Base URL of the workerd service (optional when `fetcher` is provided; defaults to `https://workerd.internal`). */
  baseUrl?: string;
  /** Alias for `baseUrl` matching `WorkerdExecOptions`. */
  url?: string;
  /** Optional Bearer token sent in `Authorization: Bearer <token>`. */
  authToken?: string;
  /** Custom `fetch` implementation when not using a Service Binding `fetcher`. */
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /**
   * WebSocket transport mode:
   * - `"fetch"`: Cloudflare Workers `fetch(url, { headers: { Upgrade: "websocket" } })` (`response.webSocket.accept()`).
   * - `"websocket"`: standard global `WebSocket`.
   * - `"auto"` (default): uses `"fetch"` when `fetcher`/`fetch` is provided or running in Cloudflare Workers, else global `WebSocket`.
   */
  transport?: "auto" | "fetch" | "websocket";
  /** Maximum concurrent executions across this executor and its scoped views (default: 128). */
  max?: number;
  /** WebSocket upgrade handshake timeout in milliseconds (default: 10_000). */
  connectTimeoutMs?: number;
  /** Maximum WebSocket connect attempts on transient 502/503/504 or pre-open errors (default: 4). */
  maxConnectAttempts?: number;
  /** Base exponential backoff delay in ms between WebSocket connect retries (default: 250). */
  connectRetryBaseMs?: number;
  /** Maximum retries on post-open abrupt 1006 close before any guest activity (default: 2). */
  maxAbruptCloseRetries?: number;
  /** Optional per-request sink for observe-only SQLite cap crossings reported by BotShardDO (`capsObserved`). */
  onCapObserved?: (bot: string, observation: CapObservation) => void;
}

export class CfWorkerdHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message?: string) {
    super(message ?? `Workerd request failed with HTTP ${status}${body ? `: ${body.slice(0, 300)}` : ""}`);
    this.name = "WorkerdHttpError";
    this.status = status;
    this.body = body;
  }
}

const TEXT_DECODER = new TextDecoder();

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

function isCloudflareWorkersRuntime(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: unknown } }).navigator;
  if (nav?.userAgent === "Cloudflare-Workers") return true;
  return typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair === "function";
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

function resolveBaseUrl(options: { fetcher?: ServiceBindingFetcher; baseUrl?: string; url?: string }): string {
  const raw = (options.baseUrl ?? options.url)?.trim();
  if (raw) {
    parseBaseUrl(raw);
    return raw;
  }
  if (options.fetcher) {
    return DEFAULT_CF_WORKERD_BASE_URL;
  }
  throw new Error("CfWorkerdClient requires either a Service Binding `fetcher` or `baseUrl`");
}

function resolveFetchFn(options: {
  fetcher?: ServiceBindingFetcher;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  if (options.fetcher) {
    return (input, init) => options.fetcher!.fetch(input, init);
  }
  if (options.fetch) {
    return options.fetch;
  }
  return (input, init) => globalThis.fetch(input, init);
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

/** Keep connection options and credentials out of execution scopes. */
export function defaultExecScope(options: WorkerdScopeOptions): WorkerdScopeOptions {
  const { shard, nativeSql, readOnly, delivery, maxDailyRowsWritten, maxDailyRowsRead, maxEventRowsRead,
    maxStorageBytes, enforceCaps, enforceStorage, capacityLabel, capReport } = options;
  return { shard, nativeSql, readOnly, delivery, maxDailyRowsWritten, maxDailyRowsRead, maxEventRowsRead,
    maxStorageBytes, enforceCaps, ...(enforceStorage !== undefined ? { enforceStorage } : {}), capacityLabel, capReport };
}

/** Both transports send the same request parameters. capReport stays with the client. */
export function applyExecScope(url: URL, scope?: WorkerdScopeOptions): void {
  if (scope?.shard) url.searchParams.set("shard", scope.shard);
  if (scope?.nativeSql) url.searchParams.set("nativeSql", "1");
  if (scope?.readOnly) url.searchParams.set("readOnly", "1");
  if (scope?.delivery) url.searchParams.set("delivery", scope.delivery);
  for (const key of ["maxDailyRowsWritten", "maxDailyRowsRead", "maxEventRowsRead", "maxStorageBytes"] as const) {
    if (scope?.[key] !== undefined) url.searchParams.set(key, String(scope[key]));
  }
  if (scope?.enforceCaps !== undefined) url.searchParams.set("enforceCaps", scope.enforceCaps ? "1" : "0");
  if (scope?.enforceStorage !== undefined) url.searchParams.set("enforceStorage", scope.enforceStorage ? "1" : "0");
  if (scope?.capacityLabel) url.searchParams.set("capacityLabel", scope.capacityLabel);
}

function execHttpUrl(baseUrl: string, scope?: WorkerdScopeOptions): string {
  const url = parseBaseUrl(baseUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  else if (url.protocol === "wss:") url.protocol = "https:";
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}/v1/exec`;
  url.search = "";
  url.hash = "";
  applyExecScope(url, scope);
  return url.toString();
}

function execWsUrl(baseUrl: string, scope?: WorkerdScopeOptions): string {
  const url = new URL(execHttpUrl(baseUrl, scope));
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  return url.toString();
}

function wsMessageDataToString(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return TEXT_DECODER.decode(data);
  if (ArrayBuffer.isView(data)) {
    return TEXT_DECODER.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return String(data);
}

function isRetryableStatus(status: number | undefined): boolean {
  return status === 502 || status === 503 || status === 504;
}

// A DO reset can surface through the migration transaction's catch (400) or
// the shard router (500). Only replay the checksum-verified migration list.
// Ordinary SQL writes may already have committed when the response was lost.
function isMigrationInterruption(status: number, body: string): boolean {
  if (status !== 400 && status !== 500) return false;
  try {
    const { ok, error } = JSON.parse(body);
    if (ok !== false || typeof error !== "string") return false;
    if (status === 400) return /^Durable Object reset because its code was updated\b/.test(error);
    return /^internal error; reference\b/i.test(error) ||
      /^Internal error\b.*Durable Object storage\b.*\breset\b/.test(error);
  } catch {
    return false;
  }
}

function isRetryableConnectError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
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
  const msg = errorText(error);
  return /socket hang up|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|network connection lost|timed out|Unexpected server response: 50[234]/i.test(msg);
}

/**
 * Zero-`ws`, Cloudflare Service-Binding-capable `CodeExecutor` talking to `workerd` over `/v1/exec`.
 *
 * Uses Cloudflare Workers `fetch(url, { headers: { Upgrade: "websocket", ... } })` (`response.webSocket.accept()`)
 * when backed by a Service Binding, custom `fetch`, or running in Cloudflare Workers, and falls back to
 * standard global `WebSocket` elsewhere.
 */
export class CfWorkerdExec implements CodeExecutor {
  readonly url: string;
  readonly max: number;
  readonly connectTimeoutMs: number;
  readonly maxConnectAttempts: number;
  readonly connectRetryBaseMs: number;
  readonly maxAbruptCloseRetries: number;
  running = 0;

  private readonly fetcher?: ServiceBindingFetcher;
  private readonly customFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  private readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  private readonly authToken: string | undefined;
  private readonly transport: "fetch" | "websocket";
  private readonly onCapObserved?: (bot: string, observation: CapObservation) => void;
  private readonly defaultScope: WorkerdScopeOptions;
  private readonly waiting: Array<{ admit: () => void; abort: (reason: string) => void }> = [];
  private readonly active = new Set<(reason: string) => void>();
  private poolClosed = false;

  constructor(options: CfWorkerdExecOptions) {
    this.url = resolveBaseUrl(options);
    this.fetcher = options.fetcher;
    this.customFetch = options.fetch;
    this.fetchImpl = resolveFetchFn(options);
    this.authToken = options.authToken?.trim() || undefined;
    this.onCapObserved = options.onCapObserved;
    this.max = options.max ?? DEFAULT_CF_WORKERD_MAX_CONCURRENT;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CF_WORKERD_CONNECT_TIMEOUT_MS;
    this.maxConnectAttempts = options.maxConnectAttempts ?? DEFAULT_CF_WORKERD_WS_CONNECT_ATTEMPTS;
    this.connectRetryBaseMs = options.connectRetryBaseMs ?? DEFAULT_CF_WORKERD_WS_RETRY_BASE_MS;
    this.maxAbruptCloseRetries = options.maxAbruptCloseRetries ?? DEFAULT_CF_WORKERD_WS_ABRUPT_CLOSE_RETRIES;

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

    const mode = options.transport ?? "auto";
    if (mode === "fetch" || mode === "websocket") {
      this.transport = mode;
    } else if (options.fetcher || options.fetch || isCloudflareWorkersRuntime()) {
      this.transport = "fetch";
    } else if (typeof globalThis.WebSocket === "function") {
      this.transport = "websocket";
    } else {
      this.transport = "fetch";
    }

    this.defaultScope = defaultExecScope(options);
  }

  /** Number of executions currently waiting for a concurrency slot. */
  get queued(): number {
    return this.waiting.length;
  }

  /** Return a `CodeExecutor` view sharing this executor's pool with per-execution shard query params. */
  scoped(options: WorkerdScopeOptions): CodeExecutor {
    const merged: WorkerdScopeOptions = {
      ...this.defaultScope,
      ...options,
    };
    return {
      open: () => this.openWithScope(merged),
    };
  }

  /** Open a new interactive execution guest using optional per-call shard scope overrides. */
  exec(scope?: WorkerdScopeOptions): Guest {
    return scope
      ? this.openWithScope({ ...this.defaultScope, ...scope })
      : this.openWithScope(this.defaultScope);
  }

  /** Return a `CfWorkerdClient` sharing this executor's Service Binding / base URL / auth token. */
  async client(): Promise<CfWorkerdClient> {
    return new CfWorkerdClient({
      ...(this.fetcher ? { fetcher: this.fetcher } : {}),
      ...(this.customFetch ? { fetch: this.customFetch } : {}),
      baseUrl: this.url,
      ...(this.authToken ? { authToken: this.authToken } : {}),
      transport: this.transport,
    });
  }

  open(): Guest {
    return this.openWithScope(this.defaultScope);
  }

  private openWithScope(scope: WorkerdScopeOptions): Guest {
    let socket: CfWebSocketLike | undefined;
    let socketOpen = false;
    let connectAbort: AbortController | undefined;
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
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let startPerf: number | undefined;
    let connectMs: number | null = null;
    let executeRequestId: string | undefined;
    let logged = false;

    const clearRetryTimer = () => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const clearConnectTimer = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };

    const notifyClose = (reason: string, isError = false) => {
      if (closed) return;
      closed = true;
      clearRetryTimer();
      clearConnectTimer();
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

    const shutdownSocket = (ws: CfWebSocketLike | undefined) => {
      socketOpen = false;
      if (!ws) return;
      try {
        ws.close(1000);
      } catch {
        // Socket may already be closed or closing.
      }
    };

    const release = () => {
      if (released || !started) return;
      released = true;
      clearRetryTimer();
      clearConnectTimer();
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
      clearConnectTimer();
      outbound.length = 0;
      const ac = connectAbort;
      connectAbort = undefined;
      if (ac) {
        try { ac.abort(); } catch {}
      }
      const ws = socket;
      socket = undefined;
      release();
      shutdownSocket(ws);
      notifyClose(reason);
    };

    const httpUrl = execHttpUrl(this.url, scope);
    const wsUrl = execWsUrl(this.url, scope);

    const connectSocket = () => {
      if (ended || closed || this.poolClosed) return;
      connectAttempt++;

      let retryingThisAttempt = false;

      const schedulePreOpenRetry = (): boolean => {
        if (everOpened || ended || closed || this.poolClosed || connectAttempt >= this.maxConnectAttempts) {
          return false;
        }
        retryingThisAttempt = true;
        clearConnectTimer();
        const ws = socket;
        socket = undefined;
        shutdownSocket(ws);
        const delayMs = Math.min(2_000, Math.round(this.connectRetryBaseMs * 2 ** (connectAttempt - 1)));
        clearRetryTimer();
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          connectSocket();
        }, delayMs);
        unrefTimer(retryTimer);
        return true;
      };

      const schedulePostOpenRetry = (reason: string): boolean => {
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
        retryingThisAttempt = true;
        everOpened = false;
        connectAttempt = 0;
        const ws = socket;
        socket = undefined;
        shutdownSocket(ws);
        if (!outbound.includes(initialExecute)) {
          outbound.unshift(initialExecute);
        }
        const delayMs = Math.min(2_000, Math.round(this.connectRetryBaseMs * 2 ** (abruptCloseRetries - 1)));
        clearRetryTimer();
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          connectSocket();
        }, delayMs);
        unrefTimer(retryTimer);
        return true;
      };

      const flushOutbound = (ws: CfWebSocketLike) => {
        if (retryingThisAttempt || ended || closed) {
          shutdownSocket(ws);
          return;
        }
        socketOpen = true;
        everOpened = true;
        if (startPerf !== undefined) {
          connectMs = Math.round(performance.now() - startPerf);
        }
        for (const message of outbound.splice(0)) {
          if (!socketOpen || socket !== ws) break;
          try {
            ws.send(JSON.stringify(message));
          } catch (error) {
            release();
            shutdownSocket(ws);
            notifyClose(`Workerd sandbox send failed (${errorText(error)})`, true);
            return;
          }
        }
      };

      const attachListeners = (ws: CfWebSocketLike) => {
        ws.addEventListener("message", (event) => {
          if (retryingThisAttempt || ended || closed) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(wsMessageDataToString(event.data));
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
            reportCapsObserved(scope.shard, resObj?.capsObserved ?? msgObj.capsObserved, resObj?.warningObserved ?? msgObj.warningObserved, scope.capReport, this.onCapObserved);
            const cpuMs = typeof resObj?.cpuMs === "number" ? resObj.cpuMs : undefined;
            const dbBytes = typeof resObj?.databaseSizeBytes === "number" ? resObj.databaseSizeBytes : undefined;
            if (ms >= 1500 || (cpuMs !== undefined && cpuMs >= 250)) {
              console.log(JSON.stringify({
                type: "workerd_exec_done",
                ms,
                connectMs,
                shard: scope.shard ?? null,
                ...(cpuMs !== undefined ? { cpuMs } : {}),
                ...(dbBytes !== undefined ? { dbBytes } : {}),
              }));
            }
          }
          deliver(parsed);
        });

        ws.addEventListener("error", (event) => {
          clearConnectTimer();
          if (retryingThisAttempt) return;
          const err = (event as { error?: unknown; message?: unknown } | null)?.error
            ?? (event as { message?: unknown } | null)?.message
            ?? "WebSocket error";
          if (!everOpened && isRetryableConnectError(err) && schedulePreOpenRetry()) {
            return;
          }
          if (everOpened && isRetryableConnectError(err) && schedulePostOpenRetry(`error: ${errorText(err)}`)) {
            return;
          }
          socketOpen = false;
          release();
          if (!ended) {
            notifyClose(`Workerd sandbox connection error (${errorText(err)})`, true);
          }
        });

        ws.addEventListener("close", (event) => {
          clearConnectTimer();
          socketOpen = false;
          if (retryingThisAttempt) return;
          const code = typeof event?.code === "number" ? event.code : 1006;
          if (code === 1006 && schedulePostOpenRetry("close 1006")) {
            return;
          }
          release();
          if (!ended) {
            const reasonText = typeof event?.reason === "string" ? event.reason : "";
            notifyClose(
              reasonText
                ? `Workerd sandbox connection closed (${code}: ${reasonText})`
                : `Workerd sandbox connection closed (${code})`,
              true,
            );
          }
        });
      };

      if (this.transport === "fetch") {
        const headers: Record<string, string> = {
          Upgrade: "websocket",
          Connection: "Upgrade",
        };
        if (this.authToken) {
          headers.Authorization = `Bearer ${this.authToken}`;
        }

        const ac = new AbortController();
        connectAbort = ac;
        clearConnectTimer();
        connectTimer = setTimeout(() => {
          connectTimer = undefined;
          ac.abort(new Error("WebSocket upgrade timed out"));
        }, this.connectTimeoutMs);
        unrefTimer(connectTimer);

        void this.fetchImpl(httpUrl, {
          method: "GET",
          headers,
          signal: ac.signal,
        }).then(
          (response) => {
            clearConnectTimer();
            if (connectAbort === ac) connectAbort = undefined;
            if (retryingThisAttempt || ended || closed) {
              const maybeWs = (response as CfWebSocketResponse).webSocket;
              if (maybeWs) {
                try { maybeWs.accept?.(); } catch {}
                shutdownSocket(maybeWs);
              }
              return;
            }
            const cfWs = (response as CfWebSocketResponse).webSocket;
            if (!cfWs) {
              if (isRetryableStatus(response.status) && schedulePreOpenRetry()) {
                return;
              }
              release();
              notifyClose(
                `Workerd sandbox rejected WebSocket upgrade (HTTP ${response.status})`,
                true,
              );
              return;
            }
            socket = cfWs;
            attachListeners(cfWs);
            try {
              cfWs.accept?.();
            } catch (error) {
              release();
              shutdownSocket(cfWs);
              notifyClose(`Workerd sandbox WebSocket accept failed (${errorText(error)})`, true);
              return;
            }
            flushOutbound(cfWs);
          },
          (error) => {
            clearConnectTimer();
            if (connectAbort === ac) connectAbort = undefined;
            if (retryingThisAttempt || ended || closed) return;
            if (isRetryableConnectError(error) && schedulePreOpenRetry()) {
              return;
            }
            release();
            notifyClose(`Workerd sandbox connection error (${errorText(error)})`, true);
          },
        );
        return;
      }

      // Standard global WebSocket transport (zero `ws` npm package).
      let ws: CfWebSocketLike;
      try {
        const GlobalWs = globalThis.WebSocket as unknown as new (url: string) => CfWebSocketLike;
        if (typeof GlobalWs !== "function") {
          throw new Error("Global WebSocket is not available in this runtime");
        }
        ws = socket = new GlobalWs(wsUrl);
      } catch (error) {
        release();
        notifyClose(`Workerd sandbox connection could not start (${errorText(error)})`, true);
        return;
      }

      clearConnectTimer();
      connectTimer = setTimeout(() => {
        connectTimer = undefined;
        if (everOpened || retryingThisAttempt || ended || closed) return;
        if (schedulePreOpenRetry()) return;
        release();
        shutdownSocket(ws);
        notifyClose("Workerd sandbox connection error (WebSocket handshake timed out)", true);
      }, this.connectTimeoutMs);
      unrefTimer(connectTimer);

      attachListeners(ws);
      ws.addEventListener("open", () => {
        clearConnectTimer();
        flushOutbound(ws);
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
        if (!socket || !socketOpen) {
          outbound.push(message);
          return;
        }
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
        const ac = connectAbort;
        connectAbort = undefined;
        if (ac) {
          try { ac.abort(); } catch {}
        }
        if (started) {
          const ws = socket;
          socket = undefined;
          release();
          shutdownSocket(ws);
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

  /** Abort all queued and in-flight guests cleanly. */
  close(): void {
    this.poolClosed = true;
    for (const entry of this.waiting.splice(0)) entry.abort("Workerd executor closed");
    for (const abort of [...this.active]) abort("Workerd executor closed");
  }
}

/**
 * Zero-`ws`, Service-Binding-capable HTTP & WebSocket client for the Cloudflare `workerd` runtime.
 *
 * Accepts either a Cloudflare Workers Service Binding (`fetcher`) or standard `fetch` + `baseUrl` + `authToken`.
 */
export class CfWorkerdClient implements CodeExecutor {
  readonly url: string;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly retryBaseMs: number;
  private readonly fetcher?: ServiceBindingFetcher;
  private readonly customFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  private readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  private readonly authToken: string | undefined;
  private readonly transport?: "auto" | "fetch" | "websocket";
  private readonly onCapObserved?: (bot: string, observation: CapObservation) => void;
  private execPool?: CfWorkerdExec;

  constructor(options: CfWorkerdClientOptions) {
    this.url = resolveBaseUrl(options);
    this.fetcher = options.fetcher;
    this.customFetch = options.fetch;
    this.fetchImpl = resolveFetchFn(options);
    this.authToken = options.authToken?.trim() || undefined;
    this.transport = options.transport;
    this.onCapObserved = options.onCapObserved;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CF_WORKERD_HTTP_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_CF_WORKERD_HTTP_MAX_ATTEMPTS;
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_CF_WORKERD_HTTP_RETRY_BASE_MS;

    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error("Invalid workerd HTTP timeout");
    }
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1) {
      throw new Error("Invalid workerd HTTP maxAttempts");
    }
    if (!Number.isFinite(this.retryBaseMs) || this.retryBaseMs < 0) {
      throw new Error("Invalid workerd HTTP retryBaseMs");
    }
  }

  private getExecPool(): CfWorkerdExec {
    if (!this.execPool) {
      this.execPool = new CfWorkerdExec({
        ...(this.fetcher ? { fetcher: this.fetcher } : {}),
        ...(this.customFetch ? { fetch: this.customFetch } : {}),
        baseUrl: this.url,
        ...(this.authToken ? { authToken: this.authToken } : {}),
        ...(this.transport ? { transport: this.transport } : {}),
        ...(this.onCapObserved ? { onCapObserved: this.onCapObserved } : {}),
      });
    }
    return this.execPool;
  }

  /** Open an interactive WebSocket execution guest (`CodeExecutor.open`). */
  open(scope?: WorkerdScopeOptions): Guest {
    return this.getExecPool().exec(scope);
  }

  /** Open an interactive WebSocket execution guest with optional shard scope options. */
  exec(scope?: WorkerdScopeOptions): Guest {
    return this.getExecPool().exec(scope);
  }

  /** Return a scoped `CodeExecutor` sharing this client's underlying `CfWorkerdExec` pool. */
  scoped(options: WorkerdScopeOptions): CodeExecutor {
    return this.getExecPool().scoped(options);
  }

  /** Close any active/queued WebSocket execution guests opened through this client. */
  close(): void {
    this.execPool?.close();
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
        // Not unref'd: the request waits on it. With nothing else to keep Node running (a script, a test), an unref'd
        // timer let the process end mid-retry with the request never settled.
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
          if (attempt < maxAttempts && (isRetryableStatus(response.status) ||
              (method === "POST" && path.endsWith("/migrate") && isMigrationInterruption(response.status, text)))) {
            await waitBackoff(attempt);
            continue;
          }
          throw new CfWorkerdHttpError(response.status, text);
        }
        return await response.json() as T;
      } catch (err) {
        if (err instanceof CfWorkerdHttpError || options.signal?.aborted || attempt >= maxAttempts) {
          throw err;
        }
        const errName = (err as { name?: string } | null)?.name;
        if (errName === "TimeoutError" || errName === "AbortError") {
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

  /** Alias for `wipeShard` (`DELETE /v1/shards/:shardId`). */
  shardDelete(shardId: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<WorkerdWipeResult> {
    return this.wipeShard(shardId, options);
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
