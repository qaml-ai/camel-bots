import { hasTransferSchema } from "../app/transfer-schema.ts";
import { refreshClient, type DiscordSigninClient } from "./discord-signin.ts";
import { CREATOR_STATUS_SQL } from "../app/creator-sql.ts";
import { CREATOR_ANNOUNCEMENT } from "../shared/announcements.ts";
import type { CreatorStatus } from "../shared/creators.ts";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db.ts";
import { isSnowflake } from "../discord/api.ts";
import { DiscordHeldError, guardedFetch, lacksScope, type GuardedClass } from "../discord/invalid-requests.ts";
import { clientNetwork } from "./client-limit.ts";
import type { BotJourney } from "../journey/journey.ts";
import { emailOf, type MeEmail } from "./contact-email.ts";
import { ApiError, cookies } from "./http.ts";
import { checkPassword } from "./passwords.ts";
import { recordActiveDay } from "../ops/activity.ts";
import { browserOf, type BrowserKind } from "../ops/browser.ts";
import type { CreditProduct, PaywallAction, PaywallPlacement, PaywallTrigger } from "../shared/paywall.ts";
import { clip, opsEvent, scrub } from "../ops/events.ts";
import type { AppPage } from "../shared/app-start.ts";
import type { CreateFlowStep } from "../shared/create-flow-steps.ts";
import { TERMS_VERSION } from "../shared/legal.ts";
import { agreeToTerms, termsAgreed, type TermsVia } from "./terms.ts";
import { COMMUNITY_CLOSED_SQL, communityCardOf, FIRST_LIVE_SQL, recordCommunityCard, type CommunityCard, type CommunityCardAction } from "./community-card.ts";
import { ANNOUNCEMENT_SQL, announcementsOf, recordAnnouncement } from "./announcements.ts";
import type { Announcement, AnnouncementAction } from "../shared/announcements.ts";
import { countryOf, discordLocale, managesGuild, recordSignupContext, type ListedGuild } from "./signup-context.ts";
import { ACCOUNT_BANNED, accountBanned, assertAccountNotBanned } from "../app/bans.ts";

/**
 * Whether users.last_seen_at (`lastSeen`, SQL) is due to be written at `now` (SQL): never yet, 5 minutes old, or from
 * an earlier UTC day, so each day a user is active gets its write (and its user_days row).
 */
export const lastSeenDue = (lastSeen: string, now: string) =>
  `(${lastSeen} is null or ${lastSeen} < ${now} - interval '5 minutes' or (${lastSeen} at time zone 'utc')::date < (${now} at time zone 'utc')::date)`;

/**
 * Signing in with Discord (OAuth2 with PKCE, scopes identify, guilds and email) and the sessions it starts. The cookie
 * holds a session id with an HMAC (SESSION_SECRET); the session row holds the user's Discord tokens, encrypted with a key
 * derived from the same secret, so a database read alone does not hand them out. Sessions last 30 days.
 */
export interface AuthConfig {
  /** Keep database work started after a response inside the caller's resource lifetime (Workers request scope). */
  background?: (task: Promise<unknown>, label?: string) => void;
  credits?: Pick<import("../app/credits.ts").EndUserCredits, "accountCreated"> & Partial<Pick<import("../app/credits.ts").EndUserCredits, "isMonthlyCovered">>;
  journey?: BotJourney;
  /** Attribution errors never fail a sign-in. */
  creators?: { covered: (user: string) => boolean };
  referrals?: { isCreatorCode?: (code: string) => Promise<boolean>; claim: (input: import("../app/referrals.ts").ReferralClaim) => Promise<void> };
  db: Db;
  /** Where browsers reach the app: the OAuth redirect and the Origin check are built from it. */
  publicUrl: string;
  clientId: string;
  clientSecret: string;
  /** Refresh existing sessions issued by the former shared-app sign-in client. */
  legacyClient?: DiscordSigninClient;
  sessionSecret: string;
  /** Discord's site (the authorize page) and API; tests point both at fakes. */
  oauthBase?: string;
  apiBase?: string;
  /**
   * The team's Discord user ids (OPS_MCP_USERS): their bots don't make a server count as one of ours in a new account's
   * servers (recordSignupContext). Operator-made accounts (`pw_`) never do either.
   */
  team?: string[];
}

export interface User { id: string; name: string; avatarUrl: string | null }
export interface Session { id: string; user: User }
type Tokens = { access: string; refresh: string | null; expiresAt: number; clientId?: string };

export const SESSION_COOKIE = "__Host-camel_session";
/** Read during the cookie-name transition; every response retires it in that browser. */
const LEGACY_SESSION_COOKIE = "camel_session";
// Presence is checked before decoding: malformed percent-encoding in a new cookie must not select the old one.
const hasHostSessionCookie = (request: Request) => /(?:^|;)[ \t]*__Host-camel_session[ \t]*=/.test(request.headers.get("cookie") ?? "");
const hasLegacySessionCookie = (request: Request) => /(?:^|;)[ \t]*camel_session[ \t]*=/.test(request.headers.get("cookie") ?? "");
const SESSION_MS = 30 * 24 * 3600_000;
const STATE_MS = 10 * 60_000;
/** How long a sign-in that came back to another browser waits for the person to finish it there (Auth.confirm). */
const HOLD_MS = 10 * 60_000;
/**
 * The cookie of a held sign-in's browser: its token, which the page's form carries too. SameSite=Strict, so only a
 * page of this site sends it; `__Host-`, so no other site under the same domain can set it.
 */
export const HOLD_COOKIE = "__Host-camel_hold";
/** When to ask again after Discord failed a call as the user (a 5xx, or no answer). */
const DISCORD_RETRY_AFTER_S = 2;
/**
 * POST /oauth2/token answered 502, 503 or 504, or not at all: asked once more (2026-12-05: Discord's edge answered
 * Worker egress 503s with no JSON while its status page was green). A 5xx means Discord didn't consume the code, so
 * the one retry is safe; if it did, the retry's invalid_grant is reported as it is. Never on a 429 or a page that says
 * the address is blocked (Cloudflare's 1015, "You are being blocked"): asking again then only deepens it.
 */
const TOKEN_RETRY_STATUSES = new Set([502, 503, 504]);
/** The retry waits this long, jittered (or Discord's Retry-After, when it fits in the 10 s budget). */
export const TOKEN_RETRY_MS = { min: 250, max: 750 };
/** The longest Retry-After honoured: more than this and the person is told to try again instead. */
const TOKEN_RETRY_AFTER_MAX_MS = 3_000;
/** A page saying the address is blocked or rate limited (Cloudflare's 1015, 1006, 1020): never asked again. */
const BLOCK_PAGE = /\b10(15|06|07|08|20)\b|you are being (blocked|rate limited)|access denied|rate.?limited/i;

const base64url = (bytes: Buffer) => bytes.toString("base64url");

/**
 * The steps of a sign-in with Discord, for where one failed (signin_failed): `callback`, Discord sent back an error, or
 * no code or state; `state`, no such sign-in, or one older than 10 minutes; `token`, exchanging the code; `me`, asking
 * Discord who signed in; `save`, their account and session, and anything after; `confirm`, finishing a held sign-in
 * (one that came back to another browser): the form's hold isn't this browser's, or it waited too long or was used.
 */
export type SigninStage = "callback" | "state" | "token" | "me" | "save" | "confirm";

/**
 * Where a sign-in with Discord goes once it's done (its `next`): `mcp`, the MCP consent page (/oauth/authorize: the
 * ChatGPT app connecting, src/api/oauth.ts); `install`, a bot's install link (/bots/:id/add); `dashboard`, a bot's
 * member dashboard (/b/:code/dashboard); `app`, the web app (any other page of it, an idea's link included).
 */
