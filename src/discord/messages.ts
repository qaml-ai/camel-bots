/**
 * MESSAGE_CREATE → the `MessageEvent`s of the bots that should see it. All bots share one Discord user, so a guild
 * message reaches:
 * - every bot bound to its channel (a thread counts as its parent channel, see threads.ts), every bot that hears all
 *   the server's channels (ALL_CHANNELS: whichever channel or thread the app was sent it from, so never one it can't
 *   view, and voice channels' text chat too), and the bot that made the channel (createChannel, createThread: a
 *   ticket's), as its own, when no bot is bound there;
 * - a bot it addresses: its prefix or its name at the start (`m!roll`, `mochi, roll a die`, `Mochi roll`, also after an
 *   @mention), or a reply to a message that bot sent;
 * - for a bare @mention of the shared app user or its role (no bot named, no reply), one bot (`mentionedBot`).
 * `mentionsBot` is true for the bot it addresses or a bare mention is for, and only for it: the others that see it (its
 * channel's) get `forOtherBot` instead, so several bots in one channel can each answer only what is theirs.
 * A person's DM goes where `dmRoute` says (docs/discord-ui.md, "DMs with camelBot"): a reply to a bot that chats in DMs
 * to that bot, just that once; else to who they're talking to (`BotDirectory.dmTalk`), a bot that chats in DMs or
 * camel-builder. One that goes to camel-builder is no bot's. Messages by bots and webhooks reach only bots whose
 * manifest has `hearBots`, never their author, within hear-bots.ts's limits against loops; in DMs none.
 *
 * Who a message is for is decided as above whatever their code; then a bot whose released code has no message handler
 * (`hearsMessages`) gets no event, so a channel's chat costs a bot of slash commands nothing: no inbox row, no run, no
 * Activity row. Likewise a bot whose manifest takes only messages addressed to it (`addressedOnly`) gets only those
 * (`mentionsBot`). In a DM, a bot that chats there has a message handler (`BotDirectory.dmChats`); the dispatcher checks
 * again for a release since (src/app/dispatcher.ts).
 */

import type { Attachment, BotManifest, HandlerName, MessageEvent, MessageSticker, ReceivedEmbed, Snowflake } from "../types.ts";
import { isSnowflake, person, snowflakeTime, type RawMessage } from "./api.ts";
import type { BotRoles } from "./bot-roles.ts";
import { hears, type BotDirectory, type BotProfile, type DmTalk, type GuildBot } from "./directory.ts";
import { botAuthor, byBot, defaultBreaker, fromBotOf, hearsBots, type BotAuthor, type BotChatBreaker } from "./hear-bots.ts";
import type { DiscordRest } from "./rest.ts";
import type { ThreadMap } from "./threads.ts";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A message's text as names are matched in it: NFC, after any leading @mentions, of users or roles. */
const textOf = (content: string) => content.normalize("NFC").replace(/^\s*(<@[!&]?\d+>\s*)*/, "");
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

/**
 * Whether a bot's manifest takes only messages addressed to it (`messageEvents: "addressed"`): a mention of it or its
 * role, its name or prefix, a reply to it, a DM. It gets no event for any other message, so a busy channel costs it
 * nothing: no inbox row, no turn, no Activity row.
 */
export const addressedOnly = (manifest: Pick<BotManifest, "messageEvents"> | null | undefined) => manifest?.messageEvents === "addressed";

const IS_VOICE_MESSAGE = 1 << 13;

/** A message's attachments as bots see them, a voice message's with its length. */
export function attachmentsOf(message: Pick<RawMessage, "flags" | "attachments">): Attachment[] {
  const voice = ((message.flags ?? 0) & IS_VOICE_MESSAGE) !== 0;
  return (message.attachments ?? []).map((file): Attachment => ({
    id: file.id, name: file.filename, url: file.url, contentType: file.content_type ?? null, size: file.size,
    ...(voice && typeof file.duration_secs === "number" ? { voice: { seconds: file.duration_secs } } : {}),
  }));
}

/** Discord's sticker `format_type`s. */
export const STICKER_FORMATS = { 1: "png", 2: "apng", 3: "lottie", 4: "gif" } as const;

/** A message's stickers as bots see them: each with its image on Discord's CDN (none for a Lottie one). */
export function stickersOf(message: Pick<RawMessage, "sticker_items">): MessageSticker[] {
  return (message.sticker_items ?? []).flatMap((item): MessageSticker[] => {
    const format = STICKER_FORMATS[item.format_type as keyof typeof STICKER_FORMATS];
    if (!format || !isSnowflake(item.id)) return [];
    return [{ id: item.id, name: item.name, format, url: stickerUrl(item.id, format) }];
  });
}

