import { randomInt } from "node:crypto";
import type { BotEvent, BotHost, OutgoingMessage, Snowflake } from "../types.ts";
import {
  ButtonStyle, ComponentType, HostError, MessageFlags, ValidationError, addresses, addressesOwnBot, isSnowflake, parseCustomId, parseEmoji, toDiscordMessage,
  type BotProfile, type DiscordMessagePayload,
} from "../discord/index.ts";

/** A previewed message as the bot wrote it, once checked as Discord's would be: its files by name, type and size (not their bytes). */
export type PreviewMessage = Omit<OutgoingMessage, "files"> & { files?: Array<{ name: string; contentType: string; size: number }> };

/** What a previewed handler did on Discord, instead of doing it. */
export type PreviewAction =
  | { type: "reply"; id: Snowflake; message: PreviewMessage }
  | { type: "send"; id: Snowflake; channel: Snowflake; message: PreviewMessage }
  | { type: "edit"; channel: Snowflake; messageId: Snowflake; message: PreviewMessage }
  | { type: "react"; channel: Snowflake; messageId: Snowflake; emoji: string };

/** A message id for a message that was never sent: a snowflake for now, so it reads like one. */
const fakeId = () => String(((BigInt(Date.now()) - 1420070400000n) << 22n) + BigInt(randomInt(4_194_304)));

/**
 * The Discord part of a preview's BotHost: messages are checked as the real host checks them (sizes, embeds,
 * components, namespaced custom ids) and recorded, never sent. Any channel and message are accepted: the preview has
 * no guild, and the builder sees what the bot tried.
 */
export class RecordingDiscordHost implements Pick<BotHost["discord"], "reply" | "send" | "edit" | "react"> {
  readonly actions: PreviewAction[] = [];
  private readonly event: BotEvent;
  constructor(event: BotEvent) { this.event = event; }

  private message(message: OutgoingMessage | string, ephemeral: boolean): PreviewMessage {
    let payload;
    try { payload = toDiscordMessage(message, { bot: this.event.bot, allowEphemeral: ephemeral }); }
    catch (error) { throw error instanceof ValidationError ? new HostError(`invalid message: ${error.message}`) : error; }
    return asWritten(payload);
  }

  private channel(channel: unknown): Snowflake {
    if (!isSnowflake(channel)) throw new HostError("channel must be a Discord channel id");
    return channel;
  }

  async reply(_event: BotEvent, message: OutgoingMessage | string) {
    if (this.event.kind === "schedule") throw new HostError("a schedule has nothing to reply to; use ctx.discord.send(channel, message)");
    const id = fakeId();
    this.actions.push({ type: "reply", id, message: this.message(message, this.event.kind !== "message") });
    return { id };
  }

  async send(channel: Snowflake, message: OutgoingMessage | string) {
    const id = fakeId();
    this.actions.push({ type: "send", id, channel: this.channel(channel), message: this.message(message, false) });
    return { id };
  }

  async edit(channel: Snowflake, messageId: Snowflake, message: OutgoingMessage | string) {
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    this.actions.push({ type: "edit", channel: this.channel(channel), messageId, message: this.message(message, false) });
  }

  async react(channel: Snowflake, messageId: Snowflake, emoji: string) {
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    try { parseEmoji(emoji); } catch (error) { throw new HostError((error as Error).message); }
    this.actions.push({ type: "react", channel: this.channel(channel), messageId, emoji });
  }
}

const STYLE_NAMES = Object.fromEntries(Object.entries(ButtonStyle).map(([name, style]) => [style, name])) as Record<number, NonNullable<PreviewButton["style"]>>;
type PreviewButton = Extract<NonNullable<OutgoingMessage["components"]>[number]["components"][number], { type: "button" }>;

const emojiText = (emoji: { name: string; id?: string; animated?: boolean }) => emoji.id ? `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>` : emoji.name;
const ownId = (customId: string) => parseCustomId(customId)?.id ?? customId;

/** A checked payload as the bot's message again (the shape the panel draws, with the bot's own custom ids). */
function asWritten(payload: DiscordMessagePayload): PreviewMessage {
  const message: PreviewMessage = {};
  if (payload.content !== undefined) message.content = payload.content;
  if (payload.embeds?.length) message.embeds = payload.embeds as PreviewMessage["embeds"];
  if (payload.components?.length) {
    message.components = (payload.components as Array<{ components: Array<Record<string, any>> }>).map(row => ({
      type: "row" as const,
      components: row.components.map(item => item.type === ComponentType.BUTTON
        ? {
          type: "button" as const, label: item.label, style: STYLE_NAMES[item.style],
          ...(item.custom_id ? { customId: ownId(item.custom_id) } : {}), ...(item.url ? { url: item.url } : {}),
          ...(item.emoji ? { emoji: emojiText(item.emoji) } : {}), ...(item.disabled ? { disabled: true } : {}),
        }
        : {
          type: "select" as const, customId: ownId(item.custom_id), options: item.options, min: item.min_values, max: item.max_values,
          ...(item.placeholder ? { placeholder: item.placeholder } : {}),
        }),
    }));
  }
  if ((payload.flags ?? 0) & MessageFlags.EPHEMERAL) message.ephemeral = true;
  if (payload.files?.length) message.files = payload.files.map(file => ({ name: file.name, contentType: file.contentType, size: file.data.byteLength }));
  return message;
}

/**
 * Whether a message in the bot's test channel gets its attention (`mentionsBot`), as in a channel it is added to on
 * Discord: it @mentions the bot (`@camel` on Camel's app, else the app's name), or addresses it by prefix or name
 * (src/discord/messages.ts).
 */
export function previewMentionsBot(profile: BotProfile, content: string, appName?: string): boolean {
  const mention = (profile.app ? appName : "camel")?.normalize("NFC").trim();
  const text = content.normalize("NFC").trimStart();
  if (mention && new RegExp(`^@${mention.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}\\p{M}_-])`, "iu").test(text)) return true;
  return profile.app ? addressesOwnBot(profile, content, appName) : addresses(profile, content);
}
