/**
 * Threads, channels and history for bots (ctx.discord.createThread and the rest): their arguments checked, as both the
 * live host (host.ts) and a preview's (src/app/preview.ts) take them, the manifest capabilities they need, and the
 * shapes Discord takes and gives back. Which channels a bot may touch is the live host's to decide.
 */

import type { ChannelOptions, FetchOptions, FetchedMessage, Snowflake, ThreadEdit, ThreadOptions } from "../types.ts";
import { Permissions, displayName, isSnowflake, type RawMessage } from "./api.ts";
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
export function notAddedMessage(channel: Snowflake, name: string | null): string {
  const shown = name?.replace(/\s+/g, " ").slice(0, 100);
  return `this bot isn't added to channel ${channel}${shown ? ` (#${shown})` : ""}: it can only use the channels it is added to ` +
    "(and the ones it made, and the event's own). Add it to that channel, or post in one of its own";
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
  /** Members and roles let into a new channel. */
  channelMembers: 25,
  /** Channels a bot has made and not deleted, per server. */
  liveChannels: 50,
  /** Threads and channels a bot makes per minute, on top of its Discord actions' rate. */
  createsPerMinute: 10,
  fetch: { default: 50, max: 100 },
});

const ARCHIVE_MINUTES = [60, 1440, 4320, 10080] as const;

/** What a new channel's `members` and `roles` may do there: see it, post, and read back. */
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
