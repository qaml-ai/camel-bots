/**
 * The few camelRun REST calls the SDK has no fire-and-forget form of (docs/agents.md): start a prompt and return its
 * 202, read a request's record, long-poll an agent's events, stop and delete an agent. Operator calls, with the
 * node's API key; nothing here logs a token or a prompt.
 */

import type { EndUser, EndUserLedgerEntry, VoiceSessionInput as SdkVoiceSessionInput, VoiceRealtime as SdkVoiceRealtime } from "@camelai/run";
import { BUILDER_V2_RUNTIME, type BuilderV2 } from "./builder-v2.ts";

/**
 * Part of an end user's balance by when it expires (camelRun's `lots` on GET /v1/end-users/:id, in the order paid spend
 * takes them): a grant made with `expiresAt` (a Plus month) or one marked so, then (key null) what never expires. The
 * SDK has no type for it yet (0.22.1).
 */
/** camelRun's usage sums for an end user (GET /v1/end-users/:id/usage; the SDK has no type for it yet). Micro-USD. */
export interface EndUserUsage {
  step: "hour" | "day"; from: number; to: number;
  rows: Array<{ at: number; bucket: string | null; call: string | null; agent: string | null; calls: number; raw: number; allowance: number; paid: number; writtenOff: number }>;
}
export interface EndUserLot { key: string | null; amount: number; remaining: number; expiresAt: number | null; createdAt: number | null }
/** An end user's lots, read from what camelRun answered; none from a camelRun without lots. */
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
}

/** A camelRun answer that was not 2xx: its status, its code and message when it gave them, and its Retry-After. */
/** A track of audio a voice session plays (camelRun's POST …/audio), and its queue. */
export type VoiceTrack = { id: string; title: string | null; source: "url" | "upload"; addedAt: number };
export type VoiceAudioQueued = { track: VoiceTrack; position: number };
export type VoiceAudioState = { playing: (VoiceTrack & { positionMs: number; paused: boolean }) | null; queue: VoiceTrack[]; volume: number; paused: boolean };

export class CamelRunError extends Error {
  readonly status: number;
  readonly code?: string;
  /** How long camelRun asked to wait (Retry-After, on a 429 or 503), in ms. */
  readonly retryAfterMs?: number;
  /** What a refusal says beside its words and code (a 409 INSUFFICIENT_BALANCE's `available`, micro-USD). */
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

/** A Retry-After header (seconds, or an HTTP date) in ms from now; undefined without one. */
function retryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

/**
 * What every agent, definition and run camel-bots makes on camelRun asks of its model calls' data: OpenRouter hosts that
 * do not collect it (camelRun's `dataCollection: "deny"`, OpenRouter's `provider.data_collection`: no provider whose data
 * policy says it may train on it). docs/operations/data-handling.md, "Who can read it".
 */
export const DATA_POLICY = { dataCollection: "deny" } as const;

/** A request's record (GET /v1/agents/:id/requests/:id): `state` running or completed, and its outcome once settled. */
export interface RequestRecord {
  id: string;
  state: string;
  /** What kind of request: a prompt, or `resume` (a turn going on after its inputs were answered: `suspension` names it). */
  method?: string;
  /** A prompt's text, as it was sent. */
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
  /** With code end_user_credit: why the end user's credit stopped it (balance, daily_limit). */
  reason?: string;
  /** Which spend limit stopped or refused the run (newer camelRun deployments). */
  limit?: "end_user" | "run" | "agent" | "tenant" | "credit";
  usage?: { costUsd?: number; subagentCostUsd?: number; imageCostUsd?: number } | null;
  /** A run asked for `output` (a schema): its answer in that shape. */
  output?: unknown;
}

/**
 * A model in camelRun's catalog, as GET /v1/models answers it (the fields read here): `id` as "provider/model-id",
 * whether the tenant has a key for it, whether it reasons, its most output tokens, and its prices in USD per million tokens.
 */
export interface CamelRunModel { id: string; available?: boolean; reasoning?: boolean; maxTokens?: number; cost?: { input?: number; output?: number } }

/**
 * One row of camelRun's meter (GET /v1/usage): a UTC day's (YYYY-MM-DD) spend on one model, of one kind (turn: agents'
 * own responses; compaction: summaries of older context; transcription; image; decision: ctx.decide's questions answered,
 * as `responses`). `cost` is what the monthly cap counts
 * (provider-reported, or a catalog estimate); `platformCost` the part on camelRun's keys, paid from credit.
 */
export interface UsageDay {
  day: string; model: string; kind: string; cost: number; platformCost?: number;
  responses?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number;
}

/** The rows' cost in `now`'s UTC month. */
export const monthTotal = (days: UsageDay[], now = new Date()) => {
  const month = now.toISOString().slice(0, 7);
  return days.filter(entry => entry.day.startsWith(month)).reduce((sum, entry) => sum + Number(entry.cost || 0), 0);
};

/** One frame of an agent's event stream, from a long poll. */
export interface EventFrame { id: string; data: Record<string, any> }

/** An agent's file path as it may be asked for: under /workspace or /bot, with no empty, "." or ".." segment. */
export const AGENT_FILE_PATH = /^\/(workspace|bot)(\/(?!\.\.?(\/|$))[^/\0]+)+$/;
/** `path` when it is one (AGENT_FILE_PATH), else null. */
export const agentFilePath = (path: unknown): string | null => typeof path === "string" && path.length <= 1024 && AGENT_FILE_PATH.test(path) ? path : null;

/** How a handoff 503 is retried (retryHandoffs): attempts in all, and the first wait (doubling, jittered ±50%). */
export const HANDOFF_RETRY = Object.freeze({ attempts: 4, baseMs: 250, maxWaitMs: 2_000 });

/**
 * `fetch`, retrying camelRun's 503 "This agent is served by another node; retry": an agent's ownership moving between
 * camelRun's nodes, during which it refuses the call before doing anything, so any call can be sent again. A few
 * jittered tries (HANDOFF_RETRY, about 2 s in all), never past the call's own signal; then the 503 as it came. A body
 * that can't be sent twice (a stream) isn't retried. Every camelRun client of a node uses it (NodeConfig.camelRun.fetch):
 * bots' agent turns and ctx.ai, previews, camel-builder, voice, credits, the post-deploy smoke.
 */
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

export class CamelRun {
  private readonly config: CamelRunConfig;
  constructor(config: CamelRunConfig) { this.config = config; }

