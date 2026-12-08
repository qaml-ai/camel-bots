/**
 * Cloudflare Worker + native Durable Object Container supervisor (`VoiceContainerDO`)
 * for camel-bots Discord Voice v2 (UDP/SRTP/DAVE + WebRTC/Opus).
 *
 * Right-sized & elastic scaling model:
 * - Instance type: `basic` (1/4 vCPU, 1 GiB RAM, 4 GB disk) — ~4× cheaper than `standard-1`.
 * - Routing: 1 DO container per Discord `guildId` (`voice-guild-<guildId>`), scaling linearly
 *   up to `max_instances: 32` simultaneous guild voice calls with zero noisy-neighbor jitter.
 * - Zero idle cost ($0 idle): containers sleep automatically after 2 minutes (`IDLE_SLEEP_MS`)
 *   when `activeCalls === 0`.
 * - Active-call keepalive: while a call is live, `alarm()` runs every 60s, probes
 *   `GET http://container/healthz`, extends `setInactivityTimeout(3 * 60_000)` if `activeCalls > 0`,
 *   and reschedules itself. Once `activeCalls === 0`, it sets `setInactivityTimeout(2 * 60_000)`
 *   and stops rescheduling so the container cleanly auto-sleeps.
 * - Security: requires `x-internal-secret === env.INTERNAL_SECRET` on all RPC requests.
 */
/** Structural Cloudflare Container binding interface (compatible with @cloudflare/workers-types & Node tests). */
export interface VoiceContainerLike {
  readonly running: boolean;
  start(options?: { enableInternet?: boolean; env?: Record<string, string> }): void;
  setInactivityTimeout(ms: number): Promise<void> | void;
  getTcpPort(port: number): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  monitor(): Promise<void>;
}

export interface VoiceDurableObjectStateLike {
  readonly container?: VoiceContainerLike;
  readonly storage: {
    setAlarm(scheduledTime: number | Date): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
  waitUntil(promise: Promise<unknown>): void;
}

export interface VoiceDurableObjectIdLike {
  toString(): string;
}

export interface VoiceDurableObjectNamespaceLike {
  idFromName(name: string): VoiceDurableObjectIdLike;
  get(id: VoiceDurableObjectIdLike): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
}

export interface Env {
  VOICE_CONTAINER: VoiceDurableObjectNamespaceLike;
  INTERNAL_SECRET: string;

  // Optional tuning vars (overridable in wrangler.jsonc)
  MAX_INSTANCES?: string;
  IDLE_SLEEP_MS?: string;
  ACTIVE_KEEPALIVE_MS?: string;
  ALARM_INTERVAL_MS?: string;
  PROBE_RETRY_INTERVAL_MS?: string;
  MAX_CONSECUTIVE_NULL_PROBES?: string;

  // Additional string vars forwarded into the voice container
  [key: string]: unknown;
}

export const VOICE_CONTAINER_PORT = 8080;
export const DEFAULT_IDLE_SLEEP_MS = 2 * 60_000;
export const DEFAULT_ACTIVE_KEEPALIVE_MS = 3 * 60_000;
export const DEFAULT_ALARM_INTERVAL_MS = 60_000;
export const DEFAULT_PROBE_RETRY_INTERVAL_MS = 15_000;
export const DEFAULT_MAX_CONSECUTIVE_NULL_PROBES = 4;
export const DEFAULT_MAX_INSTANCES = 32;
export const STARTUP_TIMEOUT_MS = 30_000;

export const INTERNAL_SECRET_HEADER = "x-internal-secret";
export const GUILD_ID_HEADER = "x-voice-guild-id";
const INTERNAL_GUILD_HEADER = "x-cf-voice-guild-id";

const GUILD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Env keys belonging to the Worker supervisor itself (not forwarded to Node). */
const WORKER_ONLY_KEYS = new Set([
  "VOICE_CONTAINER",
  "MAX_INSTANCES",
  "IDLE_SLEEP_MS",
  "ACTIVE_KEEPALIVE_MS",
  "ALARM_INTERVAL_MS",
  "PROBE_RETRY_INTERVAL_MS",
  "MAX_CONSECUTIVE_NULL_PROBES",
]);

/** Constant-time string comparison safe for Cloudflare Workers & Node. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ab.byteLength; i++) {
    diff |= ab[i]! ^ bb[i]!;
  }
  return diff === 0;
}

/** Whether `INTERNAL_SECRET` is set to something non-blank. Without it every RPC is refused. */
export function hasInternalSecret(env: Pick<Env, "INTERNAL_SECRET">): boolean {
  return typeof env.INTERNAL_SECRET === "string" && env.INTERNAL_SECRET.trim().length > 0;
}

/** Fails closed: an unset or blank `INTERNAL_SECRET` authorizes nothing, whatever the request sends. */
export function isAuthorizedRequest(request: Request, env: Pick<Env, "INTERNAL_SECRET">): boolean {
  if (!hasInternalSecret(env)) return false;
  const provided = request.headers.get(INTERNAL_SECRET_HEADER);
  if (!provided) return false;
  return constantTimeEqual(provided, env.INTERNAL_SECRET as string);
}

export function containerNameForGuild(guildId: string): string {
  return `voice-guild-${guildId}`;
}

export function isValidGuildId(value: unknown): value is string {
  return typeof value === "string" && GUILD_ID_RE.test(value.trim());
}

function parsePositiveMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1_000 ? Math.floor(n) : fallback;
}

