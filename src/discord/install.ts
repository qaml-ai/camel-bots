/**
 * Adding a bot to a server: one OAuth redirect with the `bot` and `applications.commands` scopes (plus `identify`, so
 * we know who installed it), and the redirect handler that reads the guild that comes back. Discord's screen picks the
 * server; the channel is picked on the bot's page after, where we list the channels the app can see (a voice bot that
 * reads no channel needs none: shared/next-steps.ts). The same link works when the app is in the server already.
 *
 * Until 2026-10-18 the link asked for `webhook.incoming` too, only for Discord's channel picker on its screen: people
 * read its "pick a channel for a webhook" as adding a webhook. Without it, `identify` still needs the code grant
 * (`response_type=code`), so the app's client secret and our redirect URI registered with the app stay required.
 *
 * The bot's permissions are the minimum the host's actions need:
 * - VIEW_CHANNEL: see the bound channels (receive their messages; reply in them).
 * - SEND_MESSAGES: `ctx.reply` to messages and `ctx.discord.send`.
 * - SEND_MESSAGES_IN_THREADS: the same inside threads.
 * - EMBED_LINKS: without it Discord drops a bot's embeds.
 * - READ_MESSAGE_HISTORY: replying to a message (a message reference) and reacting to existing messages.
 * - ADD_REACTIONS: `ctx.discord.react` (adding a new emoji to a message).
 * Interaction responses (slash commands, buttons) need none of these. Nothing to manage, mention @everyone or roles,
 * or attach files.
 *
 * A bot on the shared app asks for SHARED_APP_PERMISSIONS too (Change Nickname and Manage Webhooks, for its look in
 * Discord). A bot whose manifest has `channels` asks for CHANNEL_PERMISSIONS too, one with `moderation` MODERATION_PERMISSIONS,
 * one with `roles` ROLE_PERMISSIONS, one with `messages` MESSAGE_PERMISSIONS, one with `manageChannels`
 * MANAGE_CHANNEL_PERMISSIONS, one with `manageRoles` MANAGE_ROLE_PERMISSIONS, one with `mentionEveryone`
 * MENTION_PERMISSIONS, one with `moveMembers` MOVE_PERMISSIONS, one with `manageExpressions`
 * EXPRESSION_PERMISSIONS, one with `pins` PIN_PERMISSIONS, one with `scheduledEvents` EVENT_PERMISSIONS, one with `manageEvents`
 * MANAGE_EVENT_PERMISSIONS, one with `audit` AUDIT_PERMISSIONS, one with `invites` INVITE_PERMISSIONS and one with
 * `listen` LISTEN_PERMISSIONS, one with `speak` SPEAK_PERMISSIONS, and only they (`botPermissions`): its servers see them on Discord's screen.
 */

import { timingSafeEqual } from "node:crypto";
import type { Snowflake } from "../types.ts";
import { Permissions, isSnowflake } from "./api.ts";
import { guardedFetch, lacksScope } from "./invalid-requests.ts";

export const BOT_PERMISSIONS =
  Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.SEND_MESSAGES_IN_THREADS | Permissions.EMBED_LINKS | Permissions.READ_MESSAGE_HISTORY | Permissions.ADD_REACTIONS;

/**
 * What `channels` adds (ctx.discord.createThread and the rest, src/discord/host.ts):
 * - CREATE_PRIVATE_THREADS, CREATE_PUBLIC_THREADS: make threads in its channels.
 * - MANAGE_THREADS: archive, lock and rename them, and remove their members.
 * - MANAGE_CHANNELS: make and delete channels, with their overwrites set as they are made.
 * Not Manage Roles: changing a channel's overwrites after it is made needs `roles` too.
 */
export const CHANNEL_PERMISSIONS =
  Permissions.CREATE_PRIVATE_THREADS | Permissions.CREATE_PUBLIC_THREADS | Permissions.MANAGE_THREADS | Permissions.MANAGE_CHANNELS;

/**
 * What `moderation` adds (ctx.discord.kick, ban, unban, timeout, setNickname): Kick Members, Ban Members, Moderate
 * Members, Manage Nicknames.
 */
export const MODERATION_PERMISSIONS = Permissions.KICK_MEMBERS | Permissions.BAN_MEMBERS | Permissions.MODERATE_MEMBERS | Permissions.MANAGE_NICKNAMES;

/** What `messages` adds (ctx.discord.deleteMessage and deleteMessages: anyone's messages): Manage Messages. A DM needs none. */
export const MESSAGE_PERMISSIONS = Permissions.MANAGE_MESSAGES;

