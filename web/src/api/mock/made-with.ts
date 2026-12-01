import { mockRenewsAt, monthScenario, poolWalletMode } from "./usage";
import { CREDIT_PRODUCTS } from "@shared/paywall";
import { TIER_LIMITS } from "@shared/tiers";
import { ApiError, type MadeWith, type MeResponse } from "../types";

/**
 * Paid credits in the mock (docs/paid-credits.md): `?mockCredits=<n>` (this page load) turns them on with n credits,
 * `plan` and `pro` with a paid plan. A bot's Settings then have the "Show “Made with camelAI”" switch, working as the
 * server's (src/app/made-with-off.ts): off costs 100 credits for 30 days (402 credits_short with too few), free on up
 * to the plan's bot allowance; on keeps what was paid and frees its place in the plan. (The server also fills the plan's
 * places when it starts; here they fill as bots are switched off.) Unset: off, as a server without CREDIT_SKUS (no
 * switch, 503 credits_unavailable).
 */
const mode = typeof window === "undefined" ? null : poolWalletMode(window.location.search);
const month = typeof window === "undefined" ? null : monthScenario(window.location.search);
const STORE = "https://discord.com/application-directory/1000000000000000001/store";
const COST = 100;
const DAYS = 30;
const PLAN_BOTS = TIER_LIMITS.plus.madeWithFreeBots!;
const planName = TIER_LIMITS[mode === "pro" ? "pro" : "plus"].name;
let credits = month === "plus" ? 600 : mode === "pro" ? TIER_LIMITS.pro.monthlyCredits : mode === "plan" ? TIER_LIMITS.plus.monthlyCredits : mode ? Math.max(0, Math.floor(Number(mode)) || 0) : 0;
const bots = new Map<string, { off: boolean; until: number; plan?: boolean }>();
const planned = () => [...bots.values()].filter((entry) => entry.off && entry.plan).length;

/** /api/me's wallet, using the same balance as the bot's switch. */
/** A purchase landing: `?mockBuyArrives` has a click on a product give its credits, as Discord's event would. */
export function mockPurchaseArrives(gives: number) {
  if (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("mockBuyArrives")) credits += gives;
}

export function mockCredits(earned = 0): MeResponse["credits"] {
  if (mode === null && !earned) return undefined;
  const provider = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("mockStripe") === "1" ? "stripe" : "discord";
  const now = new Date();
  const renewsAt = month ? mockRenewsAt(now.getTime()) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return {
    balance: credits + earned,
    plan: mode === "pro"
      ? { tier: "pro", provider, left: TIER_LIMITS.pro.monthlyCredits, renewsAt, endsAt: null }
      : mode === "plan"
        ? { tier: "plus", provider, left: month === "plus" ? 600 : TIER_LIMITS.plus.monthlyCredits, renewsAt, endsAt: null }
        : null,
    ...(month ? { freePeriod: "month" as const } : {}),
    store: STORE,
    products: Object.fromEntries(CREDIT_PRODUCTS.map((product, index) => [product, `${STORE}/100000000000000050${index + 1}`])) as Record<(typeof CREDIT_PRODUCTS)[number], string>,
  };
}

/** A bot's line as the server says it, or undefined while paid credits are off here. */
export function mockMadeWith(bot: string, now = Date.now()): MadeWith | undefined {
  if (!mode) return undefined;
  const plan = mode === "pro" ? { used: planned(), of: null } : mode === "plan" ? { used: planned(), of: PLAN_BOTS } : null;
  const entry = bots.get(bot);
  if (plan && entry?.off && entry.plan) return { shown: false, why: "plan", until: null, plan, price: 0, storeUrl: STORE };
  const until = entry && entry.until > now ? new Date(entry.until).toISOString() : null;
  if (entry?.off && until) return { shown: false, why: "paid", until, plan, price: 0, storeUrl: STORE };
  // What off costs now, as the server works it out (no payment is ever under way here).
  const price = (plan && (plan.of === null || plan.used < plan.of)) || until ? 0 : COST;
  return { shown: true, why: "shown", until, plan, price, storeUrl: STORE };
}

/** The server's words when off costs another price than the page showed (409 price_changed): nothing is charged. */
const priceChanged = (why: "plan" | "paid" | null) => new ApiError(409, "price_changed", why === "plan" ? `This changed since the page loaded. It's free now with ${planName}.`
  : why === "paid" ? "This changed since the page loaded. It's free now, for the days already paid."
  : `This changed since the page loaded. It now costs ${COST} credits every ${DAYS} days. Turn it off again to pay.`);

/**
 * Its switch: off takes a place in the plan while there's one, else pays the first 30 days (unless some are left); on
 * stops renewing. `expect`: the price the page showed for off; another price now is 409 price_changed.
 */
export function mockSetMadeWith(bot: string, shown: boolean, expect?: 0 | 100, now = Date.now()): void {
  if (!mode) throw new ApiError(503, "credits_unavailable", "Taking off “Made with camelAI” isn't offered on this server yet.");
  const entry = bots.get(bot);
  if (shown) {
    if (entry) Object.assign(entry, { off: false, plan: false });
    return;
  }
  if (entry?.off && (entry.plan || entry.until > now)) return;
  if (mode === "pro" || (mode === "plan" && planned() < PLAN_BOTS)) {
    if (expect === COST) throw priceChanged("plan");
    bots.set(bot, { until: entry?.until ?? 0, off: true, plan: true });
    return;
  }
  if (entry && entry.until > now) {
    if (expect === COST) throw priceChanged("paid");
    entry.off = true;
    return;
  }
  if (expect === 0) throw priceChanged(null);
  if (credits < COST) {
    throw new ApiError(402, "credits_short", mode === "plan"
      ? `${planName} covers ${PLAN_BOTS} bots, and all ${PLAN_BOTS} are in use. Turning off “Made with camelAI” on this one costs ${COST} credits for ${DAYS} days, and you have ${credits}. Get more credits in our store: ${STORE}`
      : `Turning off “Made with camelAI” costs ${COST} credits for ${DAYS} days, and you have ${credits}. Get more credits, or ${planName}, in our store: ${STORE}`);
  }
  credits -= COST;
  bots.set(bot, { off: true, until: now + DAYS * 86_400_000 });
}
