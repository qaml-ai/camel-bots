/**
 * Twitch for bots: go-live alerts and reads, through camel's one Twitch app (an app access token from its client
 * credentials; TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET), never the bot owner's.
 *
 * - A bot hears channels go live and offline: its released manifest's `twitch.channels` and those its code follows
 *   (ctx.twitch.follow), kept in twitch_follows (migrations/141). camel holds one EventSub webhook subscription per
 *   event type and channel, however many bots hear it (twitch_subscriptions): stream.online and stream.offline need no
 *   broadcaster's authorization. One node at a time (twitch_lease) looks logins up and makes the subscriptions match
 *   the follows, every minute and soon after a change; each hour it also reads Twitch's own list, which is the truth.
 * - Twitch posts to /webhooks/twitch, signed with TWITCH_EVENTSUB_SECRET (HMAC-SHA256 of the message id, its time and
 *   the body). A notification is one inbox row (`twitch:<message id>`) of a `twitch` event per bot that hears it. A
 *   revocation drops the subscription; when the channel is gone (`user_removed`) its follows wait for a new lookup.
 * - Reads (ctx.twitch.channel, stream, clips, videos) are cached on the node, and each bot makes at most
 *   TWITCH_LIMITS.readsPerMinute calls to Twitch; Twitch's own budget (800 a minute for the app) keeps a reserve for
 *   the subscriptions and the alerts.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { transaction } from "../db.ts";
import { HostError, SendLimiter } from "../discord/index.ts";
import type { BotManifest, TwitchAction, TwitchChannel, TwitchClip, TwitchEvent, TwitchFollow, TwitchHost, TwitchStream, TwitchVideo } from "../types.ts";
import { limitHit } from "../ops/limit-hits.ts";

export const TWITCH_LIMITS = Object.freeze({
  /** Channels one bot hears (its manifest's and those its code follows). */
  channelsPerBot: 100,
  /** Channels all of one owner's bots hear together. */
  channelsPerOwner: 300,
  /** Other people's servers and DMs share half of one bot's channels. */
  channelsOthersPerBot: 50,
  /** Other people's servers and DMs share half across one owner's bots. */
  channelsOthersPerOwner: 150,
  /** Calls to Twitch a bot's reads make a minute (cached answers are free). */
  readsPerMinute: 60,
  /** Clips and videos one read lists. */
  list: 20,
  /** How far back clips go. */
  clipDays: 365,
  /** Subscriptions one reconcile makes, and those it deletes (Twitch's budget is 800 calls a minute for the app). */
  createsPerPass: 200,
});
export const lockTwitchOwner = (sql: pg.Pool | pg.PoolClient, owner: string) =>
  sql.query("select pg_advisory_xact_lock(hashtext('twitch-follows:' || $1))", [owner]);

async function lockFollows(sql: pg.Pool | pg.PoolClient, bot: string) {
  const { rows: [row] } = await sql.query("select owner from app_bots where bot = $1 for share", [bot]);
  await lockTwitchOwner(sql, row?.owner ?? bot);
}

export type TwitchLimits = { [K in keyof typeof TWITCH_LIMITS]: number };
/** Where Twitch posts its EventSub messages, under PUBLIC_URL. */
export const TWITCH_WEBHOOK_PATH = "/webhooks/twitch";
/** ctx.reply in a twitch event (as src/discord/host.ts says it live). */
export const TWITCH_NO_REPLY = "a twitch event has nothing to reply to; post with ctx.discord.send(channel, message) in one of the bot's channels (the one its server chose for alerts)";
/** A release whose manifest has `twitch` where Twitch isn't set up. */
export const TWITCH_OFF_RELEASE = "This bot's manifest has `twitch`, and Twitch isn't available on camel bots yet: remove it to release";

const EVENT_TYPES: Record<TwitchAction, string> = { online: "stream.online", offline: "stream.offline" };
const ACTIONS = Object.fromEntries(Object.entries(EVENT_TYPES).map(([action, type]) => [type, action])) as Record<string, TwitchAction>;
const LOGIN = /^[a-z0-9_]{1,25}$/;
/** Messages older than this are ignored (Twitch's advice against replays); the inbox's key dedupes the rest. */
const MAX_MESSAGE_AGE_MS = 10 * 60_000;
/** How long a subscription may wait for Twitch's challenge before the hourly audit drops it (and it is made again). */
const PENDING_MS = 10 * 60_000;
/** How long a login Twitch didn't know waits before it is looked up again. */
const NOT_FOUND_RETRY = "1 day";
/** Below this many calls left in Twitch's minute, reads wait: the rest is for the subscriptions and the alerts. */
const READ_RESERVE = 100;
/** How long an alert waits on Twitch for the stream's title and game before it goes without them. */
const DETAILS_MS = 2_000;
/** Cached reads: how long each kind is kept. */
const TTL = { user: 10 * 60_000, channel: 60_000, stream: 30_000, list: 5 * 60_000 };
const CACHE_ENTRIES = 5_000;

export interface TwitchConfig {
  clientId: string;
  clientSecret: string;
  /** Signs EventSub's messages: 10 to 100 characters. */
  eventsubSecret: string;
}

