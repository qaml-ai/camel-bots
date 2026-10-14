import type { ChatMessage, ToolPart } from "@camelai/run/chat";
import { findMentions } from "./mentions";
import { splitPreviewNews } from "./preview-news";

/** A bot as the chat knows it: its id, and its name (its @handle). */
export interface BotRef {
  id: string;
  name: string;
}

/** A bot by its id or name (with or without @), as one of these bots' id. */
export const byRef = (bots: readonly BotRef[], ref: unknown): string | null => {
  if (typeof ref !== "string" || !ref) return null;
  const name = ref.replace(/^@/, "").toLowerCase();
  return bots.find((bot) => bot.id === ref || bot.name.toLowerCase() === name)?.id ?? null;
};

/**
 * The bot one of camel-builder's calls is about: its result names it (`bot: {id, name}`, first in every `bot__*`
 * result); until it has one, its `bot` argument does, by id or name. A call that failed (or didn't run) isn't about
 * the bot it asked for. Not its own tools (camelRun's file tools, `ask_user`): null.
 */
export function partBot(part: ToolPart, bots: readonly BotRef[]): string | null {
  if (!part.name.startsWith("bot__")) return null;
  const named = (part.result?.data as { bot?: { id?: unknown } } | undefined)?.bot?.id;
  return byRef(bots, named) ?? (part.state === "error" ? null : byRef(bots, part.args?.bot));
}

/**
 * The bot the chat is about now (docs/discord-ui.md; the builder's client contract): the newest thing that names one,
 * whether one of camel-builder's calls or a message the person sent @mentioning it; else the bot camel-builder has open
 * (`GET /api/builder`'s `openBot`). Null when nothing names one of these bots.
 */
export function chatBot(messages: readonly ChatMessage[], bots: readonly BotRef[], openBot: string | null): string | null {
  const names = bots.map((bot) => bot.name);
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user") {
      // The person's own words: not the test channel's news before them, which names bots too.
      const mention = findMentions(splitPreviewNews(message.text).text, names).at(-1);
      if (mention) return byRef(bots, mention.name);
      continue;
    }
    for (let at = message.parts.length - 1; at >= 0; at--) {
      const part = message.parts[at];
      const found = part.type === "tool" ? partBot(part, bots) : null;
      if (found) return found;
    }
  }
  return byRef(bots, openBot);
}

/**
 * The bot the test panel shows: the one pinned there, else the one being @mentioned in the message box (the last one
 * typed), else the one the chat is about, else the first of the person's bots.
 */
export function panelBot(input: { bots: readonly BotRef[]; pinned: string | null; typing: string; chat: string | null }): string | null {
  const { bots, pinned, typing, chat } = input;
  const mentioned = findMentions(typing, bots.map((bot) => bot.name)).at(-1);
  return byRef(bots, pinned) ?? (mentioned ? byRef(bots, mentioned.name) : null) ?? byRef(bots, chat) ?? bots[0]?.id ?? null;
}
