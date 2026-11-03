import type { CreditHistoryKind, CreditLedger, CreditRange, CreditResource } from "@/api/types";
import { translate } from "@/i18n";

/**
 * The Credits page's words and sums (pages/credits.tsx), from GET /api/credits. Everything is credits: paid as charged,
 * free at the same rate (the server's docs/paid-credits.md). Words go through the catalogs (docs/localization.md);
 * numbers and dates take the chosen locale; names of things (camel-builder, camelBot Plus, ctx.ai) stay as they are.
 */

/** The resources, in the order their colors are given (fixed: a resource keeps its color whatever else is shown). */
export const RESOURCES: readonly CreditResource[] = ["agent", "ai", "images", "voice", "decide", "builder", "other"];

/** A resource's name, in the chosen language (ctx.ai and camel-builder are names, the same in every language). */
export function resourceName(resource: CreditResource): string {
  switch (resource) {
    case "agent": return translate("Agent turns");
    case "ai": return "ctx.ai";
    case "images": return translate("Images");
    case "voice": return translate("Voice");
    case "decide": return translate("Decisions");
    case "builder": return "camel-builder";
    default: return translate("Other");
  }
}

/** "1,240", or "12.5" below 100 (a call's credits are often fractions); never "-0". */
export function credits(value: number, locale = "en"): string {
  const rounded = Math.abs(value) < 100 ? Math.round(value * 10) / 10 : Math.round(value);
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(Object.is(rounded, -0) ? 0 : rounded);
}

/** A signed amount, as a history row says it: "+500", "−100". */
export function signedCredits(value: number, locale = "en"): string {
  return value > 0 ? `+${credits(value, locale)}` : value < 0 ? `−${credits(-value, locale)}` : credits(0, locale);
}

/** "Dec 1" (UTC: the plan's months and the free day run on UTC), in the locale's way. */
export function shortDate(iso: string, locale = "en"): string {
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(iso));
}

/** "14:00" (UTC), in the locale's way. */
function hourOf(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" }).format(new Date(iso));
}

/** "Nov 3, 14:12 UTC", as a history row's time. */
export function dateTime(iso: string, locale = "en"): string {
  return translate("{date}, {time} UTC", { date: shortDate(iso, locale), time: hourOf(iso, locale) });
}

/** When the free day comes back: "in 5 hours", "in 40 minutes". */
export function resetsIn(resetsAt: string, now = Date.now(), locale = "en"): string {
  const minutes = Math.max(1, Math.round((Date.parse(resetsAt) - now) / 60_000));
  if (minutes < 60) return minutes === 1 ? translate("in 1 minute") : translate("in {count} minutes", { count: credits(minutes, locale) });
  const hours = Math.round(minutes / 60);
  return hours === 1 ? translate("in 1 hour") : translate("in {count} hours", { count: credits(hours, locale) });
}

/** The balance's line under it: what expires first and when; null when nothing does. */
export function expiringLine(ledger: Pick<CreditLedger, "expiring">, locale = "en"): string | null {
  const soon = ledger.expiring;
  return soon && soon.credits > 0 ? translate("{count} plan credits expire on {date}", { count: credits(soon.credits, locale), date: shortDate(soon.at, locale) }) : null;
}

/** A lot as a line: "camelBot Plus · 940 · expire Dec 1", "Bought and earned · 648 · never expire". */
export function lotLine(lot: NonNullable<CreditLedger["lots"]>[number], locale = "en"): { name: string; credits: string; when: string } {
  return {
    name: lot.plan ? "camelBot Plus" : lot.expiresAt ? translate("Credits") : translate("Bought and earned"),
    credits: credits(lot.credits, locale),
    when: lot.expiresAt ? translate("expire {date}", { date: shortDate(lot.expiresAt, locale) }) : translate("never expire"),
  };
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
export function columnLabel(at: string, range: CreditRange, locale = "en"): string {
  return range === "day" ? hourOf(at, locale) : shortDate(at, locale);
}

/** A history entry's kind, in the chosen language (camelBot Plus is a name). */
export function historyName(kind: CreditHistoryKind): string {
  switch (kind) {
    case "purchase": return translate("Bought");
    case "plan": return "camelBot Plus";
    case "expiry": return translate("Expired");
    case "refund": return translate("Refunded");
    case "reward": return translate("Earned");
    case "referral": return translate("Referral");
    case "spend": return translate("Spent");
    case "writeoff": return translate("AI past your credits, not charged");
    case "adjustment": return translate("Adjusted by the camel team");
    default: return translate("Added");
  }
}

/** A pool's name: its bot's, camel-builder, or (a bot since deleted) "A deleted bot". */
export function poolName(ledger: Pick<CreditLedger, "pools">, pool: string): string {
  const found = ledger.pools.find(entry => entry.id === pool);
  return !found || found.deleted ? translate("A deleted bot") : found.name;
}
