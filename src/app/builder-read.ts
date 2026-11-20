import { setTimeout as pause } from "node:timers/promises";

type Operation = "history" | "billing" | "state" | "request" | "inputs" | "repo" | "credits";
const TRANSIENT_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"]);

function transportCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause : undefined;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  return typeof code === "string" && TRANSIENT_CODES.has(code) ? code : undefined;
}

function transient(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  const cause = error.cause;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  if (typeof code === "string") return TRANSIENT_CODES.has(code);
  return error.message === "fetch failed";
}

export class BuilderReadUnavailable extends Error {
  readonly status = 503;
  readonly code = "builder_runtime_unavailable";
  constructor() {
    super("Couldn't reach your builder just now. Try again in a moment.");
    this.name = "BuilderReadUnavailable";
  }
}

/** Only a known GET belongs here. The caller supplies one deadline for both attempts, including its JSON body. */
export async function readBuilder<T>(operation: Operation, signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      const value = await read();
      signal.throwIfAborted();
      return value;
    } catch (error) {
      signal.throwIfAborted();
      if (!transient(error)) throw error;
      const code = transportCode(error);
      const fields = { operation, category: "transport", ...(code ? { code } : {}), attempt };
      if (attempt === 2) {
        console.error(JSON.stringify({ type: "builder_read_unavailable", ...fields }));
        throw new BuilderReadUnavailable();
      }
      console.warn(JSON.stringify({ type: "builder_read_retry", ...fields }));
      try { await pause(100, undefined, { signal }); }
      catch (error) { signal.throwIfAborted(); throw error; }
    }
  }
}
