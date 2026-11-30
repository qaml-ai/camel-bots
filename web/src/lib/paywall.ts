import { translate as translateText } from "@/i18n";
import { useSyncExternalStore } from "react";
import { api } from "@/api";
import { onTierLimitError, type BuilderBudget, type MeCredits, type TierLimitInfo } from "@/api/types";
import {
  aboutMessages,
  CREDIT_OFFERS,
  CREDITS_PER_MESSAGE,
  creditsOfCostUsd,
  PAYWALL_TRIGGERS,
  TIER_RESOURCE_TRIGGERS,
  type CreditProduct,
  type PaywallAction,
  type PaywallTrigger,
} from "@shared/paywall";
import { TIER_LIMITS, type PaidTier, type PlanTier } from "@shared/tiers";
import { tierLimitWords } from "@shared/tier-limit-words";

/**
 * The paywall (components/discord/paywall-dialog.tsx): one dialog for the whole app, opened from anywhere with
 * openPaywall (or automatically when a 402 `tier_limit` arrives from the API). It opens by itself at most once a UTC
 * day when camel-builder's free AI stops a message. Every other way in is a click or a tier-limit refusal.
 */

interface PaywallState {
  /** Why it's open now; null while closed. */
  trigger: PaywallTrigger | null;
  /** Structured tier-limit details when opened from a 402 `tier_limit` refusal. */
  tierLimit: TierLimitInfo | null;
  /** The UTC day camel-builder last turned this person away, here. */
  outOn: string | null;
  /** The UTC day they closed the "most of it used" bar. */
  lowClosedOn: string | null;
  /** Sends again the message camel-builder refused, while there is one: the way back once credits arrive. */
  retry: (() => void) | null;
}

const AUTO_KEY = "camel.paywall.auto";
const LOW_KEY = "camel.paywall.low-closed";

// Storage can be refused (a private window, blocked site data): then each lasts as long as the page.
function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Kept in the page alone.
  }
}

/** In mock mode, `?mockPaywall=<trigger>` opens the paywall directly to that state for preview and screenshots. */
function mockInitialTrigger(): PaywallTrigger | null {
  if (api.mode !== "mock" || typeof window === "undefined") return null;
  try {
    const asked = new URLSearchParams(window.location.search).get("mockPaywall");
    if (asked && (PAYWALL_TRIGGERS as readonly string[]).includes(asked)) return asked as PaywallTrigger;
  } catch {
    // Ignore malformed search params.
  }
  return null;
}

