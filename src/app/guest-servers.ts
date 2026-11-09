import type pg from "pg";

const CACHE_MS = 30_000;
const CACHE_SIZE = 10_000;
const caches = new WeakMap<pg.Pool, Map<string, { until: number; value: Promise<boolean> }>>();
const events = new WeakMap<object, Promise<boolean>>();

/** Other servers are added through a public link. Share a read across calls, and keep an event's answer throughout. */
export function isGuestServer(db: pg.Pool, bot: string, guild?: string | null, event?: object): Promise<boolean> {
  if (!guild) return Promise.resolve(false);
  const known = event && events.get(event);
  if (known) return known;
  let cache = caches.get(db);
  if (!cache) { cache = new Map(); caches.set(db, cache); }
  const key = `${bot}/${guild}`;
  let entry = cache.get(key);
  if (!entry || entry.until <= Date.now()) {
    const value = db.query("select 1 from bot_public_servers where bot = $1 and guild = $2", [bot, guild]).then(result => !!result.rowCount);
    entry = { until: Date.now() + CACHE_MS, value };
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
    const saved = entry;
    void value.catch(() => { if (cache.get(key) === saved) cache.delete(key); });
  }
  if (event) events.set(event, entry.value);
  return entry.value;
}

/**
 * A conversation's key in bot_agents: an other server's is its own per guild (`g:<guild>:<key>`), and its camelRun agent
 * is a guest agent (`cbg-`). A bot's own keys are never rewritten, so no existing agent loses its history. Only a key
 * an owner's server chose that spells out a guest server's id could meet a guest one, which bot code has no reason to do.
 */
export const conversationKey = (key: string, guestGuild?: string) => guestGuild ? `g:${guestGuild}:${key}` : key;
