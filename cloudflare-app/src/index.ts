/**
 * Cloudflare Containers edge router + Durable Object container supervisor for camel-bots.
 *
 * Replaces AWS ECS Fargate (camel-bots + camel-bots-gateway) + ALB + NAT Gateway + VPC with zero rewrite
 * of the Node 22 application (`../Dockerfile`):
 *
 * - Web instances (`web-0`, `web-1`, ...): `DISCORD_SHARDS=none`. Handle HTTP, Discord Interactions,
 *   web UI, builder, MCP, and ops API.
 * - Gateway instances (`gateway-0`, `gateway-1`, ...): `DISCORD_SHARDS=leased`. Maintain persistent
 *   Discord Gateway WebSockets (shared + BYO apps), kept continuously warm by the 1-minute Cron Trigger.
 * - Peer-to-peer internal forwarding (`INTERNAL_URL`): each instance receives
 *   `INTERNAL_URL=https://<workerOrigin>/_internal/<nodeName>` and peers reach it through this Worker
 *   (gated by `INTERNAL_SECRET` at the edge and again inside camel-bots).
 */
import { DurableObject } from "cloudflare:workers";

export interface Env {
  CAMEL_BOTS_NODE: DurableObjectNamespace<CamelBotsNode>;

  // Topology & routing
  WEB_COUNT?: string;
  GATEWAY_COUNT?: string;
  WORKER_ORIGIN?: string;

  // Required secrets (set via `wrangler secret put`)
  DATABASE_URL: string;
  INTERNAL_SECRET: string;
  SESSION_SECRET: string;
  OPS_TOKEN: string;
  DISCORD_TOKEN: string;
  DISCORD_APPLICATION_ID: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_CLIENT_SECRET: string;
  CAMELRUN_API_KEY: string;
  WORKERD_AUTH_TOKEN: string;
  TOKEN_ENCRYPTION_KEY: string;
  OBJECT_STORE_ENDPOINT: string;
  OBJECT_STORE_ACCESS_KEY_ID: string;
  OBJECT_STORE_SECRET_ACCESS_KEY: string;
  CF_ANALYTICS_ACCOUNT_ID: string;
  CF_ANALYTICS_API_TOKEN: string;

  // Optional secrets & vars forwarded verbatim into the container
  [key: string]: unknown;
}

const APP_PORT = 8080;
const WEB_INACTIVITY_MS = 10 * 60_000;
const GATEWAY_INACTIVITY_MS = 30 * 60_000;
const STARTUP_TIMEOUT_MS = 45_000;

/** Env keys that belong to the Worker supervisor itself and are not forwarded to Node. */
const WORKER_ONLY_KEYS = new Set(["CAMEL_BOTS_NODE", "WEB_COUNT", "GATEWAY_COUNT", "WORKER_ORIGIN"]);

function buildContainerEnv(
  env: Env,
  nodeName: string,
  role: "web" | "gateway",
  workerOrigin: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (WORKER_ONLY_KEYS.has(k)) continue;
    if (typeof v === "string" && v.length > 0) {
      out[k] = v;
    }
  }
  out.NODE_NAME = nodeName;
  out.DISCORD_SHARDS = role === "gateway" ? "leased" : "none";
  out.HOST = "0.0.0.0";
  out.PORT = String(APP_PORT);
  out.INTERNAL_URL = `${workerOrigin.replace(/\/+$/, "")}/_internal/${encodeURIComponent(nodeName)}`;
  if (!out.PAGES_PICTURE_ENDPOINT && out.OBJECT_STORE_ENDPOINT) {
    out.PAGES_PICTURE_ENDPOINT = out.OBJECT_STORE_ENDPOINT;
  }
  return out;
}

