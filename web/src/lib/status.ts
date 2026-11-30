import { translate as translateText } from "@/i18n";
import type { Bot } from "@/api/types";
import { otherServers, otherServersText, ownBindings, placeText } from "./binding";

/** Shown only when it means something: green when live, yellow when the bot needs you. */
export type StatusDot = "green" | "yellow";

export interface StatusLine {
  /** "Live in #dice-tower +2", "Paused", "Banned by the camelBots team.", "Draft", or what needs fixing. */
  text: string;
  dot: StatusDot | null;
  /** "Unpublished changes" when the draft differs from what's in Discord; never for a bot that was never published. */
  changes: string | null;
}

/**
 * A bot's status, as one line beside its name, in the prototype's words (docs/discord-ui.md). The API's `error` (its
 * latest event failed) shows as live: it's still answering, and the failure shows where its activity does.
 *
 * `appServers`, the servers its own app is in once known, turns a live bot yellow where that app isn't: "Not answering
 * in #tavern".
 */
export function statusLine(bot: Pick<Bot, "status" | "bindings" | "releasedVersion" | "draftChanged" | "app"> & Partial<Pick<Bot, "banned">>, appServers?: readonly string[]): StatusLine {
  // Banned by the team: that says it all. Nothing its owner does turns it back on or publishes it.
  if (bot.banned) return { text: translateText("Banned by the camelBots team."), dot: null, changes: null };
  const changes = bot.releasedVersion !== null && bot.draftChanged ? translateText("Unpublished changes") : null;
  if (bot.app?.status === "deleted") return { text: translateText("Discord app deleted"), dot: "yellow", changes };
  if (bot.app?.status === "needs_token") return { text: translateText("Needs a new token"), dot: "yellow", changes };
  if (bot.app?.status === "disabled") return { text: translateText("Discord app turned off"), dot: "yellow", changes };
  if (bot.status === "paused") return { text: translateText("Paused"), dot: null, changes };
  if (bot.status === "draft") return { text: translateText("Draft"), dot: null, changes };
  const unreached = bot.app && appServers ? bot.bindings.filter((binding) => !appServers.includes(binding.guildId)) : [];
  if (unreached.length) {
    const [first, ...rest] = unreached;
    return { text: translateText("Not answering in {value1}{value2}", { value1: String(placeText(first)), value2: String((rest.length ? ` +${rest.length}` : "")) }), dot: "yellow", changes };
  }
  // The place named is one of its own. A server other people added it to with its public link is one more, however
  // many channels it has there; in such servers only, "Live in 2 other servers".
  const others = otherServers(bot.bindings);
  const [first, ...rest] = ownBindings(bot.bindings);
  const more = rest.length + others;
  const text = first
    ? translateText("Live in {value1}{value2}", { value1: String(placeText(first)), value2: String((more ? ` +${more}` : "")) })
    : others
      ? translateText("Live in {value1}{value2}", { value1: otherServersText(others), value2: "" })
      : translateText("Live");
  return { text, dot: "green", changes };
}
