import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { tooMany } from "../../src/api/http.ts";
import { PUBLIC_REQUEST_LIMITS, type PublicLimitKind, type PublicRequestLimiter } from "../../src/api/public-limits.ts";
import { limitHit } from "../../src/ops/limit-hits.ts";

/** The SQLite subset this object uses; structural so the same SQL runs in Node's SQLite tests. */
export interface PublicRateLimitSql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: Array<string | number>): { toArray(): T[] };
}
export interface PublicRateLimitState { storage: { sql: PublicRateLimitSql } }
export interface PublicRateLimitEnv { INTERNAL_SECRET?: string }
export interface PublicRateLimitNamespaceLike {
  idFromName(name: string): { toString(): string };
  get(id: { toString(): string }): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
}

const MINUTE_MS = 60_000;
export const PUBLIC_RATE_LIMIT_TIMEOUT_MS = 2_000;
function unavailable(kind: PublicLimitKind | "unknown", reason: "missing_binding" | "missing_secret" | "invalid_kind" | "request_failed" | "invalid_response" | "unexpected_status"): void {
  // An unavailable abuse-control service must not stop sign-in. Fixed fields only: no identity, secret or error text.
  try { console.warn(JSON.stringify({ type: "public_rate_limit_unavailable", kind, outcome: "allowed", reason })); } catch { /* logging cannot prevent the request */ }
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
});
const knownKind = (kind: unknown): kind is PublicLimitKind => typeof kind === "string" && Object.hasOwn(PUBLIC_REQUEST_LIMITS, kind);

function authorized(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  return timingSafeEqual(createHash("sha256").update(provided).digest(), createHash("sha256").update(expected).digest());
}

/**
 * One object per (limiter kind, hashed identity). Each accepted request commits one SQLite increment before its
 * response. A single UPSERT reserves the slot, so concurrent isolates cannot borrow the same last slot. No counter
 * lives in memory and no raw IP or Activity instance is sent to the object or written to its storage.
 */
export class PublicRateLimitDO {
  readonly #sql: PublicRateLimitSql;
  readonly #env: PublicRateLimitEnv;
  readonly #now: () => number;

  constructor(ctx: PublicRateLimitState, env: PublicRateLimitEnv, now: () => number = Date.now) {
    this.#sql = ctx.storage.sql;
    this.#env = env;
    this.#now = now;
    // Synchronous initialization finishes before a request can run; no external I/O or await splits the operation.
    this.#sql.exec(`CREATE TABLE IF NOT EXISTS public_rate_limit (
      id INTEGER PRIMARY KEY CHECK (id = 1), kind TEXT NOT NULL, minute INTEGER NOT NULL, count INTEGER NOT NULL
    )`);
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.#env.INTERNAL_SECRET) return json({ error: "rate_limit_unavailable" }, 503);
    if (!authorized(request.headers.get("x-internal-secret"), this.#env.INTERNAL_SECRET)) return json({ error: "forbidden" }, 403);
    if (request.method !== "POST" || new URL(request.url).pathname !== "/take") return json({ error: "not_found" }, 404);
    const body = await request.json().catch(() => null) as { kind?: unknown } | null;
    if (!knownKind(body?.kind)) return json({ error: "invalid_limit" }, 400);
    const kind = body.kind, rule = PUBLIC_REQUEST_LIMITS[kind], now = this.#now(), minute = Math.floor(now / MINUTE_MS);
    try {
      const [taken] = this.#sql.exec<{ count: number }>(`INSERT INTO public_rate_limit (id, kind, minute, count) VALUES (1, ?, ?, 1)
        ON CONFLICT (id) DO UPDATE SET minute = excluded.minute,
          count = CASE WHEN minute = excluded.minute THEN count + 1 ELSE 1 END
        WHERE kind = excluded.kind AND (minute < excluded.minute OR (minute = excluded.minute AND count < ?))
        RETURNING count`, kind, minute, rule.perMinute).toArray();
      if (taken) return json({ allowed: true });
      const [held] = this.#sql.exec<{ kind: string; minute: number }>("SELECT kind, minute FROM public_rate_limit WHERE id = 1").toArray();
      // A different kind cannot reinterpret an existing object's window using a larger cap.
      if (!held || held.kind !== kind) return json({ error: "invalid_limit" }, 400);
      const retryAfter = Math.max(1, Math.ceil(((held.minute + 1) * MINUTE_MS - now) / 1000));
      return json({ allowed: false, retryAfter }, 429, { "retry-after": String(retryAfter) });
    } catch {
      // Tell the caller that metering is unavailable; it allows the request and records a structured warning.
      return json({ error: "rate_limit_unavailable" }, 503);
    }
  }
}

/**
 * Each request may create this client afresh: identity routing and the durable row hold the whole limit. Only a
 * confirmed quota refusal blocks the request; an unavailable limiter logs a warning and allows sign-in to continue.
 */
export function createPublicRequestLimiter(
  namespace: PublicRateLimitNamespaceLike | undefined,
  options: { secret?: string; timeoutMs?: number } = {},
): PublicRequestLimiter {
  return {
    async take(kind, key) {
      if (!knownKind(kind)) { unavailable("unknown", "invalid_kind"); return; }
      if (!namespace) { unavailable(kind, "missing_binding"); return; }
      if (!options.secret) { unavailable(kind, "missing_secret"); return; }
      let response: Response;
      let body: { allowed?: unknown; retryAfter?: unknown };
      try {
        const identity = createHmac("sha256", options.secret).update(JSON.stringify([kind, key])).digest("hex");
        const stub = namespace.get(namespace.idFromName(`public-rate-limit:v1:${kind}:${identity}`));
        response = await stub.fetch("https://public-rate-limit/take", {
          method: "POST", headers: { "content-type": "application/json", "x-internal-secret": options.secret },
          body: JSON.stringify({ kind }), signal: AbortSignal.timeout(options.timeoutMs ?? PUBLIC_RATE_LIMIT_TIMEOUT_MS),
        });
      } catch { unavailable(kind, "request_failed"); return; }
      if (response.status !== 200 && response.status !== 429) { unavailable(kind, "unexpected_status"); return; }
      try { body = await response.json(); } catch { unavailable(kind, "invalid_response"); return; }
      if (response.status === 200 && body?.allowed === true) return;
      if (response.status === 429 && body?.allowed === false && typeof body.retryAfter === "number" && Number.isSafeInteger(body.retryAfter) && body.retryAfter > 0) {
        const rule = PUBLIC_REQUEST_LIMITS[kind];
        limitHit(kind, null, null, rule.perMinute);
        throw tooMany(rule.code, rule.message, body.retryAfter);
      }
      unavailable(kind, "invalid_response");
    },
  };
}
