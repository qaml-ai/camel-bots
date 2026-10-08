/**
 * MESSAGE_CREATE → the `MessageEvent`s of the bots that should see it. All bots share one Discord user, so a guild
 * message reaches:
 * - every bot bound to its channel;
 * - a bot it addresses: its prefix at the start (`m!roll`), its name as a word (`mochi, roll a die`), or a reply to a
 *   message that bot sent;
 * - for a bare @mention of the shared app user, the channel's only bound bot, or else the guild's only bot.
 * A DM goes to the bot the user last used a command or component of (`BotDirectory.dmBot`), or the bot whose message it
 * replies to. Messages by bots and webhooks are ignored, so bots can't loop each other.
 */

import type { MessageEvent, Snowflake } from "../types.ts";
import { displayName, snowflakeTime, type RawMessage } from "./api.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function addresses(bot: BotProfile, content: string): boolean {
  if (bot.prefix && content.toLowerCase().startsWith(bot.prefix.toLowerCase())) return true;
  return new RegExp(`(^|[^a-z0-9_-])${escape(bot.name)}($|[^a-z0-9_-])`, "i").test(content);
}

export async function routeMessage(directory: BotDirectory, appUserId: Snowflake, message: RawMessage): Promise<MessageEvent[]> {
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
  const inChannel = bots.filter((b) => b.channels.includes(message.channel_id));
  const events: MessageEvent[] = [];
  for (const { bot, channels } of bots) {
    const addressed = repliedBot === bot.id || addresses(bot, message.content);
    const bound = channels.includes(message.channel_id);
    const mentioned = appMentioned && ((inChannel.length === 1 && bound) || (inChannel.length === 0 && bots.length === 1));
    if (addressed || bound || mentioned) events.push(event(bot.id, addressed || mentioned));
  }
  return events;
}
