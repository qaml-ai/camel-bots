import { creditsForecast } from "@shared/credits-forecast";
import type { CreditsToday } from "../types";
import type { MockState } from "./db";

/**
 * The mock's day of usage (GET /api/credits/today), and the Credits page's (mock/credits.ts) from the same numbers.
 * `?mockUsage=busy|fresh|low|out|nearly` (default busy):
 * - busy: camel-builder 52 of 175 left; the first bot used its free AI and 42 credits; the others 96, 160, 175 left;
 *   1,590 credits at 30 an hour, the reset in 6 hours: they last.
 * - fresh: everyone has all 175; 100 credits, nothing spent from them; the reset in 23 hours.
 * - low: busy's day with 120 credits at 52 an hour: they run out in about 2 hours, before the reset in 6.
 * - out: camel-builder and the first bot used all of theirs and the credits are gone; the next bot has 31 left, the
 *   others 140 and 175; the reset in 42 minutes.
 * - nearly: busy's, with camel-builder at 15 left.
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
const FREE = 175;
const BUSY_BOTS: Array<[number, number]> = [[0, 42], [96, 0], [160, 0], [175, 0]];
const SHAPES: Record<UsageScenario, Shape> = {
  busy: { hours: 6, balance: 1590, pace: 30, builder: [52, 0], bots: BUSY_BOTS },
  fresh: { hours: 23, balance: 100, pace: 0, builder: [175, 0], bots: [] },
  low: { hours: 6, balance: 120, pace: 52, builder: [52, 0], bots: BUSY_BOTS },
  out: { hours: 42 / 60, balance: 0, pace: 0, builder: [0, 18], bots: [[0, 42], [31, 0], [140, 0], [175, 0]] },
  nearly: { hours: 6, balance: 1590, pace: 30, builder: [15, 0], bots: BUSY_BOTS },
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
  const row = (pool: string, [left, paid]: [number, number]) => ({ pool, freeCredits: FREE, leftCredits: left, usedCredits: FREE - left, paidCredits: paid });
  const pools = [row("builder", shape.builder), ...state.bots.map((entry, index) => row(`bot:${entry.bot.id}`, shape.bots[index] ?? [FREE, 0]))];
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