  private async call<T>(method: string, path: string, options: { body?: unknown; bytes?: Uint8Array; headers?: Record<string, string>; signal?: AbortSignal; ok404?: boolean } = {}): Promise<T | null> {
    const response = await (this.config.fetch ?? fetch)(new URL(path, this.config.url), {
      method,
      headers: {
        authorization: `Bearer ${this.config.apiKey}`, ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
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
      throw new CamelRunError(response.status, String(body?.error ?? body?.message ?? `camelRun answered ${response.status}`).slice(0, 500), typeof body?.code === "string" ? body.code : undefined,
        retryAfter(response.headers.get("retry-after")), typeof body?.available === "number" ? body.available : typeof body?.refundable === "number" ? body.refundable : undefined);
    }
    return body as T;
  }

  /** Scan redrawn image bytes with this node's tenant. The picture policy validates the response. */
  moderateImage(bytes: Uint8Array, contentType: "image/jpeg" | "image/png", signal: AbortSignal): Promise<unknown> {
    return this.call<unknown>("POST", "/v1/moderations/images", { bytes, headers: { "content-type": contentType }, signal });
  }

  /**
   * Start a run (202 at once). `requestId` makes it idempotent: sending the same one again returns the same request.
   * `files` by URL are fetched by camelRun into the agent's workspace (audio among them transcribed for the model);
   * bytes go with the message, as base64 (4 MiB across its files).
   */
  async prompt(agentId: string, input: {
    text: string; requestId: string; from?: { id: string; name: string }; spendLimit?: { usd: number }; metadata?: Record<string, string>;
    /** The bucket of the agent's subject's end-user credit (src/app/credits.ts) this run spends from, instead of the agent's. */
    bucket?: string;
    files?: Array<{ url: string; name?: string; contentType?: string } | { data: Uint8Array; name?: string; contentType?: string }>;
  }, signal?: AbortSignal) {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) return builder.prompt(input, signal);
    const files = input.files?.map(file => "data" in file ? { ...file, data: Buffer.from(file.data).toString("base64") } : file);
    return this.call<RequestRecord>("POST", `/v1/agents/${encodeURIComponent(agentId)}/prompt`, { body: { ...input, ...(files ? { files } : {}) }, ...(signal ? { signal } : {}) }) as Promise<RequestRecord>;
  }

  /** Fresh provider catalog, using this node's platform tenant. */
  async searchVoices(input: { provider: VoiceProvider; q?: string; category?: string; limit?: number }): Promise<{ voices: LibraryVoice[] }> {
    const query = new URLSearchParams({ provider: input.provider, q: input.q ?? "", limit: String(input.limit ?? 10), ...(input.category ? { category: input.category } : {}) });
    return (await this.call<{ voices: LibraryVoice[] }>("GET", `/v1/voices/search?${query}`, { signal: AbortSignal.timeout(20_000) }))!;
  }

  /** The tenant the API key is (GET /v1/me): what tool servers accept identity tokens of. */
  async tenant(signal?: AbortSignal): Promise<string> {
    return (await this.call<{ tenant: string }>("GET", "/v1/me", { ...(signal ? { signal } : {}) }))!.tenant;
  }

  /** The id of the agent made with `key`, or null when there is none. */
  async agentId(key: string, signal?: AbortSignal): Promise<string | null> {
    return (await this.call<{ id: string }>("GET", `/v1/agents/${encodeURIComponent(key)}/credentials`, { ok404: true, ...(signal ? { signal } : {}) }))?.id ?? null;
  }

  /** The id of the definition the agent was made from, or null (no agent, or none). */
  async agentDefinition(agentId: string, signal?: AbortSignal): Promise<string | null> {
    return (await this.call<{ definition?: { id?: string } | null }>("GET", `/v1/agents/${encodeURIComponent(agentId)}`, { ok404: true, ...(signal ? { signal } : {}) }))?.definition?.id ?? null;
  }

  /** Set the agent's spend limit afresh: it counts from zero from now on. */
  async setSpendLimit(agentId: string, usd: number, signal?: AbortSignal): Promise<void> {
    await this.call("PATCH", `/v1/agents/${encodeURIComponent(agentId)}/configuration`, { body: { spendLimit: { usd } }, ...(signal ? { signal } : {}) });
  }

  /**
   * Change an agent's configuration (PATCH /v1/agents/:id/configuration), at once: e.g. `{ bucket, spendLimit: null }`,
   * its end-user credit bucket set and its own spend limit cleared (src/app/credits.ts).
   */
  async configure(agentId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    await this.call("PATCH", `/v1/agents/${encodeURIComponent(agentId)}/configuration`, { body, ...(signal ? { signal } : {}) });
  }

  /**
   * An end user's credit (GET /v1/end-users/:id), today's spend of each of `buckets` with it. Here rather than the SDK's
   * `agents.endUsers.get`, which takes no signal and retries: the builder's admit bounds this read with its own.
   */
  async endUser(id: string, buckets: string[], signal?: AbortSignal): Promise<EndUser> {
    const query = buckets.length ? `?buckets=${buckets.map(encodeURIComponent).join(",")}` : "";
    return (await this.call<EndUser>("GET", `/v1/end-users/${encodeURIComponent(id)}${query}`, signal ? { signal } : {}))!;
  }

  /** SDK 0.22.1 does not yet send sharedAllowances. Replace both tenant maps in one request. */
  async endUserSettings(body: Record<string, unknown>): Promise<void> {
    await this.call("PUT", "/v1/end-user-settings", { body, signal: AbortSignal.timeout(15_000) });
  }

  /** One allowance write, without SDK retries: the reconciliation round caps writes and backs off on 429/503. */
  async endUserAllowances(id: string, allowances: Record<string, number | null>, sharedAllowances: Record<string, number | null> = {}): Promise<void> {
    await this.call("PATCH", `/v1/end-users/${encodeURIComponent(id)}`, { body: { allowances, sharedAllowances }, signal: AbortSignal.timeout(15_000) });
  }

  /**
   * Post an entry to an end user's ledger (POST /v1/end-users/:id/entries) with what the SDK doesn't send yet: a grant's
   * `expiresAt` (a lot that expires: a Plus month), a debit's `lot` (the grant whose lot it takes first), a `spend`.
   * Idempotent by `key`, as the SDK's.
   */
  async endUserEntry(id: string, body: { kind: "grant" | "refund" | "adjustment" | "spend"; amount: number; key: string; reference?: string; description?: string; metadata?: Record<string, unknown>; expiresAt?: number | Date; lot?: string }): Promise<{ entry: EndUserLedgerEntry; replayed: boolean }> {
    // The SDK's EndUserEntryInput (0.23) takes `expiresAt` as epoch ms or a Date; the API is posted epoch ms.
    const expiresAt = body.expiresAt instanceof Date ? body.expiresAt.getTime() : body.expiresAt;
    return (await this.call<{ entry: EndUserLedgerEntry; replayed: boolean }>("POST", `/v1/end-users/${encodeURIComponent(id)}/entries`, { body: { ...body, ...(expiresAt === undefined ? {} : { expiresAt }) } }))!;
  }

  /** Mark part of an end user's credit that never expires as a lot that does (POST /v1/end-users/:id/lots): no balance moves; once per key. */
  async markLot(id: string, body: { key: string; amount: number; expiresAt: number }): Promise<{ lot: EndUserLot; replayed: boolean }> {
    return (await this.call<{ lot: EndUserLot; replayed: boolean }>("POST", `/v1/end-users/${encodeURIComponent(id)}/lots`, { body }))!;
  }

  /**
   * An end user's usage summed by hour or UTC day, bucket, call and agent (GET /v1/end-users/:id/usage), oldest first:
   * per row its calls, raw cost, what the allowance paid (raw) and the balance paid (charged), and what was written off.
   */
  async endUserUsage(id: string, query: { from: number; to: number; step: "hour" | "day"; bucket?: string }): Promise<EndUserUsage> {
    const params = new URLSearchParams({ from: String(query.from), to: String(query.to), step: query.step, ...(query.bucket ? { bucket: query.bucket } : {}) });
    return (await this.call<EndUserUsage>("GET", `/v1/end-users/${encodeURIComponent(id)}/usage?${params}`))!;
  }

  /** A request's record, waiting up to `wait` seconds (at most 25) for a running one to settle. */
  async request(agentId: string, requestId: string, wait = 0, signal?: AbortSignal) {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) return builder.request(requestId, wait, signal);
    return this.call<RequestRecord>("GET", `/v1/agents/${encodeURIComponent(agentId)}/requests/${encodeURIComponent(requestId)}${wait ? `?wait=${wait}` : ""}`, {
      ...(signal ? { signal } : {}),
    }) as Promise<RequestRecord>;
  }

