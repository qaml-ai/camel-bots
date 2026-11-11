import { translate as translateText } from "@/i18n";
import type { Binding } from "@/api/types";

/** What `bind` and `unbind` take for every channel of a server (a binding with `allChannels`). */
export const ALL_CHANNELS = "all";

/** A binding's key among a bot's: its channel, or its server's where it hears every channel. */
export const bindingKey = (binding: Pick<Binding, "guildId" | "channelId">) => binding.channelId ?? `${ALL_CHANNELS}:${binding.guildId}`;

/** Where a binding is, in words: "#general", or "all channels of Dice Goblins". */
export const placeText = (binding: Pick<Binding, "guildName" | "channelName" | "allChannels">) =>
  binding.allChannels ? translateText("all channels of {value1}", { value1: String(binding.guildName) }) : `#${binding.channelName}`;

/** What the warning before every channel says: what it reads, and what that costs. */
export const allChannelsWarning = (bot: string, app: string, server: string) =>
  translateText("{value1} reads every message in every channel {value2} can view in {value3}, channels made later too. Each one runs its code, and its AI uses its owner’s shared free AI, then their credits.", { value1: String(bot), value2: String(app), value3: String(server) });

/** A bot's own places: its entries without the servers other people added it to with its public link (`other`). */
export const ownBindings = <B extends Pick<Binding, "other">>(bindings: readonly B[]): B[] => bindings.filter((binding) => !binding.other);

/** How many servers other people added it to with its public link: two channels in one such server are one server. */
export const otherServers = (bindings: readonly Pick<Binding, "guildId" | "other">[]): number =>
  new Set(bindings.filter((binding) => binding.other).map((binding) => binding.guildId)).size;

/** That count in words: "1 other server", "3 other servers". */
export const otherServersText = (count: number) =>
  count === 1 ? translateText("1 other server") : translateText("{value1} other servers", { value1: String(count) });
