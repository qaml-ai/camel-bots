/**
 * CamelRun v2 REST client for operator calls (runs, history, events, models, usage, billing,
 * voice search, speech, image moderation, agent lifecycle). Nothing here logs tokens or prompts.
 */

import { setTimeout as pause } from "node:timers/promises";
import type { EndUser, EndUserLedgerEntry } from "@camelai/run";
import { BUILDER_V2_RUNTIME, V2_COMPACT_THRESHOLD_TOKENS, v2RecordFromRun, type BuilderV2, type BuilderV2Tenant, type V2AgentUpsert, type V2Run } from "./builder-v2.ts";
export { V2_COMPACT_THRESHOLD_TOKENS, type V2AgentUpsert };
import { encodeSkillSlug, type CamelRunSkillInput, type CamelRunSkillSummary } from "../api/skills.ts";

/** Usage sums for an end user (served by LocalEndUserCredits in Postgres). Micro-USD. */
export interface EndUserUsage {
  step: "hour" | "day"; from: number; to: number;
  rows: Array<{ at: number; bucket: string | null; call: string | null; agent: string | null; calls: number; raw: number; allowance: number; paid: number; writtenOff: number }>;
}
export interface EndUserLot { key: string | null; amount: number; remaining: number; expiresAt: number | null; createdAt: number | null }
export const lotsOf = (user: EndUser): EndUserLot[] => {
  const lots = (user as unknown as { lots?: unknown }).lots;
  return Array.isArray(lots) ? lots as EndUserLot[] : [];
};

export interface CamelRunConfig {
  url: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  builderV2?: (agent: string) => Promise<BuilderV2 | undefined>;
  voiceV2?: { url?: string; apiKey: string };
  /** CamelRun v2 tenant credentials (routes all operator calls to BUILDER_V2_RUNTIME with v2.apiKey). */
  v2?: BuilderV2Tenant | { url?: string; apiKey: string };
}

/** A camelRun answer that was not 2xx: its status, its code and message when it gave them, and its Retry-After. */
export class CamelRunError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterMs?: number;
  readonly available?: number;
  constructor(status: number, message: string, code?: string, retryAfterMs?: number, available?: number) {
    super(message);
    this.name = "CamelRunError";
    this.status = status;
    if (code) this.code = code;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    if (available !== undefined) this.available = available;
  }
}

function retryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

export const DATA_POLICY = { dataCollection: "deny" } as const;

/** A request's record: `state` running or completed, and its outcome once settled. */
export interface RequestRecord {
  id: string;
  state: string;
  method?: string;
  prompt?: string;
  suspension?: string;
  startedAt?: number;
  began?: number;
  status?: "completed" | "input_required" | "failed";
  stopped?: string;
  error?: string;
  outcome?: { result?: RunResult; error?: string; uncertain?: boolean };
}
export interface RunResult {
  reply?: string;
  error?: string | null;
  code?: string;
  stopped?: string;
  reason?: string;
  limit?: "end_user" | "run" | "agent" | "tenant" | "credit";
  usage?: { costUsd?: number; subagentCostUsd?: number; imageCostUsd?: number } | null;
  output?: unknown;
}

/** A model in camelRun's catalog (`GET /v2/models`). */
export interface CamelRunModel { id: string; available?: boolean; reasoning?: boolean; maxTokens?: number; cost?: { input?: number; output?: number } }

/** One row of camelRun's meter (`GET /v2/usage`). */
export interface UsageDay {
  day: string; model: string; kind: string; cost: number; platformCost?: number;
  responses?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number;
}

export const monthTotal = (days: UsageDay[], now = new Date()) => {
  const month = now.toISOString().slice(0, 7);
  return days.filter(entry => entry.day.startsWith(month)).reduce((sum, entry) => sum + Number(entry.cost || 0), 0);
};

export interface EventFrame { id: string; data: Record<string, any> }

export const AGENT_FILE_PATH = /^\/(workspace|bot)(\/(?!\.\.?(\/|$))[^/\0]+)+$/;
export const agentFilePath = (path: unknown): string | null => typeof path === "string" && path.length <= 1024 && AGENT_FILE_PATH.test(path) ? path : null;

export const HANDOFF_RETRY = Object.freeze({ attempts: 4, baseMs: 250, maxWaitMs: 2_000 });