/**
 * What `roles` adds (ctx.discord.addRole and the rest): Manage Roles, to give and take roles below the app's own, make
 * roles, and (with `channels`) change the overwrites of the channels it made.
 */
export const ROLE_PERMISSIONS = Permissions.MANAGE_ROLES;

/**
 * What `manageChannels` adds (ctx.discord.editChannel, lockChannel, cloneChannel, deleteChannel and setPermissions on
 * any channel in its servers): Manage Channels, and Manage Roles (Discord's "Manage Permissions" on a channel).
 */
export const MANAGE_CHANNEL_PERMISSIONS = Permissions.MANAGE_CHANNELS | Permissions.MANAGE_ROLES;

/** What `manageRoles` adds (ctx.discord.editRole and deleteRole on any role below the app's own): Manage Roles. */
export const MANAGE_ROLE_PERMISSIONS = Permissions.MANAGE_ROLES;

/**
 * What `mentionEveryone` adds (its messages ping @everyone and @here, and roles nobody may mention, with
 * `mentionRoles`): Mention Everyone. `mentionRoles` alone pings roles anyone may mention, which needs nothing.
 */
export const MENTION_PERMISSIONS = Permissions.MENTION_EVERYONE;

/**
 * What `manageExpressions` adds (ctx.discord.createEmoji, createSticker, and deleting any emoji or sticker): Create
 * Expressions, and Manage Expressions for those someone else made.
 */
export const EXPRESSION_PERMISSIONS = Permissions.CREATE_GUILD_EXPRESSIONS | Permissions.MANAGE_GUILD_EXPRESSIONS;

/** What `pins` adds (ctx.discord.pin, unpin): Pin Messages, which Discord split from Manage Messages in 2025. */
export const PIN_PERMISSIONS = Permissions.PIN_MESSAGES;

/** What `scheduledEvents` adds (ctx.discord.createScheduledEvent, and changing the app's own events): Create Events. */
export const EVENT_PERMISSIONS = Permissions.CREATE_EVENTS;

/** What `manageEvents` adds (changing and deleting anyone's scheduled events): Manage Events, and Create Events. */
export const MANAGE_EVENT_PERMISSIONS = Permissions.MANAGE_EVENTS | Permissions.CREATE_EVENTS;

/** What `audit` adds (ctx.discord.fetchAuditLog, and the audit log entries Discord sends as they are made): View Audit Log. */
export const AUDIT_PERMISSIONS = Permissions.VIEW_AUDIT_LOG;

/** What `invites` adds (ctx.discord.listInvites): Manage Server, the permission Discord asks to read a server's invites. */
export const INVITE_PERMISSIONS = Permissions.MANAGE_GUILD;

/**
 * What `moveMembers` adds (ctx.discord.moveMember): Move Members, and Connect, which Discord asks of an app moving
 * someone into a voice channel.
 */
export const MOVE_PERMISSIONS = Permissions.MOVE_MEMBERS | Permissions.CONNECT;

/** What `joinServers` adds (ctx.discord.addToServer): Create Invite, which Discord asks of an app adding someone to a server. */
export const JOIN_PERMISSIONS = Permissions.CREATE_INSTANT_INVITE;

/**
 * What `listen` adds (ctx.voice.join): Connect, to join a voice channel. It joins muted, so not Speak; the notice that
 * it is transcribing goes in the voice channel's chat with Send Messages, which every bot asks for.
 */
export const LISTEN_PERMISSIONS = Permissions.CONNECT;

/** What `speak` adds: Speak, to talk (its realtime voice model) in the voice channel it joined. */
export const SPEAK_PERMISSIONS = Permissions.SPEAK;

/**
 * What a bot on the shared app adds: Change Nickname, so the app can take on the server's identity bot's name there
 * (its server profile, server-profiles.ts; the picture, banner and bio need no permission; usually granted already, to
 * @everyone, by Discord's defaults), and Manage Webhooks, so in a server with several camel bots each posts under its
 * own name and picture (personas.ts).
 */
export const SHARED_APP_PERMISSIONS = Permissions.CHANGE_NICKNAME | Permissions.MANAGE_WEBHOOKS;

