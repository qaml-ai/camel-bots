import type { MeCredits } from "@/api/types";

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

/** Opens Discord's store, where credits are bought, in a new tab. */
export const openStore = (store: string) => void window.open(store, "_blank", "noopener");

/**
 * The toast's Buy credits for a message camel-builder turned away because its free AI is used up (the server's 429
 * `free_ai_used`, sent only while paid credits are on); none for anything else, the day's cap (`credit_day_limit`) too.
 */
export function buyCreditsAction(error: unknown, credits: MeCredits): { action: { label: string; onClick: () => void } } | undefined {
  const code = typeof error === "object" && error && "code" in error ? (error as { code?: unknown }).code : undefined;
  return credits && code === "free_ai_used" ? { action: { label: "Buy credits", onClick: () => openStore(credits.store) } } : undefined;
}
