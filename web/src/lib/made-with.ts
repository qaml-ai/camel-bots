import type { MadeWith } from "@/api/types";
import { translate } from "@/i18n";
import { TIER_LIMITS } from "@shared/tiers";

/** A day as the switch's line says it: "Nov 28", in the viewer's time zone (`timeZone` for tests). */
export const shortDate = (iso: string, timeZone?: string, locale = "en-US") =>
  new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", ...(timeZone ? { timeZone } : {}) }).format(new Date(iso));

/**
 * The one line under "Show “Made with camelAI”" in a bot's Settings (docs/paid-credits.md): what it costs (the
 * server's `price`, which the switch sends back as `expect`), why it's off, or why it came back. With camelBot Plus,
 * it covers up to `plan.of` bots for free and says how many are used. With camelBot Pro (`plan.of === null`), it covers
 * all bots for free.
 */
export function madeWithNote(madeWith: MadeWith, timeZone?: string, locale = "en-US"): string {
  const plan = madeWith.plan ?? null;
  const isPro = plan !== null && plan.of === null;
  const room = plan !== null && (plan.of === null || plan.used < plan.of);
  const number = (value: number) => new Intl.NumberFormat(locale).format(value);
  if (madeWith.why === "plan") {
    if (isPro) return "Included in camelBot Pro on all bots.";
    return plan
      ? translate("Included in camelBot Plus ({used} of {total} bots).", { used: number(plan.used), total: number(plan.of!) })
      : translate("Included in camelBot Plus (up to {bots} bots).", { bots: number(TIER_LIMITS.plus.madeWithFreeBots!) });
  }
  if (madeWith.why === "paid" && madeWith.until) {
    const until = translate("Off until {date}.", { date: shortDate(madeWith.until, timeZone, locale) });
    if (isPro) return `${until} Then camelBot Pro covers it.`;
    return `${until} ${room ? translate("Then camelBot Plus covers it.") : translate("Renews from your credits.")}`;
  }
  if (madeWith.why === "paying") return translate("A payment for this bot is still going through. Try again in a few minutes.");
  if (madeWith.price === 0) {
    if (isPro) return "Turning it off is free on all bots with camelBot Pro.";
    if (plan && room) return translate("Turning it off is free with camelBot Plus. You've used {used} of {total} bots.", { used: number(plan.used), total: number(plan.of!) });
    // Switched back on with paid days left: off again costs nothing until they end.
    if (madeWith.until) return translate("Turning it off is free until {date}, then {credits} credits every 30 days.", { date: shortDate(madeWith.until, timeZone, locale), credits: number(100) });
    return translate("Turning it off is free.");
  }
  const full = plan && plan.of !== null ? translate("camelBot Plus covers {count} bots, and all {count} are in use. ", { count: number(plan.of) }) : "";
  if (madeWith.why === "short") return `${full}${translate("It's back on. There weren't enough credits to renew it.")}`;
  if (plan && plan.of !== null) return `${full}${translate("This one costs {credits} credits every 30 days.", { credits: number(100) })}`;
  return translate("Turning it off costs {credits} credits every 30 days for this bot. It's free on up to {bots} bots with camelBot Plus.", { credits: number(100), bots: number(TIER_LIMITS.plus.madeWithFreeBots!) });
}

/** Whether Discord shows the line at the end of this bot's About me: always without paid credits (no `madeWith`). */
export const madeWithShown = (bot: { madeWith?: MadeWith | undefined }) => bot.madeWith?.shown !== false;

/** The server's words when there weren't enough credits, without the store's address at the end (a link shows it). */
export const withoutStoreAddress = (message: string) => message.replace(/:\s*https:\/\/\S+$/, ".");
