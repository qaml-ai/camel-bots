import { createHash, timingSafeEqual } from "node:crypto";

/**
 * The read-only ops tokens (OPS_READ_TOKEN, docs/operations/observability.md): a bearer for GET /api/ops/:tool and
 * nothing else, for a scheduled agent that can't sign in with Discord. It reads what the team's dashboard reads (the
 * tools of src/ops/mcp.ts: counts, names, times and redacted error text), but for READ_TOKEN_EXCLUDED's, and never the
 * operator API's (OPS_TOKEN) message content or its writes. Several at once, so one can be rotated in before the other goes; each is known in the logs by
 * its id (the first 6 hex of its sha256), never itself, and is held to `perMinute` requests a minute.
 */
export class OpsReadTokens {
  /** Shorter tokens are refused: one is a random 32 bytes (docs/operations/observability.md). */
  static readonly MIN_LENGTH = 32;
  private readonly tokens: Array<{ id: string; hash: Buffer }>;
  private readonly used = new Map<string, { minute: number; count: number }>();
  readonly perMinute: number;

  constructor(tokens: string[], perMinute = 60) {
    this.perMinute = perMinute;
    this.tokens = tokens.map(token => ({ id: tokenId(token), hash: digest(token) }));
  }

  /** OPS_READ_TOKEN's tokens; null when none is set. Too-short ones are left out, and logged by id. */
  static from(tokens: string[] = [], perMinute?: number): OpsReadTokens | null {
    const short = tokens.filter(token => token.length < OpsReadTokens.MIN_LENGTH);
    if (short.length) console.error(JSON.stringify({ type: "ops_read_token_too_short", tokens: short.map(tokenId), min: OpsReadTokens.MIN_LENGTH }));
    const usable = tokens.filter(token => token.length >= OpsReadTokens.MIN_LENGTH);
    return usable.length ? new OpsReadTokens(usable, perMinute) : null;
  }

  /**
   * The id of the token `header` carries (`Bearer <token>`), or null. Compared as hashes in constant time with every
   * token, without stopping at a match, so neither the length nor which token matched shows in the timing.
   */
  reader(header: string | null): string | null {
    const given = digest(/^Bearer (.+)$/.exec(header ?? "")?.[1] ?? "");
    let found: string | null = null;
    for (const token of this.tokens) if (timingSafeEqual(given, token.hash)) found = token.id;
    return found;
  }

  /** Count a request by the token `id`: false past `perMinute` this minute. */
  take(id: string): boolean {
    const minute = Math.floor(Date.now() / 60_000);
    const used = this.used.get(id);
    if (!used || used.minute !== minute) { this.used.set(id, { minute, count: 1 }); return true; }
    return ++used.count <= this.perMinute;
  }
}

/**
 * The tools a read token doesn't open (403 `not_for_read_token`): `spend`, what each named person and bot cost us,
 * `purchases` and `money`, what we sold and took in; `referrals` and `rewards`, attribution and credit rewards; `blockers`, each
 * named person's budget hits, refusals and reports; and `triage` and `triage_problem`, the triage
 * agent's issues with the text it wrote and who asked for each. The agent it is for files issues about production's
 * health and needs none of them (`errors` has camel-builder's failures); the team's session and /ops/mcp have them.
 */
export const READ_TOKEN_EXCLUDED: readonly string[] = ["spend", "purchases", "money", "referrals", "rewards", "creators", "blockers", "triage", "triage_problem"];

const digest = (value: string) => createHash("sha256").update(value).digest();
/** How a token is named in the logs: the first 6 hex of its sha256. */
export const tokenId = (token: string) => digest(token).toString("hex").slice(0, 6);
