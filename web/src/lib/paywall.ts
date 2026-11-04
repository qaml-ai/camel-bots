import { translate as translateText } from "@/i18n";
import { useSyncExternalStore } from "react";
import { api } from "@/api";
import type { BuilderBudget, MeCredits } from "@/api/types";
import { aboutMessages, CREDIT_OFFERS, CREDITS_PER_MESSAGE, creditsOfCostUsd, type CreditProduct, type PaywallAction, type PaywallTrigger } from "@shared/paywall";

/**
 * The paywall (components/discord/paywall-dialog.tsx): one dialog for the whole app, opened from anywhere with
 * openPaywall. It opens by itself at most once a UTC day, on this browser, and only when camel-builder's free AI has
 * just stopped something the person asked for. Every other way in is a click, and what's used up stays said in the bar
 * above the message box (usageLevel), which never blocks anything.
 */

interface PaywallState {
  /** Why it's open now; null while closed. */
  trigger: PaywallTrigger | null;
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

let state: PaywallState = { trigger: null, outOn: null, lowClosedOn: typeof window === "undefined" ? null : read(LOW_KEY), retry: null };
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

/** Opens the paywall, from a click. `returnFocus`: where the focus goes once it closes, when what's focused now won't last (an item in a menu). */
export function openPaywall(trigger: PaywallTrigger, returnFocus?: HTMLElement | null) {
  returnTo = returnFocus ?? (globalThis.document?.activeElement as HTMLElement | null | undefined) ?? null;
  set({ trigger });
  tellPaywall("shown", trigger);
}

export const closePaywall = () => set({ trigger: null });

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
export function usageLevel(input: { budget: BuilderBudget | undefined; budgetDay?: string | null; credits: MeCredits; outOn: string | null; lowClosedOn: string | null }, now = Date.now()): "low" | "out" | null {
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

/** The dialog's headline and the line under it, for each way in that has its own. */
export const PAYWALL_WORDS: Record<Exclude<PaywallTrigger, "gift" | "referrals">, { title: string; line: (now?: number) => string }> = {
  out: { title: "You're out of free AI for today", line: (now) => translateText("It comes back {value1}. Credits keep camel-builder going until then.", { value1: String(backIn(now)) }) },
  low: { title: "You've used most of today's free AI", line: (now) => translateText("It comes back {value1}. Credits keep camel-builder going until then.", { value1: String(backIn(now)) }) },
  menu: { title: "Get more AI", line: () => translateText("You get free AI every day, and it is always used first. Credits keep camel-builder and your bots going after it runs out.") },
  made_with: { title: "Take “Made with camelAI” off your bots", line: () => translateText("camelBot Plus takes it off up to 3 bots. Or use 100 credits a month for each bot.") },
};

/** About how many camel-builder messages are left of the day's free AI: at least 1, as the bar only asks before it's used up. */
export function messagesLeft(budget: Pick<BuilderBudget, "dailyUsd" | "spentUsd">): number {
  return Math.max(1, Math.round(creditsOfCostUsd(budget.dailyUsd - budget.spentUsd) / CREDITS_PER_MESSAGE));
}

/** The bar above the box. `left`: messagesLeft, for the low bar. */
export function usageBarText(level: "low" | "out", left: number, now?: number): string {
  if (level === "out") return translateText("You're out of free AI for today. It comes back {value1}.", { value1: String(backIn(now)) });
  return translateText("About {value1} {value2} of today's free AI left. It comes back {value3}.", { value1: String(left), value2: String((left === 1 ? translateText("message") : translateText("messages"))), value3: String(backIn(now)) });
}

/** One thing to buy, as a card or a line in the dialog. */
export interface Offer {
  product: CreditProduct;
  name: string;
  price: string;
  /** Beside the price: "one time", "a month". */
  per: string;
  button: string;
  points: string[];
  badge?: string;
}

const price = (usd: number) => `$${usd.toFixed(2)}`;
const number = (n: number) => n.toLocaleString("en-US");

function pack(product: Exclude<CreditProduct, "plan">): Offer {
  const { credits, priceUsd } = CREDIT_OFFERS[product];
  const small = CREDIT_OFFERS.pack500;
  // Past what the same money buys in small packs.
  const bonus = credits - Math.round(priceUsd / small.priceUsd) * small.credits;
  return {
    product,
    name: translateText("{value1} credits", { value1: String(number(credits)) }),
    price: price(priceUsd),
    per: "one time",
    button: translateText("Buy {value1} credits", { value1: String(number(credits)) }),
    points: [translateText("About {value1} camel-builder messages", { value1: String(aboutMessages(credits)) }), "Your bots can use them too", "They never expire"],
    ...(bonus > 0 ? { badge: translateText("{value1} bonus credits", { value1: String(number(bonus)) }) } : {}),
  };
}

const PLUS: Offer = {
  product: "plan",
  name: "camelBot Plus",
  price: price(CREDIT_OFFERS.plan.priceUsd),
  per: "a month",
  button: "Get Plus",
  badge: "Best value",
  points: [
    `${number(CREDIT_OFFERS.plan.credits)} credits every month. About ${aboutMessages(CREDIT_OFFERS.plan.credits)} messages.`,
    "Takes “Made with camelAI” off up to 3 of your bots",
    "Renews each month. Your free AI is used first. Unused credits end with the month.",
  ],
};

/**
 * What the dialog offers. The smallest pack leads, with Plus beside it, the two most people can say yes to: many are young
 * with little money, and half of all sales were the small pack. The bigger packs are a line under them, still the most
 * credits for the money (docs/paid-credits.md). Where Plus is the answer (`made_with`) it goes first, with the small pack
 * beside it, as the line only takes 100 credits a month. Someone with Plus is offered packs alone.
 */
export function paywallOffers(trigger: PaywallTrigger, hasPlan: boolean): { cards: Offer[]; more: Offer[] } {
  if (hasPlan) return { cards: [pack("pack500"), pack("pack1000")], more: [pack("pack2500")] };
  if (trigger === "made_with") return { cards: [PLUS, pack("pack500")], more: [pack("pack1000"), pack("pack2500")] };
  return { cards: [pack("pack500"), PLUS], more: [pack("pack1000"), pack("pack2500")] };
}
