/**
 * MESSAGE_CREATE → the `MessageEvent`s of the bots that should see it. All bots share one Discord user, so a guild
 * message reaches:
 * - every bot bound to its channel (a thread counts as its parent channel, see threads.ts);
 * - a bot it addresses: its prefix or its name at the start (`m!roll`, `mochi, roll a die`, `Mochi roll`, also after an
 *   @mention), or a reply to a message that bot sent;
 * - for a bare @mention of the shared app user, the channel's only bound bot, or else the guild's only bot.
 * A DM goes to the bot the user last used a command or component of (`BotDirectory.dmBot`), or the bot whose message it
 * replies to. Messages by bots and webhooks are ignored, so bots can't loop each other.
 */

import type { MessageEvent, Snowflake } from "../types.ts";
import { displayName, snowflakeTime, type RawMessage } from "./api.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";
import type { DiscordRest } from "./rest.ts";
import type { ThreadMap } from "./threads.ts";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether a message starts with the bot's prefix or name (after any leading @mentions), whatever its case: the name
 * as a word of its own ("mochi roll", "mochi, roll", not "mochiko"). A bot under its own app also answers to the app's
 * name on Discord (`appName`) as people type it, followed by a comma, a colon or nothing else ("Dicey Bot, roll",
 * "Dicey Bot: roll"), so that a short or common one ("The") doesn't catch ordinary messages. Compared as NFC.
 */
export function addresses(bot: BotProfile, content: string, appName?: string): boolean {
  const text = content.normalize("NFC").replace(/^\s*(<@!?\d+>\s*)*/, "");
  if (bot.prefix && text.toLowerCase().startsWith(bot.prefix.toLowerCase())) return true;
  if (new RegExp(`^${escape(bot.name)}($|[^\\p{L}\\p{N}\\p{M}_-])`, "iu").test(text)) return true;
  const name = appName?.normalize("NFC").trim();
  return !!name && new RegExp(`^${escape(name)}\\s*([,:]|$)`, "iu").test(text);
}

export async function routeMessage(directory: BotDirectory, appUserId: Snowflake, message: RawMessage, threads?: ThreadMap): Promise<MessageEvent[]> {
  if (message.author.bot || message.webhook_id) return [];
  const replyTo = message.message_reference?.message_id;
  const repliedBot = replyTo ? await directory.sentBy(message.message_reference?.channel_id ?? message.channel_id, replyTo) : null;
  const event = (bot: string, mentionsBot: boolean): MessageEvent => ({
    kind: "message",
    bot,
    guild: message.guild_id ?? null,
    channel: message.channel_id,
    user: { id: message.author.id, name: displayName(message.author, message.member) },
    at: snowflakeTime(message.id),
    message: { id: message.id, content: message.content, mentionsBot, ...(replyTo ? { replyTo } : {}) },
  });

  if (!message.guild_id) {
    const bot = repliedBot ?? (await directory.dmBot(message.author.id));
    return bot ? [event(bot, true)] : [];
  }

  const bots = await directory.guildBots(message.guild_id);
  if (bots.length === 0) return [];
  const appMentioned =
    (message.mentions ?? []).some((u) => u.id === appUserId) || message.content.includes(`<@${appUserId}>`) || message.content.includes(`<@!${appUserId}>`);
  // A message in a thread is in its parent channel too; only look the parent up when a binding could depend on it.
  const direct = bots.some((b) => b.channels.includes(message.channel_id));
  const parent = !direct && threads && bots.some((b) => b.channels.length) ? await threads.parentOf(message.channel_id) : null;
  const where = (channels: Snowflake[]) => channels.includes(message.channel_id) || (parent !== null && channels.includes(parent));
  const inChannel = bots.filter((b) => where(b.channels));
  const events: MessageEvent[] = [];
  for (const { bot, channels } of bots) {
    const addressed = repliedBot === bot.id || addresses(bot, message.content);
    const bound = where(channels);
    const mentioned = appMentioned && ((inChannel.length === 1 && bound) || (inChannel.length === 0 && bots.length === 1));
    if (addressed || bound || mentioned) events.push(event(bot.id, addressed || mentioned));
  }
  return events;
}

/**
 * MESSAGE_CREATE on a bring-your-own app's gateway → its one bot's event. The app has its own Discord user, so the bot
 * sees every message in its bound channels (and their threads), messages that @mention it, reply to it or address it
 * by name (its own, or `appName`, the app's on Discord) or prefix, and every DM to it. `rest` is the app's, for looking
 * a thread's parent up.
 */
export async function routeAppMessage(
  directory: BotDirectory,
  bot: BotProfile,
  appUserId: Snowflake,
  message: RawMessage,
  threads?: ThreadMap,
  rest?: DiscordRest,
  appName?: string,
): Promise<MessageEvent[]> {
  if (message.author.bot || message.webhook_id) return [];
  const replyTo = message.message_reference?.message_id;
  const event = (mentionsBot: boolean): MessageEvent => ({
    kind: "message",
    bot: bot.id,
    guild: message.guild_id ?? null,
    channel: message.channel_id,
    user: { id: message.author.id, name: displayName(message.author, message.member) },
    at: snowflakeTime(message.id),
    message: { id: message.id, content: message.content, mentionsBot, ...(replyTo ? { replyTo } : {}) },
  });
  if (!message.guild_id) return [event(true)];
  const mentioned =
    (message.mentions ?? []).some((u) => u.id === appUserId) || message.content.includes(`<@${appUserId}>`) || message.content.includes(`<@!${appUserId}>`);
  const replied = message.referenced_message?.author?.id === appUserId;
  const addressed = mentioned || replied || addresses(bot, message.content, appName);
  if (addressed) return [event(true)];
  const channels = await directory.channels(bot.id, message.guild_id);
  if (!channels.length) return [];
  if (channels.includes(message.channel_id)) return [event(false)];
  const parent = threads ? await threads.parentOf(message.channel_id, rest ?? null) : null;
  return parent && channels.includes(parent) ? [event(false)] : [];
}
