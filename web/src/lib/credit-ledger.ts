import type { CreditHistoryKind, CreditLedger, CreditResource } from "@/api/types";
import { translate } from "@/i18n";
import { TIER_LIMITS } from "@shared/tiers";

/**
 * Credits and usage's words and numbers (pages/credits.tsx, lib/usage.ts), from GET /api/credits and /api/credits/today. Everything is credits: paid as charged,
 * free at the same rate (the server's docs/paid-credits.md). Words go through the catalogs (docs/localization.md);
 * numbers and dates take the chosen locale; names of things (camel-builder, camelBot Plus) stay as they are.
 */

/** A resource's name, in the chosen language (camel-builder is a name, the same in every language). */
export function resourceName(resource: CreditResource): string {
  switch (resource) {
    case "agent": return translate("Agent turns");
    case "ai": return translate("AI replies");
    case "images": return translate("Images");
    case "voice": return translate("Voice calls");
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

/**
 * A time left, as everything about credits says it: "42m" under an hour (rounded up, at least 1), "6h" under a day
 * (rounded), else "18d" for multi-day monthly resets. No clock times: resets run on UTC, so a count reads the same everywhere.
 */
export function timeLeft(ms: number, locale = "en"): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return translate("{n}m", { n: new Intl.NumberFormat(locale).format(minutes) });
  const hours = Math.max(1, Math.round(ms / 3_600_000));
  if (hours < 24) return translate("{n}h", { n: new Intl.NumberFormat(locale).format(hours) });
  const days = Math.max(1, Math.round(ms / 86_400_000));
  return translate("{n}d", { n: new Intl.NumberFormat(locale).format(days) });
}

/** When free AI comes back (midnight UTC for daily, 1st UTC for monthly): "18d", "6h", "42m". */
export function resetsIn(resetsAt: string, now = Date.now(), locale = "en"): string {
  return timeLeft(Date.parse(resetsAt) - now, locale);
}

/**
 * A history entry's kind, in the chosen language. A plan's month is named by its plan, a name: its label begins with
 * it ("camelBot Pro: 2200 credits for the month"); months from before Pro are camelBot Plus.
 */
export function historyName(kind: CreditHistoryKind, label?: string | null): string {
  switch (kind) {
    case "purchase": return translate("Bought");
    case "plan": return label?.startsWith(TIER_LIMITS.pro.name) ? TIER_LIMITS.pro.name : TIER_LIMITS.plus.name;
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
