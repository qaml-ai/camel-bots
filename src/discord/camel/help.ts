/** `/camel help`: an immediate guide, even before someone has made a bot. No builder or bot state is needed. */
import { OptionType } from "../api.ts";
import type { CamelSubcommand } from "./index.ts";

export function helpCommand(publicUrl: string): CamelSubcommand {
  const content = [
    "**camel bots** builds Discord bots from your ideas.",
    "",
    "• `/camel create [idea]` — build a new bot by chatting with camel-builder in your DMs.",
    "• `/camel add bot:<your bot>` — add one of your bots to the server channel you're in.",
    "• `/camel remove bot:<bot>` — remove a bot from this channel only. It stays in its other channels.",
    "• `/camel help` — show this guide.",
    "",
    "Create and help work in servers and DMs. Add and remove need a server channel and Manage Server, Manage Channels or Administrator permission.",
    "Once a bot is added, type `/` in its channel to see its commands.",
    "",
    `Build and manage your bots: ${publicUrl}`,
    "Get help from the team: https://discord.gg/7aMc7s9V3h",
  ].join("\n");
  return {
    def: { type: OptionType.SUB_COMMAND, name: "help", description: "Learn how to create, add and remove bots, or get help" },
    async run() { return content; },
  };
}
