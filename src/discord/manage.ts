/**
 * Threads, channels and history for bots (ctx.discord.createThread and the rest): their arguments checked, as both the
 * live host (host.ts) and a preview's (src/app/preview.ts) take them, the manifest capabilities they need, and the
 * shapes Discord takes and gives back. Which channels a bot may touch is the live host's to decide.
 */

import type { ChannelOptions, ChannelPermission, ChannelPermissions, FetchOptions, FetchedMessage, PermissionTarget, Snowflake, ThreadEdit, ThreadOptions } from "../types.ts";
import { Permissions, displayName, isSnowflake, type RawMessage } from "./api.ts";
import { attachmentsOf } from "./messages.ts";

/** An error the bot sees (a refused action, not an infrastructure failure). */
export class HostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostError";
  }
}

export const MANAGE_LIMITS = Object.freeze({
  /** A name: a thread's or a channel's. */
  name: 100,
  topic: 1024,
  /** Members added with a new thread. */
  threadMembers: 10,
  /** Members and roles let into a new channel. */
  channelMembers: 25,
  /** Channels a bot has made and not deleted, per server. */
  liveChannels: 50,
  /** Threads and channels a bot makes per minute, on top of its Discord actions' rate. */
  createsPerMinute: 10,
  fetch: { default: 50, max: 100 },
});

const ARCHIVE_MINUTES = [60, 1440, 4320, 10080] as const;

export const PERMISSION_BITS: Readonly<Record<ChannelPermission, bigint>> = Object.freeze({
  view: Permissions.VIEW_CHANNEL,
  send: Permissions.SEND_MESSAGES,
  history: Permissions.READ_MESSAGE_HISTORY,
  react: Permissions.ADD_REACTIONS,
  attach: Permissions.ATTACH_FILES,
  embed: Permissions.EMBED_LINKS,
});

/** What a member of a channel a bot made may do there (addMember, `members`): see it, post, and read back. */
export const MEMBER_ALLOW = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.READ_MESSAGE_HISTORY;
/** What the app lets itself do in a private channel it makes: its basic permissions, which it has in the server. */
export const SELF_ALLOW = MEMBER_ALLOW | Permissions.SEND_MESSAGES_IN_THREADS | Permissions.EMBED_LINKS | Permissions.ADD_REACTIONS;

export type Capability = "channels" | "history";

/** Refuse a call the manifest doesn't declare: the owner approves `channels` and `history` when publishing. */
export function requireCapability(capabilities: Partial<Record<Capability, boolean>>, capability: Capability, call: string): void {
  if (capabilities[capability]) return;
  throw new HostError(`ctx.discord.${call} needs \`${capability}: true\` in the bot's manifest (publish it again after adding it)`);
}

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

export function checkChannelOptions(value: unknown): ChannelOptions & { private: boolean; members: Snowflake[]; roles: Snowflake[] } {
  const given = record(value, "options");
  const members = ids(given.members, "members", MANAGE_LIMITS.channelMembers);
  const roles = ids(given.roles, "roles", MANAGE_LIMITS.channelMembers);
  if (members.length + roles.length > MANAGE_LIMITS.channelMembers) throw new HostError(`members and roles take ${MANAGE_LIMITS.channelMembers} at most together`);
  const guild = optionalSnowflake(given.guild, "guild"), category = optionalSnowflake(given.category, "category");
  const topic = given.topic === undefined || given.topic === null ? undefined : text(given.topic, "topic", MANAGE_LIMITS.topic);
  return {
    name: text(given.name, "name", MANAGE_LIMITS.name), private: flag(given.private, "private") ?? true, members, roles,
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

export function checkTarget(value: unknown): PermissionTarget {
  const given = record(value, "target");
  if ("user" in given && "role" in given) throw new HostError("target is { user } or { role }, not both");
  if (given.user !== undefined) return { user: snowflake(given.user, "target.user") };
  if (given.role !== undefined) return { role: snowflake(given.role, "target.role") };
  throw new HostError("target must be { user: id } or { role: id }");
}

const permissionList = (value: unknown, name: string): ChannelPermission[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(entry => typeof entry === "string" && entry in PERMISSION_BITS)) {
    throw new HostError(`${name} must be a list of ${Object.keys(PERMISSION_BITS).join(", ")}`);
  }
  return [...new Set(value as ChannelPermission[])];
};

/** An overwrite's permissions (null removes it), and its bits as Discord takes them. */
export function checkPermissions(value: unknown): { permissions: ChannelPermissions; allow: bigint; deny: bigint } | null {
  if (value === null || value === undefined) return null;
  const given = record(value, "permissions");
  const allow = permissionList(given.allow, "allow"), deny = permissionList(given.deny, "deny");
  if (allow.some(entry => deny.includes(entry))) throw new HostError("a permission can't be both allowed and denied");
  const bits = (list: ChannelPermission[]) => list.reduce((sum, entry) => sum | PERMISSION_BITS[entry], 0n);
  return { permissions: { allow, deny }, allow: bits(allow), deny: bits(deny) };
}

export function checkFetch(value: unknown): Required<Pick<FetchOptions, "limit">> & FetchOptions {
  const given = value === undefined || value === null ? {} : record(value, "options");
  const limit = given.limit ?? MANAGE_LIMITS.fetch.default;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MANAGE_LIMITS.fetch.max) throw new HostError(`limit must be 1-${MANAGE_LIMITS.fetch.max}`);
  const before = optionalSnowflake(given.before, "before"), after = optionalSnowflake(given.after, "after");
  if (before && after) throw new HostError("fetchMessages takes before or after, not both");
  return { limit, ...(before ? { before } : {}), ...(after ? { after } : {}) };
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
