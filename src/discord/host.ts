/**
 * The Discord part of `BotHost` for one event: `ctx.reply`, `ctx.discord.send/edit/react`. Everything a bot passes is
 * untrusted: messages are validated (validate.ts), custom ids namespaced to the bot, channels limited to the bot's bound
 * channels and the event's own channel, edits limited to the bot's own messages (all bots share one Discord user, so
 * the directory's ledger tells them apart), and every action counts against a per-event cap and a per-bot rate.
 */

import { attachPictures, hasPictures, PictureReads } from "./pictures.ts";
import type { PagePictures } from "../api/page-pictures.ts";
import { camelRuleMessage, choseForDm, hasDmInvite, type CamelRule } from "./camel-app-rules.ts";
import { AppDmsStopped } from "./dm-stops.ts";
import { lookupChannel, serverChannelIds } from "./channel-lookups.ts";
import { hasPublicServers, publicPermissions, requirePublicCapability, type PublicConsent } from "./public-consent.ts";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  AddToServerOptions, AuditEntry, AuditLogOptions, AuthorizeLinkOptions, BanOptions, Invite, MemberListOptions, MemberPresence, ServerInfo, BotEvent, BotHost, ChannelEdit, ChannelInfo, ChannelOptions, ChannelPermissions, CloneOptions, CommandPermission, EventOutcome, FetchedMessage, GuildMember, GuildRole, ModerationOptions, OutgoingMessage,
  PermissionTarget, RoleEdit, RoleOptions, Snowflake, ThreadEdit, ThreadOptions,
  EmojiOptions, PinListOptions, PinnedMessage, ScheduledEvent, ScheduledEventEdit, ScheduledEventOptions, ServerEmoji, ServerSticker, StickerOptions,
} from "../types.ts";
import { MessageFlags, Permissions, THREAD_TYPES, isObfuscated, isSnowflake, snowflakeTime, type RawMessage } from "./api.ts";
import { channelPermissions } from "./reach.ts";
import type { BotDirectory, CreatedChannel, ModerationAction } from "./directory.ts";
import { botPermissions, grantUrl } from "./install.ts";
import {
  HIDE_BITS, HostError, LOCK_BITS, MANAGE_LIMITS, MEMBER_ALLOW, NEW_CHANNEL_TYPES, SELF_ALLOW, VOICE_TYPES, auditEntry, channelInfo, channelName, checkAuditLog, checkBan, checkMemberList, invite, keptName, serverInfo,
  type RawAuditEntry, type RawGuild, type RawInvite, checkChannelEdit, checkChannelOptions, checkClone, checkFetch, checkMessageIds, checkModeration,
  checkNickname, checkPermissions, checkRoleEdit, checkRoleOptions, checkTarget, checkThreadEdit, checkThreadOptions, checkTimeout, fetchedMessage, guildMember, guildRole,
  notAddedMessage, pageCallChannel, pageCaller, requireCapability, snowflake, type Capability, channelListing, memberPermissions, checkPinList,
} from "./manage.ts";
import { checkEmojiOptions, checkStickerOptions, emojiId, serverEmoji, serverSticker, type RawEmoji, type RawSticker } from "./expressions.ts";
import { EVENT_LIMITS, EntityType, STATUS_CODES, checkScheduledEvent, scheduledEvent, type CheckedEvent, type RawScheduledEvent } from "./scheduled-events.ts";
import { sendDepth } from "./hear-bots.ts";
import { BREAKER_DEFAULTS, DESTRUCTIVE, PUBLIC_DESTRUCTIVE, actionsOf, breakerMessage, withOwnerLimits, type BreakerLimits, type DestructiveKind } from "./breaker.ts";
import { SAFETY_DEFAULTS, SAFETY_RATE_CEILING, moderationRate, safetyRateCeiling, type SafetyLimits } from "../shared/safety-limits.ts";
import { PersonaGone, asPersonaReply, replyLine, type Persona, type Personas } from "./personas.ts";
import { DiscordApiError, RateLimitedError, finalDmRefusal, isUnknownWebhook, type DiscordRest, type RequestOptions } from "./rest.ts";
import type { ThreadMap } from "./threads.ts";
import { AUTHORIZE_DATA_MAX, AuthorizationError, type BotAuthorizations } from "./authorizations.ts";
import type { DmCounter, DmKind } from "./dm-counts.ts";
import { CANT_READ, withNameLine, withNameLineEdit } from "./dm-line.ts";
import type { DmChat, DmSender } from "./dm-chat.ts";
import { EPHEMERAL_ONLY, ValidationError, editBody, ephemeralOf, isLayout, parseEmoji, splitContent, toDiscordMessage, type DiscordMessagePayload } from "./validate.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { serverCommandCaller, serverCommandPaths, type ServerCommands } from "./server-commands.ts";
import type { BotModal, ServerCommand } from "../types.ts";
import { unionWindows } from "../shared/time-windows.ts";

class CamelRuleError extends HostError {
  constructor(rule: CamelRule) { super(camelRuleMessage[rule]); }
}

/** When a busy page call may ask again (ms): when what refused has room, held to 1 to 10 s (the share's window). */
export const pageRetryAfterMs = (ms: number): number => Math.min(10_000, Math.max(1_000, Math.ceil(ms)));

/**
 * The refusal past a page's share, a viewer's slice or a cap's half (PAGE_BUSY's words), with when to ask again. A
 * handler sees its words alone; a page lookup's (Dispatcher.pageMember) reaches the page routes as itself, which answer
 * it busy (src/api/page-routes.ts `present`).
 */
export class PageBusyError extends HostError {
  readonly retryAfterMs: number;
  constructor(ms: number) {
    super(PAGE_BUSY);
    this.retryAfterMs = pageRetryAfterMs(ms);
  }
}

export { HostError };

/** How often a SendLimiter's wait asks again how long it may wait. */
const WAIT_TICK_MS = 250;

