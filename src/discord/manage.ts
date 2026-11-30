/**
 * Threads, channels, history, moderation and roles for bots (ctx.discord.createThread, ban, addRole and the rest): their
 * arguments checked, as both the live host (host.ts) and a preview's (src/app/preview.ts) take them, the manifest
 * capabilities they need, and the shapes Discord takes and gives back. Which channels a bot may touch is the live
 * host's to decide.
 */

import type {
  AuditAction, AuditEntry, AuditLogOptions, BanOptions, BotEvent, ChannelInfo, CommandPermission, Invite, Json, MemberListOptions, ServerInfo, ChannelOptions, CloneOptions, ChannelPermission, ChannelPermissions, FetchOptions, FetchedMessage, GuildMember, GuildRole, ModerationOptions,
  PermissionTarget, RoleEdit, RoleOptions, RolePermission, Snowflake, ThreadEdit, ThreadOptions,
} from "../types.ts";
import { Permissions, avatarUrl, displayName, isSnowflake, serverTag, snowflakeTime, type RawMessage, type RawUser } from "./api.ts";
import { attachmentsOf, embedsOf, stickersOf } from "./messages.ts";
import { channelPermissions, type RawOverwrite } from "./reach.ts";
import { SAFETY_DEFAULTS } from "../shared/safety-limits.ts";

/** An error the bot sees (a refused action, not an infrastructure failure). */
export class HostError extends Error {
  readonly limit?: "day";
  declare readonly backAt?: number;
  constructor(message: string, limit?: "day", backAt?: number) {
    super(message);
    this.name = "HostError";
    if (limit) this.limit = limit;
    if (limit === "day" && Number.isFinite(backAt)) this.backAt = backAt;
  }
}

/**
 * The refusal of a channel the bot isn't in. Its id (and name, when the app can see it) are in a fixed form that
 * `notAddedChannel` reads back from a failed event's error, so the owner and camel-builder learn where it tried.
 */
