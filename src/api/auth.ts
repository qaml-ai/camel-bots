import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db.ts";
import { ApiError, cookies } from "./http.ts";
import { checkPassword } from "./passwords.ts";
import { recordActiveDay } from "../ops/activity.ts";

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
  db: Db;
  /** Where browsers reach the app: the OAuth redirect and the Origin check are built from it. */
  publicUrl: string;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  /** Discord's site (the authorize page) and API; tests point both at fakes. */
  oauthBase?: string;
  apiBase?: string;
}

export interface User { id: string; name: string; avatarUrl: string | null }
export interface Session { id: string; user: User }
type Tokens = { access: string; refresh: string | null; expiresAt: number };

export const SESSION_COOKIE = "camel_session";
const SESSION_MS = 30 * 24 * 3600_000;
const STATE_MS = 10 * 60_000;

const base64url = (bytes: Buffer) => bytes.toString("base64url");

export class Auth {
  private readonly config: AuthConfig;
  private readonly key: Buffer;
  private readonly apiBase: string;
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
  seal(value: string) { return `${value}.${this.sign(value)}`; }
  unseal(sealed: string | undefined): string | null {
    if (!sealed) return null;
    const at = sealed.lastIndexOf(".");
    if (at <= 0) return null;
    const value = sealed.slice(0, at), given = Buffer.from(sealed.slice(at + 1)), expected = Buffer.from(this.sign(value));
    return given.length === expected.length && timingSafeEqual(given, expected) ? value : null;
  }

