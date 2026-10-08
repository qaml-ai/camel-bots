import type { Bot, BotApp } from "@/api/types";
import { commandText } from "./commands";
import { nameFromApp, slugName, uniqueName } from "./naming";

type NamedBot = Pick<Bot, "name" | "app">;

/** One way people reach a bot: what they type, and when. */
export interface UseLine {
  text: string;
  note: string;
}

/**
 * "How people use it", as the server routes messages (src/discord: `addresses`): its commands (`commandText`), and its
 * name at the start of a message. On Camel's app that's its name ("mochi, roll"); on its own app, people @mention it,
 * or start with the app's name as Discord shows it, then a comma ("Pebble, poll"). `command`: its first command.
 */
export function howToUse(bot: NamedBot, command: string | null): UseLine[] {
  const lines: UseLine[] = [];
  if (command) lines.push({ text: commandText(bot, command), note: "its commands" });
  const ask = command ?? "hi";
  if (bot.app) {
    lines.push({ text: `@${bot.app.name} ${ask}`, note: "mention it, anywhere it's in" });
    lines.push({ text: `${bot.app.name}, ${ask}`, note: "or say its name first" });
  } else {
    lines.push({ text: `${bot.name}, ${ask}`, note: "say its name first, anywhere in those servers" });
  }
  return lines;
}

const RESERVED = ["camel", "help", "settings"];

/**
 * What's wrong with a new name on Camel's app, said only when something is: the name is also its command, so it's
 * made lowercase (`slugName`), and it can't be one of Camel's own words or another of the person's bots. A clash with
 * someone else's bot in one of its servers only the server knows (409), and says.
 */
export function handleProblem(typed: string, others: readonly string[]): string | null {
  const name = slugName(typed);
  if (!typed.trim()) return null;
  if (!name) return "Use letters, digits, - or _.";
  if (RESERVED.includes(name)) return `${name} is one of Camel's own words. Pick another name.`;
  if (others.includes(name)) return `You already have a bot called ${name}.`;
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
  return {
    name,
    renamed: name !== bot.name,
    from: bot.app?.name ?? "camel",
    to: to?.name ?? "camel",
    command: command ? { before: commandText(bot, command), after: commandText(after, command) } : null,
  };
}