export function retryHandoffs(base: typeof globalThis.fetch, options: { attempts?: number; baseMs?: number; maxWaitMs?: number } = {}): typeof globalThis.fetch {
  const { attempts, baseMs, maxWaitMs } = { ...HANDOFF_RETRY, ...options };
  return async (input, init) => {
    const replayable = !(input instanceof Request && input.body) && !(init?.body instanceof ReadableStream);
    for (let attempt = 1; ; attempt++) {
      const response = await base(input, init);
      if (response.status !== 503 || attempt >= attempts || !replayable) return response;
      const text = await response.clone().text().catch(() => "");
      if (!/served by another node/i.test(text)) return response;
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const after = retryAfter(response.headers.get("retry-after"));
      const wait = Math.min(maxWaitMs, after ?? baseMs * 2 ** (attempt - 1) * (0.5 + Math.random()));
      console.error(JSON.stringify({ type: "camelrun_handoff_retry", attempt, waitMs: Math.round(wait) }));
      await response.body?.cancel().catch(() => {});
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, wait);
        const stop = () => { clearTimeout(timer); reject(signal!.reason); };
        signal?.addEventListener("abort", stop, { once: true });
      });
    }
  };
}

function projectV2Message(row: {
  seq: number; role: string; createdAt: number;
  content?: { text?: string; meta?: { v1?: any }; toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>; toolCallId?: string; toolName?: string; isError?: boolean };
}) {
  if (row.content?.meta?.v1) return row.content.meta.v1;
  const timestamp = row.createdAt;
  const text = row.content?.text ?? "";
  if (row.role === "user") return { role: "user", content: text, timestamp };
  if (row.role === "system") return { role: "system", content: text, timestamp };
  if (row.role === "tool") {
    return {
      role: "toolResult", toolCallId: row.content?.toolCallId ?? "", toolName: row.content?.toolName ?? "",
      content: [{ type: "text", text }], isError: row.content?.isError ?? false, timestamp,
    };
  }
  const content: Array<Record<string, unknown>> = text ? [{ type: "text", text }] : [];
  for (const call of row.content?.toolCalls ?? []) {
    content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.args });
  }
  return { role: "assistant", content, provider: "camelRun", model: "v2", stopReason: row.content?.toolCalls?.length ? "toolUse" : "stop", timestamp };
}

export class CamelRun {
  private readonly config: CamelRunConfig;
  constructor(config: CamelRunConfig) { this.config = config; }

  private get useV2(): boolean {
    return !!this.config.v2;
  }

  private get v2Origin(): string {
    if (this.config.v2 && "url" in this.config.v2 && this.config.v2.url) {
      return this.config.v2.url.replace(/\/+$/, "").replace(/\/v2$/, "");
    }
    if (this.config.v2) return BUILDER_V2_RUNTIME.replace(/\/v2$/, "");
    return this.config.url.replace(/\/+$/, "").replace(/\/v2$/, "");
  }

  private get v2ApiKey(): string {
    return this.config.v2?.apiKey ?? this.config.apiKey;
  }

