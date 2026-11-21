/**
 * Reactions and members → the `ReactionEvent`s and `MemberEvent`s of the bots that should see them, for bots whose
 * released manifest asks (`reactions`, `members`):
 * - MESSAGE_REACTION_ADD and _REMOVE in a guild reach the bots bound to its channel (a thread counts as its parent
 *   channel). They also reach the bot that sent the message when the author is the app or Discord omitted the author.
 *   Reactions by bots and by the app itself are ignored, so
 *   bots can't loop each other (a bot's own ctx.discord.react never comes back to it).
 * - GUILD_MEMBER_ADD and _REMOVE reach the bots bound in that guild (the shared app's gateway asks for them only while
 *   Discord lets it have the Server Members intent, as for Message Content: sharedIntents in apps.ts).
 * - MESSAGE_UPDATE, MESSAGE_DELETE and _DELETE_BULK (GUILD_MESSAGES, which every gateway has) reach the bots bound to
 *   its channel with `edits`, as `MessageEditedEvent`s and `MessageDeletedEvent`s. Nothing keeps messages, so an edit
 *   carries its new text only and a delete its ids only. Edits by bots and webhooks are ignored (no loops), as are
 *   updates that aren't edits (an embed unfolding, a pin): only an update edited in the last EDIT_FRESH_MS counts.
 * On a bring-your-own app's gateway they reach its one bot, the same way.
 */

import type { BotManifest, MemberEvent, MessageDeletedEvent, MessageEditedEvent, ReactionEvent, Snowflake } from "../types.ts";
import { person, type RawMember, type RawMessage, type RawUser } from "./api.ts";
import { hears, type BotDirectory, type BotProfile } from "./directory.ts";
import { attachmentsOf, embedsOf } from "./messages.ts";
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

/** MESSAGE_UPDATE's data (the whole message since 2024), and MESSAGE_DELETE's and _DELETE_BULK's. */
export interface RawMessageUpdate extends Partial<RawMessage> { id: Snowflake; channel_id: Snowflake; edited_timestamp?: string | null }
export interface RawMessageDelete { id?: Snowflake; ids?: Snowflake[]; channel_id: Snowflake; guild_id?: Snowflake }

export const MESSAGE_CHANGE_TYPES = { MESSAGE_UPDATE: "edited", MESSAGE_DELETE: "deleted", MESSAGE_DELETE_BULK: "deleted" } as const;

/** How recently an update's message must have been edited to be an edit (and not an embed unfolding, or a pin). */
export const EDIT_FRESH_MS = 5 * 60_000;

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
    user: user ? person(user, raw.member, raw.guild_id) : { id: raw.user_id, name: "" },
    at: Date.now(), emoji: emojiText(raw.emoji),
    message: { id: raw.message_id, ...(raw.message_author_id ? { author: raw.message_author_id } : {}) },
  };
}

function memberEvent(bot: string, action: MemberEvent["action"], raw: RawMemberEvent): MemberEvent {
  const joined = raw.joined_at ? Date.parse(raw.joined_at) : NaN;
  return {
    kind: "member", bot, action, guild: raw.guild_id, channel: null, user: person(raw.user, raw, raw.guild_id), at: Date.now(),
    member: { bot: raw.user.bot === true, ...(Number.isFinite(joined) ? { joinedAt: joined } : {}) },
  };
}

/**
 * A message change → the event for one bot, or null when no bot hears it: an update that is a person's fresh edit, or
 * a delete (one message, or a bulk delete's).
 */
function changeEvent(bot: string, type: keyof typeof MESSAGE_CHANGE_TYPES, raw: RawMessageUpdate | RawMessageDelete, appUserId: Snowflake, now = Date.now()): MessageEditedEvent | MessageDeletedEvent | null {
  if (!raw.guild_id) return null;
  if (type === "MESSAGE_UPDATE") {
    const message = raw as RawMessageUpdate;
    const edited = message.edited_timestamp ? Date.parse(message.edited_timestamp) : NaN;
    if (!message.author || message.author.bot || message.webhook_id || message.author.id === appUserId || !(Math.abs(now - edited) <= EDIT_FRESH_MS)) return null;
    const attachments = attachmentsOf(message);
    const embeds = embedsOf(message);
    return {
      kind: "messageEdited", bot, guild: raw.guild_id, channel: raw.channel_id, user: person(message.author, message.member, raw.guild_id), at: now,
      message: { id: message.id, content: message.content ?? "", editedAt: edited, ...(attachments.length ? { attachments } : {}), ...(embeds.length ? { embeds } : {}) },
    };
  }
  const deleted = raw as RawMessageDelete;
  const messages = deleted.ids ?? (deleted.id ? [deleted.id] : []);
  return messages.length ? { kind: "messageDeleted", bot, guild: raw.guild_id, channel: raw.channel_id, user: null, at: now, messages } : null;
}

/** Whether a reaction is a person's: not the app's own (a bot's react), nor another bot's. */
const byPerson = (raw: RawReaction, appUserId: Snowflake) => raw.user_id !== appUserId && raw.member?.user?.bot !== true;