/** The permissions to ask a server for, for a bot with this manifest (its newest version's), on the shared app or its own. */
export function botPermissions(manifest: { channels?: boolean; moderation?: boolean; roles?: boolean; messages?: boolean; manageChannels?: boolean; manageRoles?: boolean; audit?: boolean; invites?: boolean; listen?: boolean; speak?: boolean; joinServers?: boolean; mentionEveryone?: boolean; moveMembers?: boolean ;
  manageExpressions?: boolean; pins?: boolean; scheduledEvents?: boolean; manageEvents?: boolean } | null | undefined,
  options: { sharedApp?: boolean } = {}): bigint {
  return BOT_PERMISSIONS | (options.sharedApp ? SHARED_APP_PERMISSIONS : 0n) | (manifest?.channels ? CHANNEL_PERMISSIONS : 0n) | (manifest?.moderation ? MODERATION_PERMISSIONS : 0n) | (manifest?.roles ? ROLE_PERMISSIONS : 0n)
    | (manifest?.messages ? MESSAGE_PERMISSIONS : 0n) | (manifest?.manageChannels ? MANAGE_CHANNEL_PERMISSIONS : 0n) | (manifest?.audit ? AUDIT_PERMISSIONS : 0n)
    | (manifest?.invites ? INVITE_PERMISSIONS : 0n) | (manifest?.listen ? LISTEN_PERMISSIONS : 0n)
    | (manifest?.speak ? SPEAK_PERMISSIONS : 0n) | (manifest?.joinServers ? JOIN_PERMISSIONS : 0n)
    | (manifest?.manageRoles ? MANAGE_ROLE_PERMISSIONS : 0n) | (manifest?.mentionEveryone ? MENTION_PERMISSIONS : 0n)
    | (manifest?.moveMembers ? MOVE_PERMISSIONS : 0n)
    | (manifest?.manageExpressions ? EXPRESSION_PERMISSIONS : 0n) | (manifest?.pins ? PIN_PERMISSIONS : 0n)
    | (manifest?.scheduledEvents ? EVENT_PERMISSIONS : 0n) | (manifest?.manageEvents ? MANAGE_EVENT_PERMISSIONS : 0n);
}

/** What a bot's servers are asked for beyond the basics, by name: for messages that say what is missing. */
export function permissionNames(permissions: bigint): string[] {
  const names: Array<[bigint, string]> = [
    [Permissions.MANAGE_CHANNELS, "Manage Channels"], [Permissions.MANAGE_THREADS, "Manage Threads"], [Permissions.CREATE_PUBLIC_THREADS, "Create Public Threads"],
    [Permissions.CREATE_PRIVATE_THREADS, "Create Private Threads"], [Permissions.KICK_MEMBERS, "Kick Members"], [Permissions.BAN_MEMBERS, "Ban Members"],
    [Permissions.MODERATE_MEMBERS, "Timeout Members"], [Permissions.MANAGE_NICKNAMES, "Manage Nicknames"], [Permissions.MANAGE_ROLES, "Manage Roles"],
    [Permissions.MANAGE_MESSAGES, "Manage Messages"], [Permissions.CHANGE_NICKNAME, "Change Nickname"],
    [Permissions.MANAGE_WEBHOOKS, "Manage Webhooks"], [Permissions.VIEW_AUDIT_LOG, "View Audit Log"], [Permissions.MANAGE_GUILD, "Manage Server"],
    [Permissions.CONNECT, "Connect"], [Permissions.SPEAK, "Speak"], [Permissions.CREATE_INSTANT_INVITE, "Create Invite"],
    [Permissions.MENTION_EVERYONE, "Mention Everyone"], [Permissions.MOVE_MEMBERS, "Move Members"],
    [Permissions.CREATE_GUILD_EXPRESSIONS, "Create Expressions"], [Permissions.MANAGE_GUILD_EXPRESSIONS, "Manage Expressions"],
    [Permissions.PIN_MESSAGES, "Pin Messages"], [Permissions.CREATE_EVENTS, "Create Events"], [Permissions.MANAGE_EVENTS, "Manage Events"],
  ];
  return names.filter(([bit]) => (permissions & bit) !== 0n).map(([, name]) => name);
}

/**
 * The link that adds an app's bot to a server, or (in a server it is in) grants it `permissions` there: Discord's
 * screen without a redirect, for someone who manages the server.
 */
export function grantUrl(applicationId: Snowflake, guildId?: Snowflake, permissions: bigint = BOT_PERMISSIONS): string {
  const url = new URL("https://discord.com/oauth2/authorize");
  url.searchParams.set("client_id", applicationId);
  url.searchParams.set("scope", "bot applications.commands");
  url.searchParams.set("permissions", String(permissions));
  url.searchParams.set("integration_type", "0");
  if (guildId) {
    url.searchParams.set("guild_id", guildId);
    url.searchParams.set("disable_guild_select", "true");
  }
  return url.toString();
}

export const INSTALL_SCOPES = ["bot", "applications.commands", "identify"] as const;