export function notAddedMessage(channel: Snowflake, name: string | null, { eventsOwn = true } = {}): string {
  const shown = name?.replace(/\s+/g, " ").slice(0, 100);
  return `this bot isn't added to channel ${channel}${shown ? ` (#${shown})` : ""}: it can only use the channels it is added to ` +
    `(and the ones it made${eventsOwn ? ", and the event's own" : ""}). Add it to that channel, or ${eventsOwn ? "post in" : "use"} one of its own`;
}

/** The channel a `notAddedMessage` names (with its name, when it has one), or null for any other error. */
export function notAddedChannel(error: string | null | undefined): { channel: Snowflake; name: string | null } | null {
  const found = error?.match(/isn't added to channel (\d{17,20})(?: \(#(.*?)\))?: it can only use/);
  return found ? { channel: found[1]!, name: found[2] ?? null } : null;
}

export const MANAGE_LIMITS = Object.freeze({
  /** A name: a thread's or a channel's. */
  name: 100,
  topic: 1024,
  /** Members added with a new thread. */
  threadMembers: 10,
  /** Members and roles let into a new channel (or given permissions there). */
  channelMembers: 25,
  /** Channels a bot has made and not deleted, per server (a ticket bot's open tickets; Discord's own cap is 500). */
  liveChannels: 200,
  /**
   * Threads, channels and roles a bot makes per `createsWindowMs` (100 per 20 s), on top of its Discord actions' rate. A
   * create past it waits for room while the event has time (a server's setup in one handler), else throws.
   */
  createsPerWindow: 100,
  createsWindowMs: 20_000,
  fetch: { default: 50, max: 100 },
  /** Moderation and role actions a bot takes per minute (bans, kicks, timeouts, roles given, roles made, overwrites). */
  moderationPerMinute: SAFETY_DEFAULTS.moderationPerMinute,
  /** People a bot adds to servers per minute (addToServer), besides the moderation breaker's count of them. */
  joinsPerMinute: 10,
  /**
   * Messages that ping @everyone or @here a bot sends per channel per hour (`mentionEveryone`); past it they go without
   * the ping. Announcements need a few a day; more is spam.
   */
  everyonePingsPerHour: 3,
  /** Roles someone added to a server gets with addToServer. */
  joinRoles: 10,
  /** Roles a bot has made and not deleted, per server. */
  liveRoles: 50,
  /** A reason's characters: the audit log takes 512, with the bot's name before it. */
  reason: 400,
  /** How far back a ban deletes messages: 7 days. */
  banDeleteSeconds: 604_800,
  /** The longest timeout: 28 days. */
  timeoutSeconds: 2_419_200,
  /** A channel's slowmode: Discord's 6 hours. */
  slowmodeSeconds: 21_600,
  /** Messages one deleteMessages takes, and how old they may be: Discord's bulk delete. */
  bulkDelete: 100,
  bulkDeleteMaxAgeMs: 14 * 86_400_000,
  /** Deletes (one message, or a bulk delete) a bot makes per minute, on top of its Discord actions' rate. */
  deletesPerMinute: 60,
  /** DMs a bot sends per minute: Discord flags apps that DM many people fast, and the shared app is every bot's. */
  dmsPerMinute: 10,
  /** The servers a DM's recipient is looked for in (the event's first). */
  dmGuilds: 25,
  /** A nickname: Discord's. */
  nick: 32,
  /** listMembers' page: Discord's. */
  members: { default: 100, max: 1000 },
  /** fetchAuditLog's page: Discord's. */
  auditLog: { default: 50, max: 100 },
});

const ARCHIVE_MINUTES = [60, 1440, 4320, 10080] as const;

/** What a new channel's `members` and `roles` may do there: see it, post, and read back. */
export const MEMBER_ALLOW = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.READ_MESSAGE_HISTORY;
/** What the app lets itself do in a private channel it makes: its basic permissions, which it has in the server. */
export const SELF_ALLOW = MEMBER_ALLOW | Permissions.SEND_MESSAGES_IN_THREADS | Permissions.EMBED_LINKS | Permissions.ADD_REACTIONS;

/** What lockChannel denies @everyone (and unlockChannel lifts): posting, in the channel and its threads. */
export const LOCK_BITS = Permissions.SEND_MESSAGES | Permissions.SEND_MESSAGES_IN_THREADS | Permissions.CREATE_PUBLIC_THREADS | Permissions.CREATE_PRIVATE_THREADS;
/** What hideChannel denies @everyone (and unhideChannel lifts). */
export const HIDE_BITS = Permissions.VIEW_CHANNEL;

export type Capability = "channels" | "history" | "moderation" | "roles" | "messages" | "manageChannels" | "manageRoles" | "members" | "audit" | "invites" | "joinServers"
  | "mentionEveryone" | "mentionRoles" | "moveMembers" | "presence"
  | "manageExpressions" | "pins" | "scheduledEvents" | "manageEvents";

/**
 * Refuse a call the manifest doesn't declare: the owner approves `channels`, `history`, `moderation`, `roles`,
 * `messages`, `manageChannels`, `manageRoles`, `members`, `audit` and `invites` when publishing. With several, any one of
 * them will do.
 */
export function requireCapability(capabilities: Partial<Record<Capability, boolean>>, capability: Capability | Capability[], call: string): void {
  const any = Array.isArray(capability) ? capability : [capability];
  if (any.some(name => capabilities[name])) return;
  throw new HostError(`ctx.discord.${call} needs ${any.map(name => `\`${name}: true\``).join(" or ")} in the bot's manifest (publish it again after adding it)`);
}

/**
 * Whether a call names the page call's own caller in its own server (memberPermissions with no flag): by camel's record
 * of the call (`event.call`, built by the server alone), never by anything the bot's code passed.
 */
export function pageCaller(event: BotEvent, guild: unknown, user: unknown): boolean {
  return event.kind === "page" && guild === event.call.guild.id && user === event.call.user.id;
}

/**
 * Whether the caller's own read (pageCaller) names no channel, or the page call's own (an Activity's): what Discord
 * gives a bot of its presser in an interaction. Any other channel of the server still passes a public link's consent.
 */
export function pageCallChannel(event: BotEvent, channel: unknown): boolean {
  return channel === null || channel === undefined || (event.kind === "page" && channel === event.call.channel);
}

/** What each named permission is in Discord's bits: never Administrator, Manage Server or Manage Webhooks. */
export const ROLE_PERMISSION_BITS: Readonly<Record<RolePermission, bigint>> = Object.freeze({
  view: Permissions.VIEW_CHANNEL,
  send: Permissions.SEND_MESSAGES,
  history: Permissions.READ_MESSAGE_HISTORY,
  react: Permissions.ADD_REACTIONS,
  attach: Permissions.ATTACH_FILES,
  embed: Permissions.EMBED_LINKS,
  threads: Permissions.SEND_MESSAGES_IN_THREADS,
  createThreads: Permissions.CREATE_PUBLIC_THREADS,
  externalEmojis: Permissions.USE_EXTERNAL_EMOJIS,
  useCommands: Permissions.USE_APPLICATION_COMMANDS,
  connect: Permissions.CONNECT,
  speak: Permissions.SPEAK,
  mentionEveryone: Permissions.MENTION_EVERYONE,
  manageMessages: Permissions.MANAGE_MESSAGES,
  manageThreads: Permissions.MANAGE_THREADS,
  manageChannels: Permissions.MANAGE_CHANNELS,
  manageRoles: Permissions.MANAGE_ROLES,
  manageNicknames: Permissions.MANAGE_NICKNAMES,
  changeNickname: Permissions.CHANGE_NICKNAME,
  kick: Permissions.KICK_MEMBERS,
  ban: Permissions.BAN_MEMBERS,
  timeout: Permissions.MODERATE_MEMBERS,
});
/** What a command's `requires` names in Discord's bits, and what listRoles and memberPermissions say: a role's permissions, Manage Server and Administrator. */
export const COMMAND_PERMISSION_BITS: Readonly<Record<CommandPermission, bigint>> = Object.freeze({
  ...ROLE_PERMISSION_BITS,
  manageServer: Permissions.MANAGE_GUILD,
  administrator: Permissions.ADMINISTRATOR,
});
const COMMAND_PERMISSION_NAMES = Object.keys(COMMAND_PERMISSION_BITS) as CommandPermission[];

/** Discord's permission bits by the names bots use (any other bit left out), in COMMAND_PERMISSION_BITS's order. */
export function namedPermissions(bits: bigint): CommandPermission[] {
  return COMMAND_PERMISSION_NAMES.filter(name => (bits & COMMAND_PERMISSION_BITS[name]) === COMMAND_PERMISSION_BITS[name]);
}

/** An interaction's channel permissions by name; Administrator has every one. Missing or invalid bits are unknown. */
export function interactionPermissions(raw: unknown): CommandPermission[] | undefined {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
  try {
    const bits = BigInt(raw);
    return bits & Permissions.ADMINISTRATOR ? [...COMMAND_PERMISSION_NAMES] : namedPermissions(bits);
  } catch { return undefined; }
}

/**
 * A member's permissions by name, as memberPermissions gives them: the server's owner and an Administrator have every
 * one; otherwise their roles' (@everyone's too), then in a channel its overwrites (reach.ts channelPermissions). In a
 * channel they can't view they have none (Discord's rule: View Channel comes first). A timed-out member
 * (`timedOutUntil`, epoch ms, still ahead) keeps only View Channel and Read Message History, as Discord leaves them
 * (the owner and Administrators can't be timed out).
 */
export function memberPermissions(guild: { id: Snowflake; owner: Snowflake }, roles: Array<{ id: Snowflake; permissions?: string }>,
  member: { id: Snowflake; roles: Snowflake[]; timedOutUntil?: number }, overwrites: RawOverwrite[] | null): CommandPermission[] {
  if (member.id === guild.owner) return [...COMMAND_PERMISSION_NAMES];
  let bits = channelPermissions(guild.id, roles.map(role => ({ id: role.id, permissions: role.permissions ?? "0" })), member, overwrites ?? []);
  if (bits & Permissions.ADMINISTRATOR) return [...COMMAND_PERMISSION_NAMES];
  if ((member.timedOutUntil ?? 0) > Date.now()) bits &= Permissions.VIEW_CHANNEL | Permissions.READ_MESSAGE_HISTORY;
  if (overwrites && !(bits & Permissions.VIEW_CHANNEL)) return [];
  return namedPermissions(bits);
}
/** The ones a channel's overwrite takes (the rest are the server's). */
export const CHANNEL_PERMISSION_NAMES: readonly ChannelPermission[] = Object.freeze([
  "view", "send", "history", "react", "attach", "embed", "threads", "createThreads", "externalEmojis", "useCommands", "connect", "speak",
  "mentionEveryone", "manageMessages", "manageThreads",
] as const);

const record = (value: unknown, name: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HostError(`${name} must be an object`);
  return value as Record<string, unknown>;
};
export const snowflake = (value: unknown, name: string): Snowflake => {
  if (!isSnowflake(value)) throw new HostError(`${name} must be a Discord id`);
  return value;
};
const optionalSnowflake = (value: unknown, name: string) => (value === undefined || value === null ? undefined : snowflake(value, name));
const ids = (value: unknown, name: string, max: number): Snowflake[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HostError(`${name} must be an array of Discord ids`);
  const unique = [...new Set(value.map((entry, index) => snowflake(entry, `${name}[${index}]`)))];
  if (unique.length > max) throw new HostError(`${name} takes at most ${max}`);
  return unique;
};
const flag = (value: unknown, name: string) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new HostError(`${name} must be true or false`);
  return value;
};
const text = (value: unknown, name: string, max: number) => {
  if (typeof value !== "string" || !value.trim()) throw new HostError(`${name} must be a non-empty string`);
  if (value.length > max) throw new HostError(`${name} is ${max} characters at most`);
  return value.trim();
};