function buildContainerEnv(env: Env, guildId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (WORKER_ONLY_KEYS.has(k)) continue;
    if (typeof v === "string" && v.length > 0) {
      out[k] = v;
    }
  }
  out.HOST = "0.0.0.0";
  out.PORT = String(VOICE_CONTAINER_PORT);
  if (guildId) {
    out.VOICE_GUILD_ID = guildId;
  }
  return out;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function buildForwardedRequest(url: string, method: string, headers: HeadersInit, body: BodyInit | null): Request {
  const hasBody = method !== "GET" && method !== "HEAD" && body !== null;
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers,
    redirect: "manual",
    ...(hasBody ? { body, duplex: "half" as const } : {}),
  };
  return new Request(url, init);
}

/**
 * Extract Discord `guildId` for 1-container-per-guild routing:
 * 1. `x-voice-guild-id` header
 * 2. `?guildId=` or `?guild=` query parameter
 * 3. `/voice/v2/guilds/:guildId/...` path segment
 * 4. JSON body `guild` or `guildId` (reads body once and returns reusable body bytes)
 */
export async function resolveGuildRouting(
  request: Request,
): Promise<{ guildId: string | null; forwardRequest: Request }> {
  const headerGuild = request.headers.get(GUILD_ID_HEADER)?.trim();
  if (headerGuild) {
    return { guildId: isValidGuildId(headerGuild) ? headerGuild : null, forwardRequest: request };
  }

  const url = new URL(request.url);
  const queryGuild = (url.searchParams.get("guildId") ?? url.searchParams.get("guild"))?.trim();
  if (queryGuild) {
    return { guildId: isValidGuildId(queryGuild) ? queryGuild : null, forwardRequest: request };
  }

  const pathMatch = url.pathname.match(/^\/voice\/v2\/guilds\/([^/]+)(\/.*)?$/);
  if (pathMatch) {
    let rawGuild: string;
    try {
      rawGuild = decodeURIComponent(pathMatch[1]!).trim();
    } catch {
      return { guildId: null, forwardRequest: request };
    }
    if (!isValidGuildId(rawGuild)) {
      return { guildId: null, forwardRequest: request };
    }
    const rewritten = new URL(request.url);
    rewritten.pathname = pathMatch[2] || "/voice/v2/rpc";
    const forward = buildForwardedRequest(rewritten.toString(), request.method, request.headers, request.body);
    return { guildId: rawGuild, forwardRequest: forward };
  }

  // Fallback for POST RPC requests: inspect JSON body (`guild` or `guildId`) while preserving body for forwarding.
  const contentType = request.headers.get("content-type") ?? "";
  if (request.method !== "GET" && request.method !== "HEAD" && contentType.includes("application/json")) {
    const rawBytes = await request.arrayBuffer();
    let guildId: string | null = null;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as { guild?: unknown; guildId?: unknown };
      const candidate = typeof parsed?.guild === "string"
        ? parsed.guild.trim()
        : typeof parsed?.guildId === "string"
          ? parsed.guildId.trim()
          : "";
      if (isValidGuildId(candidate)) {
        guildId = candidate;
      }
    } catch {
      // Malformed JSON will be handled by downstream validation.
    }
    const forward = buildForwardedRequest(request.url, request.method, request.headers, rawBytes);
    return { guildId, forwardRequest: forward };
  }

  return { guildId: null, forwardRequest: request };
}

