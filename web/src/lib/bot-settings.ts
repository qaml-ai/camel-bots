import { translate as translateText } from "@/i18n";
import { newNameRefusal } from "@shared/known-names";
import type { Bot, BotApp } from "@/api/types";
import { commandText } from "./commands";
import { nameFromApp, slugName, uniqueName } from "./naming";

type NamedBot = Pick<Bot, "name" | "app">;

/** One way people reach a bot: what they type, and when. */
export interface UseLine {
  text: string;
  note: string;
}

/** How people reach a bot, and what would add a way (`note`, with its example). */
export interface HowToUse {
  lines: UseLine[];
  /** Its own app with Message Content off: turning it on lets people start with its name too. */
  nameNeedsContent: string | null;
  /** It reads messages: replying to one of its messages reaches it. */
  replies: boolean;
}

/**
 * "How people use it", as the server routes messages (src/discord: `addresses`). Its commands (`commandText`) always;
 * messages only when it has a `message` handler (`reads`, from check's handlers). Then on Camel's app people start with
 * its name ("mochi, roll"); on its own app they @mention it, or start with the app's name as Discord shows it and a
 * comma ("Pebble, poll"), which needs the app's Message Content intent (`content`): without it Discord only sends a
 * bot messages that mention it or reply to it. `command`: its first command.
 */
export function howToUse(bot: NamedBot, command: string | null, { reads, content }: { reads: boolean; content: boolean }): HowToUse {
  const lines: UseLine[] = [];
  if (command) lines.push({ text: commandText(bot, command), note: translateText("its commands") });
  if (!reads) return { lines, nameNeedsContent: null, replies: false };
  const ask = command ?? "hi";
  if (!bot.app) {
    lines.push({ text: `${bot.name}, ${ask}`, note: translateText("say its name first, anywhere in those servers") });
    return { lines, nameNeedsContent: null, replies: true };
  }
  lines.push({ text: `@${bot.app.name} ${ask}`, note: translateText("mention it, anywhere it's in") });
  const byName = `${bot.app.name}, ${ask}`;
  if (content) lines.push({ text: byName, note: translateText("or say its name first") });
  return { lines, nameNeedsContent: content ? null : byName, replies: true };
}

const RESERVED = ["camel", "help", "settings"];

/**
 * What's wrong with a new name on Camel's app, said only when something is: the name is also its command, so it's
 * made lowercase (`slugName`), and it can't be one of Camel's own words, a known one (a popular bot's, or Discord's or
 * camel's own: `@shared/known-names`), or another of the person's bots. A clash with someone
 * else's bot in one of its servers only the server knows (409), and says. `current`, the name it has, stays even when
 * it's a known one, however it's written.
 */
export function handleProblem(typed: string, others: readonly string[], current?: string): string | null {
  const name = slugName(typed);
  if (!typed.trim()) return null;
  if (!name) return translateText("Use letters, digits, - or _.");
  if (RESERVED.includes(name)) return translateText("{value1} is one of Camel's own words. Pick another name.", { value1: String(name) });
  const known = newNameRefusal(name, current);
  if (known) return known.text;
  if (others.includes(name)) return translateText("You already have a bot called {value1}.", { value1: String(name) });
  return null;
}

/** What switching a bot to another Discord app (`to`, or Camel's app when null) changes, before it does. */
export interface SwitchPlan {
  /** Its name after: under its own app the bot is named after the app; back on Camel's app it keeps its name. */
  name: string;
  renamed: boolean;
  /** Who its replies come from, before and after. */
  from: string;
  to: string;
  /** Its first command, as people type it, before and after (when it has one). */
  command: { before: string; after: string } | null;
}

export function switchPlan(bot: NamedBot, to: Pick<BotApp, "id" | "name"> | null, command: string | null, otherNames: readonly string[]): SwitchPlan {
  const name = to ? uniqueName(nameFromApp(to.name), otherNames) : bot.name;
  const after: NamedBot = { name, app: to ? { id: to.id, name: to.name, avatarUrl: null, status: "ready" } : null };
  const before = command ? commandText(bot, command) : null;
  const then = command ? commandText(after, command) : null;
  return {
    name,
    renamed: name !== bot.name,
    from: bot.app?.name ?? "camel",
    to: to?.name ?? "camel",
    // Only when they change (from one of its apps to another, they don't).
    command: before && then && before !== then ? { before, after: then } : null,
  };
}
