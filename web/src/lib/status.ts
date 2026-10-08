import type { Bot } from "@/api/types";

/** Shown only when it means something: green when live, yellow when the bot needs you. */
export type StatusDot = "green" | "yellow";

export interface StatusLine {
  /** "Live in #dice-tower +2", "Paused", "Draft", or what needs fixing. */
  text: string;
  dot: StatusDot | null;
  /** "Unpublished changes" when the draft differs from what's in Discord; never for a bot that was never published. */
  changes: string | null;
}

/**
 * A bot's status, as one line beside its name, in the prototype's words (docs/discord-ui.md). The API's `error` (its
 * latest event failed) shows as live: it's still answering, and the failure shows where its activity does.
 */
export function statusLine(bot: Pick<Bot, "status" | "bindings" | "releasedVersion" | "draftChanged" | "app">): StatusLine {
  const changes = bot.releasedVersion !== null && bot.draftChanged ? "Unpublished changes" : null;
  if (bot.app?.status === "needs_token") return { text: "Needs a new token", dot: "yellow", changes };
  if (bot.app?.status === "disabled") return { text: "Discord app turned off", dot: "yellow", changes };
  if (bot.status === "paused") return { text: "Paused", dot: null, changes };
  if (bot.status === "draft") return { text: "Draft", dot: null, changes };
  const [first, ...rest] = bot.bindings;
  const text = first ? `Live in #${first.channelName}${rest.length ? ` +${rest.length}` : ""}` : "Live";
  return { text, dot: "green", changes };
}
