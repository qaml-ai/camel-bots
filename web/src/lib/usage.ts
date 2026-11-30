import { useSyncExternalStore } from "react";
import type { CreditLedger, CreditsToday } from "@/api/types";
import { LOW_WITHIN_DAYS } from "@shared/credits-forecast";
import { resetsIn, timeLeft } from "./credit-ledger";

/** Free AI for the current period and the purchased or earned balance. */

export type UsageState = "free" | "credits" | "out";

/** A pool's allowance and spend, as /api/credits/today and the ledger's today both say it. */
export type UsageRow = Pick<CreditsToday["pools"][number], "freeCredits" | "leftCredits" | "usedCredits" | "paidCredits">;

export function usageState(row: Pick<UsageRow, "leftCredits"> | null | undefined, balance: number | null | undefined): UsageState | null {
  if (!row || balance === null || balance === undefined) return null;
  if (row.leftCredits > 0) return "free";
  return balance > 0 ? "credits" : "out";
}

export interface Usage {
  period: "day" | "month";
  /** A plan that replaces free AI (monthly mode): its credits left and when it renews or ends. Null: free AI applies. */
  plan: NonNullable<CreditsToday["plan"]> | null;
  state: UsageState;
  row: UsageRow;
  balance: number;
  /** Free AI left, 0 to 1: the blue ring. */
  free: number;
  /** Forecast fraction for text; gold rings are always full. */
  fraction: number;
  /** Whether the credits should last until the reset at this pace; null when not known. */
  lasts: boolean | null;
  /** When they run out at this pace ("2h"), when that's before the reset. */
  runsOutIn: string | null;
  /** Whether that is soon enough to warn: before the reset, and in monthly mode within LOW_WITHIN_DAYS too, as the server's `low`. */
  soon: boolean;
  /** When free AI comes back: "6h", "42m". */
  resetsIn: string;
  /** Free AI and credits used in the period. */
  used: number;
}

/** A pool's usage from its row and the account's day; null when either isn't known. */
export function usageOf(row: UsageRow | null | undefined, day: Pick<CreditsToday, "balance" | "forecast" | "resetsAt" | "period" | "plan">, now = Date.now(), locale = "en"): Usage | null {
  const state = usageState(row, day.balance);
  if (!row || !state || day.balance === null) return null;
  const forecast = day.forecast;
  const runsOut = forecast?.runsOutAt && !forecast.lastsUntilReset ? Date.parse(forecast.runsOutAt) : null;
  return {
    period: day.period ?? "day",
    plan: day.plan ?? null,
    state,
    row,
    balance: day.balance,
    free: row.freeCredits > 0 ? clamp(row.leftCredits / row.freeCredits) : 0,
    fraction: forecast ? clamp(forecast.fraction) : 1,
    lasts: forecast ? forecast.lastsUntilReset : null,
    runsOutIn: runsOut !== null ? timeLeft(runsOut - now, locale) : null,
    soon: runsOut !== null && (day.period !== "month" || runsOut - now <= LOW_WITHIN_DAYS * 86_400_000),
    resetsIn: resetsIn(day.resetsAt, now, locale),
    used: Math.max(0, row.usedCredits) + Math.max(0, row.paidCredits),
  };
}

/** A pool's usage from /api/credits/today ("builder", "bot:<id>"); null when it's not known. */
export function poolUsage(today: CreditsToday | null | undefined, pool: string, now = Date.now(), locale = "en"): Usage | null {
  if (!today) return null;
  const row = today.pools.find((row) => row.pool === pool);
  return usageOf(row, row && row.leftCredits > 0 ? { ...today, forecast: null } : today, now, locale);
}

const clamp = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** Credits as whole numbers, in the locale's way: anything above zero is at least 1 ("1 left", never "0 left" with some left). */
export function whole(value: number, locale = "en"): string {
  const rounded = value > 0 && value < 1 ? 1 : Math.round(value);
  return new Intl.NumberFormat(locale).format(Object.is(rounded, -0) ? 0 : rounded);
}

