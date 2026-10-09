/**
 * `/camel create [idea]`: build a bot by talking to camel-builder in DMs (src/app/builder-dm.ts), without the website.
 * Anyone may, anywhere `/camel` can be used: the camel app DMs them, and their DMs to it go to camel-builder from then
 * on (until they use one of their bots' commands, whose DMs go to that bot).
 */

import type { Snowflake } from "../../types.ts";
import { OptionType, type RawUser } from "../api.ts";
import type { CamelReply, CamelSubcommand } from "./index.ts";

/** What `/camel create` needs: camel-builder's DMs. */
export interface CamelBuilder {
  /** Point the user's DMs at camel-builder and greet them there; `channel`: where they ran it. What to answer them. */
  create(user: RawUser, channel: Snowflake | null, idea?: string): Promise<string>;
}

export function createCommand(builder: CamelBuilder): CamelSubcommand {
  return {
    def: {
      type: OptionType.SUB_COMMAND, name: "create", description: "Build a new bot by chatting with camel-builder in your DMs",
      options: [{ type: OptionType.STRING, name: "idea", description: "What it should do (you can also say it in the DM)", required: false, max_length: 1000 }],
    },
    async run(invocation): Promise<CamelReply> {
      const user = invocation.interaction.member?.user ?? invocation.interaction.user;
      if (!user) return "Discord didn't say who you are. Try again.";
      const idea = typeof invocation.options.idea === "string" ? invocation.options.idea : undefined;
      return builder.create(user, invocation.interaction.channel_id ?? invocation.interaction.channel?.id ?? null, idea);
    },
  };
}
