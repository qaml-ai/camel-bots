import { translate as translateText } from "@/i18n";
import { useSyncExternalStore } from "react";
import { api } from "@/api";
import { onTierLimitError, type BuilderBudget, type MeCredits, type TierLimitInfo } from "@/api/types";
import {
  aboutMessages,
  CREDIT_OFFERS,
  CREDITS_PER_MESSAGE,
  creditsOfCostUsd,
  TIER_RESOURCE_TRIGGERS,
  type CreditProduct,
  type PaywallAction,
  type PaywallTrigger,
} from "@shared/paywall";
import { TIER_LIMITS, type PaidTier, type PlanTier } from "@shared/tiers";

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

let state: PaywallState = {
  trigger: null,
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

/** When the free AI comes back, in the server's words for it (src/app/ai.ts resetsIn), so the app says one time: "in 4 hours", "in about an hour". */
export function backIn(now = Date.now()): string {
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
    line: () => "Upgrade for more live bots, custom Discord apps, higher bot capacity, and monthly AI credits — or top up anytime with packs that never expire.",
  },
  made_with: {
    title: "Remove “Made with camelAI” from your bots",
    line: () => "camelBot Plus removes it on up to 3 bots, and camelBot Pro removes it on all your bots. Or spend 100 credits for 30 days on one bot.",
  },
  bot_limit: {
    title: "Live bot limit reached",
    line: () => "You've reached your Free plan limit of 1 live bot. Existing bots stay online — upgrade to camelBot Plus for up to 3 bots, or camelBot Pro for up to 10.",
  },
  byob_limit: {
    title: "Connect your own Discord app",
    line: () => "Run your bot with its own name, avatar, and slash commands. Upgrade to camelBot Plus for 1 custom Discord app, or camelBot Pro for up to 5.",
  },
  server_limit: {
    title: "Server limit reached",
    line: () => "Existing servers stay connected — upgrade to camelBot Plus for up to 10 servers per bot, or camelBot Pro for unlimited servers.",
  },
  schedule_limit: {
    title: "Schedule limit reached",
    line: () => "Existing schedules keep running — upgrade to camelBot Plus for up to 25 repeating schedules per bot, or camelBot Pro for up to 100.",
  },
  page_limit: {
    title: "Custom page limit reached",
    line: () => "Existing pages stay editable — upgrade to camelBot Plus or Pro for up to 10 custom web pages per bot.",
  },
  collaborator_limit: {
    title: "Collaborator limit reached",
    line: () => "Build bots together with your team. Upgrade to camelBot Plus for 1 collaborator per bot, or camelBot Pro for up to 5.",
  },
  public_link_limit: {
    title: "Share your bot with a public install link",
    line: () => "Public install links are included with camelBot Pro. Existing active links stay on — upgrade to Pro to share a public link for your bot.",
  },
  capacity_limit: {
    title: "Bot capacity limit reached",
    line: () => "Your bot is handling heavy traffic. Upgrade to camelBot Plus for High capacity, or camelBot Pro for Scale capacity.",
  },
};

/** Resolve the headline and copy for a trigger, preferring the server's exact tier-limit message when available. */
export function paywallWords(
  trigger: Exclude<PaywallTrigger, "gift" | "referrals">,
  tierLimit?: TierLimitInfo | null,
  now?: number,
): { title: string; line: string } {
  const base = PAYWALL_WORDS[trigger];
  return {
    title: base.title,
    line: tierLimit?.message?.trim() ? tierLimit.message : base.line(now),
  };
}

/** About how many camel-builder messages are left of the day's free AI: at least 1, as the bar only asks before it's used up. */
export function messagesLeft(budget: Pick<BuilderBudget, "dailyUsd" | "spentUsd">): number {
  return Math.max(1, Math.round(creditsOfCostUsd(budget.dailyUsd - budget.spentUsd) / CREDITS_PER_MESSAGE));
}

/** The bar above the box. `left`: messagesLeft, for the low bar. */
export function usageBarText(level: "low" | "out", left: number, now?: number): string {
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
  /** Beside the price: "one time", "/ month". */
  per: string;
  button: string;
  points: string[];
  badge?: string;
}

export interface PlanOffer extends Offer {
  product: "plan" | "pro";
  tier: PaidTier;
  tagline: string;
  capacityLabel: "High" | "Scale";
  monthlyCredits: number;
}

export interface PackOffer extends Offer {
  product: "pack500" | "pack1000" | "pack2500";
  credits: number;
  messages: number;
  bonus?: number;
}

