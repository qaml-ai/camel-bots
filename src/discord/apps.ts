import type { TierGates } from "../app/tier-gates.ts";
/**
 * Bring-your-own Discord apps: a user makes an application in Discord's developer portal (we can't: it needs a
 * CAPTCHA), pastes its bot token, and one of their bots then runs under it with its own name, avatar, description,
 * top-level slash commands and presence, instead of as a personality of the shared camel app.
 *
 * Connecting checks the token with Discord (the bot user, the application, its owner or team, its intents), seals the
 * token (vault.ts), and points the application's Interactions Endpoint URL at `/interactions/<application id>` (Discord
 * PINGs it right then, so the row, with its public key, exists first). A new token bumps the generation; a 401 at
 * runtime marks that generation `needs_token`, and the owner pastes a new one.
 *
 * An app deleted in the developer portal looks the same from its token (Discord refuses it: 401), so `checkGone` asks
 * Discord's public application lookup too: Unknown Application (10002) there, with the token refused, marks it
 * `deleted`. It then doesn't count toward the owner's MAX_APPS_PER_OWNER, and its owner removes it (`remove`).
 *
 * `client(app)` hands out the app's REST client, one per app and token generation, so each token keeps its own rate
 * limits. The row is read on every call: a replaced or revoked token is never used once the row says so.
 */

import { AppDmStops } from "./dm-stops.ts";
import type { Db, Sql } from "../db.ts";
import { transaction } from "../db.ts";
import type { Snowflake } from "../types.ts";
import { CommandType, EDGE_INTENTS, Intents, isSnowflake, type RawApplicationCommand } from "./api.ts";
import { DiscordApiError, DiscordRest, DiscordTimeoutError, RateLimitedError } from "./rest.ts";
import { guardedFetch } from "./invalid-requests.ts";
import { ACTIVITY_TYPES, PRESENCE_STATUSES, type ActivityType, type Presence, type PresenceStatus } from "./gateway.ts";
import { BOT_PERMISSIONS, grantUrl } from "./install.ts";
import { newNameRefusal } from "../shared/known-names.ts";
import { aboutMeFits, aboutMeForDiscord, aboutMeTooLong, LEGACY_MADE_WITH_LINES, MADE_WITH_LINE, ownAboutMe, type MadeWithOptions } from "../shared/made-with.ts";
import { LINE_OFF_SQL } from "./made-with-off.ts";
import type { TokenVault } from "./vault.ts";
import { opsEvent } from "../ops/events.ts";
import { limitHit } from "../ops/limit-hits.ts";

/** Application flags (https://discord.com/developers/docs/resources/application#application-object-application-flags). */
export const AppFlags = {
  /** The Presence intent, granted by Discord's review; `_LIMITED`, switched on in the portal before that review applies. */
  GATEWAY_PRESENCE: 1 << 12,
  GATEWAY_PRESENCE_LIMITED: 1 << 13,
  /**
   * The Server Members intent once Discord's privileged-intent review grants it; `_LIMITED`, switched on by the app
   * itself (the portal's switch) before that review applies. The review is by the users an app reaches, not its servers
   * (https://discord.com/developers/docs/gateway/getting-started-with-privileged-intent-review).
   */
  GATEWAY_GUILD_MEMBERS: 1 << 14,
  GATEWAY_GUILD_MEMBERS_LIMITED: 1 << 15,
  GATEWAY_MESSAGE_CONTENT: 1 << 18,
  /** The same intent, switched on by the app before Discord's review applies; the only kind the API switches on. */
  GATEWAY_MESSAGE_CONTENT_LIMITED: 1 << 19,
} as const;

export const MAX_APPS_PER_OWNER = 25;
export const lockAppOwner = (sql: Sql, owner: string) =>
  sql.query("select pg_advisory_xact_lock(hashtext('camel-bots-apps:' || $1))", [owner]);
/** Discord's limit for avatars and banners is larger; ours keeps a request under the server's 1 MB body limit. */
export const MAX_IMAGE_BYTES = 700 * 1024;
/** Discord's custom status text limit, kept for every activity's text. */
export const MAX_ACTIVITY = 128;
/** The longest streaming link taken. */
export const MAX_ACTIVITY_URL = 512;

/** A profile change: what Discord shows for the bot (its user) and its application. `null` removes an image. */
export interface AppProfileInput {
  /** The bot user's username: 2-32 characters. Discord allows changing it about twice an hour. */
  name?: string;
  /** A data URI (checkImage), or null. */
  avatar?: string | null;
  banner?: string | null;
  /**
   * The application's description ("About me"), as its owner writes it: up to ABOUT_ME_MAX.ownApp (360) characters,
   * Discord's 400 less the made-with line Camel adds at its end (made-with.ts).
   */
  description?: string;
  /** Its activity's text on Discord (a custom status unless `activityType` says otherwise), or null for none. */
  activity?: string | null;
  /** Online, idle, dnd (Do Not Disturb) or invisible. */
  presenceStatus?: PresenceStatus;
  /** What the text is: custom (a custom status), or Playing, Streaming, Listening to, Watching or Competing in it. */
  activityType?: ActivityType;
  /** The stream's https link: streaming only, and needed for it. Changing the type away from streaming drops it. */
  activityUrl?: string | null;
}

/** What an app's bot shows on Discord (its gateway sends it). */
export function appPresence(app: Pick<AppRecord, "activity" | "presenceStatus" | "activityType" | "activityUrl">): Presence {
  return { activity: app.activity, status: app.presenceStatus, type: app.activityType, url: app.activityUrl };
}

/**
 * The link that adds an app's bot to a server: no redirect, since we hold no client secret for it. `permissions`: its
 * bot's (botPermissions), the basic ones by default.
 */
export function appInstallUrl(applicationId: Snowflake, guildId?: Snowflake, permissions: bigint = BOT_PERMISSIONS): string {
  return grantUrl(applicationId, guildId, permissions);
}

/**
 * The link that adds an app to someone's own account ("Add to my apps"): its `userInstall` commands, usable anywhere.
 * It works once the app has a user install (installLinkUpdate turns it on with a release that has such a command).
 */
export function userInstallUrl(applicationId: Snowflake): string {
  const url = new URL("https://discord.com/oauth2/authorize");
  url.searchParams.set("client_id", applicationId);
  url.searchParams.set("integration_type", "1");
  url.searchParams.set("scope", USER_INSTALL_SCOPE);
  return url.toString();
}

/** An application's install settings by integration type ("0" guild, "1" user), as Discord gives and takes them. */
export type IntegrationTypesConfig = Record<string, { oauth2_install_params?: { scopes?: string[]; permissions?: string } | null } | null>;

/** What the app's own install link must ask for to add its bot to a server. */
export const INSTALL_LINK_SCOPES = ["bot", "applications.commands"] as const;
/** What its user install ("Add to my apps") asks for: its commands, in the person's account. */
export const USER_INSTALL_SCOPE = "applications.commands";

/**
 * What the app's own install link (the portal's "Discord Provided Link", the Add App button on its profile) needs so
 * it adds the bot to a server with `permissions`. A new app's guild install has only `applications.commands`, so its
 * link adds its commands and no bot ("Create commands", never "Add a bot to a server"): camel's own links name `bot`
 * themselves (grantUrl), so this went unseen. `custom`: the owner set a Custom URL, which is theirs and stays. `current`:
 * it asks for both scopes and the permissions already. Otherwise `update`, the PATCH /applications/@me body: the guild
 * install gets both scopes and the permissions, added to what it has (scopes and permissions the owner added stay;
 * nothing is taken away), and the user install (and any other type) goes back as Discord gave it, since the
 * dictionary is replaced whole. With `userInstall` (its bot has a `userInstall` command), the user install ("Add to my
 * apps") is there too and asks for `applications.commands` (a user install has no permissions), so its commands reach
 * people's accounts; without it, a user install the owner set up stays as it is, and none is added.
 */
export function installLinkUpdate(app: Pick<RawApplication, "custom_install_url" | "integration_types_config">, permissions: bigint, { userInstall = false } = {}):
  { kind: "custom" } | { kind: "current" } | { kind: "update"; body: { integration_types_config: IntegrationTypesConfig } } {
  if (app.custom_install_url) return { kind: "custom" };
  const config = app.integration_types_config ?? {};
  const params = config["0"]?.oauth2_install_params ?? null;
  const scopes = params?.scopes ?? [];
  const had = params?.permissions && /^\d+$/.test(params.permissions) ? BigInt(params.permissions) : 0n;
  const userScopes = config["1"]?.oauth2_install_params?.scopes ?? [];
  const userCurrent = !userInstall || (config["1"] !== undefined && userScopes.includes(USER_INSTALL_SCOPE));
  if (INSTALL_LINK_SCOPES.every((scope) => scopes.includes(scope)) && (had & permissions) === permissions && userCurrent) return { kind: "current" };
  const guild = { ...config["0"], oauth2_install_params: { scopes: [...new Set([...scopes, ...INSTALL_LINK_SCOPES])], permissions: String(had | permissions) } };
  const next: IntegrationTypesConfig = { ...config, "0": guild };
  if (!userCurrent) next["1"] = { ...config["1"], oauth2_install_params: { scopes: [...new Set([...userScopes, USER_INSTALL_SCOPE])], permissions: "0" } };
  return { kind: "update", body: { integration_types_config: next } };
}

/** How `syncInstallLink` went. */
export type InstallLinkSync = "updated" | "current" | "custom" | "unavailable" | "failed";

export type AppStatus = "ready" | "needs_token" | "disabled" | "deleted";

/** How an app's gateway connection is doing: messages reach its bot only while `connected`. */
export interface AppGateway {
  state: "connected" | "reconnecting" | "offline";
  /** Why, in words (a close code), or null. */
  detail: string | null;
  since: Date;
}

/** What a client secret is sealed under: not the token's, so neither opens as the other. */
const secretContext = (applicationId: Snowflake) => `${applicationId}:client-secret`;

/**
 * Whether Discord takes `secret` as the app's client secret: a client_credentials grant, whose token is thrown away.
 * A wrong secret is a 401, so the guard counts these as `app-secrets`, by `owner` (who pasted it): one person retrying
 * wrong secrets is held alone, never the node's bots; held, it fails as Discord not answering does.
 */
