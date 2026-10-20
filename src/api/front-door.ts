/**
 * The front door's counts (front_door_days, migrations/113_front_door_days.sql): views of bots.camelai.com/ signed out
 * and presses of its Sign in with Discord, by UTC day and how the visit came (src/shared/front-door.ts), from POST
 * /api/front-door. With sign-ups by day, they give a visit-to-sign-in rate (the ops connector's front_door_daily).
 * Counts only: nothing about who sent one is kept.
 *
 * Anyone can send them (the page is signed out), so a node counts at most PER_CLIENT a minute from one client and
 * PER_MINUTE in all, and drops the rest that minute. A client is its address (clientIp), hashed with a key this process
 * makes up, held in memory for the minute only: never written, logged or sent. Counting never throws: a write that
 * fails is logged and lost.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { Db } from "../db.ts";
import type { FrontDoorEvent, FrontDoorSource } from "../shared/front-door.ts";

/** A node's most a minute: well past a busy day's (a few hundred views), well short of filling the table. */
export const FRONT_DOOR_PER_MINUTE = 300;
/** One client's most a minute: a visit sends two (its view and its sign-in), a reload or a retry a few more. */
export const FRONT_DOOR_PER_CLIENT = 10;
/** The most clients kept in a minute: past it, a new one that minute isn't counted. */
const CLIENTS_PER_MINUTE = 10_000;

const UPSERT = `
  insert into front_door_days (day, event, source, count) values ((now() at time zone 'utc')::date, $1, $2, 1)
  on conflict (day, event, source) do update set count = front_door_days.count + 1`;

export class FrontDoorCounts {
  readonly #db: Pick<Db, "query">;
  readonly #perMinute: number;
  readonly #perClient: number;
  readonly #key = randomBytes(32);
  #minute = 0;
  #count = 0;
  readonly #clients = new Map<string, number>();

  constructor(db: Pick<Db, "query">, limits: { perMinute?: number; perClient?: number } = {}) {
    this.#db = db;
    this.#perMinute = limits.perMinute ?? FRONT_DOOR_PER_MINUTE;
    this.#perClient = limits.perClient ?? FRONT_DOOR_PER_CLIENT;
  }

  /** Count one from `client` (its address): false when this minute's are used up, the client's or the node's. */
  async add(event: FrontDoorEvent, source: FrontDoorSource, client: string, now = Date.now()): Promise<boolean> {
    const minute = Math.floor(now / 60_000);
    if (minute !== this.#minute) {
      this.#minute = minute;
      this.#count = 0;
      this.#clients.clear();
    }
    const who = createHmac("sha256", this.#key).update(client).digest("base64url");
    const sent = this.#clients.get(who) ?? 0;
    if (sent >= this.#perClient || (sent === 0 && this.#clients.size >= CLIENTS_PER_MINUTE)) return false;
    this.#clients.set(who, sent + 1);
    if (++this.#count > this.#perMinute) return false;
    await this.#db.query(UPSERT, [event, source]).catch((error: unknown) => console.error(JSON.stringify({ type: "front_door_count_failed", event, source, error: (error as Error).message })));
    return true;
  }
}
