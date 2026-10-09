import { randomInt } from "node:crypto";
import type { BotEvent, BotHost, OutgoingMessage, Snowflake } from "../types.ts";
import { HostError, ValidationError, isSnowflake, parseEmoji, toDiscordMessage } from "../discord/index.ts";

/** A previewed message: the payload Discord would get, its files by name, type and size (not their bytes). */
export type PreviewMessage = Omit<ReturnType<typeof toDiscordMessage>, "files"> & { files?: Array<{ name: string; contentType: string; size: number }> };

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
    const { files, ...rest } = payload;
    return files ? { ...rest, files: files.map(file => ({ name: file.name, contentType: file.contentType, size: file.data.byteLength })) } : rest;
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
