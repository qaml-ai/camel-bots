/**
 * Bots hearing bots (#270): messages written by bots and webhooks reach a bot only when its manifest has `hearBots`
 * (`true`: any bot or webhook; `"camel"`: camel bots only). Routing is otherwise as for a person's message
 * (messages.ts): its channels, its name or prefix, a reply to it. Camel bots on the shared app are one Discord user
 * and post as personas through webhooks (personas.ts), so who wrote a message is read from discord_sent, which records
 * every message a bot sends (the app's, a persona's, an own app's) with its chain depth.
 *
 * Platform rules, whatever the bot's code:
 * - A bot never hears its own messages: not as the app, not as its persona, not under its own app. A message by camel
 *   (the shared app user, a persona webhook, an own app's user) that discord_sent doesn't name after a short wait
 *   (the sender records it just after Discord answers) is no one's: it is dropped.
 * - Chain depth: a message a bot posts while handling a person's message, a command, a schedule (anything but a bot's
 *   message) has depth 1; one it posts while handling a bot's message of depth d (or in the agent turn that message
 *   started, streamed or from its agent event) has depth d + 1. A bot's message of depth `HEAR_BOTS_LIMITS.depth` or more is
 *   delivered to no bot. Another app's bot or webhook has no depth of its own: one more than the camel message it
 *   replies to, else 1.
 * - Rate (`BotChatBreaker`): per channel, at most `channelPerMinute` bots' messages delivered to bots a minute, and
 *   per pair (who wrote it, who would hear it) at most `pairPerMinute`. Past either, deliveries in that channel (or
 *   for that pair) pause for `cooldownMs`: the bots that missed out get one line in their logs (which camel-builder's
 *   logs tool reads), and nothing is said in Discord.
 * - A delivered message is an event like any other: its run, its AI and its agent turns come out of the bot's budget.
 *
 * The rate breaker counts on the node that routes the message (a server's shard; an own app's gateway): limits are
 * per node, which the depth limit doesn't depend on.
 */

import type { BotEvent, BotManifest, MessageEvent, Snowflake } from "../types.ts";
import type { RawMessage } from "./api.ts";
import type { BotDirectory } from "./directory.ts";

export const HEAR_BOTS_LIMITS = Object.freeze({
  /** A bot's message of this depth or more reaches no bot: a person → A → B → A, and B doesn't hear A's last. */
  depth: 3,
  /** Bots' messages delivered to bots in one channel (a thread is its own) in a rolling minute. */
  channelPerMinute: 20,
  /** One author's messages delivered to one bot in a rolling minute. */
  pairPerMinute: 6,
  /** How long a tripped channel or pair hears no bots. */
  cooldownMs: 5 * 60_000,
  /** How long to wait for a camel message's sender to record it, in steps (ms). */
  attributeWaitsMs: Object.freeze([100, 300, 600]),
});

export type HearBots = boolean | "camel";

/** Who wrote a bot's message, as routing knows. */
export interface BotAuthor {
  /** The camel bot that sent it (discord_sent), or null for another app's bot or a webhook not ours. */
  camelBot: string | null;
  webhook: boolean;
  /** Its chain depth (see above). */
  depth: number;
  /** Who it counts against in the rate breaker: the camel bot, else the Discord user or webhook. */
  key: string;
}

/** Whether a bot whose manifest is `manifest` hears a message `author` wrote. */
export function hearsBots(manifest: Pick<BotManifest, "hearBots"> | null | undefined, author: BotAuthor): boolean {
  const hear = manifest?.hearBots;
  return hear === true || (hear === "camel" && author.camelBot !== null);
}

/** Whether a message is a bot's or a webhook's (a person's otherwise). */
export const byBot = (message: Pick<RawMessage, "author" | "webhook_id">) => message.author?.bot === true || !!message.webhook_id;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Who wrote a bot's or webhook's message, or null when it is camel's but no bot's (not recorded after the wait): no
 * one hears that. `ours`: whether its author is camel's (the app's user, a persona's webhook, an own app's user),
 * asked only when discord_sent doesn't name it at once.
 */
