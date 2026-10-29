import type { MadeWith } from "@/api/types";

/** A day as the switch's line says it: "Nov 28", in the viewer's time zone (`timeZone` for tests). */
export const shortDate = (iso: string, timeZone?: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(timeZone ? { timeZone } : {}) });

/**
 * The one line under "Show “Made with camelAI”" in a bot's Settings (docs/paid-credits.md): what it costs, why it's
 * off, or why it came back. With camelBot Plus, it covers up to `plan.of` bots for free, and says how many are used.
 */
export function madeWithNote(madeWith: MadeWith, timeZone?: string): string {
  const plan = madeWith.plan ?? null;
  const room = plan !== null && plan.used < plan.of;
  if (madeWith.why === "plan") return `Included in camelBot Plus (${plan ? `${plan.used} of ${plan.of}` : "up to 3"} bots).`;
  if (madeWith.why === "paid" && madeWith.until) {
    return `Off until ${shortDate(madeWith.until, timeZone)}. ${room ? "Then camelBot Plus covers it." : "Renews from your credits."}`;
  }
  if (plan && room) return `Turning it off is free with camelBot Plus. You've used ${plan.used} of ${plan.of} bots.`;
  const full = plan ? `camelBot Plus covers ${plan.of} bots, and all ${plan.of} are in use. ` : "";
  if (madeWith.why === "short") return `${full}It's back on. There weren't enough credits to renew it.`;
  // Switched back on with paid days left: off again costs nothing until they end.
  if (madeWith.until) return `${full}Turning it off is free until ${shortDate(madeWith.until, timeZone)}, then 100 credits every 30 days.`;
  if (plan) return `${full}This one costs 100 credits every 30 days.`;
  return "Turning it off costs 100 credits every 30 days for this bot. It's free on up to 3 bots with camelBot Plus.";
}

/**
 * What turning the line off costs, as the note says it (the switch sends it as `expect`, so the server never charges
 * another price): free with a free place in camelBot Plus or paid days left, else 100 credits.
 */
export function madeWithPrice(madeWith: MadeWith): 0 | 100 {
  const plan = madeWith.plan ?? null;
  return (plan !== null && plan.used < plan.of) || madeWith.until ? 0 : 100;
}

/** Whether Discord shows the line at the end of this bot's About me: always without paid credits (no `madeWith`). */
export const madeWithShown = (bot: { madeWith?: MadeWith | undefined }) => bot.madeWith?.shown !== false;

/** The server's words when there weren't enough credits, without the store's address at the end (a link shows it). */
export const withoutStoreAddress = (message: string) => message.replace(/:\s*https:\/\/\S+$/, ".");
