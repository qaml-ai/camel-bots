/**
 * MESSAGE_CREATE → the `MessageEvent`s of the bots that should see it. All bots share one Discord user, so a guild
 * message reaches:
 * - every bot bound to its channel (a thread counts as its parent channel, see threads.ts), every bot that hears all
 *   the server's channels (ALL_CHANNELS: whichever channel or thread the app was sent it from, so never one it can't
 *   view, and voice channels' text chat too), and the bot that made the channel (createChannel, createThread: a
 *   ticket's), as its own, when no bot is bound there;
 * - a bot it addresses: its prefix or its name at the start (`m!roll`, `mochi, roll a die`, `Mochi roll`, also after an
 *   @mention), or a reply to a message that bot sent;
 * - for a bare @mention of the shared app user (no bot named, no reply), one bot (`mentionedBot`).
 * `mentionsBot` is true for the bot it addresses or a bare mention is for, and only for it: the others that see it (its
 * channel's) get `forOtherBot` instead, so several bots in one channel can each answer only what is theirs.
 * A DM goes to the bot whose message it replies to, or else the bot the user last used a command or component of
 * (`BotDirectory.dmBot`); one that goes to camel-builder (`dmTarget`) is no bot's. Messages by bots and webhooks reach
 * only bots whose manifest has `hearBots`, never their author, within hear-bots.ts's limits against loops; in DMs none.
 *
 * Who a message is for is decided as above whatever their code; then a bot whose released code has no message handler
 * (`hearsMessages`) gets no event, so a channel's chat costs a bot of slash commands nothing: no inbox row, no run, no
 * Activity row. A DM's bot is checked when it runs instead (src/app/dispatcher.ts), as its handlers aren't at hand here.
 */

import type { Attachment, HandlerName, MessageEvent, Snowflake } from "../types.ts";
import { person, snowflakeTime, type RawMessage } from "./api.ts";
import { hears, type BotDirectory, type BotProfile, type GuildBot } from "./directory.ts";
import { botAuthor, byBot, defaultBreaker, fromBotOf, hearsBots, type BotAuthor, type BotChatBreaker } from "./hear-bots.ts";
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
function messageOf(message: RawMessage, mentionsBot: boolean, replyTo: Snowflake | undefined, forOtherBot = false, author: BotAuthor | null = null): MessageEvent["message"] {
  const attachments = attachmentsOf(message);
  return {
    id: message.id, content: message.content, mentionsBot, ...(forOtherBot ? { forOtherBot: true as const } : {}),
    ...(replyTo ? { replyTo } : {}), ...(attachments.length ? { attachments } : {}), ...(author ? { fromBot: fromBotOf(author) } : {}),
  };
}

/**
 * How a bot's or webhook's message is routed (hear-bots.ts): `breaker` counts and pauses deliveries (the node's);
 * `camelUsers`, the Discord users that are camel's besides persona webhooks and own apps (the shared app's).
 */
export interface BotMessageOptions {
  breaker?: BotChatBreaker;
  camelUsers?: Snowflake[];
  /** How to wait for a camel message's sender to record it (tests' own). */
  wait?: (ms: number) => Promise<void>;
}

/** Of `events` for a bot's message, those the breaker lets through. */
function admitted(message: RawMessage, author: BotAuthor | null, events: MessageEvent[], breaker: BotChatBreaker): MessageEvent[] {
  if (!author || !events.length) return events;
  const allowed = new Set(breaker.admit(message.channel_id, author, events.map(event => event.bot)));
  return events.filter(event => allowed.has(event.bot));
}

/**
 * Who a bare @mention of the shared app in a guild is for (no bot named, no reply: all bots are one Discord user): of
 * the bots that answer messages, those bound to its channel, else all the guild's. One alone is it; of several, the last
 * to send a message in the channel (or a thread's parent), else the first added to the server.
 */
async function mentionedBot(directory: BotDirectory, guild: Snowflake, channels: Snowflake[], bots: GuildBot[], bound: (bot: GuildBot) => boolean): Promise<string | null> {
  const hearing = bots.filter(hearsMessages);
  const inChannel = hearing.filter(bound);
  const candidates = inChannel.length ? inChannel : hearing;
  if (candidates.length < 2) return candidates[0]?.bot.id ?? null;
  return directory.mentionedBot(guild, channels, candidates.map(({ bot }) => bot.id));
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
  return (await dmRoute(directory, message)).to;
}

