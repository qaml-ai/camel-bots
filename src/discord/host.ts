/**
 * The Discord part of `BotHost` for one event: `ctx.reply`, `ctx.discord.send/edit/react`. Everything a bot passes is
 * untrusted: messages are validated (validate.ts), custom ids namespaced to the bot, channels limited to the bot's bound
 * channels and the event's own channel, edits limited to the bot's own messages (all bots share one Discord user, so
 * the directory's ledger tells them apart), and every action counts against a per-event cap and a per-bot rate.
 */

import { createHash } from "node:crypto";
import type { BotEvent, BotHost, EventOutcome, OutgoingMessage, Snowflake } from "../types.ts";
import { MessageFlags, isSnowflake } from "./api.ts";
import type { BotDirectory } from "./directory.ts";
import type { DiscordRest } from "./rest.ts";
import type { ThreadMap } from "./threads.ts";
import { ValidationError, parseEmoji, toDiscordMessage, type DiscordMessagePayload } from "./validate.ts";

/** An error the bot sees (a refused action, not an infrastructure failure). */
export class HostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostError";
  }
}

/** A sliding-window cap on Discord actions per bot, shared by all of a bot's events on this node. */
export class SendLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #recent = new Map<string, number[]>();

  constructor({ limit = 20, windowMs = 10_000 } = {}) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  take(bot: string): void {
    const now = Date.now();
    const recent = (this.#recent.get(bot) ?? []).filter((t) => t > now - this.#windowMs);
    if (recent.length >= this.#limit) {
      this.#recent.set(bot, recent);
      throw new HostError(`slow down: a bot can make ${this.#limit} Discord actions per ${this.#windowMs / 1000} s`);
    }
    recent.push(now);
    this.#recent.set(bot, recent);
    if (this.#recent.size > 10_000) {
      for (const [key, times] of this.#recent) if (!times.some((t) => t > now - this.#windowMs)) this.#recent.delete(key);
    }
  }
}

export interface DiscordHostOptions {
  rest: DiscordRest;
  applicationId: Snowflake;
  directory: BotDirectory;
  limiter: SendLimiter;
  /** The event being handled: `reply` answers it, and its channel is open to the bot. */
  event: BotEvent;
  maxActionsPerEvent?: number;
  /** Thread parents (the gateway's), so threads under a bound channel are open to the bot too. */
  threads?: ThreadMap;
}

type DiscordHost = BotHost["discord"];

/** A request's files, when its message has any. */
const uploading = (files: DiscordMessagePayload["files"]) => (files?.length ? { files } : {});

export class DiscordBotHost implements DiscordHost {
  readonly #rest: DiscordRest;
  readonly #app: Snowflake;
  readonly #directory: BotDirectory;
  readonly #limiter: SendLimiter;
  readonly #event: BotEvent;
  readonly #bot: string;
  readonly #maxActions: number;
  readonly #threads: ThreadMap | null;
  #actions = 0;
  /** Whether the deferred "thinking…" response has been replaced (or removed). */
  #originalUsed = false;

  constructor(options: DiscordHostOptions) {
    this.#rest = options.rest;
    this.#app = options.applicationId;
    this.#directory = options.directory;
    this.#limiter = options.limiter;
    this.#event = options.event;
    this.#bot = options.event.bot;
    this.#maxActions = options.maxActionsPerEvent ?? 20;
    this.#threads = options.threads ?? null;
  }

  /** Whether the ack was a deferred message ("thinking…") that a reply should replace, rather than a silent ack. */
  get #deferredMessage(): boolean {
    return this.#event.kind === "command" || (this.#event.kind === "interaction" && !this.#event.message);
  }

  #hook(): string {
    const e = this.#event;
    if (e.kind !== "command" && e.kind !== "interaction") throw new HostError("this event has no interaction");
    return `/webhooks/${this.#app}/${e.interaction.token}`;
  }

  #take(): void {
    if (++this.#actions > this.#maxActions) throw new HostError(`a handler can make at most ${this.#maxActions} Discord actions per event`);
    this.#limiter.take(this.#bot);
  }

  /**
   * For a message the event's handler posts: a nonce Discord enforces, from the event's delivery and the action's place
   * in the handler, so a retried event's handler (src/app/inbox.ts) gets its earlier message back instead of posting it
   * again (Discord keeps nonces a few minutes; all bots of the shared app post as one user, so the bot is in it too).
   */
  #nonce(): { nonce?: string; enforce_nonce?: true } {
    const delivery = this.#event.kind === "tool" ? undefined : this.#event.delivery;
    if (!delivery) return {};
    return { nonce: createHash("sha256").update(`${this.#bot}\n${delivery}\n${this.#actions}`).digest("base64url").slice(0, 25), enforce_nonce: true };
  }

  async #checkChannel(channel: unknown): Promise<Snowflake> {
    if (!isSnowflake(channel)) throw new HostError("channel must be a Discord channel id");
    if (channel === this.#event.channel) return channel;
    if (await this.#directory.isBoundChannel(this.#bot, channel)) return channel;
    const parent = await this.#threads?.parentOf(channel, this.#rest);
    if (parent && (await this.#directory.isBoundChannel(this.#bot, parent))) return channel;
    throw new HostError("this bot can only use the channels it is added to");
  }

  #message(message: OutgoingMessage | string, allowEphemeral: boolean) {
    try {
      return toDiscordMessage(message, { bot: this.#bot, allowEphemeral });
    } catch (error) {
      if (error instanceof ValidationError) throw new HostError(`invalid message: ${error.message}`);
      throw error;
    }
  }

  async #record(channel: Snowflake, sent: { id?: unknown } | null): Promise<Snowflake | null> {
    const id = sent && isSnowflake(sent.id) ? sent.id : null;
    if (id) await this.#directory.recordSent(this.#bot, channel, id);
    return id;
  }

  /** Answer the event being handled. The `event` argument comes from the sandbox, so only the host's own is used. */
  async reply(event: BotEvent, message: OutgoingMessage | string): Promise<{ id: Snowflake | null }> {
    if (event?.bot !== this.#bot || event?.kind !== this.#event.kind) throw new HostError("reply answers the event being handled");
    const e = this.#event;
    if (e.kind === "schedule") throw new HostError("a schedule has nothing to reply to; use ctx.discord.send(channel, message)");
    if (e.kind === "agent") throw new HostError("an agent event has nothing to reply to; use ctx.discord.send(event.channel, message)");
    if (e.kind === "tool") throw new HostError("a tool call answers its agent with what run returns, not with ctx.reply");
    const interactive = e.kind === "command" || e.kind === "interaction";
    const { files, ...payload } = this.#message(message, interactive);
    this.#take();

    if (e.kind === "message") {
      const sent = await this.#rest.post<{ id: Snowflake }>(`/channels/${e.channel}/messages`, {
        body: { ...payload, ...this.#nonce(), message_reference: { message_id: e.message.id, fail_if_not_exists: false } }, ...uploading(files),
      });
      return { id: await this.#record(e.channel, sent) };
    }

    const hook = this.#hook();
    // An `ephemeral` command was deferred privately: all its replies stay private.
    const privately = e.interaction.ephemeral === true;
    if (privately) payload.flags = MessageFlags.EPHEMERAL;
    if (this.#deferredMessage && !this.#originalUsed) {
      this.#originalUsed = true;
      // Ephemerality is fixed by the deferral. A first reply that matches it replaces the "thinking…"; an ephemeral
      // reply to a public deferral removes it and follows up privately instead.
      if (privately || payload.flags === undefined) {
        const { flags: _, ...edit } = payload;
        const sent = await this.#rest.patch<{ id: Snowflake }>(`${hook}/messages/@original`, { auth: false, body: edit, ...uploading(files) });
        return { id: await this.#record(e.channel, sent) };
      }
      await this.#rest.delete(`${hook}/messages/@original`, { auth: false }).catch(() => undefined);
    }
    const sent = await this.#rest.post<{ id: Snowflake }>(hook, { auth: false, body: payload, ...uploading(files) });
    return { id: await this.#record(e.channel, sent) };
  }

  async send(channel: Snowflake, message: OutgoingMessage | string): Promise<{ id: Snowflake }> {
    const target = await this.#checkChannel(channel);
    const { files, ...payload } = this.#message(message, false);
    this.#take();
    const sent = await this.#rest.post<{ id: Snowflake }>(`/channels/${target}/messages`, { body: { ...payload, ...this.#nonce() }, ...uploading(files) });
    const id = await this.#record(target, sent);
    if (!id) throw new HostError("Discord didn't return the message");
    return { id };
  }

  async edit(channel: Snowflake, messageId: Snowflake, message: OutgoingMessage | string): Promise<void> {
    const target = await this.#checkChannel(channel);
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    const e = this.#event;
    // A component's message is the bot's own: its custom id was namespaced to this bot and checked on the way in.
    const componentMessage = e.kind === "interaction" && e.message?.id === messageId && target === e.channel;
    if (!componentMessage && (await this.#directory.sentBy(target, messageId)) !== this.#bot) throw new HostError("a bot can only edit its own messages");
    // With files, the payload's `attachments` lists only them: they replace the message's.
    const { flags: _, files, ...payload } = this.#message(message, false);
    this.#take();
    if (componentMessage) {
      // After a deferred update, @original is the message the component is on (this also works for ephemeral ones).
      await this.#rest.patch(`${this.#hook()}/messages/@original`, { auth: false, body: payload, ...uploading(files) });
      return;
    }
    await this.#rest.patch(`/channels/${target}/messages/${messageId}`, { body: payload, ...uploading(files) });
  }

  async react(channel: Snowflake, messageId: Snowflake, emoji: string): Promise<void> {
    const target = await this.#checkChannel(channel);
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    let parsed: ReturnType<typeof parseEmoji>;
    try {
      parsed = parseEmoji(emoji);
    } catch (error) {
      throw new HostError(error instanceof Error ? error.message : String(error));
    }
    this.#take();
    const encoded = encodeURIComponent(parsed.id ? `${parsed.name}:${parsed.id}` : parsed.name);
    await this.#rest.put(`/channels/${target}/messages/${messageId}/reactions/${encoded}/@me`);
  }

  /** A channel the bot may post in (one of its own, a thread under one, or the event's), or a HostError. */
  checkChannel(channel: unknown): Promise<Snowflake> { return this.#checkChannel(channel); }

  /**
   * Hand the event's interaction response to an agent's stream (src/app/stream.ts): the "thinking…" it shows is the
   * stream's to replace, so neither `reply` nor `finalize` touches it after this. Null for an event without one, or
   * one whose response is already used.
   */
  takeResponse(): { token: string; applicationId: Snowflake; ephemeral: boolean } | null {
    const e = this.#event;
    if ((e.kind !== "command" && e.kind !== "interaction") || this.#originalUsed || !this.#deferredMessage) return null;
    this.#originalUsed = true;
    return { token: e.interaction.token, applicationId: this.#app, ephemeral: e.interaction.ephemeral === true };
  }

  /**
   * After the handler: a command (or modal) the bot never replied to still shows "thinking…"; remove it, or say the
   * bot failed. The runtime calls this with the event's outcome.
   */
  async finalize(outcome: Pick<EventOutcome, "ok">): Promise<void> {
    if (!this.#deferredMessage || this.#originalUsed) return;
    this.#originalUsed = true;
    const original = `${this.#hook()}/messages/@original`;
    if (outcome.ok) await this.#rest.delete(original, { auth: false });
    else await this.#rest.patch(original, { auth: false, body: { content: "Something went wrong running this command.", allowed_mentions: { parse: [] } } });
  }
}