const price = (usd: number) => `$${usd.toFixed(2)}`;
const number = (n: number) => n.toLocaleString("en-US");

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

const PLUS_PLAN: PlanOffer = {
  product: "plan",
  tier: "plus",
  name: TIER_LIMITS.plus.name,
  tagline: "For active builders and custom bots",
  price: price(CREDIT_OFFERS.plan.priceUsd),
  per: "/ month",
  button: "Get Plus",
  badge: "Popular",
  capacityLabel: "High",
  monthlyCredits: CREDIT_OFFERS.plan.credits,
  points: [
    `${TIER_LIMITS.plus.maxLiveBots} live bots · ${TIER_LIMITS.plus.maxByobApps} custom Discord app (BYOB)`,
    `Up to ${TIER_LIMITS.plus.maxServersPerBot} servers per bot`,
    `${number(CREDIT_OFFERS.plan.credits)} monthly AI credits (~${aboutMessages(CREDIT_OFFERS.plan.credits)} messages)`,
    `No “Made with camelAI” on up to ${TIER_LIMITS.plus.madeWithFreeBots} bots`,
    `${TIER_LIMITS.plus.maxCollaboratorsPerBot} collaborator · ${TIER_LIMITS.plus.maxSchedulesPerBot} schedules · ${TIER_LIMITS.plus.maxPagesPerBot} custom pages`,
    `Bot capacity: ${TIER_LIMITS.plus.capacityLabel}`,
  ],
};

const PRO_PLAN: PlanOffer = {
  product: "pro",
  tier: "pro",
  name: TIER_LIMITS.pro.name,
  tagline: "For growing communities and public bots",
  price: price(CREDIT_OFFERS.pro.priceUsd),
  per: "/ month",
  button: "Get Pro",
  badge: "Scale",
  capacityLabel: "Scale",
  monthlyCredits: CREDIT_OFFERS.pro.credits,
  points: [
    `${TIER_LIMITS.pro.maxLiveBots} live bots · ${TIER_LIMITS.pro.maxByobApps} custom Discord apps (BYOB)`,
    "Unlimited servers per bot & public install links",
    `${number(CREDIT_OFFERS.pro.credits)} monthly AI credits (~${aboutMessages(CREDIT_OFFERS.pro.credits)} messages)`,
    "No “Made with camelAI” on all bots",
    `${TIER_LIMITS.pro.maxCollaboratorsPerBot} collaborators · ${TIER_LIMITS.pro.maxSchedulesPerBot} schedules · ${TIER_LIMITS.pro.maxPagesPerBot} custom pages`,
    `Bot capacity: ${TIER_LIMITS.pro.capacityLabel}`,
  ],
};

export const PLAN_OFFERS: readonly PlanOffer[] = [PLUS_PLAN, PRO_PLAN];
export const PACK_OFFERS: readonly PackOffer[] = [pack("pack500"), pack("pack1000"), pack("pack2500")];

/** Which paid tier should be visually highlighted for this trigger and the user's current plan. */
export function recommendedTierFor(trigger: PaywallTrigger, currentTier: PlanTier, tierLimit?: TierLimitInfo | null): PaidTier | null {
  if (currentTier === "pro") return null;
  if (tierLimit?.requiredTier) return tierLimit.requiredTier;
  if (trigger === "public_link_limit" || currentTier === "plus") return "pro";
  return "plus";
}

/**
 * Plans and one-time credit packs for the paywall dialog and Credits page.
 * Accepts either the user's `PlanTier` or a legacy `hasPlan` boolean (`true` => `"plus"`).
 */
export function paywallOffers(
  trigger: PaywallTrigger,
  currentTierOrHasPlan: PlanTier | boolean,
  tierLimit?: TierLimitInfo | null,
): { plans: PlanOffer[]; packs: PackOffer[]; recommendedTier: PaidTier | null; packsFirst: boolean } {
  const currentTier: PlanTier = typeof currentTierOrHasPlan === "boolean" ? (currentTierOrHasPlan ? "plus" : "free") : currentTierOrHasPlan;
  const recommendedTier = recommendedTierFor(trigger, currentTier, tierLimit);
  const plans = PLAN_OFFERS.map((plan) => {
    if (plan.tier === "pro" && currentTier === "plus") return { ...plan, button: "Upgrade to Pro" };
    return plan;
  });
  return {
    plans,
    packs: [...PACK_OFFERS],
    recommendedTier,
    packsFirst: currentTier === "pro" && (trigger === "out" || trigger === "low" || trigger === "menu"),
  };
}
