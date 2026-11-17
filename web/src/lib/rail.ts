import type { Bot } from "@/api/types";
import { pictureColor } from "./create-flow";
import { statusLine, type StatusDot } from "./status";

/** How a bot looks in Camel, wherever it's drawn (BotPicture): a picture, else its emoji on its colour. */
export interface BotFaceInfo {
  /** Its own Discord app's picture, or on Camel's app the one uploaded for it; else it shows `emoji`. */
  picture: string | null;
  emoji: string;
  /** The colour behind its emoji: the one picked, else its emoji's own; null for an emoji with neither. */
  color: string | null;
}

/** A bot's face in Camel: its own app's picture under its own app (its emoji while the app has none), else its own. */
export const faceOf = (bot: Pick<Bot, "avatarEmoji" | "app"> & Partial<Pick<Bot, "avatarColor" | "picture">>): BotFaceInfo => ({
  picture: bot.app ? bot.app.avatarUrl : (bot.picture ?? null),
  emoji: bot.avatarEmoji,
  color: pictureColor(bot.avatarEmoji, bot.avatarColor),
});

/** A bot as the Discord-style UI's rail shows it (docs/discord-ui.md). */
export interface RailBot extends BotFaceInfo {
  id: string;
  name: string;
  /** Green when live, yellow when it needs you, else none. */
  dot: StatusDot | null;
  /** The status under its name in the tooltip: "Live in #dice-tower", "Needs a new token". */
  status: string;
  /** What screen readers hear for its icon: "mochi, Live in #dice-tower". */
  label: string;
}

/** `appServers`: the servers its own app is in, once known, so it says "Not answering in #tavern" as its page does. */
export function railBot(
  bot: Pick<Bot, "id" | "name" | "avatarEmoji" | "status" | "bindings" | "releasedVersion" | "draftChanged" | "app"> & Partial<Pick<Bot, "avatarColor" | "picture" | "banned">>,
  appServers?: readonly string[],
): RailBot {
  const { text, dot } = statusLine(bot, appServers);
  return { id: bot.id, name: bot.name, ...faceOf(bot), dot, status: text, label: `${bot.name}, ${text}` };
}
