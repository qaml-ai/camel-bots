/**
 * Reactions and members → the `ReactionEvent`s and `MemberEvent`s of the bots that should see them, for bots whose
 * released manifest asks (`reactions`, `members`):
 * - MESSAGE_REACTION_ADD and _REMOVE in a guild reach the bots bound to its channel (a thread counts as its parent
 *   channel), and the bot that sent the message reacted to. Reactions by bots and by the app itself are ignored, so
 *   bots can't loop each other (a bot's own ctx.discord.react never comes back to it).
 * - GUILD_MEMBER_ADD and _REMOVE reach the bots bound in that guild (the shared app's gateway asks for them only while
 *   Discord lets it have the Server Members intent: sharedIntents in apps.ts).
 * On a bring-your-own app's gateway they reach its one bot, the same way.
 */

import type { BotManifest, MemberEvent, ReactionEvent, Snowflake } from "../types.ts";
import { displayName, type RawMember, type RawUser } from "./api.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";
import type { DiscordRest } from "./rest.ts";
import type { ThreadMap } from "./threads.ts";

/** MESSAGE_REACTION_ADD / _REMOVE's data, as far as this reads it (an add has `member` and `message_author_id`). */
export interface RawReaction {
  user_id: Snowflake;
  channel_id: Snowflake;
  message_id: Snowflake;
  guild_id?: Snowflake;
  member?: RawMember & { user?: RawUser };
  message_author_id?: Snowflake;
  emoji: { id: Snowflake | null; name: string | null; animated?: boolean };
}

/** GUILD_MEMBER_ADD / _REMOVE's data, as far as this reads it. */
export interface RawMemberEvent extends RawMember {
  guild_id: Snowflake;
  user: RawUser;
  joined_at?: string;
}

export const REACTION_TYPES = { MESSAGE_REACTION_ADD: "add", MESSAGE_REACTION_REMOVE: "remove" } as const;
export const MEMBER_TYPES = { GUILD_MEMBER_ADD: "join", GUILD_MEMBER_REMOVE: "leave" } as const;

/** An emoji as bots write it for ctx.discord.react: Unicode as it is, a custom one as `<:name:id>` (`<a:…>` animated). */
export function emojiText(emoji: RawReaction["emoji"]): string {
  if (!emoji.id) return emoji.name ?? "";
  return `<${emoji.animated ? "a" : ""}:${emoji.name ?? "emoji"}:${emoji.id}>`;
}

function reactionEvent(bot: string, action: ReactionEvent["action"], raw: RawReaction): ReactionEvent {
  const user = raw.member?.user;
  return {
    kind: "reaction", bot, action, guild: raw.guild_id ?? null, channel: raw.channel_id,
    // A removal doesn't say who by name.
    user: { id: raw.user_id, name: user ? displayName(user, raw.member) : "" },
    at: Date.now(), emoji: emojiText(raw.emoji),
    message: { id: raw.message_id, ...(raw.message_author_id ? { author: raw.message_author_id } : {}) },
  };
}

function memberEvent(bot: string, action: MemberEvent["action"], raw: RawMemberEvent): MemberEvent {
  const joined = raw.joined_at ? Date.parse(raw.joined_at) : NaN;
  return {
    kind: "member", bot, action, guild: raw.guild_id, channel: null, user: { id: raw.user.id, name: displayName(raw.user, raw) }, at: Date.now(),
    member: { bot: raw.user.bot === true, ...(Number.isFinite(joined) ? { joinedAt: joined } : {}) },
  };
}

/** Whether a reaction is a person's: not the app's own (a bot's react), nor another bot's. */
const byPerson = (raw: RawReaction, appUserId: Snowflake) => raw.user_id !== appUserId && raw.member?.user?.bot !== true;

export async function routeReaction(directory: BotDirectory, appUserId: Snowflake, action: ReactionEvent["action"], raw: RawReaction, threads?: ThreadMap): Promise<ReactionEvent[]> {
  if (!raw.guild_id || !byPerson(raw, appUserId)) return [];
  const bots = (await directory.guildBots(raw.guild_id)).filter((b) => b.manifest?.reactions === true);
  if (!bots.length) return [];
  const direct = bots.some((b) => b.channels.includes(raw.channel_id));
  const parent = !direct && threads ? await threads.parentOf(raw.channel_id) : null;
  const bound = bots.filter((b) => b.channels.includes(raw.channel_id) || (parent !== null && b.channels.includes(parent)));
  // The bot that sent the message hears its reactions wherever it is (a role menu in a channel it made). An add says
  // who wrote the message: only the app's own messages are any bot's.
  const ask = bound.length < bots.length && (raw.message_author_id === undefined || raw.message_author_id === appUserId);
  const author = ask ? await directory.sentBy(raw.channel_id, raw.message_id) : null;
  return bots.filter((b) => bound.includes(b) || b.bot.id === author).map((b) => reactionEvent(b.bot.id, action, raw));
}

export async function routeMember(directory: BotDirectory, appUserId: Snowflake, action: MemberEvent["action"], raw: RawMemberEvent): Promise<MemberEvent[]> {
  if (!raw.guild_id || !raw.user || raw.user.id === appUserId) return [];
  const bots = (await directory.guildBots(raw.guild_id)).filter((b) => b.manifest?.members === true);
  return bots.map((b) => memberEvent(b.bot.id, action, raw));
}

/** A bring-your-own app's bot: its manifest, when it is bound in `guild`. */
async function appBotIn(directory: BotDirectory, bot: BotProfile, guild: Snowflake): Promise<BotManifest | null> {
  if (!(await directory.channels(bot.id, guild)).length) return null;
  return directory.manifest(bot.id);
}

/**
 * A reaction on a bring-your-own app's gateway → its bot's event: in its bound channels (and their threads), and on
 * its own messages anywhere. `rest` is the app's, for looking a thread's parent up.
 */
export async function routeAppReaction(directory: BotDirectory, bot: BotProfile, appUserId: Snowflake, action: ReactionEvent["action"], raw: RawReaction, threads?: ThreadMap, rest?: DiscordRest): Promise<ReactionEvent[]> {
  if (!raw.guild_id || !byPerson(raw, appUserId)) return [];
  const manifest = await appBotIn(directory, bot, raw.guild_id);
  if (manifest?.reactions !== true) return [];
  const own = raw.message_author_id !== undefined ? raw.message_author_id === appUserId : (await directory.sentBy(raw.channel_id, raw.message_id)) === bot.id;
  if (own) return [reactionEvent(bot.id, action, raw)];
  const channels = await directory.channels(bot.id, raw.guild_id);
  if (channels.includes(raw.channel_id)) return [reactionEvent(bot.id, action, raw)];
  const parent = threads ? await threads.parentOf(raw.channel_id, rest ?? null) : null;
  return parent && channels.includes(parent) ? [reactionEvent(bot.id, action, raw)] : [];
}

export async function routeAppMember(directory: BotDirectory, bot: BotProfile, appUserId: Snowflake, action: MemberEvent["action"], raw: RawMemberEvent): Promise<MemberEvent[]> {
  if (!raw.guild_id || !raw.user || raw.user.id === appUserId) return [];
  const manifest = await appBotIn(directory, bot, raw.guild_id);
  return manifest?.members === true ? [memberEvent(bot.id, action, raw)] : [];
}