  /** A request's record now, or null when camelRun has none of that id (a run that was never queued). */
  async requestOrNull(agentId: string, requestId: string, signal?: AbortSignal): Promise<RequestRecord | null> {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) {
      try { return await builder.request(requestId, 0, signal); }
      catch (error) {
        if (error instanceof CamelRunError && error.status === 404 && error.code === "run_not_found") return null;
        throw error;
      }
    }
    return this.call<RequestRecord>("GET", `/v1/agents/${encodeURIComponent(agentId)}/requests/${encodeURIComponent(requestId)}`, { ok404: true, ...(signal ? { signal } : {}) });
  }

  /**
   * The agent's events after `cursor`, waiting up to `wait` seconds for one (a snapshot first where it cannot replay);
   * with `subagents`, its sub-agents' too (subagent_start, subagent_end, ...).
   */
  async events(agentId: string, cursor: string | null, wait: number, signal?: AbortSignal, options: { subagents?: boolean } = {}): Promise<{ cursor: string | null; events: EventFrame[] }> {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) return builder.events(cursor, wait, signal);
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

  /**
   * A link to one of the agent's files that anyone holding it can download until it expires (POST /v1/agents/:id/links),
   * by the path the agent sees it at (agentFilePath: under /workspace or /bot). Null when it isn't such a path or camelRun
   * has no such file.
   */
  async link(agentId: string, path: string, expiresInSeconds: number): Promise<{ url: string; expiresAt: number | null } | null> {
    const signFor = agentFilePath(path);
    if (!signFor) return null;
    const link = await this.call<{ url?: unknown; expiresAt?: unknown }>("POST", `/v1/agents/${encodeURIComponent(agentId)}/links`, { body: { path: signFor, expiresIn: expiresInSeconds }, ok404: true, signal: AbortSignal.timeout(15_000) });
    if (typeof link?.url !== "string") return null;
    return { url: new URL(link.url, this.config.url).toString(), expiresAt: typeof link.expiresAt === "number" ? link.expiresAt : null };
  }

