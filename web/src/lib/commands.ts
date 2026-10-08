import type { Bot } from "@/api/types";
import { slugName } from "@/lib/naming";

/**
 * A command as people type it in Discord. On Camel's shared app every bot's commands sit under its name
 * (`/mochi roll`); on the bot's own Discord app they're top-level (`/roll`). Always lowercase, like Discord's.
 */
export function commandText(bot: Pick<Bot, "name" | "app">, command: string): string {
  const name = command.trim().toLowerCase();
  return bot.app ? `/${name}` : `/${slugName(bot.name)} ${name}`;
}
