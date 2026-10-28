import type { Db } from "../db.ts";
import { opsEvent } from "../ops/events.ts";

/**
 * The MCP OAuth server's steps (src/api/oauth.ts) and /mcp's calls without a valid token (src/api/mcp.ts), counted on
 * this node by hour: which step, which client, and how it went. When the hour turns (the node's minute tick, or the
 * next count) they are logged, a `mcp_oauth` line a key, and written as one `mcp_oauth` ops event, which the ops
 * connector's after_signin reads by day (`connects`). So a drop in ChatGPT or Codex sign-ups shows whether people
 * stopped arriving or arrived and failed before an account existed.
 *
 * Every value is one of a fixed few: never a User-Agent, a client's name, an id or anything a person typed, so nobody
 * is in them and the keys stay few (MAX_KEYS, in case). Counting never throws, never waits on the database and never
 * changes an answer.
 */

/** The steps, in the order a client takes them. */
export const OAUTH_STEPS = ["mcp_401", "metadata", "register", "authorize", "consent", "token"] as const;
export type OAuthStep = (typeof OAUTH_STEPS)[number];
/**
 * Which client: the sign-up source of the client's registered name (mcpSignupRef: chatgpt, codex or mcp) where the
 * request names a registered client, else what its User-Agent says (clientOfAgent: chatgpt, codex or unknown).
 */
export type OAuthClient = "chatgpt" | "codex" | "mcp" | "unknown";
/** The most keys an hour: past it, new ones are dropped (a bug letting other values in, not real traffic). */
export const MAX_KEYS = 300;
const HOUR_MS = 3600_000;

/**
 * The client a User-Agent names, as mcp.ts's mcp_unauthenticated reads it: ChatGPT's connector sends `openai-mcp`,
 * Codex's `openai-mcp…codex` or `codex-mcp-client`. Anything else is unknown (a browser at /oauth/authorize, say).
 */
export function clientOfAgent(agent: string | null): "chatgpt" | "codex" | "unknown" {
  if (!agent) return "unknown";
  return /codex-mcp-client|openai-mcp.*codex/i.test(agent) ? "codex" : /openai-mcp/i.test(agent) ? "chatgpt" : "unknown";
}

export interface OAuthCount { step: OAuthStep; client: OAuthClient; outcome: string; count: number }

export class OAuthCounts {
  private readonly db: Db;
  private readonly node: string | null;
  private readonly now: () => number;
  private hour: number;
  private counts = new Map<string, OAuthCount>();

  /** `now`: the clock (tests set it). */
  constructor(options: { db: Db; node?: string | null; now?: () => number }) {
    this.db = options.db;
    this.node = options.node ?? null;
    this.now = options.now ?? Date.now;
    this.hour = Math.floor(this.now() / HOUR_MS);
  }

  /** One more `step` by `client` that went `outcome` (a value of a fixed few). Never throws. */
  count(step: OAuthStep, client: OAuthClient, outcome: string): void {
    try {
      void this.flush();
      const key = `${step} ${client} ${outcome}`;
      const counted = this.counts.get(key);
      if (counted) counted.count++;
      else if (this.counts.size < MAX_KEYS) this.counts.set(key, { step, client, outcome, count: 1 });
    } catch { /* counting never fails a request */ }
  }

  /** Once the hour has turned, the last hour's counts logged and written; resolves once written, never rejects. */
  flush(): Promise<void> {
    const hour = Math.floor(this.now() / HOUR_MS);
    return hour === this.hour ? Promise.resolve() : this.write(hour);
  }

  /** The counts of the hour so far, logged and written now: a draining node keeps none. */
  close(): Promise<void> {
    return this.write(this.hour);
  }

  private write(next: number): Promise<void> {
    const hour = new Date(this.hour * HOUR_MS).toISOString(), counts = [...this.counts.values()];
    this.counts = new Map();
    this.hour = next;
    if (!counts.length) return Promise.resolve();
    try {
      for (const entry of counts) console.log(JSON.stringify({ type: "mcp_oauth", hour, ...entry }));
    } catch { /* the event below still has them */ }
    return opsEvent(this.db, "mcp_oauth", null, { hour, counts }, this.node);
  }
}