/** Twitch's settings from the environment: all three, or Twitch is off (and why, when some are set). */
export function twitchFromEnv(env: Record<string, string | undefined>): TwitchConfig | { off: string } {
  const clientId = env.TWITCH_CLIENT_ID?.trim(), clientSecret = env.TWITCH_CLIENT_SECRET?.trim(), eventsubSecret = env.TWITCH_EVENTSUB_SECRET?.trim();
  if (!clientId && !clientSecret && !eventsubSecret) return { off: "unset" };
  if (!clientId || !clientSecret || !eventsubSecret) return { off: "TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET and TWITCH_EVENTSUB_SECRET go together" };
  if (eventsubSecret.length < 10 || eventsubSecret.length > 100) return { off: "TWITCH_EVENTSUB_SECRET is 10 to 100 characters" };
  return { clientId, clientSecret, eventsubSecret };
}

/** A channel's login from what a bot gave: a login, `@login`, or its twitch.tv link. */
export function twitchLogin(value: unknown): string {
  if (typeof value !== "string") throw new HostError("a Twitch channel is its login (a string), like \"shroud\"");
  const login = value.trim().replace(/^https?:\/\/(?:www\.|m\.)?twitch\.tv\//i, "").replace(/^@/, "").replace(/[/?#].*$/, "").toLowerCase();
  if (!LOGIN.test(login)) throw new HostError(`"${value.slice(0, 60)}" isn't a Twitch login: letters, digits and _, 25 at most (as in twitch.tv/<login>)`);
  return login;
}

/** The manifest's channels, as logins, and its events (online alone by default). */
export function manifestTwitch(manifest: Pick<BotManifest, "twitch">): { channels: string[]; events: TwitchAction[] } | null {
  if (!manifest.twitch) return null;
  const events = manifest.twitch.events?.length ? [...new Set(manifest.twitch.events)] : ["online" as const];
  return { channels: [...new Set((manifest.twitch.channels ?? []).map(twitchLogin))], events };
}

/** Verifies an EventSub message's signature: HMAC-SHA256 of its id, its time and its body, as `sha256=<hex>`. */
export function verifyTwitch(secret: string, headers: Headers, body: string): boolean {
  const id = headers.get("twitch-eventsub-message-id"), at = headers.get("twitch-eventsub-message-timestamp"), signature = headers.get("twitch-eventsub-message-signature");
  if (!id || !at || !signature) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(id + at + body).digest("hex")}`);
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export class TwitchError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

interface HelixUser { id: string; login: string; display_name: string; description: string; profile_image_url: string; broadcaster_type: string; created_at: string }
interface HelixChannel { broadcaster_id: string; game_name: string; title: string; tags?: string[]; broadcaster_language: string }
interface HelixStream { id: string; user_id: string; user_login: string; user_name: string; game_name: string; type: string; title: string; viewer_count: number; started_at: string; thumbnail_url: string; tags?: string[]; language: string; is_mature: boolean }
interface HelixSubscription { id: string; status: string; type: string; condition: { broadcaster_user_id?: string }; transport: { method: string; callback?: string }; created_at: string }

/** Twitch's Helix API with camel's app access token (client credentials), made again when Twitch refuses it. */
export class TwitchApi {
  readonly #options: { clientId: string; clientSecret: string; apiBase: string; authBase: string; fetch: typeof fetch };
  #token?: Promise<string>;
  /** Twitch's budget for the app as its last answer said: calls left, and when it fills again (epoch ms). */
  #remaining = Infinity;
  #resetAt = 0;

  constructor(options: { clientId: string; clientSecret: string; apiBase?: string; authBase?: string; fetch?: typeof fetch }) {
    this.#options = { apiBase: "https://api.twitch.tv/helix", authBase: "https://id.twitch.tv/oauth2", fetch: globalThis.fetch, ...options };
  }

  /** Few calls left in Twitch's minute: reads wait for it to fill. */
  low(reserve = READ_RESERVE): boolean {
    return this.#remaining < reserve && Date.now() < this.#resetAt;
  }

  #appToken(): Promise<string> {
    return this.#token ??= (async () => {
      const { clientId, clientSecret, authBase } = this.#options;
      const response = await this.#options.fetch(`${authBase}/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "client_credentials" }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new TwitchError(response.status, `Twitch refused camel's app credentials (${response.status})`);
      const { access_token } = await response.json() as { access_token: string };
      return access_token;
    })().catch(error => { this.#token = undefined; throw error; });
  }

  async call<T>(method: "GET" | "POST" | "DELETE", path: string, query: Record<string, string | number | string[] | undefined> = {}, body?: unknown, timeoutMs = 10_000): Promise<{ status: number; json: T }> {
    const url = new URL(`${this.#options.apiBase}${path}`);
    for (const [key, value] of Object.entries(query)) {
      for (const one of Array.isArray(value) ? value : value === undefined ? [] : [String(value)]) url.searchParams.append(key, one);
    }
    for (let attempt = 0; ; attempt++) {
      const token = await this.#appToken();
      const response = await this.#options.fetch(url, {
        method, signal: AbortSignal.timeout(timeoutMs),
        headers: { "client-id": this.#options.clientId, authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const remaining = Number(response.headers.get("ratelimit-remaining")), reset = Number(response.headers.get("ratelimit-reset"));
      if (response.headers.has("ratelimit-remaining") && Number.isFinite(remaining)) {
        this.#remaining = remaining;
        this.#resetAt = Number.isFinite(reset) ? reset * 1000 : Date.now() + 60_000;
      }
      // The token expired or was revoked: one more try with a new one.
      if (response.status === 401 && attempt === 0) { this.#token = undefined; continue; }
      const text = await response.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      if (response.status >= 400 && response.status !== 404 && response.status !== 409) {
        throw new TwitchError(response.status, `Twitch answered ${response.status}${json?.message ? `: ${String(json.message).slice(0, 200)}` : ""}`);
      }
      return { status: response.status, json: json as T };
    }
  }

  async users(logins: string[]): Promise<HelixUser[]> {
    if (!logins.length) return [];
    return (await this.call<{ data: HelixUser[] }>("GET", "/users", { login: logins })).json?.data ?? [];
  }

  async usersById(ids: string[]): Promise<HelixUser[]> {
    if (!ids.length) return [];
    return (await this.call<{ data: HelixUser[] }>("GET", "/users", { id: ids })).json?.data ?? [];
  }

  async channels(ids: string[], timeoutMs?: number): Promise<HelixChannel[]> {
    return (await this.call<{ data: HelixChannel[] }>("GET", "/channels", { broadcaster_id: ids }, undefined, timeoutMs)).json?.data ?? [];
  }

  async streams(ids: string[]): Promise<HelixStream[]> {
    return (await this.call<{ data: HelixStream[] }>("GET", "/streams", { user_id: ids, type: "live" })).json?.data ?? [];
  }

  async clips(id: string, first: number, since: Date): Promise<any[]> {
    return (await this.call<{ data: any[] }>("GET", "/clips", { broadcaster_id: id, first, started_at: since.toISOString(), ended_at: new Date().toISOString() })).json?.data ?? [];
  }

  async videos(id: string, first: number, type: string): Promise<any[]> {
    return (await this.call<{ data: any[] }>("GET", "/videos", { user_id: id, first, type, sort: "time" })).json?.data ?? [];
  }

  /** A webhook subscription: its id and status, or "exists" (Twitch has it already), or "full" (the app's budget of them is used). */
  async subscribe(type: string, broadcaster: string, callback: string, secret: string): Promise<{ id: string; status: string } | "exists" | "full"> {
    try {
      const { status, json } = await this.call<{ data: HelixSubscription[] }>("POST", "/eventsub/subscriptions", {}, {
        type, version: "1", condition: { broadcaster_user_id: broadcaster }, transport: { method: "webhook", callback, secret },
      });
      if (status === 409) return "exists";
      const made = json?.data?.[0];
      if (!made) throw new TwitchError(status, "Twitch made no subscription");
      return { id: made.id, status: made.status };
    } catch (error) {
      // Twitch says 429 both for too many calls and for subscriptions past the app's total cost.
      if (error instanceof TwitchError && error.status === 429) return "full";
      throw error;
    }
  }

  async unsubscribe(id: string): Promise<void> {
    await this.call("DELETE", "/eventsub/subscriptions", { id });
  }

  /** Every subscription of the app, page by page. */
  async *subscriptions(): AsyncGenerator<HelixSubscription> {
    let after: string | undefined;
    do {
      const { json } = await this.call<{ data: HelixSubscription[]; pagination?: { cursor?: string } }>("GET", "/eventsub/subscriptions", { after });
      yield* json?.data ?? [];
      after = json?.pagination?.cursor || undefined;
    } while (after);
  }
}

export interface TwitchOptions {
  db: pg.Pool;
  api: TwitchApi;
  node: string;
  /** PUBLIC_URL's TWITCH_WEBHOOK_PATH: where Twitch posts. */
  callbackUrl: string;
  eventsubSecret: string;
  /** Runs a notification's events, once per `key` (the inbox's `accept`: written before the webhook is answered). */
  dispatch(key: string, events: TwitchEvent[]): Promise<unknown>;
  /** How often a node tries to reconcile (60 s). */
  intervalMs?: number;
  limits?: Partial<TwitchLimits>;
}

const log = (type: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ type, ...fields }));
const epoch = (value: string | undefined) => value ? Date.parse(value) || 0 : 0;
/** "3h8m33s" as seconds. */
const seconds = (value: string | undefined) => {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value ?? "");
  return match ? Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0) : 0;
};
const pageOf = (login: string) => `https://www.twitch.tv/${login}`;
/** A live stream's 1280x720 picture: a new URL every 5 minutes, as Discord keeps a URL's picture. */
const streamThumbnail = (template: string, at = Date.now()) => `${template.replace("{width}", "1280").replace("{height}", "720")}?t=${Math.floor(at / 300_000)}`;

