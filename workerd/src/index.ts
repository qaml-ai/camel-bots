// Main Cloudflare workerd entrypoint for camel-bots Phase 1 runtime service.
//
// Routes:
// - GET  /health                   -> 200 { ok: true, runtime: "workerd-quickjs", version: "0.1.0" } (unauthenticated)
// - GET  /ready                    -> 200 { ready: true } (unauthenticated)
// - GET  /v1/exec                  -> WebSocket upgrade: stateless Worker isolate OR BotShardDO if ?shard=<id>
// - GET  /v1/shards/:shardId          -> BotShardDO metadata (databaseSizeBytes, maxDatabaseSizeBytes, alarmAt)
// - POST /v1/shards/:shardId/sql      -> BotShardDO direct SQL
// - POST /v1/shards/:shardId/migrate  -> BotShardDO append-only SHA-256 verified migrations
// - POST /v1/shards/:shardId/export   -> BotShardDO paginated logical export + deterministic SHA-256 checksums
// - POST /v1/shards/:shardId/import   -> BotShardDO idempotent chunked import (reset | append | finalize)
// - DELETE /v1/shards/:shardId        -> BotShardDO deleteAlarm() + deleteAll()

import { authorizeRequest, type WorkerdAuthEnv } from "./auth.ts";
import { BotShardDO, type BotShardEnv } from "./bot-shard-do.ts";
import { attachExecWebSocket } from "./quickjs-engine.ts";

export { authorizeRequest, BotShardDO };

export type Env = BotShardEnv & WorkerdAuthEnv;

const SHARD_RETRY_DELAYS_MS = [100, 250, 500, 1000] as const;

export interface DoErrorClassification {
  message: string;
  explicitRetryable: boolean;
  transient: boolean;
}

/**
 * Classify a Durable Object stub `fetch()` error thrown by workerd cluster routing.
 *
 * When a cluster peer is draining (`this node is draining`), restarting (`Connection refused`),
 * or handing off an actor (`handed off`), workerd rejects `stub.fetch()` with a disconnected
 * `Error: Network connection lost.` (setting `retryable = true` when the request never ran).
 * Catching these prevents unhandled rejections from dropping the HTTP response (ALB 502).
 */
export function classifyDoError(err: unknown): DoErrorClassification {
  const message = err instanceof Error ? err.message : String(err);
  const record = (typeof err === "object" && err !== null ? err : null) as {
    retryable?: unknown;
    overloaded?: unknown;
  } | null;
  const explicitRetryable = record?.retryable === true;
  const overloaded = record?.overloaded === true;
  const transient =
    explicitRetryable ||
    overloaded ||
    /network connection lost|this node is draining|connection refused|handed off|durable object reset|overloaded|disconnected/i.test(
      message,
    );
  return { message, explicitRetryable, transient };
}

function isIdempotentShardRequest(
  method: string,
  subpath: string | undefined,
  bodyBytes: ArrayBuffer | undefined,
): boolean {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "DELETE") return true;
  if (subpath === "export" || subpath === "migrate") return true;
  if (subpath === "sql" && bodyBytes && bodyBytes.byteLength > 0) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bodyBytes)) as {
        readOnly?: unknown;
        dryRun?: unknown;
      };
      if (parsed?.readOnly === true || parsed?.dryRun === true) return true;
    } catch {
      // Malformed JSON will fail validation in BotShardDO; no need to treat as idempotent.
    }
  }
  return false;
}

/**
 * Forward a request to `BotShardDO` with fresh stub re-resolution and bounded retry on transient
 * cluster handoff / peer-draining disconnects. Always returns an HTTP Response so workerd never
 * closes the connection with "the handler sent no response" (which causes ALB 502s).
 */
