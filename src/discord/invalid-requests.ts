/**
 * Counts Discord's answers that count as invalid requests, for the team to see how near we run to its limit. It only
 * observes: it touches memory, and never holds up or refuses a request. Every DiscordRest client in this process adds to
 * it, the shared app's and own apps'; a node writes each minute's counts with its AZ (flushDiscordRequests in
 * src/ops/events.ts), and the watcher's discord_invalid_requests adds them up per AZ. Each AZ has one NAT gateway, so
 * one address (infra/terraform/network.tf).
 *
 * Discord's rule (https://docs.discord.com/developers/topics/rate-limits, read 2026-10-31): IP addresses that make too
 * many invalid HTTP requests are temporarily restricted; an invalid request is one answered 401, 403 or 429, the limit
 * is 10,000 per 10 minutes, and "429 errors returned with X-RateLimit-Scope: shared are not counted against you".
 */
export const DISCORD_INVALID_LIMIT = 10_000;
export const DISCORD_INVALID_WINDOW_MIN = 10;

export interface DiscordResponses {
  /** Every answer Discord gave, retries included. */
  responses: number;
  /** The answers that count: `unauthorized` + `forbidden` + `limited`. */
  invalid: number;
  unauthorized: number;
  forbidden: number;
  /** 429s that count. */
  limited: number;
  /** 429s with X-RateLimit-Scope: shared, which don't. */
  sharedLimited: number;
  /** The invalid ones by route, with no ids or tokens (`POST /channels/:id/messages`). */
  routes: Record<string, number>;
}

const none = (): DiscordResponses => ({ responses: 0, invalid: 0, unauthorized: 0, forbidden: 0, limited: 0, sharedLimited: 0, routes: {} });
let counts = none();

/** One answer from Discord. */
export function noteDiscordResponse(status: number, scope: string | null, route: string): void {
  counts.responses++;
  if (status === 429 && scope === "shared") {
    counts.sharedLimited++;
    return;
  }
  if (status === 401) counts.unauthorized++;
  else if (status === 403) counts.forbidden++;
  else if (status === 429) counts.limited++;
  else return;
  counts.invalid++;
  // rest.ts's route keeps its major parameter: without it, a route is one of a fixed few, and the map stays small.
  const general = route.replace(/\/\d+/g, "/:id");
  counts.routes[general] = (counts.routes[general] ?? 0) + 1;
}

/** The counts since the last take, and none again. */
export function takeDiscordResponses(): DiscordResponses {
  const taken = counts;
  counts = none();
  return taken;
}
