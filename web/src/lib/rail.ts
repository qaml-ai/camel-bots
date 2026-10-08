import type { Bot } from "@/api/types";
import { statusLine, type StatusDot } from "./status";

/** A bot as the Discord-style UI's rail shows it (docs/discord-ui.md). */
export interface RailBot {
  id: string;
  name: string;
  /** Its own Discord app's picture, when it has one; else it shows `emoji`. */
  picture: string | null;
  emoji: string;
  /** Green when live, yellow when it needs you, else none. */
  dot: StatusDot | null;
  /** The status under its name in the tooltip: "Live in #dice-tower", "Needs a new token". */
  status: string;
  /** What screen readers hear for its icon: "mochi, Live in #dice-tower". */
  label: string;
}

/** `appServers`: the servers its own app is in, once known, so it says "Not answering in #tavern" as its page does. */
export function railBot(bot: Pick<Bot, "id" | "name" | "avatarEmoji" | "status" | "bindings" | "releasedVersion" | "draftChanged" | "app">, appServers?: readonly string[]): RailBot {
  const { text, dot } = statusLine(bot, appServers);
  return { id: bot.id, name: bot.name, picture: bot.app?.avatarUrl ?? null, emoji: bot.avatarEmoji, dot, status: text, label: `${bot.name}, ${text}` };
}
