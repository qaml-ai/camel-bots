/**
 * Limits people hit, seen (docs/operations/README.md, "Budgets and limits"). limitHit logs `limit_hit` at most once per
 * limit, bot (or owner, when there is no bot) and minute, and counts every hit for `takeLimitHits`: a node writes them
 * as one `limit_hits` ops event a minute (src/app/node.ts), which the digest's "Limits yesterday" line reads. Names
 * and numbers only: never a message's text, a token, or a sender's address. It touches only memory, so a caller's
 * refusal has no new way to fail and costs a map update.
 */
export interface LimitHits {
  limit: string;
  bot: string | null;
  owner: string | null;
  /** The limit's value, or what it was hit on (a breaker's kind). */
  value: number | string | null;
  /** Hits since the last take. */
  n: number;
}

/** The distinct (limit, bot, owner) kept between takes: past it, a limit's other hits count under no bot or owner. */
const MAX_COUNTED = 5_000;

const counted = new Map<string, LimitHits>();
const logged = new Set<string>();
let loggedMinute = 0;

/** `owner` null when the caller doesn't know it: the digest finds it from `bot`. */
export function limitHit(limit: string, bot: string | null, owner: string | null, value: number | string | null = null, now = Date.now()): void {
  const minute = Math.floor(now / 60_000);
  if (minute !== loggedMinute) {
    loggedMinute = minute;
    logged.clear();
  }
  const key = `${limit}\0${bot ?? ""}\0${owner ?? ""}`;
  const once = `${limit}\0${bot ?? owner ?? ""}`;
  if (!logged.has(once)) {
    logged.add(once);
    console.log(JSON.stringify({ type: "limit_hit", limit, bot, owner, value }));
  }
  const entry = counted.get(key);
  if (entry) entry.n++;
  else if (counted.size < MAX_COUNTED) counted.set(key, { limit, bot, owner, value, n: 1 });
  else {
    const rest = `${limit}\0\0`;
    const other = counted.get(rest);
    if (other) other.n++;
    else counted.set(rest, { limit, bot: null, owner: null, value, n: 1 });
  }
}

/** The hits since the last take, and none again. */
export function takeLimitHits(): LimitHits[] {
  const taken = [...counted.values()];
  counted.clear();
  return taken;
}
