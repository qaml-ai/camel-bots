/**
 * MESSAGE_CREATE → the `MessageEvent`s of the bots that should see it. All bots share one Discord user, so a guild
 * message reaches:
 * - every bot bound to its channel (a thread counts as its parent channel, see threads.ts);
 * - a bot it addresses: its prefix or its name at the start (`m!roll`, `mochi, roll a die`, `Mochi roll`, also after an
 *   @mention), or a reply to a message that bot sent;
 * - for a bare @mention of the shared app user, the channel's only bound bot, or else the guild's only bot.
 * A DM goes to the bot whose message it replies to, or else the bot the user last used a command or component of
 * (`BotDirectory.dmBot`); one that goes to camel-builder (`dmTarget`) is no bot's. Messages by bots and webhooks are
 * ignored, so bots can't loop each other.
 *
 * Who a message is for is decided as above whatever their code; then a bot whose released code has no message handler
 * (`hearsMessages`) gets no event, so a channel's chat costs a bot of slash commands nothing: no inbox row, no run, no
 * Activity row. A DM's bot is checked when it runs instead (src/app/dispatcher.ts), as its handlers aren't at hand here.
 */

import type { Attachment, HandlerName, MessageEvent, Snowflake } from "../types.ts";
import { displayName, snowflakeTime, type RawMessage } from "./api.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";
import type { DiscordRest } from "./rest.ts";
import type { ThreadMap } from "./threads.ts";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A message's text as names are matched in it: NFC, after any leading @mentions. */
const textOf = (content: string) => content.normalize("NFC").replace(/^\s*(<@!?\d+>\s*)*/, "");
const prefixed = (bot: BotProfile, text: string) => !!bot.prefix && text.toLowerCase().startsWith(bot.prefix.toLowerCase());
/** After a name: a comma or a colon (as in Latin, CJK or Arabic text), or nothing else. */
const SEPARATED = "\\s*([,:\u3001\uFF0C\uFF1A\u060C]|$)";
/** The handle a bot under its own app gets from an app name with nothing Latin in it ("ナビ"): no one's name. */
const FALLBACK_HANDLE = "bot";

/**
 * Whether a message to the shared app starts with a bot's prefix or name (after any leading @mentions), whatever its
 * case: the name as a word of its own ("mochi roll", "mochi, roll", not "mochiko"). Compared as NFC.
 */
export function addresses(bot: BotProfile, content: string): boolean {
  const text = textOf(content);
  return prefixed(bot, text) || new RegExp(`^${escape(bot.name)}($|[^\\p{L}\\p{N}\\p{M}_-])`, "iu").test(text);
}

/**
 * Whether a message to a bring-your-own app addresses its bot by prefix or by name: its handle, or the app's name on
 * Discord (`appName`) as people type it, whatever the case, followed by a comma, a colon or nothing else ("Dicey Bot,
 * roll", "dicey-bot: roll", "Pebble"). The separator keeps a common word ("The", "Pebble") from catching ordinary
 * messages ("the cat sat", "pebble is cute"); the fallback handle `bot` is never a name. Compared as NFC.
 */
export function addressesOwnBot(bot: BotProfile, content: string, appName?: string): boolean {
  const text = textOf(content);
  if (prefixed(bot, text)) return true;
  const names = [bot.name === FALLBACK_HANDLE ? "" : bot.name, appName?.normalize("NFC").trim() ?? ""].filter(Boolean);
  return names.some(name => new RegExp(`^${escape(name)}${SEPARATED}`, "iu").test(text));
}

/**
 * Whether a bot's released code answers messages: its handlers have `message`, or they aren't known (a version made
 * before they were kept), when it gets every message it would have before.
 */
export const hearsMessages = (bot: { handlers?: HandlerName[] }) => !bot.handlers || bot.handlers.includes("message");

const IS_VOICE_MESSAGE = 1 << 13;

/** A message's attachments as bots see them, a voice message's with its length. */
export function attachmentsOf(message: Pick<RawMessage, "flags" | "attachments">): Attachment[] {
  const voice = ((message.flags ?? 0) & IS_VOICE_MESSAGE) !== 0;
  return (message.attachments ?? []).map((file): Attachment => ({
    id: file.id, name: file.filename, url: file.url, contentType: file.content_type ?? null, size: file.size,
    ...(voice && typeof file.duration_secs === "number" ? { voice: { seconds: file.duration_secs } } : {}),
  }));
}