  /**
   * A file the agent presented (or a look's card sets): through its signed link (`file_presented`'s url), else (none, or
   * refused: links last 15 minutes) a link signed for it now with the node's key (POST /v1/agents/:id/links), by the path
   * the agent sees it at. That path is the model's to give: only one under /workspace or /bot, with no "." or ".."
   * segment, is asked for (AGENT_FILE_PATH, as Builder.agentFile takes them). At most `maxBytes`, or it throws.
   */
  async download(agentId: string, file: { url?: string; path: string }, maxBytes: number): Promise<Uint8Array> {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) return (await builder.read(file.path, maxBytes)).data;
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
        // Fetched without the key: a signed link needs none.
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

  /**
   * A page of the agent's history: at least `limit` messages, in whole turns, oldest first (null when there is no agent).
   * The latest, or the one ending before index `before`: a page's `next` is the older page's `before`, null at the start.
   * `after` reads forward instead (the first `limit` from there): a forward page's `nextAfter` is the next call's `after`
   * (camelRun's `after`/`nextAfter`, qaml-ai/run#594), which is how a job reads only what is new.
   */
  history(agentId: string, limit: number, signal?: AbortSignal, before?: number, after?: number) {
    return this.call<{ entries?: Array<{ index: number; message: any }>; next?: number | null; nextAfter?: number; total?: number; truncated?: true }>(
      "GET", `/v1/agents/${encodeURIComponent(agentId)}/history?limit=${limit}${before !== undefined ? `&before=${before}` : ""}${after !== undefined ? `&after=${after}` : ""}`, {
        ok404: true, ...(signal ? { signal } : {}),
      });
  }

