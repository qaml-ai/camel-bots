/**
 * The few camelRun REST calls the SDK has no fire-and-forget form of (docs/agents.md): start a prompt and return its
 * 202, read a request's record, long-poll an agent's events, stop and delete an agent. Operator calls, with the
 * node's API key; nothing here logs a token or a prompt.
 */

export interface CamelRunConfig { url: string; apiKey: string; fetch?: typeof globalThis.fetch }

/** A camelRun answer that was not 2xx: its status, and its code and message when it gave them. */
export class CamelRunError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "CamelRunError";
    this.status = status;
    if (code) this.code = code;
  }
}

/** A request's record (GET /v1/agents/:id/requests/:id): `state` running or completed, and its outcome once settled. */
export interface RequestRecord {
  id: string;
  state: string;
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
  /** `models`: which concrete models answered the run, and how many responses each (camelRun with model profiles). */
  usage?: { costUsd?: number; subagentCostUsd?: number; imageCostUsd?: number; models?: Record<string, number> } | null;
  /** A run asked for `output` (a schema): its answer in that shape. */
  output?: unknown;
}

/** One model of a profile's chain, as the camelRun node answering sees it: cooling after recent failures, or ok. */
export interface ModelHealth { model: string; state: "ok" | "cooling"; until: number | null; reason: string | null; failures: number; lastFailedAt: number | null }
/** A tenant's named model profile (GET /v1/model-profiles): its chain of models, most preferred first. */
export interface ModelProfile { name: string; description?: string; models: string[]; updatedAt?: number; health?: ModelHealth[] }

/** One frame of an agent's event stream, from a long poll. */
export interface EventFrame { id: string; data: Record<string, any> }

export class CamelRun {
  private readonly config: CamelRunConfig;
  constructor(config: CamelRunConfig) { this.config = config; }

