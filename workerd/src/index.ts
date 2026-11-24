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
// - POST /v1/render-svg            -> Sanitized @resvg/resvg-wasm SVG -> PNG rendering
// - POST /v1/encode-png            -> Zero-dep CompressionStream("deflate") RGBA -> PNG encoding

import { BotShardDO, base64ToBytes, bytesToBase64, type BotShardEnv } from "./bot-shard-do.ts";
import { attachExecWebSocket } from "./quickjs-engine.ts";
import { encodePng } from "./png.ts";
import { renderSvg } from "./svg.ts";

export { BotShardDO };

export type Env = BotShardEnv;

const TEXT_ENCODER = new TextEncoder();

/**
 * Constant-time token comparison using SHA-256 digests so neither token length nor prefix leaks via timing.
 */
async function timingSafeTokenEqual(provided: string, expected: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(provided)),
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(expected)),
  ]);
  const a = new Uint8Array(hashA);
  const b = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0 && provided.length === expected.length;
}

async function authorizeRequest(request: Request, env: Env): Promise<Response | null> {
  const expected = env.WORKERD_AUTH_TOKEN;
  if (!expected) return null; // Open in local dev when WORKERD_AUTH_TOKEN is unset/empty.

  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const provided = header.slice("Bearer ".length);
  const valid = await timingSafeTokenEqual(provided, expected);
  if (!valid) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  return null;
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

    // All /v1/* endpoints require timing-safe Bearer auth when WORKERD_AUTH_TOKEN is configured.
    if (url.pathname.startsWith("/v1/")) {
      const authError = await authorizeRequest(request, env);
      if (authError) return authError;
    }

    // 1. WebSocket execution: GET /v1/exec
    if (url.pathname === "/v1/exec") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return Response.json({ ok: false, error: "Expected WebSocket upgrade" }, { status: 426 });
      }
      const shardId = url.searchParams.get("shard");
      if (shardId) {
        const stub = env.BOT_SHARD_DO.getByName(shardId);
        return stub.fetch(request);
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

    // 2. Shard management: /v1/shards/:shardId[/sql|/alarm|/migrate|/export|/import]
    const shardMatch = url.pathname.match(/^\/v1\/shards\/([^/]+)(?:\/(sql|alarm|migrate|export|import))?$/);
    if (shardMatch) {
      const shardId = decodeURIComponent(shardMatch[1]!);
      const stub = env.BOT_SHARD_DO.getByName(shardId);
      return stub.fetch(request);
    }

    // 3. Direct SVG -> PNG rendering endpoint: POST /v1/render-svg
    if (url.pathname === "/v1/render-svg" && request.method === "POST") {
      try {
        const body = (await request.json()) as {
          svg?: unknown;
          options?: { width?: number; height?: number; background?: string; name?: string };
        };
        if (typeof body?.svg !== "string") {
          return Response.json({ ok: false, error: "svg must be a string" }, { status: 400 });
        }
        const rendered = await renderSvg(body.svg, body.options ?? {});
        if (request.headers.get("accept")?.includes("image/png")) {
          return new Response(rendered.data, {
            status: 200,
            headers: {
              "content-type": "image/png",
              "x-image-width": String(rendered.width),
              "x-image-height": String(rendered.height),
            },
          });
        }
        return Response.json({
          ok: true,
          contentType: "image/png",
          width: rendered.width,
          height: rendered.height,
          size: rendered.data.byteLength,
          dataBase64: bytesToBase64(rendered.data),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return Response.json({ ok: false, error: message }, { status: 400 });
      }
    }

    // 4. Direct RGBA -> PNG encoding endpoint: POST /v1/encode-png
    if (url.pathname === "/v1/encode-png" && request.method === "POST") {
      try {
        let rgba: Uint8Array;
        let width: unknown;
        let height: unknown;
        const ct = request.headers.get("content-type") ?? "";
        if (ct.includes("application/octet-stream")) {
          rgba = new Uint8Array(await request.arrayBuffer());
          width = Number(url.searchParams.get("width"));
          height = Number(url.searchParams.get("height"));
        } else {
          const body = (await request.json()) as {
            width?: unknown;
            height?: unknown;
            rgbaBase64?: unknown;
          };
          if (typeof body?.rgbaBase64 !== "string") {
            return Response.json(
              { ok: false, error: "rgbaBase64 must be a base64 string" },
              { status: 400 },
            );
          }
          rgba = base64ToBytes(body.rgbaBase64);
          width = body.width;
          height = body.height;
        }
        const rendered = await encodePng(rgba, width, height);
        if (request.headers.get("accept")?.includes("image/png")) {
          return new Response(rendered.data, {
            status: 200,
            headers: {
              "content-type": "image/png",
              "x-image-width": String(rendered.width),
              "x-image-height": String(rendered.height),
            },
          });
        }
        return Response.json({
          ok: true,
          contentType: "image/png",
          width: rendered.width,
          height: rendered.height,
          size: rendered.data.byteLength,
          dataBase64: bytesToBase64(rendered.data),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return Response.json({ ok: false, error: message }, { status: 400 });
      }
    }

    return Response.json({ ok: false, error: "Not found", path: url.pathname }, { status: 404 });
  },
};