  /**
   * The tenant's AI spend per UTC day, model and kind over the last `days` (1 to 365), today's so far included (GET
   * /v1/usage): what its monthly cap counts (`monthTotal` sums the month's). Per day and model only: camelRun's meter
   * says nothing of which agent spent it.
   */
  async usage(days: number): Promise<UsageDay[]> {
    const count = Math.min(365, Math.max(1, Math.floor(days)));
    // A year of it (read once) is a long answer: two minutes, against the usual 40 s.
    const usage = await this.call<{ days?: UsageDay[] }>("GET", `/v1/usage?days=${count}`, { signal: AbortSignal.timeout(count > 31 ? 120_000 : 40_000) });
    return usage?.days ?? [];
  }

  /** The tenant's agents busy now and the most it may have busy at once (GET /v1/billing `busyAgents`); null on camelRun's internal tier, which has no limit. */
  async busyAgents(): Promise<{ busy: number; limit: number | null }> {
    const billing = await this.call<{ busyAgents?: { busy?: number; limit?: number | null } }>("GET", "/v1/billing", { signal: AbortSignal.timeout(40_000) });
    const { busy, limit } = billing?.busyAgents ?? {};
    if (typeof busy !== "number" || (typeof limit !== "number" && limit !== null)) throw new Error("camelRun's billing has no busyAgents");
    return { busy, limit };
  }

  /** The catalog's models this tenant has a key for (GET /v1/models?available=true): `id` is what a run's `model` takes. */
  async models(signal?: AbortSignal): Promise<CamelRunModel[]> {
    return (await this.call<CamelRunModel[]>("GET", "/v1/models?available=true", signal ? { signal } : {})) ?? [];
  }

