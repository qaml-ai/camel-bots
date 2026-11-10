import { useSyncExternalStore } from "react";
import type { CreditLedger, CreditsToday } from "@/api/types";
import { resetsIn, timeLeft } from "./credit-ledger";

/**
 * Today's usage as every surface shows it (the rail's rings and hover cards, the account menu, Settings' Credits and
 * usage, the bars above camel-builder's box, a bot's page): one pure reading of GET /api/credits/today, so they always
 * agree. camel-builder and each bot get their own free AI each UTC day; after it, a pool spends the person's one shared
 * balance (soonest-expiring credits first, then bought and older earned credits), with no daily cap.
 *
 * - free: free AI left (blue ring: left of free).
 * - credits ("On your credits"): no free AI left, credits held. The gold ring around it fills to the forecast: full
 *   when the credits should last until the reset, less when they run out before it. The same on every pool.
 * - out ("Out of credits"): no free AI left and no credits. A red ring, and the time until the reset.
 *
 * An unread balance, or a pool without a row, has no state: missing data never reads as zero.
 */

export type UsageState = "free" | "credits" | "out";

/** A pool's day, as /api/credits/today and the ledger's today both say it. */
export type UsageRow = Pick<CreditsToday["pools"][number], "freeCredits" | "leftCredits" | "usedCredits" | "paidCredits">;

export function usageState(row: Pick<UsageRow, "leftCredits"> | null | undefined, balance: number | null | undefined): UsageState | null {
  if (!row || balance === null || balance === undefined) return null;
  if (row.leftCredits > 0) return "free";
  return balance > 0 ? "credits" : "out";
}

export interface Usage {
  state: UsageState;
  row: UsageRow;
  balance: number;
  /** Free AI left, 0 to 1: the blue ring. */
  free: number;
  /** The gold ring while on credits, 0 to 1: the forecast's share (1 when it isn't known). */
  fraction: number;
  /** Whether the credits should last until the reset at today's pace; null when not known. */
  lasts: boolean | null;
  /** When they run out at today's pace ("2h"), when that's before the reset. */
  runsOutIn: string | null;
  /** When free AI comes back: "6h", "42m". */
  resetsIn: string;
  /** Free AI and credits used today. */
  used: number;
}

/** A pool's usage from its row and the account's day; null when either isn't known. */
export function usageOf(row: UsageRow | null | undefined, day: Pick<CreditsToday, "balance" | "forecast" | "resetsAt">, now = Date.now(), locale = "en"): Usage | null {
  const state = usageState(row, day.balance);
  if (!row || !state || day.balance === null) return null;
  const forecast = day.forecast;
  const runsOut = forecast?.runsOutAt && !forecast.lastsUntilReset ? Date.parse(forecast.runsOutAt) : null;
  return {
    state,
    row,
    balance: day.balance,
    free: row.freeCredits > 0 ? clamp(row.leftCredits / row.freeCredits) : 0,
    fraction: forecast ? clamp(forecast.fraction) : 1,
    lasts: forecast ? forecast.lastsUntilReset : null,
    runsOutIn: runsOut !== null ? timeLeft(runsOut - now, locale) : null,
    resetsIn: resetsIn(day.resetsAt, now, locale),
    used: Math.max(0, row.usedCredits) + Math.max(0, row.paidCredits),
  };
}

/** A pool's usage from /api/credits/today ("builder", "bot:<id>"); null when it's not known. */
export function poolUsage(today: CreditsToday | null | undefined, pool: string, now = Date.now(), locale = "en"): Usage | null {
  if (!today) return null;
  return usageOf(today.pools.find((row) => row.pool === pool), today, now, locale);
}

/** A bot's pool. */
export const botPool = (id: string) => `bot:${id}`;

const clamp = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** Credits as whole numbers, in the locale's way: anything above zero is at least 1 ("1 left", never "0 left" with some left). */
export function whole(value: number, locale = "en"): string {
  const rounded = value > 0 && value < 1 ? 1 : Math.round(value);
  return new Intl.NumberFormat(locale).format(Object.is(rounded, -0) ? 0 : rounded);
}

/**
 * The account menu's tiles: camel-builder, then the two bots that used the most today (free AI and credits; ties by
 * name). `rest`: the other bots with a row, and whether all of them still have free AI.
 */
export function menuPools<B extends { id: string; name: string }>(today: Pick<CreditsToday, "pools">, bots: readonly B[]): { builder: UsageRow | null; bots: Array<{ bot: B; row: UsageRow }>; rest: number; restFree: boolean } {
  const rows = new Map(today.pools.map((row) => [row.pool, row]));
  const used = (row: UsageRow) => Math.max(0, row.usedCredits) + Math.max(0, row.paidCredits);
  const known = bots.flatMap((bot) => {
    const row = rows.get(botPool(bot.id));
    return row ? [{ bot, row }] : [];
  });
  known.sort((a, b) => used(b.row) - used(a.row) || a.bot.name.localeCompare(b.bot.name));
  const shown = known.slice(0, 2);
  const rest = known.slice(2);
  return { builder: rows.get("builder") ?? null, bots: shown, rest: rest.length, restFree: rest.every((entry) => entry.row.leftCredits > 0) };
}

/** The bars above camel-builder's box about credits (only while some are held: the free AI bars take balance 0). */
export type CreditsBar = "credits_low" | "builder_low";

/**
 * Which one shows, if any. credits_low: at today's pace the credits run out before the reset. builder_low: camel-builder
 * has 20% or less of its free AI left, and credits are held to go on with. The first wins. Each closes for the UTC day.
 * A day other than today (a tab left open past midnight) says nothing.
 */
export function creditsBar(today: CreditsToday | null | undefined, closed: { low: string | null; builder: string | null }, now = Date.now()): CreditsBar | null {
  if (!today || today.balance === null || today.balance <= 0) return null;
  const day = utcDay(now);
  if (today.day !== day) return null;
  if (today.low && closed.low !== day) return "credits_low";
  const builder = today.pools.find((row) => row.pool === "builder");
  if (builder && builder.freeCredits > 0 && builder.leftCredits > 0 && builder.leftCredits <= builder.freeCredits * 0.2 && closed.builder !== day) return "builder_low";
  return null;
}

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

// The bars' × (per account, per UTC day), kept in this browser; storage can be refused, and then it lasts the page.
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

/** × on a bar: closed until the next UTC day. */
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
 * and previously earned credits (used last, never expire). Empty parts are left out.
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
