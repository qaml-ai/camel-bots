import { randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { AgentInput, Message } from "@camelai/run";
import type { RuntimeIdentity } from "@camelai/run/server";
import { AGENT_FILE_PATH, CamelRunError, type EventFrame, type RequestRecord } from "./camelrun.ts";
import { BuilderReadUnavailable, readBuilder } from "./builder-read.ts";
import { BUILDER_BUCKET, LocalCreditError, creditError, type EndUserCredits } from "./credits.ts";
import { limitHit } from "../ops/limit-hits.ts";
import type { BuilderApprovals } from "./builder-approvals.ts";

/** Default per-agent compaction threshold in input tokens for CamelRun v2 builder/worker agents. */
export const V2_COMPACT_THRESHOLD_TOKENS = 36_000;
/** Higher compaction threshold for v2 bot manager agents (avoids compaction thrashing & re-reading files/skills on 1M-context models). */
export const MANAGER_V2_COMPACT_THRESHOLD_TOKENS = 120_000;

/** Warm-cache prefix-preserving idle compaction policy for CamelRun v2 definitions and agents (`PUT /v2/definitions/:slug`, `PUT /v2/agents/:key`). */
export interface V2CompactOnIdle {
  enabled: boolean;
  idleSeconds: number;
  minTokens?: number;
  keepRecentTokens?: number;
}

/**
 * Default warm-cache prefix-preserving idle compaction policy for builders, workers/healers, runtime Discord bot agents, and triage agents.
 * Fires at 4 minutes idle (before the 5-minute prompt cache expires) so compaction hits the warm prompt cache,
 * and only triggers when active context is >= 24k tokens where compacting actually pays off.
 */
export const V2_COMPACT_ON_IDLE: V2CompactOnIdle = Object.freeze({
  enabled: true,
  idleSeconds: 240,
  minTokens: 24_000,
  keepRecentTokens: 4_000,
});

/**
 * Warm-cache prefix-preserving idle compaction policy for Manager v2 agents (`azure/gpt-6.1-terra`).
 * Fires at 4 minutes idle (before the 5-minute prompt cache expires) so compaction hits the warm prompt cache,
 * and only triggers when active context is >= 32k tokens while keeping slightly more recent context for multi-bot coordination.
 */
export const MANAGER_V2_COMPACT_ON_IDLE: V2CompactOnIdle = Object.freeze({
  enabled: true,
  idleSeconds: 240,
  minTokens: 32_000,
  keepRecentTokens: 6_000,
});

/** One isolated builder. Values come from the server's deployment secret. */
export interface V2AgentUpsert {
  definition?: string;
  name?: string;
  instructions?: string;
  model?: string;
  repoId?: string;
  spendLimitUsd?: number;
  /** Optional per-agent compaction threshold in input tokens (CamelRun v2). */
  compactThresholdTokens?: number;
  /** Optional warm-cache prefix-preserving idle compaction policy (CamelRun v2). */
  compactOnIdle?: V2CompactOnIdle | null;
  builtins?: string[];
  mcpServers?: Array<Record<string, unknown>>;
  /** CamelRun v2 First-Class Skills attached to the agent (exact slugs or prefix globs like `camel-bots/*`). */
  skills?: string[];
  toolIdentity?: { subject: string; context?: Record<string, unknown> };
  /** Primary response language as a BCP 47 tag (or `null` to clear; omitted preserves existing). */
  language?: string | null;
  [key: string]: unknown;
}

export interface BuilderV2Tenant {
  tenantId: string;
  apiKey: string;
  /** Optional CamelRun v2 base URL (defaults to BUILDER_V2_RUNTIME). */
  url?: string;
}

export const v2RuntimeUrl = (tenant?: { url?: string }): string =>
  (tenant?.url ?? BUILDER_V2_RUNTIME).replace(/\/+$/, "");

export interface BuilderV2Config extends BuilderV2Tenant {
  owner: string;
  agentId: string;
  /** The ID already used by this app for its builder. */
  legacyAgentId?: string;
}

export const BUILDER_V2_RUNTIME = "https://run.camelai.com/v2";
export const BUILDER_V2_TOOLS_PATH = "/builder/mcp/v2";
export const BUILDER_V2_MANAGER_TOOLS_PATH = "/builder/mcp/v2/manager";
export const BUILDER_V2_CHAT_ORIGIN = "https://builder-v2.invalid";

export function builderV2TenantFromEnv(value: string | undefined): BuilderV2Tenant | undefined {
  if (value === undefined) return undefined;
  const invalid = () => new Error("Invalid BUILDER_V2_TENANT configuration");
  let parsed: Partial<BuilderV2Tenant> | null;
  try { parsed = JSON.parse(value); } catch { throw invalid(); }
  if (!parsed || typeof parsed.tenantId !== "string" || !parsed.tenantId.trim() ||
      typeof parsed.apiKey !== "string" || !parsed.apiKey.trim()) throw invalid();
  return { tenantId: parsed.tenantId, apiKey: parsed.apiKey };
}

/** The identity has already passed signature, issuer, audience and expiry verification. */
export function isBuilderV2Identity(config: BuilderV2Config | undefined, identity: RuntimeIdentity): boolean {
  return !!config && identity.tenant === config.tenantId && identity.agent === config.agentId &&
    identity.subject === config.owner && identity.user === config.owner && identity.context.builder === "user";
}

interface V2Input {
  id: string;
  toolCallId: string;
  kind: "approval" | "question";
  prompt: {
    tool?: string;
    args?: Record<string, unknown>;
    message?: string;
    question?: string;
    options?: string[];
    elicitation?: { mode: "form" | "url"; url?: string; requestedSchema?: Record<string, unknown> };
  };
  status: "pending" | "answered" | "denied" | "expired";
  expiresAt: number;
}

export interface V2Run {
  id: string;
  agentId?: string;
  actor?: string;
  idempotencyKey: string | null;
  startedAt: number;
  status: "queued" | "running" | "input_required" | "completed" | "failed" | "cancelled";
  text: string;
  output: unknown;
  batchedInto: string | null;
  inputs: V2Input[];
  usage: { costUsd: number; inputTokens?: number; outputTokens?: number };
  error: { code: string; message: string } | null;
}

interface V2State {
  id: string;
  repoId: string | null;
  branch: string;
  activeRunId: string | null;
  lastRun: V2Run | null;
}

interface V2Event {
  seq: number;
  runId: string | null;
  type: string;
  data: Record<string, unknown>;
  createdAt: number;
}

type EventPage = { events: V2Event[]; nextAfter: number };
type ChatEventPage = { events: EventFrame[]; cursor: string };
type NativeEventBatch = { events: V2Event[]; comments: string[] };
const NATIVE_EVENT_READ_BYTES = 64 * 1024;
const NATIVE_EVENT_BATCH_FRAMES = 64;
// CamelRun stores events in SQLite-backed Durable Objects (8 MB per row). Leave room for SSE fields.
const NATIVE_EVENT_MAX_BYTES = 8 * 1024 * 1024;
// A state response carries the agent config and one run, plus that run's accumulated input records.
const CHAT_RUN_JSON_MAX_BYTES = 16 * 1024 * 1024;
type ReadBuilderJson = (response: Response, signal: AbortSignal) => Promise<unknown>;

function eventStreamError(message: string) {
  return new CamelRunError(502, message, "builder_v2_event_stream");
}

function isStreamDisconnect(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const withCode = error as { code?: unknown; cause?: unknown };
  const causeCode = withCode.cause && typeof withCode.cause === "object" ? (withCode.cause as { code?: unknown }).code : undefined;
  const code = withCode.code ?? causeCode;
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET" || code === "UND_ERR_BODY_TIMEOUT") return true;
  return error.name === "TypeError" && /\bterminated\b/i.test(error.message);
}

function isCleanStreamEnd(error: unknown): boolean {
  return error instanceof CamelRunError && error.code === "builder_v2_event_stream" && error.message === "Builder v2 event stream ended unexpectedly";
}

/** The native front Worker writes complete SSE events over its hibernatable Agent connection. */
async function* readNativeEvents(body: ReadableStream<Uint8Array>, signal: AbortSignal, owner: string): AsyncGenerator<NativeEventBatch> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let pending: Uint8Array | undefined;
  let pendingLength = 0;
  let previous = 0, beforePrevious = 0;
  const append = (part: Uint8Array) => {
    const length = pendingLength + part.byteLength;
    if (length > NATIVE_EVENT_MAX_BYTES) {
      limitHit("builder_v2_event_frame_bytes", null, owner, length);
      throw eventStreamError("Builder v2 returned an oversized event. Reload the chat to read its saved history.");
    }
    if (!pending || length > pending.byteLength) {
      const size = Math.min(NATIVE_EVENT_MAX_BYTES, Math.max(length, 2 * (pending?.byteLength ?? 0)));
      const larger = new Uint8Array(size);
      if (pending) larger.set(pending.subarray(0, pendingLength));
      pending = larger;
    }
    pending.set(part, pendingLength);
    pendingLength = length;
  };
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) throw eventStreamError("Builder v2 event stream ended unexpectedly");
      // A transport read can coalesce the replay of many events. Decode and project in small batches.
      for (let offset = 0; offset < value.byteLength; offset += NATIVE_EVENT_READ_BYTES) {
        const chunk = value.subarray(offset, offset + NATIVE_EVENT_READ_BYTES);
        let start = 0, count = 0;
        let events: V2Event[] = [], comments: string[] = [];
        for (let index = 0; index < chunk.byteLength; index++) {
          const byte = chunk[index]!;
          // Scan each byte once, including when LF or CRLF spans reads.
          const blankLine = byte === 10 && (previous === 10 || (previous === 13 && beforePrevious === 10));
          beforePrevious = previous;
          previous = byte;
          if (!blankLine) continue;
          const part = chunk.subarray(start, index + 1);
          if (pending) append(part);
          const frame = pending?.subarray(0, pendingLength) ?? part;
          pending = undefined;
          pendingLength = 0;
          previous = beforePrevious = 0;
          start = index + 1;
          // Native frames have at most three lines (id, event and JSON data), or a heartbeat comment.
          const lines = decoder.decode(frame).replace(/\r?\n\r?\n$/, "").split(/\r?\n/, 4);
          if (lines.length === 4) throw eventStreamError("Builder v2 returned an invalid event frame");
          const json = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
          if (json) {
            let event: V2Event;
            try { event = JSON.parse(json) as V2Event; }
            catch { throw eventStreamError("Builder v2 returned an invalid event"); }
            if (!event || !Number.isSafeInteger(event.seq) || event.seq < 1 || typeof event.type !== "string") {
              throw eventStreamError("Builder v2 returned an invalid event");
            }
            events.push(event);
          } else {
            for (const line of lines) if (line.startsWith(":")) comments.push(line);
          }
          if (++count === NATIVE_EVENT_BATCH_FRAMES) {
            if (events.length || comments.length) yield { events, comments };
            events = [];
            comments = [];
            count = 0;
          }
        }
        if (start < chunk.byteLength) append(chunk.subarray(start));
        if (events.length || comments.length) yield { events, comments };
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

interface V2Message {
  seq: number;
  runId: string | null;
  role: "user" | "assistant" | "system" | "tool";
  createdAt: number;
  content: {
    text?: string;
    meta?: { v1?: Message };
    toolCalls?: { id: string; name: string; args: Record<string, unknown> }[];
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    stopReason?: string;
    errorMessage?: string;
  };
}

interface V2File {
  path: string;
  commit: string;
  contentType: string;
}

type PromptFile = ({ url: string } | { data: Uint8Array }) & { name?: string; contentType?: string };

/**
 * Detect raster image MIME type from magic bytes (PNG, JPEG, GIF, WebP), falling back to the declared MIME
 * (stripped of parameters) or `application/octet-stream`. CamelRun v2 validates image bytes against the declared
 * MIME type and rejects mismatches (e.g. a JPEG named `.png` with `image/png`) with `422 attachment_invalid`.
 */
export function sniffImageMime(bytes: Uint8Array, fallback?: string): string {
  if (bytes.byteLength >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.byteLength >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return "image/gif";
  }
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  const declared = fallback?.split(";")[0]?.trim().toLowerCase();
  return declared || "application/octet-stream";
}

interface V2Read {
  commit: string;
  size: number;
  content: string | null;
  base64: string | null;
}

function spendLimitOf(error: { code?: unknown } | null | undefined): "run" | "credit" | "end_user" | null {
  if (error?.code === "spend_limit_exceeded" || error?.code === "run_spend_limit_exceeded" || error?.code === "spend_limit") return "run";
  if (error?.code === "insufficient_credits") return "credit";
  if (error?.code === "end_user_credit") return "end_user";
  return null;
}

function isExpectedInputClosure(error: { code?: unknown } | null | undefined): boolean {
  return error?.code === "input_expired" || error?.code === "superseded";
}

export function v2RecordFromRun(run: V2Run, id = run.idempotencyKey ?? run.id): RequestRecord {
  const status = run.status;
  const state = status === "queued" || status === "running" ? "running" : "completed";
  const spendLimit = spendLimitOf(run.error);
  const stopped = spendLimit ? "spend_limit"
    : run.error?.code === "turn_limit" ? "turn_limit"
    : status === "input_required" || status === "cancelled" ? status : undefined;
  return {
    id, state, method: "prompt", startedAt: run.startedAt,
    ...(status === "queued" ? {} : { began: run.startedAt }),
    ...(status === "completed" || status === "failed" || status === "input_required" ? { status } : {}),
    ...(stopped ? { stopped } : {}),
    ...(run.error ? { error: run.error.message } : {}),
    ...(state === "completed" ? { outcome: { result: {
      reply: run.text, output: run.output, usage: run.usage,
      ...(Array.isArray((run as { presented?: unknown }).presented) ? { presented: (run as { presented?: unknown }).presented } : {}),
      ...(stopped ? { stopped } : {}),
      ...(spendLimit ? { code: spendLimit === "end_user" ? "end_user_credit" : "spend_limit", limit: spendLimit, error: run.error!.message }
        : run.error ? { code: run.error.code, error: run.error.message } : {}),
    } } } : {}),
  };
}
const record = v2RecordFromRun;

function workspacePath(path: string) {
  if (!path.startsWith("/workspace/") || !AGENT_FILE_PATH.test(path) || path.includes("\\")) {
    throw new CamelRunError(400, "Invalid builder workspace path", "invalid_path");
  }
  return path.slice("/workspace/".length);
}

function toolName(name: string) {
  return name.startsWith("bot__") ? name : name.replace(/^camel_bots__/, "bot__");
}

function streamingTurn(timestamp = Date.now(), text?: string) {
  return { messages: [], partial: { role: "assistant", content: text ? [{ type: "text", text }] : [], provider: "camelRun", model: "v2", stopReason: "stop", timestamp } };
}

function failureFrame(requestId: string): EventFrame {
  return { id: "", data: { type: "event", requestId, event: { type: "builder_run_failed", requestId } } };
}

function projectMessage(row: V2Message, requestId?: string): Message {
  if (row.content.meta?.v1) return row.content.meta.v1;
  const timestamp = row.createdAt;
  const text = row.content.text ?? "";
  if (row.role === "user") return { role: "user", content: text, timestamp, ...(requestId ? { requestId } : {}) };
  if (row.role === "system") return { role: "system", content: text, timestamp };
  if (row.role === "tool") {
    return {
      role: "toolResult", toolCallId: row.content.toolCallId ?? "", toolName: toolName(row.content.toolName ?? ""),
      content: [{ type: "text", text }], isError: row.content.isError ?? false, timestamp,
    };
  }
  const content: Extract<Message, { role: "assistant" }>["content"] = text ? [{ type: "text", text }] : [];
  for (const call of row.content.toolCalls ?? []) {
    content.push({ type: "toolCall", id: call.id, name: toolName(call.name), arguments: call.args });
  }
  const rawStop = row.content.stopReason;
  const stopReason = rawStop === "aborted" || rawStop === "error" || rawStop === "length" || rawStop === "stop" || rawStop === "toolUse"
    ? rawStop
    : row.content.toolCalls?.length ? "toolUse" : "stop";
  return {
    role: "assistant",
    content,
    provider: "camelRun",
    model: "v2",
    stopReason,
    ...(stopReason === "error" && row.content.errorMessage ? { errorMessage: row.content.errorMessage } : {}),
    timestamp,
  };
}

async function builderRequest<T>(fetcher: typeof fetch, apiKey: string, method: string, path: string, body?: unknown, signal?: AbortSignal, baseUrl = BUILDER_V2_RUNTIME, readJson: ReadBuilderJson = response => response.json()): Promise<T> {
  const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
  const request = async () => {
    const response = await fetcher(baseUrl.replace(/\/+$/, "") + path, {
      method,
      headers: {
        authorization: "Bearer " + apiKey,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: deadline,
      redirect: "error",
    });
    if (!response.ok) {
      const payload = await readJson(response, deadline).catch(() => null) as { error?: { code?: string; message?: string } | string; code?: string } | null;
      const errObj = payload?.error && typeof payload.error === "object" ? payload.error : null;
      const msg = errObj?.message ?? (typeof payload?.error === "string" ? payload.error : undefined) ?? "Builder v2 returned HTTP " + response.status;
      throw new CamelRunError(response.status, msg, errObj?.code ?? payload?.code);
    }
    return readJson(response, deadline) as Promise<T>;
  };
  if (method !== "GET") return request();
  const operation = path === "/billing" ? "billing" : path.includes("/history?") ? "history" : path.includes("/runs/") ? "request"
    : path.endsWith("/inputs") ? "inputs" : path.includes("/repos/") ? "repo" : "state";
  return readBuilder(operation, deadline, request);
}

/** The server-side client for the one builder. The v2 tenant key stays here. */
export class BuilderV2 {
  readonly config: BuilderV2Config;
  readonly publicAgentId: string;
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly credits?: EndUserCredits;
  private readonly approvals?: Pick<BuilderApprovals, "record">;
  private readonly agentPath: string;
  private readonly runKeys = new Map<string, string>();
  private repo?: { repoId: string; branch: string };

  constructor(config: BuilderV2Config, fetcher: typeof fetch = fetch, credits?: EndUserCredits, approvals?: Pick<BuilderApprovals, "record">) {
    this.config = config;
    this.publicAgentId = config.legacyAgentId ?? config.agentId;
    this.baseUrl = v2RuntimeUrl(config);
    this.fetcher = fetcher;
    this.credits = credits;
    this.approvals = approvals;
    this.agentPath = "/agents/" + encodeURIComponent(config.agentId);
  }

  /** Upsert a CamelRun v2 definition (`PUT /v2/definitions/:slug`). */
  static async upsertDefinition(tenant: BuilderV2Tenant, slug: string, setup: Record<string, unknown>, fetcher = fetch): Promise<{ slug: string }> {
    return builderRequest<{ slug: string }>(fetcher, tenant.apiKey, "PUT", "/definitions/" + encodeURIComponent(slug), setup, undefined, v2RuntimeUrl(tenant));
  }

  /** Upsert a CamelRun v2 agent (`PUT /v2/agents/:key`) without creating a separate workspace repo (e.g. when binding an explicit `repoId` or syncing a definition). */
  static async upsertAgent(tenant: BuilderV2Tenant, key: string, setup: V2AgentUpsert, fetcher = fetch): Promise<{ id: string; agentToken?: string; repoId?: string | null }> {
    const res = await builderRequest<{ id: string; agentToken?: string; repoId?: string | null }>(fetcher, tenant.apiKey, "PUT", "/agents/" + encodeURIComponent(key), setup, undefined, v2RuntimeUrl(tenant));
    if (typeof res.id !== "string" || !res.id) throw new Error("Builder v2 did not return an agent ID");
    return res;
  }

  /** Provision by stable owner key and return its id + scoped agent token. The repository must be ready before the app admits the first turn. */
  static async provisionWithToken(tenant: BuilderV2Tenant, key: string, setup: V2AgentUpsert, fetcher = fetch): Promise<{ id: string; agentToken?: string }> {
    const { id, agentToken } = await BuilderV2.upsertAgent(tenant, key, setup, fetcher);
    const { repoId } = await builderRequest<{ repoId?: string }>(fetcher, tenant.apiKey, "PUT", `/agents/${encodeURIComponent(id)}/repo`, undefined, undefined, v2RuntimeUrl(tenant));
    if (!repoId) throw new Error("Builder v2 did not return a workspace repository");
    return { id, ...(typeof agentToken === "string" && agentToken ? { agentToken } : {}) };
  }

  /** Provision by stable owner key. The repository must be ready before the app admits the first turn. */
  static async provision(tenant: BuilderV2Tenant, key: string, setup: V2AgentUpsert, fetcher = fetch): Promise<string> {
    return (await BuilderV2.provisionWithToken(tenant, key, setup, fetcher)).id;
  }

  /** Fetch agent state by id or key (`GET /v2/agents/:idOrKey`). */
  static async getState(tenant: BuilderV2Tenant, idOrKey: string, fetcher = fetch): Promise<{ id: string; key: string; repoId?: string | null; messageCount?: number; status?: string; activeRunId?: string | null }> {
    return builderRequest(fetcher, tenant.apiKey, "GET", "/agents/" + encodeURIComponent(idOrKey), undefined, undefined, v2RuntimeUrl(tenant));
  }

  /** Fetch a history page by id or key (`GET /v2/agents/:idOrKey/history`). */
  static async getHistoryPage(tenant: BuilderV2Tenant, idOrKey: string, query: { after?: number; before?: number | "latest"; limit?: number }, fetcher = fetch): Promise<{ messages: V2Message[]; nextAfter: number; nextBefore?: number | null }> {
    const params = new URLSearchParams();
    if (query.after !== undefined) params.set("after", String(query.after));
    if (query.before !== undefined) params.set("before", String(query.before));
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    return builderRequest(fetcher, tenant.apiKey, "GET", `/agents/${encodeURIComponent(idOrKey)}/history?${params.toString()}`, undefined, undefined, v2RuntimeUrl(tenant));
  }

  /** Import legacy/v1 or exported messages into a CamelRun v2 agent (`POST /v2/agents/:idOrKey/import-history`). */
  static async importHistory(
    tenant: BuilderV2Tenant,
    idOrKey: string,
    body: { messages?: unknown[]; append?: boolean; compaction?: unknown; appendFromAgentId?: string | null },
    fetcher = fetch,
  ): Promise<{ imported: number; appendedFromSource: number; alreadyImported: boolean; messageCount: number }> {
    return builderRequest(fetcher, tenant.apiKey, "POST", `/agents/${encodeURIComponent(idOrKey)}/import-history`, body, undefined, v2RuntimeUrl(tenant));
  }

  private call<T>(path: string, body?: unknown, signal?: AbortSignal, readJson?: ReadBuilderJson): Promise<T> {
    return builderRequest(this.fetcher, this.config.apiKey, body === undefined ? "GET" : "POST", path, body, signal, this.baseUrl, readJson);
  }

  private state(signal?: AbortSignal, readJson?: ReadBuilderJson) {
    return this.call<V2State>(this.agentPath, undefined, signal, readJson);
  }

  private readonly readChatRunJson: ReadBuilderJson = async (response, signal) => {
    if (!response.body) return response.json();
    const tooLarge = (size: number) => {
      limitHit("builder_v2_chat_run_json_bytes", null, this.config.owner, size);
      return eventStreamError("Builder v2 returned too much run data. Reload the chat to read its saved history.");
    };
    const length = Number(response.headers.get("content-length"));
    if (length > CHAT_RUN_JSON_MAX_BYTES) {
      void response.body.cancel().catch(() => {});
      throw tooLarge(length);
    }
    let bytes = 0;
    const metered = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > CHAT_RUN_JSON_MAX_BYTES) throw tooLarge(bytes);
        controller.enqueue(chunk);
      },
    });
    return new Response(response.body.pipeThrough(metered, { signal })).json();
  };

  private remember(run: Pick<V2Run, "id" | "idempotencyKey">) {
    const key = run.idempotencyKey ?? run.id;
    this.runKeys.set(run.id, key);
    if (this.runKeys.size > 256) this.runKeys.delete(this.runKeys.keys().next().value!);
    return key;
  }

  private async key(id: string, signal?: AbortSignal): Promise<string> {
    const cached = this.runKeys.get(id);
    if (cached !== undefined) return cached;
    try {
      return this.remember(await this.call<V2Run>(
        this.agentPath + "/runs/" + encodeURIComponent(id), undefined, signal, this.readChatRunJson,
      ));
    } catch (error) {
      if (error instanceof CamelRunError && error.status === 404) return this.remember({ id, idempotencyKey: null });
      throw error;
    }
  }

  /** The stored request key of the signed native run, for tool authorization. */
  async toolRequestKey(id: string, signal: AbortSignal): Promise<string | null> {
    const run = await this.call<V2Run>(this.agentPath + "/runs/" + encodeURIComponent(id), undefined, signal);
    if (run?.id !== id || run.agentId !== this.config.agentId || (run.idempotencyKey !== null && typeof run.idempotencyKey !== "string")) {
      throw new CamelRunError(502, "Could not verify the builder's current run");
    }
    return run.idempotencyKey;
  }

  /** The user prompt text that triggered `runId`, read from recent history. */
  async promptTextOfRun(runId: string, signal?: AbortSignal): Promise<string | undefined> {
    const page = await this.call<{ messages: V2Message[] }>(
      this.agentPath + "/history?before=latest&limit=30", undefined, signal,
    );
    const match = [...(page.messages ?? [])].reverse().find(m => m.role === "user" && m.runId === runId);
    return match?.content?.text;
  }

  async send(input: { text: string; requestId: string; whileRunning?: "queue" | "steer"; files?: V2File[]; spendLimit?: { usd: number } }, signal?: AbortSignal) {
    const run = await this.start(input, signal);
    return record(run, this.remember(run));
  }

  async sendManagerNotice(input: { text: string; requestId: string }, signal: AbortSignal) {
    const run = await this.start({ ...input, whileRunning: "queue", supersedeInputs: false }, signal, this.config.owner);
    if (!run?.id || run.agentId !== this.config.agentId || run.idempotencyKey !== input.requestId || run.actor !== this.config.owner) {
      throw new CamelRunError(502, "Could not verify delivery of the manager's answer");
    }
  }

  private settleRun(run: V2Run) {
    if (!this.credits?.settleV2Run || !this.config.owner) return;
    if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") return;
    const costUsd = Number(run.usage?.costUsd ?? 0);
    void this.credits.settleV2Run(run.id, this.config.owner, BUILDER_BUCKET, costUsd, this.config.agentId, run.startedAt).catch(error => {
      console.error(JSON.stringify({ type: "local_credit_v2_settle_failed", owner: this.config.owner, run: run.id, error: (error as Error).message }));
    });
  }

  private async start(input: { text: string; requestId: string; whileRunning?: "queue" | "steer"; supersedeInputs?: boolean; files?: V2File[]; spendLimit?: { usd: number } }, signal?: AbortSignal, actor?: string) {
    let spendLimitUsd = input.spendLimit?.usd;
    if (this.credits?.remaining && this.config.owner) {
      const rem = await this.credits.remaining(this.config.owner, BUILDER_BUCKET);
      if (!rem.allowed && !actor) throw creditError(rem.refusal!);
      if (rem.enabled) {
        const cap = rem.allowed ? this.credits.gptSpendLimitUsd(rem.rawUsd) : 0.05;
        spendLimitUsd = spendLimitUsd === undefined ? cap : Math.min(spendLimitUsd, cap);
      }
    }
    const whileRunning = spendLimitUsd !== undefined && input.whileRunning === "steer" ? "queue" : input.whileRunning;
    const run = await this.call<V2Run>(this.agentPath + "/runs", {
      prompt: input.text, idempotencyKey: input.requestId, whileRunning,
      ...(input.supersedeInputs === false ? { supersedeInputs: false } : {}),
      files: input.files, spendLimitUsd, actor, wait: false,
    }, signal);
    if (this.credits?.trackV2Run && this.config.owner && run?.id) {
      void this.credits.trackV2Run(run.id, this.config.agentId, this.config.owner, BUILDER_BUCKET).catch(error => {
        console.error(JSON.stringify({ type: "local_credit_v2_track_failed", owner: this.config.owner, run: run.id, error: (error as Error).message }));
      });
    }
    return run;
  }

  async request(id: string, wait = 0, signal?: AbortSignal): Promise<RequestRecord> {
    const deadline = Date.now() + wait * 1000;
    for (;;) {
      const run = await this.call<V2Run>(
        this.agentPath + "/runs/" + encodeURIComponent(id) + "?by=idempotency-key", undefined, signal,
      );
      this.remember(run);
      this.settleRun(run);
      const result = record(run, id);
      if (result.state !== "running" || Date.now() >= deadline) return result;
      await pause(Math.min(deadline - Date.now(), 500), undefined, { signal });
    }
  }

  private input(input: V2Input, requestId: string, startedAt: number): AgentInput {
    const { prompt } = input;
    const status = input.status === "denied" ? "declined" : input.status;
    const promptQuestions = (prompt as { questions?: Array<{ question: string; header?: string; options?: Array<{ label: string; description?: string }>; multiSelect?: boolean; allowOther?: boolean }> }).questions;
    const question = input.kind === "question" && !prompt.elicitation ? prompt.question : undefined;
    return {
      id: input.id, agent: this.publicAgentId, requestId, toolCallId: input.toolCallId,
      kind: input.kind === "approval" ? "approval" : prompt.elicitation?.mode ?? "question",
      message: prompt.message ?? prompt.question ?? "",
      detail: {
        tool: prompt.tool ? toolName(prompt.tool) : undefined, arguments: prompt.args, url: prompt.elicitation?.url,
        requestedSchema: prompt.elicitation?.requestedSchema,
        ...(Array.isArray(promptQuestions) && promptQuestions.length
          ? { questions: promptQuestions.map(q => ({ ...q, options: q.options ?? [], multiSelect: q.multiSelect ?? false, allowOther: q.allowOther ?? true })) }
          : question ? { questions: [{
            question, options: (prompt.options ?? []).map(label => ({ label })), multiSelect: false, allowOther: true,
          }] } : {}),
      },
      responders: { audience: [this.config.owner] },
      state: status === "pending" && input.expiresAt <= Date.now() ? "expired" : status,
      createdAt: startedAt, expiresAt: input.expiresAt,
    };
  }

  async pendingInputs(signal?: AbortSignal): Promise<AgentInput[]> {
    const { runs } = await this.call<{ runs: V2Run[] }>(this.agentPath + "/inputs", undefined, signal);
    return runs.flatMap(run => run.inputs.map(input => this.input(input, this.remember(run), run.startedAt)))
      .filter(input => input.state === "pending");
  }

  async answer(id: string, answer: { action: "accept" | "decline" | "cancel"; content?: unknown }, signal?: AbortSignal) {
    let content = answer.content;
    if (answer.action === "accept" && content && typeof content === "object" && "answers" in content) {
      const pending = (await this.pendingInputs(signal)).find(input => input.id === id);
      const questions = pending?.detail.questions;
      const question = questions?.length === 1 ? questions[0]?.question : undefined;
      if (question && content.answers && typeof content.answers === "object") {
        content = (content.answers as Record<string, unknown>)[question];
      }
    }
    // Recorded first: the approved tool call checks it (BuilderApprovals), and may run as soon as camelRun has the answer.
    if (answer.action === "accept") await this.approvals?.record(this.config.owner, this.config.agentId, id);
    const run = await this.call<V2Run>(this.agentPath + "/inputs/" + encodeURIComponent(id), {
      approved: answer.action === "accept", answer: content, actor: this.config.owner, wait: false,
    }, signal);
    const input = run.inputs.find(input => input.id === id);
    if (!input) throw new CamelRunError(502, "Builder v2 did not return the answered input");
    return { input: this.input(input, this.remember(run), run.startedAt) };
  }

  abort(signal?: AbortSignal) {
    return this.call(this.agentPath + "/abort", {}, signal);
  }

  async delete(signal?: AbortSignal) {
    try {
      await builderRequest(this.fetcher, this.config.apiKey, "DELETE", this.agentPath, undefined, signal, this.baseUrl);
    } catch (error) {
      if (error instanceof CamelRunError && error.status === 404) return;
      throw error;
    }
  }

  billing(signal?: AbortSignal) {
    return this.call<{ balanceUsd: number; usage: Array<{ day: string; costUsd: number }> }>("/billing", undefined, signal);
  }

  async history(before: string, limit: number, signal?: AbortSignal) {
    const query = new URLSearchParams({ before, limit: String(limit) });
    const page = await this.call<{ messages: V2Message[]; nextBefore: number | null }>(
      this.agentPath + "/history?" + query, undefined, signal,
    );
    const keys = new Map<string, Promise<string>>();
    return {
      entries: await Promise.all(page.messages.map(async row => {
        if (row.role !== "user" || row.content.meta?.v1 || !row.runId) {
          return { index: row.seq, message: projectMessage(row) };
        }
        if (!keys.has(row.runId)) keys.set(row.runId, this.key(row.runId, signal));
        return { index: row.seq, message: projectMessage(row, await keys.get(row.runId)) };
      })),
      next: page.nextBefore,
    };
  }

  private async activeRun(state: V2State, signal?: AbortSignal, readJson?: ReadBuilderJson): Promise<V2Run | null> {
    if (!state.activeRunId) return null;
    return state.lastRun?.id === state.activeRunId ? state.lastRun : this.call<V2Run>(
      this.agentPath + "/runs/" + encodeURIComponent(state.activeRunId), undefined, signal, readJson,
    );
  }

  private async active(state: V2State, signal?: AbortSignal) {
    const run = await this.activeRun(state, signal);
    return run ? record(run, this.remember(run)) : null;
  }

  async busy(signal?: AbortSignal): Promise<boolean> {
    try {
      const state = await this.state(signal);
      return Boolean(state.activeRunId) || state.lastRun?.status === "queued" || state.lastRun?.status === "running";
    } catch (error) {
      if (error instanceof CamelRunError && error.status === 404) return false;
      throw error;
    }
  }

  async chatState(signal?: AbortSignal) {
    const active = await this.active(await this.state(signal), signal);
    return { requests: active ? [active] : [] };
  }

  private async eventFrames(event: V2Event, signal?: AbortSignal): Promise<EventFrame[]> {
    if (!event.runId) return [];
    const id = String(event.seq);
    const requestId = await this.key(event.runId, signal);
    const frame = (body: Record<string, unknown>): EventFrame => ({ id, data: { type: "event", requestId, event: body } });
    switch (event.type) {
      case "text_delta":
        return [frame({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: event.data.delta } })];
      case "tool_call_start":
        return [frame({ type: "tool_execution_start", toolCallId: event.data.callId, toolName: toolName(String(event.data.name)), args: event.data.args })];
      case "tool_call_end":
        return [frame({
          type: "tool_execution_end", toolCallId: event.data.callId, toolName: toolName(String(event.data.name)), isError: !event.data.ok,
          ...(event.data.result !== undefined ? { result: event.data.result } : {}),
        })];
      case "file_presented":
        return [frame({
          type: "file_presented",
          file: event.data.file,
          ...(typeof event.data.url === "string" ? { url: event.data.url } : {}),
          ...(typeof event.data.expiresAt === "number" ? { expiresAt: event.data.expiresAt } : {}),
        })];
      case "input_required": {
        const nested = event.data.input as Partial<V2Input> | undefined;
        const raw: Partial<V2Input> & { inputId?: string } = nested && typeof nested === "object"
          ? nested
          : (event.data as Partial<V2Input> & { inputId?: string });
        if (!raw?.prompt || typeof raw.prompt !== "object") {
          return [{ id: "", data: { type: "snapshot" } }, { id, data: { type: "response", id: requestId } }];
        }
        const normalized: V2Input = {
          id: String(raw.id ?? raw.inputId ?? ""),
          toolCallId: String(raw.toolCallId ?? ""),
          kind: raw.kind === "approval" ? "approval" : "question",
          prompt: raw.prompt,
          status: raw.status ?? "pending",
          expiresAt: typeof raw.expiresAt === "number" ? raw.expiresAt : Date.now() + 900_000,
        };
        const input = this.input(normalized, requestId, event.createdAt ?? Date.now());
        return [{ id: "", data: { type: "snapshot" } }, frame({ type: "input_required", input }), { id, data: { type: "response", id: requestId } }];
      }
      case "input_resolved":
        return [frame({ type: "input_resolved", id: event.data.id ?? event.data.inputId, state: event.data.status === "denied" ? "declined" : event.data.status })];
      case "run_started":
      case "run_resumed":
        return [{ id, data: { type: "snapshot", requestId, turn: streamingTurn(event.createdAt) } }];
      case "run_completed":
      case "run_failed":
      case "run_cancelled": {
        if (this.credits?.settleV2Run && this.config.owner) {
          const usageCost = Number((event.data.usage as { costUsd?: unknown } | undefined)?.costUsd ?? Number.NaN);
          if (Number.isFinite(usageCost)) {
            const startedAt = typeof event.data.startedAt === "number" ? event.data.startedAt : event.createdAt;
            // A failed settle is logged, never lost: the tracked run stays in end_user_v2_runs for the sweep (credits.sweepV2Runs).
            void this.credits.settleV2Run(event.runId, this.config.owner, BUILDER_BUCKET, usageCost, this.config.agentId, startedAt)
              .catch(error => console.error(JSON.stringify({ type: "local_credit_v2_settle_failed", run: event.runId, owner: this.config.owner, error: (error as Error).message })));
          } else {
            // A failed read is logged, never lost: the tracked run stays in end_user_v2_runs for the sweep.
            void this.call<V2Run>(this.agentPath + "/runs/" + encodeURIComponent(event.runId), undefined, AbortSignal.timeout(10_000))
              .then(run => this.settleRun(run), error => console.error(JSON.stringify({ type: "local_credit_v2_settle_read_failed", run: event.runId, owner: this.config.owner, error: (error as Error).message })));
          }
        }
        const runError = event.type === "run_failed"
          ? (event.data.error as { code?: string; message?: string } | undefined)
          : undefined;
        const spendLimit = spendLimitOf(runError);
        const expectedStop = isExpectedInputClosure(runError);
        const outcome = event.type !== "run_failed" ? undefined
          : spendLimit
            ? { result: { stopped: "spend_limit", code: "spend_limit", limit: spendLimit, ...(runError?.message ? { error: runError.message } : {}) } }
            : { error: runError?.message };
        return [
          { id: "", data: { type: "snapshot" } },
          ...(event.type === "run_failed" && !spendLimit && !expectedStop ? [failureFrame(requestId)] : []),
          { id, data: {
            type: "response", id: requestId,
            ...(outcome ? { outcome } : {}),
          } },
        ];
      }
      default: return [];
    }
  }

  private async eventPage(after: string, signal?: AbortSignal) {
    const page = await this.call<EventPage>(
      this.agentPath + "/events?after=" + encodeURIComponent(after), undefined, signal,
    );
    if (!Array.isArray(page.events) || !Number.isSafeInteger(page.nextAfter) || page.nextAfter < 0 ||
        (after !== "latest" && page.nextAfter < Number(after))) throw eventStreamError("Builder v2 returned an invalid event cursor");
    return page;
  }

  private async projectEvents(events: V2Event[], signal?: AbortSignal) {
    const frames: EventFrame[] = [];
    const refresh = events.findLast(event => event.type === "tool_call_start" || event.type === "tool_call_end");
    for (const event of events) {
      // The worker persists the call before execution and its result before reporting completion.
      if (event === refresh) frames.push({ id: "", data: { type: "snapshot", turn: streamingTurn(event.createdAt) } });
      frames.push(...await this.eventFrames(event, signal));
    }
    return frames;
  }

  private async firstEvents(signal?: AbortSignal, { replayTail = false, readState }: { replayTail?: boolean; readState?: ReadBuilderJson } = {}): Promise<ChatEventPage> {
    const latestSeq = (await this.eventPage("latest", signal)).nextAfter;
    let cursor = String(latestSeq);
    const state = await this.state(signal, readState);
    const run = await this.activeRun(state, signal, readState);
    // camelRun records a run's end, then settles its usage and only then clears activeRunId. A run it still names active
    // but that has ended is the last run: its end is already behind latestSeq, so a browser told it is running would show
    // "working" until the next run ends.
    const active = run && (run.status === "queued" || run.status === "running") ? record(run, this.remember(run)) : null;
    const last = run && !active ? run : state.lastRun;
    const targetRunId = active?.id ?? last?.id;
    const events: EventFrame[] = [{
      id: cursor, data: {
        type: "snapshot", requestId: active?.id,
        ...(active ? { turn: streamingTurn(active.startedAt) } : {}),
      },
    }];
    // For server-side turn/DM watchers (`replayTail`), replay bounded tail events of the active/latest run
    // so early events (e.g. `file_presented`) are never dropped. Events can land between the `latest`
    // read and the state read, even when `latest` returned zero.
    let replayedEnd = false;
    if (replayTail && targetRunId) {
      const tail = await this.eventPage(String(Math.max(0, latestSeq - 200)), signal);
      cursor = String(Math.max(latestSeq, tail.nextAfter));
      const mine = tail.events.filter(event => event.runId === targetRunId);
      if (mine.length) {
        const projected = await this.projectEvents(mine, signal);
        events.push(...projected);
        replayedEnd = projected.some(frame => (frame.data as { type?: string }).type === "response");
      }
    }
    if (last && !active && last.status !== "queued" && !replayedEnd) {
      this.settleRun(last);
      const result = record(last, this.remember(last));
      if (last.status === "failed" && result.stopped !== "spend_limit" && !isExpectedInputClosure(last.error)) {
        events.push(failureFrame(result.id));
      }
      events.push({ id: cursor, data: { type: "response", id: result.id, outcome: result.outcome } });
    }
    return { cursor, events };
  }

  private async followEvents(after: string, signal: AbortSignal) {
    const handshake = new AbortController();
    // The timeout covers opening the response. The body stays live until downstream cancels.
    const opening = setTimeout(() => handshake.abort(), 30_000);
    try {
      const response = await this.fetcher(this.baseUrl + this.agentPath + "/events?after=" + encodeURIComponent(after) + "&follow=1", {
        method: "GET", headers: { authorization: "Bearer " + this.config.apiKey, accept: "text/event-stream" },
        signal: AbortSignal.any([signal, handshake.signal]), redirect: "error",
      });
      if (signal.aborted || handshake.signal.aborted || !response.ok || !response.body ||
          response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/event-stream") {
        void response.body?.cancel().catch(() => {});
        signal.throwIfAborted();
        if (!handshake.signal.aborted && (response.status === 401 || response.status === 403)) {
          throw new CamelRunError(response.status, "Builder v2 denied access to the event stream", "builder_v2_event_stream");
        }
        if (!handshake.signal.aborted && response.status === 404) {
          throw new CamelRunError(404, "Unknown agent", "NOT_FOUND");
        }
        throw eventStreamError("Could not open the builder v2 event stream");
      }
      return response.body;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CamelRunError) throw error;
      throw eventStreamError("Could not open the builder v2 event stream");
    } finally {
      clearTimeout(opening);
    }
  }

  async events(cursor: string | null, wait: number, signal?: AbortSignal, options?: { replayTail?: boolean }): Promise<ChatEventPage> {
    if (cursor === null) return this.firstEvents(signal, options);
    if (wait <= 0) {
      const page = await this.eventPage(cursor, signal);
      return { cursor: String(page.nextAfter), events: await this.projectEvents(page.events, signal) };
    }
    const deadline = new AbortController();
    const polling = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(), wait * 1000);
    try {
      const page = await this.eventPage(cursor, polling);
      const next = String(page.nextAfter);
      if (page.events.length) {
        clearTimeout(timer);
        return { cursor: next, events: await this.projectEvents(page.events, signal) };
      }
      const body = await this.followEvents(next, polling);
      let fresh: V2Event[] | null = null;
      try {
        for await (const batch of readNativeEvents(body, polling, this.config.owner)) {
          const unseen = batch.events.filter(event => event.seq > Number(next));
          if (!unseen.length) continue;
          fresh = unseen;
          clearTimeout(timer);
          break;
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (!deadline.signal.aborted) throw error;
      }
      signal?.throwIfAborted();
      if (fresh) {
        const maxSeq = fresh.reduce((max, event) => Math.max(max, event.seq), Number(next));
        return { cursor: String(maxSeq), events: await this.projectEvents(fresh, signal) };
      }
      // At idle expiry, read once in case events were persisted before their socket notification arrived.
      const final = await this.eventPage(next, signal);
      return { cursor: String(final.nextAfter), events: await this.projectEvents(final.events, signal) };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof CamelRunError) throw error;
      console.error(JSON.stringify({
        type: "builder_v2_events_error",
        agent: this.config.agentId,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      }));
      throw eventStreamError("Could not read builder v2 events");
    } finally {
      clearTimeout(timer);
      deadline.abort();
    }
  }

  async prompt(input: { text: string; requestId: string; files?: PromptFile[]; spendLimit?: { usd: number } }, signal?: AbortSignal) {
    const attachments = input.files ?? [];
    if (!attachments.length) return this.send({ text: input.text, requestId: input.requestId, spendLimit: input.spendLimit }, signal);
    const folder = "uploads/" + input.requestId;
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(input.requestId)) throw new CamelRunError(400, "Invalid request ID");
    try { return await this.request(input.requestId, 0, signal); }
    catch (error) {
      if (!(error instanceof CamelRunError) || error.status !== 404 || error.code !== "run_not_found") throw error;
    }
    const files: V2File[] = [];
    const names = new Set<string>();
    const puts = [];
    for (const file of attachments) {
      const base = file.name?.replace(/[^\w.-]+/g, "_").replace(/^[._]+/, "").slice(-80) || "file";
      let name = base;
      for (let n = 2; names.has(name); n++) name = base.replace(/(\.[^.]*)?$/, extension => "-" + n + extension);
      names.add(name);
      const path = folder + "/" + name;
      const downloaded = "url" in file ? await this.downloadDiscordFile(file.url, signal) : { data: file.data, contentType: undefined };
      const contentType = sniffImageMime(downloaded.data, file.contentType ?? downloaded.contentType ?? undefined);
      puts.push({ path, base64: Buffer.from(downloaded.data).toString("base64") });
      files.push({ path, contentType, commit: "" });
    }
    const commit = await this.write(puts, signal);
    for (const file of files) file.commit = commit;
    const listed = files.map(file => "/workspace/" + file.path).join("\n");
    return this.send({ ...input, text: (input.text || "(sent attachments)") + "\n\nAttachments in workspace:\n" + listed, files }, signal);
  }

  private async downloadDiscordFile(value: string, signal?: AbortSignal) {
    const url = new URL(value);
    if (!["https://cdn.discordapp.com", "https://media.discordapp.net"].includes(url.origin) || url.username || url.password || !url.pathname.startsWith("/attachments/")) {
      throw new CamelRunError(400, "Only Discord attachments can be fetched for this builder");
    }
    const response = await this.fetcher(url, {
      redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    if (!response.ok || !response.body) throw new CamelRunError(502, "Discord could not serve that attachment");
    const max = 20 * 1024 * 1024;
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) throw new CamelRunError(413, "Discord attachment exceeds the file size limit");
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    return { data: Buffer.concat(chunks, size), contentType: response.headers.get("content-type") };
  }

  private async ensureRepo(signal?: AbortSignal): Promise<{ repoId: string; branch: string }> {
    if (this.repo) return this.repo;
    const state = await this.state(signal);
    let repoId = state.repoId;
    let branch = state.branch || "refs/heads/main";
    if (!repoId) {
      const provisioned = await builderRequest<{ repoId?: string | null; branch?: string | null }>(
        this.fetcher,
        this.config.apiKey,
        "PUT",
        `${this.agentPath}/repo`,
        undefined,
        signal,
        this.baseUrl,
      );
      repoId = provisioned.repoId ?? null;
      if (provisioned.branch) branch = provisioned.branch;
    }
    if (!repoId) throw new CamelRunError(503, "Builder v2 has no workspace configured", "workspace_missing");
    this.repo = { repoId, branch };
    return this.repo;
  }

  private async write(puts: Array<{ path: string; base64: string }>, signal?: AbortSignal, deletes?: string[]) {
    const { repoId, branch } = await this.ensureRepo(signal);
    const result = await this.call<{ commit: string }>("/repos/" + encodeURIComponent(repoId) + "/write", {
      ref: branch, puts, deletes, message: "Builder attachment",
    }, signal);
    return result.commit;
  }

  async putFiles(puts: Array<{ path: string; data: Uint8Array }>, deletes: string[]) {
    return this.write(puts.map(({ path, data }) => ({ path, base64: Buffer.from(data).toString("base64") })), undefined, deletes);
  }

  async upload(folder: string, name: string, data: Uint8Array, contentType: string, signal?: AbortSignal): Promise<V2File> {
    const safe = name.replace(/[^\w.-]+/g, "_").replace(/^[._]+/, "").slice(-80) || "file";
    const path = folder + "/" + randomBytes(4).toString("hex") + "-" + safe;
    const commit = await this.write([{ path, base64: Buffer.from(data).toString("base64") }], signal);
    return { path: "/workspace/" + path, commit, contentType: sniffImageMime(data, contentType) };
  }

  async read(path: string, maxBytes: number, at?: string, signal?: AbortSignal) {
    const { repoId, branch } = await this.state(signal);
    if (!repoId) throw new CamelRunError(503, "Builder v2 has no workspace configured", "workspace_missing");
    const query = new URLSearchParams({ path: workspacePath(path), at: at ?? branch, limit: String(maxBytes + 1) });
    const result = await this.call<V2Read>("/repos/" + encodeURIComponent(repoId) + "/files?" + query, undefined, signal);
    if (result.size > maxBytes) throw new CamelRunError(413, "Builder attachment exceeds the file size limit", "file_too_large");
    const data = result.base64 === null ? Buffer.from(result.content ?? "") : Buffer.from(result.base64, "base64");
    if (data.byteLength !== result.size) throw new CamelRunError(502, "Builder v2 returned an incomplete file");
    return { data, commit: result.commit };
  }

  private async chatEvents(cursor: string | null, signal: AbortSignal) {
    const encoder = new TextEncoder();
    const closed = new AbortController();
    const watching = AbortSignal.any([signal, closed.signal]);
    const initial = cursor === null ? await this.firstEvents(watching, { readState: this.readChatRunJson }) : { cursor, events: [] };
    let after = Number(initial.cursor);
    const body = await this.followEvents(initial.cursor, watching);
    const follow = readNativeEvents(body, watching, this.config.owner);
    const stop = () => {
      closed.abort();
      if (!body.locked) void body.cancel().catch(() => {});
      void follow.return(undefined).catch(() => {});
    };
    let partial = false;
    const write = (frames: EventFrame[]): string => frames.map((frame, index) => {
      if (frame.data.type === "snapshot") partial = false;
      let start = "";
      if (!partial && frame.data.event?.type === "message_update") {
        partial = true;
        start = "data: " + JSON.stringify({ type: "event", event: {
          type: "message_start", message: { role: "assistant", content: [], timestamp: Date.now(), provider: "camelRun", model: "v2", stopReason: "stop" },
        } }) + "\n\n";
      }
      // Advance only after all browser frames for the native event are delivered.
      const id = frame.id && frames[index + 1]?.id !== frame.id ? "id: " + frame.id + "\n" : "";
      return start + id + "data: " + JSON.stringify(frame.data) + "\n\n";
    }).join("");
    let initialChunk: Uint8Array | undefined = encoder.encode("event: ready\ndata: {}\n\n" + write(initial.events));
    const stream = new ReadableStream<Uint8Array>({
      pull: async controller => {
        try {
          if (initialChunk) {
            controller.enqueue(initialChunk);
            initialChunk = undefined;
            return;
          }
          for (;;) {
            watching.throwIfAborted();
            const { done, value } = await follow.next();
            if (done) {
              // Upstream CamelRun v2 SSE closed cleanly (e.g. DO WebSocket hibernation/eviction/deploy);
              // close downstream cleanly so the browser EventSource reconnects from Last-Event-ID.
              controller.close();
              stop();
              return;
            }
            const fresh = value.events.filter(event => {
              if (event.seq <= after) return false;
              after = event.seq;
              return true;
            });
            const frames = await this.projectEvents(fresh, watching);
            const comment = value.comments.map(line => line + "\n\n").join("");
            if (!frames.length && !comment) continue;
            controller.enqueue(encoder.encode(comment + write(frames)));
            return;
          }
        } catch (error) {
          if (closed.signal.aborted) return;
          // Upstream CamelRun v2 SSE can close cleanly on DO hibernation/eviction/deploy;
          // close downstream cleanly so the browser EventSource reconnects from Last-Event-ID.
          if (signal.aborted || isStreamDisconnect(error) || isCleanStreamEnd(error)) controller.close();
          else controller.error(error);
          stop();
        }
      },
      cancel: stop,
    }, { highWaterMark: 0 });
    return new Response(stream, { headers: {
      "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no",
    } });
  }

  /** Supplies the small protocol used by the existing browser chat and keeps its credentials app-side. */
  readonly chatFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== BUILDER_V2_CHAT_ORIGIN) return Response.json({ error: "Unexpected builder chat origin" }, { status: 403 });
    const path = "/v1/agents/" + encodeURIComponent(this.publicAgentId);
    // Preserve the SDK proxy's incoming signal past the lifetime of this Request wrapper.
    const signal = init?.signal ?? (input instanceof Request && init?.signal !== null ? input.signal : request.signal);
    const cursor = request.headers.get("last-event-id");
    try {
      if (request.method === "GET" && url.pathname === path + "/credentials") {
        return Response.json({ id: this.publicAgentId, token: "builder-v2-proxy" });
      }
      if (request.method === "POST" && url.pathname === path + "/browser-tokens") {
        return Response.json({ token: "builder-v2-proxy", expiresAt: Date.now() + 900_000 });
      }
      if (request.method === "GET" && url.pathname === path + "/history") {
        return Response.json(await this.history(url.searchParams.get("before") ?? "latest", Number(url.searchParams.get("limit") ?? 50), signal));
      }
      if (request.method === "GET" && url.pathname === path + "/state") return Response.json(await this.chatState(signal));
      if (request.method === "GET" && url.pathname === path + "/inputs") return Response.json(await this.pendingInputs(signal));
      if (request.method === "GET" && url.pathname === path + "/events") {
        if (cursor !== null && (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
          throw new CamelRunError(400, "Invalid builder event cursor");
        }
        if (url.searchParams.has("poll")) {
          const wait = Number(url.searchParams.get("wait") ?? 0);
          if (!Number.isFinite(wait) || wait < 0) throw new CamelRunError(400, "Invalid builder event wait");
          return Response.json(await this.events(cursor, Math.min(25, wait), signal));
        }
        return await this.chatEvents(cursor, signal);
      }
      const fileLink = "/clients/" + encodeURIComponent(this.publicAgentId) + "/links";
      if (request.method === "POST" && url.pathname === fileLink) {
        const body = await request.json() as { path: string };
        workspacePath(body.path);
        const urlPath = "/v2-file?path=" + encodeURIComponent(body.path);
        return Response.json({ url: BUILDER_V2_CHAT_ORIGIN + urlPath, urlPath, expiresAt: Date.now() + 900_000 });
      }
      if (request.method === "POST" && url.pathname === path + "/prompt") {
        const body = await request.json() as { text: string; requestId: string; whileRunning?: "queue" | "steer"; metadata?: { v2Files?: string } };
        const files = body.metadata?.v2Files ? JSON.parse(body.metadata.v2Files) as V2File[] : undefined;
        return Response.json(await this.send({
          ...body, files, whileRunning: files?.length ? "queue" : body.whileRunning,
        }, signal));
      }
      if (request.method === "GET" && url.pathname.startsWith(path + "/requests/")) {
        return Response.json(await this.request(
          decodeURIComponent(url.pathname.slice((path + "/requests/").length)), Number(url.searchParams.get("wait") ?? 0), signal,
        ));
      }
      if (request.method === "POST" && url.pathname.startsWith(path + "/inputs/")) {
        return Response.json(await this.answer(decodeURIComponent(url.pathname.slice((path + "/inputs/").length)), await request.json() as { action: "accept" | "decline" | "cancel"; content?: unknown }, signal));
      }
      if (request.method === "POST" && url.pathname === path + "/abort") return Response.json(await this.abort(signal));
      throw new CamelRunError(404, "Unknown builder v2 chat operation");
    } catch (error) {
      if (!(error instanceof CamelRunError) && !(error instanceof BuilderReadUnavailable) && !(error instanceof LocalCreditError)) throw error;
      if (error instanceof CamelRunError && (error.status === 401 || error.status === 403)) {
        console.error(JSON.stringify({ type: "builder_v2_chat_upstream_auth", status: error.status, code: error.code }));
        const unavailable = new BuilderReadUnavailable();
        return Response.json({ error: unavailable.message, code: unavailable.code }, { status: unavailable.status });
      }
      return Response.json({ error: error.message, code: error.code }, { status: error.status });
    }
  };
}