  /** Stop the agent's running turn and the ones queued behind it. */
  async abort(agentId: string) {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) { await builder.abort(); return; }
    await this.call("POST", `/v1/agents/${encodeURIComponent(agentId)}/abort`, { body: {}, ok404: true });
  }

  /** Delete the agent, its history and its files (an agent already gone is fine). */
  async deleteAgent(agentId: string) {
    const builder = await this.config.builderV2?.(agentId);
    if (builder) { await builder.delete(); return; }
    await this.call("DELETE", `/v1/agents/${encodeURIComponent(agentId)}`, { ok404: true });
  }

  // Voice sessions (camelRun's docs/guides/voice-calls.md; src/app/voice.ts). The Discord voice token goes in a create or
  // an update's body only: camelRun keeps it encrypted, and nothing here logs a body.

  /**
   * Speech made alone (POST /v1/speech): `text` in the voice a session would speak it in, as WAV streamed as it is
   * made, for a voice's preview. Billed to `subject`'s `bucket` per second made. Nothing of it is kept.
   */
  async speech(body: SpeechRequest, signal?: AbortSignal): Promise<{ audio: ReadableStream<Uint8Array>; contentType: string }> {
    const response = await (this.config.fetch ?? fetch)(new URL("/v1/speech", this.config.url), {
      method: "POST", headers: { authorization: `Bearer ${this.config.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ format: "wav", ...body }), signal: signal ?? AbortSignal.timeout(30_000),
    });
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "");
      let error: any = null;
      try { error = text ? JSON.parse(text) : null; } catch {}
      throw new CamelRunError(response.status, String(error?.error ?? error?.message ?? `camelRun answered ${response.status}`).slice(0, 500), typeof error?.code === "string" ? error.code : undefined,
        retryAfter(response.headers.get("retry-after")));
    }
    return { audio: response.body as ReadableStream<Uint8Array>, contentType: response.headers.get("content-type") ?? "audio/wav" };
  }

  /**
   * Record a session's call (POST …/recording, qaml-ai/run#503): its audio kept as Ogg Opus until it stops, then made
   * into files camelRun keeps `retentionHours`. camelRun before recordings answers 404.
   */
  async startRecording(session: string, body: { tracks: "mixed" | "speakers"; maxMinutes: number; maxBytes: number; retentionHours: number; metadata: Record<string, unknown> }): Promise<CamelRunRecording> {
    return (await this.call<CamelRunRecording>("POST", `/v1/voice/sessions/${encodeURIComponent(session)}/recording`, { body, signal: AbortSignal.timeout(15_000) }))!;
  }

  /** Stop it: the recording with its files once made (20 s at most, else `stopping`). */
  async stopRecording(session: string): Promise<CamelRunRecording> {
    return (await this.call<CamelRunRecording>("DELETE", `/v1/voice/sessions/${encodeURIComponent(session)}/recording`, { signal: AbortSignal.timeout(30_000) }))!;
  }

  async recording(id: string): Promise<CamelRunRecording | null> {
    return this.call<CamelRunRecording>("GET", `/v1/voice/recordings/${encodeURIComponent(id)}`, { ok404: true, signal: AbortSignal.timeout(15_000) });
  }

  /** One of its files' bytes, `maxBytes` at most. */
  async recordingFile(id: string, name: string, maxBytes: number): Promise<Uint8Array> {
    const response = await (this.config.fetch ?? fetch)(new URL(`/v1/voice/recordings/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`, this.config.url), {
      headers: { authorization: `Bearer ${this.config.apiKey}` }, signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new CamelRunError(response.status, response.status === 410 || response.status === 404 ? "The recording's files are no longer kept" : `camelRun answered ${response.status}`);
    }
    if (Number(response.headers.get("content-length")) > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new RangeError(`the file is over ${Math.round(maxBytes / 1024 / 1024)} MiB`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new RangeError(`the file is over ${Math.round(maxBytes / 1024 / 1024)} MiB`);
    return bytes;
  }

  async deleteRecording(id: string): Promise<void> {
    await this.call("DELETE", `/v1/voice/recordings/${encodeURIComponent(id)}`, { ok404: true, signal: AbortSignal.timeout(15_000) });
  }

  /** Start listening with the voice credentials Discord gave the bot's gateway: the session and the notice to post. */
  async createVoiceSession(body: VoiceSessionInput, signal?: AbortSignal, headers?: Record<string, string>): Promise<VoiceSessionCreated> {
    return (await this.call<VoiceSessionCreated>("POST", "/v1/voice/sessions", { body, ...(headers ? { headers } : {}), ...(signal ? { signal } : {}) }))!;
  }

  private async callVoiceV2<T>(
    method: string,
    path: string,
    options: { body?: unknown; signal?: AbortSignal; ok404?: boolean } = {},
  ): Promise<T | null> {
    const v2 = this.config.voiceV2!;
    const base = (v2.url ?? BUILDER_V2_RUNTIME).replace(/\/+$/, "");
    const response = await (this.config.fetch ?? fetch)(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${v2.apiKey}`,
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: options.signal ?? AbortSignal.timeout(40_000),
    });
    if (response.status === 404 && options.ok404) return null;
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok) {
      const errObj = body?.error && typeof body.error === "object" ? body.error : null;
      const msg = String(errObj?.message ?? body?.error ?? body?.message ?? `camelRun answered ${response.status}`).slice(0, 500);
      const code = typeof errObj?.code === "string" ? errObj.code : typeof body?.code === "string" ? body.code : undefined;
      throw new CamelRunError(response.status, msg, code, retryAfter(response.headers.get("retry-after")));
    }
    return body as T;
  }

  async createVoiceCall(body: VoiceCallInput) {
    if (this.config.voiceV2 && body.agent.startsWith("agt_")) {
      return (await this.callVoiceV2<{ id: string; connect: { sdpAnswer: string } | { signedUrl: string; conversationId: string } }>(
        "POST", "/voice/calls", { body, signal: AbortSignal.timeout(12_000) }))!;
    }
    return (await this.call<{ id: string; connect: { sdpAnswer: string } | { signedUrl: string; conversationId: string } }>(
      "POST", "/v1/voice/sessions", { body, signal: AbortSignal.timeout(12_000) }))!;
  }

  async voiceTranscript(id: string, body: { speaker: string; text: string; seconds?: number; startedAt?: number; endedAt?: number }): Promise<{ seq: number }> {
    if (this.config.voiceV2 && id.startsWith("vc_")) {
      return (await this.callVoiceV2<{ seq: number }>("POST", `/voice/calls/${encodeURIComponent(id)}/transcript`,
        { body, signal: AbortSignal.timeout(12_000) }))!;
    }
    return (await this.call<{ seq: number }>("POST", `/v1/voice/sessions/${encodeURIComponent(id)}/transcript`,
      { body, signal: AbortSignal.timeout(12_000) }))!;
  }

  async endVoiceCall(id: string, reason: string): Promise<void> {
    if (this.config.voiceV2 && id.startsWith("vc_")) {
      await this.callVoiceV2("POST", `/voice/calls/${encodeURIComponent(id)}/end`, { body: { reason }, ok404: true, signal: AbortSignal.timeout(12_000) });
      return;
    }
    await this.call("POST", `/v1/voice/sessions/${encodeURIComponent(id)}/end`, { body: { reason }, ok404: true, signal: AbortSignal.timeout(12_000) });
  }

  async updateVoiceCall(id: string, body: { speakers?: Record<string, string>; metadata?: Record<string, unknown> }): Promise<void> {
    if (this.config.voiceV2 && id.startsWith("vc_")) {
      await this.callVoiceV2("PATCH", `/voice/calls/${encodeURIComponent(id)}`, { body, signal: AbortSignal.timeout(12_000) });
      return;
    }
    await this.call("PATCH", `/v1/voice/sessions/${encodeURIComponent(id)}`, { body, signal: AbortSignal.timeout(12_000) });
  }

  /** Forward what changed in Discord's answers (a new voice server, a move, a new session), or the bots to ignore. */
  async updateVoiceSession(id: string, body: { discord?: { channelId?: string; sessionId?: string; endpoint?: string | null; token?: string }; ignoreUserIds?: string[]; speakers?: Record<string, string> }): Promise<void> {
    await this.call("PATCH", `/v1/voice/sessions/${encodeURIComponent(id)}`, { body, ok404: true });
  }

  /** Stop what the session is saying (DELETE …/speak, which cuts off its realtime brain's answer): whether anything was (a session gone is nothing). */
  async stopSpeaking(id: string): Promise<{ stopped: boolean }> {
    return (await this.call<{ stopped: boolean }>("DELETE", `/v1/voice/sessions/${encodeURIComponent(id)}/speak`, { ok404: true })) ?? { stopped: false };
  }

  /**
   * Say `text` in the session's call (POST …/say): word for word, in its voice, once its turn comes (`interrupt`: now).
   * Its voice.speech.* events have `source: "say"` and the answer's `id`.
   */
  async say(id: string, body: { text: string; interrupt?: boolean }): Promise<{ id: string; queued: number }> {
    return (await this.call<{ id: string; queued: number }>("POST", `/v1/voice/sessions/${encodeURIComponent(id)}/say`, { body }))!;
  }

  /** Have the session's realtime model speak up on its own about `instructions` (POST …/prompt). */
  async promptVoice(id: string, body: { instructions: string; interrupt?: boolean }): Promise<{ id: string; queued: number }> {
    return (await this.call<{ id: string; queued: number }>("POST", `/v1/voice/sessions/${encodeURIComponent(id)}/prompt`, { body }))!;
  }

  /** Queue audio in the session's call (POST …/audio): an https URL camelRun reads as it plays, or the file's bytes. */
  async playAudio(id: string, source: { url: string } | { bytes: Uint8Array }, options: { title?: string; next?: boolean; volume?: number } = {}): Promise<VoiceAudioQueued> {
    const path = `/v1/voice/sessions/${encodeURIComponent(id)}/audio`;
    if ("url" in source) return (await this.call<VoiceAudioQueued>("POST", path, { body: { url: source.url, ...options } }))!;
    const query = new URLSearchParams(Object.entries(options).flatMap(([name, value]) => value === undefined ? [] : [[name, String(value)]]));
    return (await this.call<VoiceAudioQueued>("POST", `${path}${query.size ? `?${query}` : ""}`, { bytes: source.bytes, signal: AbortSignal.timeout(60_000) }))!;
  }

  /** What the session plays and has waiting (GET …/audio), or with `control` after pausing, skipping… (PATCH …/audio). */
  async audio(id: string, control?: { action?: "pause" | "resume" | "skip" | "stop"; volume?: number }): Promise<VoiceAudioState> {
    const path = `/v1/voice/sessions/${encodeURIComponent(id)}/audio`;
    return (await this.call<VoiceAudioState>(control ? "PATCH" : "GET", path, control ? { body: control } : {}))!;
  }

  /** End a session (one gone or ended already is fine). */
  async endVoiceSession(id: string): Promise<void> {
    await this.call("DELETE", `/v1/voice/sessions/${encodeURIComponent(id)}`, { ok404: true });
  }

  /**
   * A voice session a browser joins as the call (camelRun's provider "browser": its socket carries the person's
   * microphone in and the bot's speech out, and mirrors each utterance): for testing a voice bot without Discord.
   */
  async createBrowserVoiceSession(body: BrowserVoiceSessionInput, headers?: Record<string, string>): Promise<BrowserVoiceSession> {
    return (await this.call<BrowserVoiceSession>("POST", "/v1/voice/sessions", { body: { provider: "browser", ...body }, ...(headers ? { headers } : {}), signal: AbortSignal.timeout(15_000) }))!;
  }
}