/**
 * `dmTarget`, and why (the DM counts, src/discord/dm-counts.ts): `reply` to its message, the user's DM `target`, or
 * camel-builder by `default`.
 */
export async function dmRoute(directory: BotDirectory, message: RawMessage): Promise<{ to: string; via: "reply" | "target" | "default" }> {
  const replyTo = message.message_reference?.message_id;
  const replied = replyTo ? await directory.sentBy(message.message_reference?.channel_id ?? message.channel_id, replyTo) : null;
  if (replied) return { to: replied, via: "reply" };
  const target = await directory.dmBot(message.author.id);
  return target ? { to: target, via: "target" } : { to: BUILDER, via: "default" };
}

export async function routeMessage(directory: BotDirectory, appUserId: Snowflake, message: RawMessage, threads?: ThreadMap, options: BotMessageOptions = {}): Promise<MessageEvent[]> {
  const fromBot = byBot(message);
  // Bots don't DM each other's bots.
  if (fromBot && !message.guild_id) return [];
  const replyTo = message.message_reference?.message_id;
  const repliedBot = replyTo ? await directory.sentBy(message.message_reference?.channel_id ?? message.channel_id, replyTo) : null;
  let author: BotAuthor | null = null;
  const event = (bot: string, mentionsBot: boolean, forOtherBot = false): MessageEvent => ({
    kind: "message",
    bot,
    guild: message.guild_id ?? null,
    channel: message.channel_id,
    user: person(message.author, message.member, message.guild_id),
    at: snowflakeTime(message.id),
    message: messageOf(message, mentionsBot, replyTo, forOtherBot, author),
  });

  if (!message.guild_id) {
    const bot = repliedBot ?? (await directory.dmBot(message.author.id));
    return bot && bot !== BUILDER ? [event(bot, true)] : [];
  }

  // Not one in every channel by the install (GuildBot.auto, a voice bot): no messages there, addressed or not, until its
  // owner picks channels.
  const bots = (await directory.guildBots(message.guild_id)).filter((guildBot) => !guildBot.auto);
  if (!bots.some(hearsMessages)) return [];
  if (fromBot) {
    // Only when some bot here hears bots is its author looked up.
    if (!bots.some(guildBot => guildBot.manifest?.hearBots && hearsMessages(guildBot))) return [];
    const camelUsers = [appUserId, ...(options.camelUsers ?? [])];
    author = await botAuthor(directory, message, async () => camelUsers.includes(message.author.id) || (await directory.camelSender(message.webhook_id ?? message.author.id)), options.wait);
    if (!author) return [];
  }
  /** Whether a bot gets a message it would see: a person's always; a bot's when it hears bots and didn't write it. */
  const takes = (guildBot: GuildBot) => hearsMessages(guildBot) && (!author || (guildBot.bot.id !== author.camelBot && hearsBots(guildBot.manifest, author)));
  const appMentioned =
    (message.mentions ?? []).some((u) => u.id === appUserId) || message.content.includes(`<@${appUserId}>`) || message.content.includes(`<@!${appUserId}>`);
  // A message in a thread is in its parent channel too; only look the parent up when a binding could depend on it.
  const direct = bots.some((b) => b.channels.includes(message.channel_id));
  const parent = !direct && threads && bots.some((b) => b.channels.length) ? await threads.parentOf(message.channel_id) : null;
  const bound = (guildBot: GuildBot) => hears(guildBot, message.channel_id, parent);
  // A channel (or thread) a bot made is its own as a bound one is: a ticket's messages reach the bot that made it.
  const made = bots.some(bound) ? new Map<Snowflake, string>() : await directory.madeBy(parent ? [message.channel_id, parent] : [message.channel_id]);
  const maker = made.get(message.channel_id) ?? (parent !== null ? made.get(parent) : undefined) ?? null;
  const where = (guildBot: GuildBot) => bound(guildBot) || guildBot.bot.id === maker;
  // The bots it names or replies to; failing those, a mention's bot. A reply pings the app too: it stays the reply's.
  const addressed = new Set(bots.filter(({ bot }) => repliedBot === bot.id || addresses(bot, message.content)).map(({ bot }) => bot.id));
  const channels = parent ? [message.channel_id, parent] : [message.channel_id];
  // A bot's bare @camelBot is never for itself.
  const mentioned = appMentioned && !addressed.size ? await mentionedBot(directory, message.guild_id, channels, author?.camelBot ? bots.filter(({ bot }) => bot.id !== author!.camelBot) : bots, where) : null;
  if (mentioned) addressed.add(mentioned);
  const events: MessageEvent[] = [];
  for (const guildBot of bots) {
    const { bot } = guildBot;
    const mentionsBot = addressed.has(bot.id);
    if ((mentionsBot || where(guildBot)) && takes(guildBot)) events.push(event(bot.id, mentionsBot, !mentionsBot && addressed.size > 0));
  }
  return admitted(message, author, events, options.breaker ?? defaultBreaker());
}

