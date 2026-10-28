import type { MadeWith } from "@/api/types";

/** A day as the switch's line says it: "Nov 28", in the viewer's time zone (`timeZone` for tests). */
export const shortDate = (iso: string, timeZone?: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(timeZone ? { timeZone } : {}) });

/**
 * The one line under "Show “Made with camelAI”" in a bot's Settings (docs/paid-credits.md): what it costs, why it's
 * off, or why it came back.
 */
export function madeWithNote(madeWith: MadeWith, timeZone?: string): string {
  if (madeWith.why === "plan") return "Off on all your bots with camelBot Plus.";
  if (madeWith.why === "paid" && madeWith.until) return `Off until ${shortDate(madeWith.until, timeZone)}. Renews from your credits.`;
  if (madeWith.why === "short") return "It's back on: not enough credits to renew.";
  // Switched back on with paid days left: off again costs nothing until they end.
  if (madeWith.until) return `Turning it off is free until ${shortDate(madeWith.until, timeZone)}, then 100 credits every 30 days.`;
  return "Turning it off costs 100 credits every 30 days for this bot. It's free with camelBot Plus.";
}

/** Whether Discord shows the line at the end of this bot's About me: always without paid credits (no `madeWith`). */
export const madeWithShown = (bot: { madeWith?: MadeWith | undefined }) => bot.madeWith?.shown !== false;

/** The server's words when there weren't enough credits, without the store's address at the end (a link shows it). */
export const withoutStoreAddress = (message: string) => message.replace(/:\s*https:\/\/\S+$/, ".");