/** A sliding-window cap on Discord actions per bot, shared by all of a bot's events on this node. */
export class SendLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #what: string;
  readonly #recent = new Map<string, number[]>();

  readonly #more: string;

  /** `more`: what the refusal adds (how to go on). */
  constructor({ limit = 200, windowMs = 10_000, what = "Discord actions", more = "" } = {}) {
    this.#limit = limit;
    this.#windowMs = windowMs;
    this.#what = what;
    this.#more = more;
  }

  /**
   * As `take`, but waiting for room when it comes within `maxWaitMs` (the oldest in the window ageing out): a batch of
   * creates in one handler goes on at the limit's pace instead of failing. Past that, `take`'s refusal. A function is
   * how long it may wait from now, asked again as it waits (WAIT_TICK_MS).
   */
  async wait(bot: string, maxWaitMs: number | (() => number), limit = this.#limit, more = this.#more): Promise<void> {
    const until = typeof maxWaitMs === "number" ? Date.now() + maxWaitMs : 0;
    const allowed = typeof maxWaitMs === "number" ? () => until - Date.now() : maxWaitMs;
    for (;;) {
      const room = this.msUntilRoom(bot, limit);
      if (room === 0 || room > allowed()) return this.take(bot, limit, more);
      await sleep(Math.min(room, WAIT_TICK_MS));
    }
  }

  /** How long until `bot` has room under `limit` (ms; 0: now, or never with no limit): the oldest in the way ageing out. */
  msUntilRoom(bot: string, limit = this.#limit): number {
    const now = Date.now();
    const recent = (this.#recent.get(bot) ?? []).filter((t) => t > now - this.#windowMs);
    if (recent.length < limit || limit < 1) return 0;
    return recent[recent.length - limit]! + this.#windowMs + 1 - now;
  }

  /** The limiter's limit: a bot's unless its owner has its own. */
  get limit(): number {
    return this.#limit;
  }

  /** `limit`: this bot's own (its owner raised it: src/shared/safety-limits.ts), else the limiter's; `more`: what the refusal adds, else the limiter's. */
  take(bot: string, limit = this.#limit, more = this.#more): void {
    if (this.tryTake(bot, limit)) return;
    this.refuse(bot, limit, more);
  }

  /** `take`'s refusal: the limit hit, and its words. */
  refuse(bot: string, limit = this.#limit, more = this.#more): never {
    limitHit(`rate:${this.#what}`, bot, null, limit);
    throw new HostError(`slow down: a bot can make ${limit} ${this.#what} per ${this.#windowMs / 1000} s${more}`);
  }

  /**
   * As `tryTake`, but what it took can be given back by calling what it returns (null, and nothing taken, past the
   * limit): a channel lookup's room, kept only when Discord refused it (DiscordBotHost `#lookupRoom`).
   */
  reserve(bot: string, limit = this.#limit): (() => void) | null {
    if (!this.tryTake(bot, limit)) return null;
    const at = this.#recent.get(bot)!.at(-1)!;
    return () => {
      const recent = this.#recent.get(bot), i = recent?.lastIndexOf(at) ?? -1;
      if (i >= 0) recent!.splice(i, 1);
    };
  }

  /**
   * The windows of `bot` and of its sub-keys (`<bot>:public`, `<bot>:<channel>`, `<bot>:viewer:<user>`): each key's
   * timestamps still within the window, for a store that holds a bot's windows across the processes serving it
   * (cloudflare-worker/src/bot-limits-do.ts). Empty keys are left out.
   */
  windows(bot: string, now = Date.now()): Record<string, number[]> {
    const out: Record<string, number[]> = {};
    const prefix = `${bot}:`;
    for (const [key, times] of this.#recent) {
      if (key !== bot && !key.startsWith(prefix)) continue;
      const recent = times.filter((t) => t > now - this.#windowMs);
      if (recent.length) out[key] = recent;
    }
    return out;
  }

  /**
   * What the store knows of these keys, joined to what this process took (unionWindows: a multiset, in order), trimmed
   * to the window. The caps then count every process's actions, not only this one's.
   */
  merge(windows: Record<string, number[]>, now = Date.now()): void {
    for (const [key, theirs] of Object.entries(windows)) {
      const joined = unionWindows(this.#recent.get(key) ?? [], theirs, now - this.#windowMs);
      if (joined.length) this.#recent.set(key, joined);
      else this.#recent.delete(key);
    }
  }

  /** As `take`, but false (and nothing taken) past the limit. */
  tryTake(bot: string, limit = this.#limit): boolean {
    const now = Date.now();
    const recent = (this.#recent.get(bot) ?? []).filter((t) => t > now - this.#windowMs);
    if (recent.length >= limit) {
      this.#recent.set(bot, recent);
      return false;
    }
    recent.push(now);
    this.#recent.set(bot, recent);
    if (this.#recent.size > 10_000) {
      for (const [key, times] of this.#recent) if (!times.some((t) => t > now - this.#windowMs)) this.#recent.delete(key);
    }
    return true;
  }
}

export interface DiscordHostOptions {
  /** The live server-command store. Each call checks its trusted page event afresh. */
  serverCommands?: ServerCommands;
  pictures?: Pick<PagePictures, "read">;
  rest: DiscordRest;
  applicationId: Snowflake;
  /** The bot is on its own app (`applicationId` is its app's): its Chat in DMs buttons are plain ones (validate.ts). */
  ownApp?: boolean;
  directory: BotDirectory;
  limiter: SendLimiter;
  /**
   * This host's actions may fill the bot's action window (`limiter`) only up to `most`; past it they are refused, as
   * the limit `name` (limitHit), and `pastShare` says so. A page call's actions and a page's member lookups
   * (src/app/dispatcher.ts) get half of the window, so whatever pages ask, the bot's own events keep the other half.
   * Unset: the whole window.
   */
  share?: { most: number; name: string };
  /** The event being handled: `reply` answers it, and its channel is open to the bot. */
  event: BotEvent;
  /**
   * A member's presence (getPresence), from the gateway node holding the app's connection (src/app/presence.ts). Absent:
   * presences aren't read on this node.
   */
  presence?: (app: Snowflake, guild: Snowflake, user: Snowflake) => Promise<MemberPresence>;
  /** Whether the shared app reads presences (SHARED_PRESENCE: only once Discord granted it the Presence intent). */
  sharedPresence?: boolean;
  maxActionsPerEvent?: number;
  /** Thread parents (the gateway's), so threads under a bound channel are open to the bot too. */
  threads?: ThreadMap;
  /** What the running version's manifest declares: `channels` (threads and channels) and `history` (fetchMessages). */
  capabilities?: Partial<Record<Capability, boolean>>;
  publicConsent?: PublicConsent;
  /** The released metadata says its public link is on and not blocked: it could gain a server during this event. */
  publicLinkOn?: boolean;
  /** The names of the running version's modals, which its buttons may open (unknown: not checked before Discord). */
  modals?: string[];
  /** Stored names from this event's server only. */
  serverModalNames?: string[];
  /** The node's cap on the threads, channels and roles a bot makes (MANAGE_LIMITS.createsPerWindow by default). */
  createLimiter?: SendLimiter;
  /**
   * When the event's handler is stopped (epoch ms): a create waits for room, and a Discord call on its rate limits,
   * until a few seconds before it. A function is asked again as they wait: an event's time can grow (EventClock).
   */
  deadline?: number | (() => number);
  /**
   * How long a Discord call may wait now, on Discord's rate limits or the bot's create rate (ms; Infinity: as long as
   * it otherwise would), asked again as it waits: a background event's is short while its bot is backlogged
   * (src/app/dispatcher.ts), so the call fails rather than hold up the bot's other events. Unset: no limit of its own.
   */
  rateWaitMs?: () => number;
  /**
   * How long a moderation or role action past its rate may wait now (ms; Infinity: while the event has time), asked again
   * as it waits: none while people wait behind it (src/app/dispatcher.ts). Unset: as `rateWaitMs`.
   */
  moderationWaitMs?: () => number;
  /** The node's cap on a bot's moderation and role actions (MANAGE_LIMITS.moderationPerMinute by default). */
  moderationLimiter?: SendLimiter;
  /** The node's caps on a bot's deletes of others' messages and its DMs (MANAGE_LIMITS.deletesPerMinute, dmsPerMinute). */
  deleteLimiter?: SendLimiter;
  dmLimiter?: SendLimiter;
  /** The node's cap on the people a bot adds to servers (MANAGE_LIMITS.joinsPerMinute). */
  joinLimiter?: SendLimiter;
  /** The node's cap on a bot's @everyone and @here pings, per channel (MANAGE_LIMITS.everyonePingsPerHour). */
  pingLimiter?: SendLimiter;
  /**
   * Takes the bot out of one of its servers (ctx.discord.leaveServer; admin.ts leaveGuild): its own app leaves it, or on
   * the shared app the bot alone is removed. Without it, leaveServer says it isn't available.
   */
  leave?: (bot: string, guild: Snowflake) => Promise<void>;
  /**
   * People's authorizations of own apps (authorizations.ts): the link to Discord's screen, and the token that adds
   * someone to a server, which never leaves the host. Without them (or on the shared app), authorizeLink and
   * addToServer are refused.
   */
  authorizations?: Pick<BotAuthorizations, "link" | "accessToken" | "forget">;
  /** The moderation breaker's limits (breaker.ts): its defaults unless the node says otherwise. */
  breaker?: BreakerLimits;
  /**
   * Where the bot's moderation and role actions are said, for its logs (the event's outcome carries them), and, as
   * warnings, what the host did other than asked so the event could go on (an ephemeral reply sent as a DM, a persona
   * Discord refused).
   */
  log?: (message: string, level?: "info" | "warn") => void;
  /** Where a line for the team goes (an interaction's webhook Discord didn't know); default: stderr as JSON. */
  report?: (line: Record<string, unknown>) => void;
  /**
   * Webhook personas (personas.ts): a shared-app bot's channel messages in a server with other camel bots go under its
   * own name and picture. Without them every message is the app's.
   */
  personas?: Personas;
  /**
   * A shared-app bot's name line (dm-line.ts `nameLine`): its messages in a DM start with it, so people can tell it
   * from camel-builder and other bots in their one DM with the app. Without it (an own app's bot), none.
   */
  dmLine?: string;
  /** Where its messages in DMs are counted (dm-counts.ts): the shared app's, as `dmLine`. */
  dms?: DmCounter;
  /**
   * The node's DM chats (dm-chat.ts) and the bot's handle, for a shared-app bot (with `dmLine`): its new DM messages
   * get its button (Talk to, Back to camel-builder), its edits keep it, and its name line says when it can't read
   * replies.
   */
  dmChat?: { chat: DmChat; name: string };
}

/** A new SendLimiter for creates, at MANAGE_LIMITS' rate. */
export const createLimiter = () => new SendLimiter({
  limit: MANAGE_LIMITS.createsPerWindow, windowMs: MANAGE_LIMITS.createsWindowMs, what: "threads, channels and roles",
  more: " (a create waits for room while the event has time; to make more, go on from an alarm: ctx.schedule.at with what is left in its data)",
});
/** A new SendLimiter for moderation and role actions, at MANAGE_LIMITS' rate. */
export const moderationLimiter = () => new SendLimiter({
  limit: MANAGE_LIMITS.moderationPerMinute, windowMs: 60_000, what: "moderation and role actions",
});

/** What a moderation refusal adds, for a bot at `rate`: why it didn't wait, and what its owner can still change. */
function moderationRefusal(rate: number, queue: boolean, ownApp: boolean): string {
  const atCeiling = rate >= safetyRateCeiling(ownApp);
  const asks = [...(atCeiling ? [] : ["raise this for the bot"]), ...(queue ? [] : ["have actions wait for room instead"])];
  return (queue ? "; this one couldn't wait for room, with its event nearly out of time or others waiting" : "")
    + (asks.length ? ` (its owner can ${asks.join(", or ")}, in its settings: Safety limits)` : "")
    + (atCeiling && !ownApp ? ` (the most on the camel app: ${SAFETY_RATE_CEILING.ownApp} on its own Discord app)` : "");
}
/** New SendLimiters for deletes of anyone's messages and for DMs, at MANAGE_LIMITS' rates. */
export const deleteLimiter = () => new SendLimiter({ limit: MANAGE_LIMITS.deletesPerMinute, windowMs: 60_000, what: "message deletes" });
export const dmLimiter = () => new SendLimiter({ limit: MANAGE_LIMITS.dmsPerMinute, windowMs: 60_000, what: "DMs", more: ", since Discord flags apps that DM fast. Send the rest from a later event, with ctx.schedule.at." });
export const joinLimiter = () => new SendLimiter({ limit: MANAGE_LIMITS.joinsPerMinute, windowMs: 60_000, what: "people added to servers" });
/** A new SendLimiter for @everyone and @here pings, keyed by bot and channel. */
export const pingLimiter = () => new SendLimiter({ limit: MANAGE_LIMITS.everyonePingsPerHour, windowMs: 3_600_000, what: "@everyone pings" });

/** What pings everyone in a message's text. */
const EVERYONE = /@(everyone|here)\b/;

/**
 * What a page call made with a server admin's or member's rights is told outside its server (`#pageScoped`): anyone
 * but the bot's owner and editors, and them too in a server that added the bot through its link.
 */
export const PAGE_ELSEWHERE = "A page call made with a server admin's or member's rights (call.rights) reaches only its own server (call.guild.id), and that is outside it.";
export const PAGE_CHANNEL_ELSEWHERE = "A page call made with a server admin's or member's rights (call.rights) reaches only its own server's channels and threads (call.guild.id), and that channel isn't one of them.";
export const PAGE_DM_ELSEWHERE = "A page call made with a server admin's or member's rights (call.rights) DMs only members of its own server (call.guild.id).";
export const PAGE_DM_LINKED = "In a server that added the bot through its link, a page call DMs only the person who opened the page.";
export const PAGE_UNCHECKED = "Couldn't check which server that channel is in. Try again shortly.";
/**
 * The part of a bot's action window (SendLimiter, 200 per 10 s) pages may fill: half, for a page's lookups and its
 * calls' own actions together (docs/design/pages.md §10).
 */
export const PAGE_LOOKUP_SHARE = 0.5;
/**
 * The part of that share one viewer may fill, lookups and calls together (`#shareRoom`): a third, 33 of its 100 per
 * 10 s. Measured on moderation's dashboard (2026-11-18): a load, a member's window, a timeout and the refetch after it
 * take an owner about 22 actions; clearing open cases at one every 3 s about 30. A quarter (25) runs out at that pace.
 */
export const PAGE_VIEWER_SLICE = 1 / 3;
/**
 * What an action past a page's share is told (`#refuseShare`), in these words only: a page call whose
 * handler fails with them, uncaught, is the page's busy answer (src/app/dispatcher.ts `pageBusy`).
 */
export const PAGE_BUSY = "slow down: the bot's own Discord actions come first. Try again in a few seconds";

/** A role in Discord's REST API, as far as this reads it. */
export interface RawRole { id: Snowflake; name: string; color?: number; position?: number; hoist?: boolean; mentionable?: boolean; managed?: boolean; permissions?: string }

/** What a moderation call does, said for the audit log's refusals and the bot's logs. */
export const DOES = {
  kick: "kick that member", ban: "ban that user", timeout: "time out that member", addRole: "give that role to that member",
  removeRole: "take that role from that member", editRole: "edit that role", deleteRole: "delete that role", setPermissions: "change that channel's permissions",
  createChannel: "make that channel with those permissions", cloneChannel: "copy that channel with its permissions",
  setNickname: "change that member's nickname", addToServer: "add that person to this server",
  moveMember: "move that member to that voice channel", disconnectMember: "disconnect that member from voice",
} as const;
/** Calls that set a channel's overwrites: Discord refuses one allowing or denying a permission the app hasn't itself. */
const OVERWRITES: ReadonlySet<string> = new Set([DOES.setPermissions, DOES.createChannel, DOES.cloneChannel]);

/** A channel in Discord's REST API, as far as this reads it (and cloneChannel copies). */
export interface RawChannel {
  id: Snowflake; type: number; guild_id?: Snowflake; parent_id?: Snowflake | null; name?: string; topic?: string | null; nsfw?: boolean; position?: number;
  rate_limit_per_user?: number; bitrate?: number; user_limit?: number; rtc_region?: string | null; default_auto_archive_duration?: number;
  permission_overwrites?: Array<{ id: Snowflake; type: number | string; allow: string; deny: string }>;
}

export function hierarchyRefusal(does: string, needs: string, grant?: string): string {
  return `Discord won't let the bot ${does}: its app needs the ${needs} permission in this server, and its app's highest role must be ` +
    `above the member's (and above any role it gives, takes or edits; Server Settings > Roles, drag the app's role up). Nobody can do this to the server's owner.` +
    (grant === undefined ? "" : ` Someone who manages the server can grant the permission: ${grant}`);
}

export function highestAppRole(guild: Snowflake, roles: RawRole[], memberRoles: readonly Snowflake[] | undefined): { id: Snowflake; name: string; position: number } | null {
  const highest = roles.filter(role => role.id !== guild && memberRoles?.includes(role.id)).sort((a, b) => (b.position ?? 0) - (a.position ?? 0))[0];
  return highest ? { id: highest.id, name: highest.name, position: highest.position ?? 0 } : null;
}

/** If the app's roles can't be read, hide every channel that denies anyone View Channel. */
export async function unviewableChannels(guild: Snowflake, channels: RawChannel[], appAccess: () => Promise<{ me: Snowflake; roles: RawRole[]; memberRoles: Snowflake[] }>): Promise<Set<Snowflake>> {
  const hidden = new Set(channels.filter((c) => isObfuscated(c)).map((c) => c.id));
  const closed = channels.filter((c) => !hidden.has(c.id) && (c.permission_overwrites ?? []).some((o) => BigInt(o.deny) & Permissions.VIEW_CHANNEL));
  if (!closed.length) return hidden;
  try {
    const { me, roles, memberRoles } = await appAccess();
    const all = roles.map((r) => ({ id: r.id, permissions: r.permissions ?? "0" }));
    for (const c of closed) {
      const overwrites = (c.permission_overwrites ?? []).map((o) => ({ id: o.id, type: Number(o.type), allow: o.allow, deny: o.deny }));
      if (!(channelPermissions(guild, all, { id: me, roles: memberRoles }, overwrites) & Permissions.VIEW_CHANNEL)) hidden.add(c.id);
    }
  } catch {
    for (const c of closed) hidden.add(c.id);
  }
  return hidden;
}

export function visibleChannels(guild: Snowflake, channels: RawChannel[], hidden: ReadonlySet<Snowflake>): ChannelInfo[] {
  return channelListing(channels.filter((c) => !hidden.has(c.id)).map((c) => channelInfo({ ...c, guild_id: guild })));
}

export function sortedRoles(raw: RawRole[]): GuildRole[] {
  return raw.map(guildRole).sort((a, b) => b.position - a.position);
}

/** What the app keeps for itself in a channel it locks or hides for @everyone, whose deny would shut it out too. */
const KEEP_APP = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.SEND_MESSAGES_IN_THREADS | Permissions.READ_MESSAGE_HISTORY;

/**
 * Where a channel stands for a bot: one of its bound channels (or any channel of a server where it hears every channel,
 * ALL_CHANNELS), a channel it made, or a thread (one it made, or one under a bound channel or a channel it made, or any
 * thread of such a server).
 */
type Place = { kind: "bound" } | { kind: "made"; made: CreatedChannel } | { kind: "thread"; parent: Snowflake; made: CreatedChannel | null };

/** How far before a create's record a channel found by name on a retry may have been made (clocks differ). */
const CREATE_SKEW_MS = 5_000;

type DiscordHost = BotHost["discord"];

/** What a Discord call's waits on rate limits leave of the event's time, for its handler to answer (as ctx.ai's). */
const WAIT_ROOM_MS = 5_000;
/** How long before its event ends a call to Discord gives up, so the handler sees the error rather than being stopped. */
const SEND_ROOM_MS = 1_000;

/** A request's files, when its message has any. */
const uploading = (files: DiscordMessagePayload["files"]) => (files?.length ? { files } : {});

/**
 * What a bot may do when its command ran through someone's own install of its app (`context: "user"`, a `userInstall`
 * command in a server the app isn't in, another DM or a group DM): answer it, through the interaction's webhook. Its
 * app isn't there, so nothing else could work (and nothing else should: the user installed it for themselves). And
 * make its authorize link, which asks Discord nothing: a user-installed "join our server" command works anywhere.
 */
const USER_CONTEXT_CALLS: ReadonlySet<string> = new Set(["reply", "edit", "delete", "takeResponse", "progress", "finalize", "acted", "authorizeLink"]);
export const USER_CONTEXT_ONLY = "where the bot runs through someone's own install of its app (event.context \"user\": its app isn't in this server or chat), it can only answer: ctx.reply, or edit or delete the message its button is on";

/** Whether an event ran through someone's own install of its app (`context: "user"`): only answering works (USER_CONTEXT_CALLS). */
export const inUserContext = (e: BotEvent) => (e.kind === "command" || e.kind === "interaction") && e.context === "user";

/**
 * `host` with every call but answering (USER_CONTEXT_CALLS) refused before it does anything: live, and in previews.
 * `also`: the host's own bookkeeping camel calls (a preview's), which never reach Discord.
 */
export function answeringOnly<T extends object>(host: T, also: readonly string[] = []): T {
  return new Proxy(host, {
    get: (target, prop) => {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (typeof prop === "string" && (USER_CONTEXT_CALLS.has(prop) || also.includes(prop))) return value.bind(target);
      return () => Promise.reject(new HostError(`${String(prop)}: ${USER_CONTEXT_ONLY}`));
    },
  });
}

export class DiscordBotHost implements DiscordHost {
  readonly #serverCommands: ServerCommands | undefined;
  readonly #rest: DiscordRest;
  readonly #app: Snowflake;
  readonly #ownApp: boolean;
  readonly #directory: BotDirectory;
  readonly #limiter: SendLimiter;
  readonly #share: { most: number; name: string } | null;
  readonly #pictures: DiscordHostOptions["pictures"];
  readonly #pictureReads = new PictureReads();
  readonly #event: BotEvent;
  readonly #bot: string;
  readonly #maxActions: number;
  readonly #threads: ThreadMap | null;
  readonly #publicConsent: PublicConsent | undefined;
  readonly #publicLinkOn: boolean;
  readonly #capabilities: Partial<Record<Capability, boolean>>;
  readonly #modals: ReadonlySet<string> | undefined;
  #serverModals: ReadonlySet<string>;
  #serverModalLoad?: Promise<void>;
  readonly #createLimiter: SendLimiter;
  #saidSplit = false;
  readonly #reportedRules = new Set<CamelRule>();
  readonly #deadline: (() => number) | null;
  readonly #rateWaitMs: () => number;
  readonly #moderationWaitMs: () => number;
  readonly #moderationLimiter: SendLimiter;
  readonly #deleteLimiter: SendLimiter;
  readonly #dmLimiter: SendLimiter;
  readonly #joinLimiter: SendLimiter;
  readonly #pingLimiter: SendLimiter;
  readonly #leave: ((bot: string, guild: Snowflake) => Promise<void>) | null;
  readonly #authorizations: Pick<BotAuthorizations, "link" | "accessToken" | "forget"> | null;
  readonly #breaker: BreakerLimits;
  readonly #log: (message: string, level?: "info" | "warn") => void;
  readonly #report: (line: Record<string, unknown>) => void;
  readonly #personas: Personas | null;
  readonly #dmLine: string | null;
  readonly #dms: DmCounter | null;
  readonly #dmChat: { chat: DmChat; name: string } | null;
  readonly #presence: DiscordHostOptions["presence"] | null;
  readonly #sharedPresence: boolean;
  /** Whether the bot chats in DMs (dm-chat.ts), read once, when its first DM message needs it. */
  #chats: Promise<boolean> | null = null;
  /** Server details already read during this event. */
  readonly #servers = new Map<Snowflake, Promise<ServerInfo>>();
  /** Role mention checks share one read per server and event, including a failed read. */
  readonly #pingRoles = new Map<Snowflake, Promise<RawRole[]>>();
  /** Its owner's raised safety limits (src/shared/safety-limits.ts), read once, at its first moderation action. */
  #own: Promise<SafetyLimits | null> | null = null;
  #actions = 0;
  /** Moderation and role actions so far in this handler: an action's place among them is in its idempotency key. */
  #moderations = 0;
  /** Creates so far in this handler: a create's place among them is in its idempotency key. */
  #creates = 0;
  /** Whether the deferred "thinking…" response has been replaced (or removed). */
  #originalUsed = false;
  /** Whether the person was answered through the interaction's webhook (a reply, or an edit or delete of its message). */
  #answered = false;
  /** See `acted`. */
  #acted = false;
  /** See `busyMs`. */
  #busyMs: number | null = null;
  /** See `spent`. */
  readonly #spent: DiscordBotHost["spent"] = { calls: 0, ms: 0, sentMs: 0, slowestRoute: null, slowestMs: 0, limiterMs: 0 };
  /**
   * Whose the event's Discord requests are, for the guard on the ones Discord refuses (invalid-requests.ts): a page's
   * opened by others apart (`#pageScoped`), so its viewers can't hold back the bot's own; else as the bot's action
   * window (`#rateKey`), so public servers' members can't either.
   */
  readonly #who = () => this.#pageScoped ? `${this.#bot}:page` : this.#keyed ?? this.#bot;
  /** The last `#rateKey`. */
  #keyed: string | undefined;
  /** What the event's persona requests carry: its observer, and whose they are (Personas' `Via`). */
  get #personaVia(): Pick<RequestOptions, "observe" | "who" | "actor"> {
    return { observe: this.#observe, who: this.#who, actor: this.#actor };
  }
  /**
   * Whose doing the event is, for the guard's count of one person's refusals (invalid-requests.ts): its user; another
   * camel bot, for its message (they all post as the app's user, which is no one person); else its server, so an
   * event no one is named for (a deletion, a schedule) stops with its server's.
   */
  readonly #actor = () => {
    const event = this.#event as { user?: { id?: unknown } | null; guild?: Snowflake | null; message?: { fromBot?: { camelBot?: string } } };
    const user = typeof event.user?.id === "string" ? event.user.id : undefined;
    if (user && user !== this.#app) return user;
    const camel = event.message?.fromBot?.camelBot;
    if (camel) return `camel:${camel}`;
    return event.guild ? `guild:${event.guild}` : undefined;
  };
  /** Counts each of the event's Discord requests in `spent`. */
  readonly #observe: NonNullable<RequestOptions["observe"]> = call => {
    this.#spent.calls++;
    this.#spent.ms += call.ms;
    this.#spent.sentMs += call.sentMs;
    if (this.#spent.slowestRoute === null || call.ms > this.#spent.slowestMs) {
      this.#spent.slowestRoute = call.route;
      this.#spent.slowestMs = call.ms;
    }
  };

  constructor(options: DiscordHostOptions) {
    this.#serverCommands = options.serverCommands;
    // A wait on Discord's rate limits ends in time for the handler to answer: past that, the call fails, not the event.
    const deadline = options.deadline;
    const eventEnd = deadline === undefined ? null : typeof deadline === "function" ? deadline : () => deadline;
    const waitBy = eventEnd && (() => eventEnd() - WAIT_ROOM_MS);
    this.#rest = options.rest.within({ dmSource: { kind: "bot", bot: options.event.bot, guild: options.event.guild, ...dmPerson(options.event) }, ...(options.rateWaitMs ? { maxWaitMs: options.rateWaitMs } : {}), ...(waitBy && eventEnd ? { waitBy, sendBy: () => eventEnd() - SEND_ROOM_MS } : {}), observe: this.#observe, who: this.#who, actor: this.#actor });
    this.#app = options.applicationId;
    this.#ownApp = options.ownApp === true;
    this.#directory = options.directory;
    this.#limiter = options.limiter;
    this.#share = options.share ?? null;
    this.#event = options.event;
    this.#pictures = options.pictures;
    this.#bot = options.event.bot;
    this.#maxActions = options.maxActionsPerEvent ?? 200;
    this.#threads = options.threads ?? null;
    this.#capabilities = options.capabilities ?? {};
    this.#publicConsent = options.publicConsent;
    this.#publicLinkOn = options.publicLinkOn === true;
    this.#modals = options.modals && new Set(options.modals);
    this.#serverModals = new Set(options.serverModalNames);
    this.#createLimiter = options.createLimiter ?? createLimiter();
    this.#deadline = eventEnd;
    this.#rateWaitMs = options.rateWaitMs ?? (() => Infinity);
    this.#moderationWaitMs = options.moderationWaitMs ?? this.#rateWaitMs;
    this.#moderationLimiter = options.moderationLimiter ?? moderationLimiter();
    this.#deleteLimiter = options.deleteLimiter ?? deleteLimiter();
    this.#dmLimiter = options.dmLimiter ?? dmLimiter();
    this.#joinLimiter = options.joinLimiter ?? joinLimiter();
    this.#pingLimiter = options.pingLimiter ?? pingLimiter();
    this.#leave = options.leave ?? null;
    this.#authorizations = options.authorizations ?? null;
    this.#breaker = options.breaker ?? BREAKER_DEFAULTS;
    this.#log = options.log ?? (() => {});
    this.#report = options.report ?? (line => console.error(JSON.stringify(line)));
    this.#personas = options.personas ?? null;
    this.#dmLine = options.dmLine ?? null;
    this.#dms = options.dms ?? null;
    this.#dmChat = options.dmChat ?? null;
    this.#presence = options.presence ?? null;
    this.#sharedPresence = options.sharedPresence === true;
    // Through someone's own install: every call but answering is refused before it reaches Discord.
    if (this.#userContext) return answeringOnly(this, ["commandPrefix"]);
  }

  /** Names are fixed by the agreement; only that server's own events may use them. */
  async requirePublicCapability(capability: string | string[], guild: string | null): Promise<void> {
    const any = Array.isArray(capability) ? capability.filter(c => this.#capabilities[c as Capability]) : capability;
    await this.requirePublicGuild(guild);
    await requirePublicCapability(this.#publicConsent, guild, any);
  }

  async requirePublicChannelCapability(capability: string | string[], channel: Snowflake): Promise<void> {
    await this.#pageChannel(channel);
    if (this.#ownApp) return;
    if (channel === this.#event.channel ? !await hasPublicServers(this.#publicConsent) : !await this.#publicTargets()) return;
    await this.requirePublicCapability(capability, await this.#guildOf(channel));
  }

  hasPublicServers(): Promise<boolean> { return hasPublicServers(this.#publicConsent); }

  /** Only a shared-app bot with a live link or other servers can gain an other-server target mid-event. */
  async #publicTargets(): Promise<boolean> {
    return !this.#ownApp && (this.#publicLinkOn || await hasPublicServers(this.#publicConsent));
  }

  readonly #otherGuilds = new Set<string>();
  async #otherGuild(guild: string): Promise<boolean> {
    if (!await this.#publicTargets()) return false;
    if (await publicPermissions(this.#publicConsent, guild) !== undefined) return true;
    if (guild === this.#event.guild) return false;
    if (this.#otherGuilds.has(guild)) return true;
    const other = await (this.#directory.publicServer?.(this.#bot, guild) ?? this.#directory.publicGuilds(this.#bot).then(guilds => guilds.includes(guild)));
    // A negative answer can change during the event when someone adds the bot through its link.
    if (other) this.#otherGuilds.add(guild);
    return other;
  }

  /**
   * Other servers can only be reached from their own event (including a scoped schedule). Null names no server (a
   * request not yet known to be in one): a channel's server is checked by `#pageChannel`, which refuses a DM's.
   */
  async requirePublicGuild(guild: string | null): Promise<void> {
    if (guild) this.#pageGuild(guild);
    if (guild && guild !== this.#event.guild && await this.#otherGuild(guild)) {
      throw new HostError("An other server can only be used from an event in that same server.");
    }
  }
  async #publicChannel(channel: Snowflake): Promise<void> {
    await this.#pageChannel(channel);
    if (channel !== this.#event.channel && await this.#publicTargets()) await this.requirePublicGuild(await this.#guildOf(channel));
  }

  /**
   * A page call made by anyone but the bot's owner and its editors (`call.rights` "manager" or "member") reaches only
   * its own server, `call.guild.id`: no other server, and no channel, thread, message or DM outside it, whatever ids its
   * args hold (docs/design/pages.md, "Pages opened by others stay in their server"). Read when asked: the call's
   * authorization sets its rights after this host is made. Owners and editors keep the bot's whole reach; a preview
   * never reaches Discord (RecordingDiscordHost).
   */
  get #pageScoped(): boolean {
    const event = this.#event;
    return event.kind === "page" && event.call.rights !== "owner";
  }

  /** Refuses another server than a page call's, for `#pageScoped`; also first, where a refusal would say which servers the bot is in. */
  #pageGuild(guild: Snowflake): void {
    if (this.#pageScoped && guild !== this.#event.guild) throw new HostError(PAGE_ELSEWHERE);
  }

  /**
   * Refuses a channel (or thread) outside a page call's server, for `#pageScoped`, before anything asks Discord about
   * it. Its server is known from the event (an Activity's channel), our database (`channelGuild`: bound and made
   * channels), or the server's own listing of its channels and open threads (`serverChannelIds`: read at most once
   * per 5 seconds per app and server, whoever asks, and one of the event's actions when this event's read goes out),
   * else the gateway's record of a thread whose channel is in it. An id in none of them is refused without asking
   * Discord about it, so another server's ids, or made-up ones, cost no request (a 403 for each would count against
   * the node's address: invalid-requests.ts).
   */
  async #pageChannel(channel: unknown): Promise<void> {
    // An Activity's channel is its server's (the web's is null).
    if (!this.#pageScoped || (this.#event.channel !== null && channel === this.#event.channel)) return;
    // A page event always has its server.
    const id = snowflake(channel, "channel"), guild = this.#event.guild!;
    if (this.#inPage.has(id)) return;
    const known = await this.#directory.channelGuild(this.#bot, id);
    if (known) {
      // The same words as for a channel nobody here knows: a refusal doesn't say which channels camel bots use.
      if (known !== guild) throw new HostError(PAGE_CHANNEL_ELSEWHERE);
      this.#inPage.add(id);
      return;
    }
    let listed: ReadonlySet<Snowflake>;
    try { listed = await serverChannelIds(this.#rest, this.#app, guild, id, () => this.#take()); }
    catch (error) {
      if (error instanceof HostError) throw error;
      throw new HostError(PAGE_UNCHECKED);
    }
    const parent = listed.has(id) ? null : await this.#threads?.parentOf(id, null);
    if (!listed.has(id) && !(parent && listed.has(parent))) {
      // Not listed: an archived thread, a channel made since the listing, or another server's. Read once, as a page
      // lookup (`#pageLookupRoom`); the call's own checks share the read (`#rawChannel`), and a 403 or 404 is
      // remembered for a minute (channel-lookups.ts).
      const paid = !this.#channels.has(id);
      if (paid) await this.#pageLookupRoom();
      let raw: RawChannel;
      try { raw = await this.#rawChannel(id, paid); }
      catch (error) {
        if (error instanceof HostError) throw error;
        if (error instanceof DiscordApiError && (error.status === 403 || error.status === 404)) throw new HostError(PAGE_CHANNEL_ELSEWHERE);
        throw new HostError(PAGE_UNCHECKED);
      }
      if (raw.guild_id !== guild) throw new HostError(PAGE_CHANNEL_ELSEWHERE);
      // The call's own thread check (`#parentOf`) reads the map, not Discord again.
      this.#threads?.observe("THREAD_UPDATE", raw);
    }
    this.#inPage.add(id);
  }

  /** Channels this page call's checks found in its server (`#pageChannel`), so a call's several checks ask once. */
  readonly #inPage = new Set<Snowflake>();

  /**
   * Room for one page lookup (docs/design/pages.md §10): one of the event's actions, taken from the bot's action window
   * only while it is under half full (PAGE_LOOKUP_SHARE), so pages never crowd out the bot's own events.
   */
  async #pageLookupRoom(): Promise<void> {
    this.#take();
    this.#shareRoom(await this.#rateKey(), this.#share?.most ?? Math.floor(this.#limiter.limit * PAGE_LOOKUP_SHARE), "page_lookups");
  }
  async #permissionBits(guild: Snowflake, bits: bigint, refuse = false): Promise<bigint> {
    const granted = await publicPermissions(this.#publicConsent, guild);
    if (granted === undefined) return bits;
    if (refuse && (bits & ~granted) !== 0n) throw new HostError("That role asks for more permissions than this server allowed. Ask a server manager to grant them through the bot's link first.");
    return bits & granted;
  }
  readonly #channels = new Map<string, Promise<RawChannel>>();
  /** `paid`: its room was taken already, as a page lookup's (`#lookupRoom`). */
  #rawChannel(channel: Snowflake, paid = false): Promise<RawChannel> {
    let read = this.#channels.get(channel);
    if (!read) {
      read = lookupChannel<RawChannel>(this.#rest, this.#bot, channel, () => this.#lookupRoom(paid)).catch(error => {
        this.#channels.delete(channel);
        throw error;
      });
      this.#channels.set(channel, read);
    }
    return read;
  }

  /**
   * A channel as Discord has it now, for a call that acts on what it reads (getChannel, editChannel, createThread…):
   * within the event's room for lookups (`#lookupRoom`), so its ids can't make a 403 each either.
   */
  #readChannel(channel: Snowflake): Promise<RawChannel> {
    return lookupChannel<RawChannel>(this.#rest, this.#bot, channel, () => this.#lookupRoom());
  }

  /** Read for each run, so command copy follows the bot's current name and app. */
  async commandPrefix(): Promise<string> {
    if (this.#ownApp) return "";
    const profile = await this.#directory.bot(this.#bot);
    return profile?.app ? "" : profile?.name ?? "";
  }

  /** Whether the event ran through someone's own install of the app (USER_CONTEXT_CALLS). */
  get #userContext(): boolean {
    return inUserContext(this.#event);
  }

  /**
   * Whether the handler changed something people see in Discord (bot_events.acted, which the team's usage figures
   * read): a message posted, edited or deleted, a reaction, a thread, channel or role made, changed or deleted, a member
   * added to or taken from one, or a moderation action. Set once such a call has succeeded (a retry's that finds the
   * ledger says its first run did it counts too); a refused or failed one leaves it, and so does a delete of something
   * already gone. Reads (fetchMessages, fetchMember, listRoles) don't count, nor does `finalize` clearing a "thinking…"
   * the handler never answered. An agent turn it started counts as
   * well, but that is the dispatcher's to add (its answer comes later, through the turn's stream).
   */
  get acted(): boolean {
    return this.#acted;
  }

  /**
   * Whether one of the event's Discord actions or lookups was refused for its share of the bot's action window
   * (`share`, or a page lookup's PAGE_LOOKUP_SHARE): a page call that then failed is answered "busy", not as the
   * bot's failure (src/app/dispatcher.ts).
   */
  get pastShare(): boolean {
    return this.#busyMs !== null;
  }

  /**
   * After `pastShare`: how long until what refused has room again (ms), the oldest entry in its window ageing out; the
   * longest, when several did. A busy page call's Retry-After (src/app/dispatcher.ts). Null before any refusal.
   */
  get busyMs(): number | null {
    return this.#busyMs;
  }

  /** Where the event's Discord time went so far, for the dispatcher's log line (no ids of people, no content). */
  get spent(): { calls: number; ms: number; sentMs: number; slowestRoute: string | null; slowestMs: number; limiterMs: number } {
    return { ...this.#spent };
  }

  /** Whether the ack was a deferred message ("thinking…") that a reply should replace, rather than a silent ack. */
  get #deferredMessage(): boolean {
    return this.#event.kind === "command" || (this.#event.kind === "interaction" && !this.#event.message);
  }

  #hook(): string {
    const e = this.#event;
    if (e.kind !== "command" && e.kind !== "interaction") throw new HostError("this event has no interaction");
    return `/webhooks/${this.#app}/${e.interaction.token}`;
  }

  /**
   * A call through the interaction's webhook. When Discord doesn't know it (10015, after DiscordRest's tries), say so
   * for the team with the timings that tell its causes apart: how old the interaction was (from its id) when the call
   * started, and when each try was answered. A webhook still unknown seconds after an interaction a few hundred ms old
   * means Discord never took its ack; one older than 15 minutes, an expired token.
   */
  async #viaHook<T>(call: string, send: () => Promise<T>): Promise<T> {
    const e = this.#event;
    const startedAt = Date.now();
    try {
      const sent = await send();
      this.#answered = true;
      return sent;
    } catch (error) {
      if (isUnknownWebhook(error) && (e.kind === "command" || e.kind === "interaction")) {
        this.#report({
          type: "interaction_unknown_webhook", bot: this.#bot, app: this.#app, interaction: e.interaction.id, kind: e.kind,
          name: e.kind === "command" ? e.name : e.customId, call, ageMs: startedAt - snowflakeTime(e.interaction.id), attempts: error.attempts,
        });
      }
      throw error;
    }
  }

  #originBudget: Promise<Snowflake | null> | undefined;
  #budgetOrigin(): Promise<Snowflake | null> {
    return this.#originBudget ??= (async () => {
      const event = this.#event;
      if (event.guild) return await publicPermissions(this.#publicConsent, event.guild) === undefined ? null : event.guild;
      // This is budget attribution only, never authority to read or act in the origin server.
      return event.channel ? this.#directory.sentOrigin(this.#bot, event.channel, event.kind === "message" ? event.message.replyTo : undefined) : null;
    })();
  }

  async #rateKey(): Promise<string> {
    return this.#keyed = await this.#budgetOrigin() ? `${this.#bot}:public` : this.#bot;
  }

  async #actionRoom(): Promise<void> {
    this.#room(await this.#rateKey());
  }

  /**
   * A slot in the bot's window, within this host's share when it has one (`#shareRoom`), and its release. Past it, the
   * limiter's refusal or the share's.
   */
  #room(key: string): () => void {
    if (this.#share) return this.#shareRoom(key, this.#share.most, this.#share.name);
    return this.#limiter.reserve(key) ?? this.#limiter.refuse(key);
  }

  /**
   * A slot of pages' share of the bot's window (`most` of key `key`), taken first from its viewer's slice of it
   * (PAGE_VIEWER_SLICE, keyed `<key>:viewer:<call.user.id>`: the call's own viewer, never what the page sent), so no one
   * viewer fills the share for everyone else. The viewer's slot goes back when the share is full. The release gives
   * both back. Past the share, refused as `name` at `most`; past the slice, as `page_viewer_slice` at the slice's own
   * number, so ops tell one person at their slice from all of a bot's pages filling the share (`#refuseShare`).
   */
  #shareRoom(key: string, most: number, name: string): () => void {
    const event = this.#event;
    const viewerKey = event.kind === "page" ? `${key}:viewer:${event.call.user.id}` : null, slice = Math.floor(most * PAGE_VIEWER_SLICE);
    const viewer = viewerKey === null ? () => {} : this.#limiter.reserve(viewerKey, slice);
    if (!viewer) return this.#refuseShare("page_viewer_slice", slice, this.#limiter.msUntilRoom(viewerKey!, slice));
    const shared = this.#limiter.reserve(key, most);
    if (!shared) {
      viewer();
      return this.#refuseShare(name, most, this.#limiter.msUntilRoom(key, most));
    }
    return () => { shared(); viewer(); };
  }

  /**
   * The refusal past a page's share, a viewer's slice of it, or a cap's half (`#pageRoom`): the limit `name` at `most`
   * (limitHit), and PAGE_BUSY's words. `ms`: until what refused has room again, for `busyMs`.
   */
  #refuseShare(name: string, most: number, ms: number): never {
    limitHit(name, this.#bot, null, most);
    this.#busyMs = Math.max(this.#busyMs ?? 0, ms);
    throw new PageBusyError(ms);
  }

  /**
   * A page call's room in one of the bot's other caps (creates, moderation and roles, deletes, DMs, people added), when
   * this host has a share (every page call): taken only while the cap's window, the bot's own uses included, holds fewer
   * than PAGE_LOOKUP_SHARE of `limit`, else refused as the action window's share is (`#refuseShare`). Never waited for,
   * so a page call doesn't hold the bot's turn for room its own events need. False, with nothing taken, for any other host.
   */
  async #pageRoom(limiter: SendLimiter, limit = limiter.limit): Promise<boolean> {
    if (!this.#share) return false;
    const key = await this.#rateKey();
    const most = Math.floor(limit * PAGE_LOOKUP_SHARE);
    if (!limiter.tryTake(key, most)) this.#refuseShare(this.#share.name, most, limiter.msUntilRoom(key, most));
    return true;
  }

  /** Channel lookups out now (`#lookupRoom`), counted against the event's actions while they are. */
  #lookupsOut = 0;

  /**
   * Room for a channel lookup, taken before it goes to Discord (lookupChannel): one of the event's actions and a slot in
   * the bot's window, as an action's, held while it is out. One that worked gives both back, so reading channels the
   * bot may use costs nothing; a 403 or 404 keeps them. So the lookups a handler's ids make stop at its event's actions
   * and its window, as a page's do (`#pageLookupRoom`), rather than each new id asking Discord first: each 403 counts
   * against the node's address (invalid-requests.ts). `paid`: a page lookup's, whose room `#pageLookupRoom` took just
   * before; a 403 or 404 takes as much again, as it did before lookups took room first.
   */
  async #lookupRoom(paid = false): Promise<(refusal: DiscordApiError | null) => void> {
    const key = await this.#rateKey();
    if (paid) return refusal => {
      if (!refusal) return;
      this.#take();
      this.#room(key);
    };
    // Checked and taken with no await between: lookups made at once each see the others.
    if (this.#actions + this.#lookupsOut >= this.#maxActions) throw new HostError(`a handler can make at most ${this.#maxActions} Discord actions per event`);
    const release = this.#room(key);
    this.#lookupsOut++;
    return refusal => {
      this.#lookupsOut--;
      if (refusal) this.#take();
      else release();
    };
  }

  // Count immediately before capturing the action's nonce/key, with no await between them.
  #take(): void {
    if (++this.#actions > this.#maxActions) throw new HostError(`a handler can make at most ${this.#maxActions} Discord actions per event`);
  }

  /**
   * Room for one more create: at once, or once the bot's creates' window lets it while the handler has time (5 s kept
   * for the rest), and as long as `rateWaitMs` lets it wait. A page call's never waits (`#pageRoom`).
   */
  async #roomToCreate(): Promise<void> {
    if (await this.#pageRoom(this.#createLimiter)) return;
    const deadline = this.#deadline;
    const started = performance.now();
    try { await this.#createLimiter.wait(await this.#rateKey(), () => (deadline === null ? 0 : Math.min(deadline() - Date.now() - 5_000, this.#rateWaitMs()))); }
    finally { this.#spent.limiterMs += performance.now() - started; }
  }

  /**
   * For a message the event's handler posts: a nonce Discord enforces, from the event's delivery and the action's place
   * in the handler, so a retried event's handler (src/app/inbox.ts) gets its earlier message back instead of posting it
   * again (Discord keeps nonces a few minutes; all bots of the shared app post as one user, so the bot is in it too).
   */
  #nonce(): { nonce?: string; enforce_nonce?: true } {
    const delivery = this.#event.kind === "tool" || this.#event.kind === "page" ? undefined : this.#event.delivery;
    if (!delivery) return {};
    return { nonce: createHash("sha256").update(`${this.#bot}\n${delivery}\n${this.#actions}`).digest("base64url").slice(0, 25), enforce_nonce: true };
  }

  async #checkChannel(channel: unknown): Promise<Snowflake> {
    if (!isSnowflake(channel)) throw new HostError("channel must be a Discord channel id");
    await this.#publicChannel(channel);
    // An Activity's channel tells us where the page opened. The bot still needs to be added there.
    const eventsOwn = this.#event.kind !== "page";
    if (eventsOwn && channel === this.#event.channel) return channel;
    if (await this.#place(channel)) return channel;
    throw new HostError(notAddedMessage(channel, await this.#channelName(channel), { eventsOwn }));
  }

  /**
   * A channel's name, for a refusal that names it: only in a server the bot is in (the shared app sees other owners'
   * servers too), else null.
   */
  async #channelName(channel: Snowflake): Promise<string | null> {
    const raw = await this.#rawChannel(channel).catch(error => { if (error instanceof HostError) throw error; return null; });
    if (typeof raw?.name !== "string" || !raw.name || !raw.guild_id) return null;
    return (await this.#directory.botGuilds(this.#bot)).includes(raw.guild_id) ? raw.name : null;
  }

  /** A channel or thread (or of another `kind`: a role, an emoji…) the bot made, while it is still in that server. */
  async #made(id: Snowflake, kind: CreatedChannel["kind"] = "channel"): Promise<CreatedChannel | null> {
    // A page call's channel outside its server gets a channel's refusal, whether or not the bot made it.
    if (kind === "channel") await this.#pageChannel(id);
    const made = await this.#directory.createdChannel(this.#bot, id);
    if (!made || !(kind === "channel" ? made.kind === "channel" || made.kind === "thread" : made.kind === kind)) return null;
    await this.requirePublicGuild(made.guild);
    return (await this.#directory.botGuilds(this.#bot)).includes(made.guild) ? made : null;
  }

  /** A thread's parent channel, or null for a channel that isn't one (or that the app can't see, or without the map). */
  async #parentOf(channel: Snowflake): Promise<Snowflake | null> {
    return (await this.#threads?.parentOf(channel, this.#rest, () => this.#lookupRoom(), this.#bot)) ?? null;
  }

  /** Where `channel` stands for this bot, or null when it is none of its own. */
  async #place(channel: Snowflake): Promise<Place | null> {
    await this.#publicChannel(channel);
    if (await this.#directory.isBoundChannel(this.#bot, channel)) return { kind: "bound" };
    const made = await this.#made(channel);
    if (made) return made.kind === "thread" && made.parent ? { kind: "thread", parent: made.parent, made } : { kind: "made", made };
    const parent = await this.#parentOf(channel);
    if (parent && ((await this.#directory.isBoundChannel(this.#bot, parent)) || (await this.#made(parent))?.kind === "channel")) return { kind: "thread", parent, made: null };
    // A server where it hears every channel: each of its channels and threads is the bot's.
    const all = await this.#directory.allChannelGuilds(this.#bot);
    if (!all.length) return null;
    const guild = channel === this.#event.channel ? this.#event.guild : await this.#everyChannelGuild(channel);
    if (!guild || !all.includes(guild)) return null;
    if (await publicPermissions(this.#publicConsent, guild) !== undefined && (await this.#directory.binding(this.#bot, guild))?.auto) return null;
    return parent ? { kind: "thread", parent, made: null } : { kind: "bound" };
  }

  /**
   * The server of a channel, for a bot in every channel of some: null when Discord knows no such channel. One hidden
   * from the app is said as that (its role needs View Channel there), and a lookup that got no answer (a rate limit,
   * a timeout, Discord's 5xx) as it is: neither means the bot isn't in that channel.
   */
  async #everyChannelGuild(channel: Snowflake): Promise<Snowflake | null> {
    try {
      return (await this.#rawChannel(channel)).guild_id ?? null;
    } catch (error) {
      if (error instanceof DiscordApiError && error.status === 403) {
        throw new HostError(`channel ${channel} is hidden from the bot's app: its role needs View Channel there (the channel's settings, Permissions) before the bot can use it`);
      }
      if (error instanceof DiscordApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** Only messages naming a form absent from the manifest need this server's stored form names, read once an event. */
  async #serverModalsFor(message: OutgoingMessage | string) {
    const needsStoredForm = (value: unknown): boolean => {
      if (Array.isArray(value)) return value.some(needsStoredForm);
      if (!value || typeof value !== "object") return false;
      const item = value as Record<string, unknown>;
      return (typeof item.modal === "string" && !this.#modals?.has(item.modal) && !this.#serverModals.has(item.modal))
        || [item.components, item.layout, item.accessory].some(needsStoredForm);
    };
    if (this.#event.guild && this.#serverCommands && needsStoredForm(message)) {
      this.#serverModalLoad ??= this.#serverCommands.read(this.#bot, this.#event.guild).then(row => {
        this.#serverModals = new Set(Object.keys(row.forms));
      }).catch(error => { this.#serverModalLoad = undefined; throw error; });
      await this.#serverModalLoad;
    }
  }

  readonly #messageWarning = (warning: string) => this.#log(warning, "warn");

  /** A bot's message checked and built; `line`: the name line it will start with (a DM's), whose room is kept. */
  async #message(message: OutgoingMessage | string, allowEphemeral: boolean, line: string | null = null, edit = false, warn = this.#messageWarning) {
    await this.#serverModalsFor(message);
    try {
      return toDiscordMessage(message, {
        bot: this.#bot, allowEphemeral, edit, warn, ...(this.#modals ? { modals: this.#modals } : {}), serverModals: this.#serverModals, ...(line ? { line } : {}),
        ...(this.#ownApp ? { ownApp: true } : {}),
      });
    } catch (error) {
      if (error instanceof ValidationError) throw new HostError(`invalid message: ${error.message}`);
      throw error;
    }
  }

  /** No new Discord lookup just to attach a picture. The channel checks have already resolved what they need. */
  async #pictureGuild(channel: Snowflake): Promise<Snowflake | null> {
    if (channel === this.#event.channel) return this.#event.guild;
    const known = await this.#directory.channelGuild(this.#bot, channel);
    if (known) return known;
    const raw = await this.#channels.get(channel);
    if (raw?.guild_id) return raw.guild_id;
    const parent = await this.#threads?.parentOf(channel, null);
    return parent ? this.#directory.channelGuild(this.#bot, parent) : null;
  }

  async #pictureMessage(message: OutgoingMessage | string, allowEphemeral: boolean, line: string | null = null,
    { edit = false, targetGuild = this.#event.guild, warn = this.#messageWarning }:
      { edit?: boolean; targetGuild?: Snowflake | null; warn?: (warning: string) => void } = {}) {
    try {
      return await this.#message(await attachPictures(message, this.#pictures,
        { bot: this.#bot, guild: this.#event.guild ?? "", preview: false }, warn,
        { targetGuild, reads: this.#pictureReads }), allowEphemeral, line, edit, warn);
    } catch (error) {
      if (error instanceof ValidationError) throw new HostError(`invalid message: ${error.message}`);
      throw error;
    }
  }

  /** Reserve the action and capture its nonce before any picture read can yield. */
  async #postMessage(message: OutgoingMessage | string, allowEphemeral: boolean, line: string | null,
    edit: boolean, channel: Snowflake) {
    // Preserve ordinary messages' validation and error order. Only pictures need storage after taking room.
    const plain = hasPictures(message) ? null : await this.#message(message, allowEphemeral, line, edit);
    await this.#actionRoom(); this.#take();
    const nonce = this.#nonce();
    return { built: plain ?? await this.#pictureMessage(message, allowEphemeral, line, { edit, targetGuild: await this.#pictureGuild(channel) }), nonce };
  }

  /**
   * Who a message the app posts in `channel` may ping: users and explicit pingRoles (validate.ts), all roles with the
   * manifest's `mentionRoles`, and @everyone and @here with `mentionEveryone`, in at most
   * MANAGE_LIMITS.everyonePingsPerHour messages per channel; past that it goes without that ping, said in the bot's
   * logs. Discord still decides by the app's Mention Everyone permission and each role's mentionable. A persona's
   * message keeps only explicit pingRoles that the host found mentionable in that server; a DM pings users only. Edits with pingRoles follow the
   * role rule, but never spend an everyone ping (or change the mention policy of edits without the new field).
   */
  async #pings<T extends Omit<DiscordMessagePayload, "files">>(payload: T, channel: Snowflake, edit = false): Promise<T> {
    const { mentionEveryone, mentionRoles } = this.#capabilities;
    if (this.#inDm(channel)) return this.#withoutRolePings(payload);
    if ((!mentionEveryone && !mentionRoles) || (edit && payload.allowed_mentions.roles === undefined)) return payload;
    const guild = await hasPublicServers(this.#publicConsent) ? await this.#guildOf(channel) : null;
    const granted = await publicPermissions(this.#publicConsent, guild);
    const named = granted === undefined || this.#publicConsent?.capabilities?.get(guild!)?.has("mentionRoles");
    const roles = mentionRoles && named && (granted === undefined || (granted & Permissions.MENTION_EVERYONE) !== 0n);
    if (mentionRoles && named && !roles) {
      const ids = [...new Set([...JSON.stringify([payload.content, payload.components]).matchAll(/<@&(\d+)>/g)].map(match => match[1]!))];
      payload = await this.#rolePings({ ...payload, allowed_mentions: { ...payload.allowed_mentions, roles: ids } }, channel, true);
    }
    const parse = [...payload.allowed_mentions.parse, ...(roles ? ["roles"] : [])];
    if (!edit && mentionEveryone && EVERYONE.test(JSON.stringify([payload.content ?? "", payload.components ?? []]))) {
      await this.requirePublicChannelCapability("mentionEveryone", channel);
      if (this.#pingLimiter.tryTake(`${this.#bot}:${channel}`)) parse.push("everyone");
      else {
        console.log(JSON.stringify({ type: "metric", name: "everyone_ping_held", bot: this.#bot, channel }));
        limitHit("everyone_pings", this.#bot, null, MANAGE_LIMITS.everyonePingsPerHour);
        this.#log(`a message in channel ${channel} went without its @everyone/@here ping: a bot pings everyone in ${MANAGE_LIMITS.everyonePingsPerHour} messages per channel an hour`, "warn");
      }
    }
    // Discord rejects parse: ["roles"] together with a roles list. The manifest keeps its existing wider policy.
    const allowed = roles ? this.#withoutRolePings(payload).allowed_mentions : payload.allowed_mentions;
    return { ...payload, allowed_mentions: { ...allowed, parse } };
  }

  #withoutRolePings<T extends Omit<DiscordMessagePayload, "files">>(payload: T): T {
    if (payload.allowed_mentions.roles === undefined) return payload;
    const { roles: _, ...allowed_mentions } = payload.allowed_mentions;
    return { ...payload, allowed_mentions };
  }

  /** Webhooks bypass Discord's role permissions: only mentionable roles of this server may ping. */
  async #rolePings<T extends Omit<DiscordMessagePayload, "files">>(payload: T, channel: Snowflake, persona = false): Promise<T> {
    const ids = payload.allowed_mentions.roles;
    if (!ids?.length) return payload;
    try {
      const guild = await this.#guildOf(channel);
      if (!guild) return this.#withoutRolePings(payload);
      let roles: RawRole[] | undefined;
      const granted = await publicPermissions(this.#publicConsent, guild);
      persona ||= granted !== undefined && (granted & Permissions.MENTION_EVERYONE) === 0n;
      if (persona) {
        let read = this.#pingRoles.get(guild);
        if (!read) {
          read = (async () => {
            await this.#actionRoom(); this.#take();
            return this.#call("View Channel", guild, () => this.#rest.get<RawRole[]>(`/guilds/${guild}/roles`));
          })();
          this.#pingRoles.set(guild, read);
        }
        roles = await read;
      }
      const leftOut: string[] = [];
      const kept = ids.filter(id => {
        const role = roles?.find(role => role.id === id);
        let why: string | null = null;
        if (id === guild) why = "not mentionable (@everyone)";
        else if (persona && !role) why = "not a role of this server";
        else if (persona && role?.mentionable !== true) why = "not mentionable";
        if (why) leftOut.push(`${id}: ${why}`);
        return !why;
      });
      if (!leftOut.length) return payload;
      this.#log(`pingRoles left out ${leftOut.join("; ")}`, "warn");
      return kept.length ? { ...payload, allowed_mentions: { ...payload.allowed_mentions, roles: kept } } : this.#withoutRolePings(payload);
    } catch {
      this.#log(`pingRoles left out ${ids.join(", ")}: could not read this server's roles`, "warn");
      return this.#withoutRolePings(payload);
    }
  }

  /**
   * The name line for a message in `channel`, or null: only the event's own channel can be a DM (no other DM is the
   * bot's), and only on the shared app.
   */
  async #lineIn(channel: Snowflake): Promise<string | null> {
    return this.#inDm(channel) ? this.#line() : null;
  }

  /** The bot's name line in DMs (null: none, an own app's bot), saying when it can't read replies (dm-chat.ts). */
  async #line(): Promise<string | null> {
    if (!this.#dmLine || !this.#dmChat) return this.#dmLine;
    return (await this.#chatsInDms()) ? this.#dmLine : `${this.#dmLine}${CANT_READ}`;
  }

  /** Whether the bot chats in DMs; when that can't be read now, as if it does (its line says nothing more). */
  #chatsInDms(): Promise<boolean> {
    this.#chats ??= this.#dmChat ? this.#dmChat.chat.chats(this.#bot).catch(() => true) : Promise.resolve(false);
    return this.#chats;
  }

  /**
   * A new message of the bot's in `user`'s DM `channel`, posted by `send`: on the shared app, with the bot's button
   * there, which leaves its older message (dm-chat.ts); else as it is.
   */
  async #dmPost<T extends { id?: unknown } | null>(user: Snowflake | null, channel: Snowflake, payload: Omit<DiscordMessagePayload, "files">, send: (payload: Omit<DiscordMessagePayload, "files">) => Promise<T>): Promise<T> {
    const from = await this.#dmSender(user, channel);
    return from ? this.#dmChat!.chat.post(from, payload, send) : send(payload);
  }

  async #dmSender(user: Snowflake | null, channel: Snowflake): Promise<DmSender | null> {
    if (!this.#dmChat || !user) return null;
    return { user, channel, bot: { id: this.#bot, name: this.#dmChat.name }, chats: await this.#chatsInDms() };
  }

  /** The person whose DM the event is in (its user), or null. */
  #dmUser(): Snowflake | null {
    const e = this.#event;
    return "user" in e && e.user ? e.user.id : null;
  }

  /** Whether `channel` is the event's own DM. */
  #inDm(channel: Snowflake): boolean {
    return channel === this.#event.channel && !this.#event.guild;
  }

  /**
   * Count a message of the bot's in a DM (dm-counts.ts); never fails it. A handler run again after its node died mid-run
   * counts its messages again (its nonce gets the same message back from Discord): rare, and left as it is.
   */
  #countDm(kind: DmKind): void {
    try { this.#dms?.add(kind); } catch { /* a count is never worth a message */ }
  }

  /** A message the bot just posted (or put in place of "thinking…"): it has acted, and the ledger names it the sender. */
  async #record(channel: Snowflake, sent: { id?: unknown } | null): Promise<Snowflake | null> {
    this.#acted = true;
    const id = sent && isSnowflake(sent.id) ? sent.id : null;
    if (id) await this.#directory.recordSent(this.#bot, channel, id, sendDepth(this.#event), await this.#budgetOrigin());
    return id;
  }

  /**
   * The persona the bot posts as in `channel` (personas.ts), or null: as the app. The server is the event's for its
   * own channel, else worked out only for a bot that shares a server with another camel bot.
   */
  async #persona(channel: Snowflake): Promise<Persona | null> {
    if (!this.#personas) return null;
    const guild = channel === this.#event.channel ? this.#event.guild : () => this.#guildOf(channel).catch(() => null);
    return this.#personas.persona(this.#bot, guild, channel, (message) => this.#log(message, "warn"), this.#personaVia);
  }

  /** Log a split once per event. Check the complete text for invites before the first part of a DM goes out. */
  #splitInvite(message: OutgoingMessage | string, parts: unknown[], channel: string | null) {
    const content = typeof message === "string" ? message : message.content!;
    if (!this.#saidSplit) {
      this.#saidSplit = true;
      this.#log(`the message was ${content.length} characters: it went as ${parts.length} messages`);
    }
    return !this.#ownApp && channel !== null && channel === this.#event.channel &&
      (this.#inDm(channel) || ephemeralOf(message).ephemeral) && hasDmInvite({ content });
  }

  async #checkDmChannelInvite(channel: Snowflake, payload: Parameters<typeof hasDmInvite>[0], splitInvite = false) {
    if (this.#ownApp || !this.#inDm(channel) || !(splitInvite || hasDmInvite(payload))) return;
    const user = this.#dmUser();
    if (!user || !(await this.#directory.dmRecipient(this.#bot, user, null)).owner) await this.#refuseCamel("camel_app_dm_invite");
  }

  /** Answer the event being handled. The `event` argument comes from the sandbox, so only the host's own is used. */
  async reply(event: BotEvent, message: OutgoingMessage | string, splitInvite = false): Promise<{ id: Snowflake | null }> {
    const e = this.#event;
    if (event?.bot !== this.#bot || event?.kind !== e.kind) throw new HostError("reply answers the event being handled");
    const parts = splitContent(message);
    if (parts) {
      // The first part's id is the message's.
      const first = await this.reply(event, parts[0]!, this.#splitInvite(message, parts, e.channel));
      const privateDm = ephemeralOf(message).ephemeral && e.guild && e.kind !== "interaction" && e.kind !== "command";
      let last = first;
      for (const part of parts.slice(1)) {
        if (privateDm && !last.id) break;
        last = await this.reply(event, part);
      }
      return first;
    }
    if (e.kind === "configChanged") throw new HostError("a configuration change has nothing to reply to; use ctx.discord.send(channel, message)");
    if (e.kind === "feed") throw new HostError("a feed event has nothing to reply to; use ctx.discord.send(channel, message)");
    if (e.kind === "schedule") throw new HostError("a schedule has nothing to reply to; use ctx.discord.send(channel, message)");
    if (e.kind === "erlc") throw new HostError("an ER:LC event has nothing to reply to; use ctx.discord.send(channel, message) in one of the bot's channels");
    if (e.kind === "agent") throw new HostError("an agent event has nothing to reply to; use ctx.discord.send(event.channel, message)");
    if (e.kind === "webhook") throw new HostError("a webhook has nothing to reply to; use ctx.discord.send(channel, message)");
    if (e.kind === "tool") throw new HostError("a tool call answers its agent with what run returns, not with ctx.reply");
    if (e.kind === "page") throw new HostError("a page call answers its page with what run returns, not with ctx.reply; post with ctx.discord.send(channel, message)");
    if (e.kind === "member") throw new HostError("a member event has nothing to reply to; use ctx.discord.send(channel, message) in one of the bot's channels");
    if (e.kind === "messageDeleted") throw new HostError("a deleted message has nothing to reply to; use ctx.discord.send(event.channel, message)");
    if (e.kind === "voice") throw new HostError("a voice event has nothing to reply to; use ctx.discord.send(channel, message) in one of the bot's channels");
    if (e.kind === "audit") throw new HostError("an audit log entry has nothing to reply to; use ctx.discord.send(channel, message) in one of the bot's channels");
    if (e.kind === "presence") throw new HostError("a presence event has nothing to reply to; use ctx.discord.send(channel, message) in one of the bot's channels");
    if (e.kind === "authorized") throw new HostError("an authorized event has nothing to reply to; DM them (ctx.discord.dm) or use ctx.discord.send(channel, message) in one of the bot's channels");
    if (e.kind === "twitch") throw new HostError("a twitch event has nothing to reply to; post with ctx.discord.send(channel, message) in one of the bot's channels (the one its server chose for alerts)");
    // Speech and a recording: in the voice channel's own text chat, where it was said (as ctx.discord.send there).
    if (e.kind === "speech" || e.kind === "recording") return this.send(e.channel, message);
    const interactive = e.kind === "command" || e.kind === "interaction";
    // A message's reply (a reaction's, an edit's) can't be private in its channel: one asked to be goes to the person
    // it answers as a DM, never to the channel. In a DM it is private as it is.
    const asked = interactive ? { ephemeral: false, message } : ephemeralOf(message);
    if (asked.ephemeral && e.guild) return { id: await this.#ephemeralAsDm("ctx.reply", asked.message, { splitInvite }) };
    if (asked.ephemeral) this.#log("ctx.reply: ephemeral was left out, as this conversation is a DM, which only that person sees", "warn");
    // In a DM (no server): it starts with the bot's name line, and has its button (dm-chat.ts).
    const line = await this.#lineIn(e.channel);
    const prepared = await this.#postMessage(asked.message, interactive, line, false, e.channel);
    const { files, ...built } = prepared.built;
    let payload = line ? withNameLine(built, line) : built;
    const dmUser = this.#inDm(e.channel) ? this.#dmUser() : null;
    const { nonce } = prepared;
    await this.#checkDmChannelInvite(e.channel, built, splitInvite);
    // A message's reply, a reaction's (to the message reacted to), an edit's (to the message edited) and a boost's (to its message).
    if (e.kind === "message" || e.kind === "reaction" || e.kind === "messageEdited" || e.kind === "boost") {
      // As a persona it can't be a Discord reply: a line linking the message answered, and naming its author, instead.
      const persona = e.guild ? await this.#persona(e.channel) : null;
      if (persona) {
        // A reaction's message may be a bot's (the app's, or a webhook's): only a message's or an edit's author is named.
        const author = e.kind === "reaction" ? null : e.user.id;
        const id = await this.#personas!.send(persona, asPersonaReply(await this.#rolePings(payload, e.channel, true), replyLine(e.guild!, e.channel, e.message.id, author)), files, nonce.nonce, sendDepth(e), this.#personaVia);
        if (id) { this.#acted = true; return { id }; }
      }
      const sent = await this.#dmPost(dmUser, e.channel, await this.#pings(await this.#rolePings(payload, e.channel), e.channel), (body) => this.#rest.post<{ id: Snowflake }>(`/channels/${e.channel}/messages`, {
        dm: this.#inDm(e.channel), body: { ...body, ...nonce, message_reference: { message_id: e.message.id, fail_if_not_exists: false } }, ...uploading(files),
      }));
      if (this.#inDm(e.channel)) this.#countDm("bot_reply");
      return { id: await this.#record(e.channel, sent) };
    }

    const hook = this.#hook();
    payload = await this.#pings(await this.#rolePings(payload, e.channel), e.channel);
    // An `ephemeral` command was deferred privately: all its replies stay private.
    const privately = e.interaction.ephemeral === true;
    if (privately) payload.flags = (payload.flags ?? 0) | MessageFlags.EPHEMERAL;
    if (this.#deferredMessage && !this.#originalUsed) {
      this.#originalUsed = true;
      // Ephemerality is fixed by the deferral. A first reply that matches it replaces the "thinking…" (a layout one
      // too: Discord makes a layout from an interaction's response only by this edit); an ephemeral reply to a public
      // deferral removes it and follows up privately instead.
      if (privately || !((payload.flags ?? 0) & MessageFlags.EPHEMERAL)) {
        const sent = await this.#viaHook("reply", () => this.#rest.patch<{ id: Snowflake }>(`${hook}/messages/@original`, { dm: this.#inDm(e.channel), auth: false, body: editBody(payload), ...uploading(files) }));
        if (this.#inDm(e.channel)) this.#countDm("bot_reply");
        return { id: await this.#record(e.channel, sent) };
      }
      await this.#rest.delete(`${hook}/messages/@original`, { auth: false }).catch(() => undefined);
    }
    const sent = await this.#viaHook("reply", () => this.#dmPost(dmUser, e.channel, payload, (body) => this.#rest.post<{ id: Snowflake }>(hook, { dm: this.#inDm(e.channel), auth: false, body, ...uploading(files) })));
    if (this.#inDm(e.channel)) this.#countDm("bot_reply");
    return { id: await this.#record(e.channel, sent) };
  }

  async send(channel: Snowflake, message: OutgoingMessage | string, splitInvite = false): Promise<{ id: Snowflake }> {
    const parts = splitContent(message);
    if (parts) {
      // The first part's id is the message's.
      const first = await this.send(channel, parts[0]!, this.#splitInvite(message, parts, channel));
      for (const part of parts.slice(1)) await this.send(channel, part);
      return first;
    }
    const target = await this.#checkChannel(channel);
    const asked = ephemeralOf(message);
    if (asked.ephemeral) {
      const e = this.#event;
      if (target !== e.channel) throw new HostError(`invalid message: ${EPHEMERAL_ONLY}: a message posted in a channel is seen by everyone there. Leave ephemeral out, or DM the person (ctx.discord.dm)`);
      // The event's own channel: an ephemeral message there is what a reply can be (a command's, privately), or a DM.
      if (e.kind === "command" || e.kind === "interaction") {
        const { id } = await this.reply(e, message, splitInvite);
        if (!id) throw new HostError("Discord didn't return the message");
        this.#log("ctx.discord.send: the ephemeral message in the command's own channel went as its private reply (ctx.reply sends one)", "warn");
        return { id };
      }
      if (e.guild) {
        const id = await this.#ephemeralAsDm("ctx.discord.send", asked.message, { strict: true, splitInvite });
        return { id: id! };
      }
      this.#log("ctx.discord.send: ephemeral was left out, as this conversation is a DM, which only that person sees", "warn");
      message = asked.message;
    }
    const line = await this.#lineIn(target);
    const prepared = await this.#postMessage(message, false, line, false, target);
    const { files, ...built } = prepared.built;
    const payload = line ? withNameLine(built, line) : built;
    const { nonce } = prepared;
    await this.#checkDmChannelInvite(target, built, splitInvite);
    const persona = await this.#persona(target);
    if (persona) {
      const id = await this.#personas!.send(persona, await this.#rolePings(payload, target, true), files, nonce.nonce, sendDepth(this.#event), this.#personaVia);
      if (id) { this.#acted = true; return { id }; }
    }
    const dmUser = this.#inDm(target) ? this.#dmUser() : null;
    const sent = await this.#dmPost(dmUser, target, await this.#pings(await this.#rolePings(payload, target), target), (body) => this.#rest.post<{ id: Snowflake }>(`/channels/${target}/messages`, { dm: this.#inDm(target), body: { ...body, ...nonce }, ...uploading(files) }));
    if (this.#inDm(target)) this.#countDm("bot_reply");
    const id = await this.#record(target, sent);
    if (!id) throw new HostError("Discord didn't return the message");
    return { id };
  }

  async edit(channel: Snowflake, messageId: Snowflake, message: OutgoingMessage | string): Promise<void> {
    const target = await this.#checkChannel(channel);
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    const e = this.#event;
    // A component's message is the bot's own: its custom id was namespaced to this bot and checked on the way in.
    const componentMessage = e.kind === "interaction" && e.message?.id === messageId && target === e.channel;
    if (!componentMessage && this.#userContext) throw new HostError(`edit: ${USER_CONTEXT_ONLY}`);
    if (!componentMessage && (await this.#directory.sentBy(target, messageId)) !== this.#bot) throw new HostError("a bot can only edit its own messages");
    // With files, the payload's `attachments` lists only them: they replace the message's.
    const line = await this.#lineIn(target);
    const { built: { files, ...payload } } = await this.#postMessage(message, false, line, true, target);
    // In a DM, the name line again where the edit replaces the content or layout that had it.
    const body = line ? withNameLineEdit(editBody(payload), line) : editBody(payload);
    await this.#checkDmChannelInvite(target, payload);
    // A persona's message is its webhook's to change (personas.ts).
    const webhook = componentMessage ? null : await this.#personas?.webhookOf(target, messageId);
    // In a DM on the shared app, the message keeps its button (dm-chat.ts), one change at a time there.
    const from = this.#inDm(target) ? await this.#dmSender(this.#dmUser(), target) : null;
    const patch = async (body: Omit<DiscordMessagePayload, "files">) => {
      body = await this.#rolePings(body, target, !!webhook);
      // After a deferred update, @original is the message the component is on (this also works for ephemeral ones).
      if (componentMessage) await this.#viaHook("edit", async () => this.#rest.patch(`${this.#hook()}/messages/@original`, { dm: this.#inDm(target), auth: false, body: await this.#pings(body, target, true), ...uploading(files) }));
      else if (webhook) await this.#personas!.edit(webhook, target, messageId, body, files, this.#personaVia);
      else await this.#rest.patch(`/channels/${target}/messages/${messageId}`, { dm: this.#inDm(target), body: await this.#pings(body, target, true), ...uploading(files) });
    };
    try {
      if (from) await this.#dmChat!.chat.edit(from, messageId, body, patch);
      else await patch(body);
      this.#acted = true;
    } catch (error) {
      if (error instanceof PersonaGone) throw new HostError(error.message);
      // Discord can't turn a layout message back into content: the likeliest 400 for an edit without one.
      if (error instanceof DiscordApiError && error.status === 400 && !isLayout(payload)) {
        throw new HostError(`${error.message}. If that message was sent with \`layout\`, edit it with \`layout\` too: a layout message can't go back to content and embeds`);
      }
      throw error;
    }
  }

  async delete(channel: Snowflake, messageId: Snowflake): Promise<void> {
    const target = await this.#checkChannel(channel);
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    const e = this.#event;
    // As for edit: a component's message is the bot's own, and any other must be in the ledger as its.
    const componentMessage = e.kind === "interaction" && e.message?.id === messageId && target === e.channel;
    if (!componentMessage && this.#userContext) throw new HostError(`delete: ${USER_CONTEXT_ONLY}`);
    if (!componentMessage && (await this.#directory.sentBy(target, messageId)) !== this.#bot) throw new HostError("a bot can only delete its own messages");
    await this.#actionRoom(); this.#take();
    const webhook = componentMessage ? null : await this.#personas?.webhookOf(target, messageId);
    try {
      if (componentMessage) await this.#viaHook("delete", () => this.#rest.delete(`${this.#hook()}/messages/@original`, { auth: false }));
      else if (webhook) await this.#personas!.delete(webhook, target, messageId, this.#personaVia);
      else await this.#rest.delete(`/channels/${target}/messages/${messageId}`);
      this.#acted = true;
    } catch (error) {
      if (error instanceof PersonaGone) throw new HostError(error.message);
      // Already gone (a retried event's delete, or a moderator's): what was asked is done, but not by this run, as far
      // as it can tell (nothing records a delete), so it hasn't acted.
      if (!(error instanceof DiscordApiError && error.status === 404)) throw error;
    }
  }

  // Anyone's messages and DMs (the manifest's `messages`): deletes in the bot's channels only, never another camel
  // bot's message (all share the app's user), and DMs only to members of the bot's servers. Each is in the ledger
  // (discord_actions) and the bot's logs, and a delete in the server's audit log with its reason.

  /** The server a channel is in: use the event and directory before asking Discord, or null for a DM. */
  async #guildOf(channel: Snowflake): Promise<Snowflake | null> {
    if (channel === this.#event.channel) return this.#event.guild;
    const known = await this.#directory.channelGuild(this.#bot, channel);
    if (known) return known;
    const raw = await this.#call("View Channel", null, () => this.#rawChannel(channel));
    return raw.guild_id ?? null;
  }

  /** Refuse another camel bot's message: the shared app's user deletes its own without Manage Messages. */
  async #notOtherBots(channel: Snowflake, messageIds: Snowflake[]): Promise<void> {
    for (const id of messageIds) {
      const sender = await this.#directory.sentBy(channel, id);
      if (sender && sender !== this.#bot) throw new HostError(`message ${id} is another camel bot's: a bot deletes only its own messages and people's`);
    }
  }

  async deleteMessage(channel: Snowflake, messageId: Snowflake, options: ModerationOptions): Promise<void> {
    requireCapability(this.#capabilities, "messages", "deleteMessage");
    const target = await this.#checkChannel(channel);
    const id = snowflake(messageId, "messageId");
    const { reason } = checkModeration(options);
    await this.#notOtherBots(target, [id]);
    const guild = await this.#guildOf(target);
    await this.requirePublicCapability("messages", guild);
    if (!guild) throw new HostError("a bot deletes messages in its servers' channels, not in a DM");
    try {
      await this.#act({ guild, action: "deleteMessage", target: id, reason: reason ?? null }, `deleted message ${id} in channel ${target}`,
        async () => this.#call("Manage Messages", guild, async () => this.#rest.delete(`/channels/${target}/messages/${id}`, { reason: await this.#reason(reason) })),
        /isn't in that channel/, { limiter: this.#deleteLimiter });
    } catch (error) {
      // Gone already (a moderator's, or the author's) is as good.
      if (!(error instanceof HostError && /isn't in that channel/.test(error.message))) throw error;
    }
  }

  async deleteMessages(channel: Snowflake, messageIds: Snowflake[], options: ModerationOptions): Promise<void> {
    requireCapability(this.#capabilities, "messages", "deleteMessages");
    const target = await this.#checkChannel(channel);
    const ids = checkMessageIds(messageIds);
    const { reason } = checkModeration(options);
    await this.#notOtherBots(target, ids);
    const guild = await this.#guildOf(target);
    await this.requirePublicCapability("messages", guild);
    if (!guild) throw new HostError("a bot deletes messages in its servers' channels, not in a DM");
    // Discord's bulk delete takes 2-100; one is an ordinary delete.
    if (ids.length === 1) return this.deleteMessage(target, ids[0]!, options);
    await this.#act({ guild, action: "deleteMessages", target, reason: reason ?? null, n: ids.length }, `deleted ${ids.length} messages in channel ${target}`,
      async () => this.#call("Manage Messages", guild, async () => this.#rest.post(`/channels/${target}/messages/bulk-delete`, { body: { messages: ids }, reason: await this.#reason(reason) })),
      /isn't in that channel/, { limiter: this.#deleteLimiter });
  }

  /**
   * Where an id that doesn't say its server (a person to DM, a role, an emoji, a sticker, a scheduled event) is looked
   * for: the event's server first, then the bot's others, at most MANAGE_LIMITS.dmGuilds; only the event's for a page
   * call that `#pageScoped` keeps in its server.
   */
  #searchOrder(guilds: readonly Snowflake[]): Snowflake[] {
    const event = this.#event.guild && guilds.includes(this.#event.guild) ? [this.#event.guild] : [];
    return this.#pageScoped ? event : [...event, ...guilds.filter(guild => guild !== this.#event.guild)].slice(0, MANAGE_LIMITS.dmGuilds);
  }

  /** The first of the bot's servers (the event's first) that `user` is a member of, or null. */
  async #sharedGuild(user: Snowflake): Promise<Snowflake | null> {
    const guilds = await this.#directory.botGuilds(this.#bot);
    for (const guild of this.#searchOrder(guilds)) {
      if (await this.#otherGuild(guild) && (guild !== this.#event.guild || !("user" in this.#event) || this.#event.user?.id !== user)) continue;
      try {
        await this.#call("View Channel", guild, () => this.#rest.get(`/guilds/${guild}/members/${user}`));
        return guild;
      } catch (error) {
        if (!(error instanceof HostError && /isn't a member/.test(error.message))) throw error;
      }
    }
    return null;
  }

  async #refuseCamel(rule: CamelRule): Promise<never> {
    if (!this.#reportedRules.has(rule)) {
      this.#reportedRules.add(rule);
      limitHit(rule, this.#bot, null);
      await this.#directory.recordCamelHit(this.#bot, rule).catch(error => console.error(JSON.stringify({ type: "camel_rule_hit_failed", bot: this.#bot, rule, error: (error as Error).message })));
    }
    throw new CamelRuleError(rule);
  }

  /** Check consent before looking up membership or opening a DM. The existing server-owner exception needs a cooldown. */
  async #dmRules(user: string, guild: string | null, payload: Parameters<typeof hasDmInvite>[0], splitInvite = false) {
    if (this.#ownApp) return { limited: false, ownerGuild: null, allowInvite: true };
    const recipient = await this.#directory.dmRecipient(this.#bot, user, guild);
    if (recipient.owner) return { limited: false, ownerGuild: null, allowInvite: true };
    const choseNow = this.#event.user?.id === user && (choseForDm(this.#event) || (this.#event.kind === "interaction" && this.#event.dmOpened === true));
    let ownerGuild: string | null = null;
    if (!recipient.chosen && !choseNow) {
      const knownOwner = recipient.serverOwner || (guild && (await this.#servers.get(guild))?.owner === user);
      if (!guild || !knownOwner || await publicPermissions(this.#publicConsent, guild) !== undefined) return this.#refuseCamel("camel_app_dm_not_used");
      ownerGuild = guild;
    }
    if (splitInvite || hasDmInvite(payload)) return this.#refuseCamel("camel_app_dm_invite");
    if (ownerGuild && (await this.getServer(ownerGuild)).owner !== user) return this.#refuseCamel("camel_app_dm_not_used");
    return { limited: !choseNow, ownerGuild, allowInvite: false };
  }

  async dm(user: Snowflake, message: OutgoingMessage | string, options: { guild?: Snowflake } = {}): Promise<{ id: Snowflake }> {
    // The person whose Chat in DMs click this is asked for the DM. A greeting from that handler needs no messages capability.
    const e = this.#event;
    snowflake(user, "user");
    if (user === this.#app) throw new HostError("a bot can't DM its own app");
    await this.#rest.checkDm();
    await this.#actionRoom(); this.#take();
    const nonce = this.#nonce();
    const requested = options.guild === undefined ? e.guild : await this.#readable(options.guild, "dm");
    let ownerGuild: string | null = null;
    if (!this.#capabilities.messages && !(e.kind === "interaction" && e.dmOpened && e.user.id === user)) {
      if (requested && await publicPermissions(this.#publicConsent, requested) === undefined && (await this.getServer(requested).catch(() => null))?.owner === user) ownerGuild = requested;
      if (!ownerGuild) requireCapability(this.#capabilities, "messages", "dm");
    }
    // Only the event's public server can be the shared server. Resolve it before applying the Camel rules.
    const needsConsent = e.guild && e.user?.id === user && await publicPermissions(this.#publicConsent, e.guild) !== undefined;
    const consentGuild = needsConsent ? await this.#sharedGuild(user) : null;
    if (consentGuild && this.#capabilities.messages) await this.requirePublicCapability("messages", consentGuild);
    if (consentGuild && ownerGuild && await publicPermissions(this.#publicConsent, consentGuild) !== undefined) requireCapability(this.#capabilities, "messages", "dm");
    const line = await this.#line();
    // A picture goes only through its own server, known once the recipient's is: the rules read the message without
    // its pictures (none read, no warning), and it is built again with them once the DM's server is found.
    const pictures = hasPictures(message);
    const checked = pictures ? await this.#pictureMessage(message, false, line, { targetGuild: null, warn: () => {} })
      : await this.#message(message, false, line);
    const rules = await this.#dmRules(user, requested, checked);
    rules.ownerGuild ??= ownerGuild;
    const member = await this.#user(user, "DM");
    const guild = needsConsent ? consentGuild : await this.#sharedGuild(member);
    if (!guild && this.#pageScoped) throw new HostError(await this.#otherGuild(this.#event.guild!) ? PAGE_DM_LINKED : PAGE_DM_ELSEWHERE);
    if (!guild) throw new HostError("that user isn't a member of any server this bot is added to: a bot DMs only its servers' members");
    if (!needsConsent && this.#capabilities.messages) await this.requirePublicCapability("messages", guild);
    const { files, ...payload } = pictures ? await this.#pictureMessage(message, false, line, { targetGuild: guild }) : checked;
    // A gallery item or thumbnail put back with its picture can carry an invite in its description.
    if (pictures && !rules.allowInvite && hasDmInvite(payload)) return this.#refuseCamel("camel_app_dm_invite");
    return { id: await this.#sendDm(guild, member, payload, files, "bot_dm", line, rules, nonce) };
  }

  /**
   * A DM to a member of `guild`, in the ledger and the bot's logs, at the DM rate, starting with the bot's name line
   * (`line`: `built` was checked with its room) and with its button (dm-chat.ts); counted as `kind`.
   */
  async #sendDm(guild: Snowflake, member: Snowflake, built: Omit<DiscordMessagePayload, "files">, files: DiscordMessagePayload["files"], kind: DmKind, line: string | null, rules: { limited: boolean; ownerGuild: string | null }, nonce: { nonce?: string; enforce_nonce?: true }): Promise<Snowflake> {
    const payload = this.#withoutRolePings(line ? withNameLine(built, line) : built);
    if (rules.ownerGuild && !(await this.#directory.claimOwnerDm(this.#bot, rules.ownerGuild, member))) {
      throw new HostError("the owner was already DMed in the last 10 minutes; try again later");
    }
    let id: Snowflake | null = null;
    // A retried event's DM is asked again: its nonce gets the first one back rather than a second DM.
    await this.#act({ guild, action: "dm", target: member, reason: null, camelLimited: rules.limited }, `sent a DM to user ${member}`, async () => {
      const dmSource = { kind: "bot" as const, bot: this.#bot, guild, person: member };
      const channel = await this.#call("Send Messages", guild, () => this.#rest.post<{ id: Snowflake }>("/users/@me/channels", { dmSource, body: { recipient_id: member } }));
      if (!isSnowflake(channel?.id)) throw new Error("Discord didn't return the DM channel");
      const sent = await this.#call("Send Messages", guild, () => this.#dmPost(member, channel.id, payload, (body) => this.#rest.post<{ id: Snowflake }>(`/channels/${channel.id}/messages`, { dm: true, dmSource, body: { ...body, ...nonce }, ...uploading(files) })));
      // A reply to it goes to this bot when it chats in DMs (messages.ts dmRoute reads the ledger).
      id = await this.#record(channel.id, sent);
    }, undefined, { limiter: this.#dmLimiter, again: true });
    if (!id) throw new HostError("Discord didn't return the message");
    this.#countDm(kind);
    return id;
  }

  /**
   * An ephemeral message in a server channel outside a command's or component's reply, where Discord has none: to the
   * person the event is from (who wrote, reacted or edited there, so a member of its server), as a DM; never to the
   * channel. It needs no `messages: true`, which is for DMs to anyone: this one goes only to whom the bot answers. Its id,
   * or null when the DM failed (DMs off, the DM rate): nothing is sent then, and with `strict` it throws. Either way the
   * bot's logs say what happened, as a warning its owner sees. An app stop fails the event with its stop message.
   */
  async #ephemeralAsDm(call: string, message: OutgoingMessage | string, { strict = false, splitInvite = false } = {}): Promise<Snowflake | null> {
    const e = this.#event;
    const user = "user" in e && e.user ? e.user.id : null;
    // A message the bot got wrong fails as it always did: that is its code's to fix, not this.
    const line = await this.#line();
    const plain = hasPictures(message) ? null : await this.#message(message, false, line);
    try {
      if (!user || !e.guild) throw new HostError("the event has no person to send it to");
      await this.#rest.checkDm();
      await this.#actionRoom(); this.#take();
      const nonce = this.#nonce();
      const { files, ...payload } = plain ?? await this.#pictureMessage(message, false, line);
      const rules = await this.#dmRules(user, e.guild, payload, splitInvite);
      const id = await this.#sendDm(e.guild, user, payload, files, "bot_ephemeral", line, rules, nonce);
      this.#log(`${call}: ${EPHEMERAL_ONLY}, so this message went to user ${user} as a DM instead of the channel`, "warn");
      return id;
    } catch (error) {
      return this.#ephemeralFailure(call, user, error, strict);
    }
  }

  #ephemeralFailure(call: string, user: string | null, error: unknown, strict: boolean): null {
    const why = error instanceof Error ? error.message : String(error);
    this.#log(`${call}: ${EPHEMERAL_ONLY}, and the DM to user ${user} instead failed (${why}): the message was not sent`, "warn");
    if (error instanceof AppDmsStopped) {
      limitHit("app_dms_stopped", this.#bot, null, error.code);
      throw error;
    }
    if (strict) {
      if (error instanceof CamelRuleError) throw error;
      throw new HostError(`${EPHEMERAL_ONLY}; it was to go to the person as a DM instead, which failed: ${why}`);
    }
    return null;
  }

  async react(channel: Snowflake, messageId: Snowflake, emoji: string): Promise<void> {
    const target = await this.#checkChannel(channel);
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    let parsed: ReturnType<typeof parseEmoji>;
    try {
      parsed = parseEmoji(emoji);
    } catch (error) {
      throw new HostError(error instanceof Error ? error.message : String(error));
    }
    await this.#actionRoom(); this.#take();
    const encoded = encodeURIComponent(parsed.id ? `${parsed.name}:${parsed.id}` : parsed.name);
    await this.#rest.put(`/channels/${target}/messages/${messageId}/reactions/${encoded}/@me`);
    this.#acted = true;
  }

  // Threads, channels and history (the manifest's `channels` and `history`; manage.ts checks their arguments). Every
  // bot on the shared app acts as one Discord user, so what each may touch is decided here: threads in its channels,
  // deletes only of what it made (the ledger, CreatedChannels), a made channel's overwrites set as it is made (and after
  // only with `roles`; never for a managed role or the app, and @everyone only hidden), and nothing in a server it isn't in. Each request names the bot in
  // the server's audit log.

  /** What the server's audit log says made a change (and why, when the bot said): all bots on the shared app share its user. */
  async #reason(why?: string): Promise<string> {
    const profile = await this.#directory.bot(this.#bot).catch(() => null);
    return `camel bot ${profile?.name ?? this.#bot} (${this.#bot})${why ? `: ${why}` : ""}`;
  }

  /** The app's own Discord user: a private channel it makes lets it in, and no overwrite may change it. */
  async #me(): Promise<Snowflake> {
    const me = await this.#rest.get<{ id: Snowflake }>("/users/@me");
    return me.id;
  }

  /**
   * A Discord call, its refusals said for the bot: a missing permission names it, with the link that grants it, and a
   * channel found gone is forgotten (`made`).
   */
  async #call<T>(needs: string, guild: Snowflake | null, call: () => Promise<T>, made?: Snowflake, does?: string): Promise<T> {
    await this.requirePublicGuild(guild);
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof DiscordApiError)) throw error;
      if (error.code === 50013) {
        const grant = grantUrl(this.#app, guild ?? undefined, botPermissions(this.#capabilities));
        if (does && OVERWRITES.has(does)) {
          throw new HostError(`Discord won't let the bot ${does}: its app needs the ${needs} permission in this server, and can allow or deny only the ` +
            `permissions it has itself (in the server, or in that channel). Someone who manages the server can grant them: ${grant}`);
        }
        // On a member or a role, Discord's hierarchy refuses the same way as a missing permission: say both.
        if (does) {
          throw new HostError(hierarchyRefusal(does, needs, grant));
        }
        throw new HostError(`the bot's Discord app lacks the ${needs} permission here (in this server, or this channel's permissions deny it). ` +
          `Someone who manages the server can grant it: ${grant}`);
      }
      if (error.code === 10026) throw new HostError("that user isn't banned in this server");
      if (error.code === 40032) throw new HostError("that member isn't in a voice channel");
      if (error.code === 50074) throw new HostError("Discord won't delete a channel this Community server requires (its rules or updates channel): pick another in Server Settings first");
      if (error.code === 30013) throw new HostError("this server has as many channels as Discord allows (500): delete some first");
      if (error.code === 30005) throw new HostError("this server has as many roles as Discord allows (250): delete some first");
      if (error.code === 50001) throw new HostError("the bot's Discord app can't see that channel (it needs View Channel there)");
      if (error.code === 10003) {
        if (made) await this.#directory.forgetCreated(this.#bot, made).catch(() => {});
        throw new HostError("that channel doesn't exist any more");
      }
      if (error.code === 10007 || error.code === 10013) throw new HostError("that user isn't a member of this server");
      if (error.code === 10011) throw new HostError("that role isn't in this server");
      if (error.code === 10014) throw new HostError("that emoji isn't in this server");
      if (error.code === 10060) throw new HostError("that sticker isn't in this server");
      if (error.code === 10070) throw new HostError("that scheduled event isn't in this server");
      if (error.code === 30008) throw new HostError("this server has as many emojis as its boost level allows: delete some first (ctx.discord.deleteEmoji)");
      if (error.code === 30039) throw new HostError("this server has as many stickers as its boost level allows: delete some first (ctx.discord.deleteSticker)");
      if (error.code === 30003) throw new HostError("this channel has as many pinned messages as Discord allows (250): unpin some first");
      if (error.code === 50045 || error.code === 50046) throw new HostError("Discord couldn't take that image (too big, or not one it reads)");
      if (error.code === 10008) throw new HostError("that message isn't in that channel");
      if (finalDmRefusal(error)) throw error;
      if (error.code === 50034) throw new HostError("Discord bulk-deletes only messages under 14 days old: delete older ones one at a time with ctx.discord.deleteMessage");
      if (error.code === 40003) throw new HostError("Discord is limiting how fast the app opens DMs: try again in a while");
      if (error.status === 400 || error.status === 403 || error.status === 404) throw new HostError(error.message.replace(/^Discord .*? failed: /, "Discord refused it: "));
      throw error;
    }
  }

  /**
   * A create's idempotency key: its event's delivery (or tool call) and its place among the handler's creates, so a
   * retried handler's same create gets the first run's channel. Without either, every create is new.
   */
  #createKey(): string {
    const e = this.#event;
    const id = e.kind === "tool" ? `tool:${e.call.id}` : e.kind === "page" ? `page:${e.call.id}:${e.call.user.id}:${e.at}` : e.delivery;
    const place = ++this.#creates;
    return id ? createHash("sha256").update(`${this.#bot}\n${id}\ncreate ${place}`).digest("base64url") : randomUUID();
  }

  /**
   * Make a thread, channel or role once per key: recorded before Discord is asked, so a retry gets what the first run made,
   * or (that run never heard back) finds it by name, made since; else `make` makes it.
   */
  async #create(entry: Omit<CreatedChannel, "channel" | "at">, find: (since: number) => Promise<Array<{ id: Snowflake }>>, make: () => Promise<Snowflake>): Promise<Snowflake> {
    const key = this.#createKey();
    const prior = await this.#directory.startCreate(this.#bot, key, entry);
    if (prior?.channel) return prior.channel;
    if (prior) {
      const candidates = await find(prior.at).catch(() => [] as Array<{ id: Snowflake }>);
      for (const candidate of candidates) {
        if (snowflakeTime(candidate.id) < prior.at - CREATE_SKEW_MS || (await this.#directory.createdChannel(this.#bot, candidate.id))) continue;
        await this.#directory.finishCreate(this.#bot, key, candidate.id);
        return candidate.id;
      }
    }
    let id: Snowflake;
    try {
      id = await make();
    } catch (error) {
      // Refused: nothing was made. A request that timed out may have made it, which a retry finds by name.
      if (error instanceof HostError || error instanceof DiscordApiError) await this.#directory.abortCreate(this.#bot, key).catch(() => {});
      throw error;
    }
    await this.#directory.finishCreate(this.#bot, key, id);
    return id;
  }

  /** A role a bot may let into (or keep out of) a channel it made, or give and take: not @everyone, and no bot's or integration's. */
  async #checkRole(guild: Snowflake, role: Snowflake): Promise<void> {
    if (role === guild) throw new HostError("@everyone's permissions are the server's to set, not a bot's");
    const found = await this.#call("View Channel", guild, () => this.#rest.get<{ managed?: boolean }>(`/guilds/${guild}/roles/${role}`));
    if (found.managed) throw new HostError("that role belongs to a bot or an integration: a bot can't change what it may do");
  }

  /** Room for one more channel in `guild`: the bot's live ones, less those deleted in Discord since. */
  async #roomFor(guild: Snowflake): Promise<void> {
    let live = await this.#directory.createdIn(this.#bot, guild, "channel");
    if (live.length < MANAGE_LIMITS.liveChannels) return;
    const present = new Set((await this.#call("View Channel", guild, () => this.#rest.get<RawChannel[]>(`/guilds/${guild}/channels`))).map((c) => c.id));
    // Not listed is deleted, or (from 2026-11-16, when Discord leaves those out) one it made but can no longer view,
    // which still counts: only a 404 forgets it.
    const gone = new Set<Snowflake>();
    for (const channel of live.filter((entry) => !present.has(entry))) {
      if (await this.#readChannel(channel).then(() => false, (error) => error instanceof DiscordApiError && error.status === 404)) {
        gone.add(channel);
        await this.#directory.forgetCreated(this.#bot, channel);
      }
    }
    live = live.filter((channel) => !gone.has(channel));
    if (live.length >= MANAGE_LIMITS.liveChannels) {
      throw new HostError(`a bot keeps at most ${MANAGE_LIMITS.liveChannels} channels it made in a server: delete some first (ctx.discord.deleteChannel)`);
    }
  }

  async createThread(channel: Snowflake, options: ThreadOptions): Promise<{ id: Snowflake }> {
    requireCapability(this.#capabilities, "channels", "createThread");
    let parent = snowflake(channel, "channel");
    let opts = checkThreadOptions(options);
    let place = await this.#place(parent);
    let moved: string | null = null;
    // Discord has no thread in a thread. One asked for in a thread of the bot's (a button in a ticket, say) is made
    // beside it, in that thread's channel, when that is the bot's own; a message there can't start it (that message
    // is in the thread), so it is a thread of its own, public as it would have been.
    if (place?.kind === "thread") {
      const beside = await this.#place(place.parent);
      if (beside && beside.kind !== "thread") {
        moved = `ctx.discord.createThread: ${parent} is a thread, and Discord has no thread in a thread, so “${opts.name}” was made in its channel ${place.parent}` +
          `${opts.message ? ", not started from the message (a message in a thread can't start one)" : ""}`;
        const { message: _, ...rest } = opts;
        opts = rest;
        parent = place.parent;
        place = beside;
      }
    }
    if (!place || place.kind === "thread") throw new HostError("a bot makes threads in its own channels (or ones it made), not in a thread");
    const raw = await this.#call("View Channel", null, () => this.#readChannel(parent), place.kind === "made" ? parent : undefined);
    const guild = raw.guild_id;
    if (!isSnowflake(guild)) throw new HostError("threads are made in a server's channels");
    await this.requirePublicCapability("channels", guild);
    // A forum's (or media channel's) thread is a post: public, and started by its first message, which Discord needs.
    const forum = raw.type === 15 || raw.type === 16;
    if (forum && opts.message) throw new HostError("a forum post starts with its own first message (`post`), not from a message");
    if (forum && (options as { private?: unknown }).private === true) throw new HostError("a forum post is public: leave private out");
    if (!forum && opts.post !== undefined) throw new HostError("`post` is for a forum or media channel's post: in a text channel, send to the thread once it is made");
    const plain = forum && !hasPictures(opts.post ?? opts.name) ? await this.#message(opts.post ?? opts.name, false) : null;
    if (opts.private && !forum && raw.type === 5) throw new HostError("an announcement channel has no private threads: pass private: false");
    await this.#actionRoom(); this.#take();
    const post = plain ?? (forum ? await this.#pictureMessage(opts.post ?? opts.name, false, null, { targetGuild: guild }) : null);
    const reason = await this.#reason();
    const needs = forum ? "Send Messages" : opts.private ? "Create Private Threads" : "Create Public Threads";
    const id = await this.#create(
      { guild, parent, kind: "thread", name: opts.name },
      async () => (await this.#rest.get<{ threads: RawChannel[] }>(`/guilds/${guild}/threads/active`)).threads.filter((t) => t.parent_id === parent && t.name === opts.name),
      async () => {
        await this.#roomToCreate();
        const archive = opts.autoArchive ?? 1440;
        const made = await this.#call(needs, guild, async () => {
          if (post) {
            const { files, ...built } = post;
            const message = await this.#pings(built, parent);
            return this.#rest.post<{ id: Snowflake }>(`/channels/${parent}/threads`, { body: { name: opts.name, auto_archive_duration: archive, message }, reason, ...uploading(files) });
          }
          return opts.message
            ? this.#rest.post<{ id: Snowflake }>(`/channels/${parent}/messages/${opts.message}/threads`, { body: { name: opts.name, auto_archive_duration: archive }, reason })
            : this.#rest.post<{ id: Snowflake }>(`/channels/${parent}/threads`, {
              body: { name: opts.name, type: opts.private ? 12 : 11, auto_archive_duration: archive, ...(opts.private ? { invitable: false } : {}) }, reason,
            });
        });
        if (!isSnowflake(made?.id)) throw new Error("Discord didn't return the thread");
        return made.id;
      },
    );
    this.#acted = true;
    if (moved) this.#log(moved, "warn");
    // Again on a retry: adding a member twice is a no-op.
    for (const member of opts.members) {
      await this.#actionRoom(); this.#take();
      await this.#call("Send Messages in Threads", guild, () => this.#rest.put(`/channels/${id}/thread-members/${member}`), id);
    }
    return { id };
  }

  async createChannel(options: ChannelOptions): Promise<{ id: Snowflake }> {
    requireCapability(this.#capabilities, "channels", "createChannel");
    const opts = checkChannelOptions(options);
    const guilds = await this.#directory.botGuilds(this.#bot);
    const guild = opts.guild ?? this.#event.guild ?? (guilds.length === 1 ? guilds[0]! : null);
    if (!guild) throw new HostError("pass options.guild: this event has no server, and the bot is in several");
    await this.requirePublicCapability("channels", guild);
    if (!guilds.includes(guild)) throw new HostError("a bot makes channels only in servers it is added to");
    const category = opts.category ?? null;
    if (category) {
      await this.#pageChannel(category);
      const raw = await this.#call("View Channel", guild, () => this.#readChannel(category));
      if (raw.type !== 4 || raw.guild_id !== guild) throw new HostError("category must be a category of that server");
    }
    const type = NEW_CHANNEL_TYPES[opts.type];
    // Who is let in to a voice channel connects and speaks there too.
    const allow = VOICE_TYPES.has(opts.type) ? MEMBER_ALLOW | Permissions.CONNECT | Permissions.SPEAK : MEMBER_ALLOW;
    const me = await this.#me();
    for (const entry of opts.permissions) if ("user" in entry && entry.user === me) throw new HostError("a bot can't change its app's own permissions");
    const roles = [...new Set([...opts.roles, ...opts.permissions.flatMap((entry) => ("role" in entry ? [entry.role] : []))])];
    for (const role of roles) await this.#checkRole(guild, role);
    await this.#actionRoom(); this.#take();
    const reason = await this.#reason();
    // Each member's and role's: see, post and read back for `members` and `roles`, then its own `permissions` on top.
    const own = new Map<Snowflake, { id: Snowflake; type: 0 | 1; allow: bigint; deny: bigint }>();
    for (const member of opts.members) if (member !== me) own.set(member, { id: member, type: 1, allow, deny: 0n });
    for (const role of opts.roles) own.set(role, { id: role, type: 0, allow, deny: 0n });
    for (const entry of opts.permissions) {
      const id = "user" in entry ? entry.user : entry.role;
      const base = own.get(id)?.allow ?? 0n;
      own.set(id, { id, type: "user" in entry ? 1 : 0, allow: (base | entry.allow) & ~entry.deny, deny: entry.deny });
    }
    const overwrites = [
      // Private: hidden from @everyone (the one change a bot may make to it), and open to the app itself.
      ...(opts.private ? [{ id: guild, type: 0, allow: "0", deny: String(Permissions.VIEW_CHANNEL) }, { id: me, type: 1, allow: String(SELF_ALLOW), deny: "0" }] : []),
      ...[...own.values()].map((o) => ({ id: o.id, type: o.type, allow: String(o.allow), deny: String(o.deny) })),
    ];
    for (const overwrite of overwrites) overwrite.allow = String(await this.#permissionBits(guild, BigInt(overwrite.allow)));
    const id = await this.#create(
      { guild, parent: category, kind: "channel", name: opts.name },
      async () => (await this.#rest.get<RawChannel[]>(`/guilds/${guild}/channels`)).filter((c) => c.type === type && c.name === keptName(opts.name, opts.type) && (c.parent_id ?? null) === category),
      async () => {
        await this.#roomFor(guild);
        await this.#roomToCreate();
        const made = await this.#call("Manage Channels", guild, () => this.#rest.post<{ id: Snowflake }>(`/guilds/${guild}/channels`, {
          body: { name: opts.name, type, ...(opts.topic ? { topic: opts.topic } : {}), ...(category ? { parent_id: category } : {}), permission_overwrites: overwrites }, reason,
        }), undefined, opts.permissions.length ? DOES.createChannel : undefined);
        if (!isSnowflake(made?.id)) throw new Error("Discord didn't return the channel");
        return made.id;
      },
    );
    this.#acted = true;
    return { id };
  }

  /** A channel the bot made, while it is in its server: what deletes take. */
  async #ownChannel(channel: unknown, call: string): Promise<CreatedChannel> {
    const id = snowflake(channel, "channel");
    const made = await this.#made(id);
    if (!made) throw new HostError(`ctx.discord.${call} takes a channel the bot made (createChannel)`);
    return made;
  }

  /**
   * A thread's members. A channel's are set as it is made: changing its overwrites afterwards needs Manage Roles, which
   * a server is asked for only with `roles`.
   */
  async #member(channel: Snowflake, user: Snowflake, add: boolean): Promise<void> {
    const call = add ? "addMember" : "removeMember";
    requireCapability(this.#capabilities, "channels", call);
    const target = snowflake(channel, "channel");
    const member = snowflake(user, "user");
    const place = await this.#place(target);
    await this.requirePublicChannelCapability("channels", target);
    // A channel it made: the member's overwrite, which needs Manage Roles (`roles`).
    if (place?.kind === "made" && this.#capabilities.roles) {
      return this.#overwrite(call, place.made.guild, target, { user: member }, add ? { allow: MEMBER_ALLOW, deny: 0n } : null, { made: true });
    }
    if (place?.kind === "made" || place?.kind === "bound") {
      throw new HostError(`ctx.discord.${call} takes a thread, or a channel the bot made when the manifest has \`roles: true\` too. Without it, a channel's members are set when it is made: ` +
        "use a private thread (createThread), or recreate the channel with its members");
    }
    if (place?.kind !== "thread") throw new HostError(`ctx.discord.${call} takes a thread in the bot's channels, or a channel it made`);
    if (!add && member === (await this.#me())) throw new HostError("a bot can't remove its app from a thread");
    await this.#actionRoom(); this.#take();
    const guild = place.made?.guild ?? this.#event.guild;
    await this.#call(add ? "Send Messages in Threads" : "Manage Threads", guild, () => add
      ? this.#rest.put(`/channels/${target}/thread-members/${member}`)
      : this.#rest.delete(`/channels/${target}/thread-members/${member}`), place.made ? target : undefined);
    this.#acted = true;
  }

  addMember(channel: Snowflake, user: Snowflake): Promise<void> {
    return this.#member(channel, user, true);
  }

  removeMember(channel: Snowflake, user: Snowflake): Promise<void> {
    return this.#member(channel, user, false);
  }

  /**
   * A user's or a role's overwrite in a channel the bot made, or (`everyone`, with `manageChannels`) in any channel of
   * its servers, @everyone's too: never a bot role's or the app's own.
   */
  async #overwrite(call: "addMember" | "removeMember" | "setPermissions", guild: Snowflake, channel: Snowflake, target: PermissionTarget, bits: { allow: bigint; deny: bigint } | null,
    options: { everyone?: boolean; made?: boolean; reason?: string } = {}): Promise<void> {
    const id = "user" in target ? target.user : target.role;
    await this.requirePublicCapability(options.everyone ? "manageChannels" : "roles", guild);
    if (bits) bits.allow = await this.#permissionBits(guild, bits.allow);
    if ("role" in target && !(options.everyone && target.role === guild)) await this.#checkRole(guild, target.role);
    else if ("user" in target && target.user === (await this.#me())) throw new HostError("a bot can't change its app's own permissions");
    const who = "user" in target ? `user ${id}` : id === guild ? "@everyone" : `role ${id}`;
    await this.#act({ guild, action: call, target: id, reason: options.reason ?? null }, `${call} ${who} in channel ${channel}`, () => this.#call(
      "Manage Roles", guild, async () => bits
        ? this.#rest.put(`/channels/${channel}/permissions/${id}`, { body: { type: "user" in target ? 1 : 0, allow: String(bits.allow), deny: String(bits.deny) }, reason: await this.#reason(options.reason) })
        : this.#rest.delete(`/channels/${channel}/permissions/${id}`, { reason: await this.#reason(options.reason) }),
      options.made ? channel : undefined, DOES.setPermissions,
    ));
  }

  async setPermissions(channel: Snowflake, target: PermissionTarget, permissions: ChannelPermissions | null, options: ModerationOptions = {}): Promise<void> {
    const checked = checkTarget(target);
    const bits = checkPermissions(permissions);
    const { reason } = checkModeration(options);
    const change = bits && { allow: bits.allow, deny: bits.deny };
    // Any channel in its servers, @everyone's permissions too.
    if (this.#capabilities.manageChannels) {
      const raw = await this.#serverChannel(channel, "setPermissions");
      return this.#overwrite("setPermissions", raw.guild_id, raw.id, checked, change, { everyone: true, made: !!(await this.#made(raw.id)), ...(reason ? { reason } : {}) });
    }
    requireCapability(this.#capabilities, "channels", "setPermissions");
    requireCapability(this.#capabilities, "roles", "setPermissions");
    const made = await this.#ownChannel(channel, "setPermissions");
    await this.requirePublicCapability("channels", made.guild);
    if (made.kind !== "channel") throw new HostError("ctx.discord.setPermissions takes a channel the bot made, not a thread (use addMember)");
    await this.#overwrite("setPermissions", made.guild, channel, checked, change, { made: true, ...(reason ? { reason } : {}) });
  }

  // Any channel in the bot's servers (the manifest's `manageChannels`): read, edited, locked, hidden, copied and
  // deleted, as Discord lets its app (Manage Channels, Manage Roles). Each is in the server's audit log with its reason,
  // the ledger (discord_actions) and the bot's logs. A channel it made stays its own to edit with `channels` alone.

  /** A channel (not a thread) in one of the bot's servers, as Discord has it now. */
  async #serverChannel(channel: unknown, call: string, threads = false): Promise<RawChannel & { guild_id: Snowflake }> {
    const id = snowflake(channel, "channel");
    // Before the read below: another server's id is refused at the cost of one of the event's actions.
    await this.#pageChannel(id);
    const raw = await this.#call("View Channel", null, () => this.#readChannel(id), (await this.#made(id)) ? id : undefined);
    if (!raw.guild_id || !(await this.#directory.botGuilds(this.#bot)).includes(raw.guild_id)) throw new HostError(`ctx.discord.${call} takes a channel in a server the bot is added to`);
    await this.requirePublicGuild(raw.guild_id);
    if (!threads && THREAD_TYPES.has(raw.type)) throw new HostError(`ctx.discord.${call} takes a channel, not a thread (threads: editThread, deleteChannel)`);
    if (await publicPermissions(this.#publicConsent, raw.guild_id) !== undefined) {
      const made = await this.#made(id);
      await this.requirePublicCapability(call === "getChannel" ? ["channels", "manageChannels"]
        : call === "cloneChannel" || call === "setPermissions" || !made ? "manageChannels" : ["channels", "manageChannels"], raw.guild_id);
    }
    return raw as RawChannel & { guild_id: Snowflake };
  }

  /** A channel the bot made (with `channels`, and `roles` for permissions), or any with `manageChannels`. */
  async #manageable(channel: unknown, call: string, roles = false): Promise<void> {
    if (this.#capabilities.manageChannels) return;
    const made = this.#capabilities.channels && (!roles || this.#capabilities.roles) ? await this.#made(snowflake(channel, "channel")) : null;
    if (made?.kind !== "channel") requireCapability(this.#capabilities, "manageChannels", call);
  }

  async getChannel(channel: Snowflake): Promise<ChannelInfo> {
    requireCapability(this.#capabilities, ["channels", "manageChannels"], "getChannel");
    const raw = await this.#serverChannel(channel, "getChannel", true);
    await this.#actionRoom(); this.#take();
    return channelInfo(raw);
  }

  async editChannel(channel: Snowflake, edit: ChannelEdit, options: ModerationOptions = {}): Promise<void> {
    const body = checkChannelEdit(edit);
    const { reason } = checkModeration(options);
    await this.#manageable(channel, "editChannel");
    const raw = await this.#serverChannel(channel, "editChannel");
    const guild = raw.guild_id;
    const parent = body.parent_id;
    if (parent) {
      await this.#pageChannel(parent);
      const category = await this.#call("View Channel", guild, () => this.#readChannel(parent));
      if (category.type !== 4 || category.guild_id !== guild) throw new HostError("category must be a category of that server");
    }
    const said = Object.keys(edit as object).filter((key) => (edit as Record<string, unknown>)[key] !== undefined).join(", ");
    await this.#act({ guild, action: body.name !== undefined && await publicPermissions(this.#publicConsent, guild) !== undefined ? "renameChannel" : "editChannel", target: raw.id, reason: reason ?? null }, `edited channel ${raw.id} (${said})`, async () => {
      try {
        // A rename or a new topic Discord allows twice in 10 minutes: refused at once, not waited for.
        await this.#call("Manage Channels", guild, async () => this.#rest.patch(`/channels/${raw.id}`, { body, reason: await this.#reason(reason), retries: 0 }));
      } catch (error) {
        if (error instanceof RateLimitedError) {
          throw new HostError(`Discord lets a channel's name or topic change twice every 10 minutes: try again in ${Math.ceil(error.retryAfterMs / 1000)} s`);
        }
        throw error;
      }
    });
  }

  /**
   * Deny or lift @everyone's `bits` in a channel, keeping its other permissions; a deny keeps the app's own view and
   * posting (an overwrite of its own), which @everyone's would take from it too.
   */
  async #everyone(call: "lockChannel" | "unlockChannel" | "hideChannel" | "unhideChannel", channel: Snowflake, bits: bigint, deny: boolean, options: ModerationOptions): Promise<void> {
    const { reason } = checkModeration(options);
    await this.#manageable(channel, call, true);
    const raw = await this.#serverChannel(channel, call);
    const guild = raw.guild_id;
    const me = await this.#me();
    const overwrite = (id: Snowflake) => raw.permission_overwrites?.find((o) => o.id === id);
    let allow = BigInt(overwrite(guild)?.allow ?? "0"), denied = BigInt(overwrite(guild)?.deny ?? "0");
    if (deny) {
      denied |= bits;
      allow &= ~bits;
    } else denied &= ~bits;
    allow = await this.#permissionBits(guild, allow);
    const self = overwrite(me);
    const keep = deny && (BigInt(self?.allow ?? "0") & KEEP_APP) !== KEEP_APP;
    const said = { lockChannel: "locked", unlockChannel: "unlocked", hideChannel: "hid", unhideChannel: "unhid" }[call];
    await this.#act({ guild, action: call, target: raw.id, reason: reason ?? null }, `${said} channel ${raw.id}`, async () => this.#call("Manage Roles", guild, async () => {
      const why = await this.#reason(reason);
      if (keep) {
        await this.#rest.put(`/channels/${raw.id}/permissions/${me}`, {
          body: { type: 1, allow: String(await this.#permissionBits(guild, BigInt(self?.allow ?? "0") | KEEP_APP)), deny: String(BigInt(self?.deny ?? "0") & ~KEEP_APP) }, reason: why,
        });
      }
      if (allow === 0n && denied === 0n) await this.#rest.delete(`/channels/${raw.id}/permissions/${guild}`, { reason: why });
      else await this.#rest.put(`/channels/${raw.id}/permissions/${guild}`, { body: { type: 0, allow: String(allow), deny: String(denied) }, reason: why });
    }, undefined, DOES.setPermissions));
  }

  lockChannel(channel: Snowflake, options: ModerationOptions = {}): Promise<void> {
    return this.#everyone("lockChannel", channel, LOCK_BITS, true, options);
  }

  unlockChannel(channel: Snowflake, options: ModerationOptions = {}): Promise<void> {
    return this.#everyone("unlockChannel", channel, LOCK_BITS, false, options);
  }

  hideChannel(channel: Snowflake, options: ModerationOptions = {}): Promise<void> {
    return this.#everyone("hideChannel", channel, HIDE_BITS, true, options);
  }

  unhideChannel(channel: Snowflake, options: ModerationOptions = {}): Promise<void> {
    return this.#everyone("unhideChannel", channel, HIDE_BITS, false, options);
  }

  async cloneChannel(channel: Snowflake, options: CloneOptions = {}): Promise<{ id: Snowflake }> {
    requireCapability(this.#capabilities, "manageChannels", "cloneChannel");
    const opts = checkClone(options);
    const raw = await this.#serverChannel(channel, "cloneChannel");
    const guild = raw.guild_id, parent = raw.parent_id ?? null, name = opts.name ?? raw.name ?? "channel";
    await this.#actionRoom(); this.#take();
    const reason = await this.#reason(opts.reason);
    // Its settings and everyone's permissions there, not its messages (Discord has no copy of its own: discord.js's way).
    const settings = Object.fromEntries(Object.entries({
      topic: raw.topic, nsfw: raw.nsfw, rate_limit_per_user: raw.rate_limit_per_user, bitrate: raw.bitrate, user_limit: raw.user_limit, rtc_region: raw.rtc_region,
      default_auto_archive_duration: raw.default_auto_archive_duration, position: raw.position,
    }).filter(([, value]) => value !== undefined && value !== null));
    const overwrites = (raw.permission_overwrites ?? []).map((o) => ({ id: o.id, type: Number(o.type) === 1 ? 1 : 0, allow: o.allow, deny: o.deny }));
    for (const overwrite of overwrites) overwrite.allow = String(await this.#permissionBits(guild, BigInt(overwrite.allow)));
    let made = false;
    const id = await this.#create(
      { guild, parent, kind: "channel", name },
      async () => (await this.#rest.get<RawChannel[]>(`/guilds/${guild}/channels`)).filter((c) => c.type === raw.type && c.id !== raw.id && c.name === channelName(name) && (c.parent_id ?? null) === parent),
      async () => {
        await this.#roomFor(guild);
        await this.#roomToCreate();
        const copy = await this.#call("Manage Channels", guild, () => this.#rest.post<{ id: Snowflake }>(`/guilds/${guild}/channels`, {
          body: { name, type: raw.type, ...settings, ...(parent ? { parent_id: parent } : {}), permission_overwrites: overwrites }, reason,
        }), undefined, DOES.cloneChannel);
        if (!isSnowflake(copy?.id)) throw new Error("Discord didn't return the channel");
        made = true;
        return copy.id;
      },
    );
    this.#acted = true;
    // A copy of one of its channels is one of its channels (a nuke's new channel goes on hearing what the old one did).
    if (await this.#directory.isBoundChannel(this.#bot, raw.id)) {
      const channels = await this.#directory.channels(this.#bot, guild);
      if (!channels.includes(id)) await this.#directory.bind(this.#bot, guild, [...channels, id]);
    }
    if (made) this.#log(`copied channel ${raw.id} as ${id} “${name}” in server ${guild}${opts.reason ? ` (reason: ${opts.reason})` : ""}`);
    return { id };
  }

  // Moderation and roles (the manifest's `moderation` and `roles`; manage.ts checks their arguments): only in a server
  // the bot is in, never on its app's own user, and otherwise as Discord's role hierarchy allows, whose refusals #call
  // says plainly. Each is rate-limited per bot (MANAGE_LIMITS.moderationPerMinute), named with its reason in the
  // server's audit log, kept in the ledger (discord_actions: once per key, and the watcher's record) and said in the
  // bot's logs.

  /** A server the bot is in (bound to some channel of). */
  async #guild(guild: unknown): Promise<Snowflake> {
    const id = snowflake(guild, "guild");
    // Before the bot's servers are read, so the refusal doesn't say which servers it is in.
    this.#pageGuild(id);
    if (!(await this.#directory.botGuilds(this.#bot)).includes(id)) throw new HostError("a bot moderates and manages roles only in servers it is added to");
    await this.requirePublicGuild(id);
    return id;
  }

  /** A member to act on: never the app itself. */
  async #user(user: unknown, does: string): Promise<Snowflake> {
    const id = snowflake(user, "user");
    if (id === (await this.#me())) throw new HostError(`a bot can't ${does} its own app`);
    return id;
  }

  /** An action's idempotency key: as a create's (#createKey), from its place among the handler's actions. */
  #actionKey(): string {
    const e = this.#event;
    const id = e.kind === "tool" ? `tool:${e.call.id}` : e.kind === "page" ? `page:${e.call.id}:${e.call.user.id}:${e.at}` : e.delivery;
    const place = ++this.#moderations;
    return id ? createHash("sha256").update(`${this.#bot}\n${id}\naction ${place}`).digest("base64url") : randomUUID();
  }

  /**
   * The moderation breaker (breaker.ts), for a destructive action just recorded (`fresh`: by this run, not a retry's
   * first one, which counted it): refused while the bot's breaker is tripped, and past its kind's limit in the window,
   * which trips it (its owner is told, and the team: owner-notices.ts, watcher.ts). A refused action is taken back.
   */
  async #guard(kind: DestructiveKind, entry: ModerationAction, key: string, fresh: boolean): Promise<void> {
    const other = await publicPermissions(this.#publicConsent, entry.guild) !== undefined;
    const scope = other ? entry.guild : undefined;
    const limits = other ? BREAKER_DEFAULTS : this.#breaker;
    let trip = await this.#directory.breaker(this.#bot, scope);
    if (!trip) {
      if (!fresh) return;
      const max = await publicPermissions(this.#publicConsent, entry.guild) !== undefined ? SAFETY_DEFAULTS.breaker[kind]
        : withOwnerLimits(this.#breaker, await this.#ownLimits(entry.guild)).max[kind];
      const count = await this.#directory.destroyed(this.#bot, actionsOf(kind, other), limits.windowMin * 60_000, scope);
      if (count <= max) return;
      trip = await this.#directory.tripBreaker(this.#bot, { kind, count, max, guild: entry.guild }, limits.cooloffMin * 60_000, scope);
      console.log(JSON.stringify({ type: "metric", name: "moderation_breaker_tripped", bot: this.#bot, kind, count, max, guild: entry.guild, until: trip.until.toISOString() }));
      this.#log(breakerMessage(trip, limits));
    }
    if (fresh) await this.#directory.abortAction(this.#bot, key).catch(() => {});
    limitHit("moderation_breaker", this.#bot, null, trip.kind);
    throw new HostError(breakerMessage(trip, limits));
  }

  /** Its owner's raised safety limits, or null (the defaults): a failed read is the defaults too. */
  async #ownLimits(guild: string | null): Promise<SafetyLimits | null> {
    if (await publicPermissions(this.#publicConsent, guild) !== undefined) return SAFETY_DEFAULTS;
    return this.#own ??= this.#directory.safetyLimits(this.#bot).catch(() => null);
  }

  /**
   * A DM takes its place in the bot's DM rate, once the minute lets it while the handler has time (5 s kept for the rest)
   * and `rateWaitMs` lets it wait, as a create does: the rate holds, and a batch goes on at its pace rather than failing. A
   * page call's never waits (`#pageRoom`).
   */
  async #dmRoom(): Promise<void> {
    if (await this.#pageRoom(this.#dmLimiter)) return;
    const left = this.#deadline === null ? 0 : this.#deadline() - Date.now() - 5_000;
    const started = performance.now();
    try { await this.#dmLimiter.wait(await this.#rateKey(), Math.max(0, Math.min(left, this.#rateWaitMs()))); }
    finally { this.#spent.limiterMs += performance.now() - started; }
  }

  /**
   * Room for one more moderation or role action, at the bot's rate (its owner's, when raised, held to its app's ceiling;
   * never below the node's): at once, or with "wait" on (the default) once the minute lets it while the handler has time
   * (5 s kept for the rest) and `moderationWaitMs` lets it wait, both asked again as it waits: it holds its bot's turn,
   * and every event behind it. Past that, the limiter's refusal. A page call's never waits (`#pageRoom`).
   */
  async #moderationRoom(guild: string | null): Promise<void> {
    const own = await this.#ownLimits(guild);
    const queue = own ? own.queue : SAFETY_DEFAULTS.queue;
    const other = await publicPermissions(this.#publicConsent, guild) !== undefined;
    const rate = other ? SAFETY_DEFAULTS.moderationPerMinute
      : moderationRate(own?.moderationPerMinute ?? 0, this.#ownApp, this.#moderationLimiter.limit);
    const more = other ? ". Other servers use the default limits. Try again in a later event." : moderationRefusal(rate, queue, this.#ownApp);
    if (await this.#pageRoom(this.#moderationLimiter, rate)) return;
    if (!queue) return this.#moderationLimiter.take(await this.#rateKey(), rate, more);
    const deadline = this.#deadline;
    const started = performance.now();
    try { await this.#moderationLimiter.wait(await this.#rateKey(), () => (deadline === null ? 0 : Math.min(deadline() - Date.now() - 5_000, this.#moderationWaitMs())), rate, more); }
    finally { this.#spent.limiterMs += performance.now() - started; }
  }

  /**
   * Take a moderation or role action once per key: counted and rate-limited, recorded before Discord is asked, skipped
   * when a run of the same event did it already, and said in the bot's logs. `gone`: the refusal a run that never heard
   * back leaves for its retry (a kick's member is gone), taken as done then. `limiter`: its rate (moderation's by
   * default); `again`: asked even when done already, for a call Discord keeps from repeating itself (a DM's nonce).
   * A destructive one (breaker.ts) goes through the bot's breaker first.
   */
  async #act(entry: ModerationAction, said: string, call: () => Promise<unknown>, gone?: RegExp, options: { limiter?: SendLimiter; again?: boolean } = {}): Promise<void> {
    // DMs already took room before checking their recipient.
    if (entry.action !== "dm") { await this.#actionRoom(); this.#take(); }
    // Its key from its place among the handler's calls, before any wait for room can reorder them.
    const key = this.#actionKey();
    if (options.limiter === this.#dmLimiter) await this.#dmRoom();
    else if (options.limiter) { if (!await this.#pageRoom(options.limiter)) options.limiter.take(await this.#rateKey()); }
    else await this.#moderationRoom(entry.guild);
    const other = await publicPermissions(this.#publicConsent, entry.guild) !== undefined;
    const prior = await this.#directory.startAction(this.#bot, key, { ...entry, publicServer: other, camelLimited: entry.camelLimited ?? (!this.#ownApp && (entry.action === "kick" || entry.action === "ban")) });
    if (prior?.refused) return this.#refuseCamel(prior.refused);
    if (prior?.dmError) throw new HostError(prior.dmError);
    if (prior?.done && !options.again) {
      this.#acted = true;
      return;
    }
    const destructive = (other ? PUBLIC_DESTRUCTIVE : DESTRUCTIVE)[entry.action];
    if (destructive) await this.#guard(destructive, entry, key, !prior);
    try {
      await call();
    } catch (error) {
      this.#permissionReads.clear();
      if (!(prior && error instanceof HostError && gone?.test(error.message))) {
        // Refused: nothing was done. A failure or a request that timed out may have done it, which a retry finds.
        if (entry.action === "dm" && finalDmRefusal(error)) {
          const message = error instanceof DiscordApiError && error.code === 50007
            ? "Discord won't deliver a DM to that user: they turned off DMs from this server's members, blocked the app, or share no server with it"
            : (error as Error).message;
          await this.#directory.refusedDm(this.#bot, key, message);
          throw new HostError(message);
        }
        if (error instanceof HostError || error instanceof AppDmsStopped || (error instanceof DiscordApiError && error.status < 500)) await this.#directory.abortAction(this.#bot, key).catch(() => {});
        throw error;
      }
    }
    // A member's roles or timeout, or a role, may have changed: the next permission read asks again.
    this.#permissionReads.clear();
    await this.#directory.finishAction(this.#bot, key);
    this.#acted = true;
    this.#log(`${said}${entry.reason ? ` (reason: ${entry.reason})` : ""}`);
  }

  async kick(guild: Snowflake, user: Snowflake, options: ModerationOptions): Promise<void> {
    requireCapability(this.#capabilities, "moderation", "kick");
    await this.requirePublicCapability("moderation", guild);
    const where = await this.#guild(guild);
    const { reason } = checkModeration(options);
    const member = await this.#user(user, "kick");
    await this.#act({ guild: where, action: "kick", target: member, reason: reason ?? null }, `kicked user ${member} from server ${where}`,
      async () => this.#call("Kick Members", where, async () => this.#rest.delete(`/guilds/${where}/members/${member}`, { reason: await this.#reason(reason) }), undefined, DOES.kick), /isn't a member/);
  }

  async ban(guild: Snowflake, user: Snowflake, options: BanOptions): Promise<void> {
    requireCapability(this.#capabilities, "moderation", "ban");
    await this.requirePublicCapability("moderation", guild);
    const where = await this.#guild(guild);
    const { reason, deleteMessageSeconds } = checkBan(options);
    const member = await this.#user(user, "ban");
    await this.#act({ guild: where, action: "ban", target: member, reason: reason ?? null }, `banned user ${member} from server ${where}${deleteMessageSeconds ? `, deleting ${deleteMessageSeconds} s of their messages` : ""}`,
      async () => this.#call("Ban Members", where, async () => this.#rest.put(`/guilds/${where}/bans/${member}`, { body: { delete_message_seconds: deleteMessageSeconds }, reason: await this.#reason(reason) }), undefined, DOES.ban));
  }

  async unban(guild: Snowflake, user: Snowflake, options: ModerationOptions): Promise<void> {
    requireCapability(this.#capabilities, "moderation", "unban");
    await this.requirePublicCapability("moderation", guild);
    const where = await this.#guild(guild);
    const { reason } = checkModeration(options);
    const member = snowflake(user, "user");
    await this.#act({ guild: where, action: "unban", target: member, reason: reason ?? null }, `unbanned user ${member} in server ${where}`,
      async () => this.#call("Ban Members", where, async () => this.#rest.delete(`/guilds/${where}/bans/${member}`, { reason: await this.#reason(reason) })), /isn't banned/);
  }

  async timeout(guild: Snowflake, user: Snowflake, until: number | string | null, options: ModerationOptions): Promise<void> {
    requireCapability(this.#capabilities, "moderation", "timeout");
    await this.requirePublicCapability("moderation", guild);
    const where = await this.#guild(guild);
    const { reason } = checkModeration(options);
    const end = checkTimeout(until);
    const member = await this.#user(user, "time out");
    await this.#act({ guild: where, action: end ? "timeout" : "untimeout", target: member, reason: reason ?? null },
      end ? `timed out user ${member} in server ${where} until ${end}` : `lifted user ${member}'s timeout in server ${where}`,
      async () => this.#call("Timeout Members (Moderate Members)", where, async () => this.#rest.patch(`/guilds/${where}/members/${member}`, { body: { communication_disabled_until: end }, reason: await this.#reason(reason) }), undefined, DOES.timeout));
  }

  async setNickname(guild: Snowflake, user: Snowflake, nick: string | null, options: ModerationOptions): Promise<void> {
    requireCapability(this.#capabilities, "moderation", "setNickname");
    await this.requirePublicCapability("moderation", guild);
    const where = await this.#guild(guild);
    const { reason } = checkModeration(options);
    const name = checkNickname(nick);
    const member = await this.#user(user, "rename");
    await this.#act({ guild: where, action: "setNickname", target: member, reason: reason ?? null },
      name ? `renamed user ${member} “${name}” in server ${where}` : `reset user ${member}'s nickname in server ${where}`,
      async () => this.#call("Manage Nicknames", where, async () => this.#rest.patch(`/guilds/${where}/members/${member}`, { body: { nick: name }, reason: await this.#reason(reason) }), undefined, DOES.setNickname));
  }

  /**
   * Move a member in voice to another voice or stage channel of the server, or (null) disconnect them: the manifest's
   * `moveMembers` (Move Members, and Connect for a move). Each is a moderation action, and the breaker's `voice` kind.
   * A disconnect of someone already out of voice is as good.
   */
  async moveMember(guild: Snowflake, user: Snowflake, channel: Snowflake | null, options: ModerationOptions): Promise<void> {
    requireCapability(this.#capabilities, "moveMembers", "moveMember");
    await this.requirePublicCapability("moveMembers", guild);
    const where = await this.#guild(guild);
    const { reason } = checkModeration(options);
    const to = channel === null || channel === undefined ? null : snowflake(channel, "channel");
    const member = await this.#user(user, to ? "move" : "disconnect");
    if (to) {
      await this.#pageChannel(to);
      const raw = await this.#call("View Channel", where, () => this.#readChannel(to));
      if (raw.guild_id !== where || !VOICE_TYPES.has(channelInfo(raw).type)) throw new HostError("ctx.discord.moveMember takes a voice or stage channel of that server (null disconnects them)");
    }
    try {
      await this.#act({ guild: where, action: to ? "moveMember" : "disconnectMember", target: member, reason: reason ?? null },
        to ? `moved user ${member} to voice channel ${to} in server ${where}` : `disconnected user ${member} from voice in server ${where}`,
        async () => this.#call(to ? "Move Members and Connect" : "Move Members", where, async () => this.#rest.patch(`/guilds/${where}/members/${member}`, { body: { channel_id: to }, reason: await this.#reason(reason) }),
          undefined, to ? DOES.moveMember : DOES.disconnectMember));
    } catch (error) {
      if (to || !(error instanceof HostError && /isn't in a voice channel/.test(error.message))) throw error;
    }
  }

  /**
   * An action outside Discord done for one of the bot's servers (`guild`: the event's when null, or the bot's only one),
   * such as a Roblox rank change (src/app/roblox-host.ts): taken once per key, rate-limited, in the ledger and the bot's
   * logs, and through the breaker when its action is destructive (breaker.ts), as a moderation action is.
   */
  async actOutside(call: string, action: string, guild: Snowflake | null, target: string, reason: string | undefined, said: string, act: () => Promise<unknown>): Promise<void> {
    const guilds = await this.#directory.botGuilds(this.#bot);
    const where = guild === undefined || guild === null ? (this.#event.guild ?? (guilds.length === 1 ? guilds[0]! : null)) : snowflake(guild, "guild");
    if (!where) throw new HostError(`${call}: pass \`guild\`, the server it is for (this event has none, and the bot is in several)`);
    this.#pageGuild(where);
    if (!guilds.includes(where)) throw new HostError(`${call} acts only for servers the bot is added to`);
    await this.requirePublicCapability(action.startsWith("roblox") ? "robloxRanks" : "erlcCommands", where);
    await this.#act({ guild: where, action, target, reason: reason ?? null }, `${said} (for server ${where})`, act);
  }

  /** Whether `user` is the event's person, or a member of one of the bot's servers. */
  async sharesServer(user: Snowflake): Promise<boolean> {
    const id = snowflake(user, "user");
    const own = (this.#event as { user?: unknown }).user;
    if (id === (typeof own === "string" ? own : (own as { id?: string } | null | undefined)?.id)) return true;
    await this.#actionRoom(); this.#take();
    return (await this.#sharedGuild(id)) !== null;
  }

  async #roleGrant(guild: Snowflake, id: Snowflake): Promise<void> {
    if (await publicPermissions(this.#publicConsent, guild) === undefined) return;
    await this.#actionRoom(); this.#take();
    const role = await this.#call("View Channel", guild, () => this.#rest.get<RawRole>(`/guilds/${guild}/roles/${id}`));
    await this.#permissionBits(guild, BigInt(role.permissions ?? "0"), true);
  }

  async #role(guild: Snowflake, user: Snowflake, role: Snowflake, options: ModerationOptions, add: boolean): Promise<void> {
    const call = add ? "addRole" : "removeRole";
    requireCapability(this.#capabilities, "roles", call);
    await this.requirePublicCapability("roles", guild);
    const where = await this.#guild(guild);
    const { reason } = checkModeration(options);
    const member = snowflake(user, "user");
    const id = snowflake(role, "role");
    if (add) await this.#roleGrant(where, id);
    if (id === where) throw new HostError("everyone has @everyone: it can't be given or taken");
    await this.#act({ guild: where, action: call, target: member, reason: reason ?? null }, `${add ? "gave" : "took"} role ${id} ${add ? "to" : "from"} user ${member} in server ${where}`,
      async () => this.#call("Manage Roles", where, async () => add
        ? this.#rest.put(`/guilds/${where}/members/${member}/roles/${id}`, { reason: await this.#reason(reason) })
        : this.#rest.delete(`/guilds/${where}/members/${member}/roles/${id}`, { reason: await this.#reason(reason) }), undefined, DOES[call]));
  }

  addRole(guild: Snowflake, user: Snowflake, role: Snowflake, options: ModerationOptions): Promise<void> {
    return this.#role(guild, user, role, options, true);
  }

  removeRole(guild: Snowflake, user: Snowflake, role: Snowflake, options: ModerationOptions): Promise<void> {
    return this.#role(guild, user, role, options, false);
  }

  /** Room for one more role in `guild`: the bot's live ones, less those deleted in Discord since. */
  async #roomForRole(guild: Snowflake): Promise<void> {
    let live = await this.#directory.createdIn(this.#bot, guild, "role");
    if (live.length < MANAGE_LIMITS.liveRoles) return;
    const present = new Set((await this.#call("Manage Roles", guild, () => this.#rest.get<RawRole[]>(`/guilds/${guild}/roles`))).map((r) => r.id));
    for (const role of live) if (!present.has(role)) await this.#directory.forgetCreated(this.#bot, role);
    live = live.filter((role) => present.has(role));
    if (live.length >= MANAGE_LIMITS.liveRoles) throw new HostError(`a bot keeps at most ${MANAGE_LIMITS.liveRoles} roles it made in a server: delete some first (ctx.discord.deleteRole)`);
  }

  async createRole(options: RoleOptions): Promise<{ id: Snowflake }> {
    requireCapability(this.#capabilities, "roles", "createRole");
    const { guild: given, name, body } = checkRoleOptions(options);
    const guilds = await this.#directory.botGuilds(this.#bot);
    const guild = given ?? this.#event.guild ?? (guilds.length === 1 ? guilds[0]! : null);
    if (!guild) throw new HostError("pass options.guild: this event has no server, and the bot is in several");
    await this.requirePublicCapability("roles", guild);
    if (!guilds.includes(guild)) throw new HostError("a bot makes roles only in servers it is added to");
    if (body.permissions !== undefined) body.permissions = String(await this.#permissionBits(guild, BigInt(body.permissions), true));
    await this.#actionRoom(); this.#take();
    await this.#moderationRoom(guild);
    const reason = await this.#reason();
    let made = false;
    const id = await this.#create(
      { guild, parent: null, kind: "role", name },
      async () => (await this.#rest.get<RawRole[]>(`/guilds/${guild}/roles`)).filter((r) => r.name === name),
      async () => {
        await this.#roomForRole(guild);
        await this.#roomToCreate();
        let role: { id: Snowflake } | undefined;
        const create = async () => { role = await this.#call("Manage Roles", guild, () => this.#rest.post<{ id: Snowflake }>(`/guilds/${guild}/roles`, { body, reason })); };
        if (body.permissions !== undefined && await publicPermissions(this.#publicConsent, guild) !== undefined) {
          await this.#act({ guild, action: "createRolePermissions", target: name, reason: null }, `made role with permissions in server ${guild}`, create);
        } else await create();
        if (!isSnowflake(role?.id)) throw new Error("Discord didn't return the role");
        made = true;
        return role.id;
      },
    );
    this.#acted = true;
    if (made) this.#log(`made role ${id} “${name}” in server ${guild}`);
    return { id };
  }

  /**
   * What editRole and deleteRole take: a role the bot made, while it is in its server, or (the manifest's `manageRoles`)
   * any role in its servers but @everyone and a bot's or an integration's. Discord keeps it to those below the app's.
   */
  async #editableRole(role: unknown, call: string): Promise<{ guild: Snowflake; id: Snowflake; made: boolean }> {
    requireCapability(this.#capabilities, ["roles", "manageRoles"], call);
    const id = snowflake(role, "role");
    const made = await this.#made(id, "role");
    if (made) {
      await this.requirePublicCapability(["roles", "manageRoles"], made.guild);
      return { guild: made.guild, id, made: true };
    }
    if (!this.#capabilities.manageRoles) {
      throw new HostError(`ctx.discord.${call} takes a role the bot made (createRole); any role in its servers needs \`manageRoles: true\` in the bot's manifest (give and take roles with addRole and removeRole)`);
    }
    const guilds = await this.#directory.botGuilds(this.#bot);
    if (guilds.includes(id)) throw new HostError("@everyone can't be edited or deleted by a bot: its permissions are the server's to set");
    // A role's id doesn't say its server: the event's first, then the bot's others.
    for (const guild of this.#searchOrder(guilds)) {
      if (guild !== this.#event.guild && await this.#otherGuild(guild)) continue;
      let found: RawRole;
      try {
        found = await this.#call("View Channel", guild, () => this.#rest.get<RawRole>(`/guilds/${guild}/roles/${id}`));
      } catch (error) {
        if (error instanceof HostError && /role isn't in this server/.test(error.message)) continue;
        throw error;
      }
      if (found.managed) throw new HostError("that role belongs to a bot or an integration: a bot can't change it");
      await this.requirePublicCapability("manageRoles", guild);
      return { guild, id, made: false };
    }
    throw new HostError(`ctx.discord.${call} takes a role in a server the bot is added to`);
  }

  async editRole(role: Snowflake, edit: RoleEdit): Promise<void> {
    const { guild, id } = await this.#editableRole(role, "editRole");
    const { body, position } = checkRoleEdit(edit);
    if (body.permissions !== undefined) body.permissions = String(await this.#permissionBits(guild, BigInt(body.permissions), true));
    await this.#act({ guild, action: body.permissions !== undefined && await publicPermissions(this.#publicConsent, guild) !== undefined ? "editRolePermissions" : "editRole", target: id, reason: null }, `edited role ${id} in server ${guild}${position !== undefined ? ` (position ${position})` : ""}`,
      async () => this.#call("Manage Roles", guild, async () => {
        const reason = await this.#reason();
        if (Object.keys(body).length) await this.#rest.patch(`/guilds/${guild}/roles/${id}`, { body, reason });
        // Its place among the server's roles: Discord's own call, which moves the others to make room.
        if (position !== undefined) await this.#rest.patch(`/guilds/${guild}/roles`, { body: [{ id, position }], reason });
      }, undefined, DOES.editRole));
  }

  async deleteRole(role: Snowflake): Promise<void> {
    const { guild, id, made } = await this.#editableRole(role, "deleteRole");
    try {
      // One it didn't make is in the ledger as `deleteServerRole`, which the moderation breaker counts (breaker.ts).
      await this.#act({ guild, action: made ? "deleteRole" : "deleteServerRole", target: id, reason: null }, `deleted role ${id} in server ${guild}`,
        async () => this.#call("Manage Roles", guild, async () => this.#rest.delete(`/guilds/${guild}/roles/${id}`, { reason: await this.#reason() }), undefined, DOES.deleteRole), /role isn't in this server/);
    } catch (error) {
      // Gone already is as good, but someone else's doing: #act counts a retry of this event's own delete (its ledger).
      if (!(error instanceof HostError && /role isn't in this server/.test(error.message))) throw error;
    }
    if (made) await this.#directory.forgetCreated(this.#bot, id);
  }

  async listRoles(guild: Snowflake): Promise<GuildRole[]> {
    requireCapability(this.#capabilities, ["roles", "moderation"], "listRoles");
    await this.requirePublicCapability(["roles", "moderation"], guild);
    const where = await this.#guild(guild);
    await this.#actionRoom(); this.#take();
    const roles = await this.#call("View Channel", where, () => this.#rest.get<RawRole[]>(`/guilds/${where}/roles`));
    // Highest first, as Discord's settings list them; @everyone (the guild's id) last.
    return sortedRoles(roles);
  }

  async botRole(guild?: Snowflake): Promise<{ id: Snowflake; name: string; position: number } | null> {
    requireCapability(this.#capabilities, ["roles", "moderation"], "botRole");
    const where = await this.#readable(guild, "botRole");
    await this.requirePublicCapability(["roles", "moderation"], where);
    await this.#actionRoom(); this.#take();
    const me = await this.#me();
    const member = await this.#call("View Channel", where, () => this.#rest.get<{ roles?: Snowflake[] }>(`/guilds/${where}/members/${me}`));
    const roles = await this.#call("View Channel", where, () => this.#rest.get<RawRole[]>(`/guilds/${where}/roles`));
    return highestAppRole(where, roles, member.roles);
  }

  /** A role's public details, without the roles or moderation capability. */
  async getRole(guild: Snowflake | undefined, role: Snowflake): Promise<{ id: Snowflake; name: string; mentionable: boolean; managed: boolean } | null> {
    const where = await this.#readable(guild, "getRole");
    const id = snowflake(role, "role");
    await this.#actionRoom(); this.#take();
    try {
      const found = await this.#call("View Channel", where, () => this.#rest.get<RawRole>(`/guilds/${where}/roles/${id}`));
      return { id: found.id, name: found.name, mentionable: found.mentionable === true, managed: found.managed === true };
    } catch (error) {
      if (error instanceof HostError && /role isn't in this server/.test(error.message)) return null;
      throw error;
    }
  }

  /**
   * One member: needs no manifest flag. Discord asks no permission or privileged intent for Get Guild Member (only
   * listing members needs the Server Members intent), and anyone in the server sees the same roles and join date.
   */
  async fetchMember(guild: Snowflake, user: Snowflake): Promise<GuildMember | null> {
    const where = await this.#guild(guild);
    const member = snowflake(user, "user");
    await this.#actionRoom(); this.#take();
    try {
      return guildMember(await this.#call("View Channel", where, () => this.#rest.get(`/guilds/${where}/members/${member}`)), where);
    } catch (error) {
      if (error instanceof HostError && /isn't a member/.test(error.message)) return null;
      throw error;
    }
  }

  /**
   * The member, server and roles reads memberPermissions makes, kept for a page call only (a host is made per event), so
   * a page asking about ten channels for its caller reads each once. Each call still takes its own action. A read that
   * fails is forgotten, never kept as an answer; the timeout rule runs on every call over the kept member read. Every
   * write that can change a member or a role (#act) forgets them, so a read after it sees the change. Other events
   * (commands, messages, tools) read afresh every time.
   */
  readonly #permissionReads = new Map<string, Promise<unknown>>();
  #permissionRead<T>(key: string, read: () => Promise<T>): Promise<T> {
    if (this.#event.kind !== "page") return read();
    const kept = this.#permissionReads.get(key);
    if (kept) return kept as Promise<T>;
    const started = read();
    this.#permissionReads.set(key, started);
    started.catch(() => { if (this.#permissionReads.get(key) === started) this.#permissionReads.delete(key); });
    return started;
  }

  /**
   * A page call may read its own caller's permissions in its own server with no flag, and in a server reached by a
   * public link that allowed neither roles nor moderation: the read takes no Discord permission and acts on nobody,
   * the person is the one using the page, and camel already tells the bot whether they manage the server (`rights`).
   * Anyone else, another server, and every other event keep both checks.
   */
  async memberPermissions(guild: Snowflake, user: Snowflake, channel: Snowflake | null): Promise<CommandPermission[] | null> {
    // A page call's own caller in its own server needs no flag. With another channel than the call's, the read goes
    // past what an interaction gives (the presser's permissions in its channel), so a public link's consent still holds.
    const own = pageCaller(this.#event, guild, user);
    if (!own) requireCapability(this.#capabilities, ["roles", "moderation"], "memberPermissions");
    if (!own || !pageCallChannel(this.#event, channel)) await this.requirePublicCapability(["roles", "moderation"], guild);
    const where = await this.#guild(guild);
    const member = snowflake(user, "user");
    const target = channel === null || channel === undefined ? null : snowflake(channel, "channel");
    await this.#actionRoom(); this.#take();
    let roles: Snowflake[], timedOutUntil = 0;
    try {
      // The same read gives their timeout: a timed-out member keeps only View Channel and Read Message History.
      const found = await this.#permissionRead(`member:${where}:${member}`, () => this.#call("View Channel", where, () => this.#rest.get<{ roles?: Snowflake[]; communication_disabled_until?: string | null }>(`/guilds/${where}/members/${member}`)));
      roles = found.roles ?? [];
      const until = found.communication_disabled_until ? Date.parse(found.communication_disabled_until) : NaN;
      if (Number.isFinite(until)) timedOutUntil = until;
    } catch (error) {
      if (error instanceof HostError && /isn't a member/.test(error.message)) return null;
      throw error;
    }
    const [server, all] = await Promise.all([
      this.#permissionRead(`server:${where}`, () => this.#call("View Channel", where, () => this.#rest.get<RawGuild>(`/guilds/${where}`))),
      this.#permissionRead(`roles:${where}`, () => this.#call("View Channel", where, () => this.#rest.get<RawRole[]>(`/guilds/${where}/roles`))),
    ]);
    let overwrites: RawChannel["permission_overwrites"] | null = null;
    if (target) {
      await this.#pageChannel(target);
      let found = await this.#call("View Channel", where, () => this.#readChannel(target));
      if (found.guild_id !== where) throw new HostError("ctx.discord.memberPermissions takes a channel of that server");
      // A thread's permissions are its channel's.
      if (THREAD_TYPES.has(found.type) && found.parent_id) {
        const parent = found.parent_id;
        found = await this.#call("View Channel", where, () => this.#readChannel(parent));
      }
      overwrites = found.permission_overwrites ?? [];
    }
    return memberPermissions({ id: where, owner: server.owner_id }, all, { id: member, roles, timedOutUntil },
      overwrites && overwrites.map((o) => ({ id: o.id, type: Number(o.type), allow: o.allow, deny: o.deny })));
  }

  async listChannels(guild: Snowflake | null): Promise<ChannelInfo[]> {
    const where = await this.#readable(guild, "listChannels");
    await this.#actionRoom(); this.#take();
    const raw = await this.#call("View Channel", where, () => this.#rest.get<RawChannel[]>(`/guilds/${where}/channels`));
    const hidden = await this.#unviewable(where, raw);
    return visibleChannels(where, raw, hidden);
  }

  /**
   * The channels of a server's listing its app can't view, which a bot doesn't see either: those Discord sent obfuscated,
   * and those whose overwrites deny it View Channel (its roles' and its own). Should the app's roles not be readable,
   * every channel that denies anyone View Channel counts as hidden.
   */
  async #unviewable(guild: Snowflake, channels: RawChannel[]): Promise<Set<Snowflake>> {
    return unviewableChannels(guild, channels, async () => {
      const me = await this.#me();
      const [roles, member] = await Promise.all([
        this.#rest.get<RawRole[]>(`/guilds/${guild}/roles`),
        this.#rest.get<{ roles?: Snowflake[] }>(`/guilds/${guild}/members/${me}`),
      ]);
      return { me, roles, memberRoles: member.roles ?? [] };
    });
  }

  /** One of the bot's servers, for a read: the event's when none is given (or the bot's only one). */
  async #readable(guild: unknown, call: string): Promise<Snowflake> {
    const guilds = await this.#directory.botGuilds(this.#bot);
    const id = guild === undefined || guild === null ? (this.#event.guild ?? (guilds.length === 1 ? guilds[0]! : null)) : snowflake(guild, "guild");
    if (!id) throw new HostError(`ctx.discord.${call}: pass the server (this event has none, and the bot is in several)`);
    this.#pageGuild(id);
    if (!guilds.includes(id)) throw new HostError(`ctx.discord.${call} reads only servers the bot is added to`);
    await this.requirePublicGuild(id);
    return id;
  }

  async getServer(guild: Snowflake | null): Promise<ServerInfo> {
    const where = await this.#readable(guild, "getServer");
    await this.#actionRoom(); this.#take();
    let read = this.#servers.get(where);
    if (!read) {
      read = this.#call("View Channel", where, () => this.#rest.get<RawGuild>(`/guilds/${where}`, { query: { with_counts: "true" } })).then(serverInfo);
      this.#servers.set(where, read);
      read.catch(() => this.#servers.delete(where));
    }
    return read;
  }

  async listMembers(guild: Snowflake | null, options: MemberListOptions): Promise<GuildMember[]> {
    requireCapability(this.#capabilities, "members", "listMembers");
    const where = await this.#readable(guild, "listMembers");
    await this.requirePublicCapability("members", where);
    const query = checkMemberList(options);
    await this.#actionRoom(); this.#take();
    try {
      const raw = await this.#rest.get<Array<Parameters<typeof guildMember>[0]>>(`/guilds/${where}/members`, { query: { limit: String(query.limit), ...(query.after ? { after: query.after } : {}) } });
      return raw.map((member) => guildMember(member, where));
    } catch (error) {
      // Discord lists members only to an app with the Server Members intent.
      if (error instanceof DiscordApiError && error.status === 403) {
        throw new HostError("Discord lists a server's members only to an app with its Server Members intent, which this bot's app doesn't have now " +
          "(an own app: switch on Bot > Server Members Intent in Discord's Developer Portal). ctx.discord.getServer still counts them");
      }
      throw error;
    }
  }

  async getPresence(user: Snowflake, guild: Snowflake | null): Promise<MemberPresence> {
    requireCapability(this.#capabilities, "presence", "getPresence");
    const member = snowflake(user, "user");
    const where = await this.#readable(guild, "getPresence");
    await this.requirePublicCapability("presence", where);
    if (!this.#ownApp && !this.#sharedPresence) {
      throw new HostError("ctx.discord.getPresence works on a bot's own Discord app for now: Discord hasn't given camel's shared app its Presence intent yet. " +
        "Connect the bot's own app (with Bot > Presence Intent switched on in Discord's Developer Portal) to read statuses");
    }
    if (!this.#presence) throw new HostError("ctx.discord.getPresence isn't available here");
    await this.#actionRoom(); this.#take();
    return this.#presence(this.#app, where, member);
  }

  async listInvites(guild: Snowflake | null): Promise<Invite[]> {
    requireCapability(this.#capabilities, "invites", "listInvites");
    const where = await this.#readable(guild, "listInvites");
    await this.requirePublicCapability("invites", where);
    await this.#actionRoom(); this.#take();
    return (await this.#call("Manage Server", where, () => this.#rest.get<RawInvite[]>(`/guilds/${where}/invites`))).map(invite);
  }

  async fetchAuditLog(guild: Snowflake | null, options: AuditLogOptions): Promise<AuditEntry[]> {
    requireCapability(this.#capabilities, "audit", "fetchAuditLog");
    const where = await this.#readable(guild, "fetchAuditLog");
    await this.requirePublicCapability("audit", where);
    const query = checkAuditLog(options);
    await this.#actionRoom(); this.#take();
    const raw = await this.#call("View Audit Log", where, () => this.#rest.get<{ audit_log_entries: RawAuditEntry[] }>(`/guilds/${where}/audit-logs`, {
      query: { limit: String(query.limit), ...(query.type !== undefined ? { action_type: String(query.type) } : {}), ...(query.user ? { user_id: query.user } : {}), ...(query.before ? { before: query.before } : {}) },
    }));
    return (raw.audit_log_entries ?? []).map(auditEntry);
  }

  async editThread(thread: Snowflake, edit: ThreadEdit): Promise<void> {
    requireCapability(this.#capabilities, "channels", "editThread");
    const target = snowflake(thread, "thread");
    await this.requirePublicChannelCapability("channels", target);
    const changes = checkThreadEdit(edit);
    const place = await this.#place(target);
    if (place?.kind !== "thread") throw new HostError("ctx.discord.editThread takes a thread in the bot's channels (or in one it made)");
    await this.#actionRoom(); this.#take();
    const reason = await this.#reason();
    await this.#call("Manage Threads", place.made?.guild ?? this.#event.guild, () => this.#rest.patch(`/channels/${target}`, { body: changes, reason }), place.made ? target : undefined);
    this.#acted = true;
  }

  async deleteChannel(channel: Snowflake, options: ModerationOptions = {}): Promise<void> {
    const { reason } = checkModeration(options);
    const id = snowflake(channel, "channel");
    const made = await this.#made(id);
    if (made && this.#capabilities.channels) {
      await this.requirePublicCapability("channels", made.guild);
      await this.#actionRoom(); this.#take();
      try {
        await this.#call(made.kind === "thread" ? "Manage Threads" : "Manage Channels", made.guild, async () => this.#rest.delete(`/channels/${id}`, { reason: await this.#reason(reason) }), id);
        this.#acted = true;
      } catch (error) {
        // Gone already is as good, though not this run's doing as far as it can tell (as for delete).
        if (!(error instanceof HostError && /doesn't exist/.test(error.message))) throw error;
      }
      await this.#directory.forgetCreated(this.#bot, id);
      return;
    }
    if (!this.#capabilities.manageChannels) {
      requireCapability(this.#capabilities, "channels", "deleteChannel");
      throw new HostError("ctx.discord.deleteChannel takes a channel the bot made (createChannel); any channel in its servers needs `manageChannels: true` in the bot's manifest");
    }
    const raw = await this.#serverChannel(id, "deleteChannel", true);
    const guild = raw.guild_id;
    try {
      await this.#act({ guild, action: "deleteChannel", target: id, reason: reason ?? null }, `deleted channel ${id}${raw.name ? ` #${raw.name}` : ""} in server ${guild}`,
        async () => this.#call(THREAD_TYPES.has(raw.type) ? "Manage Threads" : "Manage Channels", guild, async () => this.#rest.delete(`/channels/${id}`, { reason: await this.#reason(reason) })), /doesn't exist/);
    } catch (error) {
      // Gone already is as good, though not this run's doing as far as it can tell (as for delete).
      if (!(error instanceof HostError && /doesn't exist/.test(error.message))) throw error;
    }
    // One of its channels: no longer (while it keeps others there).
    const channels = await this.#directory.channels(this.#bot, guild);
    if (channels.includes(id) && channels.length > 1) await this.#directory.bind(this.#bot, guild, channels.filter((c) => c !== id));
  }

  async fetchMessages(channel: Snowflake, options: { limit?: number; before?: Snowflake; after?: Snowflake }): Promise<FetchedMessage[]> {
    requireCapability(this.#capabilities, "history", "fetchMessages");
    const target = snowflake(channel, "channel");
    const query = checkFetch(options);
    await this.requirePublicChannelCapability("history", target);
    const place = await this.#place(target);
    // Said as every other call's refusal is (notAddedMessage), so the bot's page and camel-builder name the channel to
    // add. Unlike them, the event's own channel isn't enough: a command can be used in any channel of its server, and
    // the channels a bot is added to are the ones its server let it read.
    if (!place) throw new HostError(`ctx.discord.fetchMessages: ${notAddedMessage(target, await this.#channelName(target), { eventsOwn: false })}`);
    await this.#actionRoom(); this.#take();
    const guild = place.kind === "made" ? place.made.guild : place.kind === "thread" ? (place.made?.guild ?? this.#event.guild) : this.#event.guild;
    const raw = await this.#call("Read Message History", guild, () => this.#rest.get<RawMessage[]>(`/channels/${target}/messages`, { query: { ...query } }), place.kind === "bound" ? undefined : target);
    // Oldest first, whichever way Discord paged.
    return raw.map(fetchedMessage).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  }

  /** A channel the bot may post in (one of its own, a thread under one, or the event's), or a HostError. */
  checkChannel(channel: unknown): Promise<Snowflake> { return this.#checkChannel(channel); }

  // Adding people to servers (the manifest's `joinServers`; authorizations.ts): own apps only. The link is Discord's
  // screen for the bot's own app; addToServer needs that person's authorization of this bot (its token stays here),
  // goes only into the bot's servers, at most MANAGE_LIMITS.joinsPerMinute a minute, and through the moderation breaker
  // (breaker.ts, "joins"), in the ledger and the bot's logs like any moderation action.

  /** The bot's own app and the store of authorizations, or a HostError saying why there are none. */
  #joining(call: string): Pick<BotAuthorizations, "link" | "accessToken" | "forget"> {
    requireCapability(this.#capabilities, "joinServers", call);
    if (!this.#ownApp) throw new HostError(`ctx.discord.${call} works only for a bot under its own Discord app (camelBot never adds people to servers)`);
    if (!this.#authorizations) throw new HostError(`ctx.discord.${call} isn't available on this server`);
    return this.#authorizations;
  }

  async authorizeLink(options: AuthorizeLinkOptions = {}): Promise<{ url: string }> {
    const authorizations = this.#joining("authorizeLink");
    const data = options?.data;
    if (data !== undefined && (typeof data !== "string" || data.length > AUTHORIZE_DATA_MAX)) throw new HostError(`authorizeLink: data must be a string of at most ${AUTHORIZE_DATA_MAX} characters`);
    try {
      return { url: await authorizations.link(this.#bot, this.#app, data) };
    } catch (error) {
      if (error instanceof AuthorizationError) throw new HostError(`authorizeLink: ${error.message}`);
      throw error;
    }
  }

  /** A page's trusted caller selects the server; the store validates and queues the replacement. */
  async setServerCommands(commands: ServerCommand[]): Promise<string[]> {
    this.#take();
    const { guild, user } = serverCommandCaller(this.#event, "setServerCommands");
    if (!this.#serverCommands) throw new HostError("Server commands aren't available on this node. Try again later.");
    const row = await this.#serverCommands.replace(this.#bot, guild, user, "commands", commands);
    const profile = await this.#directory.bot(this.#bot);
    return serverCommandPaths(row.commands, profile?.app ? "" : profile?.name ?? "");
  }

  async setServerForms(forms: Record<string, BotModal>): Promise<void> {
    this.#take();
    const { guild, user } = serverCommandCaller(this.#event, "setServerForms");
    if (!this.#serverCommands) throw new HostError("Server forms aren't available on this node. Try again later.");
    const row = await this.#serverCommands.replace(this.#bot, guild, user, "forms", forms);
    this.#serverModals = new Set(Object.keys(row.forms));
  }

  /**
   * Leave one of the bot's servers: its own app leaves it; on the shared app, the bot alone is removed from it (the camel
   * app stays for the others). `left` false when it wasn't in it (a retried event's second try, say). In its logs.
   */
  async leaveServer(guild: Snowflake): Promise<{ left: boolean }> {
    const where = snowflake(guild, "guild");
    this.#pageGuild(where);
    if (!(await this.#directory.botGuilds(this.#bot)).includes(where)) return { left: false };
    await this.requirePublicGuild(where);
    if (!this.#leave) throw new HostError("ctx.discord.leaveServer isn't available on this node");
    await this.#actionRoom(); this.#take();
    await this.#leave(this.#bot, where);
    console.log(JSON.stringify({ type: "metric", name: "bot_left_server", bot: this.#bot, guild: where, ownApp: this.#ownApp }));
    this.#acted = true;
    this.#log(this.#ownApp ? `left server ${where} (its app left it)` : `left server ${where} (removed from it; the camel app stays for the server's other bots)`);
    return { left: true };
  }

  async addToServer(guild: Snowflake, user: Snowflake, options: AddToServerOptions = {}): Promise<{ added: boolean }> {
    const authorizations = this.#joining("addToServer");
    const where = snowflake(guild, "guild");
    await this.requirePublicCapability("joinServers", where);
    if (!(await this.#directory.botGuilds(this.#bot)).includes(where)) throw new HostError("a bot adds people only to servers it is added to");
    const member = await this.#user(user, "add");
    const roles = options?.roles ?? [];
    if (!Array.isArray(roles) || roles.length > MANAGE_LIMITS.joinRoles) throw new HostError(`addToServer: roles must be at most ${MANAGE_LIMITS.joinRoles} role ids`);
    for (const role of roles) snowflake(role, "role");
    if (roles.length) {
      requireCapability(this.#capabilities, "roles", "addToServer with roles");
      await this.requirePublicCapability("roles", where);
      for (const role of roles) await this.#roleGrant(where, role);
    }
    const { reason } = checkModeration({ ...(options?.reason !== undefined ? { reason: options.reason } : {}) });
    let token: string | null;
    try {
      token = await authorizations.accessToken(this.#bot, this.#app, member);
    } catch (error) {
      if (error instanceof AuthorizationError) throw new HostError(`addToServer: ${error.message}`);
      throw error;
    }
    if (!token) throw new HostError(`user ${member} hasn't authorized this bot to add them to servers (or no longer has): send them ctx.discord.authorizeLink() first`);
    let added = false;
    await this.#act({ guild: where, action: "addToServer", target: member, reason: reason ?? null }, `added user ${member} to server ${where}`,
      async () => this.#call("Create Invite", where, async () => {
        try {
          // 201 with the member: added; 204: they were in it already.
          added = (await this.#rest.put(`/guilds/${where}/members/${member}`, { body: { access_token: token, ...(roles.length ? { roles: [...new Set(roles)] } : {}) } })) != null;
        } catch (error) {
          // Their token no longer works (revoked on Discord's side): forgotten, and they must authorize again.
          if (error instanceof DiscordApiError && (error.code === 50025 || error.status === 401)) {
            await authorizations.forget(this.#bot, member).catch(() => {});
            throw new HostError(`user ${member}'s authorization no longer works (they removed it): send them ctx.discord.authorizeLink() again`);
          }
          if (error instanceof DiscordApiError && error.code === 30001) throw new HostError(`user ${member} is in as many servers as Discord allows`);
          throw error;
        }
      }, undefined, DOES.addToServer), undefined, { limiter: this.#joinLimiter });
    return { added };
  }

  // Pins (the manifest's `pins`: Pin Messages, which Discord split from Manage Messages in 2025): any message in the
  // bot's channels, at the moderation rate; Discord says in the channel that the app pinned it.

  async #pinning(call: "pin" | "unpin", channel: Snowflake, messageId: Snowflake, options: ModerationOptions): Promise<void> {
    requireCapability(this.#capabilities, "pins", call);
    const target = await this.#checkChannel(channel);
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    const { reason } = checkModeration(options);
    const guild = await this.#guildOf(target);
    await this.requirePublicCapability("pins", guild);
    await this.#actionRoom(); this.#take();
    await this.#moderationRoom(guild);
    await this.#call("Pin Messages", guild, async () => {
      const path = `/channels/${target}/messages/pins/${messageId}`, asked = { reason: await this.#reason(reason) };
      return call === "pin" ? this.#rest.put(path, asked) : this.#rest.delete(path, asked);
    });
    this.#acted = true;
    this.#log(`${call === "pin" ? "pinned" : "unpinned"} message ${messageId} in channel ${target}${reason ? ` (reason: ${reason})` : ""}`);
  }

  pin(channel: Snowflake, messageId: Snowflake, options: ModerationOptions = {}): Promise<void> {
    return this.#pinning("pin", channel, messageId, options);
  }

  unpin(channel: Snowflake, messageId: Snowflake, options: ModerationOptions = {}): Promise<void> {
    return this.#pinning("unpin", channel, messageId, options);
  }

  async listPins(channel: Snowflake, options: PinListOptions): Promise<PinnedMessage[]> {
    requireCapability(this.#capabilities, ["pins", "history"], "listPins");
    const target = await this.#checkChannel(channel);
    await this.requirePublicChannelCapability(["pins", "history"], target);
    const query = checkPinList(options);
    await this.#actionRoom(); this.#take();
    const page = await this.#call("Read Message History", await this.#guildOf(target),
      () => this.#rest.get<{ items?: Array<{ pinned_at: string; message: RawMessage & { timestamp?: string } }> }>(`/channels/${target}/messages/pins`, { query }));
    return (page.items ?? []).map((item) => ({ ...fetchedMessage(item.message), pinnedAt: Date.parse(item.pinned_at) || 0 }));
  }

  // Emojis, stickers and scheduled events of the bot's servers. Lists need nothing; emojis and stickers are made and
  // deleted with `manageExpressions`, events with `scheduledEvents` (those it made) or `manageEvents` (anyone's). What
  // it made is in the ledger (CreatedChannels, kinds emoji, sticker and event), made once per key as channels are;
  // deleting what it didn't make is counted by the moderation breaker (breaker.ts).

  /** One of the bot's servers: `guild`, else the event's, else its only one. */
  async #server(guild: unknown, call: string): Promise<Snowflake> {
    const guilds = await this.#directory.botGuilds(this.#bot);
    const id = guild === undefined || guild === null ? (this.#event.guild ?? (guilds.length === 1 ? guilds[0]! : null)) : snowflake(guild, "guild");
    if (!id) throw new HostError(`ctx.discord.${call}: pass the server (this event has none, and the bot is in several)`);
    this.#pageGuild(id);
    if (!guilds.includes(id)) throw new HostError(`ctx.discord.${call} works only in servers the bot is added to`);
    await this.requirePublicGuild(id);
    return id;
  }

  /** What isn't the bot's: found in the event's server first, then its others (an id doesn't say its server). */
  async #findIn<T>(call: string, what: string, get: (guild: Snowflake) => Promise<T>): Promise<{ guild: Snowflake; found: T }> {
    const guilds = await this.#directory.botGuilds(this.#bot);
    for (const guild of this.#searchOrder(guilds)) {
      if (guild !== this.#event.guild && await this.#otherGuild(guild)) continue;
      try {
        return { guild, found: await this.#call("View Channel", guild, () => get(guild)) };
      } catch (error) {
        if (error instanceof HostError && /isn't in this server/.test(error.message)) continue;
        throw error;
      }
    }
    throw new HostError(`ctx.discord.${call} takes ${what} of a server the bot is added to`);
  }

  async #mine(guild: Snowflake, kind: CreatedChannel["kind"]): Promise<Set<Snowflake>> {
    return new Set(await this.#directory.createdIn(this.#bot, guild, kind));
  }

  async listEmojis(guild: Snowflake | null): Promise<ServerEmoji[]> {
    const where = await this.#server(guild, "listEmojis");
    await this.#actionRoom(); this.#take();
    const raw = await this.#call("View Channel", where, () => this.#rest.get<RawEmoji[]>(`/guilds/${where}/emojis`));
    const mine = await this.#mine(where, "emoji");
    return raw.map((emoji) => serverEmoji(emoji, mine.has(emoji.id)));
  }

  async createEmoji(options: EmojiOptions): Promise<ServerEmoji> {
    requireCapability(this.#capabilities, "manageExpressions", "createEmoji");
    const { guild: given, name, image, roles } = checkEmojiOptions(options);
    const guild = await this.#server(given ?? null, "createEmoji");
    await this.requirePublicCapability("manageExpressions", guild);
    for (const role of roles) if (role === guild) throw new HostError("roles: an emoji kept to @everyone is everyone's: leave roles out");
    await this.#actionRoom(); this.#take();
    const reason = await this.#reason();
    const made: { raw?: RawEmoji } = {};
    const id = await this.#create(
      { guild, parent: null, kind: "emoji", name },
      async () => (await this.#rest.get<RawEmoji[]>(`/guilds/${guild}/emojis`)).filter((emoji) => emoji.name === name),
      async () => {
        await this.#moderationRoom(guild);
        await this.#roomToCreate();
        made.raw = await this.#call("Create Expressions", guild, () => this.#rest.post<RawEmoji>(`/guilds/${guild}/emojis`, { body: { name, image, ...(roles.length ? { roles } : {}) }, reason }));
        if (!isSnowflake(made.raw?.id)) throw new Error("Discord didn't return the emoji");
        return made.raw.id;
      },
    );
    this.#acted = true;
    if (made.raw) this.#log(`made emoji :${name}: (${id}) in server ${guild}`);
    return serverEmoji(made.raw ?? await this.#call("View Channel", guild, () => this.#rest.get<RawEmoji>(`/guilds/${guild}/emojis/${id}`)), true);
  }

  /** An emoji or sticker to delete: one the bot made, or any of its servers' (all need `manageExpressions`). */
  async #expression(kind: "emoji" | "sticker", id: Snowflake, call: string): Promise<{ guild: Snowflake; made: boolean }> {
    requireCapability(this.#capabilities, "manageExpressions", call);
    const made = await this.#made(id, kind);
    if (made) return { guild: made.guild, made: true };
    const path = kind === "emoji" ? "emojis" : "stickers";
    const { guild } = await this.#findIn(call, kind === "emoji" ? "an emoji" : "a sticker", (guild) => this.#rest.get(`/guilds/${guild}/${path}/${id}`));
    return { guild, made: false };
  }

  async #deleteExpression(kind: "emoji" | "sticker", id: Snowflake, options: ModerationOptions): Promise<void> {
    const call = kind === "emoji" ? "deleteEmoji" : "deleteSticker";
    const { reason } = checkModeration(options);
    const { guild, made } = await this.#expression(kind, id, call);
    await this.requirePublicCapability("manageExpressions", guild);
    const gone = new RegExp(`${kind} isn't in this server`);
    try {
      // One it didn't make is in the ledger as `deleteServerEmoji` or `deleteServerSticker`, which the breaker counts.
      await this.#act({ guild, action: made ? call : kind === "emoji" ? "deleteServerEmoji" : "deleteServerSticker", target: id, reason: reason ?? null }, `deleted ${kind} ${id} in server ${guild}`,
        async () => this.#call("Manage Expressions", guild, async () => this.#rest.delete(`/guilds/${guild}/${kind === "emoji" ? "emojis" : "stickers"}/${id}`, { reason: await this.#reason(reason) })), gone);
    } catch (error) {
      // Gone already is as good (#act counts a retry of this event's own delete).
      if (!(error instanceof HostError && gone.test(error.message))) throw error;
    }
    if (made) await this.#directory.forgetCreated(this.#bot, id);
  }

  deleteEmoji(emoji: Snowflake, options: ModerationOptions = {}): Promise<void> {
    return this.#deleteExpression("emoji", emojiId(emoji), options);
  }

  async listStickers(guild: Snowflake | null): Promise<ServerSticker[]> {
    const where = await this.#server(guild, "listStickers");
    await this.#actionRoom(); this.#take();
    const raw = await this.#call("View Channel", where, () => this.#rest.get<RawSticker[]>(`/guilds/${where}/stickers`));
    const mine = await this.#mine(where, "sticker");
    return raw.map((sticker) => serverSticker(sticker, mine.has(sticker.id)));
  }

  async createSticker(options: StickerOptions): Promise<ServerSticker> {
    requireCapability(this.#capabilities, "manageExpressions", "createSticker");
    const { guild: given, name, tags, description, file } = checkStickerOptions(options);
    const guild = await this.#server(given ?? null, "createSticker");
    await this.requirePublicCapability("manageExpressions", guild);
    await this.#actionRoom(); this.#take();
    const reason = await this.#reason();
    const made: { raw?: RawSticker } = {};
    const id = await this.#create(
      { guild, parent: null, kind: "sticker", name },
      async () => (await this.#rest.get<RawSticker[]>(`/guilds/${guild}/stickers`)).filter((sticker) => sticker.name === name),
      async () => {
        await this.#moderationRoom(guild);
        await this.#roomToCreate();
        made.raw = await this.#call("Create Expressions", guild, () => this.#rest.post<RawSticker>(`/guilds/${guild}/stickers`, { form: { name, tags, description, file }, reason }));
        if (!isSnowflake(made.raw?.id)) throw new Error("Discord didn't return the sticker");
        return made.raw.id;
      },
    );
    this.#acted = true;
    if (made.raw) this.#log(`made sticker ${id} “${name}” in server ${guild}`);
    return serverSticker(made.raw ?? await this.#call("View Channel", guild, () => this.#rest.get<RawSticker>(`/guilds/${guild}/stickers/${id}`)), true);
  }

  deleteSticker(sticker: Snowflake, options: ModerationOptions = {}): Promise<void> {
    return this.#deleteExpression("sticker", snowflake(sticker, "sticker"), options);
  }

  async listScheduledEvents(guild: Snowflake | null): Promise<ScheduledEvent[]> {
    const where = await this.#server(guild, "listScheduledEvents");
    await this.#actionRoom(); this.#take();
    const raw = await this.#call("View Channel", where, () => this.#rest.get<RawScheduledEvent[]>(`/guilds/${where}/scheduled-events`, { query: { with_user_count: true } }));
    const mine = await this.#mine(where, "event");
    return raw.map((event) => scheduledEvent(event, mine.has(event.id))).sort((a, b) => a.start - b.start);
  }

  /** Where an event happens, as Discord takes it: a voice or stage channel of `guild`, or a location. */
  async #eventPlace(guild: Snowflake, checked: CheckedEvent): Promise<Record<string, unknown>> {
    if (checked.location !== undefined) return { entity_type: EntityType.EXTERNAL, channel_id: null, entity_metadata: { location: checked.location } };
    const channel = checked.channel;
    if (channel === undefined) return {};
    await this.#pageChannel(channel);
    const raw = await this.#call("View Channel", guild, () => this.#readChannel(channel));
    if (raw.guild_id !== guild) throw new HostError("an event's channel must be in the event's server");
    if (raw.type !== 2 && raw.type !== 13) throw new HostError("an event's channel is a voice or stage channel; for anywhere else, give a location (a place or a link)");
    return { entity_type: raw.type === 13 ? EntityType.STAGE : EntityType.VOICE, channel_id: raw.id };
  }

  #eventBody(checked: CheckedEvent): Record<string, unknown> {
    return {
      ...(checked.name !== undefined ? { name: checked.name } : {}), ...(checked.description !== undefined ? { description: checked.description } : {}),
      ...(checked.start !== undefined ? { scheduled_start_time: new Date(checked.start).toISOString() } : {}),
      ...(checked.end !== undefined ? { scheduled_end_time: checked.end === null ? null : new Date(checked.end).toISOString() } : {}),
      ...(checked.status ? { status: STATUS_CODES[checked.status] } : {}),
    };
  }

  async createScheduledEvent(options: ScheduledEventOptions): Promise<ScheduledEvent> {
    requireCapability(this.#capabilities, ["scheduledEvents", "manageEvents"], "createScheduledEvent");
    const checked = checkScheduledEvent(options, true);
    const guild = await this.#server(checked.guild ?? null, "createScheduledEvent");
    await this.requirePublicCapability(["scheduledEvents", "manageEvents"], guild);
    const place = await this.#eventPlace(guild, checked);
    await this.#actionRoom(); this.#take();
    const reason = await this.#reason();
    const made: { raw?: RawScheduledEvent } = {};
    const id = await this.#create(
      { guild, parent: null, kind: "event", name: checked.name! },
      async () => (await this.#rest.get<RawScheduledEvent[]>(`/guilds/${guild}/scheduled-events`)).filter((event) => event.name === checked.name),
      async () => {
        await this.#moderationRoom(guild);
        await this.#roomToCreate();
        made.raw = await this.#call("Create Events", guild, () => this.#rest.post<RawScheduledEvent>(`/guilds/${guild}/scheduled-events`, {
          body: { ...this.#eventBody(checked), ...place, privacy_level: 2 }, reason,
        }));
        if (!isSnowflake(made.raw?.id)) throw new Error("Discord didn't return the event");
        return made.raw.id;
      },
    );
    this.#acted = true;
    if (made.raw) this.#log(`made scheduled event ${id} “${checked.name}” in server ${guild}`);
    return scheduledEvent(made.raw ?? await this.#call("View Channel", guild, () => this.#rest.get<RawScheduledEvent>(`/guilds/${guild}/scheduled-events/${id}`)), true);
  }

  /**
   * What editScheduledEvent and deleteScheduledEvent take: an event the bot made, or (`manageEvents`) anyone's in its
   * servers. `raw` when asked for (a delete of its own needn't).
   */
  async #editableEvent(event: unknown, call: string, read: boolean): Promise<{ guild: Snowflake; id: Snowflake; made: boolean; raw: RawScheduledEvent | null }> {
    requireCapability(this.#capabilities, ["scheduledEvents", "manageEvents"], call);
    const id = snowflake(event, "event");
    const made = await this.#made(id, "event");
    if (made) {
      await this.requirePublicCapability(["scheduledEvents", "manageEvents"], made.guild);
      if (!read) return { guild: made.guild, id, made: true, raw: null };
      try {
        return { guild: made.guild, id, made: true, raw: await this.#call("View Channel", made.guild, () => this.#rest.get<RawScheduledEvent>(`/guilds/${made.guild}/scheduled-events/${id}`)) };
      } catch (error) {
        if (error instanceof HostError && /isn't in this server/.test(error.message)) await this.#directory.forgetCreated(this.#bot, id);
        throw error;
      }
    }
    if (!this.#capabilities.manageEvents) {
      throw new HostError(`ctx.discord.${call} takes a scheduled event the bot made (createScheduledEvent); anyone's needs \`manageEvents: true\` in the bot's manifest`);
    }
    const { guild, found } = await this.#findIn(call, "a scheduled event", (guild) => this.#rest.get<RawScheduledEvent>(`/guilds/${guild}/scheduled-events/${id}`));
    await this.requirePublicCapability("manageEvents", guild);
    return { guild, id, made: false, raw: found };
  }

  async editScheduledEvent(event: Snowflake, edit: ScheduledEventEdit): Promise<ScheduledEvent> {
    const checked = checkScheduledEvent(edit, false);
    const { guild, id, made, raw } = await this.#editableEvent(event, "editScheduledEvent", true);
    const place = await this.#eventPlace(guild, checked);
    // Moved to a location: Discord asks for an end there.
    if (checked.location !== undefined && checked.end === undefined && !raw!.scheduled_end_time) {
      checked.end = (checked.start ?? Date.parse(raw!.scheduled_start_time)) + EVENT_LIMITS.defaultMs;
    }
    const out: { raw?: RawScheduledEvent } = {};
    await this.#act({ guild, action: "editScheduledEvent", target: id, reason: null }, `edited scheduled event ${id} in server ${guild}${checked.status ? ` (${checked.status})` : ""}`,
      async () => {
        out.raw = await this.#call(made ? "Create Events" : "Manage Events", guild, async () => this.#rest.patch<RawScheduledEvent>(`/guilds/${guild}/scheduled-events/${id}`, {
          body: { ...this.#eventBody(checked), ...place }, reason: await this.#reason(),
        }));
      });
    return scheduledEvent(out.raw ?? raw!, made);
  }

  async deleteScheduledEvent(event: Snowflake): Promise<void> {
    const { guild, id, made } = await this.#editableEvent(event, "deleteScheduledEvent", false);
    const gone = /scheduled event isn't in this server/;
    try {
      // One it didn't make is in the ledger as `deleteServerEvent`, which the moderation breaker counts (breaker.ts).
      await this.#act({ guild, action: made ? "deleteScheduledEvent" : "deleteServerEvent", target: id, reason: null }, `deleted scheduled event ${id} in server ${guild}`,
        async () => this.#call(made ? "Create Events" : "Manage Events", guild, async () => this.#rest.delete(`/guilds/${guild}/scheduled-events/${id}`, { reason: await this.#reason() })), gone);
    } catch (error) {
      if (!(error instanceof HostError && gone.test(error.message))) throw error;
    }
    if (made) await this.#directory.forgetCreated(this.#bot, id);
  }

  /**
   * Hand the event's interaction response to an agent's stream (src/app/stream.ts): the "thinking…" it shows is the
   * stream's to replace, so neither `reply` nor `finalize` touches it after this. Null for an event without one, or
   * one whose response is already used.
   */
  takeResponse(): { token: string; applicationId: Snowflake; ephemeral: boolean } | null {
    const e = this.#event;
    if ((e.kind !== "command" && e.kind !== "interaction") || this.#originalUsed || !this.#deferredMessage) return null;
    this.#originalUsed = true;
    return { token: e.interaction.token, applicationId: this.#app, ephemeral: e.interaction.ephemeral === true };
  }

  /**
   * While a command still shows "thinking…": what it is doing instead, for a wait of seconds ("Joining voice channel
   * …", as ctx.voice.join waits for Discord). Its reply still replaces it, and `finalize` still removes it when there is
   * none. Best effort: a failed edit leaves "thinking…".
   */
  async progress(text: string): Promise<void> {
    if (!this.#deferredMessage || this.#originalUsed) return;
    await this.#rest.patch(`${this.#hook()}/messages/@original`, { dm: this.#inDm(this.#event.channel!), auth: false, body: { content: text, allowed_mentions: { parse: [] } } }).catch(() => undefined);
  }

  /**
   * After the handler: a command (or modal) the bot never replied to still shows "thinking…"; remove it, or say the
   * bot failed. A component whose handler failed without answering gets that said privately. The runtime calls this
   * with the event's outcome.
   */
  async finalize(outcome: Pick<EventOutcome, "ok">): Promise<void> {
    const e = this.#event;
    // A button, select or form on a message was acked silently: when its handler failed before answering, the person
    // would see nothing at all (not even Discord's "interaction failed"), so they're told privately.
    if (!outcome.ok && e.kind === "interaction" && !this.#deferredMessage && !this.#answered) {
      const line = await this.#lineIn(e.channel);
      const failed = "Something went wrong running this.";
      await this.#viaHook("finalize", () => this.#rest.post(this.#hook(), {
        dm: this.#inDm(e.channel!), auth: false, waitBy: undefined, body: { content: line ? `${line}\n${failed}` : failed, flags: MessageFlags.EPHEMERAL, allowed_mentions: { parse: [] } },
      }));
      return;
    }
    if (!this.#deferredMessage || this.#originalUsed) return;
    this.#originalUsed = true;
    const original = `${this.#hook()}/messages/@original`;
    // After the handler, so not bound by its time.
    if (outcome.ok) await this.#viaHook("finalize", () => this.#rest.delete(original, { auth: false, waitBy: undefined }));
    else {
      // Said for the bot, so in a DM it starts with the bot's name line too.
      const line = await this.#lineIn(this.#event.channel!);
      const failed = "Something went wrong running this command.";
      await this.#viaHook("finalize", () => this.#rest.patch(original, { dm: this.#inDm(e.channel!), auth: false, waitBy: undefined, body: { content: line ? `${line}\n${failed}` : failed, allowed_mentions: { parse: [] } } }));
    }
  }
}


/** Who a DM conversation's event is with (no server, its author), so a refusal there counts that person once. */
function dmPerson(event: { guild?: Snowflake | null }): { person?: Snowflake } {
  const user = (event as { user?: { id?: unknown } | null }).user?.id;
  return !event.guild && typeof user === "string" ? { person: user } : {};
}
