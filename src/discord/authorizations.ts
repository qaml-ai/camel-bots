/**
 * People's authorizations of a bot's own Discord app, so the bot can add them to its servers (the manifest's
 * `joinServers`; ctx.discord.authorizeLink and addToServer in host.ts; docs/guides.md "Adding people to servers").
 *
 * - **The link** (`link`): Discord's OAuth2 screen for the bot's own app, asking for `identify` and `guilds.join`, with
 *   camel's install redirect (the one an own app's one-screen install already has: no new portal step) and a signed
 *   state (`AuthorizeClaim`, through the web's seal: it can't be changed, and expires in AUTHORIZE_MS). It needs the
 *   app's client secret and that redirect; never the shared app's (camelBot never pulls people into servers).
 * - **The callback** (`complete`, from the install callback in src/api/api.ts when the state is one of these): the code
 *   is exchanged with the app's client secret, the person read with the token (`/users/@me`), and their access and
 *   refresh tokens kept, sealed by the vault per bot and person (bot_authorizations, migrations/126). Bot code never
 *   sees a token: addToServer is the host's, which asks `accessToken`.
 * - **Use** (`accessToken`): refreshed when it is about to expire; a refresh Discord refuses (they revoked it, or the app
 *   lost it) deletes it, and the bot is told they must authorize again. `used_at` moves on each use.
 * - **Deleting**: with the bot or its app (foreign keys); one whose bot moved to another app at its next use or sweep;
 *   unused for UNUSED_DAYS by `sweep` (revoked on Discord first, best effort); and `forget`.
 * - **The guard** on Discord's refused requests (invalid-requests.ts guardedFetch): the calls here count as
 *   `bot-authorizations`, a link's callback by the network it came from (a link's state can be replayed while it
 *   lasts) with its refusals the bot's too, addToServer's refreshes by bot; and the sweep's revokes as
 *   `authorization-revokes`, so stale ones can't hold the others. A bot whose app's secret was reset is held alone,
 *   never the node's bots; held, a call fails as Discord not answering does.
 */

import type { Db } from "../db.ts";
import type { Snowflake } from "../types.ts";
import type { RawUser } from "./api.ts";
import { guardedFetch } from "./invalid-requests.ts";
import type { TokenVault } from "./vault.ts";
import { deleteBatched } from "../storage/batched-delete.ts";

/** What Discord's screen asks for: who they are, and leave to add them to servers. */
export const AUTHORIZE_SCOPES = ["identify", "guilds.join"] as const;
/** How long an authorize link works. */
export const AUTHORIZE_MS = 30 * 60_000;
/** Authorizations unused this long are deleted (and revoked). */
export const UNUSED_DAYS = 30;
/** Refreshed when it expires within this. */
const REFRESH_EARLY_MS = 5 * 60_000;
/** The most of `data` a link carries back. */
export const AUTHORIZE_DATA_MAX = 100;

/**
 * An authorize link's state, signed: k "authz" (never an install's), b the bot, a its app, e when it expires, n a
 * nonce (the event's key), d the bot's data.
 */
export interface AuthorizeClaim { k: "authz"; b: string; a: Snowflake; e: number; n: string; d?: string }

/** Something the person or the bot is told in words. */
export class AuthorizationError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "AuthorizationError";
    this.code = code;
  }
}

export interface BotAuthorizationsOptions {
  db: Db;
  vault: TokenVault;
  /** The app's client secret (DiscordApps.clientSecret) and whether its OAuth2 redirects have `redirectUri`. */
  apps: { clientSecret(app: Snowflake): Promise<string | null>; hasRedirect(app: Snowflake, uri: string): Promise<boolean> };
  /** The web's seal (src/api/auth.ts): a state nobody can change. */
  sign(value: string): string;
  /** camel's install redirect, `<public url>/auth/install/callback`. */
  redirectUri: string;
  apiBase?: string;
}

interface TokenAnswer { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string }

/** What a sealed token is sealed under: its bot's and person's, so one never opens as another's. */
const sealedAs = (app: Snowflake, bot: string, user: Snowflake) => `${app}:authorization:${bot}:${user}`;

export class BotAuthorizations {
  readonly #options: BotAuthorizationsOptions;
  readonly #api: string;

  constructor(options: BotAuthorizationsOptions) {
    this.#options = options;
    this.#api = (options.apiBase ?? "https://discord.com/api/v10").replace(/\/$/, "");
  }