let state: PaywallState = {
  trigger: mockInitialTrigger(),
  tierLimit: null,
  outOn: null,
  lowClosedOn: typeof window === "undefined" ? null : read(LOW_KEY),
  retry: null,
};
let autoOn: string | null = typeof window === "undefined" ? null : read(AUTO_KEY);
const listeners = new Set<() => void>();
const set = (next: Partial<PaywallState>) => {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const usePaywall = () => useSyncExternalStore(subscribe, () => state);

/** A UTC day as the store keeps it: 2026-10-30. */
export const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/** What happened in the paywall, for the ops events. Failing to tell changes nothing for the person. */
export function tellPaywall(action: PaywallAction, trigger: PaywallTrigger, product?: CreditProduct) {
  void api.paywallEvent({ action, trigger, ...(product ? { product } : {}) }).catch(() => {});
}

let returnTo: HTMLElement | null = null;

/** Opens the paywall, from a click or a tier-limit refusal. `returnFocus`: where focus returns once closed. */
export function openPaywall(trigger: PaywallTrigger, returnFocus?: HTMLElement | null, tierLimit?: TierLimitInfo | null) {
  returnTo = returnFocus ?? (globalThis.document?.activeElement as HTMLElement | null | undefined) ?? null;
  set({ trigger, tierLimit: tierLimit ?? null });
  tellPaywall("shown", trigger);
}

export const closePaywall = () => set({ trigger: null, tierLimit: null });

// Any 402 tier_limit returned by the real API opens the paywall on the matching resource trigger automatically.
onTierLimitError((detail) => {
  openPaywall(TIER_RESOURCE_TRIGGERS[detail.resource], undefined, detail);
});

/** Where the focus goes as the dialog closes: nothing opens it as its trigger, so it's kept here. Null once that's gone. */
export const paywallReturnFocus = () => (returnTo?.isConnected ? returnTo : null);

/** The refused message's way back, or null when there's none now. */
export const setPaywallRetry = (retry: (() => void) | null) => set({ retry });

/**
 * camel-builder just stopped something the person asked for: remembered for the bar above the box, and the paywall
 * opens if it hasn't by itself today. Whether it opened.
 */
export function outOfFreeAi(now = Date.now()): boolean {
  const today = utcDay(now);
  set({ outOn: today });
  if (autoOn === today || state.trigger) return false;
  autoOn = today;
  write(AUTO_KEY, today);
  openPaywall("out");
  return true;
}

/** Closes the "most of it used" bar until the next UTC day. */
export function closeLowBar(now = Date.now()) {
  const today = utcDay(now);
  write(LOW_KEY, today);
  set({ lowClosedOn: today });
}

/**
 * What the bar above the box says about camel-builder's free AI: `out`, `low` (80% used) or nothing. Nothing for anyone
 * with credits, who go on past the free AI without noticing, nor while the balance can't be read.
 */
export function usageLevel(
  input: { budget: BuilderBudget | undefined; budgetDay?: string | null; credits: MeCredits; outOn: string | null; lowClosedOn: string | null },
  now = Date.now(),
): "low" | "out" | null {
  const { credits, outOn, lowClosedOn } = input;
  if (!credits || credits.balance === null || credits.balance > 0) return null;
  const today = utcDay(now);
  // Yesterday's spend, in a tab left open past midnight UTC, says nothing about today.
  const budget = !input.budgetDay || input.budgetDay === today ? input.budget : undefined;
  if (outOn === today) return "out";
  if (!budget || budget.dailyUsd <= 0) return null;
  const used = budget.spentUsd / budget.dailyUsd;
  if (used >= 0.99) return "out";
  return used >= 0.8 && lowClosedOn !== today ? "low" : null;
}

/**
 * When free AI comes back: hours until UTC midnight for daily mode ("in 4 hours", "in about an hour"), or days until
 * the 1st of next UTC month for monthly mode ("in 18 days", "in 1 day", falling back to hours on the last day).
 */
export function backIn(now = Date.now(), period: "day" | "month" = "day"): string {
  if (period === "month") {
    const current = new Date(now);
    const nextMonth = Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1);
    const remaining = nextMonth - now;
    if (remaining >= 24 * 3_600_000) {
      const days = Math.max(1, Math.ceil(remaining / 86_400_000));
      return days === 1 ? translateText("in 1 day") : translateText("in {value1} days", { value1: String(days) });
    }
    const hours = Math.max(1, Math.ceil(remaining / 3_600_000));
    return hours <= 1 ? "in about an hour" : translateText("in {value1} hours", { value1: String(hours) });
  }
  const midnight = new Date(now);
  midnight.setUTCHours(24, 0, 0, 0);
  const hours = Math.ceil((midnight.getTime() - now) / 3_600_000);
  return hours <= 1 ? "in about an hour" : translateText("in {value1} hours", { value1: String(hours) });
}

/** Checkout context passed to `startCheckout` so Discord Store or Stripe checkout plugs in behind one callback. */
export interface CheckoutRequest {
  product: CreditProduct;
  trigger: PaywallTrigger;
  credits: NonNullable<MeCredits>;
}

export type CheckoutHandler = (request: CheckoutRequest) => void | Promise<void>;

let checkoutHandler: CheckoutHandler | null = null;

/** Register a custom checkout handler (e.g. Stripe Checkout). Pass `null` to restore Discord's App Directory store. */
export function setCheckoutHandler(handler: CheckoutHandler | null) {
  checkoutHandler = handler;
}

/** Resolve the Discord store URL for a product, falling back to the main store if a SKU isn't published yet. */
export function checkoutUrl(credits: NonNullable<MeCredits>, product: CreditProduct): string {
  return credits.products?.[product] ?? credits.store;
}

/**
 * Start checkout for a plan or credit pack. Records the paywall buy event, then delegates to the registered checkout
 * handler (Track D Stripe) or opens Discord's store in a new tab by default.
 */