export async function checkClientSecret(applicationId: Snowflake, secret: string, apiBase = "https://discord.com/api/v10", owner?: string): Promise<void> {
  let response: Response;
  try {
    response = await guardedFetch({ who: "app-secrets", route: "POST /oauth2/token", actor: owner }, `${apiBase.replace(/\/$/, "")}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${applicationId}:${secret}`).toString("base64")}` },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: "identify" }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AppError("discord", 503, "Couldn't reach Discord to check the client secret; try again");
  }
  if (response.status === 401 || response.status === 400) throw new AppError("invalid_secret", 400, "Discord didn't accept that client secret for this app. Copy it again (or reset it) on the app's OAuth2 page.");
  if (!response.ok) throw new AppError("discord", 502, `Discord couldn't check the client secret (${response.status}); try again`);
}

export interface AppRecord {
  applicationId: Snowflake;
  owner: string;
  botUserId: Snowflake;
  name: string;
  avatar: string | null;
  banner: string | null;
  /** Its About me as its owner wrote it, without the made-with line Camel adds at its end in Discord (made-with.ts). */
  description: string;
  publicKey: string;
  flags: number;
  generation: number;
  status: AppStatus;
  statusDetail: string | null;
  activity: string | null;
  presenceStatus: PresenceStatus;
  activityType: ActivityType;
  activityUrl: string | null;
  /** The bot it serves, or null while it serves none. */
  bot: string | null;
  /** Whether that bot's released manifest asks for members' presences (`presence`): its gateway asks for them then. */
  readsPresence: boolean;
  /** Its gateway connection as the node holding it last said (app-gateways.ts); null before it first connected with this token. */
  gateway: AppGateway | null;
  /** Whether its OAuth2 client secret is set (Add to Discord is then one Discord screen for it too). */
  hasClientSecret: boolean;
  /** Why its slash commands and buttons don't reach its bot, as its gateway holder last checked; null when they do. */
  commandsProblem: CommandsProblem | null;
  /** The name of its Discord Activity entry point command (Discord's, kept by every sync), as last seen; null: none. */
  entryPoint: string | null;
  redirect: "ours" | "other" | "none" | null;
  activitySeen: boolean;
  smallActivityGuild: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Why an app's slash commands and buttons don't reach its bot: its Interactions Endpoint URL isn't camel's (`endpoint`:
 * Discord sends them elsewhere), Discord didn't take the bot's commands (`registration`), or its invite link can't add
 * it to a server (`code_grant`: Requires OAuth2 Code Grant is on). `detail` says it in words.
 */
export interface CommandsProblem {
  kind: "endpoint" | "registration" | "code_grant";
  detail: string;
}

/** What a token says about its application, before anything is saved. */
export interface AppInspection {
  applicationId: Snowflake;
  botUserId: Snowflake;
  /** The bot user's username (what Discord shows for the bot). */
  name: string;
  avatar: string | null;
  banner: string | null;
  /** The application's name in the developer portal. */
  appName: string;
  /** Its About me on Discord, without the made-with line, the current one or an earlier one (made-with.ts). */
  description: string;
  publicKey: string;
  flags: number;
  /** Discord users who own the application: its owner, or its team's owner and accepted admins and developers. */
  owners: Snowflake[];
  /** Whether the Message Content intent is on (either kind). */
  messageContent: boolean;
  /** "Requires OAuth2 Code Grant" is on: a plain install link can't add the bot. */
  requiresCodeGrant: boolean;
  /** The application's current Interactions Endpoint URL. */
  interactionsEndpointUrl: string | null;
  guildCount: number | null;
}

export type AppErrorCode = "invalid_secret" | "invalid_token" | "not_owner" | "reserved" | "taken" | "limit" | "attached" | "endpoint" | "invalid_image" | "rate_limited" | "discord" | "not_found" | "token_in_text" | "app_deleted" | "known_name";

/** A problem to show the app's owner, with its API status. */
export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly status: number;
  constructor(code: AppErrorCode, status: number, message: string) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
  }
}

/** The app can't be used now (no token that works, or disabled); its owner sees `statusDetail`. */
export class AppUnavailable extends Error {
  constructor(applicationId: Snowflake, status: AppStatus) {
    super(status === "needs_token" ? `the Discord app ${applicationId} needs a new bot token`
      : status === "deleted" ? `the Discord app ${applicationId} was deleted on Discord` : `the Discord app ${applicationId} is ${status.replace("_", " ")}`);
    this.name = "AppUnavailable";
  }
}

/**
 * Gateway intents for an app with these flags: the edge's, without message content or members unless the app has them.
 * Presences only when `presence` (a bot of the app asks for them: the manifest's `presence`) and the app has the intent:
 * every status change of every member is sent, so no app is sent them for nothing.
 */
export function appIntents(flags: number, presence = false): number {
  const content = (flags & (AppFlags.GATEWAY_MESSAGE_CONTENT | AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED)) !== 0;
  return Intents.GUILDS | Intents.GUILD_MESSAGES | Intents.DIRECT_MESSAGES | Intents.GUILD_MESSAGE_REACTIONS | Intents.GUILD_VOICE_STATES | Intents.GUILD_MODERATION
    | (content ? Intents.MESSAGE_CONTENT : 0) | memberIntent(flags) | (presence ? presenceIntent(flags) : 0);
}

/** Whether an app's flags say Discord lets it have the Presence intent. */
export const hasPresenceIntent = (flags: number) => (flags & (AppFlags.GATEWAY_PRESENCE | AppFlags.GATEWAY_PRESENCE_LIMITED)) !== 0;
/** GUILD_PRESENCES when an app's flags say Discord lets it have it (asking without it closes the gateway with 4014). */
export const presenceIntent = (flags: number) => hasPresenceIntent(flags) ? Intents.GUILD_PRESENCES : 0;

/** GUILD_MEMBERS when an app's flags say Discord lets it have it (asking without it closes the gateway with 4014). */
export const memberIntent = (flags: number) => (flags & (AppFlags.GATEWAY_GUILD_MEMBERS | AppFlags.GATEWAY_GUILD_MEMBERS_LIMITED)) !== 0 ? Intents.GUILD_MEMBERS : 0;
/**
 * The shared gateway's intents: the camel app's own (appIntents), so Message Content and Server Members are asked for
 * only while its flags say Discord lets it have them. Past Discord's privileged-intent review line (10,000 users) an
 * unapproved app loses them, and asking anyway would close the whole gateway (4014) rather than lose only the content.
 * Unread flags (null) ask for the edge's, as when the app is known to have Message Content.
 */
export const sharedIntents = (flags: number | null, presence = false) => flags === null ? EDGE_INTENTS : appIntents(flags, presence);

/**
 * After a 4014, which doesn't say which intent Discord refused: drop Presence when asked for (the newest), else Server
 * Members, else Message Content.
 */
export const withoutRefusedIntent = (intents: number) =>
  (intents & Intents.GUILD_PRESENCES) !== 0 ? intents & ~Intents.GUILD_PRESENCES
    : (intents & Intents.GUILD_MEMBERS) !== 0 ? intents & ~Intents.GUILD_MEMBERS : intents & ~Intents.MESSAGE_CONTENT;

/** A pasted bot token, trimmed and without a `Bot ` prefix; null when it can't be one. */
export function normalizeToken(token: string): string | null {
  const t = token.trim().replace(/^Bot\s+/i, "");
  return /^[A-Za-z0-9_-]{18,40}\.[A-Za-z0-9_-]{4,12}\.[A-Za-z0-9_-]{20,64}$/.test(t) ? t : null;
}

/** A bot token's shape anywhere in text: the bot's id in base64, a timestamp, an HMAC (`normalizeToken`'s parts). */
const TOKEN_IN_TEXT = /(?<![\w-])([A-Za-z0-9_-]{18,40})\.[A-Za-z0-9_-]{4,12}\.[A-Za-z0-9_-]{20,64}(?![\w-])/g;

/**
 * Text with each Discord bot token in it replaced by `[token removed]`: one of `normalizeToken`'s shape whose first part
 * decodes to a user id, which a JWT or a random id doesn't. For text bound for the model, an email or a public place.
 */
export function redactTokens(text: string): string {
  return text.replace(TOKEN_IN_TEXT, (token, id: string) => /^\d{17,20}$/.test(Buffer.from(id, "base64").toString("latin1")) ? "[token removed]" : token);
}

/** Whether text holds a Discord bot token (`redactTokens`). */
export function containsToken(text: string): boolean {
  return redactTokens(text) !== text;
}

/** Why text holding a bot token was refused, for its sender: it may have leaked already. */
export const TOKEN_IN_MESSAGE = "That looks like a Discord bot token, so it wasn't sent. Never paste a token in a chat or a message: anyone who sees it can run your bot, and Discord resets tokens it finds posted. If it's real, reset it on your app's Bot page in the Developer Portal, then paste the new one where camel asks for it (the token card, or your app's settings on bots.camelai.com).";

/**
 * An app's status detail once Discord stopped taking its token, for its owner (and camel-builder, which passes it on):
 * what likely happened, and what to do. We never identify often enough to cause it (AppGateways' identify budget).
 */
export const TOKEN_RESET_DETAIL = "Discord stopped accepting this app's bot token, so its bot is offline. Discord resets a token when it shows up somewhere public (a Discord message, a public GitHub repo, a paste site), or when someone clicks Reset Token in the Developer Portal. Reset it on the app's Bot page and paste the new token into camel's token card or the app's settings, never into a chat message.";

/** How often an app deleted on Discord is looked up again (`checkDue`). */
export const DELETED_CHECK_MS = 24 * 3600_000;

/**
 * How long after Discord refuses an app's token it is looked up every `GONE_RETRY_MS` (`checkDue`), not once per
 * interval: an app just deleted on Discord may still be found for a few minutes, and its owner should be told soon.
 */
export const GONE_RETRY_FOR_MS = 15 * 60_000;
export const GONE_RETRY_MS = 60_000;

/** An app's status detail once it was deleted on Discord (`checkGone`), for its owner and camel-builder. */
export const APP_DELETED_DETAIL = "This Discord app was deleted on Discord (in the Developer Portal), so its bot can't come back under it. Remove it from camel bots: that frees its place among your apps, and a bot it ran keeps its code and history and can move to Camel's app or another of your apps.";

