import { FREE_TIER } from "@shared/free-tier";
import { botsForecast, creditsForecast } from "@shared/credits-forecast";
import { creditsOfCostUsd } from "@shared/paywall";
import type { BuilderBudget, CreditsToday } from "../types";
import type { MockState } from "./db";
import { mockSharingOf } from "./sharing";

/** Approved bolt moments: ?mock=pool&mockUsage=moment1|moment2|moment3|moment4|no-credits|out. */
export const USAGE_SCENARIOS = ["busy", "fresh", "low", "out", "nearly", "moment1", "moment2", "moment3", "moment4", "no-credits"] as const;
export type UsageScenario = (typeof USAGE_SCENARIOS)[number];
interface Shape { hours: number; balance: number; builder: number; free: number[]; paid: number[]; botPace: number }
const MOMENTS: Record<string, Shape> = {
  moment1: { hours: 18, balance: 180, builder: 54, free: [3, 1], paid: [], botPace: 1 },
  // At 41/hour: 6 free lasts 9m (about 10m), 180 credits lasts 4h, and replies stop in 5h.
  moment2: { hours: 9, balance: 180, builder: 31, free: [34, 3, 2], paid: [], botPace: 41 },
  moment3: { hours: 7, balance: 116, builder: 22, free: [39, 4, 2], paid: [52, 12], botPace: 58 },
  moment4: { hours: 5, balance: 0, builder: 9, free: [39, 4, 2], paid: [150, 30], botPace: 58 },
  "no-credits": { hours: 9, balance: 0, builder: 31, free: [34, 3, 2], paid: [], botPace: 41 },
};
const SHAPES: Record<UsageScenario, Shape> = {
  ...MOMENTS, moment1: MOMENTS.moment1!, moment2: MOMENTS.moment2!, moment3: MOMENTS.moment3!, moment4: MOMENTS.moment4!, "no-credits": MOMENTS["no-credits"]!,
  busy: { ...MOMENTS.moment3!, hours: 6, builder: 18, balance: 1590, botPace: 52 }, fresh: { ...MOMENTS.moment1!, hours: 23, builder: 60, free: [], balance: 100 },
  low: { ...MOMENTS.moment3!, hours: 6, builder: 18, balance: 120, botPace: 52 }, out: MOMENTS.moment4!, nearly: { ...MOMENTS.moment3!, hours: 6, builder: 12, balance: 1590, botPace: 52 },
};
export function usageScenario(search: string): { scenario: UsageScenario; explicit: boolean } {
  const asked = new URLSearchParams(search).get("mockUsage");
  const known = USAGE_SCENARIOS.find(scenario => scenario === asked);
  return { scenario: known ?? "busy", explicit: !!known };
}
/** The five-bot scene or a ?mockPaywall preview turns the mock wallet on too, so credits & paywall UI render cleanly. */
export function poolWalletMode(search: string): string | null {
  const params = new URLSearchParams(search);
  return params.get("mockCredits") ?? (params.get("mock") === "pool" ? String(SHAPES[usageScenario(search).scenario].balance) : params.has("mockPaywall") ? "0" : null);
}

/** Test-channel headers use the same builder spend as the selected moment's Credits row. */
export function mockBuilderBudget(search: string): BuilderBudget | null {
  const { scenario, explicit } = usageScenario(search);
  if (!explicit && new URLSearchParams(search).get("mock") !== "pool") return null;
  return {
    dailyUsd: FREE_TIER.builderDailyUsd,
    spentUsd: (FREE_TIER.builderCredits - SHAPES[scenario].builder) / creditsOfCostUsd(1),
    previewsUsd: 0,
  };
}

export function mockCreditsToday(state: MockState, search: string, balance?: number | null, now = Date.now()): CreditsToday {
  const { scenario, explicit } = usageScenario(search), shape = SHAPES[scenario];
  const held = explicit || balance === undefined ? shape.balance : balance;
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  // As the server (src/app/credit-ledger.ts): only the bots you own spend your free AI and credits, never one you
  // edit (each keeps its place's numbers).
  const bots = state.bots.map((entry, i) => ({ bot: entry.bot.id, freeCredits: shape.free[i] ?? 0, paidCredits: shape.paid[i] ?? 0, usesAi: i < 3 && entry.bot.status !== "draft" }))
    .filter((row) => mockSharingOf(row.bot)?.role !== "collaborator");
  const used = bots.reduce((sum, bot) => sum + bot.freeCredits, 0), left = Math.max(0, FREE_TIER.botCredits - used);
  const pools = [{ pool: "builder", freeCredits: FREE_TIER.builderCredits, leftCredits: shape.builder, usedCredits: FREE_TIER.builderCredits - shape.builder, paidCredits: 0 }, ...bots.map(bot => ({ pool: `bot:${bot.bot}`, freeCredits: FREE_TIER.botCredits, leftCredits: left, usedCredits: bot.freeCredits, paidCredits: bot.paidCredits }))];
  const pace = left > 0 ? 0 : shape.botPace;
  const forecast = creditsForecast(held, pace, now + shape.hours * 3_600_000, now);
  return { day: new Date(now).toISOString().slice(0, 10), resetsAt: at(shape.hours), balance: held, pools,
    botsPool: { freeCredits: FREE_TIER.botCredits, usedCredits: used, leftCredits: left, heldCredits: 0 }, bots,
    botsForecast: held === null ? null : botsForecast(left, held, shape.botPace, 0, now + shape.hours * 3_600_000, now),
    pace, forecast, low: held !== null && held > 0 && !!forecast && !forecast.lastsUntilReset };
}