export interface HealthProbe {
  ok: boolean;
  activeCalls: number;
}

interface TrackedVoiceSession {
  session: string;
  app: string;
  guild: string;
  callbackUrl: string;
}

const MAX_TRACKED_SESSIONS = 16;
const MAX_INSPECT_BODY_BYTES = 65_536;
const LOST_CALLBACK_TIMEOUT_MS = 5_000;

function isValidCallbackUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number, min = 1, max = 20): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export class VoiceContainerDO {
  private readonly ctx: VoiceDurableObjectStateLike;
  private readonly env: Env;
  private starting?: Promise<void>;
  private monitoring?: Promise<void>;
  private guildId = "";
  private ready = false;
  private consecutiveNullProbes = 0;
  private inFlightRequests = 0;
  private healthProbeSeq = 0;
  private readonly trackedSessions = new Map<string, TrackedVoiceSession>();

  constructor(ctx: VoiceDurableObjectStateLike, env: Env) {
    this.ctx = ctx;
    this.env = env;
    if (ctx.container?.running) {
      this.observeExit();
    }
  }

  private get idleSleepMs(): number {
    return parsePositiveMs(this.env.IDLE_SLEEP_MS, DEFAULT_IDLE_SLEEP_MS);
  }

  private get activeKeepaliveMs(): number {
    return parsePositiveMs(this.env.ACTIVE_KEEPALIVE_MS, DEFAULT_ACTIVE_KEEPALIVE_MS);
  }

  private get alarmIntervalMs(): number {
    return parsePositiveMs(this.env.ALARM_INTERVAL_MS, DEFAULT_ALARM_INTERVAL_MS);
  }

  private get probeRetryIntervalMs(): number {
    return parsePositiveMs(this.env.PROBE_RETRY_INTERVAL_MS, DEFAULT_PROBE_RETRY_INTERVAL_MS);
  }

  private get maxConsecutiveNullProbes(): number {
    return parsePositiveInt(this.env.MAX_CONSECUTIVE_NULL_PROBES, DEFAULT_MAX_CONSECUTIVE_NULL_PROBES);
  }

  async fetch(request: Request): Promise<Response> {
    // Defense-in-depth auth check inside the DO itself.
    if (!isAuthorizedRequest(request, this.env)) {
      return jsonResponse({ error: "Forbidden" }, 403);
    }

    const routedGuild = request.headers.get(INTERNAL_GUILD_HEADER) || request.headers.get(GUILD_ID_HEADER);
    if (routedGuild) {
      this.guildId = routedGuild;
    }

    const url = new URL(request.url);
    const isGatewayEvent =
      url.pathname === "/voice/v2/gateway-event" || url.pathname === "/_internal/voice/gateway-event";

    // Never cold-start a sleeping container for a gateway signaling event when no call is running in this guild ($0 idle).
    if (isGatewayEvent && !this.ctx.container?.running) {
      return jsonResponse({ ok: true, ignored: true });
    }

    if (!this.ctx.container?.running) {
      this.ready = false;
    }
    if (!this.ready) {
      this.starting ??= this.startAndWait().finally(() => {
        this.starting = undefined;
      });
      await this.starting;
    }

    const container = this.ctx.container!;

    // Forward to the container's Node 22 HTTP server on port 8080.
    const containerUrl = new URL(request.url);
    containerUrl.protocol = "http:";
    containerUrl.host = "container";

    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete(INTERNAL_GUILD_HEADER);

    const isSessionStart =
      request.method === "POST" && (url.pathname === "/voice/v2/sessions" || url.pathname === "/voice/v2/start");
    const isRpc =
      request.method === "POST" && (url.pathname === "/voice/v2/rpc" || url.pathname === "/internal/voice-v2");
    const contentType = request.headers.get("content-type") ?? "";
    const contentLength = Number(request.headers.get("content-length") ?? "0");
    const shouldInspectJson =
      (isSessionStart || (isRpc && (!Number.isFinite(contentLength) || contentLength <= MAX_INSPECT_BODY_BYTES))) &&
      contentType.includes("application/json");

    let parsedBody: Record<string, unknown> | null = null;
    let forwardBody: BodyInit | null = request.body;
    if (shouldInspectJson) {
      const rawBytes = await request.arrayBuffer();
      forwardBody = rawBytes;
      if (rawBytes.byteLength <= MAX_INSPECT_BODY_BYTES) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedBody = parsed as Record<string, unknown>;
          }
        } catch {
          // Malformed JSON will be rejected downstream by the container server.
        }
      }
    }

    const forwarded = buildForwardedRequest(containerUrl.toString(), request.method, headers, forwardBody);

    this.inFlightRequests++;
    let response: Response;
    try {
      response = await container.getTcpPort(VOICE_CONTAINER_PORT).fetch(forwarded);
    } finally {
      this.inFlightRequests--;
    }

    if (response.ok) {
      this.updateTrackedSessions(request.method, url.pathname, parsedBody);
    }

    // Update inactivity timeout & alarm keepalive schedule based on live health probe.
    // Never delete the keepalive alarm from fetch(): concurrent requests (e.g. a gateway-event
    // arriving while startSession is in flight) could observe a stale activeCalls === 0 and
    // cancel the active call's keepalive alarm. Periodic alarm() handles idle auto-sleep cleanly.
    const probeSeq = ++this.healthProbeSeq;
    const health = await this.probeHealth(container);
    if (probeSeq === this.healthProbeSeq) {
      await this.applyKeepalivePolicy(container, health);
    }

    return response;
  }

  private updateTrackedSessions(method: string, pathname: string, body: Record<string, unknown> | null): void {
    if (method === "POST" && (pathname === "/voice/v2/sessions" || pathname === "/voice/v2/start") && body) {
      const session = typeof body.session === "string" ? body.session.trim() : "";
      const app = typeof body.app === "string" ? body.app.trim() : "";
      const guild = typeof body.guild === "string" ? body.guild.trim() : this.guildId;
      const callbackUrl = body.callbackUrl;
      if (session && app && guild && isValidCallbackUrl(callbackUrl)) {
        if (this.trackedSessions.size >= MAX_TRACKED_SESSIONS && !this.trackedSessions.has(session)) {
          const oldestKey = this.trackedSessions.keys().next().value;
          if (oldestKey !== undefined) this.trackedSessions.delete(oldestKey);
        }
        this.trackedSessions.set(session, { session, app, guild, callbackUrl });
      }
      return;
    }

    if (method === "POST" && (pathname === "/voice/v2/rpc" || pathname === "/internal/voice-v2") && body) {
      const session = typeof body.session === "string" ? body.session.trim() : "";
      const command =
        body.command && typeof body.command === "object" && !Array.isArray(body.command)
          ? (body.command as Record<string, unknown>)
          : null;
      const op = typeof command?.op === "string" ? command.op : "";
      if (op === "identify" && session && typeof command?.session === "string") {
        const nextSession = command.session.trim();
        const existing = this.trackedSessions.get(session);
        if (existing && nextSession && nextSession !== session) {
          this.trackedSessions.delete(session);
          this.trackedSessions.set(nextSession, { ...existing, session: nextSession });
        }
      } else if (op === "leave" && session) {
        this.trackedSessions.delete(session);
      }
      return;
    }

    if (method === "DELETE" && pathname.startsWith("/voice/v2/sessions/")) {
      const encoded = pathname.slice("/voice/v2/sessions/".length);
      try {
        const session = decodeURIComponent(encoded);
        if (session) this.trackedSessions.delete(session);
      } catch {
        // Ignore malformed session id encoding.
      }
      return;
    }

    if (method === "POST" && pathname === "/voice/v2/drain") {
      this.trackedSessions.clear();
    }
  }

  /**
   * Periodic 60s keepalive check while a voice call is active:
   * - If `GET http://container/healthz` reports `activeCalls > 0`:
   *   extends `setInactivityTimeout(3 * 60_000)` and reschedules alarm in 60s.
   * - If `probeHealth()` returns `null` (transient TCP/CPU hiccup):
   *   retains active keepalive and retries on a shorter 15s alarm up to `maxConsecutiveNullProbes`
   *   consecutive failures before assuming the container is genuinely gone/idle.
   * - If `activeCalls === 0` (or container stopped):
   *   sets `setInactivityTimeout(2 * 60_000)` and stops rescheduling so the container
   *   cleanly auto-sleeps ($0 idle cost).
   */
  async alarm(): Promise<void> {
    const container = this.ctx.container;
    if (!container || !container.running) {
      this.consecutiveNullProbes = 0;
      return;
    }

    const probeSeq = ++this.healthProbeSeq;
    const health = await this.probeHealth(container);
    if (probeSeq === this.healthProbeSeq) {
      await this.applyKeepalivePolicy(container, health);
    }
  }

  private async applyKeepalivePolicy(
    container: VoiceContainerLike,
    health: HealthProbe | null,
  ): Promise<void> {
    if (health === null) {
      this.consecutiveNullProbes++;
      const limit = this.maxConsecutiveNullProbes;
      if (this.consecutiveNullProbes < limit) {
        console.warn(
          JSON.stringify({
            type: "cf_voice_health_probe_transient_failure",
            guild: this.guildId || null,
            consecutiveNullProbes: this.consecutiveNullProbes,
            maxConsecutiveNullProbes: limit,
          }),
        );
        await container.setInactivityTimeout(this.activeKeepaliveMs);
        await this.ctx.storage.setAlarm(Date.now() + this.probeRetryIntervalMs);
        return;
      }
      console.error(
        JSON.stringify({
          type: "cf_voice_health_probe_exhausted",
          guild: this.guildId || null,
          consecutiveNullProbes: this.consecutiveNullProbes,
        }),
      );
      this.consecutiveNullProbes = 0;
      if (this.inFlightRequests === 0) {
        await container.setInactivityTimeout(this.idleSleepMs);
      }
      return;
    }

    this.consecutiveNullProbes = 0;
    if (health.activeCalls > 0) {
      await container.setInactivityTimeout(this.activeKeepaliveMs);
      await this.ctx.storage.setAlarm(Date.now() + this.alarmIntervalMs);
    } else if (this.inFlightRequests === 0) {
      this.trackedSessions.clear();
      await container.setInactivityTimeout(this.idleSleepMs);
      // Do NOT delete or reschedule alarm — any pending alarm will observe activeCalls === 0
      // and stop rescheduling, allowing the container to auto-sleep after IDLE_SLEEP_MS ($0 idle).
    }
  }

  private async probeHealth(container: VoiceContainerLike): Promise<HealthProbe | null> {
    try {
      const res = await container.getTcpPort(VOICE_CONTAINER_PORT).fetch("http://container/healthz");
      const data = (await res.json().catch(() => null)) as { ok?: unknown; activeCalls?: unknown } | null;
      if (!data || typeof data.activeCalls !== "number" || !Number.isFinite(data.activeCalls)) {
        return null;
      }
      return { ok: Boolean(data.ok), activeCalls: Math.max(0, Math.floor(data.activeCalls)) };
    } catch {
      return null;
    }
  }

  private async startAndWait(): Promise<void> {
    const container = this.ctx.container;
    if (!container) {
      throw new Error("VoiceContainerDO has no container binding configured");
    }

    if (!container.running) {
      this.consecutiveNullProbes = 0;
      container.start({
        enableInternet: true,
        env: buildContainerEnv(this.env, this.guildId),
      });
      await container.setInactivityTimeout(this.idleSleepMs);
    }

    this.observeExit();

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!container.running) {
        throw new Error(`Voice container for guild ${this.guildId || "unknown"} exited before becoming ready`);
      }
      try {
        const res = await container.getTcpPort(VOICE_CONTAINER_PORT).fetch("http://container/healthz");
        if (res.ok) {
          this.ready = true;
          return;
        }
      } catch {
        // Container still booting Node 22 voice server.
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error(
      `Voice container for guild ${this.guildId || "unknown"} did not respond on :${VOICE_CONTAINER_PORT}/healthz within ${STARTUP_TIMEOUT_MS}ms`,
    );
  }

  private async notifyLostSessions(
    sessions: readonly TrackedVoiceSession[],
    reason: "container_exited" | "container_crashed",
  ): Promise<void> {
    await Promise.allSettled(
      sessions.map(async (entry) => {
        try {
          const res = await fetch(entry.callbackUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [INTERNAL_SECRET_HEADER]: this.env.INTERNAL_SECRET,
            },
            body: JSON.stringify({
              type: "lost",
              session: entry.session,
              app: entry.app,
              guild: entry.guild,
              payload: { reason },
            }),
            signal: AbortSignal.timeout(LOST_CALLBACK_TIMEOUT_MS),
          });
          await res.arrayBuffer().catch(() => {});
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "cf_voice_container_lost_callback_failed",
              guild: entry.guild,
              session: entry.session,
              reason,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }),
    );
  }

  private observeExit(): void {
    if (this.monitoring || !this.ctx.container) return;
    const handleSettle = (reason: "container_exited" | "container_crashed") => {
      this.monitoring = undefined;
      this.ready = false;
      this.consecutiveNullProbes = 0;
      const lost = [...this.trackedSessions.values()];
      this.trackedSessions.clear();
      if (lost.length > 0) {
        this.ctx.waitUntil(this.notifyLostSessions(lost, reason));
      }
    };
    this.monitoring = this.ctx.container
      .monitor()
      .then(() => {
        console.log(JSON.stringify({ type: "cf_voice_container_exited", guild: this.guildId || null }));
        handleSettle("container_exited");
      })
      .catch((error: unknown) => {
        console.error(
          JSON.stringify({
            type: "cf_voice_container_crashed",
            guild: this.guildId || null,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        handleSettle("container_crashed");
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Edge-only worker health check (does NOT wake any container -> $0 idle cost).
    if (request.method === "GET" && url.pathname === "/healthz" && !request.headers.has(GUILD_ID_HEADER) && !url.searchParams.has("guildId") && !url.searchParams.has("guild")) {
      const maxInstances = Number(env.MAX_INSTANCES) || DEFAULT_MAX_INSTANCES;
      return jsonResponse({
        ok: true,
        service: "camel-bots-voice",
        instanceType: "basic",
        maxInstances,
        idleSleepMs: parsePositiveMs(env.IDLE_SLEEP_MS, DEFAULT_IDLE_SLEEP_MS),
      });
    }

    // All RPC & per-guild container routes require `x-internal-secret === env.INTERNAL_SECRET`.
    if (!hasInternalSecret(env)) {
      return jsonResponse({ error: "internal_secret_unconfigured" }, 503);
    }
    if (!isAuthorizedRequest(request, env)) {
      return jsonResponse({ error: "Forbidden" }, 403);
    }

    // Route /voice/v2/*, /internal/voice-v2, and per-guild /healthz or /metrics by guildId.
    const isSupportedRoute =
      url.pathname.startsWith("/voice/v2/") ||
      url.pathname === "/internal/voice-v2" ||
      url.pathname === "/healthz" ||
      url.pathname === "/metrics";

    if (!isSupportedRoute) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    const { guildId, forwardRequest } = await resolveGuildRouting(request);
    if (!guildId) {
      return jsonResponse(
        { error: "Missing or invalid guildId (pass x-voice-guild-id header, ?guildId=, or JSON body.guild)" },
        400,
      );
    }

    const doName = containerNameForGuild(guildId);
    const id = env.VOICE_CONTAINER.idFromName(doName);
    const stub = env.VOICE_CONTAINER.get(id);

    const headers = new Headers(forwardRequest.headers);
    headers.set(INTERNAL_GUILD_HEADER, guildId);

    const routed = buildForwardedRequest(forwardRequest.url, forwardRequest.method, headers, forwardRequest.body);

    return stub.fetch(routed);
  },
};