export function checkThreadOptions(value: unknown): ThreadOptions & { private: boolean; members: Snowflake[] } {
  const given = record(value, "options");
  const message = optionalSnowflake(given.message, "message");
  const privately = flag(given.private, "private") ?? !message;
  if (privately && message) throw new HostError("a thread started from a message is public: pass private: false");
  const autoArchive = given.autoArchive;
  if (autoArchive !== undefined && !(ARCHIVE_MINUTES as readonly unknown[]).includes(autoArchive)) throw new HostError(`autoArchive must be ${ARCHIVE_MINUTES.join(", ")} (minutes)`);
  return {
    name: text(given.name, "name", MANAGE_LIMITS.name), private: privately, members: ids(given.members, "members", MANAGE_LIMITS.threadMembers),
    ...(message ? { message } : {}), ...(autoArchive !== undefined ? { autoArchive: autoArchive as ThreadOptions["autoArchive"] } : {}),
    // A forum post's first message: checked as a message where the thread is made.
    ...(given.post !== undefined && given.post !== null ? { post: given.post as NonNullable<ThreadOptions["post"]> } : {}),
  };
}

/** A new channel's own permissions for a member or a role, checked, with their bits. */
export type ChannelOverwrite = PermissionTarget & { permissions: ChannelPermissions; allow: bigint; deny: bigint };

