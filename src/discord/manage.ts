/**
 * Threads, channels, history, moderation and roles for bots (ctx.discord.createThread, ban, addRole and the rest): their
 * arguments checked, as both the live host (host.ts) and a preview's (src/app/preview.ts) take them, the manifest
 * capabilities they need, and the shapes Discord takes and gives back. Which channels a bot may touch is the live
 * host's to decide.
 */

import type {
  BanOptions, ChannelInfo, ChannelOptions, CloneOptions, ChannelPermission, ChannelPermissions, FetchOptions, FetchedMessage, GuildMember, GuildRole, ModerationOptions,
  PermissionTarget, RoleEdit, RoleOptions, RolePermission, Snowflake, ThreadEdit, ThreadOptions,
} from "../types.ts";
import { Permissions, displayName, isSnowflake, snowflakeTime, type RawMessage } from "./api.ts";
import { attachmentsOf } from "./messages.ts";

/** An error the bot sees (a refused action, not an infrastructure failure). */
export class HostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostError";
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
  /** Threads and channels a bot makes per minute, on top of its Discord actions' rate. */
  createsPerMinute: 10,
  fetch: { default: 50, max: 100 },
  /** Moderation and role actions a bot takes per minute (bans, kicks, timeouts, roles given, roles made, overwrites). */
  moderationPerMinute: 30,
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

export type Capability = "channels" | "history" | "moderation" | "roles" | "messages" | "manageChannels";

/**
 * Refuse a call the manifest doesn't declare: the owner approves `channels`, `history`, `moderation`, `roles`,
 * `messages` and `manageChannels` when publishing. With several, any one of them will do.
 */
export function requireCapability(capabilities: Partial<Record<Capability, boolean>>, capability: Capability | Capability[], call: string): void {
  const any = Array.isArray(capability) ? capability : [capability];
  if (any.some(name => capabilities[name])) return;
  throw new HostError(`ctx.discord.${call} needs ${any.map(name => `\`${name}: true\``).join(" or ")} in the bot's manifest (publish it again after adding it)`);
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
  };
}

/** A new channel's own permissions for a member or a role, checked, with their bits. */
export type ChannelOverwrite = PermissionTarget & { permissions: ChannelPermissions; allow: bigint; deny: bigint };

export function checkChannelOptions(value: unknown): Omit<ChannelOptions, "permissions"> & { private: boolean; members: Snowflake[]; roles: Snowflake[]; permissions: ChannelOverwrite[] } {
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
  return {
    name: text(given.name, "name", MANAGE_LIMITS.name), private: flag(given.private, "private") ?? true, members, roles, permissions,
    ...(guild ? { guild } : {}), ...(category ? { category } : {}), ...(topic ? { topic } : {}),
  };
}

export function checkThreadEdit(value: unknown): ThreadEdit {
  const given = record(value, "edit");
  const archived = flag(given.archived, "archived"), locked = flag(given.locked, "locked");
  const name = given.name === undefined || given.name === null ? undefined : text(given.name, "name", MANAGE_LIMITS.name);
  if (archived === undefined && locked === undefined && name === undefined) throw new HostError("editThread takes name, archived or locked");
  return { ...(name !== undefined ? { name } : {}), ...(archived !== undefined ? { archived } : {}), ...(locked !== undefined ? { locked } : {}) };
}

export function checkFetch(value: unknown): Required<Pick<FetchOptions, "limit">> & FetchOptions {
  const given = value === undefined || value === null ? {} : record(value, "options");
  const limit = given.limit ?? MANAGE_LIMITS.fetch.default;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MANAGE_LIMITS.fetch.max) throw new HostError(`limit must be 1-${MANAGE_LIMITS.fetch.max}`);
  const before = optionalSnowflake(given.before, "before"), after = optionalSnowflake(given.after, "after");
  if (before && after) throw new HostError("fetchMessages takes before or after, not both");
  return { limit, ...(before ? { before } : {}), ...(after ? { after } : {}) };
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

export function checkRoleEdit(value: RoleEdit | unknown): RoleBody {
  const body = roleFields(record(value, "edit"), false);
  if (!Object.keys(body).length) throw new HostError("editRole takes name, color, hoist, mentionable or permissions");
  return body;
}

/** A role from Discord's REST API as `listRoles` gives it. */
export const guildRole = (raw: { id: Snowflake; name: string; color?: number; position?: number; hoist?: boolean; mentionable?: boolean; managed?: boolean }): GuildRole => ({
  id: raw.id, name: raw.name, color: raw.color ?? 0, position: raw.position ?? 0, hoist: raw.hoist === true, mentionable: raw.mentionable === true, managed: raw.managed === true,
});

/** A member from Discord's REST API as `fetchMember` gives it. */
export function guildMember(raw: {
  user: { id: Snowflake; username: string; global_name?: string | null; bot?: boolean }; nick?: string | null; roles?: Snowflake[]; joined_at?: string; communication_disabled_until?: string | null;
}): GuildMember {
  const joined = raw.joined_at ? Date.parse(raw.joined_at) : NaN;
  const until = raw.communication_disabled_until ? Date.parse(raw.communication_disabled_until) : NaN;
  return {
    id: raw.user.id, name: raw.nick || raw.user.global_name || raw.user.username, bot: raw.user.bot === true, roles: raw.roles ?? [],
    joinedAt: Number.isFinite(joined) ? joined : 0, ...(Number.isFinite(until) && until > Date.now() ? { timedOutUntil: until } : {}),
  };
}

/** A message from Discord's REST API as `fetchMessages` gives it. */
export function fetchedMessage(raw: RawMessage & { timestamp?: string; edited_timestamp?: string | null }): FetchedMessage {
  const attachments = attachmentsOf(raw);
  const at = raw.timestamp ? Date.parse(raw.timestamp) : NaN;
  const edited = raw.edited_timestamp ? Date.parse(raw.edited_timestamp) : NaN;
  const replyTo = raw.message_reference?.message_id;
  return {
    id: raw.id, content: raw.content ?? "", author: { id: raw.author.id, name: displayName(raw.author, raw.member), bot: raw.author.bot === true },
    at: Number.isFinite(at) ? at : 0, ...(Number.isFinite(edited) ? { editedAt: edited } : {}), ...(replyTo ? { replyTo } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

/** Discord's channel names: lowercase, without spaces (as it makes them): to match a channel's name to the one asked for. */
export const channelName = (name: string) => name.trim().toLowerCase().replace(/\s+/g, "-");
