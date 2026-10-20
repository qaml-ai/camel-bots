/**
 * The front door's counts (front_door_days, migrations/110_front_door_days.sql): views of bots.camelai.com/ signed out
 * and presses of its Sign in with Discord, by UTC day and how the visit came (src/shared/front-door.ts), from POST
 * /api/front-door. With sign-ups by day, they give a visit-to-sign-in rate (the ops connector's front_door_daily).
 * Counts only: nothing about who sent one is kept.
 *
 * Anyone can send them (the page is signed out), so a node counts at most PER_MINUTE a minute and drops the rest that
 * minute. Counting never throws: a write that fails is logged and lost.
 */
import type { Db } from "../db.ts";
import type { FrontDoorEvent, FrontDoorSource } from "../shared/front-door.ts";

/** A node's most a minute: well past a busy day's (a few hundred views), well short of filling the table. */
export const FRONT_DOOR_PER_MINUTE = 300;

const UPSERT = `
  insert into front_door_days (day, event, source, count) values ((now() at time zone 'utc')::date, $1, $2, 1)
  on conflict (day, event, source) do update set count = front_door_days.count + 1`;

export class FrontDoorCounts {
  readonly #db: Pick<Db, "query">;
  readonly #perMinute: number;
  #minute = 0;
  #count = 0;

  constructor(db: Pick<Db, "query">, perMinute = FRONT_DOOR_PER_MINUTE) {
    this.#db = db;
    this.#perMinute = perMinute;
  }

  /** Count one: false when this minute's are used up (it isn't counted). */
  async add(event: FrontDoorEvent, source: FrontDoorSource, now = Date.now()): Promise<boolean> {
    const minute = Math.floor(now / 60_000);
    if (minute !== this.#minute) { this.#minute = minute; this.#count = 0; }
    if (++this.#count > this.#perMinute) return false;
    await this.#db.query(UPSERT, [event, source]).catch((error: unknown) => console.error(JSON.stringify({ type: "front_door_count_failed", event, source, error: (error as Error).message })));
    return true;
  }
}