  private encrypt(tokens: Tokens) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(tokens)), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map(part => part.toString("base64")).join(".");
  }

  private decrypt(sealed: string): Tokens {
    const [iv, tag, data] = sealed.split(".").map(part => Buffer.from(part, "base64"));
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8"));
  }

  /**
   * GET /auth/discord: where to send the browser, with a new state and PKCE challenge. `next`: a path of this app to go
   * back to once signed in (anything else is dropped). `from`: a link's new bot's idea and its source (ideas.ts), kept
   * with the sign-in until it finishes; the source becomes the account's `signup_ref` when the sign-in makes it.
   */
  async start(next?: string, from?: { prompt: string | null; ref: string | null }): Promise<string> {
    const state = base64url(randomBytes(24)), verifier = base64url(randomBytes(48));
    await this.config.db.query("delete from oauth_states where created_at < now() - make_interval(secs => $1)", [STATE_MS / 1000]);
    await this.config.db.query("insert into oauth_states (state, verifier, next, idea_prompt, idea_ref) values ($1, $2, $3, $4, $5)",
      [state, verifier, localPath(next), from?.prompt ?? null, from?.ref ?? null]);
    const url = new URL("/oauth2/authorize", this.config.oauthBase ?? "https://discord.com");
    url.search = new URLSearchParams({
      client_id: this.config.clientId, response_type: "code", redirect_uri: this.redirectUri, scope: "identify guilds email", state,
      code_challenge: base64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
    }).toString();
    return url.toString();
  }

  private async token(params: Record<string, string>): Promise<Tokens> {
    const response = await fetch(`${this.apiBase}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.config.clientId, client_secret: this.config.clientSecret, ...params }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new ApiError(401, "discord_refused", `Discord refused the sign-in (${response.status})`);
    const token = await response.json() as { access_token: string; refresh_token?: string; expires_in?: number };
    return { access: token.access_token, refresh: token.refresh_token ?? null, expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000 };
  }

  /** GET /auth/discord/callback: the session cookie for the user who signed in. */
  async finish(url: URL): Promise<{ cookie: string; user: User; next: string | null; idea: { prompt: string; ref: string | null } | null }> {
    const state = url.searchParams.get("state"), code = url.searchParams.get("code");
    if (url.searchParams.get("error")) throw new ApiError(400, "signin_cancelled", "The sign-in was cancelled");
    if (!state || !code) throw new ApiError(400, "invalid_callback", "The sign-in callback is missing its code or state");
    const { rows } = await this.config.db.query(
      "delete from oauth_states where state = $1 and created_at > now() - make_interval(secs => $2) returning verifier, next, idea_prompt, idea_ref", [state, STATE_MS / 1000]);
    if (!rows[0]) throw new ApiError(400, "signin_expired", "This sign-in expired. Start again.");
    const tokens = await this.token({ grant_type: "authorization_code", code, redirect_uri: this.redirectUri, code_verifier: rows[0].verifier });
    const me = await this.discord<{ id: string; username: string; global_name?: string | null; avatar?: string | null; email?: string | null; verified?: boolean }>(tokens.access, "/users/@me");
    const user: User = {
      id: me.id, name: me.global_name || me.username,
      avatarUrl: me.avatar ? `https://cdn.discordapp.com/avatars/${me.id}/${me.avatar}.png` : null,
    };
    // signup_ref only on the account's first sign-in: an existing account keeps its own. The email only when Discord
    // says it's verified, and only to tell them their bot went offline (src/ops/owner-notices.ts); a sign-in without the
    // email scope keeps the one there.
    const email = "email" in me ? (me.verified && me.email ? me.email : null) : undefined;
    await this.config.db.query(`
      insert into users (id, name, avatar_url, signup_ref, email) values ($1, $2, $3, $4, $5)
      on conflict (id) do update set name = excluded.name, avatar_url = excluded.avatar_url, updated_at = now(),
        email = case when $6 then excluded.email else users.email end`, [user.id, user.name, user.avatarUrl, rows[0].idea_ref ?? null, email ?? null, email !== undefined]);
    const id = base64url(randomBytes(32));
    await this.config.db.query("insert into sessions (id, user_id, discord_tokens, expires_at) values ($1, $2, $3, now() + make_interval(secs => $4))",
      [id, user.id, this.encrypt(tokens), SESSION_MS / 1000]);
    return {
      cookie: this.cookie(this.seal(id), SESSION_MS / 1000), user, next: localPath(rows[0].next),
      idea: rows[0].idea_prompt ? { prompt: rows[0].idea_prompt, ref: rows[0].idea_ref } : null,
    };
  }

  /**
   * Sign in with an email and password (src/api/passwords.ts: accounts an operator made, such as the app reviewers'):
   * a session like Discord's, but with no Discord tokens, so what reads the person's Discord servers asks them to sign
   * in with Discord.
   */
  async passwordSession(ip: string, email: unknown, password: unknown): Promise<{ cookie: string; user: string } | { error: string; limited?: boolean }> {
    const checked = await checkPassword(this.config.db, ip, email, password);
    if ("error" in checked) return checked;
    const id = base64url(randomBytes(32));
    await this.config.db.query("insert into sessions (id, user_id, discord_tokens, expires_at) values ($1, $2, null, now() + make_interval(secs => $3))", [id, checked.user, SESSION_MS / 1000]);
    return { cookie: this.cookie(this.seal(id), SESSION_MS / 1000), user: checked.user };
  }

  cookie(value: string, maxAgeSeconds: number) {
    return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
  }

  /** The signed-in session, or null. */
  async session(request: Request): Promise<Session | null> {
    const id = this.unseal(cookies(request)[SESSION_COOKIE]);
    if (!id) return null;
    // And when the user was last seen (users.last_seen_at, for operations): at most every 5 minutes, and at a new UTC
    // day's first request (lastSeenDue). Each time, that write's UTC day is one of their active days (user_days),
    // written after, never waited for.
    const { rows } = await this.config.db.query(`
      with signed as (select u.id, u.name, u.avatar_url from sessions s join users u on u.id = s.user_id where s.id = $1 and s.expires_at > now()),
      seen as (
        update users set last_seen_at = now() where id = (select id from signed) and ${lastSeenDue("last_seen_at", "now()")}
        returning to_char((last_seen_at at time zone 'utc')::date, 'YYYY-MM-DD') as day
      )
      select signed.*, (select day from seen) as seen_day from signed`, [id]);
    if (rows[0]?.seen_day) void recordActiveDay(this.config.db, rows[0].id, rows[0].seen_day);
    return rows[0] ? { id, user: { id: rows[0].id, name: rows[0].name, avatarUrl: rows[0].avatar_url } } : null;
  }

  /**
   * What /api/me adds to the user: the verified email Discord gave (or null), and whether they're told when a bot of
   * theirs goes offline (src/ops/owner-notices.ts). `notifyOffline` changes it first.
   */
  async account(user: string, change: { notifyOffline?: boolean } = {}): Promise<{ email: string | null; notifyOffline: boolean }> {
    const { rows } = change.notifyOffline === undefined
      ? await this.config.db.query("select email, notify_offline from users where id = $1", [user])
      : await this.config.db.query("update users set notify_offline = $2, updated_at = now() where id = $1 returning email, notify_offline", [user, change.notifyOffline]);
    return { email: rows[0]?.email ?? null, notifyOffline: rows[0]?.notify_offline ?? true };
  }

  async logout(request: Request) {
    const id = this.unseal(cookies(request)[SESSION_COOKIE]);
    if (id) await this.config.db.query("delete from sessions where id = $1", [id]);
    return this.cookie("", 0);
  }

  /** The session's Discord access token, refreshed when it is about to expire. */
  async accessToken(session: Session): Promise<string> {
    const { rows } = await this.config.db.query("select discord_tokens from sessions where id = $1", [session.id]);
    if (!rows[0]) throw new ApiError(401, "unauthenticated", "Sign in again");
    if (rows[0].discord_tokens === null) throw new ApiError(403, "discord_required", "This account signed in with a password: sign in with Discord to use your Discord servers");
    let tokens = this.decrypt(rows[0].discord_tokens);
    if (tokens.expiresAt - Date.now() < 60_000) {
      if (!tokens.refresh) throw new ApiError(401, "unauthenticated", "Sign in again");
      tokens = await this.token({ grant_type: "refresh_token", refresh_token: tokens.refresh });
      await this.config.db.query("update sessions set discord_tokens = $2 where id = $1", [session.id, this.encrypt(tokens)]);
    }
    return tokens.access;
  }

  /**
   * GET a Discord API path as the user. A user's routes have tight limits (/users/@me/guilds: about one call a second),
   * so a short wait is waited out once, and a longer one comes back as 429.
   */
  async discord<T>(accessToken: string, path: string, retries = 1): Promise<T> {
    let response: Response;
    try { response = await fetch(`${this.apiBase}${path}`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10_000) }); }
    catch { throw new ApiError(503, "discord_unavailable", "Couldn't reach Discord; try again"); }
    if (response.status === 401) throw new ApiError(401, "unauthenticated", "Discord no longer accepts this sign-in: sign in again");
    if (response.status === 429) {
      const body = await response.json().catch(() => null) as { retry_after?: number } | null;
      const wait = Math.max(0, Number(body?.retry_after ?? response.headers.get("retry-after") ?? 1) * 1000);
      if (retries > 0 && wait <= 3000) {
        await new Promise(resolve => setTimeout(resolve, wait));
        return this.discord<T>(accessToken, path, retries - 1);
      }
      throw new ApiError(429, "rate_limited", `Discord is rate limiting this; try again in ${Math.max(1, Math.ceil(wait / 1000))} s`);
    }
    if (!response.ok) throw new ApiError(502, "discord_error", `Discord answered ${response.status}`);
    return await response.json() as T;
  }
}

/**
 * A path of this app (`/bots/b1/add?request=x`), or null: never another origin, nor `//host`. Up to 6,000 characters:
 * an OAuth authorization request (/oauth/authorize?…, src/api/oauth.ts) carries a long client id.
 */
export function localPath(path: string | null | undefined): string | null {
  return typeof path === "string" && /^\/(?![/\\])[^\s]{0,6000}$/.test(path) ? path : null;
}