export async function fetchShardWithRetry(
  env: Env,
  shardId: string,
  request: Request,
  options: {
    subpath?: string;
    isWebSocket?: boolean;
    retryDelaysMs?: readonly number[];
  } = {},
): Promise<Response> {
  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && !options.isWebSocket;
  let bodyBytes: ArrayBuffer | undefined;
  if (hasBody) {
    try {
      bodyBytes = await request.arrayBuffer();
    } catch (err) {
      // No migration reached the shard. A broken request stream is a transport failure,
      // distinct from invalid JSON or SQL rejected by BotShardDO.
      if (options.subpath === "migrate") {
        return Response.json({ ok: false, error: "Failed to read migration request" }, { status: 503 });
      }
      const message = err instanceof Error ? err.message : String(err);
      return Response.json({ ok: false, error: `Failed to read request body: ${message}` }, { status: 400 });
    }
  }

  const idempotent = options.isWebSocket === true || isIdempotentShardRequest(method, options.subpath, bodyBytes);
  // Match isPreviewShard even for older clients that don't send the header.
  const migration = options.subpath === "migrate";
  const singleAttempt = migration && (request.headers.get("x-camel-no-replay") === "1" ||
    shardId.includes("--preview-") || shardId.startsWith("preview:"));
  const signal = migration ? request.signal : undefined;
  const delays = singleAttempt ? [] : options.retryDelaysMs ?? SHARD_RETRY_DELAYS_MS;
  const maxAttempts = delays.length + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      return Response.json({ ok: false, error: "Migration request cancelled", retryable: false }, { status: 503 });
    }
    // Hint Eastern North America (`enam`) for newly created BotShardDOs so bot SQLite/QuickJS
    // collocates near Discord's US-East Gateway/REST PoPs (ATL/IAD). Falls back to `getByName`
    // for minimal test doubles that only implement `getByName`.
    const shardNs = env.BOT_SHARD_DO as DurableObjectNamespace<BotShardDO> & {
      idFromName?: (name: string) => DurableObjectId;
      get?: (id: DurableObjectId, options?: { locationHint?: DurableObjectLocationHint }) => DurableObjectStub<BotShardDO>;
    };
    const stub = typeof shardNs.idFromName === "function" && typeof shardNs.get === "function"
      ? shardNs.get(shardNs.idFromName(shardId), { locationHint: "enam" })
      : env.BOT_SHARD_DO.getByName(shardId);
    const attemptReq = hasBody
      ? new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: bodyBytes,
          signal,
        })
      : attempt === 1
        ? request
        : new Request(request);

    try {
      return await stub.fetch(attemptReq);
    } catch (err) {
      const info = classifyDoError(err);
      const canRetry =
        attempt < maxAttempts && (info.explicitRetryable || (idempotent && info.transient));
      if (canRetry) {
        const delayMs = delays[attempt - 1]!;
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, migration ? Math.round(delayMs * (0.5 + Math.random() / 2)) : delayMs);
          signal?.addEventListener("abort", finish, { once: true });
        });
        continue;
      }

      console.error(
        JSON.stringify({
          type: "workerd_shard_fetch_error",
          shardId,
          method,
          subpath: options.subpath ?? (options.isWebSocket ? "exec" : "info"),
          attempt,
          transient: info.transient,
          retryable: info.explicitRetryable,
          error: info.message.slice(0, 200),
        }),
      );

      if (info.transient) {
        return Response.json(
          { ok: false, error: info.message, retryable: !singleAttempt && (info.explicitRetryable || idempotent) },
          { status: 503, headers: { "retry-after": "1" } },
        );
      }
      return Response.json({ ok: false, error: info.message }, { status: 500 });
    }
  }

  // Unreachable, satisfies TypeScript control-flow analysis.
  return Response.json({ ok: false, error: "Shard temporarily unavailable", retryable: true }, { status: 503 });
}

export interface BotEventAnalyticsInput {
  id?: number | string;
  bot: string;
  version?: number | null;
  kind: string;
  name?: string | null;
  guild?: string | null;
  channel?: string | null;
  user_id?: string | null;
  ok: boolean | number;
  reason?: string | null;
  wall_ms?: number;
  cpu_ms?: number | null;
  error?: string | null;
  node?: string | null;
  acted?: boolean | number | null;
  worked?: boolean | number | null;
  at?: string | number | null;
}

/** Exact match for Postgres USAGE_SQL / ClickHouse CLICKHOUSE_USAGE_EXPR. */
export function classifyBotEventUsage(ev: BotEventAnalyticsInput): string {
  const ok = ev.ok === true || ev.ok === 1;
  if (!ok) return "failed";
  if (ev.kind === "agent" || ev.kind === "tool") return "ai";
  const acted = ev.acted === null || ev.acted === undefined ? null : ev.acted === true || ev.acted === 1;
  const worked = ev.worked === null || ev.worked === undefined ? null : ev.worked === true || ev.worked === 1;
  if (ev.kind === "command" || ev.kind === "interaction" || acted === true) return "used";
  if (acted === false && worked === true) return "quiet";
  if (acted === null) return "untracked";
  return "heard";
}