/**
 * MESSAGE_CREATE on a bring-your-own app's gateway → its one bot's event. The app has its own Discord user, so the bot
 * sees every message in its bound channels (or, ALL_CHANNELS, every channel the app can view, which are the ones Discord
 * sends it) and the channels it made (and their threads), messages that @mention it, reply to it or address it
 * by prefix or by name (its handle, or `appName`, the app's on Discord, followed by a comma, a colon or nothing:
 * `addressesOwnBot`), and every DM to it. `rest` is the app's, for looking a thread's parent up. Bots' and webhooks'
 * messages as routeMessage's: with `hearBots`, never its own, within hear-bots.ts's limits.
 */
export async function routeAppMessage(
  directory: BotDirectory,
  bot: BotProfile & { handlers?: HandlerName[] },
  appUserId: Snowflake,
  message: RawMessage,
  threads?: ThreadMap,
  rest?: DiscordRest,
  appName?: string,
  options: BotMessageOptions = {},
): Promise<MessageEvent[]> {
  let author: BotAuthor | null = null;
  if (byBot(message)) {
    // Its own (the app's user, or an interaction's follow-up), a DM, or a bot that doesn't hear bots: nothing.
    if (!message.guild_id || message.author.id === appUserId || message.webhook_id === appUserId || !hearsMessages(bot)) return [];
    const manifest = await directory.manifest(bot.id);
    if (!manifest?.hearBots) return [];
    const camelUsers = options.camelUsers ?? [];
    author = await botAuthor(directory, message, async () => camelUsers.includes(message.author.id) || (await directory.camelSender(message.webhook_id ?? message.author.id)), options.wait);
    if (!author || author.camelBot === bot.id || !hearsBots(manifest, author)) return [];
  }
  const mentionsBot = await appMessageFor(directory, bot, appUserId, message, threads, rest, appName);
  if (mentionsBot === null) return [];
  const event: MessageEvent = {
    kind: "message",
    bot: bot.id,
    guild: message.guild_id ?? null,
    channel: message.channel_id,
    user: person(message.author, message.member, message.guild_id),
    at: snowflakeTime(message.id),
    message: messageOf(message, mentionsBot, message.message_reference?.message_id, false, author),
  };
  return admitted(message, author, [event], options.breaker ?? defaultBreaker());
}

/** Whether a bring-your-own app's bot sees a message: null if not, else whether it addresses the bot (`mentionsBot`). */
async function appMessageFor(directory: BotDirectory, bot: BotProfile, appUserId: Snowflake, message: RawMessage, threads?: ThreadMap, rest?: DiscordRest, appName?: string): Promise<boolean | null> {
  if (!message.guild_id) return true;
  const binding = await directory.binding(bot.id, message.guild_id);
  // Every channel by the install (a voice bot), not its owner: no messages until its owner picks channels.
  if (binding?.auto) return null;
  const mentioned =
    (message.mentions ?? []).some((u) => u.id === appUserId) || message.content.includes(`<@${appUserId}>`) || message.content.includes(`<@!${appUserId}>`);
  const replied = message.referenced_message?.author?.id === appUserId;
  if (mentioned || replied || addressesOwnBot(bot, message.content, appName)) return true;
  if (!binding) return null;
  if (hears(binding, message.channel_id)) return false;
  if (!binding.channels.length) return null;
  const parent = threads ? await threads.parentOf(message.channel_id, rest ?? null) : null;
  if (hears(binding, message.channel_id, parent)) return false;
  // A channel (or a thread in one) it made is its own, as a bound one is.
  const made = await directory.madeBy(parent ? [message.channel_id, parent] : [message.channel_id]);
  return made.get(message.channel_id) === bot.id || (parent !== null && made.get(parent) === bot.id) ? false : null;
}
