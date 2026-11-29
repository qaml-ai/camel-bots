import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";
import { z } from "zod";
import { installedBots } from "../app/bot-config.ts";
import { addressBytes } from "../app/outbound.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { avatarUrl, DEFAULT_API_BASE, SNOWFLAKE } from "../discord/api.ts";
import { AppUnavailable, type DiscordApps } from "../discord/apps.ts";
import { DiscordHeldError, guardedFetch } from "../discord/invalid-requests.ts";
import { DiscordApiError, type DiscordRest } from "../discord/rest.ts";
import type { TokenVault } from "../discord/vault.ts";
import { accountBanned, accountBannedError, assertAccountNotBanned } from "../app/bans.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { ACTIVITY_LAUNCH_MS, ACTIVITY_MINE_MAX, ACTIVITY_SCOPES, ACTIVITY_SESSION_MS } from "../shared/activity.ts";
import type * as Contract from "../shared/activity.ts";
import type { PageTree } from "../shared/pages/tree.ts";
import type { BotManifest } from "../types.ts";
import { avatarUrl as appAvatarUrl } from "./apps.ts";
import type { Auth, User } from "./auth.ts";
import { ClientLimit, createClientLimitState, type ClientLimitState } from "./client-limit.ts";
import type { GuildViewer } from "./guild-access.ts";
import { ApiError, badRequest, bodyLimited, tooMany } from "./http.ts";
import { clientIp } from "./oauth.ts";
import { PageGuard, PageSummary, PageView, createPageGuardState, type PageGuardState, type PageRoutes } from "./page-routes.ts";
import { hasPageAt, releasedPageAvailability } from "./pages.ts";
import type { PublicRequestLimiter } from "./public-limits.ts";
import { getVersionBlobStore, loadVersionPages } from "../app/version-blobs.ts";
import { managesGuild } from "./signup-context.ts";
import { deleteBatched } from "../storage/batched-delete.ts";

const snowflake = z.string().regex(SNOWFLAKE);
const ActivityInstance = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
function discordAncestor(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  // ancestorOrigins includes the outer Discord shell as well as its Activity proxy frame.
  return url.protocol === "https:" && url.origin === value && !url.port &&
    ["discord.com", "discordsays.com"].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
}
export const ActivitySessionInput = z.object({
  app: snowflake, code: z.string().regex(/^[A-Za-z0-9]{20,64}$/), instance: ActivityInstance,
  ancestors: z.array(z.string().max(200).refine(discordAncestor, "Expected a Discord HTTPS origin")).max(5).optional(),
}).meta({ id: "ActivitySessionInput" });
export const ActivityBot = z.object({
  id: z.string(), name: z.string(), avatarUrl: z.string().nullable(), avatarEmoji: z.string().nullable().optional(),
  avatarColor: z.string().nullable().optional(), rights: z.enum(["owner", "manager", "member"]),
}).meta({ id: "ActivityBot" });
export const ActivitySession = z.object({
  session: z.string(), expiresAt: z.string(), accessToken: z.string(),
  user: z.object({ id: z.string(), name: z.string(), avatarUrl: z.string().nullable(), locale: z.string().nullable() }),
  guild: z.object({ id: z.string(), name: z.string(), iconUrl: z.string().nullable() }).nullable(),
  bot: ActivityBot.nullable(), page: z.string().nullable(), empty: z.enum(["dm", "no_bots"]).nullable(),
  noBots: z.object({ manages: z.boolean(), mine: ActivityBot.array() }).meta({ id: "ActivityNoBots" }).nullable().optional(),
}).meta({ id: "ActivitySession" });
export const ActivityBots = z.object({ bots: ActivityBot.array() }).meta({ id: "ActivityBots" });
export const ActivityChooseInput = z.object({ bot: z.string() }).meta({ id: "ActivityChooseInput" });
export const ActivityChosen = z.object({ bot: ActivityBot, page: z.string().nullable() }).meta({ id: "ActivityChosen" });
export const ActivityPages = z.object({ pages: PageSummary.array(), imageKey: z.string() }).meta({ id: "ActivityPages" });
export const ActivityPageView = PageView.extend({ imageKey: z.string() }).meta({ id: "ActivityPageView" });

type Same<A, B> = [A] extends [B] ? [B] extends [A] ? true : false : false;
type Check<T extends true> = T;
type Contracts = Check<
  Same<z.infer<typeof ActivitySessionInput>, Contract.ActivitySessionRequest> |
  Same<z.infer<typeof ActivitySession>, Contract.ActivitySessionResponse> |
  Same<z.infer<typeof ActivityBot>, Contract.ActivityBot> |
  Same<z.infer<typeof ActivityBots>, Contract.ActivityBotsResponse> |
  Same<z.infer<typeof ActivityChooseInput>, Contract.ActivityChooseRequest> |
  Same<z.infer<typeof ActivityChosen>, Contract.ActivityChooseResponse> |
  Same<z.infer<typeof ActivityPages>, Contract.ActivityPagesResponse<z.infer<typeof PageSummary>>> |
  Same<z.infer<typeof ActivityPageView>, z.infer<typeof PageView> & Contract.ActivityPagesExtra>
