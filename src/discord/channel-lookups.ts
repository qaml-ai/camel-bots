import { DiscordApiError, type DiscordRest } from "./rest.ts";

const refused = new Map<string, { until: number; error: DiscordApiError }>();
const refusalKey = (baseUrl: string, bot: string, channel: string) => `${baseUrl}:${bot}:${channel}`;

/**
 * Room for one lookup, asked before it goes to Discord: it throws to refuse it, or gives what to tell once it ended,
 * with Discord's 403 or 404 when it was refused (null when it worked, or had no answer that says the channel is out of
 * reach: a 5xx, a timeout, a rate limit).
 */
export type LookupRoom = () => LookupDone | Promise<LookupDone>;
export type LookupDone = (refusal: DiscordApiError | null) => void;
const free: LookupRoom = () => () => {};

/**
 * A channel, read for a check. A failed probe cannot consume the shared token repeatedly: `room` is asked before each
 * lookup goes to Discord (host.ts gives each one of the event's actions and a slot in the bot's window, back once it
 * worked), and a 403 or 404 is remembered for a minute, so the same id isn't asked again in that time. A lookup that
 * works costs nothing, so a bot posting to many channels it may use has the same room as before.
 */
export async function lookupChannel<T>(rest: DiscordRest, bot: string, channel: string, room: LookupRoom = free): Promise<T> {
  const key = refusalKey(rest.baseUrl, bot, channel), hit = refused.get(key);
  if (hit && hit.until > Date.now()) throw hit.error;
  const done = await room();
  let raw: T;
  // Its own memory, below: a minute, as pages' checks were reviewed with (docs/design/pages.md §10).
  try { raw = await rest.get<T>(`/channels/${channel}`, { remember: false }); }
  catch (error) {
    if (!(error instanceof DiscordApiError && (error.status === 403 || error.status === 404))) {
      done(null);
      throw error;
    }
    // Remembered before it is charged: a charge refused (the event's actions used up) must not let the same probe go out again.
    const now = Date.now();
    if (refused.size >= 10_000) for (const [key, row] of refused) if (row.until <= now) refused.delete(key);
    if (refused.size >= 10_000) refused.delete(refused.keys().next().value!);
    refused.set(key, { until: now + 60_000, error });
    done(error);
    throw error;
  }
  done(null);
  return raw;
}

/** Whether `lookupChannel` would answer this channel now from a refusal it remembers, without asking Discord. */
export function lookupRefused(baseUrl: string, bot: string, channel: string, now = Date.now()): boolean {
  return (refused.get(refusalKey(baseUrl, bot, channel))?.until ?? 0) > now;
}

/** Forgets every remembered refusal (tests). */
export function forgetRefusedLookups(): void { refused.clear(); }

/** How often a server's listing may be read again (`serverChannelIds`), and how long one is kept for ids it has. */
export const LISTING_REREAD_MS = 5_000;
export const LISTING_KEEP_MS = 30_000;
const LISTINGS = 256;
const listings = new Map<string, { at: number; ids: Promise<ReadonlySet<string>> }>();

/**
 * The ids of a server's channels and open threads, as the app sees them: what a page call made by anyone but the
 * bot's owner checks a channel against (host.ts `#pageChannel`). Read at most once per LISTING_REREAD_MS per app and
 * server, whoever asks (a read under way, or one that ended in that time, answers the others, its failure too), and
 * kept LISTING_KEEP_MS while it holds the id asked for. So ids that aren't there (another server's, made up) never
 * make a call ask Discord about them; `take` is told when this asker's read goes to Discord.
 */
export function serverChannelIds(rest: DiscordRest, app: string, guild: string, id: string, take: () => void): Promise<ReadonlySet<string>> {
  const key = `${rest.baseUrl}:${app}:${guild}`, kept = listings.get(key), now = Date.now();
  if (kept && kept.at > now - LISTING_REREAD_MS) return kept.ids;
  const again = () => readListing(rest, key, guild, take);
  if (kept && kept.at > now - LISTING_KEEP_MS) return kept.ids.then(ids => ids.has(id) ? ids : again(), again);
  return again();
}

/** Forgets every server's listing (tests). */
export function forgetServerListings(): void { listings.clear(); }

function readListing(rest: DiscordRest, key: string, guild: string, take: () => void): Promise<ReadonlySet<string>> {
  // Checked and set with no await between: a read under way answers whoever asks after it started.
  const kept = listings.get(key), now = Date.now();
  if (kept && kept.at > now - LISTING_REREAD_MS) return kept.ids;
  take();
  for (const [old, entry] of listings) if (entry.at <= now - LISTING_KEEP_MS) listings.delete(old);
  if (listings.size >= LISTINGS) listings.delete(listings.keys().next().value!);
  const ids = Promise.all([
    rest.get<Array<{ id: string }>>(`/guilds/${guild}/channels`),
    rest.get<{ threads?: Array<{ id: string }> }>(`/guilds/${guild}/threads/active`),
  ]).then(([channels, active]) => new Set([...channels, ...active.threads ?? []].map(channel => channel.id)) as ReadonlySet<string>);
  listings.delete(key);
  listings.set(key, { at: now, ids });
  // Its failure answers the others for LISTING_REREAD_MS without an unhandled rejection.
  ids.catch(() => {});
  return ids;
}
