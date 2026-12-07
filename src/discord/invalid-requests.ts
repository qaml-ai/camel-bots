/**
 * Counts Discord's answers that count as invalid requests, and keeps this process under Discord's limit on them. Every
 * DiscordRest client in this process adds to it, the shared app's and own apps'; a node writes each minute's counts with
 * its AZ (flushDiscordRequests in src/ops/events.ts), and the watcher's discord_invalid_requests adds them up per AZ.
 * On the retired ECS deploy each AZ had one NAT gateway, so one address shared by two to five nodes; nodes without an
 * AZ count together, as one address.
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
 * - A bot's request on one target, and on one route (2026-11-18): a member repeating a command whose write Discord
 *   refuses (a channel the bot can't post in, a role above its own) must not carry the bot to its ceiling, which would
 *   hold all its requests everywhere. A refusal of access or a permission (REMEMBERED_CODES) is remembered by its
 *   target and shape (rest.ts `refusalKeys`), REPEAT_FIRST_MS and then twice as long at each refusal again, up to
 *   REPEAT_MAX_MS: the same request within it fails at once with the same error, sent nowhere. And a route (its channel or server, the other ids as :id, with the shape) that Discord refused
 *   ROUTE_INVALID_MAX times for a bot in the window, a tenth of its ceiling, fails at once until those age out, however
 *   its targets vary (reactions on a member's messages, roles of members); one person's count for ROUTE_PER_MEMBER of
 *   them at most, so no one alone holds a route everyone uses (a server's timeouts).
 * - One person's doing, for a bot: their events' requests (RefusalKeys.actor: the event's user; for an event with
 *   none, its server; for another camel bot's message, that bot) that Discord refused
 *   MEMBER_INVALID_MAX times in the window, a tenth of the bot's ceiling, fail at once until those age out, whatever
 *   the channels, threads or content: one member can't take the bot offline for everyone else.
 * - Traffic that isn't a bot's (guardedFetch, 2026-11-21): sign-ins, installs, people's own Discord reads, Activity
 *   code exchanges and the authorizations of bots' own apps call Discord with an app's client secret or a person's
 *   token, outside DiscordRest. Each path is a class of its own (`who`, GUARDED_CLASSES), held at its
 *   CLASS_INVALID_MAX, and per `actor` (the person, network, link or bot whose doing it is) at its CLASS_ACTOR_MAX. Its
 *   requests still waiting on Discord's answer count as refused, so a burst sent at once can't pass the counts before
 *   they come back. A flood of dead codes or wrong secrets on one holds that class or that actor; all of them at their
 *   ceilings stay under NODE_INVALID_SOFT, so the node's bots go on.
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
/**
 * How long a bot's refused request is remembered (the same again within it isn't sent): 30 seconds, so a permission its
 * owner fixes after the first refusal works again soon; twice as long at each refusal again, to 3 minutes, so a member
 * repeating it gets about six refusals in 10 minutes. A quiet REPEAT_MAX_MS after the last, it starts at 30 s again.
 */
export const REPEAT_FIRST_MS = 30_000;
export const REPEAT_MAX_MS = 3 * 60_000;
/**
 * The refusals remembered: Missing Access, Cannot send messages to this user, Missing Permissions. They say the app
 * can't reach that, or may not do it there, whatever it sends; a refusal of the content (AutoMod's) is that message's,
 * and the next may pass.
 */
const REMEMBERED_CODES = new Set([50001, 50007, 50013]);
/**
 * A route's refusals for a bot in the window (REMEMBERED_CODES', and ones with no code: a content's are the next
 * message's to pass, and the member's count's), past which its requests on it fail at once: a tenth of BOT_INVALID_MAX.
 */
