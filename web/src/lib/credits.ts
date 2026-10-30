import type { MeCredits } from "@/api/types";
import { creditsOfCostUsd } from "@shared/paywall";

/**
 * Paid AI credits as the web app shows them (the server's docs/paid-credits.md): bought in Discord's store, a link
 * opened in a new tab. /api/me's `credits` is null while they are off, and then none of this shows.
 */

/**
 * The account menu's line for what they hold: "Credits: 1,240"; null when it couldn't be read just now. Below zero they
 * owe credits from a refunded purchase they had already spent, which their next purchase pays first.
 */
export function creditsLine(credits: NonNullable<MeCredits>): string | null {
  if (credits.balance === null) return null;
  if (credits.balance < 0) return `You owe ${(-credits.balance).toLocaleString("en-US")} credits from a refund. Your next purchase pays them first.`;
  return `Credits: ${credits.balance.toLocaleString("en-US")}`;
}

/** A day as the menu says it: "Nov 28" (UTC, as the plan's months run). */
const shortDay = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** The account menu's line for their monthly plan: "Monthly plan: 300 left, renews Nov 28" (or "ends Nov 28"); null without one. */
export function planLine(credits: NonNullable<MeCredits>): string | null {
  const plan = credits.plan;
  if (!plan) return null;
  const when = plan.renewsAt ? `, renews ${shortDay(plan.renewsAt)}` : plan.endsAt ? `, ends ${shortDay(plan.endsAt)}` : "";
  return `Monthly plan: ${plan.left.toLocaleString("en-US")} left${when}`;
}

const whole = (n: number) => Math.round(n).toLocaleString("en-US");

/** AI at raw cost as people read it, never as money: "3 credits", "under 1 credit", "0 credits". */
export function costInCredits(usd: number): string {
  const credits = creditsOfCostUsd(usd);
  if (credits <= 0) return "0 credits";
  if (credits < 1) return "under 1 credit";
  return Math.round(credits) === 1 ? "1 credit" : `${whole(credits)} credits`;
}

/** The test channel's line: "AI today: 12 of 175 credits"; past the free amount, what the day has used. */
export function aiTodayLine(budget: { spentUsd: number; dailyUsd: number }): string {
  return budget.spentUsd > budget.dailyUsd ? `AI today: ${whole(creditsOfCostUsd(budget.spentUsd))} credits` : `AI today: ${whole(creditsOfCostUsd(budget.spentUsd))} of ${whole(creditsOfCostUsd(budget.dailyUsd))} credits`;
}