export class Twitch {
  readonly #options: TwitchOptions;
  readonly limits: TwitchLimits;
  readonly #reads: SendLimiter;
  readonly #cache = new Map<string, { until: number; value: unknown }>();
  #timer?: ReturnType<typeof setInterval>;
  #kick?: ReturnType<typeof setTimeout>;
  #running?: Promise<unknown>;
  #auditedAt = 0;
  #auditDue = false;

  constructor(options: TwitchOptions) {
    this.#options = options;
    this.limits = { ...TWITCH_LIMITS, ...options.limits };
    this.#reads = new SendLimiter({ limit: this.limits.readsPerMinute, windowMs: 60_000, what: "Twitch reads (cached ones are free)" });
  }

  start() {
    this.#timer ??= setInterval(() => { void this.reconcile().catch(() => {}); }, this.#options.intervalMs ?? 60_000);
    this.#timer.unref();
    this.kick();
  }

  stop() {
    clearInterval(this.#timer);
    clearTimeout(this.#kick);
    this.#timer = undefined;
  }

  /** Reconcile soon (a release or a follow changed what is wanted). */
  kick() {
    clearTimeout(this.#kick);
    this.#kick = setTimeout(() => { void this.reconcile().catch(() => {}); }, 1_000);
    this.#kick.unref();
  }

  // --- What bots hear ---

  /** A release: the manifest's channels replace its last ones; a manifest without `twitch` hears none (follows too). */
  async sync(bot: string, manifest: BotManifest, sql: pg.Pool | pg.PoolClient = this.#options.db): Promise<void> {
    if (sql === this.#options.db) return transaction(this.#options.db, client => this.sync(bot, manifest, client));
    const wanted = manifestTwitch(manifest);
    if (!wanted) {
      await sql.query("delete from twitch_follows where bot = $1", [bot]);
      return;
    }
    await lockFollows(sql, bot);
    await sql.query("delete from twitch_follows where bot = $1 and source = 'manifest' and login <> all($2::text[])", [bot, wanted.channels]);
    // The manifest takes a channel its code followed over; every follow takes the manifest's events.
    await sql.query(`
      insert into twitch_follows (bot, login, source, events, others)
      select $1, login, 'manifest', $3::text[], false from unnest($2::text[]) login
      on conflict (bot, login) do update set source = 'manifest', others = false`, [bot, wanted.channels, wanted.events]);
    await sql.query("update twitch_follows set events = $2::text[] where bot = $1", [bot, wanted.events]);
    await this.#withinLimits(sql, bot, false, () => `its manifest has ${wanted.channels.length}`);
    await this.#knownIds(sql, bot);
  }

  /** Throws when the bot, or its owner's bots together, hear more channels than they may. */
  async #withinLimits(sql: pg.Pool | pg.PoolClient, bot: string, others: boolean, why: () => string) {
    const { rows: [counts] } = await sql.query(`
      select (select count(*) from twitch_follows where bot = $1)::int as bot, count(*)::int as owner,
        count(*) filter (where f.others and f.bot = $1)::int as bot_others, count(*) filter (where f.others)::int as owner_others
      from twitch_follows f join app_bots b using (bot) where b.owner = (select owner from app_bots where bot = $1)`, [bot]);
    if (counts.bot > this.limits.channelsPerBot) {
      limitHit("twitch_channels", bot, null, this.limits.channelsPerBot);
      throw new HostError(`a bot hears ${this.limits.channelsPerBot} Twitch channels at most, and this one would hear ${counts.bot} (${why()}): unfollow some (ctx.twitch.unfollow)`);
    }
    if (counts.owner > this.limits.channelsPerOwner) {
      limitHit("twitch_channels_owner", bot, null, this.limits.channelsPerOwner);
      throw new HostError(`one person's bots hear ${this.limits.channelsPerOwner} Twitch channels at most together, and theirs would hear ${counts.owner}: unfollow some`);
    }
    const { channelsOthersPerBot, channelsOthersPerOwner, channelsPerBot, channelsPerOwner } = this.limits;
    if (others && counts.bot_others > channelsOthersPerBot) {
      limitHit("twitch_channels_others_bot", bot, null, channelsOthersPerBot);
      // The streams template matches /a bot hears \d+ Twitch channels/ and /Twitch channels at most/.
      throw new HostError(`Twitch limit reached for other people (their servers and DMs). For them, a bot hears ${channelsOthersPerBot} Twitch channels at most, half of its ${channelsPerBot}, so the owner's own servers always have room. This follow would make ${counts.bot_others}. Unfollow some of theirs first.`);
    }
    if (others && counts.owner_others > channelsOthersPerOwner) {
      limitHit("twitch_channels_others", bot, null, channelsOthersPerOwner);
      // The streams template matches /person's bots hear/ and /Twitch channels at most/.
      throw new HostError(`Twitch limit reached for other people (their servers and DMs). For them, one person's bots hear ${channelsOthersPerOwner} Twitch channels at most together, half of the owner's ${channelsPerOwner}, so the owner's own servers always have room. This follow would make ${counts.owner_others}. Unfollow some of theirs first.`);
    }
  }

  /** Channels other bots looked up already need no lookup. */
  async #knownIds(sql: pg.Pool | pg.PoolClient, bot: string) {
    await sql.query(`
      update twitch_follows f set broadcaster_id = o.broadcaster_id, resolved_at = o.resolved_at
      from (select distinct on (login) login, broadcaster_id, resolved_at from twitch_follows where broadcaster_id is not null order by login, resolved_at desc) o
      where f.bot = $1 and f.broadcaster_id is null and f.login = o.login`, [bot]);
  }

  /** ctx.twitch.follow: hear one more channel, with the manifest's events. False: it heard it already. */
  async follow(bot: string, manifest: BotManifest, given: unknown, forOthers: () => Promise<boolean> = async () => false): Promise<{ followed: boolean }> {
    const twitch = manifestTwitch(manifest);
    if (!twitch) throw new HostError("ctx.twitch.follow needs `twitch` in the manifest (`twitch: { events: [\"online\"] }`, with or without channels) and a twitch handler");
    const login = twitchLogin(given);
    const others = await forOthers();
    const claimForOwner = (sql: pg.Pool | pg.PoolClient) => sql.query("update twitch_follows set others = false where bot = $1 and login = $2 and others", [bot, login]);
    const { rows: [existing] } = await this.#options.db.query("select others from twitch_follows where bot = $1 and login = $2", [bot, login]);
    if (existing) {
      if (existing.others && !others) await claimForOwner(this.#options.db);
      return { followed: false };
    }
    const user = await this.#user(bot, login);
    if (!user) throw new HostError(`there's no Twitch channel "${login}"`);
    const followed = await transaction(this.#options.db, async sql => {
      await lockFollows(sql, bot);
      const { rowCount: added } = await sql.query(`
        insert into twitch_follows (bot, login, source, events, broadcaster_id, resolved_at, others) values ($1, $2, 'dynamic', $3::text[], $4, now(), $5)
        on conflict (bot, login) do nothing`, [bot, login, twitch.events, user.id, others]);
      if (added) await this.#withinLimits(sql, bot, others, () => "with this one");
      else if (!others) await claimForOwner(sql); // Another follow won the insert during the Twitch lookup.
      return !!added;
    });
    if (followed) this.kick();
    return { followed };
  }

  /** ctx.twitch.unfollow: stop hearing a channel its code followed. False: it didn't hear it. */
  async unfollow(bot: string, given: unknown): Promise<{ unfollowed: boolean }> {
    const login = twitchLogin(given);
    const { rows: [row] } = await this.#options.db.query("select source from twitch_follows where bot = $1 and login = $2", [bot, login]);
    if (!row) return { unfollowed: false };
    if (row.source === "manifest") throw new HostError(`"${login}" is in the manifest's twitch.channels: release a version without it to stop hearing it`);
    await this.#options.db.query("delete from twitch_follows where bot = $1 and login = $2 and source = 'dynamic'", [bot, login]);
    this.kick();
    return { unfollowed: true };
  }

  /** ctx.twitch.following: what the bot hears, and whether camel hears it yet. */
  async following(bot: string): Promise<TwitchFollow[]> {
    const { rows } = await this.#options.db.query(`
      select f.login, f.source, f.broadcaster_id, f.resolved_at,
        f.broadcaster_id is not null and (select count(*) from twitch_subscriptions s where s.broadcaster_id = f.broadcaster_id and s.status = 'enabled'
          and s.type = any(select case e when 'online' then 'stream.online' else 'stream.offline' end from unnest(f.events) e)) = cardinality(f.events) as listening
      from twitch_follows f where f.bot = $1 order by f.created_at, f.login`, [bot]);
    return rows.map(row => ({
      login: row.login, from: row.source === "manifest" ? "manifest" : "follow",
      status: row.listening ? "listening" : !row.broadcaster_id && row.resolved_at ? "not_found" : "pending",
    }));
  }

  // --- Reads ---

  async #cached<T>(bot: string | null, key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = this.#cache.get(key);
    if (hit && hit.until > Date.now()) return hit.value as T;
    if (bot) this.#reads.take(bot);
    if (this.#options.api.low()) {
      limitHit("twitch_budget", bot ?? null, null);
      throw new HostError("Twitch is busy for camel right now: try again in a minute");
    }
    let value: T;
    try { value = await load(); }
    catch (error) {
      if (error instanceof TwitchError) throw new HostError(`Twitch didn't answer (${error.status}): try again later`);
      throw new HostError(`Twitch didn't answer: try again later (${(error as Error).message.slice(0, 100)})`);
    }
    this.#cache.delete(key);
    this.#cache.set(key, { until: Date.now() + ttlMs, value });
    if (this.#cache.size > CACHE_ENTRIES) this.#cache.delete(this.#cache.keys().next().value!);
    return value;
  }

  #user(bot: string | null, login: string): Promise<HelixUser | null> {
    return this.#cached(bot, `user:${login}`, TTL.user, async () => (await this.#options.api.users([login]))[0] ?? null);
  }

  async channel(bot: string | null, given: unknown): Promise<TwitchChannel | null> {
    const login = twitchLogin(given);
    const user = await this.#user(bot, login);
    if (!user) return null;
    const info = await this.#cached(bot, `channel:${user.id}`, TTL.channel, async () => (await this.#options.api.channels([user.id]))[0] ?? null);
    return {
      id: user.id, login: user.login, name: user.display_name, url: pageOf(user.login), avatar: user.profile_image_url, description: user.description,
      broadcasterType: user.broadcaster_type, createdAt: epoch(user.created_at),
      title: info?.title ?? "", game: info?.game_name ?? "", tags: info?.tags ?? [], language: info?.broadcaster_language ?? "",
    };
  }

  async stream(bot: string | null, given: unknown): Promise<TwitchStream | null> {
    const login = twitchLogin(given);
    const user = await this.#user(bot, login);
    if (!user) return null;
    const live = await this.#cached(bot, `stream:${user.id}`, TTL.stream, async () => (await this.#options.api.streams([user.id]))[0] ?? null);
    if (!live) return null;
    return {
      id: live.id, login: live.user_login, name: live.user_name, url: pageOf(live.user_login), title: live.title, game: live.game_name, viewers: live.viewer_count,
      startedAt: epoch(live.started_at), thumbnail: streamThumbnail(live.thumbnail_url), tags: live.tags ?? [], language: live.language, mature: live.is_mature,
    };
  }

  async clips(bot: string | null, given: unknown, options: { days?: unknown; limit?: unknown } = {}): Promise<TwitchClip[]> {
    const login = twitchLogin(given);
    const days = whole(options.days, "days", 1, this.limits.clipDays, 7), limit = whole(options.limit, "limit", 1, this.limits.list, 5);
    const user = await this.#user(bot, login);
    if (!user) throw new HostError(`there's no Twitch channel "${login}"`);
    return this.#cached(bot, `clips:${user.id}:${days}:${limit}`, TTL.list, async () => (await this.#options.api.clips(user.id, limit, new Date(Date.now() - days * 86_400_000))).map(clip => ({
      id: String(clip.id), url: String(clip.url), title: String(clip.title ?? ""), creator: String(clip.creator_name ?? ""), views: Number(clip.view_count) || 0,
      createdAt: epoch(clip.created_at), thumbnail: String(clip.thumbnail_url ?? ""), seconds: Math.round(Number(clip.duration) || 0),
    })));
  }

  async videos(bot: string | null, given: unknown, options: { type?: unknown; limit?: unknown } = {}): Promise<TwitchVideo[]> {
    const login = twitchLogin(given);
    const type = options.type ?? "all";
    if (typeof type !== "string" || !["all", "archive", "highlight", "upload"].includes(type)) throw new HostError("videos: type is all, archive (past broadcasts), highlight or upload");
    const limit = whole(options.limit, "limit", 1, this.limits.list, 5);
    const user = await this.#user(bot, login);
    if (!user) throw new HostError(`there's no Twitch channel "${login}"`);
    return this.#cached(bot, `videos:${user.id}:${type}:${limit}`, TTL.list, async () => (await this.#options.api.videos(user.id, limit, type)).map(video => ({
      id: String(video.id), url: String(video.url), title: String(video.title ?? ""), type: String(video.type ?? ""), createdAt: epoch(video.created_at),
      seconds: seconds(video.duration), views: Number(video.view_count) || 0,
      // A broadcast still live has no picture yet ("").
      thumbnail: String(video.thumbnail_url ?? "").replace("%{width}", "1280").replace("%{height}", "720"),
    })));
  }

  /** ctx.twitch for a live event of `bot`; `working` marks the event as having done work. */
  host(bot: string, manifest: BotManifest, working: <T>(call: Promise<T>) => Promise<T> = call => call, forOthers?: () => Promise<boolean>): TwitchHost {
    return {
      channel: login => working(this.channel(bot, login)),
      stream: login => working(this.stream(bot, login)),
      clips: (login, options) => working(this.clips(bot, login, options)),
      videos: (login, options) => working(this.videos(bot, login, options)),
      follow: login => working(this.follow(bot, manifest, login, forOthers)),
      unfollow: login => working(this.unfollow(bot, login)),
      following: () => this.following(bot),
    };
  }

  // --- Twitch's side ---

  /** POST /webhooks/twitch: a challenge, a notification or a revocation, signed with the EventSub secret. */
  async webhook(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
    const body = await request.text();
    if (!verifyTwitch(this.#options.eventsubSecret, request.headers, body)) {
      log("twitch_webhook_refused", { reason: "signature" });
      return new Response("bad signature", { status: 403 });
    }
    const id = request.headers.get("twitch-eventsub-message-id")!;
    const kind = request.headers.get("twitch-eventsub-message-type");
    if (Date.now() - Date.parse(request.headers.get("twitch-eventsub-message-timestamp")!) > MAX_MESSAGE_AGE_MS) {
      log("twitch_webhook_stale", { id, kind });
      return new Response(null, { status: 204 });
    }
    let message: any;
    try { message = JSON.parse(body); } catch { return new Response("bad body", { status: 400 }); }
    const subscription = message?.subscription ?? {};
    if (kind === "webhook_callback_verification") {
      await this.#verified(subscription);
      return new Response(String(message.challenge ?? ""), { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (kind === "revocation") {
      await this.#revoked(subscription);
      return new Response(null, { status: 204 });
    }
    if (kind === "notification") await this.#notified(id, subscription, message.event ?? {});
    return new Response(null, { status: 204 });
  }

  /** Twitch's challenge: the subscription works (its row may not be written yet: the create's answer can come after). */
  async #verified(subscription: HelixSubscription) {
    const broadcaster = subscription.condition?.broadcaster_user_id;
    if (!subscription.id || !broadcaster) return;
    await this.#options.db.query(`
      insert into twitch_subscriptions (id, type, broadcaster_id, status) values ($1, $2, $3, 'enabled')
      on conflict do nothing`, [subscription.id, subscription.type, broadcaster]);
    await this.#options.db.query("update twitch_subscriptions set status = 'enabled' where id = $1", [subscription.id]);
    log("twitch_subscription_verified", { id: subscription.id, subscription: subscription.type, broadcaster });
  }

  /**
   * Twitch ended a subscription: the channel is gone (`user_removed`: its follows wait for a new lookup), or Twitch gave
   * up on our callback (`notification_failures_exceeded`), or the rest. A wanted one is made again by the next pass.
   */
  async #revoked(subscription: HelixSubscription) {
    const broadcaster = subscription.condition?.broadcaster_user_id;
    await this.#options.db.query("delete from twitch_subscriptions where id = $1", [subscription.id]);
    if (subscription.status === "user_removed" && broadcaster) {
      await this.#options.db.query("update twitch_follows set broadcaster_id = null, resolved_at = now() where broadcaster_id = $1", [broadcaster]);
    }
    log("twitch_subscription_revoked", { id: subscription.id, subscription: subscription.type, status: subscription.status, broadcaster: broadcaster ?? null });
    this.kick();
  }

  /** A channel went live or offline: an event for each bot (with a release) that hears it, once per message. */
  async #notified(id: string, subscription: HelixSubscription, event: Record<string, any>) {
    const action = ACTIONS[subscription.type];
    const broadcaster = String(event.broadcaster_user_id ?? "");
    if (!action || !broadcaster) return;
    const { rows } = await this.#options.db.query<{ bot: string }>(`
      select distinct f.bot from twitch_follows f join bot_releases r using (bot) where f.broadcaster_id = $1 and $2 = any(f.events) order by f.bot`, [broadcaster, action]);
    if (!rows.length) {
      log("twitch_notified", { subscription: subscription.type, broadcaster, bots: 0 });
      return;
    }
    const login = String(event.broadcaster_user_login ?? "");
    const streamer: TwitchEvent["streamer"] = { id: broadcaster, login, name: String(event.broadcaster_user_name ?? login), url: pageOf(login) };
    let stream: TwitchEvent["stream"];
    if (action === "online") {
      const startedAt = epoch(event.started_at) || Date.now();
      const details = await this.#details(broadcaster, login);
      if (details.avatar) streamer.avatar = details.avatar;
      stream = {
        id: String(event.id ?? ""), type: String(event.type ?? "live"), startedAt,
        thumbnail: streamThumbnail(`https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-{width}x{height}.jpg`, startedAt),
        ...(details.title !== undefined ? { title: details.title, game: details.game! } : {}),
      };
    }
    const at = Date.now();
    const events: TwitchEvent[] = rows.map(({ bot }) => ({
      kind: "twitch", bot, guild: null, channel: null, user: null, at, action, streamer: { ...streamer }, ...(stream ? { stream: { ...stream } } : {}),
    }));
    await this.#options.dispatch(`twitch:${id}`, events);
    log("twitch_notified", { subscription: subscription.type, broadcaster, bots: events.length, details: stream ? stream.title !== undefined : null });
  }

  /** A stream's title and game, and the streamer's picture: what Twitch says within DETAILS_MS, else nothing. */
  async #details(broadcaster: string, login: string): Promise<{ title?: string; game?: string; avatar?: string }> {
    const api = this.#options.api;
    const timeout = new Promise<null>(resolve => setTimeout(resolve, DETAILS_MS, null).unref());
    const [channel, user] = await Promise.all([
      Promise.race([api.channels([broadcaster], DETAILS_MS).then(found => found[0] ?? null), timeout]).catch(() => null),
      Promise.race([this.#user(null, login), timeout]).catch(() => null),
    ]);
    return { ...(channel ? { title: channel.title, game: channel.game_name } : {}), ...(user?.profile_image_url ? { avatar: user.profile_image_url } : {}) };
  }

  // --- Reconciling ---

  /** One node at a time: this one holds it for two minutes (`node`), unless another holds it. */
  async #lease(): Promise<boolean> {
    const { rowCount } = await this.#options.db.query(`
      insert into twitch_lease (id, node, until) values (1, $1, now() + interval '2 minutes')
      on conflict (id) do update set node = excluded.node, until = excluded.until
      where twitch_lease.until < now() or twitch_lease.node = excluded.node`, [this.#options.node]);
    return !!rowCount;
  }

  /** Releases the lease once this reconcile pass finishes, only if this node still owns it. */
  async #releaseLease(): Promise<void> {
    await this.#options.db
      .query("delete from twitch_lease where id = 1 and node = $1", [this.#options.node])
      .catch(() => {});
  }

  /** Look logins up, then make the subscriptions match the follows. One at a time on this node; null: another node's turn. */
  reconcile(options: { audit?: boolean } = {}): Promise<{ created: number; deleted: number; resolved: number; full: boolean } | null> {
    const running = this.#running ??= this.#reconcile(options)
      .catch(error => { log("twitch_reconcile_failed", { error: (error as Error).message.slice(0, 300) }); throw error; })
      .finally(() => { this.#running = undefined; });
    return running as Promise<{ created: number; deleted: number; resolved: number; full: boolean } | null>;
  }

  async #reconcile(options: { audit?: boolean }) {
    if (!(await this.#lease())) return null;
    try {
      const { db, api, callbackUrl, eventsubSecret } = this.#options;
      const resolved = await this.#resolve();
      const { rows: wantedRows } = await db.query<{ broadcaster_id: string; action: TwitchAction }>(`
        select distinct f.broadcaster_id, e.action from twitch_follows f join bot_releases r using (bot), unnest(f.events) e(action)
        where f.broadcaster_id is not null`);
      const wanted = new Set(wantedRows.map(row => `${EVENT_TYPES[row.action]}:${row.broadcaster_id}`));
      if (this.#auditDue || (options.audit ?? Date.now() - this.#auditedAt > 3600_000)) await this.#audit(wanted);
      const { rows: have } = await db.query<{ id: string; type: string; broadcaster_id: string }>("select id, type, broadcaster_id from twitch_subscriptions");
      const had = new Set(have.map(row => `${row.type}:${row.broadcaster_id}`));
      let created = 0, deleted = 0, full = false;
      for (const row of have) {
        if (wanted.has(`${row.type}:${row.broadcaster_id}`)) continue;
        if (deleted >= this.limits.createsPerPass) break;
        await api.unsubscribe(row.id);
        await db.query("delete from twitch_subscriptions where id = $1", [row.id]);
        deleted++;
      }
      for (const key of wanted) {
        if (had.has(key)) continue;
        if (created >= this.limits.createsPerPass) break;
        const [type, broadcaster] = key.split(":") as [string, string];
        const made = await api.subscribe(type, broadcaster, callbackUrl, eventsubSecret);
        if (made === "full") { full = true; log("twitch_subscriptions_full", { wanted: wanted.size }); break; }
        // Twitch has it, and we lost its row: the audit finds it.
        if (made === "exists") { this.#auditDue = true; continue; }
        await db.query("insert into twitch_subscriptions (id, type, broadcaster_id, status) values ($1, $2, $3, $4) on conflict do nothing", [made.id, type, broadcaster, made.status]);
        created++;
      }
      if (created || deleted || resolved) log("twitch_reconciled", { created, deleted, resolved, wanted: wanted.size, full });
      return { created, deleted, resolved, full };
    } finally {
      await this.#releaseLease();
    }
  }

  /** Logins not looked up yet (and those Twitch didn't know a day ago): 100 a call. */
  async #resolve(): Promise<number> {
    const { db, api } = this.#options;
    const { rows } = await db.query<{ login: string }>(`
      select distinct login from twitch_follows where broadcaster_id is null and (resolved_at is null or resolved_at < now() - interval '${NOT_FOUND_RETRY}')
      order by login limit 1000`);
    let resolved = 0;
    for (let i = 0; i < rows.length; i += 100) {
      const logins = rows.slice(i, i + 100).map(row => row.login);
      const users = await api.users(logins);
      const ids = new Map(users.map(user => [user.login.toLowerCase(), user.id]));
      for (const user of users) this.#cache.set(`user:${user.login.toLowerCase()}`, { until: Date.now() + TTL.user, value: user });
      await db.query(`
        update twitch_follows f set broadcaster_id = given.id, resolved_at = now()
        from unnest($1::text[], $2::text[]) as given(login, id) where f.login = given.login and f.broadcaster_id is null`,
        [logins, logins.map(login => ids.get(login) ?? null)]);
      resolved += ids.size;
    }
    return resolved;
  }

  /**
   * Twitch's list of camel's subscriptions (those with this node's callback; another deploy's are its own) against the
   * table: rows Twitch doesn't have go, failed or long-pending subscriptions go, and wanted ones the table lost come back.
   */
  async #audit(wanted: Set<string>) {
    const { db, api, callbackUrl } = this.#options;
    const { rows } = await db.query<{ id: string }>("select id from twitch_subscriptions");
    const ours = new Set(rows.map(row => row.id));
    const seen = new Set<string>();
    const kept = new Set<string>();
    // The whole list first: deleting while paging would move Twitch's cursor.
    const listed: HelixSubscription[] = [];
    for await (const subscription of api.subscriptions()) listed.push(subscription);
    for (const subscription of listed) {
      if (subscription.transport?.method !== "webhook" || subscription.transport.callback !== callbackUrl) continue;
      const broadcaster = subscription.condition?.broadcaster_user_id ?? "";
      const key = `${subscription.type}:${broadcaster}`;
      seen.add(subscription.id);
      const failed = subscription.status !== "enabled" && !(subscription.status === "webhook_callback_verification_pending" && Date.now() - epoch(subscription.created_at) < PENDING_MS);
      if (failed || !wanted.has(key) || kept.has(key)) {
        await api.unsubscribe(subscription.id);
        await db.query("delete from twitch_subscriptions where id = $1", [subscription.id]);
        continue;
      }
      kept.add(key);
      if (!ours.has(subscription.id)) {
        await db.query("delete from twitch_subscriptions where type = $1 and broadcaster_id = $2", [subscription.type, broadcaster]);
        await db.query("insert into twitch_subscriptions (id, type, broadcaster_id, status) values ($1, $2, $3, $4)", [subscription.id, subscription.type, broadcaster, subscription.status]);
      }
    }
    for (const id of ours) if (!seen.has(id)) await db.query("delete from twitch_subscriptions where id = $1", [id]);
    this.#auditedAt = Date.now();
    this.#auditDue = false;
  }
}

/**
 * A preview's twitch event: `login` went live (or offline) now, as Twitch would say it, with a made-up stream (a test
 * channel needs no Twitch; the thumbnail is Twitch's own for the channel, a grey picture while it isn't live).
 */
export function previewTwitchEvent(bot: string, login: string, action: TwitchAction): TwitchEvent {
  const at = Date.now();
  return {
    kind: "twitch", bot, guild: null, channel: null, user: null, at, action,
    streamer: { id: "100000001", login, name: login, url: pageOf(login) },
    ...(action === "online" ? { stream: {
      id: String(40_000_000_000 + (at % 1_000_000)), type: "live", startedAt: at, title: "Testing my camel bot", game: "Just Chatting",
      thumbnail: streamThumbnail(`https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-{width}x{height}.jpg`, at),
    } } : {}),
  };
}

/** A whole number option between `min` and `max`, `fallback` when left out. */
function whole(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new HostError(`${name} is a whole number from ${min} to ${max}`);
  return value;
}

/**
 * ctx.twitch in a preview: real reads (as live: they change nothing), and follows that are only noted, never made (a
 * test channel's bot is not the live one). `following` lists the manifest's channels.
 */
export function previewTwitchHost(twitch: Twitch, bot: string, manifest: BotManifest, note: (text: string) => void): TwitchHost {
  const reads = () => twitch;
  const needsManifest = (call: string) => {
    if (!manifestTwitch(manifest)) throw new HostError(`ctx.twitch.${call} needs \`twitch\` in the manifest (\`twitch: { events: ["online"] }\`, with or without channels) and a twitch handler`);
  };
  return {
    channel: login => reads().channel(bot, login),
    stream: login => reads().stream(bot, login),
    clips: (login, options) => reads().clips(bot, login, options),
    videos: (login, options) => reads().videos(bot, login, options),
    follow: async given => {
      needsManifest("follow");
      const login = twitchLogin(given);
      if (!(await twitch.channel(bot, login))) throw new HostError(`there's no Twitch channel "${login}"`);
      note(`Followed Twitch channel ${login} (live, its twitch handler then hears it go ${manifestTwitch(manifest)!.events.join(" and ")}; a preview follows nothing: try a twitch event)`);
      return { followed: true };
    },
    unfollow: async given => {
      needsManifest("unfollow");
      const login = twitchLogin(given);
      if (manifestTwitch(manifest)!.channels.includes(login)) throw new HostError(`"${login}" is in the manifest's twitch.channels: release a version without it to stop hearing it`);
      note(`Unfollowed Twitch channel ${login}`);
      return { unfollowed: true };
    },
    following: async () => (manifestTwitch(manifest)?.channels ?? []).map(login => ({ login, from: "manifest" as const, status: "listening" as const })),
  };
}
