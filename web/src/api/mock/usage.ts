import { FREE_TIER } from "@shared/free-tier";
import { creditsForecast } from "@shared/credits-forecast";
import type { CreditsToday } from "../types";
import type { MockState } from "./db";

/**
 * The mock's day of usage (GET /api/credits/today), and the Credits page's (mock/credits.ts) from the same numbers.
 * `?mockUsage=busy|fresh|low|out|nearly` (default busy):
 * - busy: camel-builder 18 of 60 left; the first bot used its free AI and 42 credits; the others 24, 40, 45 left;
 *   1,590 credits at 30 an hour, the reset in 6 hours: they last.
 * - fresh: camel-builder has 60 and every bot has 45; 100 credits, nothing spent from them; the reset in 23 hours.
 * - low: busy's day with 120 credits at 52 an hour: they run out in about 2 hours, before the reset in 6.
 * - out: camel-builder and the first bot used all of theirs and the credits are gone; the next bot has 31 left, the
 *   others 40 and 45; the reset in 42 minutes.
 * - nearly: busy's, with camel-builder at 10 left (the bar shows at a fifth of its free AI or less).
 * Without `mockUsage`, the balance is /api/me's mock one (`?mockCredits=<n>`), so the two always agree.
 */
export const USAGE_SCENARIOS = ["busy", "fresh", "low", "out", "nearly"] as const;
export type UsageScenario = (typeof USAGE_SCENARIOS)[number];

interface Shape {
  hours: number;
  balance: number;
  pace: number;
  /** [left, paid] per pool: camel-builder, then the bots in order (bots past the list have all their free AI). */
  builder: [number, number];
  bots: Array<[number, number]>;
}
const BUSY_BOTS: Array<[number, number]> = [[0, 42], [24, 0], [40, 0], [FREE_TIER.botCredits, 0]];
const SHAPES: Record<UsageScenario, Shape> = {
  busy: { hours: 6, balance: 1590, pace: 30, builder: [18, 0], bots: BUSY_BOTS },
  fresh: { hours: 23, balance: 100, pace: 0, builder: [FREE_TIER.builderCredits, 0], bots: [] },
  low: { hours: 6, balance: 120, pace: 52, builder: [18, 0], bots: BUSY_BOTS },
  out: { hours: 42 / 60, balance: 0, pace: 0, builder: [0, 18], bots: [[0, 42], [31, 0], [40, 0], [FREE_TIER.botCredits, 0]] },
  nearly: { hours: 6, balance: 1590, pace: 30, builder: [10, 0], bots: BUSY_BOTS },
};

export function usageScenario(search: string): { scenario: UsageScenario; explicit: boolean } {
  const asked = new URLSearchParams(search).get("mockUsage");
  const known = USAGE_SCENARIOS.find((scenario) => scenario === asked);
  return { scenario: known ?? "busy", explicit: !!known };
}

/** `balance`: /api/me's mock balance, used unless `mockUsage` names a scenario. */
export function mockCreditsToday(state: MockState, search: string, balance?: number | null, now = Date.now()): CreditsToday {
  const { scenario, explicit } = usageScenario(search);
  const shape = SHAPES[scenario];
  const held = explicit || balance === undefined ? shape.balance : balance;
  const resetsAt = now + shape.hours * 3_600_000;
  const row = (pool: string, [left, paid]: [number, number], free: number) => ({ pool, freeCredits: free, leftCredits: left, usedCredits: free - left, paidCredits: paid });
  const pools = [row("builder", shape.builder, FREE_TIER.builderCredits), ...state.bots.map((entry, index) => row(`bot:${entry.bot.id}`, shape.bots[index] ?? [FREE_TIER.botCredits, 0], FREE_TIER.botCredits))];
  // The server's own forecast (src/shared/credits-forecast.ts).
  const forecast = creditsForecast(held, shape.pace, resetsAt, now);
  return {
    day: new Date(now).toISOString().slice(0, 10),
    resetsAt: new Date(resetsAt).toISOString(),
    balance: held,
    pools,
    pace: shape.pace,
    forecast,
    low: held !== null && held > 0 && !!forecast && !forecast.lastsUntilReset,
  };
}
