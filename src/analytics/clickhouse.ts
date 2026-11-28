import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;

export type ClickHouseParamValue = string | number | boolean | null | undefined;
export type ClickHouseParams = Record<string, ClickHouseParamValue>;

export interface ClickHouseConfig {
  /** Base HTTP URL of the ClickHouse server (e.g. http://clickhouse.camel-bots.internal:8123). */
  url: string;
  /** Target database name (default: "camel_bots"). */
  database?: string;
  /** HTTP authentication username sent via X-ClickHouse-User. */
  user?: string;
  /** HTTP authentication password sent via X-ClickHouse-Key. */
  password?: string;
  /** Default request timeout in milliseconds (default: 5000). */
  timeoutMs?: number;
  /** Compress POST bodies larger than this many bytes with gzip (default: 1024; 0 disables). */
  gzipThresholdBytes?: number;
  /** Custom fetch implementation for tests. */
  fetch?: typeof globalThis.fetch;
}

export class ClickHouseError extends Error {
  readonly status: number;
  readonly body: string;
  readonly code?: string;

  constructor(message: string, status: number, body: string, code?: string) {
    super(message);
    this.name = "ClickHouseError";
    this.status = status;
    this.body = body;
    if (code) this.code = code;
  }
}

/** Validate a SQL identifier (database or table name) before interpolating into ClickHouse queries. */
export function assertClickHouseIdentifier(name: string, label = "identifier"): string {
  if (!IDENTIFIER.test(name)) throw new Error(`Invalid ClickHouse ${label}: ${JSON.stringify(name)}`);
  return name;
}

/** Redact any embedded credentials in a ClickHouse URL before logging. */
export function safeClickHouseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return "[invalid clickhouse url]";
  }
}