/** A voice recording as camelRun answers it (qaml-ai/run's VoiceRecording). */
export interface CamelRunRecording {
  id: string; session: string; state: "recording" | "stopping" | "ready" | "failed"; tracks: "mixed" | "speakers";
  maxMinutes: number; startedAt: number; endedAt: number | null;
  endReason: "stopped" | "max_duration" | "max_size" | "session_ended" | "error" | null;
  seconds: number | null; files: Array<{ name: string; contentType: "audio/ogg"; bytes: number; seconds: number; speakerId?: string }>;
  error?: string; expiresAt: number | null; metadata: Record<string, unknown>;
}

/**
 * POST /v1/speech's body, as camel-bots sends it (camelRun's docs/guides/voice.md, "Speech on its own"): no `speech`
 * (providers and their voices), so OpenAI's text to speech says it, in `voice`.
 */
export type VoiceCallInput = ({ provider: "openai"; sdp: string; interruptResponse?: boolean } | { provider: "elevenlabs"; sdp?: never }) & {
  agent: string; subject: string; bucket?: string;
  context?: Record<string, unknown>; metadata?: Record<string, unknown>; speakers?: Record<string, string>;
  maxMinutes?: number; instructions?: string; language?: string; voice?: string; model?: string;
};

export interface SpeechRequest {
  text: string; voice?: string; format?: "wav" | "pcm";
  subject?: string; bucket?: string; context?: Record<string, unknown>;
}