/** A sticker's image on Discord's CDN: GIF for a GIF one, PNG (APNG animates) otherwise; none for Lottie. */
export const stickerUrl = (id: Snowflake, format: MessageSticker["format"]) =>
  format === "lottie" ? null : `https://media.discordapp.net/stickers/${id}.${format === "gif" ? "gif" : "png"}`;

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** A message's embeds as bots see them: a sent embed's fields, its author and time; parts without text left out. */
export function embedsOf(message: Pick<RawMessage, "embeds">): ReceivedEmbed[] {
  return (message.embeds ?? []).flatMap((raw): ReceivedEmbed[] => {
    const fields = (raw.fields ?? []).filter(field => text(field.name) && typeof field.value === "string")
      .map(field => ({ name: field.name!, value: field.value!, ...(field.inline ? { inline: true } : {}) }));
    const embed: ReceivedEmbed = {
      ...(text(raw.title) ? { title: raw.title } : {}), ...(text(raw.description) ? { description: raw.description } : {}), ...(text(raw.url) ? { url: raw.url } : {}),
      ...(typeof raw.color === "number" ? { color: raw.color } : {}), ...(fields.length ? { fields } : {}),
      ...(text(raw.footer?.text) ? { footer: { text: raw.footer.text } } : {}), ...(text(raw.image?.url) ? { image: { url: raw.image.url } } : {}),
      ...(text(raw.thumbnail?.url) ? { thumbnail: { url: raw.thumbnail.url } } : {}),
      ...(text(raw.author?.name) ? { author: { name: raw.author.name, ...(text(raw.author.url) ? { url: raw.author.url } : {}) } } : {}),
      ...(text(raw.timestamp) ? { timestamp: raw.timestamp } : {}),
    };
    return Object.keys(embed).length ? [embed] : [];
  });
}

/** The event's `message`. */
function messageOf(message: RawMessage, mentionsBot: boolean, replyTo: Snowflake | undefined, forOtherBot = false, author: BotAuthor | null = null): MessageEvent["message"] {
  const attachments = attachmentsOf(message);
  const embeds = embedsOf(message);
  const stickers = stickersOf(message);
  return {
    id: message.id, content: message.content, mentionsBot, ...(forOtherBot ? { forOtherBot: true as const } : {}),
    ...(message.mention_everyone === true ? { mentionsEveryone: true as const } : {}),
    ...(replyTo ? { replyTo } : {}), ...(attachments.length ? { attachments } : {}), ...(embeds.length ? { embeds } : {}), ...(stickers.length ? { stickers } : {}),
    ...(author ? { fromBot: fromBotOf(author) } : {}),
  };
}

/**
 * How a bot's or webhook's message is routed (hear-bots.ts): `breaker` counts and pauses deliveries (the node's);
 * `camelUsers`, the Discord users that are camel's besides persona webhooks and own apps (the shared app's).
 */