export function installUrl(options: {
  clientId: Snowflake;
  redirectUri: string;
  /** An unguessable value tied to the user's session (CSRF); checked by `readInstallRedirect`. */
  state: string;
  /** Preselect a server in Discord's picker: only one the person picked here (else Discord's own dropdown, nothing picked). */
  guildId?: Snowflake;
  /** Keep the user from picking another server than `guildId` (else it is only a suggestion). */
  lockGuild?: boolean;
  scopes?: readonly string[];
  permissions?: bigint;
}): string {
  if (options.state.length < 16) throw new Error("state must be an unguessable value of at least 16 characters");
  const url = new URL("https://discord.com/oauth2/authorize");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("scope", (options.scopes ?? INSTALL_SCOPES).join(" "));
  url.searchParams.set("permissions", String(options.permissions ?? BOT_PERMISSIONS));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("state", options.state);
  // Install to a server (not to the user).
  url.searchParams.set("integration_type", "0");
  if (options.guildId) {
    url.searchParams.set("guild_id", options.guildId);
    if (options.lockGuild !== false) url.searchParams.set("disable_guild_select", "true");
  }
  return url.toString();
}

export type InstallRedirect =
  | { ok: true; code: string; guildId: Snowflake; permissions: bigint | null }
  | { ok: false; error: string };

function sameState(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Read the redirect Discord sends back (`?code&state&guild_id&permissions`, or `?error`). The `guild_id` here is only a
 * hint, since anyone can edit a URL: `completeInstall` takes the guild from Discord's token response instead.
 */
export function readInstallRedirect(url: URL | string, expectedState: string): InstallRedirect {
  const params = new URL(url).searchParams;
  const error = params.get("error");
  if (error) return { ok: false, error: error === "access_denied" ? "The install was cancelled." : `Discord said: ${params.get("error_description") ?? error}` };
  const state = params.get("state");
  if (!state || !sameState(state, expectedState)) return { ok: false, error: "This install link expired. Start again." };
  const code = params.get("code");
  const guildId = params.get("guild_id");
  if (!code || !isSnowflake(guildId)) return { ok: false, error: "Discord didn't say which server the bot was added to." };
  const permissions = params.get("permissions");
  return { ok: true, code, guildId, permissions: permissions && /^\d+$/.test(permissions) ? BigInt(permissions) : null };
}

/** Discord refused to exchange the install code: its HTTP status and its error code (`invalid_grant`: used or expired). */
export class InstallExchangeError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, code: string | null) {
    super(code === "invalid_grant" ? "Discord says this install already finished or took too long. Start again." : `Discord refused the install code (${status}${code ? `: ${code}` : ""})`);
    this.name = "InstallExchangeError";
    this.status = status;
    this.code = code;
  }
}

/** The server the bot was added to, as Discord's token response says. */
export interface InstalledGuild {
  id: Snowflake;
  name: string | null;
  iconUrl: string | null;
  /** Where Discord posts its system messages (joins, boosts): a channel to suggest. */
  systemChannelId: Snowflake | null;
}

/**
 * Whose install a call to Discord is, for the guard on its refused requests (invalid-requests.ts guardedFetch): `install`
 * for a bot's owner's link, `public-install` for a public link's, and `actor` the network it came from (a link's state
 * can be replayed while it lasts, so never the link or its owner). A flood through one holds that class, or that
 * network, and never the node's bots.
 */
export interface InstallGuard {
  who: "install" | "public-install";
  actor?: string | null;
}

/**
 * Exchange the code. With the `bot` scope, Discord's token response names the guild the bot joined (the full guild),
 * which is the one to trust; with `identify`, the access token tells who installed it. `legacyWebhook`: a link made
 * before `webhook.incoming` was dropped (they live 30 minutes) still brings the webhook Discord made in the channel
 * picked on its screen; the caller deletes it (deleteInstallWebhook) and may take that channel as picked. Held by the
 * guard (`guard`, by default an owner's `install`), it rejects with DiscordHeldError, as Discord not answering does.
 */