export const ROUTE_INVALID_MAX = 100;
/** One person's events' refusals for a bot in the window, past which those events' requests fail at once. */
export const MEMBER_INVALID_MAX = 100;
/** The most of one person's refusals a route counts in the window: holding a route for everyone takes ten people. */
export const ROUTE_PER_MEMBER = 10;
/** Near a ceiling, a bot with this many of its own refused is held first. */
export const OFFENDER_MIN = 50;
/** The classes of traffic that aren't a bot's (guardedFetch's `who`), each counted and held apart. */
export const GUARDED_CLASSES = [
  "web-signin", "web-refresh", "install", "public-install", "bot-authorizations", "authorization-revokes", "app-secrets", "app-lookups", "roblox-link",
  "user-tokens", "activity-exchange",
] as const;
export type GuardedClass = (typeof GUARDED_CLASSES)[number];
/**
 * Each class of traffic that isn't a bot's (guardedFetch): its refusals in the window (with its requests waiting on an
 * answer), past which it fails at once. All of them at it are 410: with the busiest process's own 10 minutes in the two
 * weeks to 2026-11-22 (526, one bot's burst of refused channel creations) and a bot's OFFENDER_MIN, 986, under
 * NODE_INVALID_SOFT. Measured over those two weeks (CloudWatch):
 * - `user-tokens` (Auth.askDiscord, people's own reads: their server lists): at most 19 refused on one process in 10
 *   minutes, almost all Discord's per-person 429s on GET /users/@me/guilds. 100 leaves room for five times that, and
 *   for the Activity's reads, which had no traffic yet.
 * - `activity-exchange` (the Activity's code exchange): none refused yet. 40 is ACTIVITY_EXCHANGES_IN_FLIGHT's 20
 *   waiting, and a burst of 20 that Discord's token endpoint answers 429 (which holds every exchange for its wait).
 * - The rest: about six refused in all in those two weeks, from their own failure logs (two installs' 429s, three
 *   Roblox links' 401s, one sign-in).
 */
export const CLASS_INVALID_MAX: Readonly<Record<GuardedClass, number>> = {
  "web-signin": 30, "web-refresh": 30, install: 30, "public-install": 30, "bot-authorizations": 30, "authorization-revokes": 30,
  "app-secrets": 30, "app-lookups": 30, "roblox-link": 30, "user-tokens": 100, "activity-exchange": 40,
};
/**
 * The same for one actor of a class, so no one person, network or bot holds it alone. `user-tokens`: a person, 30, half
 * again the busiest process's whole 10 minutes. `activity-exchange`: an own app, 10, so a secret reset in Discord's
 * portal holds that app's sign-ins alone (each exchange in flight reads the old secret until the first 401 drops it);
 * the shared app's count by no one, as Discord's proxy sends many people's codes from one address (its per-address
 * limit is ACTIVITY_REFUSED_CODES_PER_MINUTE).
 */
export const CLASS_ACTOR_MAX: Readonly<Record<GuardedClass, number>> = {
  "web-signin": 10, "web-refresh": 10, install: 10, "public-install": 10, "bot-authorizations": 10, "authorization-revokes": 10,
  "app-secrets": 10, "app-lookups": 10, "roblox-link": 10, "user-tokens": 30, "activity-exchange": 10,
};
/**
 * From half its CLASS_INVALID_MAX, a class with a line here holds first its actors with that many of their own refused
 * or waiting, as a node near its soft line holds bots with OFFENDER_MIN: whoever is filling it stops at its middle, and
 * everyone with fewer of their own goes on to its cap. `user-tokens`: any account can get its own reads refused on
 * purpose (Discord's per-person 429s, by spending its limit with the token from outside), so 30 a person alone would
 * let four accounts fill the class; with 5 past the middle it takes about twelve (the same twelve on every process).
 * Real traffic (19 at most) never reaches the middle; while someone holds it, a real person with 5 is held too.
 */
export const CLASS_OFFENDER_MIN: Readonly<Partial<Record<GuardedClass, number>>> = { "user-tokens": 5 };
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
  /**
   * Requests the guard didn't send for their bot's own refusals: past BOT_INVALID_MAX, or OFFENDER_MIN near a ceiling,
   * or a route's ROUTE_INVALID_MAX.
   */
  botHeld: number;
  /** Requests not sent as Discord had refused the same one just before (REPEAT_FIRST_MS): its refusal given again. */
  repeated: number;
}