/** The event's `message`. */
function messageOf(message: RawMessage, mentionsBot: boolean, replyTo: Snowflake | undefined): MessageEvent["message"] {
  const attachments = attachmentsOf(message);
  return { id: message.id, content: message.content, mentionsBot, ...(replyTo ? { replyTo } : {}), ...(attachments.length ? { attachments } : {}) };
}

/**
 * What stands for camel-builder where a bot's id would (src/app/builder-dm.ts): the sender recorded for its messages
 * in DMs, and a user's DM target once `/camel create` points their DMs at it. No bot's id starts with `@`.
 */
export const BUILDER = "@builder";

/**
 * Who a DM to the shared app is for: the bot (or camel-builder) whose message it replies to; else the user's DM target,
 * the bot they last used a command or component of, or camel-builder once `/camel create` made it theirs; else
 * camel-builder.
 */
export async function dmTarget(directory: BotDirectory, message: RawMessage): Promise<string> {
  const replyTo = message.message_reference?.message_id;
  const replied = replyTo ? await directory.sentBy(message.message_reference?.channel_id ?? message.channel_id, replyTo) : null;
  return replied ?? (await directory.dmBot(message.author.id)) ?? BUILDER;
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
    message: messageOf(message, mentionsBot, replyTo),
  });

  if (!message.guild_id) {
    const bot = repliedBot ?? (await directory.dmBot(message.author.id));
    return bot && bot !== BUILDER ? [event(bot, true)] : [];
  }

  const bots = await directory.guildBots(message.guild_id);
  // Every bot counts for who is bound or alone (a mention's bot), but only one that answers messages gets an event.
  if (!bots.some(hearsMessages)) return [];
  const appMentioned =
    (message.mentions ?? []).some((u) => u.id === appUserId) || message.content.includes(`<@${appUserId}>`) || message.content.includes(`<@!${appUserId}>`);
  // A message in a thread is in its parent channel too; only look the parent up when a binding could depend on it.
  const direct = bots.some((b) => b.channels.includes(message.channel_id));
  const parent = !direct && threads && bots.some((b) => b.channels.length) ? await threads.parentOf(message.channel_id) : null;
  const where = (channels: Snowflake[]) => channels.includes(message.channel_id) || (parent !== null && channels.includes(parent));
  const inChannel = bots.filter((b) => where(b.channels));
  const events: MessageEvent[] = [];
  for (const guildBot of bots) {
    const { bot, channels } = guildBot;
    const addressed = repliedBot === bot.id || addresses(bot, message.content);
    const bound = where(channels);
    const mentioned = appMentioned && ((inChannel.length === 1 && bound) || (inChannel.length === 0 && bots.length === 1));
    if ((addressed || bound || mentioned) && hearsMessages(guildBot)) events.push(event(bot.id, addressed || mentioned));
  }
  return events;
}

/**
 * MESSAGE_CREATE on a bring-your-own app's gateway → its one bot's event. The app has its own Discord user, so the bot
 * sees every message in its bound channels (and their threads), messages that @mention it, reply to it or address it
 * by prefix or by name (its handle, or `appName`, the app's on Discord, followed by a comma, a colon or nothing:
 * `addressesOwnBot`), and every DM to it. `rest` is the app's, for looking a thread's parent up.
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
    message: messageOf(message, mentionsBot, replyTo),
  });
  if (!message.guild_id) return [event(true)];
  const mentioned =
    (message.mentions ?? []).some((u) => u.id === appUserId) || message.content.includes(`<@${appUserId}>`) || message.content.includes(`<@!${appUserId}>`);
  const replied = message.referenced_message?.author?.id === appUserId;
  const addressed = mentioned || replied || addressesOwnBot(bot, message.content, appName);
  if (addressed) return [event(true)];
  const channels = await directory.channels(bot.id, message.guild_id);
  if (!channels.length) return [];
  if (channels.includes(message.channel_id)) return [event(false)];
  const parent = threads ? await threads.parentOf(message.channel_id, rest ?? null) : null;
  return parent && channels.includes(parent) ? [event(false)] : [];
}