export async function routeReaction(directory: BotDirectory, appUserId: Snowflake, action: ReactionEvent["action"], raw: RawReaction, threads?: ThreadMap): Promise<ReactionEvent[]> {
  if (!raw.guild_id || !byPerson(raw, appUserId)) return [];
  // Not one in every channel by the install (GuildBot.auto): not even on its own messages, until its owner picks channels.
  const bots = (await directory.guildBots(raw.guild_id)).filter((b) => b.manifest?.reactions === true && !b.auto);
  if (!bots.length) return [];
  const direct = bots.some((b) => b.channels.includes(raw.channel_id));
  const parent = !direct && threads && bots.some((b) => b.channels.length) ? await threads.parentOf(raw.channel_id) : null;
  const bound = bots.filter((b) => hears(b, raw.channel_id, parent));
  // Discord supplies the author on adds. Only the shared user (or an unknown author) needs a bot lookup.
  const ask = (raw.message_author_id === undefined || raw.message_author_id === appUserId) &&
    (action === "add" || bound.length < bots.length);
  const author = ask ? await directory.sentBy(raw.channel_id, raw.message_id) : null;
  return bots.filter((b) => bound.includes(b) || b.bot.id === author).map(({ bot }) => ({
    ...reactionEvent(bot.id, action, raw), ...(action === "add" && author === bot.id ? { dmChoice: true as const } : {}),
  }));
}

export async function routeMember(directory: BotDirectory, appUserId: Snowflake, action: MemberEvent["action"], raw: RawMemberEvent): Promise<MemberEvent[]> {
  if (!raw.guild_id || !raw.user || raw.user.id === appUserId) return [];
  const bots = (await directory.guildBots(raw.guild_id)).filter((b) => b.manifest?.members === true);
  return bots.map((b) => memberEvent(b.bot.id, action, raw));
}

export async function routeMessageChange(directory: BotDirectory, appUserId: Snowflake, type: keyof typeof MESSAGE_CHANGE_TYPES, raw: RawMessageUpdate | RawMessageDelete, threads?: ThreadMap): Promise<Array<MessageEditedEvent | MessageDeletedEvent>> {
  if (!raw.guild_id || !changeEvent("", type, raw, appUserId)) return [];
  const bots = (await directory.guildBots(raw.guild_id)).filter((b) => b.manifest?.edits === true);
  if (!bots.length) return [];
  const direct = bots.some((b) => b.channels.includes(raw.channel_id));
  const parent = !direct && threads && bots.some((b) => b.channels.length) ? await threads.parentOf(raw.channel_id) : null;
  return bots.filter((b) => hears(b, raw.channel_id, parent))
    .map((b) => changeEvent(b.bot.id, type, raw, appUserId)!);
}

/** A bring-your-own app's bot: its manifest, when it is bound in `guild`. */
async function appBotIn(directory: BotDirectory, bot: BotProfile, guild: Snowflake): Promise<BotManifest | null> {
  const binding = await directory.binding(bot.id, guild);
  if (!binding || (!binding.all && !binding.channels.length)) return null;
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
  const binding = await directory.binding(bot.id, raw.guild_id);
  if (binding?.auto) return [];
  const own = raw.message_author_id !== undefined ? raw.message_author_id === appUserId : (await directory.sentBy(raw.channel_id, raw.message_id)) === bot.id;
  if (own) return [reactionEvent(bot.id, action, raw)];
  if (hears(binding, raw.channel_id)) return [reactionEvent(bot.id, action, raw)];
  const parent = threads ? await threads.parentOf(raw.channel_id, rest ?? null) : null;
  return hears(binding, raw.channel_id, parent) ? [reactionEvent(bot.id, action, raw)] : [];
}

export async function routeAppMember(directory: BotDirectory, bot: BotProfile, appUserId: Snowflake, action: MemberEvent["action"], raw: RawMemberEvent): Promise<MemberEvent[]> {
  if (!raw.guild_id || !raw.user || raw.user.id === appUserId) return [];
  const manifest = await appBotIn(directory, bot, raw.guild_id);
  return manifest?.members === true ? [memberEvent(bot.id, action, raw)] : [];
}

/** A message change on a bring-your-own app's gateway → its bot's event, in its bound channels (and their threads). */
export async function routeAppMessageChange(directory: BotDirectory, bot: BotProfile, appUserId: Snowflake, type: keyof typeof MESSAGE_CHANGE_TYPES, raw: RawMessageUpdate | RawMessageDelete, threads?: ThreadMap, rest?: DiscordRest): Promise<Array<MessageEditedEvent | MessageDeletedEvent>> {
  const event = raw.guild_id ? changeEvent(bot.id, type, raw, appUserId) : null;
  if (!event || (await appBotIn(directory, bot, raw.guild_id!))?.edits !== true) return [];
  const binding = await directory.binding(bot.id, raw.guild_id!);
  if (hears(binding, raw.channel_id)) return [event];
  const parent = threads ? await threads.parentOf(raw.channel_id, rest ?? null) : null;
  return hears(binding, raw.channel_id, parent) ? [event] : [];
}