  private async call<T>(method: string, path: string, options: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; ok404?: boolean } = {}): Promise<T | null> {
    const response = await (this.config.fetch ?? fetch)(new URL(path, this.config.url), {
      method,
      headers: { authorization: `Bearer ${this.config.apiKey}`, ...(options.body !== undefined ? { "content-type": "application/json" } : {}), ...options.headers },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: options.signal ?? AbortSignal.timeout(40_000),
    });
    if (response.status === 404 && options.ok404) return null;
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok) throw new CamelRunError(response.status, String(body?.error ?? body?.message ?? `camelRun answered ${response.status}`).slice(0, 500), typeof body?.code === "string" ? body.code : undefined);
    return body as T;
  }

  /**
   * Start a run (202 at once). `requestId` makes it idempotent: sending the same one again returns the same request.
   * `files` by URL are fetched by camelRun into the agent's workspace (audio among them transcribed for the model).
   */
  prompt(agentId: string, input: {
    text: string; requestId: string; from?: { id: string; name: string }; spendLimit?: { usd: number }; metadata?: Record<string, string>;
    files?: Array<{ url: string; name?: string; contentType?: string }>;
  }) {
    return this.call<RequestRecord>("POST", `/v1/agents/${encodeURIComponent(agentId)}/prompt`, { body: input }) as Promise<RequestRecord>;
  }

  /** A request's record, waiting up to `wait` seconds (at most 25) for a running one to settle. */
  request(agentId: string, requestId: string, wait = 0, signal?: AbortSignal) {
    return this.call<RequestRecord>("GET", `/v1/agents/${encodeURIComponent(agentId)}/requests/${encodeURIComponent(requestId)}${wait ? `?wait=${wait}` : ""}`, {
      ...(signal ? { signal } : {}),
    }) as Promise<RequestRecord>;
  }

  /** A request's record now, or null when camelRun has none of that id (a run that was never queued). */
  async requestOrNull(agentId: string, requestId: string, signal?: AbortSignal): Promise<RequestRecord | null> {
    return this.call<RequestRecord>("GET", `/v1/agents/${encodeURIComponent(agentId)}/requests/${encodeURIComponent(requestId)}`, { ok404: true, ...(signal ? { signal } : {}) });
  }

  /**
   * The agent's events after `cursor`, waiting up to `wait` seconds for one (a snapshot first where it cannot replay);
   * with `subagents`, its sub-agents' too (subagent_start, subagent_end, ...).
   */
  async events(agentId: string, cursor: string | null, wait: number, signal?: AbortSignal, options: { subagents?: boolean } = {}): Promise<{ cursor: string | null; events: EventFrame[] }> {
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
   * A file the agent presented: through its signed link (`file_presented`'s url), else the agent's files with the
   * node's key. At most `maxBytes`, or it throws.
   */
  async download(agentId: string, file: { url?: string; path: string }, maxBytes: number): Promise<Uint8Array> {
    const response = file.url
      ? await (this.config.fetch ?? fetch)(new URL(file.url, this.config.url), { signal: AbortSignal.timeout(30_000) })
      : await (this.config.fetch ?? fetch)(new URL(`/v1/agents/${encodeURIComponent(agentId)}/files/${file.path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/")}`, this.config.url), {
        headers: { authorization: `Bearer ${this.config.apiKey}` }, signal: AbortSignal.timeout(30_000),
      });
    if (!response.ok) throw new CamelRunError(response.status, `camelRun answered ${response.status} for a presented file`);
    if (Number(response.headers.get("content-length") ?? 0) > maxBytes) throw new Error(`the file is over ${maxBytes} bytes`);
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.byteLength > maxBytes) throw new Error(`the file is over ${maxBytes} bytes`);
    return data;
  }

  /** The latest page of the agent's history: at least `limit` messages, in whole turns (null when there is no agent). */
  history(agentId: string, limit: number, signal?: AbortSignal) {
    return this.call<{ entries?: Array<{ index: number; message: any }>; total?: number }>("GET", `/v1/agents/${encodeURIComponent(agentId)}/history?limit=${limit}`, {
      ok404: true, ...(signal ? { signal } : {}),
    });
  }

  /** The tenant's model spend this UTC month in USD (GET /v1/usage, summed from the month's first day): what its monthly cap counts. */
  async monthSpend(now = new Date()): Promise<number> {
    const month = now.toISOString().slice(0, 7);
    const usage = await this.call<{ days?: Array<{ day: string; cost: number }> }>("GET", `/v1/usage?days=${now.getUTCDate()}`);
    return (usage?.days ?? []).filter(entry => entry.day.startsWith(month)).reduce((sum, entry) => sum + Number(entry.cost || 0), 0);
  }

  /** The tenant's model profiles, or null when camelRun predates them (404 for the route). */
  async modelProfiles(signal?: AbortSignal): Promise<ModelProfile[] | null> {
    // A bare array (as GET /v1/providers answers); `{ data }` is taken too.
    const answer = await this.call<ModelProfile[] | { data?: ModelProfile[] }>("GET", "/v1/model-profiles", { ok404: true, signal: signal ?? AbortSignal.timeout(15_000) });
    if (answer === null) return null;
    return Array.isArray(answer) ? answer : answer?.data ?? [];
  }

  /** Set a profile's chain (1-8 "provider/model-id" refs, most preferred first): camelRun refuses unknown models (400). */
  putModelProfile(name: string, profile: { models: string[]; description?: string }) {
    return this.call<ModelProfile>("PUT", `/v1/model-profiles/${encodeURIComponent(name)}`, { body: profile }) as Promise<ModelProfile>;
  }

  /** Stop the agent's running turn and the ones queued behind it. */
  async abort(agentId: string) {
    await this.call("POST", `/v1/agents/${encodeURIComponent(agentId)}/abort`, { body: {}, ok404: true });
  }

  /** Delete the agent, its history and its files (an agent already gone is fine). */
  async deleteAgent(agentId: string) {
    await this.call("DELETE", `/v1/agents/${encodeURIComponent(agentId)}`, { ok404: true });
  }
}
