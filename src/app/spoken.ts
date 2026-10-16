/**
 * A bot's reply as it is spoken in a voice call (src/app/voice.ts): what a person hears should be the words, not the
 * markup. Code blocks, links' addresses, custom emoji and timestamps go; markdown marks go and their words stay;
 * mentions become the names they show; an embed is its title and description, a layout its text. What is spoken is
 * the first sentences up to SPOKEN_LIMITS.characters: the rest stays in the written message.
 */

import type { OutgoingMessage, Snowflake } from "../types.ts";

export const SPOKEN_LIMITS = Object.freeze({ characters: 400 });

/** The voice replies modes (the manifest's `voiceReplies`): spoken and written (the default), spoken only, written only. */
export type VoiceReplies = "both" | "speak" | "text";

/** The ids a message mentions, by kind, to name before it is spoken. */
export function mentionedIds(text: string): { users: Snowflake[]; channels: Snowflake[]; roles: Snowflake[] } {
  const ids = (pattern: RegExp) => [...new Set([...text.matchAll(pattern)].map(match => match[1]!))];
  return { users: ids(/<@!?(\d{17,20})>/g), channels: ids(/<#(\d{17,20})>/g), roles: ids(/<@&(\d{17,20})>/g) };
}

/** The words of a message, before they are made speakable: its content, an embed's title and description, a layout's text. */
export function messageWords(message: OutgoingMessage | string): string {
  if (typeof message === "string") return message;
  if (message.layout) return message.layout.flatMap(layoutWords).join("\n");
  const embeds = (message.embeds ?? []).flatMap(embed => [embed.title, embed.description].filter((part): part is string => typeof part === "string"));
  return [message.content ?? "", ...embeds].filter(Boolean).join("\n");
}

function layoutWords(component: NonNullable<OutgoingMessage["layout"]>[number]): string[] {
  if (component.type === "text") return [component.content];
  if (component.type === "section") return [component.text].flat();
  if (component.type === "container") return component.components.flatMap(layoutWords);
  return [];
}

/**
 * `text` as it is said: markup gone, mentions named (`names` by id; unknown ones as "someone", "a channel", "a role"),
 * and cut to the first sentences that fit `limit` (one longer sentence is cut at a word, with an ellipsis).
 */
export function spokenText(text: string, names: ReadonlyMap<Snowflake, string> = new Map(), limit: number = SPOKEN_LIMITS.characters): string {
  const words = text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/<a?:(\w+):\d{17,20}>/g, " ")
    .replace(/<t:\d+(:[a-zA-Z])?>/g, " ")
    .replace(/<@!?(\d{17,20})>/g, (_, id: string) => names.get(id) ?? "someone")
    .replace(/<@&(\d{17,20})>/g, (_, id: string) => names.get(id) ?? "a role")
    .replace(/<#(\d{17,20})>/g, (_, id: string) => names.get(id) ?? "a channel")
    .replace(/@(everyone|here)\b/g, "everyone")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<?https?:\/\/[^\s<>]*[^\s<>.,;:!?)]>?/g, " ")
    .replace(/\|\|[\s\S]*?\|\|/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>{1,3}|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/[*_~|`]{2,}/g, " ")
    .replace(/\s*\n\s*/g, ". ")
    .replace(/\s+/g, " ")
    .replace(/(\.\s*){2,}/g, ". ")
    .replace(/\s+([.,!?;:])/g, "$1")
    .trim()
    .replace(/^[.\s]+/, "");
  if (words.length <= limit) return words;
  const sentences = words.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [words];
  let said = "";
  for (const sentence of sentences) {
    if ((said + sentence).trim().length > limit) break;
    said += sentence;
  }
  if (said.trim()) return said.trim();
  const cut = words.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 1)).trim()}…`;
}

/** What a speech event's replies need to be spoken as well as (or instead of) written. */
export interface SpokenReplies {
  mode: VoiceReplies;
  /** Speak these words in the bot's call (ctx.voice.say's path). */
  say(text: string): Promise<unknown>;
  /** Names for the ids a reply mentions (people by their name in the server, channels, roles). */
  names(ids: ReturnType<typeof mentionedIds>): Promise<Map<Snowflake, string>>;
  /** A warning in the event's logs: a reply written but not spoken. */
  warn(message: string): void;
}

/**
 * A Discord host whose `reply` is also spoken in the call (`both`), only spoken (`speak`), or only written (`text`):
 * for a speech event of a bot that talks. A private (ephemeral) reply is never spoken; one with nothing to say is only
 * written. Everything else is the host's own.
 */
export function speakingReplies<D extends { reply(event: any, message: OutgoingMessage | string): Promise<{ id: Snowflake | null }> }>(discord: D, spoken: SpokenReplies): D {
  const reply = async (event: unknown, message: OutgoingMessage | string): Promise<{ id: Snowflake | null }> => {
    const ephemeral = typeof message === "object" && message !== null && message.ephemeral === true;
    if (spoken.mode === "text" || ephemeral) return discord.reply(event, message);
    const words = messageWords(message);
    const text = spokenText(words, await spoken.names(mentionedIds(words)));
    if (!text) return discord.reply(event, message);
    if (spoken.mode === "speak") {
      await spoken.say(text);
      return { id: null };
    }
    const written = await discord.reply(event, message);
    try { await spoken.say(text); }
    catch (error) { spoken.warn(`ctx.reply: written in the voice channel's chat but not spoken: ${(error as Error).message}`); }
    return written;
  };
  return new Proxy(discord, {
    get(target, property) {
      if (property === "reply") return reply;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