/** What Discord's public application lookup says of an app: it's there, Unknown Application (10002), or no clear answer. */
export type AppLookup = "exists" | "unknown" | "unsure";

/**
 * Ask Discord whether an application exists, without a token: GET /applications/<id>/rpc answers any app's public
 * profile, and 404 with code 10002 (Unknown Application) for one that doesn't exist (deleted). Anything else (no
 * answer, a rate limit, a 5xx, a 404 without that code, the guard holding `app-lookups`) is `unsure`.
 */
export async function lookupApplication(applicationId: Snowflake, apiBase = "https://discord.com/api/v10"): Promise<AppLookup> {
  let response: Response;
  try {
    response = await guardedFetch({ who: "app-lookups", route: "GET /applications/:id/rpc" }, `${apiBase.replace(/\/$/, "")}/applications/${applicationId}/rpc`, { signal: AbortSignal.timeout(10_000) });
  } catch {
    return "unsure";
  }
  const body = (await response.json().catch(() => null)) as { id?: string; code?: number } | null;
  if (response.ok) return body?.id === applicationId ? "exists" : "unsure";
  return response.status === 404 && body?.code === 10002 ? "unknown" : "unsure";
}

/** Why public text (a description, a status) holding a bot token was refused. */
export const TOKEN_IN_PUBLIC_TEXT = "That looks like a Discord bot token. This text is public on Discord, so it wasn't saved. If the token is real, reset it on your app's Bot page in the Developer Portal.";

/** Which call to Discord failed, for the log: what it was for, and the app's id when it was one person's app. */
export interface DiscordCall {
  what?: string;
  app?: Snowflake;
}

/**
 * Why a call to Discord failed, for people: Discord's own answer to a request it refused, or what happened (it is
 * limiting requests, or didn't answer in time). Never our own text: anything else (the network, our request queue) is
 * logged, with `call`, and said plainly.
 */
export function discordMessage(error: unknown, call: DiscordCall = {}): string {
  if (error instanceof RateLimitedError) return `Discord is rate limiting this; try again in ${Math.ceil(error.retryAfterMs / 1000)} s`;
  if (error instanceof DiscordTimeoutError) return "Discord didn't answer in time; try again";
  if (!(error instanceof DiscordApiError)) {
    console.error(JSON.stringify({ type: "discord_call_failed", ...call, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }));
    return "Something went wrong talking to Discord; try again";
  }
  const body = error.body as { message?: string; errors?: unknown } | null;
  const field = (node: unknown): string | null => {
    if (!node || typeof node !== "object") return null;
    const errors = (node as { _errors?: Array<{ message?: string }> })._errors;
    if (errors?.[0]?.message) return errors[0].message;
    for (const child of Object.values(node)) {
      const found = field(child);
      if (found) return found;
    }
    return null;
  };
  return field(body?.errors) ?? body?.message ?? `Discord answered ${error.status}`;
}

/**
 * `what` failed: "<what>: <Discord's answer>" when Discord refused it, else what happened on its own (it says "Discord"
 * itself, so the two never repeat it). `app`: whose app it was, for the log.
 */
export function discordFailure(what: string, error: unknown, app?: Snowflake): string {
  return error instanceof DiscordApiError ? `${what}: ${discordMessage(error)}` : discordMessage(error, { what, ...(app ? { app } : {}) });
}

interface RawApplication {
  id: Snowflake;
  name: string;
  description?: string;
  verify_key: string;
  flags?: number;
  bot?: { id: Snowflake };
  owner?: { id: Snowflake };
  team?: { owner_user_id: Snowflake; members: Array<{ membership_state: number; role?: string; user: { id: Snowflake } }> } | null;
  bot_require_code_grant?: boolean;
  interactions_endpoint_url?: string | null;
  approximate_guild_count?: number;
  /** Its OAuth2 redirects: the bot token can read them, but not set them (Discord ignores them in a PATCH). */
  redirect_uris?: string[];
  /** Its install link when the owner chose Custom URL in the portal (Installation → Install Link). */
  custom_install_url?: string | null;
  /** Its install settings by integration type: "0" a server (guild) install, "1" a user install. */
  integration_types_config?: IntegrationTypesConfig | null;
}

interface RawBotUser {
  id: Snowflake;
  username: string;
  avatar?: string | null;
  banner?: string | null;
  bot?: boolean;
}

function applicationOwners(app: RawApplication) {
  return app.team
    ? [app.team.owner_user_id, ...app.team.members.filter((m) => m.membership_state === 2 && (m.role === "admin" || m.role === "developer")).map((m) => m.user.id)]
    : app.owner ? [app.owner.id] : [];
}

/** Ask Discord what a bot token belongs to. Throws `AppError` (invalid_token, discord, rate_limited). */
export async function inspectToken(token: string, options: { apiBase?: string } = {}): Promise<AppInspection> {
  const clean = normalizeToken(token);
  if (!clean) throw new AppError("invalid_token", 400, "That doesn't look like a bot token. Copy it from your application's Bot page (Reset Token shows a new one).");
  const rest = new DiscordRest({ token: clean, ...(options.apiBase ? { baseUrl: options.apiBase } : {}), maxRetries: 1, deadlineMs: 15_000 });
  let user: RawBotUser, app: RawApplication;
  try {
    [user, app] = await Promise.all([rest.get<RawBotUser>("/users/@me"), rest.get<RawApplication>("/applications/@me")]);
  } catch (error) {
    if (error instanceof DiscordApiError && error.status === 401) throw new AppError("invalid_token", 400, "Discord doesn't accept this token. It may have been reset: copy a new one from the Bot page.");
    if (error instanceof RateLimitedError) throw new AppError("rate_limited", 429, discordMessage(error));
    throw new AppError("discord", 502, discordFailure("Discord couldn't check the token", error));
  }
  if (!user.bot || !isSnowflake(app.id) || (app.bot && app.bot.id !== user.id)) throw new AppError("invalid_token", 400, "This token isn't an application's bot token.");
  const owners = applicationOwners(app);
  const flags = app.flags ?? 0;
  return {
    applicationId: app.id,
    botUserId: user.id,
    name: user.username,
    avatar: user.avatar ?? null,
    banner: user.banner ?? null,
    appName: app.name,
    description: ownAboutMe(app.description),
    publicKey: app.verify_key,
    flags,
    owners: [...new Set(owners)],
    messageContent: (flags & (AppFlags.GATEWAY_MESSAGE_CONTENT | AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED)) !== 0,
    requiresCodeGrant: app.bot_require_code_grant === true,
    interactionsEndpointUrl: app.interactions_endpoint_url || null,
    guildCount: app.approximate_guild_count ?? null,
  };
}

/** A data URI of a PNG, JPEG, GIF or WebP image of at most MAX_IMAGE_BYTES, as Discord takes avatars and banners. */
export function checkImage(dataUri: string, field: string): string {
  const match = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUri);
  if (!match) throw new AppError("invalid_image", 400, `The ${field} must be a PNG, JPEG, GIF or WebP image`);
  if (Buffer.byteLength(match[2]!, "base64") > MAX_IMAGE_BYTES) throw new AppError("invalid_image", 400, `The ${field} must be at most ${MAX_IMAGE_BYTES / 1024} KB`);
  return dataUri;
}

/**
 * An About me as its owner writes it (made-with.ts): the line taken off when they typed it, trimmed, and within
 * ABOUT_ME_MAX.ownApp so the made-with line fits after it, a hard stop.
 */
export function checkDescription(description: string): string {
  const text = ownAboutMe(description).trim();
  if (!aboutMeFits(text, "ownApp")) throw new AppError("discord", 400, aboutMeTooLong("ownApp", text));
  return text;
}

/**
 * How taking the made-with line off an app's About me went: `removed`, `none` (it hadn't it), or `unreachable`
 * (its token doesn't work now, or Discord didn't answer): it may still be there.
 */
export type MadeWithRemoval = "removed" | "none" | "unreachable";

/**
 * How sending an app's About me again with or without the made-with line went (DiscordApps.matchMadeWith): `sent`,
 * `same` (Discord had it so already, or it's too long for the line and stays as it is), `none` (no such app, or deleted
 * on Discord: nothing to send), or `unreachable` (its token doesn't work now, or Discord didn't answer): to try again.
 */
export type MadeWithMatch = "sent" | "same" | "none" | "unreachable";

/**
 * Whether a live node last started saying another made-with line than $1 (or none): DiscordApps' #madeWithLine. Each
 * node's latest start by time, which the (kind, at) index finds at once; by id, Postgres would walk back through every
 * event since it (they grow until the next deploy).
 */
export const MADE_WITH_GATE_SQL = `
  select exists (
    select 1 from nodes n cross join lateral (
      select e.detail from ops_events e where e.kind = 'node_started' and e.node = n.node order by e.at desc limit 1) started
    where n.expires_at > now() and started.detail->>'madeWith' is distinct from $1) as older`;

/** A presence change's own checks (its status and type known, its link https); the stream rule needs the saved type. */
export function checkPresence(status: unknown, type: unknown, url: string | null | undefined): void {
  if (status !== undefined && !(PRESENCE_STATUSES as readonly unknown[]).includes(status)) throw new AppError("discord", 400, `The status must be one of ${PRESENCE_STATUSES.join(", ")}`);
  if (type !== undefined && !(typeof type === "string" && Object.hasOwn(ACTIVITY_TYPES, type))) throw new AppError("discord", 400, `The activity type must be one of ${Object.keys(ACTIVITY_TYPES).join(", ")}`);
  if (url) {
    let parsed: URL | null = null;
    try { parsed = new URL(url); } catch {}
    if (parsed?.protocol !== "https:" || url.length > MAX_ACTIVITY_URL) throw new AppError("discord", 400, `The stream's link must be an https URL of at most ${MAX_ACTIVITY_URL} characters`);
  }
}

/** The smallest installed server the owner can try at step 4. */
export const SMALL_ACTIVITY_GUILD = `case when a.entry_point_command is not null and a.activity_seen_at is null then
  (select g.guild from app_guilds g join discord_bots own_bot on own_bot.app = g.app
  where g.app = a.application_id and g.installed and g.member_count < 25
    and not exists (select 1 from bot_public_servers p where p.bot = own_bot.bot and p.guild = g.guild)
  order by g.member_count, g.guild limit 1) end`;