>;

export interface ActivityConfig {
  db: Db;
  /** Seals each session's Discord token with the own apps' vault. */
  vault: TokenVault;
  /** Keys the image links' HMAC with the web's session secret. */
  secret: string;
  /** The shared or own app's bot REST client. */
  rest: (app: string) => Promise<Pick<DiscordRest, "request">>;
  /** The OAuth token endpoint's fetch. */
  fetch?: typeof fetch;
  /** Cross-request enforcement for the public session door (durable in Workers). */
  startLimiter?: PublicRequestLimiter;
  /** Optional isolate-persistent pure-data state bag (rate limits, instance/ended caches, 429 hold; never Promises). */
  state?: ActivitiesState;
}
type Options = ActivityConfig & {
  onSeen?: (app: string) => void;
  auth: Pick<Auth, "discord">; pages: PageRoutes; apps?: Pick<DiscordApps, "clientSecret" | "dropClientSecret">;
  discord: { clientId: string; clientSecret: string; apiBase?: string }; clock: () => number;
};
type Place = { app: string; instance: string; guild: string | null; channel: string | null };
type SessionRow = Place & { id: string; user_id: string; user_name: string; bot: string | null; discord_token: string };
type LiveRow = SessionRow & { bot_on_app: boolean };
type BotRow = { id: string; name: string; bot_user_id: string | null; avatar: string | null; avatar_emoji: string | null; avatar_color: string | null };
type Choice = { bot: Contract.ActivityBot | null; page: string | null; via: "launch" | "own_app" | "instance" | "only" | null } & (
  { empty: "dm" | null } | { empty: "no_bots"; mine: Contract.ActivityBot[]; installed: number }
);

const discordUser = z.object({ id: snowflake, username: z.string(), global_name: z.string().nullish(), avatar: z.string().nullish(), locale: z.string().nullish() });
const instanceAnswer = z.object({
  application_id: snowflake, instance_id: ActivityInstance, users: z.array(snowflake),
  location: z.object({ guild_id: snowflake.nullish(), channel_id: snowflake }),
});
export type ActivityInstanceSnapshot = z.infer<typeof instanceAnswer>;
type Instance = ActivityInstanceSnapshot;
const tokenAnswer = z.object({ access_token: z.string().min(1), expires_in: z.number().positive(), scope: z.string().default("") });
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const unauthorized = () => new ApiError(401, "unauthenticated", "Open this again in Discord.");
const badCode = () => new ApiError(401, "activity_code", "Couldn't sign you in through Discord. Open it again.");
const exchangeBusy = () => tooMany("activity_busy", "Too many people are opening this right now. Try again in a minute.", 60);
const outsideInstance = () => new ApiError(403, "activity_instance", "You're not in this Activity. Open it again.");
const discordUnavailable = () => new ApiError(503, "discord_unavailable", "Couldn't reach Discord. Try again in a moment.", undefined, 5);
const forbidden = () => new ApiError(403, "page_forbidden", "You no longer have access");
const liveSessions = `select s.*, b.app is not distinct from nullif(s.app, $2) as bot_on_app
  from activity_sessions s left join discord_bots b on b.bot = s.bot where s.expires_at > now()`;
export function activityGuild(row: Place): string {
  if (row.guild === null) throw new ApiError(400, "activity_dm", "Bots' screens open in servers, not in DMs.");
  return row.guild;
}
export function checkActivityGuild(guild: string, given: string | null | undefined) {
  if (given != null && given !== guild) throw badRequest("This Activity is for another server.");
}

/**
 * Code exchanges a minute per address (an IPv6 /64) that Discord refused (its 4xx but 429), or hasn't answered yet.
 * Each reserves its place before it goes out, so requests sent at once can't all pass. It gets the place back when
 * Discord accepts the code, rate-limits, fails or times out, or when nothing was sent: junk codes can't lock real people
 * out, and an outage doesn't use up an address.
 */
export const ACTIVITY_REFUSED_CODES_PER_MINUTE = 20;
/** The most code exchanges in flight per node: bounds a burst from many /64s before Discord's first 429 comes back. */
export const ACTIVITY_EXCHANGES_IN_FLIGHT = 20;
/** Opens per app and instance, across addresses, so rotating addresses cannot flood one Activity. */
export const ACTIVITY_STARTS_PER_INSTANCE = 120;
/** Bot choices a minute per Discord user: each checks the person's rights, and may read the instance from Discord. */
export const ACTIVITY_CHOICES_PER_MINUTE = 10;
const MAX_REFUSED_ADDRESSES = 10_000;
const MAX_ACTIVITY_INSTANCES = 10_000;
const MAX_ACTIVITY_ENDED = 50_000;

/** Pure-data state for `RefusedCodes`, safe to persist across Worker requests within one isolate. */
export interface RefusedCodesState {
  key: Buffer | null;
  minute: number;
  readonly counts: Map<string, number>;
}