export function checkChannelOptions(value: unknown): Omit<ChannelOptions, "permissions" | "type"> & { type: NonNullable<ChannelOptions["type"]>; private: boolean; members: Snowflake[]; roles: Snowflake[]; permissions: ChannelOverwrite[] } {
  const given = record(value, "options");
  const members = ids(given.members, "members", MANAGE_LIMITS.channelMembers);
  const roles = ids(given.roles, "roles", MANAGE_LIMITS.channelMembers);
  if (given.permissions !== undefined && given.permissions !== null && !Array.isArray(given.permissions)) throw new HostError("permissions must be a list of { user or role, allow, deny }");
  const permissions = ((given.permissions as unknown[] | undefined) ?? []).map((entry, index): ChannelOverwrite => {
    const target = checkTarget(entry, `permissions[${index}]`);
    const { allow, deny, ...rest } = record(entry, `permissions[${index}]`);
    const extra = Object.keys(rest).filter((key) => key !== "user" && key !== "role");
    if (extra.length) throw new HostError(`permissions[${index}] takes user or role, allow and deny (not ${extra.join(", ")})`);
    const bits = checkPermissions({ allow, deny })!;
    return { ...target, ...bits };
  });
  const targets = permissions.map((entry) => ("user" in entry ? entry.user : entry.role));
  if (new Set(targets).size < targets.length) throw new HostError("permissions names a member or a role once at most");
  if (new Set([...members, ...roles, ...targets]).size > MANAGE_LIMITS.channelMembers) {
    throw new HostError(`members, roles and permissions take ${MANAGE_LIMITS.channelMembers} at most together`);
  }
  const guild = optionalSnowflake(given.guild, "guild"), category = optionalSnowflake(given.category, "category");
  const topic = given.topic === undefined || given.topic === null ? undefined : text(given.topic, "topic", MANAGE_LIMITS.topic);
  const type = given.type === undefined || given.type === null ? "text" : given.type;
  if (typeof type !== "string" || !(type in NEW_CHANNEL_TYPES)) throw new HostError(`type must be one of ${Object.keys(NEW_CHANNEL_TYPES).join(", ")}`);
  const kind = type as NonNullable<ChannelOptions["type"]>;
  if (kind === "category" && category) throw new HostError("a category can't be in a category");
  if (topic && !TOPIC_TYPES.has(kind)) throw new HostError(`a ${kind} channel has no topic`);
  return {
    name: text(given.name, "name", MANAGE_LIMITS.name), type: kind, private: flag(given.private, "private") ?? true, members, roles, permissions,
    ...(guild ? { guild } : {}), ...(category ? { category } : {}), ...(topic ? { topic } : {}),
  };
}

/** The channels a bot makes, as Discord's channel types. */
export const NEW_CHANNEL_TYPES: Readonly<Record<NonNullable<ChannelOptions["type"]>, number>> = Object.freeze({ text: 0, voice: 2, category: 4, announcement: 5, stage: 13, forum: 15 });
/** The channels that have a topic. */
const TOPIC_TYPES: ReadonlySet<string> = new Set(["text", "announcement", "forum"]);
/** Voice channels: their members are let in to connect and speak (MEMBER_ALLOW's posting is their text chat's). */
export const VOICE_TYPES: ReadonlySet<string> = new Set(["voice", "stage"]);

/** A channel's name as Discord keeps it: a text-like channel's lowercased with dashes (channelName), a voice channel's or a category's as given. */
export const keptName = (name: string, type: NonNullable<ChannelOptions["type"]>) => (TOPIC_TYPES.has(type) ? channelName(name) : name.trim());

export function checkThreadEdit(value: unknown): ThreadEdit {
  const given = record(value, "edit");
  const archived = flag(given.archived, "archived"), locked = flag(given.locked, "locked");
  const name = given.name === undefined || given.name === null ? undefined : text(given.name, "name", MANAGE_LIMITS.name);
  if (archived === undefined && locked === undefined && name === undefined) throw new HostError("editThread takes name, archived or locked");
  return { ...(name !== undefined ? { name } : {}), ...(archived !== undefined ? { archived } : {}), ...(locked !== undefined ? { locked } : {}) };
}

export function checkMemberList(value: unknown): Required<Pick<MemberListOptions, "limit">> & MemberListOptions {
  const given = value === undefined || value === null ? {} : record(value, "options");
  const limit = given.limit ?? MANAGE_LIMITS.members.default;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MANAGE_LIMITS.members.max) throw new HostError(`limit must be 1-${MANAGE_LIMITS.members.max}`);
  const after = optionalSnowflake(given.after, "after");
  return { limit, ...(after ? { after } : {}) };
}

/** Discord's audit log action types by name (AuditAction), and back. */
export const AUDIT_ACTIONS: Readonly<Record<Exclude<AuditAction, "other">, number>> = Object.freeze({
  serverUpdate: 1, channelCreate: 10, channelUpdate: 11, channelDelete: 12, permissionCreate: 13, permissionUpdate: 14, permissionDelete: 15,
  kick: 20, prune: 21, ban: 22, unban: 23, memberUpdate: 24, memberRoleUpdate: 25, memberMove: 26, memberDisconnect: 27, botAdd: 28,
  roleCreate: 30, roleUpdate: 31, roleDelete: 32, inviteCreate: 40, inviteUpdate: 41, inviteDelete: 42, webhookCreate: 50, webhookUpdate: 51, webhookDelete: 52,
  emojiCreate: 60, emojiUpdate: 61, emojiDelete: 62, messageDelete: 72, messageBulkDelete: 73, messagePin: 74, messageUnpin: 75,
  integrationCreate: 80, integrationUpdate: 81, integrationDelete: 82, threadCreate: 110, threadUpdate: 111, threadDelete: 112,
});
const AUDIT_NAMES = new Map(Object.entries(AUDIT_ACTIONS).map(([name, type]) => [type, name as AuditAction]));