export type SigninTo = "app" | "mcp" | "install" | "dashboard";
export const signinTo = (next: string | null | undefined): SigninTo =>
  next?.startsWith("/oauth/authorize") ? "mcp" : next && /^\/bots\/[^/?#]+\/add(?:[?#]|$)/.test(next) ? "install"
    : next && /^\/b\/[a-z0-9]+\/dashboard(?:[?#]|$)/.test(next) ? "dashboard" : "app";

/**
 * The browser a sign-in started in (GET /auth/discord), kept with it until Discord sends the person back
 * (oauth_states.start): `started` page, from a page of this site (the sign-in page's button, the MCP sign-in page), or
 * link, from anywhere else (a link in Discord, a typed address, another site); and its kind (src/ops/browser.ts).
 */
export type SigninStart = { started: "page" | "link" } & BrowserKind;

/**
 * What a finished sign-in says about how it went, for operations (signin_completed): where it went (`to`), how and
 * where it started, whether it came back to the browser it started in (`sameBrowser`: that browser's start cookie came
 * back with it; false for a sign-in finished in another cookie jar, as when a phone hands the sign-in to another app or
 * browser), whether the person then pressed "Finish signing in" there (`confirmed`; false when that browser was signed
 * in as them already, which needs no asking), and the kind of browser that finished it (`device`, `inApp`). Never the
 * User-Agent.
 */
export type SigninPath = {
  to: SigninTo; started: SigninStart["started"] | null; sameBrowser: boolean; confirmed: boolean;
  device: BrowserKind["device"]; inApp: string | null; startDevice: BrowserKind["device"] | null; startInApp: string | null;
};

/**
 * The cookie that marks the browser a sign-in started in, one per sign-in (its state's start), for 10 minutes. Its value
 * is an HMAC of the state, and `__Host-` keeps any other site under the same domain from setting one. Null for a state
 * that isn't one of ours (base64url, start's 32 characters): anyone can send the callback anything.
 */
const startCookieName = (state: string | null) => state && /^[A-Za-z0-9_-]{32}$/.test(state) ? `__Host-camel_signin_${state.slice(0, 16)}` : null;

/** Who signed in, as Discord's GET /users/@me answers: the fields a sign-in keeps (`locale`: their Discord app's language). */
type DiscordMe = { id: string; username: string; global_name?: string | null; avatar?: string | null; email?: string | null; verified?: boolean; locale?: string | null };
/**
 * `actor`: whose token it is, so their refused reads hold them alone (invalid-requests.ts CLASS_ACTOR_MAX). `issued`: a
 * token Discord has just issued, read right after its exchange, counted for that exchange's class and actor
 * (guardedFetch's `issued`) instead of as `user-tokens`, and never retried, so one code is at most one refusal.
 */
type DiscordReadOptions = { actor?: string; issued?: { who: GuardedClass; actor?: string | null } };
/** A sign-in's row (oauth_states) once Discord sent the person back: what saving it needs. */
type Begun = { referral_code: string | null; next: string | null; idea_prompt: string | null; idea_ref: string | null; journey_visitor_id: string | null; terms_version: string | null };

/** A sign-in that signed this browser in: its session cookie, and what the callback does and records with it. */
export interface SignedIn {
  cookie: string; user: User; isNew: boolean; ref: string | null; next: string | null;
  idea: { prompt: string; ref: string | null } | null; path: SigninPath;
  /** A new account's servers being read (Auth.signupContext, which never fails): the callback doesn't wait for it. */
  signupContext: Promise<void> | null;
}

/**
 * A sign-in that came back to another browser than it started in, held there (signin_holds) until the person finishes
 * or cancels it on the page it shows (Auth.confirm): that browser's cookie (`cookie`, holding `token`), who signed in
 * (`user`, and their Discord @handle), whether they have no account yet (`isNew`), who that browser is signed in as
 * now, if anyone else (`here`, with their @handle: two Discord accounts may have the same name), and how it went
 * (`path`).
 */
export interface HeldSignin {
  cookie: string; token: string; user: User; username: string | null; isNew: boolean; here: { name: string; username: string | null } | null; path: SigninPath;
}

const userOf = (me: DiscordMe): User => ({
  id: me.id, name: me.global_name || me.username,
  avatarUrl: me.avatar ? `https://cdn.discordapp.com/avatars/${me.id}/${me.avatar}.png` : null,
});
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const same = (a: string, b: string) => {
  const given = Buffer.from(a), expected = Buffer.from(b);
  return given.length === expected.length && timingSafeEqual(given, expected);
};

/**
 * An error from Discord's answer: the person gets the ApiError as ever, and operations its HTTP status and its OAuth
 * `error` (invalid_grant, invalid_client, access_denied) when it gave one. Nothing else of the answer is kept.
 */
class DiscordAnswerError extends ApiError {
  readonly discordStatus: number | null;
  readonly discordError: string | null;
  constructor(status: number, code: string, message: string, discord: { status?: number; error?: string | null }, retryAfter?: number) {
    super(status, code, message, undefined, retryAfter);
    this.name = "DiscordAnswerError";
    this.discordStatus = discord.status ?? null;
    this.discordError = discord.error ? clip(discord.error, 40) : null;
  }
}

/**
 * A sign-in with Discord that failed: the person is sent back with its code (an ApiError's, else signin_failed), and
 * operations get the step it failed at, what Discord said, and the sign-in's ref and where it was going once known
 * (Auth.signinFailed).
 */
export class SigninError extends ApiError {
  readonly stage: SigninStage;
  readonly ref: string | null;
  /** Where the sign-in was going (SigninTo), once known: not for a state that's used, expired or none of ours. */
  readonly to: SigninTo | null;
  readonly discordStatus: number | null;
  readonly discordError: string | null;
  /** An error the sign-in didn't expect: its text, clipped (tokens redacted). */
  readonly unexpected: string | null;

  /** `error` as a sign-in's failure at `stage`, unless it is one already (which keeps its own stage). */
  static of(error: unknown, stage: SigninStage, ref: string | null, to: SigninTo | null = null): SigninError {
    return error instanceof SigninError ? error : new SigninError(error, stage, ref, to);
  }

  constructor(error: unknown, stage: SigninStage, ref: string | null, to: SigninTo | null = null) {
    const known = error instanceof ApiError ? error : null;
    super(known?.status ?? 500, known?.code ?? "signin_failed", known?.message ?? "The sign-in failed");
    this.name = "SigninError";
    this.stage = stage;
    this.ref = ref;
    this.to = to;
    this.discordStatus = error instanceof DiscordAnswerError ? error.discordStatus : null;
    this.discordError = error instanceof DiscordAnswerError ? error.discordError : null;
    this.unexpected = known ? null : clip(error);
  }
}

/** `Auth.seal` with the session secret, for what signs a state before the web's Auth exists (an authorize link's). */
export const sealWith = (secret: string, value: string) => `${value}.${createHmac("sha256", secret).update(value).digest("base64url")}`;

/**
 * Keep existing sign-ins when moving to the host-locked name. The signed value and the database session are
 * unchanged: reissuing a cookie cannot extend the session's database expiry. A new cookie, including a logout's
 * deletion, always wins over the legacy value; a request carrying both names only authenticates with the new one.
 */
export function migrateSessionCookie(request: Request, response: Response, auth: Pick<Auth, "unseal" | "cookie">): Response {
  if (!hasLegacySessionCookie(request)) return response;
  const cleared = `${LEGACY_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  const set = response.headers.getSetCookie();
  // The API and the server's static fallback share this wrapper. Do the migration once per response.
  if (set.includes(cleared)) return response;
  const jar = cookies(request);
  // A fetched or redirected response may have immutable headers. Preserve each Set-Cookie independently.
  const headers = new Headers(response.headers);
  // Some public images are cacheable; a response carrying a person's migrated cookie must not be shared.
  headers.set("cache-control", "no-store");
  headers.delete("set-cookie");
  for (const cookie of set) headers.append("set-cookie", cookie);
  if (!hasHostSessionCookie(request) && !set.some(cookie => cookie.startsWith(`${SESSION_COOKIE}=`))) {
    const legacy = jar[LEGACY_SESSION_COOKIE];
    if (auth.unseal(legacy)) headers.append("set-cookie", auth.cookie(legacy, SESSION_MS / 1000));
  }
  headers.append("set-cookie", cleared);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * A 5xx from POST /oauth2/token, logged (`discord_token_unavailable`) with what says whose answer it was: its
 * `server`, `cf-ray`, `via`, content type, Retry-After and a Cloudflare error code from its page, never its text.
 * `blocked`: the page says the address is blocked or rate limited, so it isn't asked again.
 */
async function unavailable(response: Response, who: GuardedClass, attempt: number): Promise<{ blocked: boolean; retryAfter: string | null; cfError: string | null }> {
  const text = await response.text().catch(() => "");
  const blocked = BLOCK_PAGE.test(text);
  const cfError = /error(?:\s*code)?[:\s#]*(\d{3,4})\b/i.exec(text)?.[1] ?? null;
  const header = (name: string) => clip(response.headers.get(name) ?? "", 80) || null;
  const retryAfter = response.headers.get("retry-after");
  console.warn(JSON.stringify({
    type: "discord_token_unavailable", who, attempt, status: response.status, server: header("server"), cfRay: header("cf-ray"), via: header("via"),
    contentType: header("content-type"), retryAfter: header("retry-after"), cfError, blocked, bytes: text.length, retry: attempt === 1 && !blocked && retryAfterFits(response.headers.get("retry-after")),
  }));
  return { blocked, retryAfter, cfError };
}

/** How long to wait before the one retry: Retry-After when it fits in what's left of the budget, else jittered; null for none. */
function retryWaitMs(retryAfter: string | null, leftMs: number): number | null {
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  const wait = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : TOKEN_RETRY_MS.min + Math.random() * (TOKEN_RETRY_MS.max - TOKEN_RETRY_MS.min);
  return wait > TOKEN_RETRY_AFTER_MAX_MS || wait > leftMs - 1_000 ? null : wait;
}

const retryAfterFits = (retryAfter: string | null) => retryAfter === null || Number(retryAfter) * 1000 <= TOKEN_RETRY_AFTER_MAX_MS;
const tokenRetryWait = (ms: number | null) => new Promise(resolve => setTimeout(resolve, ms ?? TOKEN_RETRY_MS.min + Math.random() * (TOKEN_RETRY_MS.max - TOKEN_RETRY_MS.min)));

export class Auth {
  private readonly config: AuthConfig;
  private readonly key: Buffer;
  private readonly apiBase: string;
  /** One token read/refresh per session: rotating refresh tokens must not race. */
  private readonly refreshing = new Map<string, Promise<string>>();
  /** Only tokens handed to web sessions can be dropped after a Discord 401. */
  private readonly tokenSessions = new Map<string, { id: string; version: string }>();
  /** Discord calls under way, by token and path. */
  private readonly asking = new Map<string, Promise<unknown>>();
  /** New accounts' servers being read now (signupContext), by user, on this node: signupContextRead waits for one. */
  private readonly signingUp = new Map<string, Promise<void>>();
  readonly redirectUri: string;

  constructor(config: AuthConfig) {
    if (config.sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
    this.config = config;
    this.key = createHash("sha256").update(`camel-bots tokens\0${config.sessionSecret}`).digest();
    this.apiBase = (config.apiBase ?? "https://discord.com/api/v10").replace(/\/$/, "");
    this.redirectUri = new URL("/auth/discord/callback", config.publicUrl).toString();
  }

  private sign(value: string) { return createHmac("sha256", this.config.sessionSecret).update(value).digest("base64url"); }

  /** A value with its signature, and back: for the cookie and the install link's state. */
  seal(value: string) { return sealWith(this.config.sessionSecret, value); }
  unseal(sealed: string | undefined): string | null {
    if (!sealed) return null;
    const at = sealed.lastIndexOf(".");
    if (at <= 0) return null;
    const value = sealed.slice(0, at), given = Buffer.from(sealed.slice(at + 1)), expected = Buffer.from(this.sign(value));
    return given.length === expected.length && timingSafeEqual(given, expected) ? value : null;
  }

  /** A session's Discord tokens, or a held sign-in, encrypted (AES-256-GCM, the key from SESSION_SECRET), and back. */
  private encrypt(value: unknown) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map(part => part.toString("base64")).join(".");
  }

  private decrypt<T = Tokens>(sealed: string): T {
    const [iv, tag, data] = sealed.split(".").map(part => Buffer.from(part, "base64"));
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8"));
  }

  /**
   * GET /auth/discord: where to send the browser, with a new state and PKCE challenge. `next`: a path of this app to go
   * back to once signed in (anything else is dropped). `from`: a link's new bot's idea and its source (ideas.ts), or
   * the source alone (GET /auth/discord?ref=, from the sign-in page), kept with the sign-in until it finishes; the
   * source becomes the account's `signup_ref` when the sign-in makes it. `agreed`: the sign-in page's button, which
   * says they agree to the Terms as they are now (TERMS_VERSION), recorded once the sign-in finishes. `begun`: the
   * browser it starts in (SigninStart), for operations.
   */
  async start(next?: string, from?: { prompt: string | null; ref: string | null; referral?: string | null }, request?: Request, agreed = false, begun?: SigninStart): Promise<string> {
    const state = base64url(randomBytes(24)), verifier = base64url(randomBytes(48));
    let creator = false;
    try { creator = !!from?.referral && await this.config.referrals?.isCreatorCode?.(from.referral) === true; }
    catch (error) { console.error(JSON.stringify({ type: "creator_code_lookup_failed", error: clip(error) })); }
    await this.config.db.query("delete from oauth_states where created_at < now() - make_interval(secs => $1)", [STATE_MS / 1000]);
    await this.config.db.query("insert into oauth_states (state, verifier, next, idea_prompt, idea_ref, journey_visitor_id, terms_version, start, referral_code) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [state, verifier, localPath(next), from?.prompt ?? null, creator ? "creator" : from?.ref ?? (from?.referral ? "referral" : null), request ? this.config.journey?.visitor(request) ?? null : null, agreed ? TERMS_VERSION : null,
        begun ? JSON.stringify(begun) : null, from?.referral ?? null]);
    const url = new URL("/oauth2/authorize", this.config.oauthBase ?? "https://discord.com");
    url.search = new URLSearchParams({
      client_id: this.config.clientId, response_type: "code", redirect_uri: this.redirectUri, scope: "identify guilds email", state,
      code_challenge: base64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
    }).toString();
    return url.toString();
  }

  /**
   * The cookie that marks the browser the sign-in to `authorizeUrl` (start's answer) starts in, which the callback
   * checks (`startedHere`) and clears (`startCookieCleared`). Without it the callback signs nobody in directly: the
   * person is asked to finish there (Auth.finish). SameSite=Lax, so it comes back with Discord's redirect.
   */
  startCookie(authorizeUrl: string): string | null {
    const state = new URL(authorizeUrl).searchParams.get("state"), name = startCookieName(state);
    return name ? `${name}=${this.startMark(state!)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${STATE_MS / 1000}` : null;
  }

  private startMark(state: string) { return this.sign(`signin-start\0${state}`); }

  /** Whether `request` carries the start cookie of the sign-in with `state`: the browser it started in. */
  private startedHere(state: string, request: Request) {
    const name = startCookieName(state), mark = name ? cookies(request)[name] : undefined;
    return mark !== undefined && same(mark, this.startMark(state));
  }

  /** The callback's answer clearing its sign-in's start cookie, if its request carried one. */
  startCookieCleared(url: URL, request: Request): string | null {
    const name = startCookieName(url.searchParams.get("state"));
    if (!name || cookies(request)[name] === undefined) return null;
    return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  }

  /** The answer clearing a held sign-in's cookie, if the request carried one. */
  holdCookieCleared(request: Request): string | null {
    return cookies(request)[HOLD_COOKIE] === undefined ? null : `${HOLD_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
  }

  /**
   * POST /oauth2/token: a sign-in's code exchanged (`web-signin`, by the client's network: nobody is known yet), or a
   * session's tokens refreshed (`web-refresh`, by whose they are). Through the guard (invalid-requests.ts guardedFetch),
   * each class apart, so a flood of dead codes never holds signed-in people's refreshes, and neither holds the node's
   * bots; held, it fails as Discord not answering does. `needs`: a scope the token must carry (a sign-in's `identify`,
   * so its /users/@me read can't be refused on purpose by trimming the scopes on Discord's screen).
   */
  private async token(params: Record<string, string>, client: DiscordSigninClient, guard: { who: "web-signin" | "web-refresh"; actor: string }, needs?: string): Promise<Tokens> {
    // One 10 s budget for both tries: the person is waiting on the callback.
    const signal = AbortSignal.timeout(10_000), started = Date.now();
    const send = () => guardedFetch({ ...guard, route: "POST /oauth2/token" }, `${this.apiBase}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...params }),
      signal,
    });
    let response: Response, retried = false;
    try {
      response = await send();
    } catch (error) {
      // Held by the guard, or out of time: as it was. A network failure is asked once more.
      if (error instanceof DiscordHeldError || signal.aborted) throw error;
      console.warn(JSON.stringify({ type: "discord_token_unavailable", who: guard.who, attempt: 1, status: null, error: (error as Error).name, retry: true }));
      await tokenRetryWait(null);
      retried = true;
      response = await send();
    }
    if (TOKEN_RETRY_STATUSES.has(response.status)) {
      const first = await unavailable(response, guard.who, retried ? 2 : 1);
      const wait = first.blocked || retried ? null : retryWaitMs(first.retryAfter, 10_000 - (Date.now() - started));
      if (wait !== null) {
        await tokenRetryWait(wait);
        response = await send();
      }
      if (TOKEN_RETRY_STATUSES.has(response.status)) {
        const last = wait === null ? first : await unavailable(response, guard.who, 2);
        throw new DiscordAnswerError(503, "discord_unavailable", "Discord is having trouble right now; try again",
          { status: response.status, error: last.cfError ? `cf_${last.cfError}` : last.blocked ? "blocked" : null }, DISCORD_RETRY_AFTER_S);
      }
    }
    if (!response.ok) {
      // Its OAuth `error` tells a wrong client secret (invalid_client) from a used or wrong code (invalid_grant). None
      // when the answer isn't JSON (a proxy's error page, say).
      const answer = await response.json().catch(() => null) as { error?: unknown } | null;
      throw new DiscordAnswerError(401, "discord_refused", `Discord refused the sign-in (${response.status})`,
        { status: response.status, error: typeof answer?.error === "string" ? answer.error : null });
    }
    const token = await response.json() as { access_token: string; refresh_token?: string; expires_in?: number; scope?: unknown };
    if (needs && lacksScope(token.scope, needs)) {
      throw new DiscordAnswerError(400, "signin_scope", "Discord didn't say who you are. Sign in again and allow it.", { status: response.status, error: "scope_missing" });
    }
    return { clientId: client.clientId, access: token.access_token, refresh: token.refresh_token ?? null, expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000 };
  }

  /**
   * GET /auth/discord/callback. Back in the browser the sign-in started in (its start cookie came back), the session
   * cookie for the user who signed in (SignedIn): whether this sign-in made their account (`isNew`), its ref (the link it
   * came from) and how it went (SigninPath), for operations. Back in another browser, nobody is signed in yet: the
   * sign-in is held for the person to finish there (HeldSignin, Auth.confirm), so a link to someone's finished sign-in
   * can't sign a browser into their account (login CSRF). A browser signed in as that same person already needs no
   * asking. A failure is a SigninError with the step it got to.
   */
  async finish(url: URL, request: Request): Promise<({ held: false } & SignedIn) | ({ held: true } & HeldSignin)> {
    let stage: SigninStage = "callback", ref: string | null = null, to: SigninTo | null = null;
    try {
      const state = url.searchParams.get("state"), code = url.searchParams.get("code"), error = url.searchParams.get("error");
      // Cancelled on Discord's screen: its state stays usable (the browser's Back, then Authorize), so it's only read.
      if (state && (error || !code)) to = await this.goingTo(state);
      if (error) throw new DiscordAnswerError(400, "signin_cancelled", "The sign-in was cancelled", { error });
      if (!state || !code) throw new ApiError(400, "invalid_callback", "The sign-in callback is missing its code or state");
      stage = "state";
      const { rows } = await this.config.db.query(
        "delete from oauth_states where state = $1 and created_at > now() - make_interval(secs => $2) returning verifier, next, idea_prompt, idea_ref, journey_visitor_id, terms_version, start, referral_code", [state, STATE_MS / 1000]);
      if (!rows[0]) throw new ApiError(400, "signin_expired", "This sign-in expired. Start again.");
      const { verifier, start, ...begun } = rows[0] as Begun & { verifier: string; start: SigninStart | null };
      ref = begun.idea_ref ?? null;
      to = begun.idea_prompt ? "app" : signinTo(begun.next);
      const finished = browserOf(request.headers.get("user-agent"));
      const path: SigninPath = {
        to, started: start?.started ?? null, sameBrowser: this.startedHere(state, request), confirmed: false,
        device: finished.device, inApp: finished.inApp, startDevice: start?.device ?? null, startInApp: start?.inApp ?? null,
      };
      stage = "token";
      const tokens = await this.token({ grant_type: "authorization_code", code, redirect_uri: this.redirectUri, code_verifier: verifier }, this.config,
        { who: "web-signin", actor: clientNetwork(request) }, "identify");
      stage = "me";
      // A flood of dead tokens must leave people able to sign in: a code exchanged is never left unread for a class. Its
      // refusals count for the exchange's network, so they hold that network's next sign-in, before another code is spent.
      const me = await this.discord<DiscordMe>(tokens.access, "/users/@me", { issued: { who: "web-signin", actor: clientNetwork(request) } });
      stage = "save";
      // A banned Discord id (src/app/bans.ts), with an account or not yet: no account, session or held sign-in.
      await assertAccountNotBanned(this.config.db, me.id);
      if (!path.sameBrowser) {
        const here = await this.session(request);
        if (here?.user.id !== me.id) return { held: true, ...await this.hold(me, tokens, begun, path, here?.user ?? null) };
      }
      return { held: false, ...await this.save(me, tokens, begun, path, countryOf(request)) };
    } catch (error) {
      throw SigninError.of(error, stage, ref, to);
    }
  }

  /** Where the sign-in with `state` is going, for its failure's record; null when there's none, or it can't be read. */
  private async goingTo(state: string): Promise<SigninTo | null> {
    const { rows } = await this.config.db.query("select next, idea_prompt from oauth_states where state = $1", [state]).catch(() => ({ rows: [] }));
    return rows[0] ? rows[0].idea_prompt ? "app" : signinTo(rows[0].next) : null;
  }

  /** Keep a sign-in that came back to another browser until the person finishes it there (Auth.confirm). */
  private async hold(me: DiscordMe, tokens: Tokens, begun: Begun, path: SigninPath, here: User | null): Promise<HeldSignin> {
    const token = base64url(randomBytes(32));
    await this.config.db.query("delete from signin_holds where created_at < now() - make_interval(secs => $1)", [HOLD_MS / 1000]);
    // Only what saving it needs of Discord's answer (the email's presence says whether the scope gave one).
    const kept: DiscordMe = {
      id: me.id, username: me.username, global_name: me.global_name ?? null, avatar: me.avatar ?? null, locale: discordLocale(me.locale),
      ...("email" in me ? { email: me.email ?? null, verified: me.verified ?? false } : {}),
    };
    await this.config.db.query("insert into signin_holds (id, data) values ($1, $2)", [sha256(token), this.encrypt({ me: kept, tokens, begun, path })]);
    const { rows } = await this.config.db.query("select id, username from users where id = any($1::text[])", [[me.id, here?.id ?? me.id]]);
    const handle = (id: string) => rows.find(row => row.id === id)?.username ?? null;
    return {
      cookie: `${HOLD_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${HOLD_MS / 1000}`, token,
      user: userOf(me), username: me.username || null, isNew: !rows.some(row => row.id === me.id),
      here: here ? { name: here.name, username: handle(here.id) } : null, path,
    };
  }

  /**
   * POST /auth/discord/finish, the held sign-in's page's form (its same-origin check is the route's). Its `hold` must be
   * the token in this browser's cookie, of a sign-in still held: else a SigninError at `confirm` (signin_expired). Each
   * hold is used once. "Finish signing in" (`decision` finish) signs this browser in (SignedIn, `confirmed`); anything
   * else (Cancel) drops the sign-in (null). The country is this request's: the browser the sign-in came back to.
   */
  async confirm(request: Request, form: URLSearchParams): Promise<SignedIn | null> {
    let stage: SigninStage = "confirm", ref: string | null = null, to: SigninTo | null = null;
    try {
      const token = form.get("hold") ?? "", kept = cookies(request)[HOLD_COOKIE] ?? "";
      if (!token || !same(token, kept)) throw new ApiError(400, "signin_expired", "This sign-in expired. Start again.");
      const { rows } = await this.config.db.query("delete from signin_holds where id = $1 and created_at > now() - make_interval(secs => $2) returning data", [sha256(token), HOLD_MS / 1000]);
      if (!rows[0]) throw new ApiError(400, "signin_expired", "This sign-in expired. Start again.");
      if (form.get("decision") !== "finish") return null;
      const { me, tokens, begun, path } = this.decrypt<{ me: DiscordMe; tokens: Tokens; begun: Begun; path: SigninPath }>(rows[0].data);
      ref = begun.idea_ref ?? null;
      to = path.to;
      stage = "save";
      // Banned while it was held.
      await assertAccountNotBanned(this.config.db, me.id);
      return await this.save(me, tokens, begun, { ...path, confirmed: true }, countryOf(request));
    } catch (error) {
      throw SigninError.of(error, stage, ref, to);
    }
  }

  /**
   * Who signed in (`me`), saved: their account (made, or brought up to date), the Terms they agreed to on the way, and
   * a new session with their Discord tokens. A new account's servers are read after (`signupContext`). `country`: the
   * browser's, as Cloudflare says it (countryOf), or null.
   */
  private async save(me: DiscordMe, tokens: Tokens, begun: Begun, path: SigninPath, country: string | null): Promise<SignedIn> {
    const user = userOf(me), ref = begun.idea_ref ?? null;
    // signup_ref only on the account's first sign-in: an existing account keeps its own. The email only when Discord
    // says it's verified: it is where help replies and offline notices go (src/api/help.ts, src/ops/owner-notices.ts)
    // unless they added one of their own (contact_email, src/api/contact-email.ts), which sign-in never changes. A
    // sign-in without the email scope keeps the one there. username: their Discord @handle, for the team. country
    // (migrations/124_user_country_locale.sql): the first web sign-in's that has one, kept for good. locale: their
    // Discord app's language now; an answer without a usable one keeps the one there.
    const email = "email" in me ? (me.verified && me.email ? me.email : null) : undefined;
    const { rows: [saved] } = await this.config.db.query(`
      insert into users (id, name, avatar_url, signup_ref, email, username, country, locale) values ($1, $2, $3, $4, $5, $7, $8, $9)
      on conflict (id) do update set name = excluded.name, avatar_url = excluded.avatar_url, username = excluded.username, updated_at = now(),
        email = case when $6 then excluded.email else users.email end,
        country = coalesce(users.country, excluded.country), locale = coalesce(excluded.locale, users.locale)
      returning (xmax = 0) as inserted`, [user.id, user.name, user.avatarUrl, ref, email ?? null, email !== undefined, me.username || null, country, discordLocale(me.locale)]);
    if (saved.inserted) this.config.credits?.accountCreated(user.id);
    // From the sign-in page's button, under its line about the Terms: they agreed, unless the Terms changed since.
    if (begun.terms_version === TERMS_VERSION) await this.agreeToTerms(user.id, "signin");
    const { cookie } = await this.createSession(user.id, this.config.db, tokens);
    // Await attribution so a successful sign-in has a recorded claim. Failed grants keep their reservation for a round.
    if (begun.referral_code && this.config.referrals) {
      try {
        await this.config.referrals.claim({ friend: user.id, code: begun.referral_code, isNew: saved.inserted,
          email, verifiedEmail: me.verified === true && !!email });
      } catch { console.error(JSON.stringify({ type: "referral_claim_failed", friend: user.id })); }
    }
    if (this.config.journey) await this.config.journey.safely(() => this.config.journey!.signedIn(user.id, begun.journey_visitor_id ?? null, saved.inserted));
    return {
      cookie, user, isNew: saved.inserted, ref, next: localPath(begun.next),
      idea: begun.idea_prompt ? { prompt: begun.idea_prompt, ref: begun.idea_ref } : null, path,
      signupContext: saved.inserted ? this.signupContext(user.id, tokens.access) : null,
    };
  }

  /**
   * What a new account's servers say about where it came from (src/api/signup-context.ts): whether they manage one, and
   * which of them have a camel bot of someone outside the team. One call to Discord as them (/users/@me/guilds: about
   * one a second per person; Auth.discord shares it with a GET /api/guilds asked meanwhile), made while the sign-in
   * redirects, never waited for. Any failure leaves both unknown (users.manages_a_server null), logged as
   * `signup_context_failed` with the error's code or text, never the token; it never throws. Logged as `signup_context`
   * with how many servers matched, never which. Kept while under way, for signupContextRead.
   */
  signupContext(user: string, accessToken: string): Promise<void> {
    const reading: Promise<void> = this.readSignupContext(user, accessToken).finally(() => {
      if (this.signingUp.get(user) === reading) this.signingUp.delete(user);
    });
    this.signingUp.set(user, reading);
    this.background(reading, "signup-context");
    return reading;
  }

  private background(task: Promise<unknown>, label: string): void {
    this.config.background?.(task, label);
  }

  /**
   * Once `user`'s servers are read, if a sign-in on this node is reading them now, or after `ms` at most: an idea link's
   * sign-in can send camel-builder its first message before then (Builder.noServer). Never fails.
   */
  async signupContextRead(user: string, ms = 2_000): Promise<void> {
    const reading = this.signingUp.get(user);
    if (!reading) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([reading, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]);
    clearTimeout(timer);
  }

  private async readSignupContext(user: string, accessToken: string): Promise<void> {
    try {
      const guilds = await this.discord<ListedGuild[]>(accessToken, "/users/@me/guilds", { actor: user });
      if (!Array.isArray(guilds)) throw new Error("Discord's list of servers isn't a list");
      const { managesAServer, servers } = await recordSignupContext(this.config.db, this.config.team ?? [], user, guilds);
      // How many servers they manage, and in how many of those camelBot already is: counts only, never which.
      const managed = guilds.filter(managesGuild).map(guild => guild.id);
      const { rows: [camel] } = await this.config.db.query("select count(*)::int as n from discord_guilds where installed and guild = any($1::text[])", [managed]);
      console.log(JSON.stringify({ type: "signup_context", user, managesAServer, servers, managed: managed.length, managedWithCamelBot: camel.n }));
    } catch (error) {
      console.error(JSON.stringify({ type: "signup_context_failed", user, error: error instanceof ApiError ? error.code : clip(error) }));
    }
  }

  /**
   * A sign-in's outcome, for operations (docs/operations/observability.md): a log line, and an ops event written after,
   * never waited for. These fields only (`path`: how it went, SigninPath): never the code, state, verifier, tokens,
   * client secret, email, User-Agent or the rest of Discord's answer.
   */
  signinCompleted(user: string, isNew: boolean, ref: string | null, path?: SigninPath) {
    console.log(JSON.stringify({ type: "signin_completed", user, isNew, ref, ...path }));
    this.background(opsEvent(this.config.db, "signin_completed", user, { isNew, ref, ...path }), "signin-completed");
  }

  /**
   * A sign-in held in another browser (HeldSignin), for operations: a log line and an ops event (signin_held), the
   * subject who signed in (a Discord user id, maybe of no account yet). Whether they have an account yet (`isNew`),
   * whether that browser was signed in as someone else (`here`: other_account, or signed_out), and how it went
   * (SigninPath, but for sameBrowser and confirmed, false both). Whether they finished is the signin_completed that
   * follows with `confirmed`, or none.
   */
  signinHeld(held: HeldSignin) {
    const { sameBrowser: _sameBrowser, confirmed: _confirmed, ...path } = held.path;
    const detail = { isNew: held.isNew, here: held.here ? "other_account" : "signed_out", ...path };
    console.log(JSON.stringify({ type: "signin_held", user: held.user.id, ...detail }));
    this.background(opsEvent(this.config.db, "signin_held", held.user.id, detail), "signin-held");
  }

  /**
   * The web app started for `user`, signed in (POST /api/me/booted): the first time is kept (users.app_booted_at) and
   * recorded as an ops event, with the page and the kind of browser; later ones change nothing. Whether it was the first.
   */
  async appBooted(user: string, page: AppPage, request: Request): Promise<boolean> {
    const { rowCount } = await this.config.db.query("update users set app_booted_at = now() where id = $1 and app_booted_at is null", [user]);
    if (rowCount) this.background(opsEvent(this.config.db, "app_booted", user, { page, ...browserOf(request.headers.get("user-agent")) }), "app-booted");
    return !!rowCount;
  }

  /**
   * The web app couldn't start, or a page showed its error (POST /api/app-error), for `user` when signed in: an ops
   * event, never waited for, with the kind of browser and the error's first 200 characters, anything like a secret
   * removed. A node keeps at most APP_ERROR_PER_MINUTE a minute (anyone can send one). `surface`: "activity" for the
   * Discord Activity's shell (POST /activity/api/app-error).
   */
  appError(user: string | null, report: { stage: string; reason: string; page: AppPage; error?: string | null }, request: Request, surface?: "activity") {
    this.background(opsEvent(this.config.db, "app_error", user, {
      stage: report.stage, reason: report.reason, page: report.page, ...browserOf(request.headers.get("user-agent")),
      ...(surface ? { surface } : {}),
      ...(report.error ? { error: scrub(report.error, 200) } : {}),
    }), "app-error");
  }

  /**
   * The create flow's step a user with no bots yet reached (POST /api/me/create-flow): an ops event, never waited for,
   * so a sign-up who leaves before making a bot shows where they stopped, with the start screen it opened on
   * (`/new?for=<slug>`), so sign-ups and their bots can be counted by the camelai.com page they came from. No log line:
   * it is not a failure.
   */
  createFlowStep(user: string, step: CreateFlowStep, startScreen?: string, idea?: string) {
    // `idea` is the chip clicked on that screen, by its label: without it a chip's use could only be guessed from the text.
    this.background(opsEvent(this.config.db, "create_flow_step", user, { step, ...(startScreen ? { startScreen } : {}), ...(idea ? { idea } : {}) }), "create-flow-step");
  }

  /** What happened with `user`'s camelAI community card (POST /api/me/community-card): kept the first time only. */
  async communityCard(user: string, action: CommunityCardAction): Promise<void> {
    await recordCommunityCard(this.config.db, user, action);
  }

  /** What happened with an announcement above `user`'s chat (POST /api/me/announcement): kept the first time only. */
  async announcement(user: string, announcement: Announcement, action: AnnouncementAction): Promise<boolean> {
    if (announcement === CREATOR_ANNOUNCEMENT && !this.config.creators?.covered(user)) return false;
    return recordAnnouncement(this.config.db, user, announcement, action, { plansLive: this.config.credits?.isMonthlyCovered?.(user) === true });
  }

  /** What happened in the signed-in person's paywall, with the kind of browser. */
  async paywall(user: string, event: { action: PaywallAction; trigger: PaywallTrigger; product?: CreditProduct; placement?: PaywallPlacement }, request: Request): Promise<void> {
    await opsEvent(this.config.db, `paywall_${event.action}`, user, { trigger: event.trigger, product: event.product, placement: event.placement, ...browserOf(request.headers.get("user-agent")) });
  }

  signinFailed(failure: SigninError) {
    const { code, stage, discordStatus: status, discordError, ref, to, unexpected: error } = failure;
    console.error(JSON.stringify({ type: "signin_failed", code, stage, status, discordError, ref, to, ...(error ? { error } : {}) }));
    this.background(opsEvent(this.config.db, "signin_failed", code, {
      stage, ...(status !== null ? { status } : {}), ...(discordError ? { discordError } : {}), ...(ref ? { ref } : {}), ...(to ? { to } : {}), ...(error ? { error } : {}),
    }), "signin-failed");
  }

  /**
   * Sign in with an email and password (src/api/passwords.ts: accounts an operator made, such as the app reviewers'):
   * a session like Discord's, but with no Discord tokens, so what reads the person's Discord servers asks them to sign
   * in with Discord.
   */
  async passwordSession(ip: string, email: unknown, password: unknown): Promise<{ cookie: string; user: string } | { error: string; limited?: boolean }> {
    const checked = await checkPassword(this.config.db, ip, email, password);
    if ("error" in checked) return checked;
    if (await accountBanned(this.config.db, checked.user)) return { error: ACCOUNT_BANNED };
    const { cookie } = await this.createSession(checked.user);
    return { cookie, user: checked.user };
  }

  /** Start a normal session after the caller has authenticated the user. */
  async createSession(user: string, sql: Pick<Db, "query"> = this.config.db, tokens: Tokens | null = null): Promise<{ id: string; cookie: string }> {
    const id = base64url(randomBytes(32));
    await sql.query("insert into sessions (id, user_id, discord_tokens, expires_at) values ($1, $2, $3, now() + make_interval(secs => $4))",
      [id, user, tokens ? this.encrypt(tokens) : null, SESSION_MS / 1000]);
    return { id, cookie: this.cookie(this.seal(id), SESSION_MS / 1000) };
  }

  cookie(value: string, maxAgeSeconds: number) {
    return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
  }

  /** Retire the legacy cookie on a handled response (also used at the server boundary for static pages). */
  migrateSessionCookie(request: Request, response: Response): Response {
    return migrateSessionCookie(request, response, this);
  }

  private sessionId(request: Request): string | null {
    const jar = cookies(request);
    // Do not fall back after a bad new cookie: a sibling domain must not override an established host cookie.
    return this.unseal(hasHostSessionCookie(request) ? jar[SESSION_COOKIE] : jar[LEGACY_SESSION_COOKIE]);
  }

  /**
   * The signed-in session, or null. Read from the database each time, so a session deleted (a sign-out, a ban) stops at
   * once; a banned account's never counts, even one made while the ban was under way.
   */
  async session(request: Request): Promise<Session | null> {
    const id = this.sessionId(request);
    if (!id) return null;
    // And when the user was last seen (users.last_seen_at, for operations): at most every 5 minutes, and at a new UTC
    // day's first request (lastSeenDue). Each time, that write's UTC day is one of their active days (user_days),
    // written after, never waited for.
    const { rows } = await this.config.db.query(`
      with signed as (select u.id, u.name, u.avatar_url from sessions s join users u on u.id = s.user_id where s.id = $1 and s.expires_at > now() and u.banned_at is null),
      seen as (
        update users set last_seen_at = now() where id = (select id from signed) and ${lastSeenDue("last_seen_at", "now()")}
        returning to_char((last_seen_at at time zone 'utc')::date, 'YYYY-MM-DD') as day
      )
      select signed.*, (select day from seen) as seen_day from signed`, [id]);
    if (rows[0]?.seen_day) this.background(recordActiveDay(this.config.db, rows[0].id, rows[0].seen_day), "active-day");
    return rows[0] ? { id, user: { id: rows[0].id, name: rows[0].name, avatarUrl: rows[0].avatar_url } } : null;
  }

  /**
   * What /api/me adds to the user: their effective email (one they added, else the verified one Discord gave; or null),
   * where help replies and bot alerts go, and where it came from; and whether they're told when a bot of theirs has a
   * problem (src/ops/owner-notices.ts: offline, or sends refused for Missing Permissions; `notifyOffline` and
   * users.notify_offline keep the name from when it covered going offline only). `notifyOffline` changes it first. The email stays a plain address, as
   * before its source was sent: a page already open still reads it. And whether they agreed to the Terms as they are
   * now (`termsAgreed`): the web app asks them while not. Whether they agreed to an earlier version only
   * (`termsChanged`, as src/api/terms.ts termsChanged): the dialog then says what changed. And the announcements above
   * their chat now (`announcements`, src/api/announcements.ts).
   */
  async account(user: string, change: { notifyOffline?: boolean; notifyTips?: boolean; notifyReferrals?: boolean; notifyCreditsLow?: boolean; preferredLocale?: string } = {}): Promise<{ email: string | null; emailSource: MeEmail["source"] | null; notifyOffline: boolean; notifyTips: boolean; notifyReferrals: boolean; notifyCreditsLow: boolean; preferredLocale: string | null; termsAgreed: boolean; termsChanged: boolean; communityCard: CommunityCard | null; announcements: Announcement[]; creator?: Exclude<CreatorStatus, "locked"> }> {
    const agreed = "exists (select 1 from terms_agreements t where t.user_id = users.id and t.version = $2) as terms_agreed";
    const earlier = "exists (select 1 from terms_agreements t where t.user_id = users.id and t.version <> $2) as terms_earlier";
    const transfers = await hasTransferSchema(this.config.db);
    const columns = `email, contact_email, notify_offline, notify_tips, notify_referrals, notify_credits_low, preferred_locale, ${agreed}, ${earlier}, ${FIRST_LIVE_SQL(transfers)}, ${COMMUNITY_CLOSED_SQL}, ${ANNOUNCEMENT_SQL(transfers)}, ${CREATOR_STATUS_SQL(transfers)}`;
    // Each switch changes only when given (null: as it is).
    const { rows } = change.notifyOffline === undefined && change.notifyTips === undefined && change.notifyReferrals === undefined && change.notifyCreditsLow === undefined && change.preferredLocale === undefined
      ? await this.config.db.query(`select ${columns} from users where id = $1`, [user, TERMS_VERSION])
      : await this.config.db.query(`update users set notify_offline = coalesce($3, notify_offline), notify_tips = coalesce($4, notify_tips), notify_referrals = coalesce($5, notify_referrals), preferred_locale = coalesce($6, preferred_locale), notify_credits_low = coalesce($7, notify_credits_low), updated_at = now() where id = $1 returning ${columns}`,
        [user, TERMS_VERSION, change.notifyOffline ?? null, change.notifyTips ?? null, change.notifyReferrals ?? null, change.preferredLocale ?? null, change.notifyCreditsLow ?? null]);
    const email = emailOf(rows[0]);
    return {
      email: email?.address ?? null, emailSource: email?.source ?? null, notifyOffline: rows[0]?.notify_offline ?? true, notifyTips: rows[0]?.notify_tips ?? true, notifyReferrals: rows[0]?.notify_referrals ?? true, notifyCreditsLow: rows[0]?.notify_credits_low ?? false, preferredLocale: rows[0]?.preferred_locale ?? null, termsAgreed: rows[0]?.terms_agreed ?? false,
      termsChanged: !rows[0]?.terms_agreed && !!rows[0]?.terms_earlier,
      communityCard: rows[0] ? communityCardOf(user, rows[0].first_live, rows[0].community_closed) : null,
      announcements: announcementsOf(rows[0], Date.now(), { plansLive: this.config.credits?.isMonthlyCovered?.(user) === true }).filter(id => id !== CREATOR_ANNOUNCEMENT || this.config.creators?.covered(user)),
      ...(this.config.creators?.covered(user) && rows[0]?.creator ? { creator: rows[0].creator } : {}),
    };
  }

  /** Whether `user` agreed to the Terms and Privacy Policy as they are now (src/api/terms.ts). */
  termsAgreed(user: string): Promise<boolean> { return termsAgreed(this.config.db, user); }

  /** Record that `user` agreed to the Terms and Privacy Policy as they are now, and where (src/api/terms.ts). */
  async agreeToTerms(user: string, via: TermsVia): Promise<void> { await agreeToTerms(this.config.db, user, via); }

  async logout(request: Request) {
    const id = this.sessionId(request);
    if (id) await this.config.db.query("delete from sessions where id = $1", [id]);
    return this.cookie("", 0);
  }

  /** A named invite checks today's Discord username. Discord unavailable: keep the stored one and allow the join. */
  async refreshUsername(session: Session): Promise<void> {
    let me: DiscordMe;
    try {
      me = await this.discord<DiscordMe>(await this.accessToken(session), "/users/@me", { actor: session.user.id });
      if (me.id !== session.user.id || typeof me.username !== "string" || !me.username) throw new Error("invalid_discord_user");
    } catch (error) {
      console.error(JSON.stringify({ type: "bot_invite_username_refresh_failed", person: session.user.id, error: (error as Error).name, ...(error instanceof ApiError ? { code: error.code } : {}) }));
      return;
    }
    // A database failure must still fail the request: don't accept a known-stale username after a successful lookup.
    await this.config.db.query("update users set username = $2 where id = $1", [session.user.id, me.username]);
  }

  /** The session's Discord access token, refreshed when it is about to expire. */
  async accessToken(session: Session): Promise<string> {
    const pending = this.refreshing.get(session.id);
    if (pending) return pending;
    const asked = this.sessionAccessToken(session);
    this.refreshing.set(session.id, asked);
    try { return await asked; }
    finally { if (this.refreshing.get(session.id) === asked) this.refreshing.delete(session.id); }
  }

  private async sessionAccessToken(session: Session): Promise<string> {
    const { rows } = await this.config.db.query("select discord_tokens from sessions where id = $1", [session.id]);
    if (!rows[0]) throw new ApiError(401, "unauthenticated", "Sign in again");
    if (rows[0].discord_tokens === null) {
      // A Discord account can have an empty session after Discord refused its token.
      throw new ApiError(403, "discord_required", isSnowflake(session.user.id) ? "Sign in with Discord again to see your servers."
        : "This account signed in with a password: sign in with Discord to use your Discord servers");
    }
    let sealed: string = rows[0].discord_tokens;
    let tokens = this.decrypt(sealed);
    if (tokens.expiresAt - Date.now() < 60_000) {
      if (!tokens.refresh) throw new ApiError(401, "unauthenticated", "Sign in again");
      const client = refreshClient(this.config, this.config.legacyClient, tokens.clientId);
      if (!client) throw new ApiError(401, "unauthenticated", "Sign in again");
      tokens = await this.token({ grant_type: "refresh_token", refresh_token: tokens.refresh }, client, { who: "web-refresh", actor: session.user.id });
      sealed = this.encrypt(tokens);
      await this.config.db.query("update sessions set discord_tokens = $2 where id = $1", [session.id, sealed]);
    }
    const key = sha256(tokens.access);
    this.tokenSessions.set(key, { id: session.id, version: sha256(sealed) });
    if (this.tokenSessions.size > 10_000) this.tokenSessions.delete(this.tokenSessions.keys().next().value!);
    return tokens.access;
  }

  /**
   * GET a Discord API path as the user. A user's routes have tight limits (/users/@me/guilds: about one call a second),
   * so the same call asked again while one is under way (two tabs, a page and its retry) shares that one's answer; a
   * short wait (up to 3 s) is waited out once, and a longer one comes back as 429 with its Retry-After. Discord failing
   * (a 5xx, no answer) is a 503 to ask again shortly; any other answer a 502. Each failure is logged as
   * `discord_user_failed`, with Discord's status, error code, message and wait, never the token.
   */
  async discord<T>(accessToken: string, path: string, options: DiscordReadOptions = {}): Promise<T> {
    const key = `${accessToken}\n${path}`;
    const pending = this.asking.get(key);
    if (pending) return await pending as T;
    const asked = this.askDiscord<T>(accessToken, path, options);
    this.asking.set(key, asked);
    try { return await asked; }
    finally { if (this.asking.get(key) === asked) this.asking.delete(key); }
  }

  private async askDiscord<T>(accessToken: string, path: string, options: DiscordReadOptions, attempt = 1): Promise<T> {
    const started = Date.now(), route = `GET ${path}`;
    const failed = (status: number | null, answer: { code?: unknown; message?: unknown; retry_after?: unknown; global?: unknown } | null, extra: Record<string, unknown> = {}) => {
      const log = status === 429 ? console.warn : console.error;
      log(JSON.stringify({
        type: "discord_user_failed", path, attempt, ms: Date.now() - started, status, ...(options.actor ? { person: options.actor } : {}),
        code: typeof answer?.code === "number" ? answer.code : null, message: typeof answer?.message === "string" ? clip(answer.message, 120) : null,
        ...(answer?.retry_after !== undefined ? { retryAfter: Number(answer.retry_after) } : {}), ...(answer?.global === true ? { global: true } : {}), ...extra,
      }));
    };
    let response: Response;
    try {
      // Through the guard as `user-tokens` (invalid-requests.ts guardedFetch): one person's dead token is held at their
      // CLASS_ACTOR_MAX, and the class at its CLASS_INVALID_MAX, below the node's soft line, so the bots go on. A read
      // just issued counts for its exchange's class instead.
      const guard = options.issued ? { who: options.issued.who, actor: options.issued.actor, route, issued: true }
        : { who: "user-tokens" as const, route, actor: options.actor };
      response = await guardedFetch(guard, `${this.apiBase}${path}`,
        { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      failed(null, null, { error: (error as Error).name, ...(error instanceof DiscordHeldError ? { held: true } : {}) });
      throw new ApiError(503, "discord_unavailable", "Couldn't reach Discord; try again", undefined, DISCORD_RETRY_AFTER_S);
    }
    const scope = response.headers.get("x-ratelimit-scope");
    if (response.ok) return await response.json() as T;
    // Discord's JSON error (code, message; a 429's retry_after and global), or null when it isn't JSON (a proxy's page).
    const answer = await response.json().catch(() => null) as { code?: unknown; message?: unknown; retry_after?: unknown; global?: unknown } | null;
    failed(response.status, answer, { ...(scope ? { scope } : {}), ...(answer === null ? { json: false } : {}) });
    if (response.status === 401) {
      const key = sha256(accessToken), session = this.tokenSessions.get(key);
      if (session) {
        try {
          // A late 401 for the old token must leave a concurrent refresh in place.
          const dropped = await this.config.db.query(`update sessions set discord_tokens = null where id = $1
            and encode(sha256(convert_to(discord_tokens, 'UTF8')), 'hex') = $2`, [session.id, session.version]);
          if (this.tokenSessions.get(key) === session) this.tokenSessions.delete(key);
          if (dropped.rowCount) console.log(JSON.stringify({ type: "discord_tokens_dropped" }));
        } catch { console.error(JSON.stringify({ type: "discord_tokens_drop_failed" })); }
      }
      throw new DiscordAnswerError(401, "unauthenticated", "Discord no longer accepts this sign-in: sign in again", { status: 401 });
    }
    if (response.status === 429) {
      const wait = Math.max(0, Number(answer?.retry_after ?? response.headers.get("retry-after") ?? 1) * 1000) || 1000;
      if (attempt === 1 && wait <= 3000 && !options.issued) {
        await new Promise(resolve => setTimeout(resolve, wait));
        return this.askDiscord<T>(accessToken, path, options, attempt + 1);
      }
      const seconds = Math.max(1, Math.ceil(wait / 1000));
      throw new DiscordAnswerError(429, "rate_limited", `Discord is rate limiting this; try again in ${seconds} s`, { status: 429 }, seconds);
    }
    if (response.status >= 500) throw new DiscordAnswerError(503, "discord_unavailable", "Discord is having trouble right now; try again", { status: response.status }, DISCORD_RETRY_AFTER_S);
    throw new DiscordAnswerError(502, "discord_error", `Discord answered ${response.status}`, { status: response.status });
  }
}

/**
 * A path of this app (`/bots/b1/add?request=x`), or null: never another origin, nor `//host`. Up to 6,000 characters:
 * an OAuth authorization request (/oauth/authorize?…, src/api/oauth.ts) carries a long client id.
 */
export function localPath(path: string | null | undefined): string | null {
  return typeof path === "string" && /^\/(?![/\\])[^\s]{0,6000}$/.test(path) ? path : null;
}
