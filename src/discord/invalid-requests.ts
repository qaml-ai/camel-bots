/**
 * Counts Discord's answers that count as invalid requests, and keeps this process under Discord's limit on them. Every
 * DiscordRest client in this process adds to it, the shared app's and own apps'; a node writes each minute's counts with
 * its AZ (flushDiscordRequests in src/ops/events.ts), and the watcher's discord_invalid_requests adds them up per AZ.
 * Each AZ has one NAT gateway, so one address (infra/terraform/network.tf), which two to five nodes share.
 *
 * Discord's rule (https://docs.discord.com/developers/topics/rate-limits, read 2026-10-31): IP addresses that make too
 * many invalid HTTP requests are temporarily restricted; an invalid request is one answered 401, 403 or 429, the limit
 * is 10,000 per 10 minutes, and "429 errors returned with X-RateLimit-Scope: shared are not counted against you".
 * Restricted, the address reaches Discord for nothing: every bot sending from it stops, interactions included.
 *
 * The guard (discordRoom, asked as each request is about to go out) stops short of it, over a rolling window:
 *
 * - A bot: once BOT_INVALID_MAX of its requests were answered so, its requests fail at once (DiscordHeldError) until
 *   those age out. In the week to 2026-11-12 the busiest AZ's 10 minutes had 543 in all, so no bot's normal traffic
 *   comes near it; a bot past it is asking about channels it can't see, or acting where it lacks permissions, again and
 *   again. So one bot can't spend the address's room for every other.
 * - This process: at NODE_INVALID_SOFT of its own, the bots with OFFENDER_MIN or more refused of their own are held, and
 *   the rest go on; at NODE_INVALID_MAX every request but an essential one fails at once until the count is under it
 *   again. Its own count needs no other node's, so it holds however fast the refusals come (an own app's token has its
 *   own 50 a second). 1,500, as at most six processes share an address (node_max_count 10 over two AZs, and gateway
 *   tasks): 9,000 together. The busiest node's 10 minutes in that week had about 330.
 * - The address: the same at ADDRESS_INVALID_SOFT and ADDRESS_INVALID_MAX, counting the other nodes in its AZ too, from
 *   their minute counts (setDiscordPeers, up to two minutes late).
 *
 * Essential: an interaction's responses (routeOf's `interaction`) and what keeps the gateway connected
 * (RequestOptions.essential).
 */
import { limitHit } from "../ops/limit-hits.ts";

export const DISCORD_INVALID_LIMIT = 10_000;
export const DISCORD_INVALID_WINDOW_MIN = 10;
export const BOT_INVALID_MAX = 1_000;
export const NODE_INVALID_SOFT = 1_000;
export const NODE_INVALID_MAX = 1_500;
export const ADDRESS_INVALID_SOFT = 5_000;
export const ADDRESS_INVALID_MAX = 7_000;
/** Near a ceiling, a bot with this many of its own refused is held first. */
export const OFFENDER_MIN = 50;
/** The other nodes' count, unread for this long (the database out), is none: it can't hold every bot after the fact. */
const PEERS_FRESH_MS = 3 * 60_000;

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
  /** Requests the guard didn't send, as this process or the address was at its ceiling (every bot's held). */
  held: number;
  /** Requests the guard didn't send for their bot's own refusals: past BOT_INVALID_MAX, or OFFENDER_MIN near a ceiling. */
  botHeld: number;
}

/** A request the guard didn't send (above): `scope` says whose count held it, and `refused` is its bot's. */
export class DiscordHeldError extends Error {
  readonly scope: "address" | "bot";
  constructor(route: string, scope: "address" | "bot", refused = 0) {
    super(scope === "bot"
      ? `Discord ${route} not sent: Discord refused ${refused} of this bot's requests in the last ${DISCORD_INVALID_WINDOW_MIN} minutes (channels it can't see, or permissions it lacks there), and too many refused requests get every bot blocked. Its requests go again as those age out: fix what the earlier errors said first`
      : `Discord ${route} not sent: Discord refused too many requests from camelBots in the last ${DISCORD_INVALID_WINDOW_MIN} minutes, and past its limit it would block every bot. Requests go again within a few minutes: try again then`);
    this.name = "DiscordHeldError";
    this.scope = scope;
  }
}