export function createRefusedCodesState(): RefusedCodesState {
  return { key: null, minute: -1, counts: new Map() };
}

/**
 * Pure-data state for `Activities`, safe to persist across per-request `createApi()` calls in a Cloudflare Worker
 * isolate. Holds only plain timestamps, counters, lazily keyed Buffers, and bounded Maps — NEVER in-flight Promises
 * (`pending`) or active fetch counters (`exchangesInFlight`).
 */
export interface ActivitiesState {
  readonly addresses: ClientLimitState;
  readonly refusedCodes: RefusedCodesState;
  readonly choices: ClientLimitState;
  readonly users: ClientLimitState;
  readonly guard: PageGuardState;
  readonly instances: Map<string, { at: number; value: Instance | null }>;
  readonly ended: Map<string, number>;
  sweptAt: number;
  /** A token endpoint 429 makes every app on this node wait. */
  exchangesHeldUntil: number;
}

export function createActivitiesState(): ActivitiesState {
  return {
    addresses: createClientLimitState(),
    refusedCodes: createRefusedCodesState(),
    choices: createClientLimitState(),
    users: createClientLimitState(),
    guard: createPageGuardState(),
    instances: new Map(),
    ended: new Map(),
    sweptAt: 0,
    exchangesHeldUntil: 0,
  };
}

/** Whose an exchange is for the guard (CLASS_ACTOR_MAX): an own app's, or the shared app's (no one's). */
const exchangeActor = (app: string, shared: string) => app === shared ? null : app;

function addressNetwork(address: string) {
  // IPv6 hosts can change their address within the same /64.
  return isIPv6(address) ? Buffer.from(addressBytes(address)!).toString("hex", 0, 8) + "/64" : address;
}

/** Reserve by address because we only learn who sent the code after the exchange succeeds. */
export class RefusedCodes {
  private readonly state: RefusedCodesState;
  private readonly maxAddresses: number;

  constructor(maxAddresses = MAX_REFUSED_ADDRESSES, state: RefusedCodesState = createRefusedCodesState()) {
    this.maxAddresses = maxAddresses;
    this.state = state;
  }

  private addressKey(network: string) {
    const key = (this.state.key ??= randomBytes(32));
    return createHmac("sha256", key).update(network).digest("base64url");
  }

  reserve(network: string, now: number) {
    const minute = Math.floor(now / 60_000);
    if (minute !== this.state.minute) {
      this.state.minute = minute;
      this.state.counts.clear();
    }
    const key = this.addressKey(network), count = this.state.counts.get(key) ?? 0;
    if (count >= ACTIVITY_REFUSED_CODES_PER_MINUTE) return false;
    // One /48 can fill the map with different /64s. Leave room for the next address.
    if (!count && this.state.counts.size >= this.maxAddresses) this.state.counts.delete(this.state.counts.keys().next().value!);
    this.state.counts.set(key, count + 1);
    return true;
  }

  refund(network: string, reservedAt: number) {
    // A late answer must leave the new minute's reservations alone.
    if (Math.floor(reservedAt / 60_000) !== this.state.minute) return;
    const key = this.addressKey(network), count = this.state.counts.get(key);
    if (count === undefined) return;
    if (count === 1) this.state.counts.delete(key);
    else this.state.counts.set(key, count - 1);
  }
}

/** Supplemental local guards for the long-lived Node server; Workers enforce public limits durably. */
class ActivityStartLimits {
  readonly addresses: ClientLimit;
  readonly instances: ClientLimit;
  readonly users: ClientLimit;
  readonly refusedCodes: RefusedCodes;
  exchangesInFlight = 0;

  constructor(clock: () => number = Date.now, state?: ActivitiesState) {
    // Discord's proxy shares one address across people. Only a flood should spend its OAuth budget.
    this.addresses = new ClientLimit(600, clock, state?.addresses);
    this.instances = new ClientLimit(ACTIVITY_STARTS_PER_INSTANCE, clock);
    this.users = new ClientLimit(10, clock, state?.users);
    this.refusedCodes = new RefusedCodes(MAX_REFUSED_ADDRESSES, state?.refusedCodes);
  }
}

export class Activities {
  private readonly options: Options;
  private readonly state: ActivitiesState;
  private readonly startLimits: ActivityStartLimits;
  private readonly choices: ClientLimit;
  private readonly guard: PageGuard;
  private readonly imageSecret: Buffer;
  private readonly instances: Map<string, { at: number; value: Instance | null }>;
  // Keep a 404 for a minute so repeated opens don't keep asking Discord.
  private readonly ended: Map<string, number>;
  // Request-local only: never shared across Cloudflare Worker requests via ActivitiesState.
  private readonly pending = new Map<string, Promise<Instance | null>>();