export function checkAuditLog(value: unknown): Required<Pick<AuditLogOptions, "limit">> & { type?: number; user?: Snowflake; before?: Snowflake } {
  const given = value === undefined || value === null ? {} : record(value, "options");
  const limit = given.limit ?? MANAGE_LIMITS.auditLog.default;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MANAGE_LIMITS.auditLog.max) throw new HostError(`limit must be 1-${MANAGE_LIMITS.auditLog.max}`);
  let type: number | undefined;
  if (given.action !== undefined && given.action !== null) {
    type = typeof given.action === "string" ? AUDIT_ACTIONS[given.action as keyof typeof AUDIT_ACTIONS] : undefined;
    if (type === undefined) throw new HostError(`action must be one of ${Object.keys(AUDIT_ACTIONS).join(", ")}`);
  }
  const user = optionalSnowflake(given.user, "user"), before = optionalSnowflake(given.before, "before");
  return { limit, ...(type !== undefined ? { type } : {}), ...(user ? { user } : {}), ...(before ? { before } : {}) };
}

/** An audit log entry as Discord gives it (REST's, and GUILD_AUDIT_LOG_ENTRY_CREATE's), as far as this reads it. */
export interface RawAuditEntry {
  id: Snowflake;
  action_type: number;
  user_id?: Snowflake | null;
  target_id?: Snowflake | null;
  reason?: string | null;
  changes?: Array<{ key: string; old_value?: unknown; new_value?: unknown }>;
  options?: { channel_id?: Snowflake; count?: string; members_removed?: string };
}

/** A change's value as a bot gets it: JSON, a long one cut (a role's permissions are a string of digits; an overwrite list stays a list). */
const changeValue = (value: unknown): Json | undefined => {
  if (value === undefined) return undefined;
  const text = JSON.stringify(value);
  return text === undefined ? undefined : text.length > 2_000 ? `${text.slice(0, 2_000)}…` : JSON.parse(text) as Json;
};

export function auditEntry(raw: RawAuditEntry): AuditEntry {
  const count = Number(raw.options?.count ?? raw.options?.members_removed);
  const changes = (raw.changes ?? []).slice(0, 25).map(change => {
    const old = changeValue(change.old_value), now = changeValue(change.new_value);
    return { key: String(change.key), ...(old !== undefined ? { old } : {}), ...(now !== undefined ? { new: now } : {}) };
  });
  return {
    id: raw.id, action: AUDIT_NAMES.get(raw.action_type) ?? "other", type: raw.action_type, user: raw.user_id ?? null, target: raw.target_id ?? null,
    reason: raw.reason ?? null, at: snowflakeTime(raw.id), ...(changes.length ? { changes } : {}),
    ...(isSnowflake(raw.options?.channel_id) ? { channel: raw.options!.channel_id } : {}), ...(Number.isFinite(count) ? { count } : {}),
  };
}

/** A server as Discord's REST gives it with `with_counts`, as far as this reads it. */
export interface RawGuild {
  id: Snowflake; name: string; icon?: string | null; owner_id: Snowflake; premium_tier?: number; premium_subscription_count?: number;
  approximate_member_count?: number; approximate_presence_count?: number; system_channel_id?: Snowflake | null;
}

export function serverInfo(raw: RawGuild): ServerInfo {
  return {
    id: raw.id, name: raw.name, icon: raw.icon ? `https://cdn.discordapp.com/icons/${raw.id}/${raw.icon}.png?size=256` : null, owner: raw.owner_id,
    members: raw.approximate_member_count ?? 0, online: raw.approximate_presence_count ?? 0, boosts: raw.premium_subscription_count ?? 0,
    level: raw.premium_tier ?? 0, systemChannel: raw.system_channel_id ?? null, createdAt: snowflakeTime(raw.id),
  };
}

/** An invite as Discord's REST gives it, as far as this reads it. */
export interface RawInvite { code: string; inviter?: { id: Snowflake } | null; channel?: { id: Snowflake } | null; uses?: number; max_uses?: number; created_at?: string; expires_at?: string | null; max_age?: number }

export function invite(raw: RawInvite): Invite {
  const created = raw.created_at ? Date.parse(raw.created_at) : NaN;
  const expires = raw.expires_at ? Date.parse(raw.expires_at) : NaN;
  return {
    code: raw.code, inviter: raw.inviter?.id ?? null, channel: raw.channel?.id ?? null, uses: raw.uses ?? 0, maxUses: raw.max_uses ?? 0,
    expiresAt: Number.isFinite(expires) ? expires : null, createdAt: Number.isFinite(created) ? created : 0,
  };
}

export function checkFetch(value: unknown): Required<Pick<FetchOptions, "limit">> & FetchOptions {
  const given = value === undefined || value === null ? {} : record(value, "options");
  const limit = given.limit ?? MANAGE_LIMITS.fetch.default;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MANAGE_LIMITS.fetch.max) throw new HostError(`limit must be 1-${MANAGE_LIMITS.fetch.max}`);
  const before = optionalSnowflake(given.before, "before"), after = optionalSnowflake(given.after, "after");
  if (before && after) throw new HostError("fetchMessages takes before or after, not both");
  return { limit, ...(before ? { before } : {}), ...(after ? { after } : {}) };
}