const SLOT_MS = 10_000;
/** The window's slots, and one more: a count never falls short of the last 10 minutes'. */
const SLOTS = (DISCORD_INVALID_WINDOW_MIN * 60_000) / SLOT_MS;

/** Invalid answers over the window, in SLOT_MS slots. */
class Window {
  #slots: Array<{ slot: number; n: number }> = [];
  add(now: number): void {
    const slot = Math.floor(now / SLOT_MS), last = this.#slots.at(-1);
    if (last?.slot === slot) last.n++;
    else this.#slots.push({ slot, n: 1 });
    this.#trim(slot);
  }
  count(now: number): number {
    this.#trim(Math.floor(now / SLOT_MS));
    let n = 0;
    for (const slot of this.#slots) n += slot.n;
    return n;
  }
  #trim(slot: number): void {
    while (this.#slots.length && this.#slots[0]!.slot < slot - SLOTS) this.#slots.shift();
  }
}

const none = (): DiscordResponses => ({ responses: 0, invalid: 0, unauthorized: 0, forbidden: 0, limited: 0, sharedLimited: 0, routes: {}, held: 0, botHeld: 0 });
let counts = none();
let own = new Window();
let bots = new Map<string, Window>();
/** The other nodes' on this address in the window, and when it was read: unread for a window, none. */
let peers = { n: 0, at: 0 };

/**
 * One answer from Discord. `who`: the bot (or a part of its traffic: host.ts) the request was for, when it was one's.
 */
export function noteDiscordResponse(status: number, scope: string | null, route: string, who?: string, now = Date.now()): void {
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
  own.add(now);
  if (who) {
    let window = bots.get(who);
    if (!window) {
      if (bots.size >= 10_000) for (const [key, kept] of bots) if (!kept.count(now)) bots.delete(key);
      bots.set(who, window = new Window());
    }
    window.add(now);
  }
  // rest.ts's route keeps its major parameter: without it, a route is one of a fixed few, and the map stays small.
  const general = route.replace(/\/\d+/g, "/:id");
  counts.routes[general] = (counts.routes[general] ?? 0) + 1;
}

/**
 * Whether a request may go to Discord now (the guard, above): throws DiscordHeldError when it may not. `who` as for
 * noteDiscordResponse; an `essential` one always may.
 */
export function discordRoom(route: string, who: string | undefined, essential: boolean, now = Date.now()): void {
  if (essential) return;
  const mine = who ? bots.get(who)?.count(now) ?? 0 : 0, node = own.count(now), address = addressInvalid(now);
  const near = node >= NODE_INVALID_SOFT || address >= ADDRESS_INVALID_SOFT;
  if (mine >= BOT_INVALID_MAX || (near && mine >= OFFENDER_MIN)) {
    counts.botHeld++;
    limitHit("discord_refusals", who!.split(":")[0]!, null, mine >= BOT_INVALID_MAX ? BOT_INVALID_MAX : OFFENDER_MIN, now);
    throw new DiscordHeldError(route, "bot", mine);
  }
  if (node >= NODE_INVALID_MAX || address >= ADDRESS_INVALID_MAX) {
    counts.held++;
    throw new DiscordHeldError(route, "address");
  }
}

/** The address's invalid answers in the window, as far as this process knows: its own and the other nodes'. */
export function addressInvalid(now = Date.now()): number {
  return own.count(now) + (peers.at > now - PEERS_FRESH_MS ? peers.n : 0);
}

/** What the other nodes on this address counted in the window (their minute counts: flushDiscordRequests). */
export function setDiscordPeers(n: number, now = Date.now()): void {
  peers = { n: Number.isFinite(n) && n > 0 ? n : 0, at: now };
}

/** The counts since the last take, and none again. */
export function takeDiscordResponses(): DiscordResponses {
  const taken = counts;
  counts = none();
  return taken;
}

/** Forgets the guard's windows and the other nodes' count (tests). */
export function resetDiscordGuard(): void {
  own = new Window();
  bots = new Map();
  peers = { n: 0, at: 0 };
}
