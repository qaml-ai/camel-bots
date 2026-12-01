import { translate } from "@/i18n";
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
  type PaywallPlacement,
  type PaywallTrigger,
} from "@shared/paywall";
import { TIER_LIMITS, type PaidTier, type PlanTier } from "@shared/tiers";
import { capacityTimes } from "@shared/capacity";
import { tierLimitWords } from "@shared/tier-limit-words";
import { closedForPeriod } from "./usage";

/**
 * The paywall (components/discord/paywall-dialog.tsx): one dialog for the whole app, opened from anywhere with
 * openPaywall (or automatically when a 402 `tier_limit` arrives from the API). It opens by itself at most once a UTC
 * day when camel-builder's free AI stops a message. Every other way in is a click or a tier-limit refusal.
 */

interface PaywallState {
  /** Why it's open now; null while closed. */
  trigger: PaywallTrigger | null;
  /** Structured tier-limit details when opened from a 402 `tier_limit` refusal, or before one (an own app with no room). */
  tierLimit: TierLimitInfo | null;
  /** Where it opened, when that's worth telling apart in the ops events (@shared/paywall PAYWALL_PLACEMENTS). */
  placement: PaywallPlacement | null;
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
  placement: null,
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

/**
 * What happened in the paywall, for the ops events, with where the open one opened. Failing to tell changes nothing for
 * the person.
 */
export function tellPaywall(action: PaywallAction, trigger: PaywallTrigger, product?: CreditProduct) {
  const placement = state.trigger === trigger ? state.placement : null;
  void api.paywallEvent({ action, trigger, ...(product ? { product } : {}), ...(placement ? { placement } : {}) }).catch(() => {});
}

let returnTo: HTMLElement | null = null;

/**
 * Opens the paywall, from a click or a tier-limit refusal. `returnFocus`: where focus returns once closed. `placement`:
 * where it opened, for the ops events.
 */
export function openPaywall(trigger: PaywallTrigger, returnFocus?: HTMLElement | null, tierLimit?: TierLimitInfo | null, placement?: PaywallPlacement) {
  returnTo = returnFocus ?? (globalThis.document?.activeElement as HTMLElement | null | undefined) ?? null;
  set({ trigger, tierLimit: tierLimit ?? null, placement: placement ?? null });
  tellPaywall("shown", trigger);
}

export const closePaywall = () => set({ trigger: null, tierLimit: null, placement: null });

// Any 402 tier_limit returned by the real API opens the paywall on the matching resource trigger automatically.
onTierLimitError((detail) => {
  openPaywall(TIER_RESOURCE_TRIGGERS[detail.resource], undefined, detail, "refusal");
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

/** Record the UTC day the bar was closed. It stays closed until the free AI period ends. */
export function closeLowBar(now = Date.now()) {
  const today = utcDay(now);
  write(LOW_KEY, today);
  set({ lowClosedOn: today });
}

/**
 * What the bar above the box says about camel-builder's free AI: `out`, `low` (80% used) or nothing. Nothing for anyone
 * with credits, who go on past the free AI without noticing, nor while the balance can't be read.
 * A low-bar dismissal lasts for the current UTC day or month, according to the free AI period.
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
  return used >= 0.8 && !closedForPeriod(lowClosedOn, today, credits.freePeriod) ? "low" : null;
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
      return days === 1 ? translate("in 1 day") : translate("in {value1} days", { value1: String(days) });
    }
    const hours = Math.max(1, Math.ceil(remaining / 3_600_000));
    return hours <= 1 ? translate("in about an hour") : translate("in {value1} hours", { value1: String(hours) });
  }
  const midnight = new Date(now);
  midnight.setUTCHours(24, 0, 0, 0);
  const hours = Math.ceil((midnight.getTime() - now) / 3_600_000);
  return hours <= 1 ? translate("in about an hour") : translate("in {value1} hours", { value1: String(hours) });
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
    get title() { return translate("You're out of free AI for today"); },
    line: (now) => translate("It comes back {value1}. Credits keep camel-builder going until then.", { value1: backIn(now) }),
  },
  low: {
    get title() { return translate("You've used most of today's free AI"); },
    line: (now) => translate("It comes back {value1}. Credits keep camel-builder going until then.", { value1: backIn(now) }),
  },
  menu: {
    get title() { return translate("Plans & credits"); },
    line: () => translate("Upgrade for more bots, more custom Discord bots, and monthly AI credits. Or buy a top-up pack anytime."),
  },
  made_with: {
    get title() { return translate("Remove “Made with camelAI”"); },
    line: () => translate("camelBot Plus removes it on up to {bots} bots, and Pro removes it on all your bots. Or spend {credits} credits for {days} days on one bot.", { bots: TIER_LIMITS.plus.madeWithFreeBots!, credits: 100, days: 30 }),
  },
  bot_limit: {
    get title() { return translate("You've reached your bot limit"); },
    line: () => translate("Your existing bots stay online. Upgrade to camelBot Plus for up to {plus} bots, or Pro for up to {pro}.", { plus: TIER_LIMITS.plus.maxLiveBots, pro: TIER_LIMITS.pro.maxLiveBots }),
  },
  byob_limit: {
    get title() { return translate("Run your own Discord bot"); },
    line: () => translate("Give your bot its own Discord account, profile, and /commands instead of running through camelBot. Upgrade to Plus for up to {plus} custom Discord bots, or Pro for up to {pro}.", { plus: TIER_LIMITS.plus.maxByobApps, pro: TIER_LIMITS.pro.maxByobApps }),
  },
  server_limit: {
    get title() { return translate("You've reached your server limit"); },
    line: () => translate("Your existing servers stay connected. Upgrade to camelBot Plus or Pro for unlimited servers per bot."),
  },
  schedule_limit: {
    get title() { return translate("You've reached your schedule limit"); },
    line: () => translate("Existing schedules keep running. Upgrade to Plus for up to {plus} schedules per bot, or Pro for up to {pro}.", { plus: TIER_LIMITS.plus.maxSchedulesPerBot, pro: TIER_LIMITS.pro.maxSchedulesPerBot }),
  },
  page_limit: {
    get title() { return translate("You've reached your custom page limit"); },
    line: () => translate("Existing pages stay editable. Upgrade to camelBot Plus or Pro for up to {pages} custom pages per bot.", { pages: TIER_LIMITS.plus.maxPagesPerBot }),
  },
  collaborator_limit: {
    get title() { return translate("Build bots with your team"); },
    line: () => translate("Upgrade to camelBot Plus to invite {plus} collaborator per bot, or Pro for up to {pro} collaborators.", { plus: TIER_LIMITS.plus.maxCollaboratorsPerBot, pro: TIER_LIMITS.pro.maxCollaboratorsPerBot }),
  },
  public_link_limit: {
    get title() { return translate("Share with a public install link"); },
    line: () => translate("Public install links come with camelBot Pro, so anyone can add your bot to their server from one link."),
  },
  capacity_limit: {
    get title() { return translate("Your bot needs more capacity"); },
    line: () => translate("Your bot is handling a lot of data and traffic. Plus gives it {plusStorage}× the storage and {plusTraffic}× the traffic of Free, and Pro gives it {proStorage}× and {proTraffic}×.", {
      plusStorage: capacityTimes("plus").storage, plusTraffic: capacityTimes("plus").traffic, proStorage: capacityTimes("pro").storage, proTraffic: capacityTimes("pro").traffic,
    }),
  },
};

function hasTierLimitCounts(info: TierLimitInfo | null | undefined): info is TierLimitInfo & { adding: number; needed: number } {
  return typeof info?.adding === "number" && typeof info.needed === "number";
}

/** The localized refusal when the server sent the counts and the resource has words. */
export function tierLimitLine(info: TierLimitInfo | null | undefined): string | null {
  if (!hasTierLimitCounts(info)) return null;
  return tierLimitWords({ ...info, upgradeTier: info.upgradeTier ?? null, upgradeNeeded: info.upgradeNeeded ?? null }, translate);
}

/** Resolve the headline and copy for a trigger, using the server's message as a fallback for tier limits. */
export function paywallWords(
  trigger: Exclude<PaywallTrigger, "gift" | "referrals">,
  tierLimit?: TierLimitInfo | null,
  now?: number,
  period: "day" | "month" = "day",
): { title: string; line: string } {
  if (tierLimit?.editor) {
    return {
      title: translate("The owner's plan is at its limit"),
      line: tierLimitLine(tierLimit) ?? (tierLimit.message?.trim() || translate("Ask the owner to make room.")),
    };
  }
  if (period === "month" && (trigger === "out" || trigger === "low")) {
    return {
      title: trigger === "out" ? translate("You're out of free AI for this month") : translate("You've used most of this month's free AI"),
      line: tierLimit?.message?.trim() || translate("It comes back {value1}. Credits keep camel-builder going until then.", { value1: backIn(now, "month") }),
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
    if (level === "out") return translate("You're out of free AI for this month. It comes back {value1}.", { value1: String(backIn(now, "month")) });
    return translate("About {value1} {value2} of this month's free AI left. It comes back {value3}.", {
      value1: String(left),
      value2: String(left === 1 ? translate("message") : translate("messages")),
      value3: String(backIn(now, "month")),
    });
  }
  if (level === "out") return translate("You're out of free AI for today. It comes back {value1}.", { value1: String(backIn(now)) });
  return translate("About {value1} {value2} of today's free AI left. It comes back {value3}.", {
    value1: String(left),
    value2: String(left === 1 ? translate("message") : translate("messages")),
    value3: String(backIn(now)),
  });
}

/** One product card in the pricing dialog or Credits page. */
export interface Offer {
  product: CreditProduct;
  name: string;
  price: string;
  /** Beside the price: translate("one time"), translate("/ mo"). */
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

const price = (usd: number, locale: string) => new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(usd);

/** Full side-by-side Free vs Plus vs Pro breakdown, formatted when opened in the viewer's language. */
export function PLAN_COMPARISON_ROWS(freePeriod: "day" | "month" = "month", locale = "en"): readonly PlanComparisonRow[] {
  const { free, plus, pro } = TIER_LIMITS;
  const number = new Intl.NumberFormat(locale).format;
  const upTo = (count: number | null) => count === null ? translate("Unlimited") : translate("Up to {count}", { count: number(count) });
  const perBot = (count: number) => translate("{count} / bot", { count: number(count) });
  const plusCap = capacityTimes("plus");
  const proCap = capacityTimes("pro");
  return [
    { label: translate("Live bots"), free: number(free.maxLiveBots), plus: upTo(plus.maxLiveBots), pro: upTo(pro.maxLiveBots) },
    { label: translate("Custom Discord bot"), free: free.maxByobApps === 0 ? translate("Shared") : number(free.maxByobApps), plus: plus.maxByobApps === 1 ? number(1) : upTo(plus.maxByobApps), pro: upTo(pro.maxByobApps) },
    { label: translate("Servers per bot"), free: upTo(free.maxServersPerBot), plus: upTo(plus.maxServersPerBot), pro: upTo(pro.maxServersPerBot) },
    { label: translate("Monthly AI credits"), free: freePeriod === "day" ? translate("Daily free") : number(free.monthlyCredits), plus: number(CREDIT_OFFERS.plan.credits), pro: number(CREDIT_OFFERS.pro.credits) },
    { label: translate("Remove branding"), free: translate("{credits} cr/mo", { credits: number(100) }), plus: translate("{count} bots", { count: number(plus.madeWithFreeBots!) }), pro: translate("All bots") },
    { label: translate("Collaborators"), free: "—", plus: perBot(plus.maxCollaboratorsPerBot), pro: perBot(pro.maxCollaboratorsPerBot) },
    { label: translate("Schedules"), free: perBot(free.maxSchedulesPerBot), plus: perBot(plus.maxSchedulesPerBot), pro: perBot(pro.maxSchedulesPerBot) },
    { label: translate("Custom pages"), free: perBot(free.maxPagesPerBot), plus: perBot(plus.maxPagesPerBot), pro: perBot(pro.maxPagesPerBot) },
    { label: translate("Public install links"), free: "—", plus: "—", pro: translate("Included") },
    { label: translate("Bot storage"), free: translate("Standard"), plus: `${plusCap.storage}×`, pro: `${proCap.storage}×` },
    { label: translate("Bot traffic"), free: translate("Standard"), plus: `${plusCap.traffic}×`, pro: `${proCap.traffic}×` },
  ];
}

/** Three highlights for each plan, tailored to whichever trigger opened the paywall. */
export function planHighlights(tier: PaidTier, trigger: PaywallTrigger, locale = "en"): string[] {
  const plus = tier === "plus";
  const limits = TIER_LIMITS[tier];
  const number = new Intl.NumberFormat(locale).format;
  const credits = plus ? CREDIT_OFFERS.plan.credits : CREDIT_OFFERS.pro.credits;
  const monthly = translate("{credits} AI credits a month (about {messages} camel-builder messages)", { credits: number(credits), messages: number(aboutMessages(credits)) });
  const bots = number(limits.maxLiveBots);
  const apps = number(limits.maxByobApps);
  const liveBots = translate("Up to {bots} live bots", { bots });
  const customBots = limits.maxByobApps === 1 ? translate("{apps} custom Discord bot", { apps }) : translate("Up to {apps} custom Discord bots", { apps });
  const { storage, traffic } = capacityTimes(tier);
  switch (trigger) {
    case "bot_limit":
      return [liveBots, customBots, monthly];
    case "byob_limit":
      return [customBots, liveBots, monthly];
    case "server_limit":
      return [translate("Unlimited servers per bot"), plus ? liveBots : translate("Public install links included"), monthly];
    case "public_link_limit":
      return plus ? [liveBots, customBots, monthly]
        : [translate("Public install links included"), liveBots, monthly];
    case "made_with":
      return [plus ? translate("No “Made with camelAI” on {bots} bots", { bots: number(limits.madeWithFreeBots!) }) : translate("No “Made with camelAI” on all bots"), monthly, liveBots];
    case "schedule_limit":
      return [translate("Up to {count} schedules per bot", { count: number(limits.maxSchedulesPerBot) }),
        plus ? translate("High bot capacity ({storage}× storage, {traffic}× traffic)", { storage, traffic }) : translate("Scale bot capacity ({storage}× storage, {traffic}× traffic)", { storage, traffic }), monthly];
    case "page_limit":
      return [translate("Up to {count} custom pages per bot", { count: number(limits.maxPagesPerBot) }), liveBots, monthly];
    case "collaborator_limit":
      return [plus ? translate("{count} collaborator per bot", { count: number(limits.maxCollaboratorsPerBot) })
        : translate("Up to {count} collaborators per bot", { count: number(limits.maxCollaboratorsPerBot) }), liveBots, monthly];
    case "capacity_limit":
      return [plus ? translate("High bot capacity ({storage}× storage, {traffic}× traffic)", { storage, traffic }) : translate("Scale bot capacity ({storage}× storage, {traffic}× traffic)", { storage, traffic }), liveBots, monthly];
    default:
      return plus ? [monthly, translate("Up to {bots} bots · {apps} custom Discord bots", { bots, apps }),
        translate("High bot capacity · No branding on {count} bots", { count: number(limits.madeWithFreeBots!) })]
        : [monthly, translate("Up to {bots} bots · {apps} custom Discord bots", { bots, apps }), translate("Scale bot capacity · No branding on any bot")];
  }
}

function pack(product: PackOffer["product"], locale: string): PackOffer {
  const number = new Intl.NumberFormat(locale).format;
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
    name: translate("{value1} credits", { value1: number(credits) }),
    price: price(priceUsd, locale),
    per: translate("one time"),
    button: translate("Buy {value1} credits", { value1: number(credits) }),
    points: [
      translate("About {value1} camel-builder messages", { value1: number(messages) }),
      translate("Your bots can use them too"),
      translate("They never expire"),
    ],
    ...(bonus > 0 ? { badge: translate("{value1} bonus credits", { value1: number(bonus) }) } : {}),
  };
}

export const PACK_OFFERS = (locale = "en"): PackOffer[] => [pack("pack500", locale), pack("pack1000", locale), pack("pack2500", locale)];

/** Highlight the upgrade that helps with this refusal, or the required plan on older refusals. Without a refusal, use the trigger. */
export function recommendedTierFor(trigger: PaywallTrigger, currentTier: PlanTier, tierLimit?: TierLimitInfo | null): PaidTier | null {
  if (tierLimit?.editor || currentTier === "pro") return null;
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
  locale = "en",
): { plans: PlanOffer[]; packs: PackOffer[]; recommendedTier: PaidTier | null; defaultTab: "plans" | "packs"; showPacksTab: boolean } {
  const currentTier: PlanTier = typeof currentTierOrHasPlan === "boolean" ? (currentTierOrHasPlan ? "plus" : "free") : currentTierOrHasPlan;
  const recommendedTier = recommendedTierFor(trigger, currentTier, tierLimit);
  const plans: PlanOffer[] = [
    {
      product: "plan",
      tier: "plus",
      name: TIER_LIMITS.plus.name,
      price: price(CREDIT_OFFERS.plan.priceUsd, locale),
      per: translate("/ mo"),
      button: translate("Get Plus"),
      badge: translate("Popular"),
      capacityLabel: "High",
      monthlyCredits: CREDIT_OFFERS.plan.credits,
      points: planHighlights("plus", trigger, locale),
    },
    {
      product: "pro",
      tier: "pro",
      name: TIER_LIMITS.pro.name,
      price: price(CREDIT_OFFERS.pro.priceUsd, locale),
      per: translate("/ mo"),
      button: currentTier === "plus" ? translate("Upgrade to Pro") : translate("Get Pro"),
      badge: translate("Scale"),
      capacityLabel: "Scale",
      monthlyCredits: CREDIT_OFFERS.pro.credits,
      points: planHighlights("pro", trigger, locale),
    },
  ];
  const showPacksTab = !isTierLimitTrigger(trigger);
  const defaultTab: "plans" | "packs" = showPacksTab && currentTier === "pro" && (trigger === "out" || trigger === "low" || trigger === "menu") ? "packs" : "plans";
  return {
    plans,
    packs: PACK_OFFERS(locale),
    recommendedTier,
    defaultTab,
    showPacksTab,
  };
}
