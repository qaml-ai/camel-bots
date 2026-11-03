import type { CreditHistoryKind, CreditLedger, CreditRange, CreditResource } from "@/api/types";

/**
 * The Credits page's words and sums (pages/credits.tsx), from GET /api/credits. Everything is credits: paid as charged,
 * free at the same rate (the server's docs/paid-credits.md).
 */

/** The resources, in the order their colors are given (fixed: a resource keeps its color whatever else is shown). */
export const RESOURCES: readonly CreditResource[] = ["agent", "ai", "images", "voice", "decide", "builder", "other"];
export const RESOURCE_NAMES: Record<CreditResource, string> = {
  agent: "Agent turns", ai: "ctx.ai", images: "Images", voice: "Voice", decide: "Decisions", builder: "camel-builder", other: "Other",
};

/** "1,240", or "12.5" below 100 (a call's credits are often fractions); never "-0". */
export function credits(value: number): string {
  const rounded = Math.abs(value) < 100 ? Math.round(value * 10) / 10 : Math.round(value);
  return (Object.is(rounded, -0) ? 0 : rounded).toLocaleString("en-US", { maximumFractionDigits: 1 });
}

/** A signed amount, as a history row says it: "+500", "−100". */
export function signedCredits(value: number): string {
  return value > 0 ? `+${credits(value)}` : value < 0 ? `−${credits(-value)}` : "0";
}

/** "Dec 1" (UTC: the plan's months and the free day run on UTC). */
export function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** "Nov 3, 14:00" (UTC), as a history row's or an hour's time. */
export function dateTime(iso: string): string {
  const at = new Date(iso);
  return `${shortDate(iso)}, ${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")} UTC`;
}

/** When the free day comes back: "in 5 hours", "in 40 minutes". */
export function resetsIn(resetsAt: string, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((Date.parse(resetsAt) - now) / 60_000));
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  return `in ${hours} hour${hours === 1 ? "" : "s"}`;
}

/** The balance's line under it: what expires first and when; null when nothing does. */
export function expiringLine(ledger: Pick<CreditLedger, "expiring">): string | null {
  const soon = ledger.expiring;
  return soon && soon.credits > 0 ? `${credits(soon.credits)} plan credits expire on ${shortDate(soon.at)}` : null;
}

/** A lot as a line: "camelBot Plus · 940 · expires Dec 1", "Credits · 648 · never expire". */
export function lotLine(lot: NonNullable<CreditLedger["lots"]>[number]): { name: string; credits: string; when: string } {
  return { name: lot.plan ? "camelBot Plus" : lot.expiresAt ? "Credits" : "Bought and earned", credits: credits(lot.credits), when: lot.expiresAt ? `expire ${shortDate(lot.expiresAt)}` : "never expire" };
}

/** The spend chart's columns: each time step of the window, its total per resource, for one pool or all of them. */
export function spendColumns(spend: NonNullable<CreditLedger["spend"]>, pool: string | null): Array<{ at: string; total: number; parts: Array<{ resource: CreditResource; credits: number }> }> {
  const step = spend.range === "day" ? 3_600_000 : 86_400_000;
  const columns = new Map<string, Map<CreditResource, number>>();
  for (let at = Date.parse(spend.from); at < Date.parse(spend.to); at += step) columns.set(new Date(at).toISOString(), new Map());
  for (const row of spend.rows) {
    if (pool && row.pool !== pool) continue;
    const column = columns.get(row.at);
    if (column) column.set(row.resource, (column.get(row.resource) ?? 0) + row.credits);
  }
  return [...columns.entries()].map(([at, parts]) => {
    const ordered = RESOURCES.filter(resource => (parts.get(resource) ?? 0) > 0).map(resource => ({ resource, credits: parts.get(resource)! }));
    return { at, total: ordered.reduce((sum, part) => sum + part.credits, 0), parts: ordered };
  });
}

/** The spend's totals per pool and resource (the chart's table: every number the bars show, readable without color). */
export function spendTotals(spend: NonNullable<CreditLedger["spend"]>): Array<{ pool: string; total: number; parts: Array<{ resource: CreditResource; credits: number }> }> {
  const pools = new Map<string, Map<CreditResource, number>>();
  for (const row of spend.rows) {
    const parts = pools.get(row.pool) ?? new Map<CreditResource, number>();
    parts.set(row.resource, (parts.get(row.resource) ?? 0) + row.credits);
    pools.set(row.pool, parts);
  }
  return [...pools.entries()].map(([pool, parts]) => {
    const ordered = RESOURCES.filter(resource => parts.has(resource)).map(resource => ({ resource, credits: parts.get(resource)! }));
    return { pool, total: ordered.reduce((sum, part) => sum + part.credits, 0), parts: ordered };
  }).sort((a, b) => b.total - a.total);
}

/** A column's label on the axis: "14:00" for an hour, "Nov 3" for a day. */
export function columnLabel(at: string, range: CreditRange): string {
  return range === "day" ? `${String(new Date(at).getUTCHours()).padStart(2, "0")}:00` : shortDate(at);
}

export const HISTORY_NAMES: Record<CreditHistoryKind, string> = {
  purchase: "Bought", plan: "camelBot Plus", expiry: "Expired", refund: "Refunded", reward: "Earned", referral: "Referral",
  spend: "Spent", writeoff: "Not charged", adjustment: "Adjusted", grant: "Added",
};

/** A pool's name: its bot's, camel-builder, or (a bot since deleted) "A deleted bot". */
export function poolName(ledger: Pick<CreditLedger, "pools">, pool: string): string {
  return ledger.pools.find(entry => entry.id === pool)?.name ?? "A deleted bot";
}
