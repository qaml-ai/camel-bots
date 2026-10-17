import type { Binding } from "@/api/types";

/** What `bind` and `unbind` take for every channel of a server (a binding with `allChannels`). */
export const ALL_CHANNELS = "all";

/** A binding's key among a bot's: its channel, or its server's where it hears every channel. */
export const bindingKey = (binding: Pick<Binding, "guildId" | "channelId">) => binding.channelId ?? `${ALL_CHANNELS}:${binding.guildId}`;

/** Where a binding is, in words: "#general", or "all channels of Dice Goblins". */
export const placeText = (binding: Pick<Binding, "guildName" | "channelName" | "allChannels">) =>
  binding.allChannels ? `all channels of ${binding.guildName}` : `#${binding.channelName}`;

/** What the warning before every channel says: what it reads, and what that costs. */
export const allChannelsWarning = (bot: string, app: string, server: string) =>
  `${bot} reads every message in every channel ${app} can view in ${server}, channels made later too. Each one runs its code, and any AI it uses on them counts toward its daily AI budget.`;