const COLUMNS = `a.application_id, a.owner, a.bot_user_id, a.name, a.avatar, a.banner, a.description, a.public_key, a.flags, a.token_generation,
  a.status, a.status_detail, a.activity, a.presence_status, a.activity_type, a.activity_url, a.created_at, a.updated_at, (select b.bot from discord_bots b where b.app = a.application_id) as bot,
  (select (b.manifest->>'presence')::boolean from discord_bots b where b.app = a.application_id) as reads_presence,
  a.client_secret is not null as has_client_secret, a.gateway_state, a.gateway_detail, a.gateway_since, a.commands_problem_kind, a.commands_problem, a.entry_point_command,
  a.oauth_redirect, a.activity_seen_at is not null as activity_seen, ${SMALL_ACTIVITY_GUILD} as small_activity_guild`;

function record(row: Record<string, any>): AppRecord {
  return {
    applicationId: row.application_id, owner: row.owner, botUserId: row.bot_user_id, name: row.name, avatar: row.avatar, banner: row.banner,
    // The owner's own text, as saved; one an earlier release read back from Discord has the line taken off (any line).
    description: ownAboutMe(row.description), publicKey: row.public_key, flags: Number(row.flags), generation: row.token_generation, status: row.status,
    statusDetail: row.status_detail, activity: row.activity,
    presenceStatus: row.presence_status ?? "online", activityType: row.activity_type ?? "custom", activityUrl: row.activity_url ?? null, bot: row.bot ?? null, readsPresence: row.reads_presence === true, hasClientSecret: row.has_client_secret === true,
    gateway: row.gateway_state ? { state: row.gateway_state, detail: row.gateway_detail ?? null, since: row.gateway_since } : null,
    commandsProblem: row.commands_problem_kind ? { kind: row.commands_problem_kind, detail: row.commands_problem ?? "" } : null,
    entryPoint: row.entry_point_command ?? null,
    redirect: row.oauth_redirect ?? null, activitySeen: row.activity_seen, smallActivityGuild: row.small_activity_guild,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export interface AppClient {
  applicationId: Snowflake;
  botUserId: Snowflake;
  generation: number;
  rest: DiscordRest;
  /** For the app's gateway connection (app-gateways.ts) only. Never log it. */
  token: string;
}

/**
 * Short-TTL (15s) plain-data isolate cache entry for a BYO app's ready status, identity, and in-memory unsealed token.
 * Plaintext token stays strictly in isolate RAM (never persisted to DO storage or Workflow history).
 */
export interface ReadyAppCacheEntry {
  status: AppStatus;
  botUserId: Snowflake;
  name: string;
  owner: string;
  tokenGeneration: number;
  token: string | null;
}

const DEFAULT_READY_APP_CACHE_TTL_MS = 15_000;
const READY_APP_CACHE_MAX_ENTRIES = 2_048;

export interface DiscordAppsOptions {
  tierGates?: TierGates;
  db: Db;
  vault: TokenVault;
  /** Where Discord reaches this service: the apps' interactions endpoint is `<publicUrl>/interactions/<application id>`. */
  publicUrl: string;
  /** The shared camel app, which can't be connected as someone's own. */
  sharedApplicationId: Snowflake;
  apiBase?: string;
  /** REST clients kept (one per app in use on this node); the least recently used goes past it. */
  maxClients?: number;
  /** Optional short-TTL plain-data cache shared across Worker requests inside an isolate (avoids per-event PG + AES decrypt). */
  readyAppCache?: Map<Snowflake, { value: ReadyAppCacheEntry | null; expiresAt: number }>;
  /** TTL for `readyAppCache` entries (default: 15,000 ms). */
  readyAppCacheTtlMs?: number;
  /**
   * Paid credits are on (docs/paid-credits.md): an app whose bot goes without the made-with line
   * (src/discord/made-with-off.ts) gets its About me without it. Off unless true: every app's has the line.
   */
  madeWithOff?: boolean;
}

export class DiscordApps {
  readonly #options: DiscordAppsOptions;
  readonly #clients = new Map<Snowflake, AppClient>();
  readonly #goneChecks = new Map<Snowflake, Promise<"deleted" | "exists" | "unsure">>();

  constructor(options: DiscordAppsOptions) {
    this.#options = options;
  }

  get db(): Db {
    return this.#options.db;
  }

  interactionsUrl(applicationId: Snowflake): string {
    return new URL(`/interactions/${applicationId}`, this.#options.publicUrl).toString();
  }

  /** Ask Discord for a transfer verdict before the caller takes any locks. The sealed token stays inside this service. */
  async onTransferTeam(sql: Db | Sql, app: string, owner: string, person: string, bot: string): Promise<boolean | undefined> {
    const { rows: [row] } = await sql.query("select token, token_generation from discord_apps where application_id = $1 and owner = $2 and status = 'ready'", [app, owner]);
    if (!row) return undefined;
    try {
      const token = await this.#options.vault.open(app, row.token);
      const rest = new DiscordRest({ token, baseUrl: this.#options.apiBase, maxRetries: 1, deadlineMs: 10_000 });
      const found = await rest.get<RawApplication>("/applications/@me", { who: () => bot, actor: () => owner });
      return found.id === app && applicationOwners(found).includes(person);
    } catch (error) {
      if (error instanceof DiscordApiError && error.status === 401) await this.markNeedsToken(app, row.token_generation, TOKEN_RESET_DETAIL);
      console.error(JSON.stringify({ type: "bot_transfer_team_check_failed", app, status: error instanceof DiscordApiError ? error.status : null }));
      throw error;
    }
  }

  /** What a token belongs to, and whether `owner` may connect it (throws `AppError` when not). Nothing is saved. */
  async inspect(owner: string, token: string): Promise<AppInspection> {
    const found = await inspectToken(token, this.#options.apiBase ? { apiBase: this.#options.apiBase } : {});
    if (found.applicationId === this.#options.sharedApplicationId) throw new AppError("reserved", 400, "That's the token of Camel's app, not one of yours.");
    if (!found.owners.includes(owner)) {
      throw new AppError("not_owner", 403, "This application belongs to another Discord account. Sign in with the account that owns it (or is on its team as an admin or developer).");
    }
    const { rows } = await this.#options.db.query<{ owner: string }>("select owner from discord_apps where application_id = $1", [found.applicationId]);
    if (rows[0] && rows[0].owner !== owner) throw new AppError("taken", 409, "Another camel account has connected this application.");
    return found;
  }

  /**
   * Connect an application with its bot token, or give a connected one a new token (`expect`: its id, which the token
   * must belong to). Its Interactions Endpoint URL is set to ours. Throws `AppError`.
   */
  async connect(owner: string, token: string, expect?: Snowflake): Promise<AppRecord> {
    const found = await this.inspect(owner, token);
    if (expect && found.applicationId !== expect) throw new AppError("invalid_token", 400, "This token belongs to a different application.");
    const clean = normalizeToken(token)!;
    const sealed = await this.#options.vault.seal(found.applicationId, clean);
    // At the limit: one of the owner's apps may have been deleted on Discord since it was last checked.
    if (!expect && (await this.counted(owner, found.applicationId)) >= MAX_APPS_PER_OWNER) await this.checkOwner(owner);
    const connectState = await transaction(this.#options.db, async (sql) => {
      // One connect per owner at a time, so two can't both pass the limit.
      await lockAppOwner(sql, owner);
      const { rows } = await sql.query<{ n: number }>("select count(*)::int as n from discord_apps where owner = $1 and application_id <> $2 and status <> 'deleted'", [owner, found.applicationId]);
      const existing = (await sql.query("select owner from discord_apps where application_id = $1 for update", [found.applicationId])).rows[0];
      if (!existing && !expect) await this.#options.tierGates?.assertCanConnectByobApp(owner, rows[0]!.n, sql);
      if (!existing && rows[0]!.n >= MAX_APPS_PER_OWNER) {
        limitHit("apps", null, owner, MAX_APPS_PER_OWNER);
        throw new AppError("limit", 409, `You can connect at most ${MAX_APPS_PER_OWNER} Discord applications. Remove one you don't use first (an app deleted on Discord doesn't count).`);
      }
      if (existing && existing.owner !== owner) throw new AppError("taken", 409, "Another camel account has connected this application.");
      const { rows: [inserted] } = await sql.query<{ token_generation: number }>(
        `insert into discord_apps (application_id, owner, bot_user_id, name, avatar, banner, description, public_key, flags, token, status, token_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'ready', now())
         on conflict (application_id) do update set bot_user_id = excluded.bot_user_id, name = excluded.name, avatar = excluded.avatar,
           banner = excluded.banner, description = excluded.description, public_key = excluded.public_key, flags = excluded.flags,
           token = excluded.token, token_generation = discord_apps.token_generation + 1, token_at = now(), token_refused_at = null, status = 'ready', status_detail = null,
           gateway_state = null, gateway_detail = null, gateway_since = now(), commands_problem_kind = null, commands_problem = null, gone_checked_at = null, updated_at = now()
         returning token_generation`,
        [found.applicationId, owner, found.botUserId, found.name, found.avatar, found.banner, found.description, found.publicKey, found.flags, sealed],
      );
      return !existing ? { created: true as const, generation: inserted!.token_generation, token: sealed } : { created: false as const };
    });
    // Evict cached readyApp immediately after DB commit (even if Discord endpoint PATCH below subsequently fails).
    this.#options.readyAppCache?.delete(found.applicationId);
    // Discord PINGs the endpoint before it takes it: the row (its public key) must exist by now.
    const endpoint = this.interactionsUrl(found.applicationId);
    if (found.interactionsEndpointUrl !== endpoint) {
      try {
        await this.#rest(clean).patch("/applications/@me", { body: { interactions_endpoint_url: endpoint } });
      } catch (error) {
        if (connectState.created) {
          await this.#options.db.query(
            `delete from discord_apps
             where application_id = $1 and owner = $2 and token_generation = $3 and token = $4
               and not exists (select 1 from discord_bots where app = $1)`,
            [found.applicationId, owner, connectState.generation, connectState.token],
          );
        }
        throw new AppError("endpoint", 502, discordFailure(`Discord didn't take camel's interactions endpoint (${endpoint})`, error, found.applicationId));
      }
    }
    this.#options.readyAppCache?.delete(found.applicationId);
    return (await this.get(owner, found.applicationId))!;
  }

  /** How many of the owner's apps count toward MAX_APPS_PER_OWNER: all but those deleted on Discord (and `except`). */
  async counted(owner: string, except?: Snowflake): Promise<number> {
    const { rows } = await this.#options.db.query<{ n: number }>(
      "select count(*)::int as n from discord_apps where owner = $1 and application_id is distinct from $2 and status <> 'deleted'", [owner, except ?? null]);
    return rows[0]!.n;
  }

  /** A bot can use an unused app without connecting another, even when the owner's plan has no room. */
  async usage(owner: string): Promise<{ counted: number; unused: number }> {
    const { rows } = await this.#options.db.query<{ counted: number; unused: number }>(`select count(*)::int as counted,
      count(*) filter (where a.status = 'ready' and not exists (select 1 from discord_bots b where b.app = a.application_id))::int as unused
      from discord_apps a where a.owner = $1 and a.status <> 'deleted'`, [owner]);
    return rows[0]!;
  }

  /** The owner's apps, newest first. */
  async list(owner: string): Promise<AppRecord[]> {
    const { rows } = await this.#options.db.query(`select ${COLUMNS} from discord_apps a where a.owner = $1 order by a.created_at desc`, [owner]);
    return rows.map(record);
  }

  /** An app of `owner`'s, or null (whether or not it exists). */
  async get(owner: string, applicationId: Snowflake): Promise<AppRecord | null> {
    const { rows } = await this.#options.db.query(`select ${COLUMNS} from discord_apps a where a.application_id = $1 and a.owner = $2`, [applicationId, owner]);
    return rows[0] ? record(rows[0]) : null;
  }

  /** Any app, for the edge (its public key, status, flags). */
  async find(applicationId: Snowflake): Promise<AppRecord | null> {
    if (!isSnowflake(applicationId)) return null;
    const { rows } = await this.#options.db.query(`select ${COLUMNS} from discord_apps a where a.application_id = $1`, [applicationId]);
    return rows[0] ? record(rows[0]) : null;
  }

  /** Every app's public key, by application id: what the edge verifies with while the database is too slow to ask. */
  async publicKeys(): Promise<Array<[Snowflake, string]>> {
    const { rows } = await this.#options.db.query("select application_id, public_key from discord_apps");
    return rows.map(row => [row.application_id, row.public_key]);
  }

  /** Every app that should be online (the gateway's list). */
  async ready(): Promise<AppRecord[]> {
    const { rows } = await this.#options.db.query(`select ${COLUMNS} from discord_apps a where a.status = 'ready' order by a.application_id`);
    return rows.map(record);
  }

  /** The app a bot runs under, or null for the shared camel app. */
  async appOf(bot: string): Promise<Snowflake | null> {
    const { rows } = await this.#options.db.query<{ app: string | null }>("select app from discord_bots where bot = $1", [bot]);
    return rows[0]?.app ?? null;
  }

  /** Read a BYO app's ready status, identity, and (when ready) unsealed token using the optional 15s isolate cache. */
  async readReadyApp(applicationId: Snowflake): Promise<ReadyAppCacheEntry | null> {
    const cache = this.#options.readyAppCache;
    const now = Date.now();
    if (cache) {
      const hit = cache.get(applicationId);
      if (hit && hit.expiresAt > now) {
        cache.delete(applicationId);
        cache.set(applicationId, hit);
        return hit.value;
      }
      if (hit) cache.delete(applicationId);
    }
    const { rows } = await this.#options.db.query<{
      status: AppStatus;
      token: string;
      token_generation: number;
      bot_user_id: string;
      name: string;
      owner: string;
    }>(
      "select status, token, token_generation, bot_user_id, name, owner from discord_apps where application_id = $1",
      [applicationId],
    );
    const row = rows[0];
    let entry: ReadyAppCacheEntry | null = null;
    if (row) {
      const token = row.status === "ready" ? await this.#options.vault.open(applicationId, row.token) : null;
      entry = {
        status: row.status,
        botUserId: row.bot_user_id,
        name: row.name,
        owner: row.owner,
        tokenGeneration: row.token_generation,
        token,
      };
    }
    if (cache) {
      if (cache.has(applicationId)) cache.delete(applicationId);
      else if (cache.size >= READY_APP_CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(applicationId, {
        value: entry,
        expiresAt: now + (this.#options.readyAppCacheTtlMs ?? DEFAULT_READY_APP_CACHE_TTL_MS),
      });
    }
    return entry;
  }

  /** The app's REST client for its current token. Throws `AppUnavailable` unless it is ready. */
  async client(applicationId: Snowflake): Promise<AppClient> {
    const cache = this.#options.readyAppCache;
    if (cache) {
      const entry = await this.readReadyApp(applicationId);
      if (!entry) throw new AppUnavailable(applicationId, "disabled");
      if (entry.status !== "ready" || !entry.token) throw new AppUnavailable(applicationId, entry.status);
      const held = this.#clients.get(applicationId);
      if (held && held.generation === entry.tokenGeneration) {
        this.#clients.delete(applicationId);
        this.#clients.set(applicationId, held);
        return held;
      }
      const generation = entry.tokenGeneration;
      const client: AppClient = {
        applicationId,
        botUserId: entry.botUserId,
        generation,
        token: entry.token,
        rest: this.#rest(entry.token, () => {
          void this.markNeedsToken(applicationId, generation, TOKEN_RESET_DETAIL)
            .then((marked) => marked ? this.checkGone(applicationId) : null)
            .catch((error) => console.error(JSON.stringify({ type: "app_mark_failed", app: applicationId, error: (error as Error).message })));
        }, applicationId),
      };
      this.#clients.delete(applicationId);
      this.#clients.set(applicationId, client);
      if (this.#clients.size > (this.#options.maxClients ?? 1000)) this.#clients.delete(this.#clients.keys().next().value!);
      return client;
    }
    const { rows } = await this.#options.db.query<{ status: AppStatus; token: string; token_generation: number; bot_user_id: string }>(
      "select status, token, token_generation, bot_user_id from discord_apps where application_id = $1",
      [applicationId],
    );
    const row = rows[0];
    if (!row) throw new AppUnavailable(applicationId, "disabled");
    if (row.status !== "ready") throw new AppUnavailable(applicationId, row.status);
    const held = this.#clients.get(applicationId);
    if (held && held.generation === row.token_generation) {
      // Most recently used last, so the oldest goes first when the map is full.
      this.#clients.delete(applicationId);
      this.#clients.set(applicationId, held);
      return held;
    }
    const token = await this.#options.vault.open(applicationId, row.token);
    const generation = row.token_generation;
    const client: AppClient = {
      applicationId,
      botUserId: row.bot_user_id,
      generation,
      token,
      rest: this.#rest(token, () => {
        void this.markNeedsToken(applicationId, generation, TOKEN_RESET_DETAIL)
          .then((marked) => marked ? this.checkGone(applicationId) : null)
          .catch((error) => console.error(JSON.stringify({ type: "app_mark_failed", app: applicationId, error: (error as Error).message })));
      }, applicationId),
    };
    this.#clients.delete(applicationId);
    this.#clients.set(applicationId, client);
    if (this.#clients.size > (this.#options.maxClients ?? 1000)) this.#clients.delete(this.#clients.keys().next().value!);
    return client;
  }

  /** The token of `generation` stopped working. A newer token (a later generation) is left alone. */
  async markNeedsToken(applicationId: Snowflake, generation: number, detail: string): Promise<boolean> {
    const { rowCount } = await this.#options.db.query(
      "update discord_apps set status = 'needs_token', status_detail = $3, token_refused_at = now(), gone_checked_at = null, updated_at = now() where application_id = $1 and token_generation = $2 and status = 'ready'",
      [applicationId, generation, detail],
    );
    // Always evict isolate readyAppCache even if another isolate already marked needs_token / rotated generation.
    this.#options.readyAppCache?.delete(applicationId);
    if (rowCount) {
      this.#clients.delete(applicationId);
      console.error(JSON.stringify({ type: "app_needs_token", app: applicationId, generation }));
    }
    return !!rowCount;
  }

  /**
   * Whether the app was deleted on Discord, marking it so. Deleted takes both: Discord refuses its bot token (it is
   * needs_token, or a 401 now) and its public lookup answers Unknown Application (10002). A token reset leaves the app
   * found, so it stays needs_token. Anything less clear (no answer, a 5xx or rate limit, a 404 without 10002, a lookup
   * that says unknown while the token still works) changes nothing: it's `unsure`, and checked again later. Nothing is
   * ever removed here; and a deleted app the lookup finds again goes back to needs_token.
   */
  checkGone(applicationId: Snowflake): Promise<"deleted" | "exists" | "unsure"> {
    // A REST 401 during this check can ask again; share the lookup with it and with the gateway/reconcile.
    const held = this.#goneChecks.get(applicationId);
    if (held) return held;
    const checking = this.#checkGone(applicationId).finally(() => this.#goneChecks.delete(applicationId));
    this.#goneChecks.set(applicationId, checking);
    return checking;
  }

  async #checkGone(applicationId: Snowflake): Promise<"deleted" | "exists" | "unsure"> {
    const { db } = this.#options;
    const { rows: [row] } = await db.query<{ status: AppStatus; token_generation: number }>("select status, token_generation from discord_apps where application_id = $1", [applicationId]);
    if (!row || row.status === "disabled") return "unsure";
    const lookup = await lookupApplication(applicationId, this.#options.apiBase);
    await db.query("update discord_apps set gone_checked_at = now() where application_id = $1", [applicationId]);
    if (lookup === "exists") {
      if (row.status === "deleted") {
        const { rowCount } = await db.query("update discord_apps set status = 'needs_token', status_detail = $3, updated_at = now() where application_id = $1 and token_generation = $2 and status = 'deleted'",
          [applicationId, row.token_generation, TOKEN_RESET_DETAIL]);
        if (rowCount) console.error(JSON.stringify({ type: "app_found_again", app: applicationId }));
      }
      return "exists";
    }
    if (lookup === "unsure" || row.status === "deleted") return lookup === "unsure" ? "unsure" : "deleted";
    if (row.status === "ready" && (await this.#tokenRefused(applicationId)) !== true) {
      console.error(JSON.stringify({ type: "app_lookup_unsure", app: applicationId, detail: "Unknown Application, but its token wasn't refused" }));
      return "unsure";
    }
    const { rowCount } = await db.query(
      "update discord_apps set status = 'deleted', status_detail = $3, gone_checked_at = now(), updated_at = now() where application_id = $1 and token_generation = $2 and status in ('ready', 'needs_token')",
      [applicationId, row.token_generation, APP_DELETED_DETAIL]);
    if (!rowCount) return "unsure";
    this.#clients.delete(applicationId);
    this.#options.readyAppCache?.delete(applicationId);
    console.error(JSON.stringify({ type: "app_deleted", app: applicationId }));
    return "deleted";
  }

  /**
   * Check the apps `checkGone` looks at, due once every `everyMs`, `limit` at a time, oldest check first: those whose
   * token Discord refused, deleted ones (found again? only once every `deletedEveryMs`, a day: Discord doesn't bring a
   * deleted app back, so this only undoes a lookup that was wrong), and ready ones that run no bot (no gateway checks
   * their token). A ready app that runs a bot has its token checked by its gateway: refused, it is due at once, and
   * then every `GONE_RETRY_MS` for `GONE_RETRY_FOR_MS` (Discord's lookup may find a just-deleted app for a while).
   */
  async checkDue({ everyMs, limit, deletedEveryMs = DELETED_CHECK_MS }: { everyMs: number; limit: number; deletedEveryMs?: number }): Promise<number> {
    const { rows } = await this.#options.db.query<{ application_id: string; idle: boolean }>(`
      select a.application_id, a.status = 'ready' as idle from discord_apps a
      where a.status <> 'disabled' and (a.status <> 'ready' or not exists (select 1 from discord_bots b where b.app = a.application_id))
        and (a.gone_checked_at is null or a.gone_checked_at < now() - make_interval(secs => case
          when a.status = 'deleted' then greatest($1::float8, $3::float8)
          when a.status = 'needs_token' and a.token_refused_at > now() - make_interval(secs => $4::float8) then least($1::float8, $5::float8)
          else $1::float8 end))
      order by a.gone_checked_at nulls first, a.application_id limit $2`, [everyMs / 1000, limit, deletedEveryMs / 1000, GONE_RETRY_FOR_MS / 1000, GONE_RETRY_MS / 1000]);
    for (const row of rows) {
      if ((await this.checkGone(row.application_id)) === "exists" && row.idle) await this.#clearIdleCommands(row.application_id);
    }
    return rows.length;
  }

  /**
   * A ready app that runs no bot has no commands: those of a bot that left it while its token didn't work (the move
   * couldn't clear them then) would stay in Discord's picker beside the bot's new app's, and do nothing ("The
   * application did not respond"). Its Activity entry point stays (Discord's). Never throws.
   */
  async #clearIdleCommands(applicationId: Snowflake): Promise<void> {
    try {
      const { rest } = await this.client(applicationId);
      const path = `/applications/${applicationId}/commands`;
      const commands = (await rest.get<Array<{ type?: number; name: string }>>(path)) ?? [];
      const stale = commands.filter((command) => command.type !== CommandType.PRIMARY_ENTRY_POINT);
      if (!stale.length) return;
      // A bot moved onto it meanwhile has its own commands now.
      const { rows: [busy] } = await this.#options.db.query("select 1 from discord_bots where app = $1", [applicationId]);
      if (busy) return;
      await rest.put(path, { body: commands.filter((command) => command.type === CommandType.PRIMARY_ENTRY_POINT) });
      console.log(JSON.stringify({ type: "app_commands_cleared", app: applicationId, removed: stale.map((command) => command.name) }));
    } catch (error) {
      if (error instanceof AppUnavailable) return;
      console.error(JSON.stringify({ type: "app_commands_clear_failed", app: applicationId, error: error instanceof Error ? error.message : String(error) }));
    }
  }

  /** Check each of the owner's apps that counts toward the limit (`checkGone`), at once. */
  async checkOwner(owner: string): Promise<void> {
    const { rows } = await this.#options.db.query<{ application_id: string }>("select application_id from discord_apps where owner = $1 and status in ('ready', 'needs_token')", [owner]);
    await Promise.all(rows.map((row) => this.checkGone(row.application_id).catch((error) =>
      console.error(JSON.stringify({ type: "app_gone_check_failed", app: row.application_id, error: (error as Error).message })))));
  }

  /** Whether Discord refuses the app's current token now: true on a 401 (which marks it needs_token), null when unclear. */
  async #tokenRefused(applicationId: Snowflake): Promise<boolean | null> {
    let client: AppClient;
    try {
      client = await this.client(applicationId);
    } catch (error) {
      return error instanceof AppUnavailable ? true : null;
    }
    try {
      // checkGone owns this probe's result. The regular client's 401 callback can finish marking after this
      // check ends, then start a second lookup. Use a probe without that background callback.
      await this.#rest(client.token).get("/users/@me", { retries: 0 });
      return false;
    } catch (error) {
      return error instanceof DiscordApiError && error.status === 401 ? true : null;
    }
  }

  /**
   * Set the app's OAuth2 client secret (from the developer portal's OAuth2 page), once Discord accepts it for the app
   * (a client_credentials grant), or remove it (null).
   */
  async setClientSecret(owner: string, applicationId: Snowflake, secret: string | null): Promise<AppRecord> {
    await this.owned(owner, applicationId);
    let sealed: string | null = null;
    if (secret !== null) {
      const clean = secret.trim();
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(clean)) throw new AppError("invalid_secret", 400, "That isn't a client secret: copy it from the OAuth2 page of your app in Discord's developer portal.");
      await checkClientSecret(applicationId, clean, this.#options.apiBase, owner);
      sealed = await this.#options.vault.seal(secretContext(applicationId), clean);
    }
    const { rowCount } = await this.#options.db.query(
      "update discord_apps set client_secret = $2, updated_at = now() where application_id = $1 and owner = $3",
      [applicationId, sealed, owner],
    );
    if (!rowCount) throw new AppError("not_found", 404, "No such Discord application");
    return this.owned(owner, applicationId);
  }

  /**
   * Whether `uri` is among the app's OAuth2 redirects, as Discord says now. Only its owner can add one (on the app's
   * OAuth2 page); without it Discord refuses the install screen ("Invalid OAuth2 redirect_uri"). False when Discord
   * couldn't be asked.
   */
  async hasRedirect(applicationId: Snowflake, uri: string): Promise<boolean> {
    let app: RawApplication;
    try {
      const { rest } = await this.client(applicationId);
      app = await rest.get<RawApplication>("/applications/@me");
    } catch {
      return false;
    }
    await this.setOAuthRedirect(applicationId, app.redirect_uris).catch(error => {
      console.error(JSON.stringify({ type: "app_redirect_record_failed", app: applicationId, error: (error as Error).message }));
    });
    return app.redirect_uris?.includes(uri) ?? false;
  }

  /**
   * Make the app's own install link add its bot (installLinkUpdate): `permissions` are its bot's (botPermissions), the
   * basic ones while it runs none. Read first, sent only when it changes something. Never throws: a failure is logged
   * and the next release, move or new token tries again (scripts/apps-install-link.ts for every app at once).
   */
  async syncInstallLink(applicationId: Snowflake, permissions: bigint = BOT_PERMISSIONS, options: { userInstall?: boolean } = {}): Promise<InstallLinkSync> {
    let rest: DiscordRest;
    try {
      ({ rest } = await this.client(applicationId));
    } catch (error) {
      if (error instanceof AppUnavailable) return "unavailable";
      console.error(JSON.stringify({ type: "app_install_link_failed", app: applicationId, error: (error as Error).message }));
      return "failed";
    }
    try {
      const change = installLinkUpdate(await rest.get<RawApplication>("/applications/@me"), permissions, options);
      if (change.kind === "custom") {
        console.log(JSON.stringify({ type: "app_install_link_custom", app: applicationId }));
        return "custom";
      }
      if (change.kind === "current") return "current";
      await rest.patch("/applications/@me", { body: change.body, retries: 0 });
      console.log(JSON.stringify({ type: "app_install_link_set", app: applicationId, permissions: String(permissions), ...(options.userInstall ? { userInstall: true } : {}) }));
      return "updated";
    } catch (error) {
      console.error(JSON.stringify({ type: "app_install_link_failed", app: applicationId, error: discordFailure("Discord didn't take the install settings", error, applicationId) }));
      return "failed";
    }
  }

  /** The app's client secret, or null when none is set. Never log it. */
  async clientSecret(applicationId: Snowflake): Promise<string | null> {
    const { rows } = await this.#options.db.query<{ client_secret: string | null }>("select client_secret from discord_apps where application_id = $1", [applicationId]);
    const sealed = rows[0]?.client_secret;
    return sealed ? this.#options.vault.open(secretContext(applicationId), sealed) : null;
  }

  /** The secret stopped working (reset in the portal): forget it, so the bot's page picks channels itself again. */
  async dropClientSecret(applicationId: Snowflake): Promise<void> {
    await this.#options.db.query("update discord_apps set client_secret = null, updated_at = now() where application_id = $1", [applicationId]);
    console.error(JSON.stringify({ type: "app_client_secret_dropped", app: applicationId }));
  }

  /** An app of `owner`'s, or AppError not_found. */
  async owned(owner: string, applicationId: Snowflake): Promise<AppRecord> {
    const app = await this.get(owner, applicationId);
    if (!app) throw new AppError("not_found", 404, "No such Discord application");
    return app;
  }

  /** A ready app's client for its owner, or an AppError that says what to do. */
  async #ownedClient(owner: string, applicationId: Snowflake): Promise<AppClient> {
    const app = await this.owned(owner, applicationId);
    if (app.status === "deleted") throw new AppError("app_deleted", 409, "This application was deleted on Discord: remove it from camel bots.");
    if (app.status !== "ready") throw new AppError("invalid_token", 409, "This application needs a new bot token first.");
    return this.client(applicationId);
  }

  /** Read the app's profile, flags and Activity setup after changes in the Developer Portal. */
  async refresh(owner: string, applicationId: Snowflake): Promise<AppRecord> {
    const { rest } = await this.#ownedClient(owner, applicationId);
    let user: RawBotUser, app: RawApplication;
    try {
      [user, app] = await Promise.all([rest.get<RawBotUser>("/users/@me"), rest.get<RawApplication>("/applications/@me")]);
    } catch (error) {
      throw new AppError("discord", 502, discordFailure("Discord couldn't be asked", error, applicationId));
    }
    await this.#options.db.query(
      "update discord_apps set name = $2, avatar = $3, banner = $4, description = $5, flags = $6, public_key = $7, updated_at = now() where application_id = $1",
      [applicationId, user.username, user.avatar ?? null, user.banner ?? null, ownAboutMe(app.description), app.flags ?? 0, app.verify_key],
    );
    await this.setOAuthRedirect(applicationId, app.redirect_uris);
    let entryPoint: string | null | undefined;
    try {
      const commands = await rest.get<RawApplicationCommand[]>(`/applications/${applicationId}/commands`, { retries: 0 });
      entryPoint = commands.find(command => command.type === CommandType.PRIMARY_ENTRY_POINT)?.name ?? null;
    } catch (error) {
      console.error(JSON.stringify({ type: "app_entry_point_read_failed", app: applicationId, error: (error as Error).message }));
    }
    if (entryPoint !== undefined) await this.setEntryPoint(applicationId, entryPoint);
    return this.owned(owner, applicationId);
  }

  /**
   * Change what Discord shows: the bot user's name, avatar and banner (PATCH /users/@me), the application's description
   * (PATCH /applications/@me), and its presence: status and activity (the gateway sends it). Discord's refusals (a name taken or changed
   * too often) come back as they are, without retrying. The description Discord gets ends with the made-with line
   * (made-with.ts); a change to its name, avatar or banner adds the line when Discord's description hasn't it yet, or
   * has an earlier one. Its bot going without the line (`madeWithOff`), the description goes without it, and a change
   * to its name, avatar or banner takes off one Discord still has.
   */
  async updateProfile(owner: string, applicationId: Snowflake, input: AppProfileInput): Promise<AppRecord> {
    const user: Record<string, unknown> = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (name.length < 2 || name.length > 32) throw new AppError("discord", 400, "The name must be 2-32 characters");
      user.username = name;
    }
    if (input.avatar !== undefined) user.avatar = input.avatar === null ? null : checkImage(input.avatar, "avatar");
    if (input.banner !== undefined) user.banner = input.banner === null ? null : checkImage(input.banner, "banner");
    const activity = input.activity === undefined ? undefined : input.activity === null || !input.activity.trim() ? null : input.activity.trim();
    const url = input.activityUrl === undefined ? undefined : input.activityUrl?.trim() || null;
    if (containsToken(`${input.name ?? ""} ${input.description ?? ""} ${activity ?? ""} ${url ?? ""}`)) throw new AppError("token_in_text", 400, TOKEN_IN_PUBLIC_TEXT);
    if (activity && activity.length > MAX_ACTIVITY) throw new AppError("discord", 400, `The activity text must be at most ${MAX_ACTIVITY} characters`);
    checkPresence(input.presenceStatus, input.activityType, url);
    const current = await this.owned(owner, applicationId);
    // Not a new name that's a popular bot's or Discord's own (known-names.ts); the name the app has stays, however it's written.
    const known = typeof user.username === "string" ? newNameRefusal(user.username, current.name) : null;
    if (known) throw new AppError("known_name", 400, known.text);
    const description = input.description === undefined ? undefined : checkDescription(input.description);
    const type = input.activityType ?? current.activityType;
    // A link belongs to a stream: another type drops the one saved, and a stream needs one.
    const activityUrl = url !== undefined ? url : type === "streaming" ? current.activityUrl : null;
    if (activityUrl && type !== "streaming") throw new AppError("discord", 400, "Only a streaming activity has a link");
    if (type === "streaming" && !activityUrl) throw new AppError("discord", 400, "A streaming activity needs its stream's link (https; Discord shows twitch.tv and youtube.com streams)");
    const { rest } = await this.#ownedClient(owner, applicationId);
    // What a refusal names: the change it was for (a name has Discord's own limit of about two renames an hour).
    const pictures = [...(input.avatar !== undefined ? ["picture"] : []), ...(input.banner !== undefined ? ["banner"] : [])].join(" and ");
    const fail = (what: string) => (error: unknown): never => {
      if (error instanceof RateLimitedError) {
        const minutes = Math.ceil(error.retryAfterMs / 60_000);
        const limit = what === "name" ? `this bot's name (names can change about twice an hour)` : `this bot's ${what}`;
        throw new AppError("rate_limited", 429, `Discord is limiting changes to ${limit}. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
      }
      throw new AppError("discord", error instanceof DiscordApiError && error.status < 500 ? 400 : 502, discordMessage(error, { what: "Discord didn't change the bot's profile", app: applicationId }));
    };
    if (Object.keys(user).length) {
      const updated = await rest.patch<RawBotUser>("/users/@me", { body: user, retries: 0 }).catch(fail(input.name !== undefined ? "name" : pictures || "profile"));
      await this.#options.db.query("update discord_apps set name = $2, avatar = $3, banner = $4, updated_at = now() where application_id = $1",
        [applicationId, updated.username, updated.avatar ?? null, updated.banner ?? null]);
    }
    if (description !== undefined) {
      const line = await this.#madeWithFor(applicationId);
      await rest.patch<RawApplication>("/applications/@me", { body: { description: aboutMeForDiscord(description, "ownApp", line) }, retries: 0 }).catch(fail("About me"));
      await this.#options.db.query("update discord_apps set description = $2, updated_at = now() where application_id = $1", [applicationId, description]);
    } else if (Object.keys(user).length) {
      // Its name, picture or banner saved (the presence alone goes by the gateway: no call for it).
      await this.#addMadeWith(rest, current).catch((error) =>
        console.error(JSON.stringify({ type: "app_made_with_failed", app: applicationId, error: error instanceof Error ? error.message : String(error) })));
    }
    if (activity !== undefined || input.presenceStatus !== undefined || input.activityType !== undefined || url !== undefined) {
      await this.#options.db.query(
        "update discord_apps set activity = $2, presence_status = $3, activity_type = $4, activity_url = $5, updated_at = now() where application_id = $1",
        [applicationId, activity !== undefined ? activity : current.activity, input.presenceStatus ?? current.presenceStatus, type, activityUrl],
      );
    }
    return this.owned(owner, applicationId);
  }

  /**
   * Make sure the app's About me on Discord ends with the made-with line (made-with.ts), as a camel bot starts running
   * under it: made under it, or moved onto it. Returns whether it was sent. Only the owner acting does this: apps
   * connected before the line get it at their next profile save, never in a batch. A bot that goes without the line
   * (`madeWithOff`) gets its About me without it.
   */
  async addMadeWith(applicationId: Snowflake): Promise<boolean> {
    const app = await this.find(applicationId);
    if (!app || app.status !== "ready") return false;
    return this.#addMadeWith((await this.client(applicationId)).rest, app);
  }

  /**
   * Send the app's About me again with or without the made-with line, as its bot's goes now: its owner switched the
   * line off or on, their plan began or ended, or a renewal found too few credits (src/app/made-with-off.ts). One app,
   * as its owner's choice or their plan changes, never a batch of every app; a token that doesn't work, a rate limit
   * or Discord not answering is `unreachable`, for the caller to try again later. Never throws.
   */
  async matchMadeWith(applicationId: Snowflake): Promise<MadeWithMatch> {
    const app = await this.find(applicationId);
    if (!app || app.status === "deleted") return "none";
    if (app.status !== "ready") return "unreachable";
    try {
      return await this.#addMadeWith((await this.client(applicationId)).rest, app) ? "sent" : "same";
    } catch (error) {
      console.error(JSON.stringify({ type: "app_made_with_match_failed", app: applicationId, error: error instanceof Error ? error.message : String(error) }));
      return "unreachable";
    }
  }

  /**
   * Read the app's description from Discord, and send it again with the made-with line when it hasn't it (or has an
   * earlier one: it gets the current one). One too long for the line (from before it, or written in the developer
   * portal) is never cut: it's the owner's. It stays as it is, without the line, until they save one that fits
   * (Settings says so). Its bot going without the line, a line Discord has is taken off instead.
   */
  async #addMadeWith(rest: DiscordRest, app: AppRecord): Promise<boolean> {
    const shown = (await rest.get<RawApplication>("/applications/@me")).description ?? "";
    const own = ownAboutMe(shown).trim();
    if (!aboutMeFits(own, "ownApp")) {
      if (own !== app.description) await this.#options.db.query("update discord_apps set description = $2, updated_at = now() where application_id = $1", [app.applicationId, own]);
      return false;
    }
    const sent = aboutMeForDiscord(own, "ownApp", await this.#madeWithFor(app.applicationId));
    if (shown !== sent) await rest.patch<RawApplication>("/applications/@me", { body: { description: sent }, retries: 0 });
    if (shown !== sent || own !== app.description) {
      await this.#options.db.query("update discord_apps set description = $2, updated_at = now() where application_id = $1", [app.applicationId, own]);
    }
    return shown !== sent;
  }

  /**
   * The made-with line an own app's About me gets now. The line changed (camelBots to camelAI, made-with.ts), and a node
   * of a release from before takes only the old one off what it reads back from Discord: it would show the new one in
   * the owner's text, save it so, add its own after it (a name saved there), or leave it on an app camel left. So while
   * such a node is live alongside this release (a deploy's overlap), the line before goes out, which every node takes
   * off; that app gets the new one at its next save after. Only the overlap: once a rollback has only older nodes left,
   * none runs this. A node says which line it adds as it starts (node_started's `madeWith`, node.ts): one that hasn't
   * said yet, or whose start ops_events no longer keeps, counts as this release (MADE_WITH_GATE_SQL).
   */
  async #madeWithLine(applicationId: Snowflake): Promise<string> {
    const { rows } = await this.#options.db.query<{ older: boolean }>(MADE_WITH_GATE_SQL, [MADE_WITH_LINE]);
    if (!rows[0]?.older) return MADE_WITH_LINE;
    console.log(JSON.stringify({ type: "app_made_with_previous_line", app: applicationId }));
    return LEGACY_MADE_WITH_LINES[0]!;
  }

  /**
   * How the app's About me goes to Discord now: without the line while the bot it runs goes without it (paid credits,
   * `madeWithOff`: src/discord/made-with-off.ts), else with the line #madeWithLine says.
   */
  async #madeWithFor(applicationId: Snowflake): Promise<MadeWithOptions> {
    const { rows } = await this.#options.db.query<{ off: boolean }>(
      `select ${LINE_OFF_SQL("d.bot", "b.owner", this.#options.madeWithOff === true)} as off from discord_bots d join app_bots b using (bot) where d.app = $1`, [applicationId]);
    if (rows.some(row => row.off)) return { line: false };
    return { madeWith: await this.#madeWithLine(applicationId) };
  }

  /**
   * Take the made-with line off the app's About me, once no camel bot runs under it (its bot moved back to Camel's
   * app, or the app is being removed). The owner's text stays.
   */
  async removeMadeWith(applicationId: Snowflake): Promise<MadeWithRemoval> {
    const app = await this.find(applicationId);
    if (!app || app.status === "deleted") return "none";
    if (app.status !== "ready") return "unreachable";
    try {
      const { rest } = await this.client(applicationId);
      const shown = (await rest.get<RawApplication>("/applications/@me")).description ?? "";
      const own = ownAboutMe(shown);
      if (own === shown) return "none";
      await rest.patch("/applications/@me", { body: { description: own }, retries: 0 });
      return "removed";
    } catch (error) {
      console.error(JSON.stringify({ type: "app_made_with_removal_failed", app: applicationId, error: error instanceof Error ? error.message : String(error) }));
      return "unreachable";
    }
  }

  /**
   * Switch the Message Content intent on, as the developer portal's switch does. Discord lets an app do this itself
   * (the "limited" flag) until it needs Discord's privileged-intent review, by the users it reaches; then it applies
   * in the portal.
   */
  enableMessageContent(owner: string, applicationId: Snowflake): Promise<AppRecord> {
    return this.#enableIntent(owner, applicationId, AppFlags.GATEWAY_MESSAGE_CONTENT, AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED, "Message Content Intent");
  }

  /**
   * Switch the Server Members intent on (members joining and leaving, for a bot with `members`), the same way: by the
   * app itself until it needs Discord's review. Its gateway reconnects with it at the next reconcile (its intents
   * changed).
   */
  enableServerMembers(owner: string, applicationId: Snowflake): Promise<AppRecord> {
    return this.#enableIntent(owner, applicationId, AppFlags.GATEWAY_GUILD_MEMBERS, AppFlags.GATEWAY_GUILD_MEMBERS_LIMITED, "Server Members Intent");
  }

  /** Set a privileged intent's limited flag when the app has neither flag of it; the portal's switch is `portal`. */
  async #enableIntent(owner: string, applicationId: Snowflake, full: number, limited: number, portal: string): Promise<AppRecord> {
    const { rest } = await this.#ownedClient(owner, applicationId);
    try {
      const app = await rest.get<RawApplication>("/applications/@me");
      const flags = app.flags ?? 0;
      if (!(flags & (full | limited))) {
        const updated = await rest.patch<RawApplication>("/applications/@me", { body: { flags: flags | limited }, retries: 0 });
        await this.setFlags(applicationId, updated.flags ?? flags | limited);
      } else await this.setFlags(applicationId, flags);
    } catch (error) {
      // Refused: switch it on in the portal instead. Anything else (no answer, a rate limit): try again.
      if (error instanceof DiscordApiError) {
        throw new AppError("discord", 400, `Discord didn't switch it on: ${discordMessage(error).replace(/\.$/, "")}. Switch on ${portal} on the application's Bot page instead.`);
      }
      throw new AppError("discord", 502, `${discordMessage(error, { what: "Discord didn't switch it on", app: applicationId })}.`);
    }
    return this.owned(owner, applicationId);
  }

  /** The servers the app's bot is in, as Discord says now (up to 200). */
  async botGuilds(owner: string, applicationId: Snowflake): Promise<Array<{ id: Snowflake; name: string; memberCount?: number }>> {
    const { rest } = await this.#ownedClient(owner, applicationId);
    try {
      // With Discord's approximate member counts: an Activity on an unverified app opens only in servers under 25.
      const guilds = await rest.get<Array<{ id: Snowflake; name: string; approximate_member_count?: number }>>("/users/@me/guilds", { query: { limit: 200, with_counts: true } });
      return guilds.map((guild) => ({ id: guild.id, name: guild.name, ...(typeof guild.approximate_member_count === "number" ? { memberCount: guild.approximate_member_count } : {}) }));
    } catch (error) {
      throw new AppError("discord", 502, discordFailure("Discord couldn't list the bot's servers", error, applicationId));
    }
  }

  /**
   * Record how the connection of token `generation` is doing, when it changed (a newer token's connection is left alone).
   * `since` moves only when the state does.
   */
  async setGateway(applicationId: Snowflake, generation: number, state: AppGateway["state"], detail: string | null = null): Promise<void> {
    const { rowCount } = await this.#options.db.query(
      `update discord_apps set gateway_detail = $4,
         gateway_since = case when gateway_state is distinct from $3 then now() else gateway_since end, gateway_state = $3
       where application_id = $1 and token_generation = $2 and (gateway_state is distinct from $3 or gateway_detail is distinct from $4)`,
      [applicationId, generation, state, detail],
    );
    // Each change, for operations (src/ops: reconnect loops, the app's last gateway event).
    if (rowCount) await opsEvent(this.#options.db, "app_gateway", applicationId, { state, detail });
  }

  /**
   * Record why the app's slash commands and buttons don't reach its bot (null: they do), as the token of `generation`
   * found it (a newer token's check is left alone). Logged when it changes.
   */
  async setCommandsProblem(applicationId: Snowflake, generation: number, problem: CommandsProblem | null): Promise<void> {
    const { rowCount } = await this.#options.db.query(
      `update discord_apps set commands_problem_kind = $3, commands_problem = $4
       where application_id = $1 and token_generation = $2 and (commands_problem_kind is distinct from $3 or commands_problem is distinct from $4)`,
      [applicationId, generation, problem?.kind ?? null, problem?.detail ?? null],
    );
    if (rowCount) console.log(JSON.stringify({ type: "app_commands_problem", app: applicationId, kind: problem?.kind ?? null }));
  }

  /**
   * Record that Discord refused the app's commands as a release sent them (null: it took them), unless its endpoint is
   * the problem (that one is the gateway check's to set and clear).
   */
  async setRegistrationProblem(applicationId: Snowflake, generation: number, detail: string | null): Promise<void> {
    const { rowCount } = detail === null
      ? await this.#options.db.query("update discord_apps set commands_problem_kind = null, commands_problem = null where application_id = $1 and token_generation = $2 and commands_problem_kind = 'registration'", [applicationId, generation])
      : await this.#options.db.query(
          `update discord_apps set commands_problem_kind = 'registration', commands_problem = $3
           where application_id = $1 and token_generation = $2 and commands_problem_kind is distinct from 'endpoint' and commands_problem is distinct from $3`,
          [applicationId, generation, detail],
        );
    if (rowCount) console.log(JSON.stringify({ type: "app_commands_problem", app: applicationId, kind: detail === null ? null : "registration" }));
  }

  /** Record the name of the app's Activity entry point command (null: none). */
  async setEntryPoint(applicationId: Snowflake, name: string | null): Promise<void> {
    await this.#options.db.query("update discord_apps set entry_point_command = $2 where application_id = $1 and entry_point_command is distinct from $2", [applicationId, name]);
  }

  /** Keep the last redirects Discord showed us. It can leave the field out. */
  async setOAuthRedirect(applicationId: Snowflake, uris: string[] | undefined): Promise<void> {
    if (!uris) return;
    const callback = new URL("/auth/install/callback", this.#options.publicUrl).toString();
    const state = uris.includes(callback) ? "ours" : uris.length ? "other" : "none";
    await this.#options.db.query("update discord_apps set oauth_redirect = $2 where application_id = $1 and oauth_redirect is distinct from $2", [applicationId, state]);
  }

  /** Record what Discord said of the app's flags (the gateway learns them again after a 4014). */
  async setFlags(applicationId: Snowflake, flags: number): Promise<void> {
    await this.#options.db.query("update discord_apps set flags = $2, updated_at = now() where application_id = $1", [applicationId, flags]);
  }

  /**
   * Forget an app the owner no longer wants (deleted on Discord, or not). It must serve no bot (Bots.removeApp moves
   * its bot off first). Its interactions endpoint and global commands are removed when its token still works, and its
   * made-with line apart (removeMadeWith: `unreachable` when it couldn't be, so its owner is told); the sealed token goes
   * with the row, and its gateway goes at the next reconcile.
   */
  async remove(owner: string, applicationId: Snowflake): Promise<{ madeWith: MadeWithRemoval }> {
    const app = await this.get(owner, applicationId);
    if (!app) throw new AppError("not_found", 404, "No such Discord application");
    if (app.bot) throw new AppError("attached", 409, "A bot runs under this application: move it back to Camel's app first.");
    if (app.status === "ready") {
      try {
        const { rest } = await this.client(applicationId);
        // Its Activity entry point stays: Discord's, and refused in a bulk overwrite without it (50240).
        const commands = (await rest.get<Array<{ type?: number }>>(`/applications/${applicationId}/commands`)) ?? [];
        await rest.put(`/applications/${applicationId}/commands`, { body: commands.filter((command) => command.type === CommandType.PRIMARY_ENTRY_POINT) });
        await rest.patch("/applications/@me", { body: { interactions_endpoint_url: null } });
      } catch (error) {
        console.error(JSON.stringify({ type: "app_cleanup_failed", app: applicationId, error: error instanceof Error ? error.message : String(error) }));
      }
    }
    // The made-with line goes with camel, in a try of its own: its About me goes back to the owner's own text.
    const madeWith = await this.removeMadeWith(applicationId);
    await this.#options.db.query("delete from discord_apps where application_id = $1 and owner = $2 and not exists (select 1 from discord_bots where app = $1)", [applicationId, owner]);
    this.#clients.delete(applicationId);
    this.#options.readyAppCache?.delete(applicationId);
    return { madeWith };
  }

  #rest(token: string, onUnauthorized?: () => void, app?: string): DiscordRest {
    return new DiscordRest({ token, ...(app ? { dmStops: new AppDmStops(this.#options.db, app) } : {}), ...(this.#options.apiBase ? { baseUrl: this.#options.apiBase } : {}), ...(onUnauthorized ? { onUnauthorized } : {}) });
  }
}