export async function startCheckout(product: CreditProduct, trigger: PaywallTrigger, credits: NonNullable<MeCredits>): Promise<void> {
  tellPaywall("buy", trigger, product);
  if (checkoutHandler) {
    await checkoutHandler({ product, trigger, credits });
    return;
  }
  const url = checkoutUrl(credits, product);
  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

/** Hard paywall triggers focus on upgrading or topping up, replacing the large invite card with a subtle footer link. */
export function isHardPaywallTrigger(trigger: PaywallTrigger): boolean {
  return trigger !== "gift" && trigger !== "referrals";
}

/** Plan-gated limit triggers where buying a one-time credit pack will not unblock the user, so only Plans are shown. */
export function isTierLimitTrigger(trigger: PaywallTrigger): boolean {
  return trigger.endsWith("_limit");
}

/** Contextual headline and subtitle for every non-invite paywall entry point. */
export const PAYWALL_WORDS: Record<Exclude<PaywallTrigger, "gift" | "referrals">, { title: string; line: (now?: number) => string }> = {
  out: {
    title: "You're out of free AI for today",
    line: (now) => translateText("It comes back {value1}. Credits keep camel-builder going until then.", { value1: String(backIn(now)) }),
  },
  low: {
    title: "You've used most of today's free AI",
    line: (now) => translateText("It comes back {value1}. Credits keep camel-builder going until then.", { value1: String(backIn(now)) }),
  },
  menu: {
    title: "Plans & credits",
    line: () => "Upgrade for more bots, your own custom Discord bot, and monthly AI credits — or grab a top-up pack anytime.",
  },
  made_with: {
    title: "Remove “Made with camelAI”",
    line: () => "camelBot Plus removes it on up to 3 bots, and Pro removes it on all your bots. Or spend 100 credits for 30 days on one bot.",
  },
  bot_limit: {
    title: "You've reached your bot limit",
    line: () => "Your existing bots stay online. Upgrade to camelBot Plus for up to 3 bots, or Pro for up to 10.",
  },
  byob_limit: {
    title: "Run your own Discord bot",
    line: () => "Give your bot its own Discord account, profile, and /commands instead of running through camelBot. Upgrade to Plus for 1 custom Discord bot, or Pro for up to 5.",
  },
  server_limit: {
    title: "You've reached your server limit",
    line: () => "Your existing servers stay connected. Upgrade to camelBot Plus or Pro for unlimited servers per bot.",
  },
  schedule_limit: {
    title: "You've reached your schedule limit",
    line: () => "Existing schedules keep running. Upgrade to Plus for up to 25 schedules per bot, or Pro for up to 100.",
  },
  page_limit: {
    title: "You've reached your custom page limit",
    line: () => "Existing pages stay editable. Upgrade to camelBot Plus or Pro for up to 10 custom pages per bot.",
  },
  collaborator_limit: {
    title: "Build bots with your team",
    line: () => "Upgrade to camelBot Plus to invite 1 collaborator per bot, or Pro for up to 5 collaborators.",
  },
  public_link_limit: {
    title: "Share with a public install link",
    line: () => "Public install links come with camelBot Pro, so anyone can add your bot to their server from one link.",
  },
  capacity_limit: {
    title: "Your bot needs more capacity",
    line: () => "Your bot is handling heavy data and server traffic. Upgrade to Plus for High bot capacity (5× data & traffic), or Pro for Scale (25×).",
  },
};

function hasTierLimitCounts(info: TierLimitInfo | null | undefined): info is TierLimitInfo & { adding: number; needed: number } {
  return typeof info?.adding === "number" && typeof info.needed === "number";
}

/** The localized refusal when the server sent the counts and the resource has words. */
export function tierLimitLine(info: TierLimitInfo | null | undefined): string | null {
  if (!hasTierLimitCounts(info)) return null;
  return tierLimitWords({ ...info, upgradeTier: info.upgradeTier ?? null, upgradeNeeded: info.upgradeNeeded ?? null }, translateText);
}

/** Resolve the headline and copy for a trigger, using the server's message as a fallback for tier limits. */
export function paywallWords(
  trigger: Exclude<PaywallTrigger, "gift" | "referrals">,
  tierLimit?: TierLimitInfo | null,
  now?: number,
  period: "day" | "month" = "day",
): { title: string; line: string } {
  if (period === "month" && trigger === "out") {
    return {
      title: "You're out of free AI for this month",
      line: tierLimit?.message?.trim()
        ? tierLimit.message
        : translateText("It comes back {value1}. Credits keep camel-builder going until then.", { value1: String(backIn(now, "month")) }),
    };
  }
  if (period === "month" && trigger === "low") {
    return {
      title: "You've used most of this month's free AI",
      line: tierLimit?.message?.trim()
        ? tierLimit.message
        : translateText("It comes back {value1}. Credits keep camel-builder going until then.", { value1: String(backIn(now, "month")) }),
    };
  }
  const base = PAYWALL_WORDS[trigger];
  return {
    title: base.title,
    line: tierLimitLine(tierLimit) ?? (tierLimit?.message?.trim() ? tierLimit.message : base.line(now)),
  };
}

/** About how many camel-builder messages are left of the day's free AI: at least 1, as the bar only asks before it's used up. */
export function messagesLeft(budget: Pick<BuilderBudget, "dailyUsd" | "spentUsd">): number {
  return Math.max(1, Math.round(creditsOfCostUsd(budget.dailyUsd - budget.spentUsd) / CREDITS_PER_MESSAGE));
}

/** The bar above the box. `left`: messagesLeft, for the low bar. */
export function usageBarText(level: "low" | "out", left: number, now?: number, period: "day" | "month" = "day"): string {
  if (period === "month") {
    if (level === "out") return translateText("You're out of free AI for this month. It comes back {value1}.", { value1: String(backIn(now, "month")) });
    return translateText("About {value1} {value2} of this month's free AI left. It comes back {value3}.", {
      value1: String(left),
      value2: String(left === 1 ? translateText("message") : translateText("messages")),
      value3: String(backIn(now, "month")),
    });
  }
  if (level === "out") return translateText("You're out of free AI for today. It comes back {value1}.", { value1: String(backIn(now)) });
  return translateText("About {value1} {value2} of today's free AI left. It comes back {value3}.", {
    value1: String(left),
    value2: String(left === 1 ? translateText("message") : translateText("messages")),
    value3: String(backIn(now)),
  });
}

/** One product card in the pricing dialog or Credits page. */
export interface Offer {
  product: CreditProduct;
  name: string;
  price: string;
  /** Beside the price: "one time", "/ mo". */
  per: string;
  button: string;
  points: string[];
  badge?: string;
}

export interface PlanOffer extends Offer {
  product: "plan" | "pro";
  tier: PaidTier;
  capacityLabel: "High" | "Scale";
  monthlyCredits: number;
}

export interface PackOffer extends Offer {
  product: "pack500" | "pack1000" | "pack2500";
  credits: number;
  messages: number;
  bonus?: number;
}

export interface PlanComparisonRow {
  label: string;
  free: string;
  plus: string;
  pro: string;
}

const price = (usd: number) => `$${usd.toFixed(2)}`;
const number = (n: number) => n.toLocaleString("en-US");

/** Full side-by-side Free vs Plus vs Pro breakdown revealed on demand via progressive disclosure. */
export const PLAN_COMPARISON_ROWS: readonly PlanComparisonRow[] = [
  { label: "Live bots", free: `${TIER_LIMITS.free.maxLiveBots}`, plus: `Up to ${TIER_LIMITS.plus.maxLiveBots}`, pro: `Up to ${TIER_LIMITS.pro.maxLiveBots}` },
  { label: "Custom Discord bot", free: "Shared", plus: `${TIER_LIMITS.plus.maxByobApps}`, pro: `Up to ${TIER_LIMITS.pro.maxByobApps}` },
  { label: "Servers per bot", free: TIER_LIMITS.free.maxServersPerBot === null ? "Unlimited" : `Up to ${TIER_LIMITS.free.maxServersPerBot}`, plus: TIER_LIMITS.plus.maxServersPerBot === null ? "Unlimited" : `Up to ${TIER_LIMITS.plus.maxServersPerBot}`, pro: "Unlimited" },
  { label: "Monthly AI credits", free: number(TIER_LIMITS.free.monthlyCredits), plus: number(CREDIT_OFFERS.plan.credits), pro: number(CREDIT_OFFERS.pro.credits) },
  { label: "Remove branding", free: "100 cr/mo", plus: `${TIER_LIMITS.plus.madeWithFreeBots} bots`, pro: "All bots" },
  { label: "Collaborators", free: "—", plus: `${TIER_LIMITS.plus.maxCollaboratorsPerBot} / bot`, pro: `${TIER_LIMITS.pro.maxCollaboratorsPerBot} / bot` },
  { label: "Schedules", free: `${TIER_LIMITS.free.maxSchedulesPerBot} / bot`, plus: `${TIER_LIMITS.plus.maxSchedulesPerBot} / bot`, pro: `${TIER_LIMITS.pro.maxSchedulesPerBot} / bot` },
  { label: "Custom pages", free: `${TIER_LIMITS.free.maxPagesPerBot} / bot`, plus: `${TIER_LIMITS.plus.maxPagesPerBot} / bot`, pro: `${TIER_LIMITS.pro.maxPagesPerBot} / bot` },
  { label: "Public install links", free: "—", plus: "—", pro: "Included" },
  { label: "Bot data & traffic", free: TIER_LIMITS.free.capacityLabel, plus: `${TIER_LIMITS.plus.capacityLabel} (5×)`, pro: `${TIER_LIMITS.pro.capacityLabel} (25×)` },
];

/** Top 3 plain-English highlights for each plan, tailored to whichever trigger opened the paywall. */
export function planHighlights(tier: PaidTier, trigger: PaywallTrigger): string[] {
  const plusCredits = `${number(CREDIT_OFFERS.plan.credits)} AI credits / month (~${aboutMessages(CREDIT_OFFERS.plan.credits)} builds)`;
  const proCredits = `${number(CREDIT_OFFERS.pro.credits)} AI credits / month (~${aboutMessages(CREDIT_OFFERS.pro.credits)} builds)`;
  if (tier === "plus") {
    switch (trigger) {
      case "bot_limit":
        return ["Up to 3 live bots", "1 custom Discord bot", plusCredits];
      case "byob_limit":
        return ["1 custom Discord bot", "Up to 3 live bots", plusCredits];
      case "server_limit":
        return ["Unlimited servers per bot", "Up to 3 live bots", plusCredits];
      case "public_link_limit":
        return ["Unlimited servers per bot", "Up to 3 live bots", plusCredits];
      case "made_with":
        return ["No “Made with camelAI” on 3 bots", plusCredits, "Up to 3 live bots"];
      case "schedule_limit":
        return ["Up to 25 schedules per bot", "High bot capacity (5× data)", plusCredits];
      case "page_limit":
        return ["Up to 10 custom pages per bot", "Up to 3 live bots", plusCredits];
      case "collaborator_limit":
        return ["1 collaborator per bot", "Up to 3 live bots", plusCredits];
      case "capacity_limit":
        return ["High bot capacity (5× data & traffic)", "Up to 3 live bots", plusCredits];
      default:
        return [plusCredits, "Up to 3 bots · 1 custom Discord bot", "High bot capacity (5×) · No branding (3)"];
    }
  }
  switch (trigger) {
    case "bot_limit":
      return ["Up to 10 live bots", "Up to 5 custom Discord bots", proCredits];
    case "byob_limit":
      return ["Up to 5 custom Discord bots", "Up to 10 live bots", proCredits];
    case "server_limit":
      return ["Unlimited servers per bot", "Public install links included", proCredits];
    case "public_link_limit":
      return ["Public install links included", "Unlimited servers per bot", proCredits];
    case "made_with":
      return ["No “Made with camelAI” on all bots", proCredits, "Up to 10 live bots"];
    case "schedule_limit":
      return ["Up to 100 schedules per bot", "Scale bot capacity (25× data)", proCredits];
    case "page_limit":
      return ["Up to 10 custom pages per bot", "Up to 10 live bots", proCredits];
    case "collaborator_limit":
      return ["Up to 5 collaborators per bot", "Up to 10 live bots", proCredits];
    case "capacity_limit":
      return ["Scale bot capacity (25× data & traffic)", "Up to 10 live bots", proCredits];
    default:
      return [proCredits, "Up to 10 bots · Unlimited servers", "Scale bot capacity (25×) · No branding (all)"];
  }
}

function pack(product: "pack500" | "pack1000" | "pack2500"): PackOffer {
  const { credits, priceUsd } = CREDIT_OFFERS[product];
  const small = CREDIT_OFFERS.pack500;
  // Past what the same money buys in small packs.
  const bonus = credits - Math.round(priceUsd / small.priceUsd) * small.credits;
  const messages = aboutMessages(credits);
  return {
    product,
    credits,
    messages,
    ...(bonus > 0 ? { bonus } : {}),
    name: translateText("{value1} credits", { value1: String(number(credits)) }),
    price: price(priceUsd),
    per: "one time",
    button: translateText("Buy {value1} credits", { value1: String(number(credits)) }),
    points: [
      translateText("About {value1} camel-builder messages", { value1: String(messages) }),
      "Your bots can use them too",
      "They never expire",
    ],
    ...(bonus > 0 ? { badge: translateText("{value1} bonus credits", { value1: String(number(bonus)) }) } : {}),
  };
}

export const PACK_OFFERS: readonly PackOffer[] = [pack("pack500"), pack("pack1000"), pack("pack2500")];

/** Highlight the upgrade that helps with this refusal, or the required plan on older refusals. Without a refusal, use the trigger. */
export function recommendedTierFor(trigger: PaywallTrigger, currentTier: PlanTier, tierLimit?: TierLimitInfo | null): PaidTier | null {
  if (currentTier === "pro") return null;
  if (tierLimit) return hasTierLimitCounts(tierLimit) ? tierLimit.upgradeTier ?? null : tierLimit.requiredTier ?? null;
  if (trigger === "public_link_limit" || currentTier === "plus") return "pro";
  return "plus";
}

/**
 * Focused plan cards (3 trigger-relevant highlights each) and one-time credit packs.
 * Accepts either the user's `PlanTier` or a legacy `hasPlan` boolean (`true` => `"plus"`).
 */
export function paywallOffers(
  trigger: PaywallTrigger,
  currentTierOrHasPlan: PlanTier | boolean,
  tierLimit?: TierLimitInfo | null,
): { plans: PlanOffer[]; packs: PackOffer[]; recommendedTier: PaidTier | null; defaultTab: "plans" | "packs"; showPacksTab: boolean } {
  const currentTier: PlanTier = typeof currentTierOrHasPlan === "boolean" ? (currentTierOrHasPlan ? "plus" : "free") : currentTierOrHasPlan;
  const recommendedTier = recommendedTierFor(trigger, currentTier, tierLimit);
  const plans: PlanOffer[] = [
    {
      product: "plan",
      tier: "plus",
      name: TIER_LIMITS.plus.name,
      price: price(CREDIT_OFFERS.plan.priceUsd),
      per: "/ mo",
      button: "Get Plus",
      badge: "Popular",
      capacityLabel: "High",
      monthlyCredits: CREDIT_OFFERS.plan.credits,
      points: planHighlights("plus", trigger),
    },
    {
      product: "pro",
      tier: "pro",
      name: TIER_LIMITS.pro.name,
      price: price(CREDIT_OFFERS.pro.priceUsd),
      per: "/ mo",
      button: currentTier === "plus" ? "Upgrade to Pro" : "Get Pro",
      badge: "Scale",
      capacityLabel: "Scale",
      monthlyCredits: CREDIT_OFFERS.pro.credits,
      points: planHighlights("pro", trigger),
    },
  ];
  const showPacksTab = !isTierLimitTrigger(trigger);
  const defaultTab: "plans" | "packs" = showPacksTab && currentTier === "pro" && (trigger === "out" || trigger === "low" || trigger === "menu") ? "packs" : "plans";
  return {
    plans,
    packs: [...PACK_OFFERS],
    recommendedTier,
    defaultTab,
    showPacksTab,
  };
}