export async function completeInstall(options: {
  clientId: Snowflake;
  clientSecret: string;
  redirectUri: string;
  code: string;
  /** The redirect's `guild_id`, which must match. */
  guildId: Snowflake;
  apiBase?: string;
  timeoutMs?: number;
  guard?: InstallGuard;
}): Promise<{ guildId: Snowflake; guildName: string | null; guild: InstalledGuild; permissions: bigint | null; installer: { id: Snowflake; name: string } | null; legacyWebhook: LegacyWebhook | null }> {
  const base = (options.apiBase ?? "https://discord.com/api/v10").replace(/\/$/, "");
  const signal = AbortSignal.timeout(options.timeoutMs ?? 10_000);
  const guard = options.guard ?? { who: "install" };
  const response = await guardedFetch({ ...guard, route: "POST /oauth2/token" }, `${base}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString("base64")}` },
    body: new URLSearchParams({ grant_type: "authorization_code", code: options.code, redirect_uri: options.redirectUri }),
    signal,
  });
  if (!response.ok) {
    // Discord's error code (invalid_grant, invalid_client, …) says why; its body never carries a secret.
    const said = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new InstallExchangeError(response.status, typeof said?.error === "string" ? said.error.slice(0, 60) : null);
  }
  const token = (await response.json()) as {
    access_token?: string;
    scope?: unknown;
    guild?: { id?: string; name?: string; icon?: string | null; system_channel_id?: string | null; roles?: Array<{ managed?: boolean; tags?: { bot_id?: string }; permissions?: string }> };
    webhook?: { id?: string; token?: string; channel_id?: string; guild_id?: string };
  };
  const guildId = token.guild?.id;
  if (!isSnowflake(guildId)) throw new Error("Discord's token response has no guild (was the bot scope requested?)");
  if (guildId !== options.guildId) throw new Error("the server in the redirect doesn't match the server the bot was added to");
  const icon = token.guild?.icon;
  const system = token.guild?.system_channel_id;
  const guild: InstalledGuild = {
    id: guildId, name: token.guild?.name ?? null,
    iconUrl: typeof icon === "string" && /^(a_)?[0-9a-f]{32}$/.test(icon) ? `https://cdn.discordapp.com/icons/${guildId}/${icon}.png` : null,
    systemChannelId: isSnowflake(system) ? system : null,
  };
  const hook = token.webhook;
  let legacyWebhook: LegacyWebhook | null = null;
  if (hook && isSnowflake(hook.id) && typeof hook.token === "string" && isSnowflake(hook.channel_id) && (hook.guild_id === undefined || hook.guild_id === guildId)) {
    legacyWebhook = { channelId: hook.channel_id, webhook: { id: hook.id, token: hook.token } };
  }
  let installer: { id: Snowflake; name: string } | null = null;
  // Not without `identify` (scopes trimmed on Discord's screen, invalid-requests.ts lacksScope): the installer is then
  // unknown, as with no token.
  if (token.access_token && !lacksScope(token.scope, "identify")) {
    const me = await guardedFetch({ ...guard, route: "GET /users/@me", issued: true }, `${base}/users/@me`, { headers: { authorization: `Bearer ${token.access_token}` }, signal });
    if (me.ok) {
      const user = (await me.json()) as { id: string; username: string; global_name?: string | null };
      installer = { id: user.id, name: user.global_name || user.username };
    }
  }
  const role = token.guild?.roles?.find(role => role.managed && role.tags?.bot_id === options.clientId);
  const permissions = role?.permissions && /^\d+$/.test(role.permissions) ? BigInt(role.permissions) : null;
  return { guildId, guildName: guild.name, guild, permissions, installer, legacyWebhook };
}

/**
 * The webhook an install link made before 2026-10-18 brings (`webhook.incoming`), in the channel picked on Discord's
 * screen. Remove with deleteInstallWebhook once no such link can come back (they lived 30 minutes).
 */
export interface LegacyWebhook {
  channelId: Snowflake;
  webhook: { id: Snowflake; token: string };
}

/**
 * Delete a legacy link's webhook (LegacyWebhook). Nothing posts through it (bots answer as their bot user), so keeping
 * it would only leave a credential to guard and an extra entry in the channel's Integrations. Its token authorizes the
 * delete; a failure is the caller's to log.
 */
export async function deleteInstallWebhook(webhook: { id: Snowflake; token: string }, options: { apiBase?: string; timeoutMs?: number; guard?: InstallGuard } = {}): Promise<void> {
  const base = (options.apiBase ?? "https://discord.com/api/v10").replace(/\/$/, "");
  // Its route names no id or token: it is counted and logged.
  const response = await guardedFetch({ ...(options.guard ?? { who: "install" }), route: "DELETE /webhooks/:id/:token" }, `${base}/webhooks/${webhook.id}/${encodeURIComponent(webhook.token)}`,
    { method: "DELETE", signal: AbortSignal.timeout(options.timeoutMs ?? 10_000) });
  // Gone already (the user deleted it, say) is as good.
  if (!response.ok && response.status !== 404) throw new Error(`Discord didn't delete the install webhook (${response.status})`);
}