/** listPins' page: `limit` 1-50 (Discord's most), pinned before `before` (as Discord takes it, an ISO time). */
export function checkPinList(value: unknown): { limit: number; before?: string } {
  const given = value === undefined || value === null ? {} : record(value, "options");
  const limit = given.limit ?? 50;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new HostError("limit must be 1-50");
  if (given.before === undefined || given.before === null) return { limit };
  const before = typeof given.before === "number" ? given.before : typeof given.before === "string" ? Date.parse(given.before) : NaN;
  if (!Number.isFinite(before) || before <= 0) throw new HostError("before must be a time: a pin's pinnedAt (epoch ms), or an ISO time");
  return { limit, before: new Date(before).toISOString() };
}

export function checkTarget(value: unknown, name = "target"): PermissionTarget {
  const given = record(value, name);
  if ("user" in given && "role" in given) throw new HostError(`${name} is { user } or { role }, not both`);
  if (given.user !== undefined) return { user: snowflake(given.user, `${name}.user`) };
  if (given.role !== undefined) return { role: snowflake(given.role, `${name}.role`) };
  throw new HostError(`${name} must be { user: id } or { role: id }`);
}

function permissionList<T extends string>(value: unknown, name: string, names: readonly T[]): T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(entry => typeof entry === "string" && (names as readonly string[]).includes(entry))) {
    throw new HostError(`${name} must be a list of ${names.join(", ")}`);
  }
  return [...new Set(value as T[])];
}
const bitsOf = (list: RolePermission[]) => list.reduce((sum, entry) => sum | ROLE_PERMISSION_BITS[entry], 0n);

/** An overwrite's permissions (null removes it), and its bits as Discord takes them. */
export function checkPermissions(value: unknown): { permissions: ChannelPermissions; allow: bigint; deny: bigint } | null {
  if (value === null || value === undefined) return null;
  const given = record(value, "permissions");
  const allow = permissionList(given.allow, "allow", CHANNEL_PERMISSION_NAMES), deny = permissionList(given.deny, "deny", CHANNEL_PERMISSION_NAMES);
  if (allow.some(entry => deny.includes(entry))) throw new HostError("a permission can't be both allowed and denied");
  return { permissions: { allow, deny }, allow: bitsOf(allow), deny: bitsOf(deny) };
}

/** editChannel's changes as Discord takes them: name, topic (null clears it), slowmode, nsfw, category (null: none), position. */
export function checkChannelEdit(value: unknown): { name?: string; topic?: string | null; rate_limit_per_user?: number; nsfw?: boolean; parent_id?: Snowflake | null; position?: number } {
  const given = record(value, "edit");
  const known = ["name", "topic", "slowmode", "nsfw", "category", "position"];
  const unknown = Object.keys(given).filter(key => !known.includes(key));
  if (unknown.length) throw new HostError(`editChannel takes ${known.join(", ")}, not ${unknown.join(", ")}`);
  const body: ReturnType<typeof checkChannelEdit> = {};
  if (given.name !== undefined) body.name = text(given.name, "name", MANAGE_LIMITS.name);
  if (given.topic === null || given.topic === "") body.topic = null;
  else if (given.topic !== undefined) body.topic = text(given.topic, "topic", MANAGE_LIMITS.topic);
  if (given.slowmode !== undefined) {
    const seconds = given.slowmode;
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 0 || seconds > MANAGE_LIMITS.slowmodeSeconds) throw new HostError(`slowmode must be 0-${MANAGE_LIMITS.slowmodeSeconds} seconds`);
    body.rate_limit_per_user = seconds;
  }
  const nsfw = flag(given.nsfw, "nsfw");
  if (nsfw !== undefined) body.nsfw = nsfw;
  if (given.category === null) body.parent_id = null;
  else if (given.category !== undefined) body.parent_id = snowflake(given.category, "category");
  if (given.position !== undefined) {
    if (typeof given.position !== "number" || !Number.isInteger(given.position) || given.position < 0) throw new HostError("position must be a whole number, 0 or more");
    body.position = given.position;
  }
  if (!Object.keys(body).length) throw new HostError(`editChannel takes ${known.join(", ")}`);
  return body;
}

/** cloneChannel's options: a name for the copy (the channel's own by default), and why. */
export function checkClone(value: unknown): CloneOptions {
  const given = value === undefined || value === null ? {} : record(value, "options");
  const { reason } = checkModeration(given);
  const name = given.name === undefined || given.name === null ? undefined : text(given.name, "name", MANAGE_LIMITS.name);
  return { ...(name ? { name } : {}), ...(reason ? { reason } : {}) };
}

const CHANNEL_TYPES: Record<number, ChannelInfo["type"]> = { 0: "text", 2: "voice", 4: "category", 5: "announcement", 10: "thread", 11: "thread", 12: "thread", 13: "stage", 15: "forum", 16: "media" };