/** The pool alone owns the bots' status; individual bots only report their own spend. */
export function botsUsage(today: CreditsToday | null | undefined, now = Date.now(), locale = "en"): Usage | null {
  if (!today?.botsPool) return null;
  const forecast = today.botsForecast;
  return usageOf({ ...today.botsPool, paidCredits: today.bots.reduce((sum, bot) => sum + bot.paidCredits, 0) }, {
    period: today.period, plan: today.plan, balance: today.balance, resetsAt: today.resetsAt,
    forecast: forecast ? { fraction: 1, lastsUntilReset: forecast.lastsUntilReset, runsOutAt: forecast.repliesStopAt } : null,
  }, now, locale);
}

/** A plan's people have no free AI to drain: their ring shows only when they're out, or will be soon. */
export const showUsageRing = (usage: Usage | null): usage is Usage => !!usage && (usage.plan
  ? usage.state === "out" || (usage.lasts === false && usage.soon)
  : usage.state !== "free" || usage.free <= 0.25);
export const showTimeWarning = (usage: Usage | null) => !!usage && showUsageRing(usage) && usage.state !== "out" && usage.lasts === false && !!usage.runsOutIn && usage.soon;

export function mostUsedBots<B extends { id: string; name: string }>(today: Pick<CreditsToday, "bots">, bots: readonly B[]) {
  return bots.flatMap(bot => {
    const row = today.bots.find(row => row.bot === bot.id);
    return row ? [{ bot, row, used: row.freeCredits + row.paidCredits }] : [];
  }).sort((a, b) => b.used - a.used || a.bot.name.localeCompare(b.bot.name));
}

/** The bars above camel-builder's box about credits (only while some are held: the free AI bars take balance 0). */
export type CreditsBar = "credits_low" | "builder_low";

/** Dismissals store UTC dates, including when they apply to the whole month. */
export function closedForPeriod(closedOn: string | null, day: string, period: CreditsToday["period"]): boolean {
  return period === "month" ? closedOn?.slice(0, 7) === day.slice(0, 7) : closedOn === day;
}

/**
 * credits_low shows first when credits are running low. It closes for the UTC day.
 * builder_low shows when camel-builder has 20% or less of its free AI left and credits to go on with.
 * It closes until the free AI period ends.
 * A day other than today (a tab left open past midnight) says nothing.
 */
export function creditsBar(today: CreditsToday | null | undefined, closed: { low: string | null; builder: string | null }, now = Date.now()): CreditsBar | null {
  if (!today || today.balance === null || today.balance <= 0) return null;
  const day = utcDay(now);
  if (today.day !== day) return null;
  if (today.low && closed.low !== day) return "credits_low";
  const builder = today.pools.find((row) => row.pool === "builder");
  if (builder && builder.freeCredits > 0 && builder.leftCredits > 0 && builder.leftCredits <= builder.freeCredits * 0.2 && !closedForPeriod(closed.builder, day, today.period)) return "builder_low";
  return null;
}

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

// The UTC dates each account dismissed the bars, kept in this browser or in memory if storage is refused.
const closedKey = (user: string, bar: CreditsBar) => `camel.credits-bar.${bar}.${user}`;
const memory = new Map<string, string>();
const listeners = new Set<() => void>();
function readClosed(key: string): string | null {
  try {
    return window.localStorage.getItem(key) ?? memory.get(key) ?? null;
  } catch {
    return memory.get(key) ?? null;
  }
}
let snapshots = new Map<string, { low: string | null; builder: string | null }>();
function snapshot(user: string) {
  const low = readClosed(closedKey(user, "credits_low"));
  const builder = readClosed(closedKey(user, "builder_low"));
  const last = snapshots.get(user);
  if (last && last.low === low && last.builder === builder) return last;
  const next = { low, builder };
  snapshots = new Map(snapshots).set(user, next);
  return next;
}

