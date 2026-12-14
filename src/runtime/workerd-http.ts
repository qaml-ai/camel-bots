/** Shared by the Workers binding and standalone HTTP clients. */
export class WorkerdRequestError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message?: string) {
    super(message ?? `Workerd request failed with HTTP ${status}${body ? `: ${body.slice(0, 300)}` : ""}`);
    this.name = "WorkerdHttpError";
    this.status = status;
    this.body = body;
  }

  detail(): string {
    try {
      const parsed = JSON.parse(this.body) as { error?: unknown };
      if (typeof parsed.error === "string" && parsed.error) return parsed.error;
    } catch {}
    return this.message;
  }
}

export interface WorkerdRequestOptions {
  auth?: boolean;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  migrationShard?: string;
}

function waitBackoff(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    // Keep Node alive until the request settles, even when this is the last timer.
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function requestWorkerd<T>(
  endpoint: string,
  method: "GET" | "POST" | "DELETE",
  options: WorkerdRequestOptions,
  client: {
    fetch: typeof fetch;
    httpError: typeof WorkerdRequestError;
    authToken?: string;
    timeoutMs: number;
    maxAttempts: number;
    retryBaseMs: number;
  },
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.auth && client.authToken) headers.Authorization = `Bearer ${client.authToken}`;
  // Freeze the request across attempts. BotShardDO checks the entire applied prefix under its
  // write lock and commits SQL + checksums together, so even a late commit makes replay a no-op.
  const body = JSON.stringify(options.body);
  if (body !== undefined) headers["content-type"] = "application/json";
  const timeout = options.timeoutMs ?? client.timeoutMs;
  const { signal, migrationShard } = options;
  const migration = migrationShard !== undefined;
  // resetPreviewServer can erase a preview guild's history on another isolate and reuse
  // the same ID. Don't replay old draft SQL into a new database at either HTTP hop.
  const resettable = migration && /--preview-\d+--g\d+$/.test(migrationShard);
  if (resettable) headers["x-camel-no-replay"] = "1";
  let retriedTimeout = false;
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(timeout);
    try {
      const response = await client.fetch(endpoint, {
        method, headers, ...(body !== undefined ? { body } : {}),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok) throw new client.httpError(response.status, await response.text().catch(() => ""));
      return await response.json() as T;
    } catch (error) {
      signal?.throwIfAborted();
      if (resettable || attempt >= client.maxAttempts) throw error;
      const name = (error as { name?: string } | null)?.name;
      const aborted = deadline.aborted || name === "TimeoutError" || name === "AbortError";
      const status = error instanceof WorkerdRequestError ? error.status : undefined;
      if (status !== undefined) {
        // /migrate reports SQL and checksum errors as 400/409 and storage exhaustion as 507.
        const transient = status === 502 || status === 503 || status === 504;
        if (!transient && !(migration && (status === 408 || status === 500))) throw error;
      } else if (aborted && !migration) throw error;
      // Allow one extra long queue wait, within the same budget as fast failures.
      if (migration && (aborted || status === 408 || status === 504)) {
        if (retriedTimeout) throw error;
        retriedTimeout = true;
      }
    }
    const delay = Math.min(1_500, Math.round(client.retryBaseMs * 2 ** (attempt - 1)));
    await waitBackoff(migration ? Math.round(delay * (0.5 + Math.random() / 2)) : delay, signal);
  }
}
