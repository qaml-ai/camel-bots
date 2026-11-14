import { createHmac, randomBytes } from "node:crypto";

/** The most clients a limit keeps in a minute: past it, a new one that minute is refused. */
const CLIENTS_PER_MINUTE = 10_000;

/**
 * At most `perClient` a minute from one client, on this node, for routes anyone can call without a session (the front
 * door's counts, the web app's error reports). A client is its address (clientIp), hashed with a key this process makes
 * up, held in memory for the minute only: never written, logged or sent.
 */
export class ClientLimit {
  readonly #perClient: number;
  readonly #now: () => number;
  readonly #key = randomBytes(32);
  #minute = 0;
  readonly #clients = new Map<string, number>();

  /** `now`: the clock the minute is read from (the API's, so a test pins it). */
  constructor(perClient: number, now: () => number = Date.now) {
    this.#perClient = perClient;
    this.#now = now;
  }

  /** Count one from `client`: false once its minute's are used up (or the minute's clients are). */
  take(client: string, now = this.#now()): boolean {
    const minute = Math.floor(now / 60_000);
    if (minute !== this.#minute) {
      this.#minute = minute;
      this.#clients.clear();
    }
    const who = createHmac("sha256", this.#key).update(client).digest("base64url");
    const sent = this.#clients.get(who) ?? 0;
    if (sent >= this.#perClient || (sent === 0 && this.#clients.size >= CLIENTS_PER_MINUTE)) return false;
    this.#clients.set(who, sent + 1);
    return true;
  }

  /** Seconds until the next minute, when a refused client may send again (Retry-After). */
  static retryAfter(now = Date.now()): number {
    return 60 - Math.floor((now % 60_000) / 1000);
  }
}