  /** The link to Discord's screen for the bot's own app. Throws AuthorizationError when the app can't take one yet. */
  async link(bot: string, app: Snowflake, data?: string): Promise<string> {
    if (data !== undefined && (typeof data !== "string" || data.length > AUTHORIZE_DATA_MAX)) throw new AuthorizationError(`data must be a string of at most ${AUTHORIZE_DATA_MAX} characters`, "invalid_data");
    if (!(await this.#options.apps.clientSecret(app))) {
      throw new AuthorizationError("its app has no client secret in camel bots yet: its owner adds it in the bot's Settings (camel-builder: request_client_secret)", "needs_client_secret");
    }
    if (!(await this.#options.apps.hasRedirect(app, this.#options.redirectUri))) {
      throw new AuthorizationError(`its app's OAuth2 Redirects lack ${this.#options.redirectUri}: its owner adds it on the app's OAuth2 page in Discord's developer portal (https://discord.com/developers/applications/${app}/oauth2)`, "needs_redirect");
    }
    const claim: AuthorizeClaim = { k: "authz", b: bot, a: app, e: Date.now() + AUTHORIZE_MS, n: crypto.randomUUID(), ...(data ? { d: data } : {}) };
    const url = new URL("https://discord.com/oauth2/authorize");
    url.search = new URLSearchParams({
      client_id: app, response_type: "code", redirect_uri: this.#options.redirectUri, scope: AUTHORIZE_SCOPES.join(" "), prompt: "consent",
      state: this.#options.sign(Buffer.from(JSON.stringify(claim)).toString("base64url")),
    }).toString();
    return url.toString();
  }

  /**
   * Discord's screen came back with `code` for `claim` (checked and unexpired by the caller): exchange it, read who
   * they are, and keep their tokens. The bot must still run under that app and ask for `joinServers`. `network`: the
   * client's (clientNetwork), for the guard.
   */
  async complete(claim: AuthorizeClaim, code: string, network?: string): Promise<{ user: RawUser; scopes: string[] }> {
    const { rows: [bot] } = await this.#options.db.query<{ app: string | null; join: boolean | null }>(
      "select app, (manifest->>'joinServers')::boolean as join from discord_bots where bot = $1", [claim.b]);
    if (!bot || bot.app !== claim.a || bot.join !== true) throw new AuthorizationError("This bot doesn't add people to servers any more.", "bot_changed");
    const guard = { who: "bot-authorizations", actor: network ?? null, target: claim.b } as const;
    const answer = await this.#token(guard, claim.a, { grant_type: "authorization_code", code, redirect_uri: this.#options.redirectUri });
    const scopes = (answer.scope ?? "").split(" ").filter(Boolean);
    if (!answer.access_token || !scopes.includes("guilds.join")) throw new AuthorizationError("Discord didn't give the bot leave to add you to servers. Try the link again and allow it.", "scope_missing");
    // Without `identify`, the read of who they are below is refused on demand (invalid-requests.ts lacksScope).
    if (!scopes.includes("identify")) throw new AuthorizationError("Discord didn't say who you are. Try the link again and allow it.", "scope_missing");
    // The bot is no target here: a refusal of a token just issued isn't its app's secret.
    const me = await guardedFetch({ who: guard.who, actor: guard.actor, route: "GET /users/@me", issued: true }, `${this.#api}/users/@me`,
      { headers: { authorization: `Bearer ${answer.access_token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
    const user = me?.ok ? await me.json() as RawUser : null;
    if (!user?.id) throw new AuthorizationError("Discord didn't say who you are. Try the link again.", "identify_failed");
    await this.#store(claim.b, claim.a, user.id, answer, scopes);
    return { user, scopes };
  }

  /**
   * A token that adds `user` to a server for `bot` under `app`, or null when they haven't authorized it (or no longer:
   * revoked, expired past refreshing, or authorized under another app). Never give it to bot code.
   */
  async accessToken(bot: string, app: Snowflake, user: Snowflake): Promise<string | null> {
    const { rows: [row] } = await this.#options.db.query<{ app: string; access_token: string; refresh_token: string | null; expires_at: Date }>(
      `select app, access_token, refresh_token, expires_at from bot_authorizations where bot = $1 and "user" = $2`, [bot, user]);
    if (!row) return null;
    if (row.app !== app) {
      await this.forget(bot, user);
      return null;
    }
    const context = sealedAs(app, bot, user);
    if (row.expires_at.getTime() - REFRESH_EARLY_MS > Date.now()) {
      await this.#options.db.query(`update bot_authorizations set used_at = now() where bot = $1 and "user" = $2`, [bot, user]);
      return this.#options.vault.open(context, row.access_token);
    }
    if (!row.refresh_token) {
      await this.forget(bot, user);
      return null;
    }
    let answer: TokenAnswer;
    try {
      answer = await this.#token({ who: "bot-authorizations", actor: bot }, app, { grant_type: "refresh_token", refresh_token: await this.#options.vault.open(context, row.refresh_token) });
    } catch (error) {
      // Revoked, or gone: they authorize again. Anything else (Discord down, a secret reset) leaves it for later.
      if (error instanceof AuthorizationError && error.code === "invalid_grant") {
        await this.forget(bot, user);
        return null;
      }
      throw error;
    }
    if (!answer.access_token) throw new AuthorizationError("Discord didn't refresh the authorization", "refresh_failed");
    await this.#store(bot, app, user, answer, (answer.scope ?? AUTHORIZE_SCOPES.join(" ")).split(" ").filter(Boolean));
    return answer.access_token;
  }

  /** Delete one (Discord refused its token: they revoked it). */
  async forget(bot: string, user: Snowflake): Promise<void> {
    await this.#options.db.query(`delete from bot_authorizations where bot = $1 and "user" = $2`, [bot, user]);
  }

  /**
   * Delete the authorizations unused for UNUSED_DAYS (revoked on Discord first, best effort), and those whose bot runs
   * under another app now (or none). Returns how many went.
   */
  async sweep(): Promise<number> {
    const moved = await deleteBatched(this.#options.db, "bot_authorizations",
      "exists (select 1 from discord_bots d where d.bot = s.bot and d.app is distinct from s.app)");
    const { rows } = await this.#options.db.query<{ bot: string; user: string; app: string; access_token: string }>(
      `select bot, "user", app, access_token from bot_authorizations where used_at < now() - make_interval(days => $1) limit 500`, [UNUSED_DAYS]);
    for (const row of rows) {
      await this.#revoke(row.bot, row.app, await this.#options.vault.open(sealedAs(row.app, row.bot, row.user), row.access_token)).catch(() => {});
      await this.forget(row.bot, row.user);
    }
    return moved + rows.length;
  }

  async #store(bot: string, app: Snowflake, user: Snowflake, answer: TokenAnswer, scopes: string[]): Promise<void> {
    const context = sealedAs(app, bot, user);
    const access = await this.#options.vault.seal(context, answer.access_token!);
    const refresh = answer.refresh_token ? await this.#options.vault.seal(context, answer.refresh_token) : null;
    const seconds = typeof answer.expires_in === "number" && answer.expires_in > 0 ? answer.expires_in : 3600;
    await this.#options.db.query(`
      insert into bot_authorizations (bot, app, "user", scopes, access_token, refresh_token, expires_at) values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))
      on conflict (bot, "user") do update set app = excluded.app, scopes = excluded.scopes, access_token = excluded.access_token,
        refresh_token = coalesce(excluded.refresh_token, bot_authorizations.refresh_token), expires_at = excluded.expires_at, used_at = now()`,
      [bot, app, user, scopes, access, refresh, seconds]);
  }

  /** POST /oauth2/token with the app's client secret, as `guard` says. A refusal throws AuthorizationError with Discord's error code. */
  async #token(guard: { who: "bot-authorizations"; actor: string | null; target?: string }, app: Snowflake, form: Record<string, string>): Promise<TokenAnswer> {
    const secret = await this.#options.apps.clientSecret(app);
    if (!secret) throw new AuthorizationError("The bot's app has no client secret in camel bots any more: its owner adds it again in the bot's Settings.", "needs_client_secret");
    const response = await guardedFetch({ ...guard, route: "POST /oauth2/token" }, `${this.#api}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${app}:${secret}`).toString("base64")}` },
      body: new URLSearchParams(form), signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!response) throw new AuthorizationError("Couldn't reach Discord. Try again in a moment.", "discord");
    const body = await response.json().catch(() => ({})) as TokenAnswer & { error?: string };
    if (!response.ok) {
      const code = typeof body.error === "string" ? body.error : `status_${response.status}`;
      throw new AuthorizationError(code === "invalid_grant" ? "That authorization is no longer valid. Try the link again." : `Discord refused it (${code}). Try again in a moment.`, code);
    }
    return body;
  }

  async #revoke(bot: string, app: Snowflake, token: string): Promise<void> {
    const secret = await this.#options.apps.clientSecret(app);
    if (!secret) return;
    await guardedFetch({ who: "authorization-revokes", route: "POST /oauth2/token/revoke", actor: bot }, `${this.#api}/oauth2/token/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${app}:${secret}`).toString("base64")}` },
      body: new URLSearchParams({ token, token_type_hint: "access_token" }), signal: AbortSignal.timeout(10_000),
    });
  }
}
