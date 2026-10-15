/**
 * The few camelRun REST calls the SDK has no fire-and-forget form of (docs/agents.md): start a prompt and return its
 * 202, read a request's record, long-poll an agent's events, stop and delete an agent. Operator calls, with the
 * node's API key; nothing here logs a token or a prompt.
 */

export interface CamelRunConfig { url: string; apiKey: string; fetch?: typeof globalThis.fetch }

/** A camelRun answer that was not 2xx: its status, its code and message when it gave them, and its Retry-After. */
export class CamelRunError extends Error {
  readonly status: number;
  readonly code?: string;
  /** How long camelRun asked to wait (Retry-After, on a 429 or 503), in ms. */
  readonly retryAfterMs?: number;
  constructor(status: number, message: string, code?: string, retryAfterMs?: number) {
    super(message);
    this.name = "CamelRunError";
    this.status = status;
    if (code) this.code = code;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/** A Retry-After header (seconds, or an HTTP date) in ms from now; undefined without one. */
function retryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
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
  /** With code end_user_credit: why the end user's credit stopped it (balance, daily_limit). */
  reason?: string;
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
 * own responses; compaction: summaries of older context; transcription; image). `cost` is what the monthly cap counts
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

/**
 * camelRun's end-user credits (docs/guides/end-user-credits.md in camelRun), the fields read here. Amounts are integer
 * micro-USD (1 USD = 1,000,000).
 */
export interface EndUserSettings { enabled: boolean; allowances: Record<string, number>; dailyLimit: number | null; markupBps: number; lowBalance: number | null; updatedAt: number | null }
/** One bucket of an end user's day: its allowance, what it spent of it and of the balance, and what calls hold. */
export interface EndUserBucketDay { bucket: string; allowance: number; allowanceSpent: number; paidSpent: number; held: number; allowanceLeft: number }
export interface EndUser {
  id: string; enabled: boolean; balance: number; held: number; available: number; dailyLimit: number | null; markupBps: number;
  overrides: { allowances: Record<string, number>; dailyLimit: number | null };
  today: { day: string; paidSpent: number; buckets: EndUserBucketDay[] };
}
export interface EndUserLedgerEntry {
  id: number; kind: "grant" | "refund" | "adjustment" | "usage"; amount: number; raw: number; allowance: number; bucket: string | null;
  key: string; reference: string | null; metadata: Record<string, unknown>; balanceAfter: number; createdAt: number;
}

/** One frame of an agent's event stream, from a long poll. */
export interface EventFrame { id: string; data: Record<string, any> }

/** An agent's file path as it may be asked for: under /workspace or /bot, with no empty, "." or ".." segment. */
export const AGENT_FILE_PATH = /^\/(workspace|bot)(\/(?!\.\.?(\/|$))[^/\0]+)+$/;
/** `path` when it is one (AGENT_FILE_PATH), else null. */
export const agentFilePath = (path: unknown): string | null => typeof path === "string" && path.length <= 1024 && AGENT_FILE_PATH.test(path) ? path : null;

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
    if (!response.ok) {
      throw new CamelRunError(response.status, String(body?.error ?? body?.message ?? `camelRun answered ${response.status}`).slice(0, 500), typeof body?.code === "string" ? body.code : undefined,
        retryAfter(response.headers.get("retry-after")));
    }
    return body as T;
  }

  /**
   * Start a run (202 at once). `requestId` makes it idempotent: sending the same one again returns the same request.
   * `files` by URL are fetched by camelRun into the agent's workspace (audio among them transcribed for the model);
   * bytes go with the message, as base64 (4 MiB across its files).
   */
  prompt(agentId: string, input: {
    text: string; requestId: string; from?: { id: string; name: string }; spendLimit?: { usd: number }; metadata?: Record<string, string>;
    /** With end-user credits on (src/app/credits.ts): the bucket of the agent's subject this run spends from, instead of the agent's. */
    bucket?: string;
    files?: Array<{ url: string; name?: string; contentType?: string } | { data: Uint8Array; name?: string; contentType?: string }>;
    /** none: the model sees the system prompt and this text only, none of the agent's history (the run is still recorded). */
    history?: "none";
  }, signal?: AbortSignal) {
    const files = input.files?.map(file => "data" in file ? { ...file, data: Buffer.from(file.data).toString("base64") } : file);
    return this.call<RequestRecord>("POST", `/v1/agents/${encodeURIComponent(agentId)}/prompt`, { body: { ...input, ...(files ? { files } : {}) }, ...(signal ? { signal } : {}) }) as Promise<RequestRecord>;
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

  /** The tenant's end-user credit settings (GET /v1/end-user-settings). */
  async endUserSettings(signal?: AbortSignal): Promise<EndUserSettings> {
    return (await this.call<EndUserSettings>("GET", "/v1/end-user-settings", signal ? { signal } : {}))!;
  }

  /** Change the tenant's end-user credit settings (PUT /v1/end-user-settings): fields left out keep their values. */
  async configureEndUsers(body: Partial<Omit<EndUserSettings, "updatedAt">>, signal?: AbortSignal): Promise<EndUserSettings> {
    return (await this.call<EndUserSettings>("PUT", "/v1/end-user-settings", { body, ...(signal ? { signal } : {}) }))!;
  }

  /** An end user's credit (GET /v1/end-users/:id), today's spend of each of `buckets` with it. */
  async endUser(id: string, buckets: string[], signal?: AbortSignal): Promise<EndUser> {
    const query = buckets.length ? `?buckets=${buckets.map(encodeURIComponent).join(",")}` : "";
    return (await this.call<EndUser>("GET", `/v1/end-users/${encodeURIComponent(id)}${query}`, signal ? { signal } : {}))!;
  }

  /** An end user's own allowances (merged; null removes one) and daily limit (PATCH /v1/end-users/:id). */
  async updateEndUser(id: string, body: { allowances?: Record<string, number | null>; dailyLimit?: number | null }, signal?: AbortSignal): Promise<EndUser> {
    return (await this.call<EndUser>("PATCH", `/v1/end-users/${encodeURIComponent(id)}`, { body, ...(signal ? { signal } : {}) }))!;
  }

  /** A page of an end user's ledger, newest first (GET /v1/end-users/:id/ledger): `next` is the older page's `before`. */
  async endUserLedger(id: string, options: { limit?: number; before?: number } = {}, signal?: AbortSignal): Promise<{ entries: EndUserLedgerEntry[]; next?: number }> {
    const query = [options.limit ? `limit=${options.limit}` : "", options.before !== undefined ? `before=${options.before}` : ""].filter(Boolean).join("&");
    return (await this.call<{ entries: EndUserLedgerEntry[]; next?: number }>("GET", `/v1/end-users/${encodeURIComponent(id)}/ledger${query ? `?${query}` : ""}`, signal ? { signal } : {}))!;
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
   * A file the agent presented (or a look's card sets): through its signed link (`file_presented`'s url), else (none, or
   * refused: links last 15 minutes) a link signed for it now with the node's key (POST /v1/agents/:id/links), by the path
   * the agent sees it at. That path is the model's to give: only one under /workspace or /bot, with no "." or ".."
   * segment, is asked for (AGENT_FILE_PATH, as Builder.agentFile takes them). At most `maxBytes`, or it throws.
   */
  async download(agentId: string, file: { url?: string; path: string }, maxBytes: number): Promise<Uint8Array> {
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
   */
  history(agentId: string, limit: number, signal?: AbortSignal, before?: number) {
    return this.call<{ entries?: Array<{ index: number; message: any }>; next?: number | null; total?: number }>("GET", `/v1/agents/${encodeURIComponent(agentId)}/history?limit=${limit}${before !== undefined ? `&before=${before}` : ""}`, {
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

  /**
   * What the agent's spend limit has counted since it was last set (GET /v1/agents/:id's `spendLimit.spent`): 0 with no
   * limit, null when camelRun has no such agent. Given up on after 15 s, or on `signal`.
   */
  async agentSpent(agentId: string, signal?: AbortSignal): Promise<number | null> {
    const agent = await this.call<{ spendLimit?: { spent?: number } | null }>("GET", `/v1/agents/${encodeURIComponent(agentId)}`, {
      ok404: true, signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
    });
    return agent ? Number(agent.spendLimit?.spent ?? 0) : null;
  }

  /** The catalog's models this tenant has a key for (GET /v1/models?available=true): `id` is what a run's `model` takes. */
  async models(signal?: AbortSignal): Promise<CamelRunModel[]> {
    return (await this.call<CamelRunModel[]>("GET", "/v1/models?available=true", signal ? { signal } : {})) ?? [];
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