/** A channel from Discord's REST API as getChannel gives it: its overwrites by the names a bot may set. */
export function channelInfo(raw: {
  id: Snowflake; guild_id?: Snowflake; type: number; name?: string; topic?: string | null; parent_id?: Snowflake | null; rate_limit_per_user?: number; nsfw?: boolean;
  position?: number; permission_overwrites?: Array<{ id: Snowflake; type: number | string; allow: string; deny: string }>;
}): ChannelInfo {
  const names = (bits: string) => CHANNEL_PERMISSION_NAMES.filter(name => (BigInt(bits || "0") & ROLE_PERMISSION_BITS[name]) !== 0n);
  return {
    id: raw.id, guild: raw.guild_id ?? "", name: raw.name ?? "", type: CHANNEL_TYPES[raw.type] ?? "other", topic: raw.topic ?? null, category: raw.parent_id ?? null,
    slowmode: raw.rate_limit_per_user ?? 0, nsfw: raw.nsfw === true, position: raw.position ?? 0,
    overwrites: (raw.permission_overwrites ?? []).map(o => ({ ...(Number(o.type) === 1 ? { user: o.id } : { role: o.id }), allow: names(o.allow), deny: names(o.deny) })),
  };
}

/**
 * A server's channels as listChannels gives them, in the order Discord's channel list shows them: those in no category
 * first, then each category followed by its channels (text before voice), each by position.
 */
export function channelListing<T extends ChannelInfo>(channels: T[]): T[] {
  const categories = new Map(channels.filter(c => c.type === "category").map(c => [c.id, c]));
  const spoken = (c: ChannelInfo) => (c.type === "voice" || c.type === "stage" ? 1 : 0);
  const key = (c: ChannelInfo): number[] => {
    if (c.type === "category") return [1, c.position, 0, 0];
    const category = c.category ? categories.get(c.category) : undefined;
    return category ? [1, category.position, 1, spoken(c), c.position] : [0, 0, 0, spoken(c), c.position];
  };
  return [...channels].sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return BigInt(a.id) < BigInt(b.id) ? -1 : 1;
  });
}

/** A moderation call's options: its reason, trimmed. */
export function checkModeration(value: unknown): ModerationOptions {
  const given = value === undefined || value === null ? {} : record(value, "options");
  const reason = given.reason === undefined || given.reason === null ? undefined : text(given.reason, "reason", MANAGE_LIMITS.reason);
  return reason ? { reason } : {};
}

export function checkBan(value: unknown): BanOptions & { deleteMessageSeconds: number } {
  const options = checkModeration(value);
  const seconds = (value as BanOptions | null | undefined)?.deleteMessageSeconds ?? 0;
  if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 0 || seconds > MANAGE_LIMITS.banDeleteSeconds) {
    throw new HostError(`deleteMessageSeconds must be 0-${MANAGE_LIMITS.banDeleteSeconds} (7 days)`);
  }
  return { ...options, deleteMessageSeconds: seconds };
}

/** deleteMessages' ids: 1-100 distinct messages, each under 14 days old (Discord's bulk delete; older ones one by one). */
export function checkMessageIds(value: unknown, now = Date.now()): Snowflake[] {
  if (!Array.isArray(value) || !value.length) throw new HostError("messageIds must be a non-empty array of Discord message ids");
  const unique = ids(value, "messageIds", MANAGE_LIMITS.bulkDelete);
  const old = unique.filter(id => snowflakeTime(id) < now - MANAGE_LIMITS.bulkDeleteMaxAgeMs);
  if (old.length) {
    throw new HostError(`Discord bulk-deletes only messages under 14 days old, and ${old.length} of these are older: delete those one at a time with ctx.discord.deleteMessage`);
  }
  return unique;
}

/** A nickname to set (32 characters at most), or null to reset it: from a string, "" or null. */
export function checkNickname(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new HostError("nick must be a string, or null to reset it");
  const nick = value.trim();
  if (!nick) return null;
  if (nick.length > MANAGE_LIMITS.nick) throw new HostError(`a nickname is ${MANAGE_LIMITS.nick} characters at most`);
  return nick;
}

/** When a timeout ends, as Discord takes it (an ISO time), or null to lift it: from seconds, an ISO time, or null. */
export function checkTimeout(until: unknown, now = Date.now()): string | null {
  if (until === null || until === undefined || until === 0) return null;
  let end: number;
  if (typeof until === "number") {
    if (!Number.isFinite(until) || until < 0) throw new HostError("a timeout is seconds from now (a positive number), an ISO time, or null to lift it");
    end = now + until * 1000;
  } else if (typeof until === "string") {
    end = Date.parse(until);
    if (!Number.isFinite(end)) throw new HostError("a timeout's time must be an ISO time, like 2026-10-11T12:00:00Z");
    if (end <= now) return null;
  } else throw new HostError("a timeout is seconds from now, an ISO time, or null to lift it");
  if (end - now > MANAGE_LIMITS.timeoutSeconds * 1000) throw new HostError(`a timeout lasts ${MANAGE_LIMITS.timeoutSeconds / 86_400} days at most`);
  return new Date(end).toISOString();
}

const ROLE_NAMES = Object.keys(ROLE_PERMISSION_BITS) as RolePermission[];