/** A bot's request, for the guard's memory of refusals (rest.ts `refusalKeys`): its target, and its route, each with its shape. */
export interface RefusalKeys {
  target: string;
  route: string;
  /** The person whose event made it (the event's user), when there is one. */
  actor?: string;
}

/** A request the guard didn't send (above): `scope` says whose count held it, and `refused` is that count. */
export class DiscordHeldError extends Error {
  readonly scope: "address" | "bot" | "route" | "member" | "class";
  constructor(route: string, scope: "address" | "bot" | "route" | "member" | "class", refused = 0) {
    super(scope === "class"
      ? `Discord ${route} not sent: Discord refused or hasn't answered ${refused} requests like it from camelBots in the last ${DISCORD_INVALID_WINDOW_MIN} minutes (sign-ins, installs, people's server lists, apps' secrets), so these wait until those age out. Bots go on`
      : scope === "member"
      ? `Discord ${route} not sent: Discord refused ${refused} of this bot's requests for what this person did in the last ${DISCORD_INVALID_WINDOW_MIN} minutes (channels it can't use, or what it was asked to post), so the bot does no more in Discord for them until those age out; it goes on for everyone else`
      : scope === "route"
      ? `Discord ${route} not sent: Discord refused ${refused} of this bot's requests like it in the last ${DISCORD_INVALID_WINDOW_MIN} minutes (permissions it lacks there, or people and roles above its own), so it stops asking until those age out: fix what the earlier errors said first`
      : scope === "bot"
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

const none = (): DiscordResponses => ({ responses: 0, invalid: 0, unauthorized: 0, forbidden: 0, limited: 0, sharedLimited: 0, routes: {}, held: 0, botHeld: 0, repeated: 0 });
let counts = none();
let own = new Window();
let bots = new Map<string, Window>();
/** A bot and a route's key → its 403s in the window. */
let routeWindows = new Map<string, Window>();
/** A bot or class of traffic and a person → their refusals in the window. */
let memberWindows = new Map<string, Window>();
/** A bot, a route and a person → what of theirs the route counted (ROUTE_PER_MEMBER). */
let routeMemberWindows = new Map<string, Window>();
/** guardedFetch's requests waiting on Discord's answer, by class and by class and actor. */
let waiting = new Map<string, number>();
/** Discord's refusal as remembered: what the same request is told again, a new error each time (rest.ts). */
export interface RememberedRefusal {
  method: string;
  route: string;
  status: number;
  body: unknown;
}
/** A bot and a target's key → the refusal remembered, until when, and for how long it was. */
let repeats = new Map<string, { until: number; wait: number; refusal: RememberedRefusal }>();

/** `key`'s window in `map`, made when it has none (full, the empty ones go first). */
function windowOf(map: Map<string, Window>, key: string, now: number): Window {
  let window = map.get(key);
  if (!window) {
    if (map.size >= 10_000) for (const [old, kept] of map) if (!kept.count(now)) map.delete(old);
    if (map.size >= 10_000) map.delete(map.keys().next().value!);
    map.set(key, window = new Window());
  }
  return window;
}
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
  if (who) windowOf(bots, who, now).add(now);
  // rest.ts's route keeps its major parameter: without it, a route is one of a fixed few, and the map stays small.
  const general = route.replace(/\/\d+/g, "/:id");
  counts.routes[general] = (counts.routes[general] ?? 0) + 1;
}

/** A bot's request Discord answered 403 with `code`: counted for its route (REMEMBERED_CODES' and none) and its person. */
export function noteBotRefusal(who: string, keys: RefusalKeys, code: number | undefined, now = Date.now()): void {
  if (code === undefined || REMEMBERED_CODES.has(code)) {
    const theirs = keys.actor ? windowOf(routeMemberWindows, `${who}\0${keys.route}\0${keys.actor}`, now) : null;
    if (!theirs || theirs.count(now) < ROUTE_PER_MEMBER) {
      windowOf(routeWindows, `${who}\0${keys.route}`, now).add(now);
      theirs?.add(now);
    }
  }
  if (keys.actor) notePersonRefusal(who, keys.actor, now);
}

/** Counts only the person's refusal (a bot's event's person, or a guardedFetch class's actor or target): no route's window. */
export function notePersonRefusal(who: string, actor: string, now = Date.now()): void {
  windowOf(memberWindows, `${who}\0${actor}`, now).add(now);
}

/**
 * Remembers a bot's request Discord refused (403) when its code is one of REMEMBERED_CODES (REPEAT_FIRST_MS, doubling
 * to REPEAT_MAX_MS): `refusal` is what the same request is told again within it (repeatedRefusal). Plain data: an
 * error kept would keep its stack's frames, and with them the event's host.
 */
export function rememberDiscordRefusal(who: string, keys: RefusalKeys, code: number | undefined, refusal: RememberedRefusal, now = Date.now()): void {
  if (code === undefined || !REMEMBERED_CODES.has(code)) return;
  const key = `${who}\0${keys.target}`, last = repeats.get(key);
  const wait = last && now < last.until + REPEAT_MAX_MS ? Math.min(last.wait * 2, REPEAT_MAX_MS) : REPEAT_FIRST_MS;
  if (!last && repeats.size >= 10_000) for (const [old, row] of repeats) if (row.until + REPEAT_MAX_MS <= now) repeats.delete(old);
  if (!last && repeats.size >= 10_000) repeats.delete(repeats.keys().next().value!);
  repeats.set(key, { until: now + wait, wait, refusal });
}

/** Forgets a bot's refusal of a request Discord has now taken: it works there again. */
export function forgetDiscordRefusal(who: string, keys: RefusalKeys): void {
  repeats.delete(`${who}\0${keys.target}`);
}

/** The refusal remembered for the same request, when it is still to be told again (counted as `repeated`): sent nowhere. */
export function repeatedRefusal(who: string | undefined, keys: RefusalKeys | undefined, now = Date.now()): RememberedRefusal | undefined {
  if (!who || !keys) return undefined;
  const key = `${who}\0${keys.target}`, again = repeats.get(key);
  if (!again) return undefined;
  if (again.until + REPEAT_MAX_MS <= now) repeats.delete(key);
  if (again.until <= now) return undefined;
  counts.repeated++;
  return again.refusal;
}

/**
 * Whether a request may go to Discord now (the guard, above): throws DiscordHeldError when it may not. `who` and `keys`
 * as for noteDiscordResponse; an `essential` one always may. A refusal remembered for the same request is
 * repeatedRefusal's, asked first (rest.ts).
 */
export function discordRoom(route: string, who: string | undefined, essential: boolean, keys?: RefusalKeys, now = Date.now()): void {
  if (essential) return;
  if (who && keys) {
    const theirs = keys.actor ? memberWindows.get(`${who}\0${keys.actor}`)?.count(now) ?? 0 : 0;
    if (theirs >= MEMBER_INVALID_MAX) {
      counts.botHeld++;
      limitHit("discord_member_refusals", who.split(":")[0]!, null, MEMBER_INVALID_MAX, now);
      throw new DiscordHeldError(route, "member", theirs);
    }
    const refused = routeWindows.get(`${who}\0${keys.route}`)?.count(now) ?? 0;
    if (refused >= ROUTE_INVALID_MAX) {
      counts.botHeld++;
      limitHit("discord_route_refusals", who.split(":")[0]!, null, ROUTE_INVALID_MAX, now);
      throw new DiscordHeldError(route, "route", refused);
    }
  }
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

/**
 * fetch, for a request to Discord that isn't a bot's (above): the guard asked first under the class `who` and `actor`
 * (when one is known: the person, link or bot whose doing it is), and Discord's answer counted for both. Held, it
 * rejects with DiscordHeldError before anything is sent, as a network failure rejects, so each caller's handling of
 * one is unchanged. `route` names the call without ids or tokens (`POST /oauth2/token`): it is counted and logged.
 * `actor` sent it: its requests waiting count toward it. `target`, when a 401 is another's doing (the bot whose app's
 * secret Discord refuses, when strangers send its link's callbacks): those count toward it, and hold it at
 * CLASS_ACTOR_MAX, but nothing else of others' does (their requests waiting, a flood's 429s), so nobody holds it by
 * sending on its behalf.
 * `issued`: a read with a token Discord has just issued (its exchange passed the guard): only the node's and the
 * address's ceilings hold it, so a hold between the two never leaves a code spent and its answer unread; it waits
 * among the class's and its actor's as any other. Give it its exchange's class and actor: its refusals then hold the
 * next exchange, before another code is spent, so these reads stay within that class's cap.
 */
export async function guardedFetch(guard: { who: GuardedClass; route: string; actor?: string | null; target?: string | null; issued?: boolean }, url: string, init: RequestInit, send: typeof fetch = globalThis.fetch): Promise<Response> {
  const { who, route, issued = false } = guard, actor = guard.actor || undefined, target = guard.target || undefined, now = Date.now();
  const theirs = actor ? `${who}\0${actor}` : undefined, its = target ? `${who}\0${target}` : undefined;
  const mine = (bots.get(who)?.count(now) ?? 0) + (waiting.get(who) ?? 0);
  const sender = theirs ? (memberWindows.get(theirs)?.count(now) ?? 0) + (waiting.get(theirs) ?? 0) : 0;
  const targeted = its ? (memberWindows.get(its)?.count(now) ?? 0) + (waiting.get(its) ?? 0) : 0;
  const classMax = CLASS_INVALID_MAX[who], actorMax = CLASS_ACTOR_MAX[who], offender = CLASS_OFFENDER_MIN[who];
  const offending = offender !== undefined && mine >= classMax / 2 && sender >= offender;
  if (!issued && (mine >= classMax || sender >= actorMax || targeted >= actorMax || offending)) {
    counts.botHeld++;
    limitHit("discord_class_refusals", who, null, mine >= classMax ? classMax : sender >= actorMax || targeted >= actorMax ? actorMax : offender!, now);
    throw new DiscordHeldError(route, "class", mine >= classMax ? mine : Math.max(sender, targeted));
  }
  // The node's and the address's ceilings (and, near them, a class with OFFENDER_MIN of its own: never a read issued).
  discordRoom(route, issued ? undefined : who, false, undefined, now);
  const keys = theirs ? [who, theirs] : [who];
  for (const key of keys) waiting.set(key, (waiting.get(key) ?? 0) + 1);
  let response: Response;
  try {
    // Its place among those waiting is given back when it ends: never later than 10 seconds.
    response = await send(url, init.signal ? init : { ...init, signal: AbortSignal.timeout(10_000) });
  } finally {
    for (const key of keys) {
      const left = (waiting.get(key) ?? 1) - 1;
      if (left > 0) waiting.set(key, left);
      else waiting.delete(key);
    }
  }
  const scope = response.headers.get("x-ratelimit-scope");
  noteDiscordResponse(response.status, scope, route, who);
  if (response.status === 401 || response.status === 403 || (response.status === 429 && scope !== "shared")) {
    if (actor) notePersonRefusal(who, actor);
    if (target && target !== actor && response.status === 401) notePersonRefusal(who, target);
  }
  return response;
}

/**
 * Whether a token answer's scopes, as Discord names them, leave out `needed` (`identify`): trimmed on Discord's screen,
 * so the `issued` read of who it is would be refused on demand, a refusal for its exchange's class. Its flow stops
 * before that read. Discord always names them; an answer that doesn't (a test's fake) is taken as it comes.
 */
export function lacksScope(scope: unknown, needed: string): boolean {
  return typeof scope === "string" && !scope.split(" ").includes(needed);
}

/** Forgets the guard's windows and the other nodes' count (tests). */
export function resetDiscordGuard(): void {
  own = new Window();
  bots = new Map();
  routeWindows = new Map();
  memberWindows = new Map();
  routeMemberWindows = new Map();
  repeats = new Map();
  waiting = new Map();
  peers = { n: 0, at: 0 };
}
