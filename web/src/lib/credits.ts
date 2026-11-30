import type { MeCredits } from "@/api/types";
import { creditsOfCostUsd } from "@shared/paywall";
import { translate } from "@/i18n";

/**
 * Paid AI credits as the web app shows them (the server's docs/paid-credits.md): bought in Discord's store or web
 * checkout. /api/me's `credits` is null while paid credits are off, and then none of this shows.
 */

/**
 * The account menu's line for what they hold: "Credits: 1,240"; null when it couldn't be read just now. Below zero they
 * owe credits from a refunded purchase they had already spent, which their next purchase pays first.
 */
const number = (value: number, locale: string) => new Intl.NumberFormat(locale).format(value);
export function creditsLine(credits: NonNullable<MeCredits>, locale = "en-US"): string | null {
  if (credits.balance === null) return null;
  if (credits.balance < 0) return translate("You owe {count} credits from a refund. Your next purchase pays them first.", { count: number(-credits.balance, locale) });
  return translate("Credits: {count}", { count: number(credits.balance, locale) });
}

/** A day as the menu says it: "Nov 28" (UTC, as the plan's months run). */
const shortDay = (iso: string, locale: string) => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(iso));

/** The account menu's line for their monthly plan: "camelBot Pro: 2,200 left, renews Nov 28" (or "ends Nov 28"); null without one. */
export function planLine(credits: NonNullable<MeCredits>, locale = "en-US"): string | null {
  const plan = credits.plan;
  if (!plan) return null;
  const when = plan.renewsAt ? translate(", renews {date}", { date: shortDay(plan.renewsAt, locale) }) : plan.endsAt ? translate(", ends {date}", { date: shortDay(plan.endsAt, locale) }) : "";
  if (plan.tier === "pro") return translate("camelBot Pro: {count} left{when}", { count: number(plan.left, locale), when });
  return translate("Monthly plan: {count} left{when}", { count: number(plan.left, locale), when });
}

const whole = (n: number, locale: string) => number(Math.round(n), locale);

/** AI at raw cost as people read it, never as money: "3 credits", "under 1 credit", "0 credits". */
export function costInCredits(usd: number, locale = "en-US"): string {
  const credits = creditsOfCostUsd(usd);
  if (credits <= 0) return translate("0 credits");
  if (credits < 1) return translate("under 1 credit");
  return Math.round(credits) === 1 ? translate("1 credit") : translate("{count} credits", { count: whole(credits, locale) });
}

/**
 * The test channel's line: what is used of the free AI ("AI today: 12 of 60 used"); past the day's free amount, what the
 * day has used. For an account without limits (`unlimited`, /api/me's), only what has been used, today or this month.
 */
export function aiTodayLine(budget: { spentUsd: number; dailyUsd: number }, locale = "en-US", period: "day" | "month" = "day", unlimited = false): string {
  const spent = whole(creditsOfCostUsd(budget.spentUsd), locale);
  if (unlimited) return translate(period === "month" ? "AI this month: {spent} credits" : "AI today: {spent} credits", { spent });
  if (period === "day" && budget.spentUsd > budget.dailyUsd) return translate("AI today: {spent} credits", { spent });
  return translate(period === "month" ? "Free AI this month: {spent} of {limit} used" : "AI today: {spent} of {limit} used",
    { spent, limit: whole(creditsOfCostUsd(budget.dailyUsd), locale) });
}