export interface BotMessageOptions {
  breaker?: BotChatBreaker;
  camelUsers?: Snowflake[];
  /** Which bot a mentioned role is (bot-roles.ts): a mention of an app's own role counts as one of the app. */
  roles?: BotRoles;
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
 * in DMs, and who a person talks to there (`BotDirectory.dmTalk`) until they switch to a bot. No bot's id starts with
 * `@`.
 */
export const BUILDER = "@builder";

/**
 * What stands for camelBot itself where a bot's id would: the sender recorded for its notes and switch boxes in DMs
 * (dm-chat.ts), so a reply to one counts as typed, not as a reply to a bot or to camel-builder.
 */
export const CAMEL = "@camel";

/**
 * Where a person's DM to the shared app goes (docs/discord-ui.md, "DMs with camelBot"), and why (the DM counts,
 * src/discord/dm-counts.ts):
 * - `reply`: a reply to the message of a bot that chats in DMs (`BotDirectory.dmChats`) goes to that bot; a reply to
 *   camel-builder's, to camel-builder. Just that once: who they're talking to doesn't change.
 * - `refused`: a reply to a bot that doesn't chat in DMs goes nowhere (`to` null). camelBot says so.
 * - `target`: anything else goes to who they're talking to, a bot or camel-builder. A reply to one of camelBot's own
 *   notes or switch boxes, and a forwarded message, count as typed.
 * - `fallback`: the bot they're talking to no longer chats in DMs (turned off, unpublished, deleted, paused, moved to
 *   its own app). It goes to camel-builder, and they're switched there (`from`: that bot).
 */
export type DmRoute =
  | { to: string; via: "reply" | "target" }
  | { to: null; via: "refused"; bot: string }
  | { to: typeof BUILDER; via: "fallback"; from: string };

/**
 * How a person's DM reached camel-builder, which its `<dm>` block says (src/app/builder-dm.ts): typed while they talk
 * to it (`typed`); a reply to its message (`reply`); picked for it at "Who's this for?" (`pick`: the bots the question
 * offered, and whether the pick switched them to it; dm-asks.ts); the bot they talked to no longer chats in DMs
 * (`fallback`, `from` that bot); or typed just after a bot that can't read DMs messaged them (`cant_read`, that bot; and
 * `moved`, the bot they talked to, when it had just stopped chatting in DMs too).
 */
export type BuilderVia =
  | { via: "typed" | "reply" }
  | { via: "pick"; offered: string[]; switched: boolean }
  | { via: "fallback"; from: string }
  | { via: "cant_read"; bot: string; moved?: string };

/** Discord's message reference type for a forward. */
const FORWARD = 1;
/** Whether a message forwards another (it routes as typed, but camelBot never asks who one is for: dm-asks.ts). */
export const isForward = (message: Pick<RawMessage, "message_reference">) => message.message_reference?.type === FORWARD;
/** What a DM replies to: none for a forward, which counts as typed. */
export const dmReplyTo = (message: RawMessage) => isForward(message) ? undefined : message.message_reference?.message_id;

/** Where a person's DM goes (`DmRoute`). It changes nothing: the gateway switches them on a fallback. */
export async function dmRoute(directory: BotDirectory, message: RawMessage): Promise<DmRoute> {
  return (await routeDm(directory, message)).route;
}

/**
 * `dmRoute`, with who they talk to as it was read for it (`talk`; undefined for a reply, which doesn't read it), for
 * what the gateway does next (dm-asks.ts) without reading it again.
 */
export async function routeDm(directory: BotDirectory, message: RawMessage): Promise<{ route: DmRoute; talk?: DmTalk | null }> {
  const replyTo = dmReplyTo(message);
  const replied = replyTo ? await directory.sentBy(message.message_reference?.channel_id ?? message.channel_id, replyTo) : null;
  if (replied === BUILDER) return { route: { to: BUILDER, via: "reply" } };
  if (replied && replied !== CAMEL) return { route: (await directory.dmChats(replied)) ? { to: replied, via: "reply" } : { to: null, via: "refused", bot: replied } };
  const talk = await directory.dmTalk(message.author.id);
  const to = talk?.to ?? BUILDER;
  if (to === BUILDER || (await directory.dmChats(to))) return { route: { to, via: "target" }, talk };
  return { route: { to: BUILDER, via: "fallback", from: to }, talk };
}

/** A person's DM as the event of the bot it goes to (`dmRoute`): addressed to it. */
export function dmEvent(message: RawMessage, bot: string): MessageEvent {
  return {
    kind: "message", bot, guild: null, channel: message.channel_id, user: person(message.author, message.member, message.guild_id), at: snowflakeTime(message.id),
    message: messageOf(message, true, dmReplyTo(message)),
  };
}

export async function routeMessage(directory: BotDirectory, appUserId: Snowflake, message: RawMessage, threads?: ThreadMap, options: BotMessageOptions = {}): Promise<MessageEvent[]> {
  const fromBot = byBot(message);
  // Bots don't DM each other's bots.
  if (fromBot && !message.guild_id) return [];
  if (!message.guild_id) {
    const route = await dmRoute(directory, message);
    return route.to && route.to !== BUILDER ? [dmEvent(message, route.to)] : [];
  }
  const replyTo = message.message_reference?.message_id;
  const repliedBot = replyTo ? await directory.sentBy(message.message_reference?.channel_id ?? message.channel_id, replyTo) : null;
  const isReply = (message.type === undefined || message.type === 19) && (message.message_reference?.type ?? 0) === 0;
  let author: BotAuthor | null = null;
  const event = (bot: string, mentionsBot: boolean, forOtherBot = false): MessageEvent => ({
    kind: "message",
    bot,
    guild: message.guild_id ?? null,
    channel: message.channel_id,
    user: person(message.author, message.member, message.guild_id),
    at: snowflakeTime(message.id),
    message: messageOf(message, mentionsBot, replyTo, forOtherBot, author),
    ...((repliedBot === bot && isReply) || (mentionsBot && userMentioned) ? { dmChoice: true as const } : {}),
    ...(eventParent ? { parent: eventParent } : {}),
  });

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
  const mentionsUser = (message.mentions ?? []).some(u => u.id === appUserId);
  const hasUserTag = message.content.includes(`<@${appUserId}>`) || message.content.includes(`<@!${appUserId}>`);
  // A reply may implicitly ping the shared user. Only its author gets that choice.
  const userMentioned = mentionsUser && (!replyTo || hasUserTag);
  const appMentioned = mentionsUser || hasUserTag;
  // Read cached parents for every event. Only ask Discord when a binding could depend on an unknown channel.
  const direct = bots.some((b) => b.channels.includes(message.channel_id));
  const parent = !direct && threads && bots.some((b) => b.channels.length) ? await threads.parentOf(message.channel_id) : null;
  const eventParent = parent ?? (threads ? await threads.parentOf(message.channel_id, null) : null);
  const bound = (guildBot: GuildBot) => hears(guildBot, message.channel_id, parent);
  // A channel (or thread) a bot made is its own as a bound one is: a ticket's messages reach the bot that made it.
  const made = bots.some(bound) ? new Map<Snowflake, string>() : await directory.madeBy(parent ? [message.channel_id, parent] : [message.channel_id]);
  const maker = made.get(message.channel_id) ?? (parent !== null ? made.get(parent) : undefined) ?? null;
  const where = (guildBot: GuildBot) => bound(guildBot) || guildBot.bot.id === maker;
  // The bots it names or replies to; failing those, a mention's bot. A reply pings the app too: it stays the reply's.
  const addressed = new Set(bots.filter(({ bot }) => repliedBot === bot.id || addresses(bot, message.content)).map(({ bot }) => bot.id));
  const channels = parent ? [message.channel_id, parent] : [message.channel_id];
  // A bot's bare @camelBot is never for itself. Its role only matters, and is only looked up, when nothing else decided.
  const mentioned = !addressed.size && (appMentioned || (await options.roles?.mentioned(message, appUserId))) ? await mentionedBot(directory, message.guild_id, channels, author?.camelBot ? bots.filter(({ bot }) => bot.id !== author!.camelBot) : bots, where) : null;
  if (mentioned) addressed.add(mentioned);
  const events: MessageEvent[] = [];
  for (const guildBot of bots) {
    const { bot } = guildBot;
    const mentionsBot = addressed.has(bot.id);
    if ((mentionsBot || (where(guildBot) && !addressedOnly(guildBot.manifest))) && takes(guildBot)) events.push(event(bot.id, mentionsBot, !mentionsBot && addressed.size > 0));
  }
  return admitted(message, author, events, options.breaker ?? defaultBreaker());
}

/**
 * MESSAGE_CREATE on a bring-your-own app's gateway → its one bot's event. The app has its own Discord user, so the bot
 * sees every message in its bound channels (or, ALL_CHANNELS, every channel the app can view, which are the ones Discord
 * sends it) and the channels it made (and their threads), messages that @mention it or its role, reply to it or address
 * it by prefix or by name (its handle, or `appName`, the app's on Discord, followed by a comma, a colon or nothing:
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
  const mentionsBot = await appMessageFor(directory, bot, appUserId, message, threads, rest, appName, options.roles);
  if (mentionsBot === null) return [];
  const parent = message.guild_id && threads ? await threads.parentOf(message.channel_id, null) : null;
  const event: MessageEvent = {
    kind: "message",
    bot: bot.id,
    guild: message.guild_id ?? null,
    channel: message.channel_id,
    user: person(message.author, message.member, message.guild_id),
    at: snowflakeTime(message.id),
    message: messageOf(message, mentionsBot, message.message_reference?.message_id, false, author),
    ...(parent ? { parent } : {}),
  };
  return admitted(message, author, [event], options.breaker ?? defaultBreaker());
}

/** Whether a bring-your-own app's bot sees a message: null if not, else whether it addresses the bot (`mentionsBot`). */
async function appMessageFor(directory: BotDirectory, bot: BotProfile, appUserId: Snowflake, message: RawMessage, threads?: ThreadMap, rest?: DiscordRest, appName?: string, roles?: BotRoles): Promise<boolean | null> {
  if (!message.guild_id) return true;
  const binding = await directory.binding(bot.id, message.guild_id);
  // Every channel by the install (a voice bot), not its owner: no messages until its owner picks channels.
  if (binding?.auto) return null;
  const mentioned =
    (message.mentions ?? []).some((u) => u.id === appUserId) || message.content.includes(`<@${appUserId}>`) || message.content.includes(`<@!${appUserId}>`);
  const replied = message.referenced_message?.author?.id === appUserId;
  if (mentioned || replied || addressesOwnBot(bot, message.content, appName) || (await roles?.mentioned(message, appUserId, rest))) return true;
  if (!binding) return null;
  if (hears(binding, message.channel_id)) return false;
  if (!binding.channels.length) return null;
  const parent = threads ? await threads.parentOf(message.channel_id, rest ?? null) : null;
  if (hears(binding, message.channel_id, parent)) return false;
  // A channel (or a thread in one) it made is its own, as a bound one is.
  const made = await directory.madeBy(parent ? [message.channel_id, parent] : [message.channel_id]);
  return made.get(message.channel_id) === bot.id || (parent !== null && made.get(parent) === bot.id) ? false : null;
}
