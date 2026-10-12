import type { BotBudget } from "@/api/types";

/** Dollars as people read them: "$1", "$2.50", "$0.42" (a cent at least, once something was spent). */
export function usdText(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  const cents = Math.round(usd * 100);
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}

/** "5 h", "40 min": how long until `resetsAt`. */
export function resetsIn(resetsAt: string, now = Date.now()): string {
  const minutes = Math.max(1, Math.ceil((new Date(resetsAt).getTime() - now) / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/** The budgets offered to raise it to: steps above `current`, up to the cap (the cap itself always one). */
export function budgetSteps(current: number, max: number): number[] {
  const steps = [1, 2, 3, 5, 10, 15, 20, 25, 50, 100].filter((step) => step > current && step < max);
  return max > current ? [...steps, max] : steps;
}

/** "AI use today: $0.42 of $1 (resets in 5 h)". */
export function budgetLine(budget: BotBudget, now = Date.now()): string {
  return `AI use today: ${usdText(budget.usedUsd)} of ${usdText(budget.dailyUsd)} (resets in ${resetsIn(budget.resetsAt, now)})`;
}

/** What stops its AI, in words, for the notice; null while it can still spend. */
export function budgetStopped(budget: BotBudget, name: string, now = Date.now()): string | null {
  if (budget.stopped === "owner")
    return `${name}'s AI replies are failing: your bots together used today's ${usdText(budget.owner.maxUsd)} AI limit. It resets in ${resetsIn(budget.resetsAt, now)}.`;
  if (budget.stopped === "bot") {
    const more = budget.dailyUsd < budget.maxUsd ? " Raise its budget to keep it going today." : ` That's the most a bot can have; it resets in ${resetsIn(budget.resetsAt, now)}.`;
    return `${name}'s AI replies are failing: it used today's ${usdText(budget.dailyUsd)} AI budget.${more}`;
  }
  return null;
}