/** A browser call's session settings (camelRun's docs/guides/voice-calls.md, "From a browser"). */
export type BrowserVoiceSessionInput = Omit<VoiceSessionInput, "discord" | "provider"> & {
  deliver: { webhooks: false; agent?: string };
};
export interface BrowserVoiceSession { id: string; browser: { url: string; token: string; expiresAt: number | string } }

/** POST /v1/voice/sessions's body, as camel-bots sends it. */
// SDK 0.22.1 still describes cascade voice: main's API also has listen, Grok and publicOwnerId.
export type VoiceSessionInput = Omit<SdkVoiceSessionInput, "brain" | "realtime"> & {
  brain?: "realtime" | "listen";
  realtime?: Omit<Partial<SdkVoiceRealtime>, "provider"> & {
    provider?: "openai" | "gemini" | "grok" | "elevenlabs";
    publicOwnerId?: string;
  };
};

/** Its answer, the fields read here. */
export interface VoiceSessionCreated {
  id: string; state: string; notice: { channelId: string; text: string };
  /** How the bot should be in the channel (OP 4): unmuted when the session speaks. */
  join?: { self_mute: boolean; self_deaf: boolean };
}

export type VoiceProvider = "elevenlabs" | "grok" | "openai" | "gemini";
export interface LibraryVoice {
  provider: VoiceProvider; id: string; name: string; description: string | null;
  labels: Record<string, string>; previewUrl: string | null; category: string | null; publicOwnerId: string | null;
}