export async function botAuthor(
  directory: Pick<BotDirectory, "sent">,
  message: RawMessage,
  ours: () => Promise<boolean>,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<BotAuthor | null> {
  const webhook = !!message.webhook_id;
  let sent = await directory.sent(message.channel_id, message.id);
  if (!sent && (await ours())) {
    for (const ms of HEAR_BOTS_LIMITS.attributeWaitsMs) {
      await wait(ms);
      sent = await directory.sent(message.channel_id, message.id);
      if (sent) break;
    }
    if (!sent) return null;
  }
  if (sent) return { camelBot: sent.bot, webhook, depth: sent.depth, key: `bot:${sent.bot}` };
  // Another app's: a reply to a camel message is one step further down its chain.
  const ref = message.message_reference?.message_id;
  const replied = ref ? await directory.sent(message.message_reference?.channel_id ?? message.channel_id, ref) : null;
  return { camelBot: null, webhook, depth: replied ? replied.depth + 1 : 1, key: webhook ? `webhook:${message.webhook_id}` : `user:${message.author.id}` };
}

/** The event's `message.fromBot`. */
export const fromBotOf = (author: BotAuthor): NonNullable<MessageEvent["message"]["fromBot"]> => ({
  ...(author.camelBot ? { camelBot: author.camelBot } : {}), ...(author.webhook ? { webhook: true as const } : {}), depth: author.depth,
});

/**
 * The chain depth of what a bot posts while handling `event`: one more than the bot's message it answers (or the turn
 * that message started: `chain`), else 1.
 */
export function sendDepth(event: BotEvent): number {
  if ("chain" in event && event.chain) return event.chain;
  return event.kind === "message" && event.message.fromBot ? event.message.fromBot.depth + 1 : 1;
}

export interface BreakerTripNote {
  /** What paused: the whole channel, or one author's messages to `bots`. */
  scope: "channel" | "pair" | "depth";
  channel: Snowflake;
  author: string;
  /** The bots that didn't get it. */
  bots: string[];
  until: number;
  message: string;
}

export interface BotChatBreakerOptions {
  limits?: Partial<Pick<typeof HEAR_BOTS_LIMITS, "channelPerMinute" | "pairPerMinute" | "cooldownMs" | "depth">>;
  now?: () => number;
  /** Told once per trip (and once per channel and bot a cooldown for depth): a line for each bot's logs. */
  tripped?: (note: BreakerTripNote) => void;
}

const MINUTE = 60_000;

/**
 * Counts bots' messages delivered to bots, per channel and per (author, bot) pair over a rolling minute, and pauses a
 * channel or pair past its limit for the cooldown. In memory, per node.
 */
export class BotChatBreaker {
  readonly #limits: { channelPerMinute: number; pairPerMinute: number; cooldownMs: number; depth: number };
  readonly #now: () => number;
  readonly #tripped: (note: BreakerTripNote) => void;
  readonly #sent = new Map<string, number[]>();
  readonly #paused = new Map<string, number>();
  #checks = 0;

  constructor(options: BotChatBreakerOptions = {}) {
    const { channelPerMinute, pairPerMinute, cooldownMs, depth } = HEAR_BOTS_LIMITS;
    this.#limits = { channelPerMinute, pairPerMinute, cooldownMs, depth, ...options.limits };
    this.#now = options.now ?? Date.now;
    this.#tripped = options.tripped ?? (note => console.log(JSON.stringify({ type: "bot_chat_breaker", ...note })));
  }

  get limits() { return this.#limits; }

  /** The deliveries in the window for `key`, the old ones dropped. */
  #window(key: string, now: number): number[] {
    const times = (this.#sent.get(key) ?? []).filter(at => at > now - MINUTE);
    if (times.length) this.#sent.set(key, times); else this.#sent.delete(key);
    return times;
  }

  #isPaused(key: string, now: number): boolean {
    const until = this.#paused.get(key);
    if (until === undefined) return false;
    if (until > now) return true;
    this.#paused.delete(key);
    return false;
  }

  /** Forget windows and pauses that are over, now and then. */
  #sweep(now: number) {
    if (++this.#checks % 500) return;
    for (const key of [...this.#sent.keys()]) this.#window(key, now);
    for (const [key, until] of [...this.#paused]) if (until <= now) this.#paused.delete(key);
  }

  /**
   * Of the bots a bot's message in `channel` would reach, those it may: none past the depth limit, none while the
   * channel is paused, none of a paused pair. Counts what it lets through.
   */
  admit(channel: Snowflake, author: BotAuthor, bots: string[]): string[] {
    if (!bots.length) return [];
    const now = this.#now();
    this.#sweep(now);
    const { channelPerMinute, pairPerMinute, cooldownMs, depth } = this.#limits;
    if (author.depth >= depth) {
      // Said once per channel and bot a cooldown, so a busy chain's end isn't a line per message.
      const told = bots.filter(bot => !this.#isPaused(`depth:${channel}:${bot}`, now));
      for (const bot of told) this.#paused.set(`depth:${channel}:${bot}`, now + cooldownMs);
      if (told.length) {
        this.#tripped({
          scope: "depth", channel, author: author.key, bots: told, until: now + cooldownMs,
          message: `camel: a bot's message in channel ${channel} wasn't delivered: it was ${author.depth} messages down a chain of bots answering bots, `
            + `and bots hear at most ${depth - 1} (the platform's limit against loops; said once in ${Math.round(cooldownMs / MINUTE)} min)`,
        });
      }
      return [];
    }
    const channelKey = `channel:${channel}`;
    if (this.#isPaused(channelKey, now)) return [];
    if (this.#window(channelKey, now).length >= channelPerMinute) {
      this.#paused.set(channelKey, now + cooldownMs);
      this.#tripped({
        scope: "channel", channel, author: author.key, bots, until: now + cooldownMs,
        message: `camel: bots' messages in channel ${channel} pause for ${Math.round(cooldownMs / MINUTE)} min: more than ${channelPerMinute} were delivered to bots there in a minute `
          + "(the platform's limit against bots looping each other). People's messages still arrive",
      });
      return [];
    }
    const admitted: string[] = [];
    for (const bot of bots) {
      const pairKey = `pair:${channel}:${author.key}>${bot}`;
      if (this.#isPaused(pairKey, now)) continue;
      const times = this.#window(pairKey, now);
      if (times.length >= pairPerMinute) {
        this.#paused.set(pairKey, now + cooldownMs);
        const who = author.camelBot ? `bot ${author.camelBot}` : author.key.replace(":", " ");
        this.#tripped({
          scope: "pair", channel, author: author.key, bots: [bot], until: now + cooldownMs,
          message: `camel: messages from ${who} in channel ${channel} pause for ${Math.round(cooldownMs / MINUTE)} min for this bot: more than ${pairPerMinute} reached it in a minute `
            + "(the platform's limit against bots looping each other). People's messages still arrive",
        });
        continue;
      }
      times.push(now);
      this.#sent.set(pairKey, times);
      admitted.push(bot);
    }
    if (admitted.length) {
      const times = this.#window(channelKey, now);
      times.push(now);
      this.#sent.set(channelKey, times);
    }
    return admitted;
  }
}

/** The node's breaker when routing isn't given one (tests, tools). */
let shared: BotChatBreaker | null = null;
export const defaultBreaker = () => (shared ??= new BotChatBreaker());