/** The days this person closed each bar, here. */
export function useClosedBars(user: string | undefined): { low: string | null; builder: string | null } {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => (user ? snapshot(user) : NONE),
  );
}
const NONE = { low: null, builder: null };

/** Record the UTC day. credits_low closes for that day and builder_low for the free AI period. */
export function closeCreditsBar(user: string, bar: CreditsBar, now = Date.now()) {
  const key = closedKey(user, bar);
  const day = utcDay(now);
  memory.set(key, day);
  try {
    window.localStorage.setItem(key, day);
  } catch {
    // Kept in the page alone.
  }
  for (const listener of listeners) listener();
}

/** Today's spend by resource for one pool, from the ledger's last 24 hours (only what's since midnight UTC). */
export function todaysKinds(ledger: Pick<CreditLedger, "spend" | "today">, pool: string): Array<{ resource: NonNullable<CreditLedger["spend"]>["rows"][number]["resource"]; credits: number }> {
  const spend = ledger.spend;
  if (!spend || !ledger.today) return [];
  const since = Date.parse(`${ledger.today.day}T00:00:00Z`);
  const totals = new Map<NonNullable<CreditLedger["spend"]>["rows"][number]["resource"], number>();
  for (const row of spend.rows) {
    if (row.pool !== pool || Date.parse(row.at) < since) continue;
    totals.set(row.resource, (totals.get(row.resource) ?? 0) + row.credits);
  }
  return [...totals.entries()].filter(([, credits]) => credits > 0).map(([resource, credits]) => ({ resource, credits })).sort((a, b) => b.credits - a.credits);
}

/** The ledger's days: per pool, free and paid over the last 7 UTC days (today included), most first, empty ones left out. */
export function lastSevenDays(ledger: Pick<CreditLedger, "days" | "today">, now = Date.now()): Array<{ pool: string; free: number; paid: number; total: number }> {
  const today = ledger.today?.day ?? utcDay(now);
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
  const pools = new Map<string, { free: number; paid: number }>();
  for (const row of ledger.days) {
    if (row.day < from || row.day > today) continue;
    const entry = pools.get(row.pool) ?? { free: 0, paid: 0 };
    entry.free += Math.max(0, row.freeCredits);
    entry.paid += Math.max(0, row.paidCredits);
    pools.set(row.pool, entry);
  }
  return [...pools.entries()].map(([pool, entry]) => ({ pool, ...entry, total: entry.free + entry.paid })).filter((entry) => entry.total > 0).sort((a, b) => b.total - a.total);
}

/**
 * The balance split by lot for its bar: camelBot Plus (ends with the month), free credits that expire, and bought
 * credits (used last, never expire). Empty parts are left out.
 */
type LotPart = { credits: number; endsAt: string | null } & ({ kind: "plan" | "kept" } | { kind: "expiring"; endingCredits: number });
export function lotParts(lots: NonNullable<CreditLedger["lots"]>): LotPart[] {
  const earliest = (list: typeof lots) => list.map((lot) => lot.expiresAt).filter((at): at is string => !!at).sort()[0] ?? null;
  const sum = (list: typeof lots) => list.reduce((total, lot) => total + Math.max(0, lot.credits), 0);
  const plan = lots.filter((lot) => lot.plan);
  const expiring = lots.filter((lot) => !lot.plan && lot.expiresAt);
  const kept = lots.filter((lot) => !lot.plan && !lot.expiresAt);
  const endsAt = earliest(expiring);
  const parts: LotPart[] = [
    { kind: "plan", credits: sum(plan), endsAt: earliest(plan) },
    { kind: "expiring", credits: sum(expiring), endsAt, endingCredits: sum(expiring.filter((lot) => lot.expiresAt === endsAt)) },
    { kind: "kept", credits: sum(kept), endsAt: null },
  ];
  return parts.filter((part) => part.credits > 0);
}