  private async call<T>(method: string, path: string, options: { body?: unknown; bytes?: Uint8Array; headers?: Record<string, string>; signal?: AbortSignal; ok404?: boolean } = {}): Promise<T | null> {
    const response = await (this.config.fetch ?? fetch)(new URL(path, this.v2Origin), {
      method,
      headers: {
        authorization: `Bearer ${this.v2ApiKey}`, ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(options.bytes ? { "content-type": "application/octet-stream" } : {}), ...options.headers,
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : options.bytes ? { body: new Uint8Array(options.bytes) } : {}),
      signal: options.signal ?? AbortSignal.timeout(40_000),
    });
    if (response.status === 404 && options.ok404) return null;
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok) {
      const errObj = body?.error && typeof body.error === "object" ? body.error : null;
      const message = String(errObj?.message ?? body?.error ?? body?.message ?? `camelRun answered ${response.status}`).slice(0, 500);
      const code = typeof errObj?.code === "string" ? errObj.code : typeof body?.code === "string" ? body.code : undefined;
      throw new CamelRunError(response.status, message, code,
        retryAfter(response.headers.get("retry-after")), typeof body?.available === "number" ? body.available : typeof body?.refundable === "number" ? body.refundable : undefined);
    }
    return body as T;
  }

  /** Scan redrawn image bytes (`POST /v2/moderations/images` when v2 is configured). */
  moderateImage(bytes: Uint8Array, contentType: "image/jpeg" | "image/png", signal: AbortSignal): Promise<unknown> {
    return this.call<unknown>("POST", this.useV2 ? "/v2/moderations/images" : "/v1/moderations/images", { bytes, headers: { "content-type": contentType }, signal });
  }

  /** Start a run (`POST /v2/agents/:id/runs` when v2 is configured). */
  async prompt(agentId: string, input: {
    text: string; requestId: string; from?: { id: string; name: string }; spendLimit?: { usd: number }; metadata?: Record<string, string>;
    bucket?: string;
    files?: Array<{ url: string; name?: string; contentType?: string } | { data: Uint8Array; name?: string; contentType?: string }>;
  }, signal?: AbortSignal) {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) return builder.prompt(input, signal);
    if (!this.useV2) {
      const files = input.files?.map(file => "data" in file ? { ...file, data: Buffer.from(file.data).toString("base64") } : file);
      return (await this.call<RequestRecord>("POST", `/v1/agents/${encodeURIComponent(agentId)}/prompt`, {
        body: { ...input, ...(files ? { files } : {}) }, ...(signal ? { signal } : {}),
      }))!;
    }
    const run = await this.call<V2Run>("POST", `/v2/agents/${encodeURIComponent(agentId)}/runs`, {
      body: {
        prompt: input.text,
        idempotencyKey: input.requestId,
        whileRunning: "queue",
        ...(input.from?.id ? { actor: input.from.id } : {}),
        ...(input.spendLimit?.usd !== undefined ? { spendLimitUsd: input.spendLimit.usd } : {}),
        wait: false,
      },
      ...(signal ? { signal } : {}),
    });
    return v2RecordFromRun(run!, input.requestId);
  }

  /** Fresh provider voice catalog (`GET /v2/voices/search` when v2 is configured). */
  async searchVoices(input: { provider: VoiceProvider; q?: string; category?: string; limit?: number }): Promise<{ voices: LibraryVoice[] }> {
    const query = new URLSearchParams({ provider: input.provider, q: input.q ?? "", limit: String(input.limit ?? 10), ...(input.category ? { category: input.category } : {}) });
    return (await this.call<{ voices: LibraryVoice[] }>("GET", `${this.useV2 ? "/v2" : "/v1"}/voices/search?${query}`, { signal: AbortSignal.timeout(20_000) }))!;
  }

  /** The tenant the API key belongs to (`GET /v2/me` when v2 is configured). */
  async tenant(signal?: AbortSignal): Promise<string> {
    const me = (await this.call<{ tenant?: string; tenantId?: string }>("GET", this.useV2 ? "/v2/me" : "/v1/me", { ...(signal ? { signal } : {}) }))!;
    return me.tenant ?? me.tenantId!;
  }

  /** The id of the agent made with `key`, or null when there is none (`GET /v2/agents/:key` when v2 is configured). */
  async agentId(key: string, signal?: AbortSignal): Promise<string | null> {
    const path = this.useV2 ? `/v2/agents/${encodeURIComponent(key)}` : `/v1/agents/${encodeURIComponent(key)}/credentials`;
    return (await this.call<{ id: string }>("GET", path, { ok404: true, ...(signal ? { signal } : {}) }))?.id ?? null;
  }

  /** The definition slug/id of the agent, or null (`GET /v2/agents/:id` when v2 is configured). */
  async agentDefinition(agentId: string, signal?: AbortSignal): Promise<string | null> {
    const agent = await this.call<{ definition?: string | { id?: string } | null }>("GET", `${this.useV2 ? "/v2" : "/v1"}/agents/${encodeURIComponent(agentId)}`, { ok404: true, ...(signal ? { signal } : {}) });
    if (!agent?.definition) return null;
    return typeof agent.definition === "string" ? agent.definition : agent.definition.id ?? null;
  }

  /** Set the agent's spend limit (`PATCH /v2/agents/:id/spend-limit` when v2 is configured). */
  async setSpendLimit(agentId: string, usd: number, signal?: AbortSignal): Promise<void> {
    if (!this.useV2) {
      await this.call("PATCH", `/v1/agents/${encodeURIComponent(agentId)}/configuration`, { body: { spendLimit: { usd } }, ...(signal ? { signal } : {}) });
      return;
    }
    const current = await this.call<{ spendLimitUsd?: number }>("GET", `/v2/agents/${encodeURIComponent(agentId)}`, { ok404: true, ...(signal ? { signal } : {}) });
    if (!current) return;
    await this.call("PATCH", `/v2/agents/${encodeURIComponent(agentId)}/spend-limit`, {
      body: { spendLimitUsd: usd, expectedSpendLimitUsd: Number(current.spendLimitUsd ?? 0) },
      ...(signal ? { signal } : {}),
    });
  }

  /** Update an agent's configuration (`PATCH /v2/agents/:id/spend-limit` when v2 is configured). */
  async configure(agentId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    if (!this.useV2) {
      await this.call("PATCH", `/v1/agents/${encodeURIComponent(agentId)}/configuration`, { body, ...(signal ? { signal } : {}) });
      return;
    }
    const limit = body.spendLimit as { usd?: number } | null | undefined;
    if (limit !== undefined) {
      await this.setSpendLimit(agentId, limit === null ? 0 : Number(limit.usd ?? 0), signal);
    }
  }

  /** End-user credit endpoints: retired on v2 (replaced by LocalEndUserCredits in Postgres); kept only when v2 is unset for legacy tests. */
  async endUser(id: string, buckets: string[], signal?: AbortSignal): Promise<EndUser> {
    if (this.useV2) throw new CamelRunError(410, "CamelRun v1 end-user credit endpoints are retired; enable LOCAL_END_USER_CREDITS.", "end_user_credits_retired");
    const query = buckets.length ? `?buckets=${buckets.map(encodeURIComponent).join(",")}` : "";
    return (await this.call<EndUser>("GET", `/v1/end-users/${encodeURIComponent(id)}${query}`, signal ? { signal } : {}))!;
  }
  async endUserSettings(body: Record<string, unknown>): Promise<void> {
    if (this.useV2) throw new CamelRunError(410, "CamelRun v1 end-user credit endpoints are retired; enable LOCAL_END_USER_CREDITS.", "end_user_credits_retired");
    await this.call("PUT", "/v1/end-user-settings", { body, signal: AbortSignal.timeout(15_000) });
  }
  async endUserAllowances(id: string, allowances: Record<string, number | null>, sharedAllowances: Record<string, number | null> = {}): Promise<void> {
    if (this.useV2) throw new CamelRunError(410, "CamelRun v1 end-user credit endpoints are retired; enable LOCAL_END_USER_CREDITS.", "end_user_credits_retired");
    await this.call("PATCH", `/v1/end-users/${encodeURIComponent(id)}`, { body: { allowances, sharedAllowances }, signal: AbortSignal.timeout(15_000) });
  }
  async endUserEntry(id: string, body: { kind: "grant" | "refund" | "adjustment" | "spend"; amount: number; key: string; reference?: string; description?: string; metadata?: Record<string, unknown>; expiresAt?: number | Date; lot?: string }): Promise<{ entry: EndUserLedgerEntry; replayed: boolean }> {
    if (this.useV2) throw new CamelRunError(410, "CamelRun v1 end-user credit endpoints are retired; enable LOCAL_END_USER_CREDITS.", "end_user_credits_retired");
    const expiresAt = body.expiresAt instanceof Date ? body.expiresAt.getTime() : body.expiresAt;
    return (await this.call<{ entry: EndUserLedgerEntry; replayed: boolean }>("POST", `/v1/end-users/${encodeURIComponent(id)}/entries`, { body: { ...body, ...(expiresAt === undefined ? {} : { expiresAt }) } }))!;
  }
  async markLot(id: string, body: { key: string; amount: number; expiresAt: number }): Promise<{ lot: EndUserLot; replayed: boolean }> {
    if (this.useV2) throw new CamelRunError(410, "CamelRun v1 end-user credit endpoints are retired; enable LOCAL_END_USER_CREDITS.", "end_user_credits_retired");
    return (await this.call<{ lot: EndUserLot; replayed: boolean }>("POST", `/v1/end-users/${encodeURIComponent(id)}/lots`, { body }))!;
  }
  async endUserUsage(id: string, query: { from: number; to: number; step: "hour" | "day"; bucket?: string }): Promise<EndUserUsage> {
    if (this.useV2) throw new CamelRunError(410, "CamelRun v1 end-user credit endpoints are retired; enable LOCAL_END_USER_CREDITS.", "end_user_credits_retired");
    const params = new URLSearchParams({ from: String(query.from), to: String(query.to), step: query.step, ...(query.bucket ? { bucket: query.bucket } : {}) });
    return (await this.call<EndUserUsage>("GET", `/v1/end-users/${encodeURIComponent(id)}/usage?${params}`))!;
  }

  /** A request's record, waiting up to `wait` seconds for a running one to settle. */
  async request(agentId: string, requestId: string, wait = 0, signal?: AbortSignal): Promise<RequestRecord> {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) return builder.request(requestId, wait, signal);
    if (!this.useV2) {
      return (await this.call<RequestRecord>("GET", `/v1/agents/${encodeURIComponent(agentId)}/requests/${encodeURIComponent(requestId)}${wait ? `?wait=${wait}` : ""}`, {
        ...(signal ? { signal } : {}),
      }))!;
    }
    const deadline = Date.now() + wait * 1000;
    for (;;) {
      const run = (await this.call<V2Run>("GET", `/v2/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(requestId)}?by=idempotency-key`, {
        ...(signal ? { signal } : {}),
      }))!;
      const rec = v2RecordFromRun(run, requestId);
      if (rec.state !== "running" || Date.now() >= deadline) return rec;
      await pause(Math.min(deadline - Date.now(), 500), undefined, { signal });
    }
  }

  /** A request's record now, or null when camelRun has none of that id. */
  async requestOrNull(agentId: string, requestId: string, signal?: AbortSignal): Promise<RequestRecord | null> {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) {
      try { return await builder.request(requestId, 0, signal); }
      catch (error) {
        if (error instanceof CamelRunError && error.status === 404 && error.code === "run_not_found") return null;
        throw error;
      }
    }
    if (!this.useV2) {
      return this.call<RequestRecord>("GET", `/v1/agents/${encodeURIComponent(agentId)}/requests/${encodeURIComponent(requestId)}`, { ok404: true, ...(signal ? { signal } : {}) });
    }
    const run = await this.call<V2Run>("GET", `/v2/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(requestId)}?by=idempotency-key`, {
      ok404: true, ...(signal ? { signal } : {}),
    });
    return run ? v2RecordFromRun(run, requestId) : null;
  }

  /** The agent's events after `cursor`. */
  async events(agentId: string, cursor: string | null, wait: number, signal?: AbortSignal, options: { subagents?: boolean } = {}): Promise<{ cursor: string | null; events: EventFrame[] }> {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) return builder.events(cursor, wait, signal);
    if (!this.useV2) {
      const answer = await this.call<{ cursor?: string | number | null; events?: Array<{ id?: string | number; data: unknown }> }>("GET", `/v1/agents/${encodeURIComponent(agentId)}/events?poll=1&wait=${wait}${options.subagents ? "&subagents=1" : ""}`, {
        headers: cursor ? { "last-event-id": cursor } : {},
        ...(signal ? { signal } : {}),
      });
      const events = (answer?.events ?? []).map(event => {
        let data = event.data as any;
        if (typeof data === "string") { try { data = JSON.parse(data); } catch { data = {}; } }
        return { id: String(event.id ?? ""), data: (data ?? {}) as Record<string, any> };
      });
      return { cursor: answer?.cursor !== undefined && answer?.cursor !== null ? String(answer.cursor) : cursor, events };
    }
    const after = cursor ?? "latest";
    const page = await this.call<{ nextAfter?: number; events?: Array<{ seq?: number; type?: string; data?: Record<string, unknown>; runId?: string | null }> }>(
      "GET", `/v2/agents/${encodeURIComponent(agentId)}/events?after=${encodeURIComponent(after)}`, {
        ...(signal ? { signal } : {}),
      },
    );
    const events = (page?.events ?? []).map(event => ({
      id: String(event.seq ?? ""),
      data: { type: event.type, runId: event.runId, ...(event.data ?? {}) } as Record<string, any>,
    }));
    return { cursor: page?.nextAfter !== undefined ? String(page.nextAfter) : cursor, events };
  }

  /** Signed file links are not used in CamelRun v2 (files are read directly from CamelFS repos). */
  async link(agentId: string, path: string, expiresInSeconds: number): Promise<{ url: string; expiresAt: number | null } | null> {
    if (this.useV2) return null;
    const signFor = agentFilePath(path);
    if (!signFor) return null;
    const link = await this.call<{ url?: unknown; expiresAt?: unknown }>("POST", `/v1/agents/${encodeURIComponent(agentId)}/links`, { body: { path: signFor, expiresIn: expiresInSeconds }, ok404: true, signal: AbortSignal.timeout(15_000) });
    if (typeof link?.url !== "string") return null;
    return { url: new URL(link.url, this.config.url).toString(), expiresAt: typeof link.expiresAt === "number" ? link.expiresAt : null };
  }

  /** Download a file from the agent's CamelFS repository (`GET /v2/repos/:repoId/files` when v2 is configured). */
  async download(agentId: string, file: { url?: string; path: string }, maxBytes: number): Promise<Uint8Array> {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) return (await builder.read(file.path, maxBytes)).data;
    if (!this.useV2) {
      const doFetch = this.config.fetch ?? fetch;
      const agent = `/v1/agents/${encodeURIComponent(agentId)}`;
      const signFor = agentFilePath(file.path);
      const tries: Array<() => Promise<Response>> = [
        ...(file.url ? [() => doFetch(new URL(file.url!, this.config.url), { signal: AbortSignal.timeout(30_000) })] : []),
        ...(signFor ? [async () => {
          const signed = await doFetch(new URL(`${agent}/links`, this.config.url), {
            method: "POST", headers: { authorization: `Bearer ${this.config.apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ path: signFor }),
            redirect: "manual", signal: AbortSignal.timeout(15_000),
          });
          const link = signed.ok ? await signed.json().catch(() => null) as { url?: unknown } | null : null;
          if (typeof link?.url !== "string") return signed;
          return doFetch(new URL(link.url, this.config.url), { signal: AbortSignal.timeout(30_000) });
        }] : []),
      ];
      if (!tries.length) throw new CamelRunError(400, `${file.path.slice(0, 200)}: not a file of the agent's (under /workspace or /bot)`);
      let response: Response | null = null;
      for (const attempt of tries) {
        response = await attempt().catch(() => null);
        if (response?.ok) break;
        await response?.body?.cancel().catch(() => {});
      }
      if (!response?.ok) throw new CamelRunError(response?.status ?? 502, `camelRun answered ${response?.status ?? "nothing"} for a presented file`);
      if (Number(response.headers.get("content-length") ?? 0) > maxBytes) throw new Error(`the file is over ${maxBytes} bytes`);
      const data = new Uint8Array(await response.arrayBuffer());
      if (data.byteLength > maxBytes) throw new Error(`the file is over ${maxBytes} bytes`);
      return data;
    }
    const valid = agentFilePath(file.path);
    if (!valid) throw new CamelRunError(400, `${file.path.slice(0, 200)}: not a file of the agent's (under /workspace or /bot)`);
    const state = await this.call<{ repoId?: string | null; branch?: string }>("GET", `/v2/agents/${encodeURIComponent(agentId)}`, { ok404: true });
    if (!state?.repoId) throw new CamelRunError(404, `Agent ${agentId} has no repository`);
    const rel = valid.replace(/^\/(?:workspace|bot)\//, "");
    const query = new URLSearchParams({ path: rel, ...(state.branch ? { at: state.branch } : {}), limit: String(maxBytes + 1) });
    const res = (await this.call<{ size: number; content: string | null; base64: string | null }>("GET", `/v2/repos/${encodeURIComponent(state.repoId)}/files?${query}`))!;
    if (res.size > maxBytes) throw new Error(`the file is over ${maxBytes} bytes`);
    const data = res.base64 !== null ? new Uint8Array(Buffer.from(res.base64, "base64")) : new Uint8Array(Buffer.from(res.content ?? "", "utf8"));
    if (data.byteLength > maxBytes) throw new Error(`the file is over ${maxBytes} bytes`);
    return data;
  }

  /** A page of the agent's history (`GET /v2/agents/:id/history` when v2 is configured, or BuilderV2 when routed). */
  async history(agentId: string, limit: number, signal?: AbortSignal, before?: number, after?: number): Promise<{ entries: Array<{ index: number; message: any }>; next: number | null; nextAfter?: number; total?: number; truncated?: true } | null> {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) {
      if (after !== undefined) {
        const page = await builder.history("latest", limit, signal);
        const entries = page.entries.filter(entry => entry.index >= after);
        const nextAfter = entries.length ? entries[entries.length - 1]!.index + 1 : after;
        return { entries, next: page.next, nextAfter };
      }
      return builder.history(before !== undefined ? String(before) : "latest", limit, signal);
    }
    if (!this.useV2) {
      const page = await this.call<{ entries?: Array<{ index: number; message: any }>; next?: number | null; nextAfter?: number; total?: number; truncated?: true }>(
        "GET", `/v1/agents/${encodeURIComponent(agentId)}/history?limit=${limit}${before !== undefined ? `&before=${before}` : ""}${after !== undefined ? `&after=${after}` : ""}`, {
          ok404: true, ...(signal ? { signal } : {}),
        },
      );
      if (!page) return null;
      return {
        entries: page.entries ?? [],
        next: page.next ?? null,
        ...(page.nextAfter !== undefined ? { nextAfter: page.nextAfter } : {}),
        ...(page.total !== undefined ? { total: page.total } : {}),
        ...(page.truncated ? { truncated: true as const } : {}),
      };
    }
    const params = new URLSearchParams({ limit: String(limit) });
    if (before !== undefined) params.set("before", String(before));
    else if (after !== undefined) params.set("after", String(after));
    else params.set("before", "latest");
    const page = await this.call<{
      messages?: Array<{ seq: number; role: string; createdAt: number; content?: Record<string, any> }>;
      nextBefore?: number | null;
      nextAfter?: number;
      entries?: Array<{ index: number; message: any }>;
      next?: number | null;
      total?: number;
      truncated?: true;
    }>("GET", `/v2/agents/${encodeURIComponent(agentId)}/history?${params}`, {
      ok404: true, ...(signal ? { signal } : {}),
    });
    if (!page) return null;
    if (Array.isArray(page.entries)) {
      return {
        entries: page.entries,
        next: page.next ?? null,
        ...(page.nextAfter !== undefined ? { nextAfter: page.nextAfter } : {}),
        ...(page.total !== undefined ? { total: page.total } : {}),
        ...(page.truncated ? { truncated: true as const } : {}),
      };
    }
    const messages = page.messages ?? [];
    return {
      entries: messages.map(row => ({ index: row.seq, message: projectV2Message(row) })),
      next: page.nextBefore ?? null,
      ...(page.nextAfter !== undefined ? { nextAfter: page.nextAfter } : {}),
      ...(page.total !== undefined ? { total: page.total } : {}),
      ...(page.truncated ? { truncated: true as const } : {}),
    };
  }

  /** The tenant's AI spend per UTC day, model and kind (`GET /v2/usage` when v2 is configured). */
  async usage(days: number): Promise<UsageDay[]> {
    const count = Math.min(365, Math.max(1, Math.floor(days)));
    const usage = await this.call<{ days?: UsageDay[] }>("GET", `${this.useV2 ? "/v2" : "/v1"}/usage?days=${count}`, { signal: AbortSignal.timeout(count > 31 ? 120_000 : 40_000) });
    return usage?.days ?? [];
  }

  /** The tenant's agents busy now and concurrency limit (`GET /v2/billing` when v2 is configured). */
  async busyAgents(): Promise<{ busy: number; limit: number | null }> {
    const billing = await this.call<{ busyAgents?: { busy?: number; limit?: number | null } }>("GET", this.useV2 ? "/v2/billing" : "/v1/billing", { signal: AbortSignal.timeout(40_000) });
    const { busy, limit } = billing?.busyAgents ?? {};
    if (typeof busy !== "number" || (typeof limit !== "number" && limit !== null)) throw new Error("camelRun's billing has no busyAgents");
    return { busy, limit };
  }

  /** The catalog's models this tenant has a key for (`GET /v2/models?available=true` when v2 is configured). */
  async models(signal?: AbortSignal): Promise<CamelRunModel[]> {
    const res = await this.call<CamelRunModel[] | { models?: CamelRunModel[] }>("GET", `${this.useV2 ? "/v2" : "/v1"}/models?available=true`, signal ? { signal } : {});
    return Array.isArray(res) ? res : Array.isArray(res?.models) ? res.models : [];
  }

  /** Stop the agent's running turn and queued runs (`POST /v2/agents/:id/abort` when v2 is configured). */
  async abort(agentId: string) {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) { await builder.abort(); return; }
    await this.call("POST", `${this.useV2 ? "/v2" : "/v1"}/agents/${encodeURIComponent(agentId)}/abort`, { body: {}, ok404: true });
  }

  /** Delete the agent (`DELETE /v2/agents/:id` when v2 is configured). */
  async deleteAgent(agentId: string) {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) { await builder.delete(); return; }
    await this.call("DELETE", `${this.useV2 ? "/v2" : "/v1"}/agents/${encodeURIComponent(agentId)}`, { ok404: true });
  }

  /** Upsert a CamelRun v2 agent (`PUT /v2/agents/:key`), including optional `skills` slugs/globs. */
  async upsertAgent(key: string, body: V2AgentUpsert, signal?: AbortSignal): Promise<{ id: string; agentToken?: string; repoId?: string | null }> {
    return (await this.call<{ id: string; agentToken?: string; repoId?: string | null }>(
      "PUT",
      `/v2/agents/${encodeURIComponent(key)}`,
      { body, ...(signal ? { signal } : {}) },
    ))!;
  }

  /** List CamelRun v2 skills, optionally filtered by slug prefix (`GET /v2/skills?prefix=...`). */
  async listSkills(prefix?: string, signal?: AbortSignal): Promise<CamelRunSkillSummary[]> {
    const query = prefix ? `?prefix=${encodeURIComponent(prefix)}` : "";
    const res = await this.call<{ skills?: CamelRunSkillSummary[] }>("GET", `/v2/skills${query}`, { ...(signal ? { signal } : {}) });
    return Array.isArray(res?.skills) ? res.skills : [];
  }

  /** Upsert a CamelRun v2 skill package (`PUT /v2/skills/:slug`, slash-namespaced). */
  async upsertSkill(slug: string, input: CamelRunSkillInput, signal?: AbortSignal): Promise<CamelRunSkillSummary> {
    return (await this.call<CamelRunSkillSummary>(
      "PUT",
      `/v2/skills/${encodeSkillSlug(slug)}`,
      { body: input, ...(signal ? { signal } : {}) },
    ))!;
  }

  /** Delete a CamelRun v2 skill (`DELETE /v2/skills/:slug`). */
  async deleteSkill(slug: string, signal?: AbortSignal): Promise<{ ok: boolean; deleted: boolean }> {
    const res = await this.call<{ ok?: boolean; deleted?: boolean }>(
      "DELETE",
      `/v2/skills/${encodeSkillSlug(slug)}`,
      { ok404: true, ...(signal ? { signal } : {}) },
    );
    return { ok: res?.ok ?? true, deleted: res?.deleted ?? false };
  }

  /** Speech synthesis (`POST /v2/speech` when v2 is configured). */
  async speech(body: SpeechRequest, signal?: AbortSignal): Promise<{ audio: ReadableStream<Uint8Array>; contentType: string }> {
    const voice = typeof body.voice === "string" ? body.voice : body.voice?.id;
    const response = await (this.config.fetch ?? fetch)(new URL(this.useV2 ? "/v2/speech" : "/v1/speech", this.v2Origin), {
      method: "POST",
      headers: { authorization: `Bearer ${this.v2ApiKey}`, "content-type": "application/json" },
      body: JSON.stringify(this.useV2 ? { format: "wav", ...body, input: body.text, ...(voice ? { voice } : {}) } : { format: "wav", ...body }),
      signal: signal ?? AbortSignal.timeout(30_000),
    });
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "");
      let error: any = null;
      try { error = text ? JSON.parse(text) : null; } catch {}
      const errObj = error?.error && typeof error.error === "object" ? error.error : null;
      throw new CamelRunError(
        response.status,
        String(errObj?.message ?? error?.error ?? error?.message ?? `camelRun answered ${response.status}`).slice(0, 500),
        typeof errObj?.code === "string" ? errObj.code : typeof error?.code === "string" ? error.code : undefined,
        retryAfter(response.headers.get("retry-after")),
      );
    }
    return { audio: response.body, contentType: response.headers.get("content-type") || "audio/wav" };
  }

  private voiceV2Base() {
    if (this.config.voiceV2) return { url: (this.config.voiceV2.url ?? BUILDER_V2_RUNTIME).replace(/\/+$/, ""), apiKey: this.config.voiceV2.apiKey };
    return { url: `${this.v2Origin}/v2`, apiKey: this.v2ApiKey };
  }

  private async voiceV2Call<T>(method: string, path: string, options: { body?: unknown; signal?: AbortSignal; ok404?: boolean } = {}): Promise<T | null> {
    const { url, apiKey } = this.voiceV2Base();
    const response = await (this.config.fetch ?? fetch)(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, ...(options.body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: options.signal ?? AbortSignal.timeout(40_000),
    });
    if (response.status === 404 && options.ok404) return null;
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok) {
      const errObj = body?.error && typeof body.error === "object" ? body.error : null;
      throw new CamelRunError(response.status, String(errObj?.message ?? body?.error ?? body?.message ?? `camelRun answered ${response.status}`).slice(0, 500),
        typeof errObj?.code === "string" ? errObj.code : typeof body?.code === "string" ? body.code : undefined, retryAfter(response.headers.get("retry-after")));
    }
    return body as T;
  }

  async createVoiceCall(body: Record<string, unknown>): Promise<VoiceCallSession> {
    return (await this.voiceV2Call<VoiceCallSession>("POST", "/voice/calls", { body }))!;
  }

  async getVoiceCall(id: string): Promise<VoiceCallSession | null> {
    return this.voiceV2Call<VoiceCallSession>("GET", `/voice/calls/${encodeURIComponent(id)}`, { ok404: true });
  }

  async updateVoiceCall(id: string, body: Record<string, unknown>): Promise<VoiceCallSession> {
    return (await this.voiceV2Call<VoiceCallSession>("PATCH", `/voice/calls/${encodeURIComponent(id)}`, { body }))!;
  }

  async endVoiceCall(id: string, reason: string): Promise<VoiceCallSession | null> {
    return this.voiceV2Call<VoiceCallSession>("POST", `/voice/calls/${encodeURIComponent(id)}/end`, { body: { reason }, ok404: true });
  }

  async voiceTranscript(id: string, body: { speaker: string; text: string; startedAt?: number; endedAt?: number }): Promise<void> {
    await this.voiceV2Call("POST", `/voice/calls/${encodeURIComponent(id)}/transcript`, { body, ok404: true });
  }
}

export type VoiceProvider = "elevenlabs" | "grok" | "openai" | "gemini";
export interface LibraryVoice {
  provider: VoiceProvider; id: string; name: string; description: string | null;
  labels: Record<string, string>; previewUrl: string | null; category: string | null; publicOwnerId: string | null;
}
export interface VoiceCallSession {
  id: string;
  state?: string;
  provider?: string;
  status?: string;
  startedAt?: number | null;
  endedAt?: number | null;
  reason?: string | null;
  turns?: number;
  asks?: number;
  audioSeconds?: number;
  costUsd?: number;
  spendLimitUsd?: number | null;
  clientSecret?: string;
  signedUrl?: string;
  conversationId?: string;
  connect?: { signedUrl?: string; sdpAnswer?: string; [key: string]: unknown } | null;
  [key: string]: unknown;
}
export interface SpeechRequest {
  text: string;
  voice?: string | { provider?: VoiceProvider; id: string };
  format?: "wav" | "mp3" | "pcm";
  subject?: string;
  bucket?: string;
  context?: Record<string, unknown>;
}