/** Format a Date, epoch ms, or ISO string as UTC `YYYY-MM-DD HH:MM:SS.mmm` for ClickHouse DateTime64(3, 'UTC'). */
export function formatClickHouseTimestamp(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid timestamp for ClickHouse: ${String(value)}`);
  return date.toISOString().replace("T", " ").replace("Z", "");
}

/** Parse a ClickHouse UTC timestamp string (`YYYY-MM-DD HH:MM:SS[.mmm]` or ISO) into a Date. */
export function parseClickHouseTimestamp(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = trimmed.includes("T")
    ? (/[Zz]|[+-]\d{2}:?\d{2}$/.test(trimmed) ? trimmed : `${trimmed}Z`)
    : `${trimmed.replace(" ", "T")}Z`;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Format a string array for ClickHouse HTTP `Array(String)` query parameters (`param_<name>=['a','b']`). */
export function formatClickHouseStringArray(values: readonly string[]): string {
  return `[${values.map(v => `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`).join(",")}]`;
}

/** Read ClickHouse connection settings from environment variables; returns undefined when CLICKHOUSE_URL is unset. */
export function clickhouseConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ClickHouseConfig | undefined {
  const rawUrl = env.CLICKHOUSE_URL?.trim();
  if (!rawUrl) return undefined;
  const timeoutRaw = env.CLICKHOUSE_TIMEOUT_MS?.trim();
  const timeoutMs = timeoutRaw && /^\d+$/.test(timeoutRaw) ? Math.max(100, Number(timeoutRaw)) : undefined;
  return {
    url: rawUrl,
    database: env.CLICKHOUSE_DATABASE?.trim() || "camel_bots",
    user: env.CLICKHOUSE_USER?.trim() || "camel_bots",
    ...(env.CLICKHOUSE_PASSWORD !== undefined ? { password: env.CLICKHOUSE_PASSWORD } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/** Return true when CLICKHOUSE_READS is explicitly enabled ("true" or "1") AND CLICKHOUSE_URL is configured. */
export function clickhouseReadsEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.CLICKHOUSE_URL?.trim()) return false;
  const raw = env.CLICKHOUSE_READS?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

/** Read PG_BOT_EVENTS_RETENTION_DAYS from env; returns undefined (disabled) unless set to an integer >= 7. */
export function pgBotEventsRetentionDaysFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.PG_BOT_EVENTS_RETENTION_DAYS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const days = Number(raw);
  return Number.isSafeInteger(days) && days >= 7 ? days : undefined;
}

/**
 * Zero-dependency ClickHouse HTTP API client using Node's native `fetch` and `zlib`.
 * Supports gzip-compressed insert batches, typed JSONEachRow queries, parameterized queries, and bounded timeouts.
 */
export class ClickHouseClient {
  readonly url: string;
  readonly database: string;
  readonly user?: string;
  private readonly password?: string;
  readonly timeoutMs: number;
  readonly gzipThresholdBytes: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(config: ClickHouseConfig) {
    this.url = config.url.replace(/\/+$/, "");
    this.database = assertClickHouseIdentifier(config.database ?? "camel_bots", "database");
    this.user = config.user;
    this.password = config.password;
    this.timeoutMs = config.timeoutMs ?? 5_000;
    this.gzipThresholdBytes = config.gzipThresholdBytes ?? 1024;
    this.fetchImpl = config.fetch ?? globalThis.fetch;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const out: Record<string, string> = {
      "Accept-Encoding": "gzip",
      ...extra,
    };
    if (this.user) out["X-ClickHouse-User"] = this.user;
    if (this.password !== undefined) out["X-ClickHouse-Key"] = this.password;
    return out;
  }

  private buildUrl(options: { path?: string; query?: string; database?: string | null; params?: ClickHouseParams } = {}): string {
    const target = new URL(`${this.url}${options.path ?? "/"}`);
    if (options.database !== null) {
      target.searchParams.set("database", options.database ?? this.database);
    }
    if (options.query) {
      target.searchParams.set("query", options.query);
    }
    if (options.params) {
      for (const [key, value] of Object.entries(options.params)) {
        if (value === undefined) continue;
        target.searchParams.set(`param_${key}`, value === null ? "\\N" : String(value));
      }
    }
    return target.toString();
  }

  private async request(
    targetUrl: string,
    init: { method: "GET" | "POST"; body?: string | Uint8Array; headers?: Record<string, string>; timeoutMs?: number },
  ): Promise<Response> {
    const timeoutMs = init.timeoutMs ?? this.timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    const headers = this.headers(init.headers);
    let body: BodyInit | undefined;

    if (init.body !== undefined) {
      const raw = typeof init.body === "string" ? Buffer.from(init.body, "utf8") : Buffer.from(init.body);
      if (this.gzipThresholdBytes > 0 && raw.byteLength >= this.gzipThresholdBytes) {
        body = await gzipAsync(raw);
        headers["Content-Encoding"] = "gzip";
      } else {
        body = raw;
      }
    }

    const response = await this.fetchImpl(targetUrl, {
      method: init.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal,
    });

    if (!response.ok) {
      const text = (await response.text().catch(() => "")).trim();
      const chCode = response.headers.get("x-clickhouse-exception-code") ?? undefined;
      const snippet = text.length > 500 ? `${text.slice(0, 500)}…` : text;
      throw new ClickHouseError(
        `ClickHouse HTTP ${response.status}${chCode ? ` (code ${chCode})` : ""}: ${snippet || response.statusText}`,
        response.status,
        text,
        chCode,
      );
    }
    return response;
  }

  /** Lightweight liveness probe against `GET /ping`. Returns false on any error or timeout. */
  async ping(timeoutMs = Math.min(this.timeoutMs, 2_000)): Promise<boolean> {
    try {
      const response = await this.request(this.buildUrl({ path: "/ping", database: null }), {
        method: "GET",
        timeoutMs,
      });
      const text = (await response.text()).trim();
      return text === "Ok." || text.startsWith("Ok");
    } catch {
      return false;
    }
  }

  /** Execute a DDL or statement that returns no rows. Pass `database: null` for database-agnostic DDL. */
  async exec(sql: string, params?: ClickHouseParams, options?: { database?: string | null; timeoutMs?: number }): Promise<void> {
    const response = await this.request(this.buildUrl({ database: options?.database, params }), {
      method: "POST",
      body: sql,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    await response.arrayBuffer();
  }

  /** Execute a SELECT query and parse rows (defaults to `FORMAT JSONEachRow`; also supports explicit `FORMAT JSON`). */
  async query<T = Record<string, unknown>>(
    sql: string,
    params?: ClickHouseParams,
    options?: { database?: string | null; timeoutMs?: number },
  ): Promise<T[]> {
    const trimmed = sql.trim().replace(/;+$/, "");
    const hasFormat = /\bFORMAT\s+[A-Za-z0-9_]+\s*$/i.test(trimmed);
    const statement = hasFormat ? trimmed : `${trimmed} FORMAT JSONEachRow`;
    const isJsonObjectFormat = /\bFORMAT\s+JSON\s*$/i.test(statement);

    const response = await this.request(this.buildUrl({ database: options?.database, params }), {
      method: "POST",
      body: statement,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    const text = (await response.text()).trim();
    if (!text) return [];
    if (isJsonObjectFormat) {
      const parsed = JSON.parse(text) as { data?: T[] };
      return Array.isArray(parsed.data) ? parsed.data : [];
    }
    return text.split("\n").filter(Boolean).map(line => JSON.parse(line) as T);
  }

  /** Batch-insert rows into a ClickHouse table using `FORMAT JSONEachRow` (gzip-compressed when large). */
  async insert(
    table: string,
    rows: readonly Record<string, unknown>[],
    options?: { timeoutMs?: number },
  ): Promise<void> {
    if (!rows.length) return;
    const safeTable = assertClickHouseIdentifier(table, "table");
    const payload = `${rows.map(row => JSON.stringify(row)).join("\n")}\n`;
    const response = await this.request(
      this.buildUrl({ query: `INSERT INTO ${safeTable} FORMAT JSONEachRow` }),
      {
        method: "POST",
        body: payload,
        headers: { "Content-Type": "application/x-ndjson; charset=utf-8" },
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      },
    );
    await response.arrayBuffer();
  }
}