export class CamelBotsNode extends DurableObject<Env> {
  private starting?: Promise<void>;
  private monitoring?: Promise<void>;
  private role: "web" | "gateway" = "web";
  private nodeName = "web-0";

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      this.observeExit();
    }
  }

  async fetch(request: Request): Promise<Response> {
    const nodeNameHeader = request.headers.get("x-cf-node-name");
    const roleHeader = request.headers.get("x-cf-node-role");
    const originHeader = request.headers.get("x-cf-worker-origin");

    if (nodeNameHeader) this.nodeName = nodeNameHeader;
    if (roleHeader === "gateway" || roleHeader === "web") this.role = roleHeader;

    const workerOrigin =
      originHeader ||
      this.env.WORKER_ORIGIN ||
      new URL(request.url).origin;

    this.starting ??= this.startAndWait(workerOrigin).finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const container = this.ctx.container!;
    const inactivityMs = this.role === "gateway" ? GATEWAY_INACTIVITY_MS : WEB_INACTIVITY_MS;
    await container.setInactivityTimeout(inactivityMs);

    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";

    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("x-cf-node-name");
    headers.delete("x-cf-node-role");
    headers.delete("x-cf-worker-origin");

    const forwarded = new Request(url.toString(), {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual",
    });

    return container.getTcpPort(APP_PORT).fetch(forwarded);
  }

  private async startAndWait(workerOrigin: string): Promise<void> {
    const container = this.ctx.container;
    if (!container) {
      throw new Error("Durable Object has no container binding configured");
    }

    if (!container.running) {
      const envVars = buildContainerEnv(this.env, this.nodeName, this.role, workerOrigin);
      container.start({
        enableInternet: true,
        env: envVars,
      });
    }

    this.observeExit();

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!container.running) {
        throw new Error(`Container ${this.nodeName} exited before becoming ready`);
      }
      try {
        const res = await container.getTcpPort(APP_PORT).fetch("http://container/healthz");
        if (res.ok) return;
      } catch {
        // Container still booting Node / running migrations.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Container ${this.nodeName} did not respond on :${APP_PORT}/healthz within ${STARTUP_TIMEOUT_MS}ms`);
  }

  private observeExit(): void {
    if (this.monitoring || !this.ctx.container) return;
    this.monitoring = this.ctx.container
      .monitor()
      .then(() => {
        console.log(JSON.stringify({ type: "cf_container_exited", node: this.nodeName, role: this.role }));
      })
      .catch((error: unknown) => {
        console.error(JSON.stringify({
          type: "cf_container_crashed",
          node: this.nodeName,
          role: this.role,
          error: error instanceof Error ? error.message : String(error),
        }));
      })
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

function parseCount(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 8 ? n : fallback;
}

function pickWebIndex(request: Request, count: number): number {
  if (count <= 1) return 0;
  // Spread traffic evenly across web-0..web-(N-1) with light client stickiness.
  const seed = request.headers.get("cf-connecting-ip") || request.headers.get("cf-ray") || String(Math.random());
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % count;
}

async function forwardToNode(
  env: Env,
  nodeName: string,
  role: "web" | "gateway",
  request: Request,
  workerOrigin: string,
): Promise<Response> {
  const id = env.CAMEL_BOTS_NODE.idFromName(nodeName);
  const stub = env.CAMEL_BOTS_NODE.get(id);
  const headers = new Headers(request.headers);
  headers.set("x-cf-node-name", nodeName);
  headers.set("x-cf-node-role", role);
  headers.set("x-cf-worker-origin", workerOrigin);
  return stub.fetch(
    new Request(request.url, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual",
    }),
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const workerOrigin = env.WORKER_ORIGIN?.trim() || url.origin;

    // 1. Peer-to-peer internal container routing: /_internal/<nodeName>/<path>
    const internalMatch = url.pathname.match(/^\/_internal\/([^/]+)(\/.*)?$/);
    if (internalMatch) {
      const provided = request.headers.get("x-internal-secret") || "";
      if (!env.INTERNAL_SECRET || provided !== env.INTERNAL_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      const targetNode = decodeURIComponent(internalMatch[1]!);
      const restPath = internalMatch[2] || "/";
      const role: "web" | "gateway" = targetNode.startsWith("gateway-") ? "gateway" : "web";
      const rewritten = new URL(request.url);
      rewritten.pathname = restPath;
      return forwardToNode(
        env,
        targetNode,
        role,
        new Request(rewritten.toString(), request),
        workerOrigin,
      );
    }

    // 2. Public HTTP / Discord Interactions / Web UI -> web-* pool
    const webCount = parseCount(env.WEB_COUNT, 2);
    const idx = pickWebIndex(request, webCount);
    return forwardToNode(env, `web-${idx}`, "web", request, workerOrigin);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const workerOrigin = env.WORKER_ORIGIN?.trim() || "https://camel-bots-app.miguel-85b.workers.dev";
    const gatewayCount = parseCount(env.GATEWAY_COUNT, 2);
    const webCount = parseCount(env.WEB_COUNT, 2);

    const pings: Promise<unknown>[] = [];
    for (let i = 0; i < gatewayCount; i++) {
      const req = new Request(`${workerOrigin}/healthz`, { method: "GET" });
      pings.push(
        forwardToNode(env, `gateway-${i}`, "gateway", req, workerOrigin).catch((err) => {
          console.error(JSON.stringify({ type: "cf_gateway_keepalive_failed", node: `gateway-${i}`, error: String(err) }));
        }),
      );
    }
    // Keep web-0 warm to eliminate cold starts on Discord Interaction pings.
    if (webCount > 0) {
      const req = new Request(`${workerOrigin}/healthz`, { method: "GET" });
      pings.push(
        forwardToNode(env, "web-0", "web", req, workerOrigin).catch((err) => {
          console.error(JSON.stringify({ type: "cf_web_keepalive_failed", node: "web-0", error: String(err) }));
        }),
      );
    }
    ctx.waitUntil(Promise.all(pings));
  },
};