/** A role's fields as Discord takes them (permissions as bits), from a create's options or an edit. */
function roleFields(given: Record<string, unknown>, creating: boolean): RoleBody {
  const fields: RoleBody = {};
  if (creating || (given.name !== undefined && given.name !== null)) fields.name = text(given.name, "name", MANAGE_LIMITS.name);
  if (given.color !== undefined && given.color !== null) {
    if (typeof given.color !== "number" || !Number.isInteger(given.color) || given.color < 0 || given.color > 0xffffff) throw new HostError("color must be 0xRRGGBB (0-16777215)");
    fields.color = given.color;
  }
  const hoist = flag(given.hoist, "hoist"), mentionable = flag(given.mentionable, "mentionable");
  if (hoist !== undefined) fields.hoist = hoist;
  if (mentionable !== undefined) fields.mentionable = mentionable;
  if (creating || (given.permissions !== undefined && given.permissions !== null)) fields.permissions = String(bitsOf(permissionList(given.permissions, "permissions", ROLE_NAMES)));
  return fields;
}

/** A role's fields as Discord takes them. */
export type RoleBody = { name?: string; color?: number; hoist?: boolean; mentionable?: boolean; permissions?: string };

export function checkRoleOptions(value: RoleOptions | unknown): { guild?: Snowflake; name: string; body: RoleBody } {
  const given = record(value, "options");
  const guild = optionalSnowflake(given.guild, "guild");
  const body = roleFields(given, true);
  return { ...(guild ? { guild } : {}), name: body.name!, body };
}

/**
 * An edit's fields as Discord takes them, and its `position` (higher is above; 1 is just over @everyone), which is a call
 * of its own (PATCH /guilds/{guild}/roles). Discord refuses a position at or above the bot's own highest role.
 */
export function checkRoleEdit(value: RoleEdit | unknown): { body: RoleBody; position?: number } {
  const given = record(value, "edit");
  const body = roleFields(given, false);
  let position: number | undefined;
  if (given.position !== undefined && given.position !== null) {
    if (typeof given.position !== "number" || !Number.isInteger(given.position) || given.position < 1 || given.position > 250) throw new HostError("position must be a whole number from 1 (just above @everyone) up; higher is above");
    position = given.position;
  }
  if (!Object.keys(body).length && position === undefined) throw new HostError("editRole takes name, color, hoist, mentionable, permissions or position");
  return { body, ...(position !== undefined ? { position } : {}) };
}

/** A role from Discord's REST API as `listRoles` gives it. */
export const guildRole = (raw: { id: Snowflake; name: string; color?: number; position?: number; hoist?: boolean; mentionable?: boolean; managed?: boolean; permissions?: string }): GuildRole => ({
  id: raw.id, name: raw.name, color: raw.color ?? 0, position: raw.position ?? 0, hoist: raw.hoist === true, mentionable: raw.mentionable === true, managed: raw.managed === true,
  permissions: namedPermissions(bitsFrom(raw.permissions)),
});

/** Discord's permission bits from its string (none when absent or not a number). */
function bitsFrom(value: string | undefined): bigint {
  try { return BigInt(value || "0"); } catch { return 0n; }
}

/** A member from Discord's REST API as `fetchMember` gives it. */
export function guildMember(raw: {
  user: RawUser; nick?: string | null; avatar?: string | null; roles?: Snowflake[]; joined_at?: string;
  communication_disabled_until?: string | null;
}, guild: Snowflake): GuildMember {
  const joined = raw.joined_at ? Date.parse(raw.joined_at) : NaN;
  const until = raw.communication_disabled_until ? Date.parse(raw.communication_disabled_until) : NaN;
  const tag = serverTag(raw.user);
  return {
    id: raw.user.id, name: raw.nick || raw.user.global_name || raw.user.username, avatar: avatarUrl(raw.user, raw, guild), bot: raw.user.bot === true, roles: raw.roles ?? [],
    joinedAt: Number.isFinite(joined) ? joined : 0, ...(Number.isFinite(until) && until > Date.now() ? { timedOutUntil: until } : {}), ...(tag ? { serverTag: tag } : {}),
  };
}

/** A message from Discord's REST API as `fetchMessages` gives it. */
export function fetchedMessage(raw: RawMessage & { timestamp?: string; edited_timestamp?: string | null }): FetchedMessage {
  const attachments = attachmentsOf(raw);
  const embeds = embedsOf(raw);
  const stickers = stickersOf(raw);
  const at = raw.timestamp ? Date.parse(raw.timestamp) : NaN;
  const edited = raw.edited_timestamp ? Date.parse(raw.edited_timestamp) : NaN;
  const replyTo = raw.message_reference?.message_id;
  return {
    id: raw.id, content: raw.content ?? "", author: { id: raw.author.id, name: displayName(raw.author, raw.member), avatar: avatarUrl(raw.author, raw.member, raw.guild_id), bot: raw.author.bot === true },
    at: Number.isFinite(at) ? at : 0, ...(Number.isFinite(edited) ? { editedAt: edited } : {}), ...(replyTo ? { replyTo } : {}),
    ...(attachments.length ? { attachments } : {}), ...(embeds.length ? { embeds } : {}), ...(stickers.length ? { stickers } : {}),
  };
}

/** Discord's channel names: lowercase, without spaces (as it makes them): to match a channel's name to the one asked for. */
export const channelName = (name: string) => name.trim().toLowerCase().replace(/\s+/g, "-");