  constructor(options: Options) {
    this.options = options;
    this.state = options.state ?? createActivitiesState();
    this.startLimits = new ActivityStartLimits(options.clock, this.state);
    this.choices = new ClientLimit(ACTIVITY_CHOICES_PER_MINUTE, options.clock, this.state.choices);
    this.guard = new PageGuard(this.state.guard);
    this.instances = this.state.instances;
    this.ended = this.state.ended;
    this.imageSecret = createHmac("sha256", options.secret).update("activity image key").digest();
  }

  private checkExchangeHold() {
    const wait = this.state.exchangesHeldUntil - this.options.clock();
    if (wait > 0) throw tooMany("rate_limited", "Discord is busy. Try again shortly.", wait / 1000);
  }

  private async exchange(app: string, code: string, network: string, reservedAt: number) {
    const { discord, apps, clock } = this.options;
    let sent = false, response: Response | undefined, issued: number;
    try {
      this.checkExchangeHold();
      let secret = discord.clientSecret;
      if (app !== discord.clientId) {
        const stored = await apps!.clientSecret(app);
        if (!stored) throw badCode();
        secret = stored;
        this.checkExchangeHold(); // Another exchange may have got a 429 while the vault was opening.
      }
      issued = clock();
      if (this.startLimits.exchangesInFlight >= ACTIVITY_EXCHANGES_IN_FLIGHT) {
        limitHit("activity_exchanges_in_flight", null, null, ACTIVITY_EXCHANGES_IN_FLIGHT);
        throw exchangeBusy();
      }
      this.startLimits.exchangesInFlight++;
      sent = true;
      // Through the guard as `activity-exchange` (invalid-requests.ts guardedFetch), held at its CLASS_INVALID_MAX before
      // the node's soft line, so the bots go on. An own app's count by the app (a reset secret holds that app alone); the
      // shared app's by no one, as Discord's proxy sends many people's codes from one address.
      response = await guardedFetch({ who: "activity-exchange", route: "POST /oauth2/token", actor: exchangeActor(app, discord.clientId) }, `${discord.apiBase ?? DEFAULT_API_BASE}/oauth2/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, redirect: "error", signal: AbortSignal.timeout(10_000),
        body: new URLSearchParams({ client_id: app, client_secret: secret, grant_type: "authorization_code", code }),
      }, this.options.fetch);
    } catch (error) {
      if (error instanceof DiscordHeldError) throw exchangeBusy();
      if (sent) throw discordUnavailable();
      throw error;
    } finally {
      if (sent) this.startLimits.exchangesInFlight--;
      if (!response || response.status < 400 || response.status === 429 || response.status >= 500) this.startLimits.refusedCodes.refund(network, reservedAt);
    }
    const answer: unknown = await response.json().catch(() => null); // A 4xx can be empty. A 429's wait can come in the header.
    if (response.status === 429) {
      const said = Number((answer as { retry_after?: unknown } | null)?.retry_after ?? response.headers.get("retry-after"));
      // At most a minute, so a wrong answer can't stop Activity sign-ins on this node for longer.
      const wait = Math.min(60, Number.isFinite(said) && said > 0 ? said : 1);
      this.state.exchangesHeldUntil = Math.max(this.state.exchangesHeldUntil, clock() + wait * 1000);
      throw tooMany("rate_limited", "Discord is busy. Try again shortly.", wait);
    }
    if (response.status >= 400 && response.status < 500) {
      const invalidClient = (answer as { error?: unknown } | null)?.error === "invalid_client";
      if (invalidClient && app === discord.clientId) {
        console.error(JSON.stringify({ type: "activity_client_rejected", app, status: response.status }));
        throw discordUnavailable();
      }
      if (invalidClient) await apps!.dropClientSecret(app);
      throw badCode();
    }
    const token = tokenAnswer.safeParse(answer);
    if (!response.ok || !token.success) throw discordUnavailable();
    const scopes = token.data.scope.split(" ");
    if (!ACTIVITY_SCOPES.every(scope => scopes.includes(scope))) throw new ApiError(403, "activity_scopes", "Allow access to your servers to open this.");
    return { ...token.data, issued };
  }

  private async readInstance(app: string, instance: string) {
    // A URL would resolve either of these to a different Discord endpoint.
    if (instance === "." || instance === "..") return null;
    let answer: unknown;
    try {
      const client = await this.options.rest(app);
      answer = await client.request("GET", `/applications/${app}/activity-instances/${instance}`);
    } catch (error) {
      if (error instanceof DiscordApiError && error.status === 404) return "ended" as const;
      if (error instanceof AppUnavailable) throw badCode();
      throw discordUnavailable();
    }
    const result = instanceAnswer.safeParse(answer);
    if (!result.success) throw discordUnavailable();
    return result.data.application_id === app && result.data.instance_id === instance ? result.data : null;
  }

  /** Everyone shares a read in flight. A session start needs a new answer. */
  private instance(app: string, instance: string, user: string, maxAge: number) {
    const key = JSON.stringify([app, instance]), now = Date.now();
    if (now - this.state.sweptAt >= 1000) {
      this.state.sweptAt = now;
      for (const [key, row] of this.instances) if (now - row.at >= 15_000) this.instances.delete(key);
      for (const [key, until] of this.ended) {
        if (until > now) break;
        this.ended.delete(key);
      }
    }
    const pending = this.pending.get(key);
    if (pending) return pending;
    if ((this.ended.get(key) ?? 0) > now) return Promise.resolve(null);
    this.ended.delete(key);
    const cached = this.instances.get(key);
    if (maxAge > 0 && cached && now - cached.at < maxAge && (cached.value?.users.includes(user) || now - cached.at <= 2000)) return Promise.resolve(cached.value);
    this.instances.delete(key);
    const read = this.readInstance(app, instance).then(async value => {
      if (value === "ended") {
        if (this.ended.size >= MAX_ACTIVITY_ENDED) this.ended.delete(this.ended.keys().next().value!);
        this.ended.set(key, Date.now() + 60_000);
        await this.deleteEndedSessions(app, instance);
        return null;
      }
      if (this.instances.size >= MAX_ACTIVITY_INSTANCES) this.instances.delete(this.instances.keys().next().value!);
      this.instances.set(key, { value, at: now });
      return value;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, read);
    return read;
  }

  private async deleteEndedSessions(app: string, instance: string) {
    try { await this.options.db.query("delete from activity_sessions where app = $1 and instance = $2", [app, instance]); }
    catch (error) { console.error(JSON.stringify({ type: "activity_instance_end_failed", error: (error as Error).message })); }
  }

  async checkInstance(row: SessionRow, maxAge = 15_000) {
    let current: Instance | null;
    try { current = await this.instance(row.app, row.instance, row.user_id, maxAge); }
    catch (error) {
      if (error instanceof ApiError && error.code === "activity_code") throw error;
      throw new ApiError(503, "page_unavailable", "Couldn't check this Activity. Try again shortly.", undefined, 5);
    }
    if (!current?.users.includes(row.user_id) || (current.location.guild_id ?? null) !== row.guild || current.location.channel_id !== row.channel) {
      // A 404 already removed everyone's sessions. Other mismatches end only the session we checked.
      if (!this.ended.has(JSON.stringify([row.app, row.instance]))) await this.options.db.query("delete from activity_sessions where id = $1", [row.id]);
      throw new ApiError(403, "activity_left", "You're no longer in this Activity. Open it again.");
    }
  }

  private makeViewer(place: Place, id: string, user: User, guilds: GuildViewer["guilds"]): GuildViewer {
    return { key: `activity:${id}`, user, activity: { instance: place.instance, channel: place.channel }, guilds };
  }
  viewer(row: SessionRow) {
    const user = { id: row.user_id, name: row.user_name || row.user_id, avatarUrl: null };
    return this.makeViewer(row, row.id, user, async () => {
      const token = await this.options.vault.open(`activity:${row.id}`, row.discord_token);
      try { return await this.options.auth.discord<Awaited<ReturnType<GuildViewer["guilds"]>>>(token, "/users/@me/guilds", { actor: row.user_id }); }
      catch (error) {
        if (!(error instanceof ApiError && error.status === 401)) throw error;
        // Activity tokens have no refresh token. The shell needs a new session.
        await this.options.db.query("delete from activity_sessions where id = $1", [row.id]);
        throw unauthorized();
      }
    });
  }
  async viewerFromHash(hash: string, user: User, bot: string) {
    const { db, discord } = this.options;
    const { rows: [row] } = await db.query<LiveRow>(`${liveSessions} and s.user_id = $1 and s.bot = $3
      and encode(sha256(('activity:' || s.id)::bytea), 'hex') = $4`, [user.id, discord.clientId, bot, hash]);
    if (!row || !row.bot_on_app) throw unauthorized();
    if (await accountBanned(db, row.user_id)) throw accountBannedError();
    return this.viewer(row);
  }
  private async live(id: string) {
    const { db, discord } = this.options;
    const { rows: [row] } = await db.query<LiveRow>(`${liveSessions} and s.id = $1`, [id, discord.clientId]);
    if (!row) throw unauthorized();
    if (await accountBanned(db, row.user_id)) throw accountBannedError();
    return row;
  }
  async session(request: Request) {
    const bearer = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!bearer) throw unauthorized();
    return this.live(sha256(bearer));
  }
  imageKey(id: string) {
    return `${id}.${createHmac("sha256", this.imageSecret).update(id).digest("base64url")}`;
  }
  imageSession(key: string | null) {
    const id = /^([a-f0-9]{64})\.[A-Za-z0-9_-]{43}$/.exec(key ?? "")?.[1];
    if (!id || !timingSafeEqual(Buffer.from(this.imageKey(id)), Buffer.from(key!))) throw unauthorized();
    return this.live(id);
  }
  pageBot(row: LiveRow) {
    if (!row.bot) throw new ApiError(409, "activity_no_bot", "Pick a bot first.");
    if (!row.bot_on_app) throw forbidden();
    return row.bot;
  }

  private async botRows(app: string, ids?: string[]) {
    return (await this.options.db.query<BotRow>(`select b.bot as id, b.name, a.bot_user_id, a.avatar, o.avatar_emoji, o.avatar_color
      from discord_bots b left join discord_apps a on a.application_id = b.app
      left join app_bots o on o.bot = b.bot
      where b.app is not distinct from $1 and ($2::text[] is null or b.bot = any($2))`,
      [app === this.options.discord.clientId ? null : app, ids ?? null])).rows;
  }
  private async judgeBot(viewer: GuildViewer, guild: string, row?: BotRow): Promise<{ bot: Contract.ActivityBot | null; mine: Contract.ActivityBot | null }> {
    if (!row) return { bot: null, mine: null };
    const { pages, db } = this.options;
    let actor: Awaited<ReturnType<PageRoutes["viewerRights"]>>;
    try { actor = await pages.viewerRights(viewer, row.id, guild); }
    catch (error) {
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return { bot: null, mine: null };
      throw error;
    }
    const { rights, version, closed } = actor;
    const bot = { id: row.id, name: row.name, avatarUrl: row.bot_user_id ? appAvatarUrl(row.bot_user_id, row.avatar) : null,
      avatarEmoji: row.avatar_emoji, avatarColor: row.avatar_color, rights };
    if (version === null) return { bot: null, mine: rights === "owner" ? bot : null };
    if (rights === "owner") {
      const { rows: [release] } = await db.query<{ pages: PageTree[] | null; blob_key: string | null; inline: boolean; manifest: BotManifest }>(
        "select pages, blob_key, (script is not null) as inline, manifest from bot_versions where bot = $1 and version = $2", [row.id, version]);
      const pages = release ? await loadVersionPages(getVersionBlobStore(db), release) : null;
      if (!release || !hasPageAt(pages, release.manifest.ui, release.manifest.config, "owner")) return { bot: null, mine: bot };
    } else if (!(closed && rights === "manager") && !(await releasedPageAvailability(db, row.id, version))[rights]) return { bot: null, mine: null };
    return { bot, mine: null };
  }
  private async candidates(app: string, guild: string, viewer: GuildViewer) {
    // One token before any read, the rest once counted: max(1, min(n, 60)) in all, as the member door's server list.
    this.guard.take("activity", viewer.user.id);
    const installed = await installedBots(this.options.db, guild);
    const rows = await this.botRows(app, installed.map(row => row.bot));
    if (Math.min(rows.length, 60) > 1) this.guard.take("activity", viewer.user.id, Math.min(rows.length, 60) - 1);
    const bots: Contract.ActivityBot[] = [], mine: Contract.ActivityBot[] = [];
    for (const row of rows) {
      const { bot, mine: own } = await this.judgeBot(viewer, guild, row);
      if (bot) bots.push(bot);
      if (own) mine.push(own);
    }
    const byName = (a: Contract.ActivityBot, b: Contract.ActivityBot) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    return { bots: bots.sort(byName), mine: mine.sort(byName).slice(0, ACTIVITY_MINE_MAX), installed: rows.length };
  }
  private async settle(place: Place, viewer: GuildViewer): Promise<Choice> {
    const { app, guild, channel, instance } = place, { db } = this.options;
    if (!guild) return { bot: null, page: null, empty: "dm", via: null };
    const { rows: [launch] } = await db.query<{ bot: string; page: string | null }>(`select bot, page from activity_launches where app = $1 and guild = $2
      and channel = $3 and user_id = $4 and at > now() - $5 * interval '1 millisecond' order by at desc limit 1`, [app, guild, channel, viewer.user.id, ACTIVITY_LAUNCH_MS]);
    if (launch) {
      const { bot } = await this.judgeBot(viewer, guild, (await this.botRows(app, [launch.bot]))[0]);
      if (bot) return { bot, page: launch.page, empty: null, via: "launch" };
    }
    if (app !== this.options.discord.clientId) {
      const { bot } = await this.judgeBot(viewer, guild, (await this.botRows(app))[0]);
      if (bot) return { bot, page: null, empty: null, via: "own_app" };
    }
    const { rows: [joined] } = await db.query<{ bot: string; page: string | null }>("select bot, page from activity_instances where app = $1 and instance = $2", [app, instance]);
    if (joined) {
      const { bot } = await this.judgeBot(viewer, guild, (await this.botRows(app, [joined.bot]))[0]);
      if (bot) return { bot, page: joined.page, empty: null, via: "instance" };
    }
    const { bots, mine, installed } = await this.candidates(app, guild, viewer);
    if (!bots.length) return { bot: null, page: null, empty: "no_bots", via: null, mine, installed };
    return bots.length === 1 ? { bot: bots[0]!, page: null, empty: null, via: "only" } : { bot: null, page: null, empty: null, via: null };
  }

  private limited(user: string | null): never {
    limitHit(user ? "activity_sessions_user" : "activity_sessions_address", null, user, user ? 10 : 600);
    throw tooMany("activity_rate_limited", "Too many tries. Wait a minute, then open it again.", ClientLimit.retryAfter(this.options.clock()));
  }

  private async checkStartLimit(kind: "activity_ip" | "activity_instance", key: string): Promise<void> {
    try { await this.options.startLimiter?.take(kind, key); }
    catch (error) {
      if (error instanceof ApiError && error.status === 429) throw error;
      // Losing the shared limiter must not prevent sign-in. Local guards still apply; omit keys and error text.
      console.warn(JSON.stringify({ type: "activity_rate_limit_unavailable", kind, status: error instanceof ApiError ? error.status : null }));
    }
  }

  async start(request: Request): Promise<Contract.ActivitySessionResponse> {
    const { db, pages, discord, apps, vault, clock, auth } = this.options;
    let stage = "app", app: string | null = null;
    try {
      const network = addressNetwork(clientIp(request)), reservedAt = clock();
      await this.checkStartLimit("activity_ip", network);
      if (!this.startLimits.addresses.take(network, reservedAt)) this.limited(null);
      const input = await bodyLimited(request, ActivitySessionInput, 2048);
      app = input.app;
      await this.checkStartLimit("activity_instance", `${app}:${input.instance}`);
      // Someone who controls an own app's URL mapping can catch the code of anyone who opens its Activity and, through
      // this endpoint, get that person's identify+guilds token and a session with their rights on that app's one bot.
      // That is Discord's Activity model (an app's developers already receive their users' tokens). An own app's owner
      // and editors get owner rights in their sessions, which aren't confined to one server, so theirs are only as safe
      // as the app's URL mapping. Accepted (the founder, 2026-11-20; docs/design/pages.md §5, Accepted).
      if (app !== discord.clientId) {
        // Refuse unknown apps like spent codes. Leave the secret sealed until both limits and the hold pass.
        const ready = apps && (await db.query("select 1 from discord_apps where application_id = $1 and status = 'ready' and client_secret is not null", [app])).rowCount;
        if (!ready) throw badCode();
      }
      stage = "limit";
      if (!this.startLimits.refusedCodes.reserve(network, reservedAt)) {
        limitHit("activity_refused_codes", null, null, ACTIVITY_REFUSED_CODES_PER_MINUTE);
        throw tooMany("activity_busy", "Lots of people are opening this right now. Try again shortly.", ClientLimit.retryAfter(clock()));
      }
      if (!this.startLimits.instances.take(JSON.stringify([app, input.instance]), reservedAt)) {
        this.startLimits.refusedCodes.refund(network, reservedAt);
        limitHit("activity_sessions_instance", null, null, ACTIVITY_STARTS_PER_INSTANCE);
        throw tooMany("activity_rate_limited", "Too many people are opening this Activity. Wait a minute, then try again.", ClientLimit.retryAfter(clock()));
      }
      stage = "exchange";
      const token = await this.exchange(app, input.code, network, reservedAt);
      stage = "user";
      // The token was just issued: a full class never leaves its code spent and unread (guardedFetch's `issued`), and its
      // refusals count for the exchange, so they hold the next one before another code is spent.
      const profile = discordUser.safeParse(await auth.discord(token.access_token, "/users/@me",
        { issued: { who: "activity-exchange", actor: exchangeActor(app, discord.clientId) } }));
      if (!profile.success) throw discordUnavailable();
      const me = profile.data;
      // A banned account can't sign in on the web either (Auth.finish); a ban deletes these sessions too (src/app/bans.ts).
      await assertAccountNotBanned(db, me.id);
      stage = "limit";
      if (!this.startLimits.users.take(me.id)) this.limited(me.id);
      stage = "instance";
      const current = await this.instance(app, input.instance, me.id, 0);
      if (!current?.users.includes(me.id)) throw outsideInstance();
      const place = { app, instance: input.instance, guild: current.location.guild_id ?? null, channel: current.location.channel_id };
      stage = "settle";
      const bearer = randomBytes(32).toString("hex"), id = sha256(bearer);
      const user = { id: me.id, name: me.global_name ?? me.username, avatarUrl: avatarUrl(me), locale: me.locale ?? null };
      const viewer = this.makeViewer(place, id, user, () => auth.discord(token.access_token, "/users/@me/guilds", { actor: me.id }));
      const choice = await this.settle(place, viewer);
      const { bot, page, empty, via } = choice;
      let guild: Contract.ActivitySessionResponse["guild"] = null;
      let manages = false;
      let expiresAt: Date;
      // Only the first sign-in counts: it is read as "opened once", and the builder waits on nothing after that.
      const markSeen = "update discord_apps set activity_seen_at = now() where application_id = $1 and activity_seen_at is null";
      let firstSeen = false;
      if (place.guild) {
        const entry = (await pages.viewerGuilds(viewer).catch(() => [])).find(entry => entry.id === place.guild);
        if (empty === "no_bots" && entry) manages = managesGuild(entry);
        guild = { id: place.guild, name: entry?.name || (await installedBots(db, place.guild))[0]?.guildName || place.guild,
          iconUrl: entry?.icon ? `https://cdn.discordapp.com/icons/${place.guild}/${entry.icon}.png?size=256` : null };
        const sealed = await vault.seal(viewer.key, token.access_token);
        expiresAt = await transaction(db, async sql => {
          const remaining = token.expires_in * 1000 - Math.max(0, clock() - token.issued);
          if (remaining < 1) throw badCode();
          const { rows: [row] } = await sql.query<{ expires_at: Date }>(`insert into activity_sessions (id, app, instance, guild, channel, bot, page, user_id, user_name, discord_token, expires_at)
            values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now() + $11 * interval '1 millisecond') returning expires_at`,
            [id, app, place.instance, place.guild, place.channel, bot?.id ?? null, page, me.id, user.name, sealed, Math.min(ACTIVITY_SESSION_MS, remaining)]);
          if (bot && via !== "instance") await rememberInstance(sql, place, bot.id, page, me.id);
          if (app !== discord.clientId) firstSeen = !!(await sql.query(markSeen, [app])).rowCount;
          return row.expires_at;
        });
      } else {
        // A DM Activity can't show pages, so there's nothing to keep a token for.
        if (app !== discord.clientId) firstSeen = !!(await db.query(markSeen, [app])).rowCount;
        expiresAt = new Date(clock() + ACTIVITY_SESSION_MS);
      }
      if (firstSeen) this.options.onSeen?.(app);
      // A concurrent instance read may have seen a 404 before our insert committed.
      if (this.ended.has(JSON.stringify([app, place.instance]))) {
        await this.deleteEndedSessions(app, place.instance);
        throw outsideInstance();
      }
      const noBots = empty === "no_bots" ? { manages, mine: choice.mine } : null;
      console.log(JSON.stringify({ type: "activity_session_started", app, bot: bot?.id ?? null, rights: bot?.rights ?? null, empty, via,
        ...(empty === "no_bots" ? { installed: choice.installed, mine: choice.mine.length, manages } : {}),
        ...(input.ancestors?.length ? { ancestors: [...new Set(input.ancestors)] } : {}) }));
      return { session: bearer, expiresAt: expiresAt.toISOString(), accessToken: token.access_token, user, guild, bot, page, empty, noBots };
    } catch (error) {
      const failure = error instanceof ApiError ? error : stage === "user" ? discordUnavailable() : new ApiError(503, "activity_unavailable", "Couldn't open this Activity. Try again shortly.", undefined, 5);
      console.log(JSON.stringify({ type: "activity_session_failed", app, stage, reason: failure.code }));
      throw failure;
    }
  }
  async bots(row: SessionRow): Promise<Contract.ActivityBotsResponse> {
    const { bots } = await this.candidates(row.app, activityGuild(row), this.viewer(row));
    return { bots };
  }
  async choose(row: SessionRow, id: string): Promise<Contract.ActivityChooseResponse> {
    const guild = activityGuild(row);
    if (!this.choices.take(row.user_id)) {
      limitHit("activity_choices", null, row.user_id, ACTIVITY_CHOICES_PER_MINUTE);
      throw tooMany("activity_rate_limited", "Too many changes. Wait a minute, then try again.", ClientLimit.retryAfter(this.options.clock()));
    }
    const { bot } = await this.judgeBot(this.viewer(row), guild, (await this.botRows(row.app, [id]))[0]);
    if (!bot) throw forbidden();
    // Only ask about membership for a bot this person can open.
    await this.checkInstance(row, 2000);
    await transaction(this.options.db, async sql => {
      const updated = await sql.query("update activity_sessions set bot = $2, page = null where id = $1 and expires_at > now()", [row.id, bot.id]);
      if (!updated.rowCount) throw unauthorized();
      await rememberInstance(sql, row, bot.id, null, row.user_id);
    });
    console.log(JSON.stringify({ type: "activity_bot_chosen", app: row.app, bot: bot.id, rights: bot.rights }));
    return { bot, page: null };
  }
}

async function rememberInstance(sql: Sql, place: Place, bot: string, page: string | null, user: string) {
  await sql.query(`insert into activity_instances (app, instance, bot, page, guild, channel, set_by)
    values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing`, [place.app, place.instance, bot, page, place.guild, place.channel, user]);
}

/** Each hourly sweep removes expired sessions with their sealed tokens. Launches and unused instances keep their day. */
export async function sweepActivities(db: Db): Promise<{ sessions: number; launches: number; instances: number }> {
  // Batched (deleteBatched), each its own statement: the three are independent.
  const sessions = await deleteBatched(db, "activity_sessions", "s.expires_at < now()");
  const launches = await deleteBatched(db, "activity_launches", "s.at < now() - interval '1 day'");
  const instances = await deleteBatched(db, "activity_instances", `s.at < now() - interval '1 day'
    and not exists (select 1 from activity_sessions a where a.app = s.app and a.instance = s.instance)`);
  return { sessions, launches, instances };
}
