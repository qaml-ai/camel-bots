import { createHmac, randomBytes } from "node:crypto";
import { isIPv6 } from "node:net";

/** The most clients a limit keeps in a minute: past it, a new one that minute is refused. */
const CLIENTS_PER_MINUTE = 10_000;

/**
 * Pure-data per-minute client-limit state safe to persist across Cloudflare Worker requests inside one isolate.
 * The HMAC key is generated lazily on first `take()` inside a request (never at module global scope).
 */
export interface ClientLimitState {
  key: Buffer | null;
  minute: number;
  readonly clients: Map<string, number>;
}

export function createClientLimitState(): ClientLimitState {
  return { key: null, minute: 0, clients: new Map() };
}

/**
 * At most `perClient` a minute from one client, on this node, for routes anyone can call without a session (the front
 * door's counts, the web app's error reports). A client is its address (clientIp), hashed with a key this process makes
 * up, held in memory for the minute only: never written, logged or sent.
 */
export class ClientLimit {
  readonly #perClient: number;
  readonly #now: () => number;
  readonly #state: ClientLimitState;

  /** `now`: the clock the minute is read from (the API's, so a test pins it). */
  constructor(perClient: number, now: () => number = Date.now, state: ClientLimitState = createClientLimitState()) {
    this.#perClient = perClient;
    this.#now = now;
    this.#state = state;
  }

  /** Count one from `client`: false once its minute's are used up (or the minute's clients are). */
  take(client: string, now = this.#now()): boolean {
    const minute = Math.floor(now / 60_000);
    if (minute !== this.#state.minute) {
      this.#state.minute = minute;
      this.#state.clients.clear();
    }
    const key = (this.#state.key ??= randomBytes(32));
    const who = createHmac("sha256", key).update(client).digest("base64url");
    const sent = this.#state.clients.get(who) ?? 0;
    if (sent >= this.#perClient || (sent === 0 && this.#state.clients.size >= CLIENTS_PER_MINUTE)) return false;
    this.#state.clients.set(who, sent + 1);
    return true;
  }

  /** Seconds until the next minute, when a refused client may send again (Retry-After). */
  static retryAfter(now = Date.now()): number {
    return 60 - Math.floor((now % 60_000) / 1000);
  }
}

/**
 * The client's address: Cloudflare's CF-Connecting-IP (the load balancer takes connections from Cloudflare's ranges
 * only, infra/terraform/alb.tf), else the address the load balancer appended last to X-Forwarded-For, else "local".
 * Its country, as Cloudflare says it, is countryOf's (src/api/signup-context.ts).
 */
export function clientIp(request: Request): string {
  const cloudflare = request.headers.get("cf-connecting-ip")?.trim();
  if (cloudflare) return cloudflare.slice(0, 64);
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return forwarded ? forwarded.slice(0, 64) : "local";
}

/**
 * The client's network, for counting what it does: its IPv6 /64 (a host can change its address within one), else its
 * address (an IPv4 one written as IPv6, `::ffff:203.0.113.9`, too).
 */
export function clientNetwork(request: Request): string {
  const address = clientIp(request);
  if (!isIPv6(address) || address.includes(".")) return address;
  const [head = "", tail = ""] = address.toLowerCase().split("%")[0]!.split("::");
  const left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map(group => group.padStart(4, "0")).join(":")}::/64`;
}
