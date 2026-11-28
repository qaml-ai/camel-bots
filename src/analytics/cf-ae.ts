import type { BotEventRowInput } from "./sink.ts";
import { parseClickHouseTimestamp } from "./clickhouse.ts";

const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const MAX_INGEST_BATCH = 200; // Cloudflare WAE allows at most 250 writeDataPoint() calls per Worker invocation.

export interface CfAnalyticsConfig {
  /** Worker ingest endpoint URL (e.g. https://camel-bots-workerd.<subdomain>.workers.dev/v1/analytics/ingest). */
  ingestUrl?: string;
  /** Bearer token for the Worker ingest endpoint (matches WORKERD_AUTH_TOKEN on the Cloudflare Worker). */
  ingestToken?: string;
  /** Cloudflare account ID for the Workers Analytics Engine SQL API. */
  accountId?: string;
  /** Cloudflare API token with Account Analytics Read permission for the SQL API. */
  apiToken?: string;
  /** Workers Analytics Engine dataset name (default: "camel_bots_events"). */
  dataset?: string;
  /** HTTP timeout in milliseconds (default: 8000). */
  timeoutMs?: number;
  /** Custom fetch implementation for tests. */
  fetch?: typeof globalThis.fetch;
}

export class CfAnalyticsError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(message: string, status: number, body: string) {
    super(message);
    this.name = "CfAnalyticsError";
    this.status = status;
    this.body = body;
  }
}

export function assertCfDatasetName(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`Invalid Cloudflare Analytics Engine dataset: ${JSON.stringify(name)}`);
  }
  return name;
}

/** Escape a string literal for Cloudflare Workers Analytics Engine SQL (single-quoted). */
export function cfSqlString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Format a list of strings as a parenthesized SQL IN list: ('a','b'). */
export function cfSqlInList(values: readonly string[]): string {
  return `(${values.map(cfSqlString).join(",")})`;
}

/** Format a Date as a UTC ISO timestamp literal for WAE SQL: toDateTime('YYYY-MM-DD HH:MM:SS'). */
export function cfSqlDateTime(date: Date): string {
  const s = date.toISOString().slice(0, 19).replace("T", " ");
  return `toDateTime('${s}')`;
}

/** Read Cloudflare Workers Analytics Engine configuration from environment variables. */
export function cfAnalyticsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CfAnalyticsConfig | undefined {
  const ingestUrl = env.CF_ANALYTICS_INGEST_URL?.trim() || undefined;
  const ingestToken = env.CF_ANALYTICS_INGEST_TOKEN?.trim() || env.WORKERD_AUTH_TOKEN?.trim() || undefined;
  const accountId = env.CF_ANALYTICS_ACCOUNT_ID?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim() || undefined;
  const apiToken = env.CF_ANALYTICS_API_TOKEN?.trim() || undefined;
  const dataset = env.CF_ANALYTICS_DATASET?.trim() || "camel_bots_events";
  const timeoutRaw = env.CF_ANALYTICS_TIMEOUT_MS?.trim();
  const timeoutMs = timeoutRaw && /^\d+$/.test(timeoutRaw) ? Math.max(500, Number(timeoutRaw)) : undefined;
  if (!ingestUrl && !(accountId && apiToken)) return undefined;
  return {
    ...(ingestUrl ? { ingestUrl } : {}),
    ...(ingestToken ? { ingestToken } : {}),
    ...(accountId ? { accountId } : {}),
    ...(apiToken ? { apiToken } : {}),
    dataset,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/** Return true when CF_ANALYTICS_READS is explicitly enabled ("true" or "1") and SQL API credentials exist. */
export function cfAnalyticsReadsEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const cfg = cfAnalyticsConfigFromEnv(env);
  if (!cfg?.accountId || !cfg?.apiToken) return false;
  const raw = env.CF_ANALYTICS_READS?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

/**
 * Client for Cloudflare Workers Analytics Engine:
 * - Writes `bot_events` batches via the Worker `/v1/analytics/ingest` binding endpoint
 * - Reads aggregated OLAP metrics via the Cloudflare Analytics Engine HTTP SQL API
 */
export class CfAnalyticsClient {
  readonly ingestUrl: string | undefined;
  readonly accountId: string | undefined;
  readonly dataset: string;
  readonly timeoutMs: number;
  private readonly ingestToken: string | undefined;
  private readonly apiToken: string | undefined;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(config: CfAnalyticsConfig) {
    this.ingestUrl = config.ingestUrl?.replace(/\/$/, "");
    this.ingestToken = config.ingestToken;
    this.accountId = config.accountId;
    this.apiToken = config.apiToken;
    this.dataset = assertCfDatasetName(config.dataset ?? "camel_bots_events");
    this.timeoutMs = Math.max(500, config.timeoutMs ?? 8_000);
    this.fetchImpl = config.fetch ?? globalThis.fetch;
  }

  get canWrite(): boolean {
    return Boolean(this.ingestUrl);
  }

  get canRead(): boolean {
    return Boolean(this.accountId && this.apiToken);
  }

  /** Ingest bot event rows in chunks of <= 200 (under WAE's 250 writeDataPoint/invocation limit). */
  async ingestBotEvents(rows: readonly BotEventRowInput[]): Promise<number> {
    if (!this.ingestUrl || rows.length === 0) return 0;
    let totalAccepted = 0;
    for (let i = 0; i < rows.length; i += MAX_INGEST_BATCH) {
      const slice = rows.slice(i, i + MAX_INGEST_BATCH);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref?.();
      try {
        const res = await this.fetchImpl(this.ingestUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(this.ingestToken ? { authorization: `Bearer ${this.ingestToken}` } : {}),
          },
          body: JSON.stringify({ events: slice }),
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new CfAnalyticsError(
            `Cloudflare WAE ingest failed (${res.status}): ${text.slice(0, 200)}`,
            res.status,
            text,
          );
        }
        const body = (await res.json().catch(() => ({}))) as { accepted?: number };
        totalAccepted += typeof body.accepted === "number" ? body.accepted : slice.length;
      } finally {
        clearTimeout(timer);
      }
    }
    return totalAccepted;
  }

  /** Execute a read-only SQL query against Cloudflare Workers Analytics Engine SQL API. */
  async query<T = Record<string, unknown>>(sql: string): Promise<T[]> {
    if (!this.accountId || !this.apiToken) {
      throw new Error("Cloudflare Analytics Engine SQL API credentials are not configured");
    }
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.accountId)}/analytics_engine/sql`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiToken}`,
          "content-type": "text/plain; charset=utf-8",
        },
        body: sql,
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new CfAnalyticsError(
          `Cloudflare WAE SQL failed (${res.status}): ${text.slice(0, 300)}`,
          res.status,
          text,
        );
      }
      const parsed = JSON.parse(text) as { data?: T[] };
      return Array.isArray(parsed.data) ? parsed.data : [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** Parse WAE DateTime string (`YYYY-MM-DD HH:MM:SS`) into a UTC Date. */
  static parseTimestamp(value: string | null | undefined): Date | null {
    return parseClickHouseTimestamp(value);
  }
}