/** Exact match for Postgres ERROR_KIND_SQL / ClickHouse CLICKHOUSE_ERROR_KIND_EXPR. */
export function classifyBotEventErrorKind(error: string | null | undefined): string {
  if (!error) return "";
  const firstLine = error.split("\n")[0] ?? "";
  return firstLine
    .replace(/[0-9a-fA-F]{8,}/g, "X")
    .replace(/[0-9]+/g, "N")
    .slice(0, 100);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Unauthenticated health & readiness probes (for ALB / container orchestration)
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        ok: true,
        runtime: "workerd-quickjs",
        version: "0.1.0",
      });
    }
    if (url.pathname === "/ready" && request.method === "GET") {
      return Response.json({ ready: true });
    }

    // All /v1/* endpoints require timing-safe Bearer auth (fails closed with 503 if WORKERD_AUTH_TOKEN is unset).
    if (url.pathname.startsWith("/v1/")) {
      const authError = await authorizeRequest(request, env);
      if (authError) return authError;
    }

    if (url.pathname === "/v1/info" && request.method === "GET") {
      return Response.json({
        ok: true,
        runtime: "workerd-quickjs",
        analyticsEngine: Boolean(env.BOT_EVENTS_AE),
        directWrites: env.WORKERD_DIRECT_WRITES === "1",
        dailyMaxRowsWritten: Number(env.WORKERD_DAILY_MAX_ROWS_WRITTEN ?? 0) || 0,
        dailyMaxRowsRead: Number(env.WORKERD_DAILY_MAX_ROWS_READ ?? 0) || 0,
        eventMaxRowsRead: Number(env.WORKERD_EVENT_MAX_ROWS_READ ?? 0) || 0,
      });
    }

    // 0. Workers Analytics Engine batch ingest: POST /v1/analytics/ingest
    if (url.pathname === "/v1/analytics/ingest" && request.method === "POST") {
      if (!env.BOT_EVENTS_AE) {
        return Response.json({ ok: false, error: "BOT_EVENTS_AE binding not configured" }, { status: 503 });
      }
      let body: { events?: unknown };
      try {
        body = (await request.json()) as { events?: unknown };
      } catch {
        return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
      }
      if (!Array.isArray(body?.events)) {
        return Response.json({ ok: false, error: "Expected { events: [...] }" }, { status: 400 });
      }
      // Cloudflare WAE enforces max 250 writeDataPoint() calls per Worker invocation.
      if (body.events.length > 250) {
        return Response.json({ ok: false, error: "At most 250 events per ingest batch" }, { status: 400 });
      }
      let accepted = 0;
      for (const raw of body.events) {
        if (!raw || typeof raw !== "object") continue;
        const ev = raw as BotEventAnalyticsInput;
        if (typeof ev.bot !== "string" || !ev.bot || typeof ev.kind !== "string") continue;
        const okNum = ev.ok === true || ev.ok === 1 ? 1 : 0;
        const actedNum = ev.acted === null || ev.acted === undefined ? -1 : ev.acted ? 1 : 0;
        const workedNum = ev.worked === null || ev.worked === undefined ? -1 : ev.worked ? 1 : 0;
        const atMs =
          typeof ev.at === "number"
            ? ev.at
            : typeof ev.at === "string"
              ? Date.parse(ev.at) || Date.now()
              : Date.now();
        env.BOT_EVENTS_AE.writeDataPoint({
          indexes: [ev.bot.slice(0, 96)],
          blobs: [
            ev.bot,                                              // blob1: bot
            ev.kind,                                             // blob2: kind
            classifyBotEventUsage(ev),                           // blob3: usage
            ev.reason ?? "",                                     // blob4: reason
            ev.user_id ?? "",                                    // blob5: user_id
            ev.channel ?? "",                                    // blob6: channel
            ev.guild ?? "",                                      // blob7: guild
            okNum === 0 ? classifyBotEventErrorKind(ev.error) : "", // blob8: error_kind
            ev.error ? ev.error.slice(0, 300) : "",              // blob9: error (clipped)
            ev.node ?? "",                                       // blob10: node
            ev.name ? ev.name.slice(0, 100) : "",                // blob11: name
            ev.id !== undefined && ev.id !== null ? String(ev.id) : "", // blob12: event_id
          ],
          doubles: [
            okNum,                                               // double1: ok
            Number.isFinite(ev.wall_ms) ? Number(ev.wall_ms) : 0, // double2: wall_ms
            ev.cpu_ms !== null && ev.cpu_ms !== undefined && Number.isFinite(ev.cpu_ms) ? Number(ev.cpu_ms) : -1, // double3: cpu_ms
            actedNum,                                            // double4: acted
            workedNum,                                           // double5: worked
            typeof ev.version === "number" && Number.isFinite(ev.version) ? ev.version : 0, // double6: version
            atMs,                                                // double7: at_ms
          ],
        });
        accepted++;
      }
      return Response.json({ ok: true, accepted });
    }

    // 1. WebSocket execution: GET /v1/exec
    if (url.pathname === "/v1/exec") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return Response.json({ ok: false, error: "Expected WebSocket upgrade" }, { status: 426 });
      }
      const shardId = url.searchParams.get("shard");
      if (shardId) {
        return fetchShardWithRetry(env, shardId, request, { isWebSocket: true });
      }

      // Stateless Worker mode: zero Durable Object overhead (ideal for loadScript & Phase 1 proxy exec)
      const memParam = Number(url.searchParams.get("memoryLimitBytes") ?? "");
      const memoryLimitBytes =
        Number.isFinite(memParam) && memParam > 0 ? Math.floor(memParam) : undefined;
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      attachExecWebSocket(server, { memoryLimitBytes });
      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Shard management: /v1/shards/:shardId[/sql|/migrate|/export|/import]
    const shardMatch = url.pathname.match(/^\/v1\/shards\/([^/]+)(?:\/(sql|migrate|export|import))?$/);
    if (shardMatch) {
      let shardId: string;
      try {
        shardId = decodeURIComponent(shardMatch[1]!);
      } catch {
        return Response.json({ ok: false, error: "Invalid shard ID encoding" }, { status: 400 });
      }
      return fetchShardWithRetry(env, shardId, request, { subpath: shardMatch[2] });
    }

    return Response.json({ ok: false, error: "Not found", path: url.pathname }, { status: 404 });
  },
};
