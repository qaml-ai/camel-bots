/**
 * The credit packs and subscriptions sold through Discord's Premium Apps (docs/paid-credits.md).
 * CREDIT_SKUS requires the three packs and Plus (plan) and optionally accepts Pro (pro).
 * Each subscription uses its own type-5 SKU. Unset, paid credits are off: nothing offers them,
 * grants them or charges them, and the free amounts are set in src/shared/free-tier.ts.
 */
import type { Db, Sql } from "../db.ts";
import { activeDiscordPlan } from "./discord-plan.ts";
import { TIER_LIMITS, type PlanTier } from "../shared/tiers.ts";
import { ComponentType } from "../discord/api.ts";
import { DiscordApiError } from "../discord/rest.ts";

import { CREDIT_OFFERS, CREDIT_PRODUCTS, type CreditProduct, CREDIT_MARKUP_BPS } from "../shared/paywall.ts";
export { CREDIT_PRODUCTS, type CreditProduct } from "../shared/paywall.ts";

/** What each grants: a pack once, the plan each month. */
export const PRODUCT_CREDITS: Readonly<Record<CreditProduct, number>> = Object.freeze(Object.fromEntries(CREDIT_PRODUCTS.map(product => [product, CREDIT_OFFERS[product].credits])) as Record<CreditProduct, number>);

/** A credit in camelRun's balance units (charged micro-USD): 1 credit = 1 cent of what we charge. */
export const CREDIT_MICRO_USD = 10_000;
export { CREDIT_MARKUP_BPS };

/**
 * What 30 days of one bot without the "Made with camelAI" line cost outside a plan's included places.
 */
export const MADE_WITH_OFF_CREDITS = 100;
export const MADE_WITH_OFF_DAYS = 30;
/**
 * How many bots camelBot Plus takes the line off (decided 2026-10-28): 92% of owners with live bots have 3 or fewer,
 * and the cap keeps the line on the biggest bots (docs/paid-credits.md, "Why").
 */
export const MADE_WITH_PLAN_BOTS = 3;

/** A balance in camelRun's units, as whole credits (rounded down: never shows more than there is). */
/** A balance as whole credits, owed ones below zero (rounded down, so a debt never shows less than it is). */
export const signedCreditsOf = (microUsd: number) => Math.floor(microUsd / CREDIT_MICRO_USD);
export const creditsOf = (microUsd: number) => Math.max(0, Math.floor(microUsd / CREDIT_MICRO_USD));
/** Credits in camelRun's units. */
export const microOfCredits = (credits: number) => Math.round(credits * CREDIT_MICRO_USD);

export const madeWithLimitForTier = (tier: PlanTier): number | null => TIER_LIMITS[tier].madeWithFreeBots;

export const REQUIRED_CREDIT_PRODUCTS = ["pack500", "pack1000", "pack2500", "plan"] as const;
export type RequiredCreditProduct = (typeof REQUIRED_CREDIT_PRODUCTS)[number];

export interface CreditSkus {
  /** Each product's SKU id. */
  sku: Readonly<Record<RequiredCreditProduct, string> & Partial<Record<Exclude<CreditProduct, RequiredCreditProduct>, string>>>;
  /** Each SKU id's product. */
  product: ReadonlyMap<string, CreditProduct>;
}

/** CREDIT_SKUS read; null when unset or empty (paid credits off). A malformed value throws: the node must not start half right. */
export function parseCreditSkus(value: string | undefined): CreditSkus | null {
  if (!value?.trim()) return null;
  const sku: Partial<Record<CreditProduct, string>> = {};
  const product = new Map<string, CreditProduct>();
  for (const part of value.split(",").map(entry => entry.trim()).filter(Boolean)) {
    const [name, id, ...rest] = part.split(":").map(piece => piece.trim());
    if (rest.length || !(CREDIT_PRODUCTS as readonly string[]).includes(name) || !/^\d{17,20}$/.test(id ?? "")) {
      throw new Error(`CREDIT_SKUS: "${part}" is not <product>:<sku id> (products: ${CREDIT_PRODUCTS.join(", ")})`);
    }
    if (sku[name as CreditProduct]) throw new Error(`CREDIT_SKUS names ${name} twice`);
    if (product.has(id)) throw new Error("CREDIT_SKUS names one SKU for two products");
    sku[name as CreditProduct] = id;
    product.set(id, name as CreditProduct);
  }
  const missing = REQUIRED_CREDIT_PRODUCTS.filter(name => !sku[name]);
  if (missing.length) throw new Error(`CREDIT_SKUS is missing ${missing.join(", ")}`);
  return { sku: Object.freeze(sku) as CreditSkus["sku"], product };
}

export interface WalletPlan {
  tier: "plus" | "pro";
  provider: "discord" | "stripe";
  left: number;
  renewsAt: string | null;
  endsAt: string | null;
}

/** What a person holds, for the account menu and the words people see when a free day runs out. */
export interface Wallet {
  /**
   * Whole credits in their balance, packs' and the plan's together. Below zero when they owe: a refunded purchase whose
   * credits were already spent (docs/paid-credits.md, "Refunded"), which their next purchase pays first.
   */
  credits: number;
  /** Their plan while it lasts: this month's plan credits left, and when the next month's come (null: it ends, at endsAt). */
  plan: WalletPlan | null;
}

/** Paid credits as the rest of the app sees them: there only when CREDIT_SKUS is set. */
export interface PaidCredits {
  skus: CreditSkus;
  /** The shared camel app's id, for store links. */
  applicationId: string;
  /** A person's wallet now: camelRun's balance, and the plan from our records. */
  wallet(owner: string): Promise<Wallet>;
  /** Resolve access using an already-checked-out connection while a resource mutation holds its lock. */
  tierInTransaction?(owner: string, sql: Db | Sql): Promise<PlanTier>;
  /**
   * Takes `credits` from a person's balance, once per `key` (the same key again takes nothing and answers as the first
   * time did). False, taking nothing, when their balance (less what calls in flight hold) is short: never below zero.
   */
  spend(owner: string, credits: number, key: string, reference: string): Promise<boolean>;
}

/** Our store in the App Directory: every product, or one. A link people can open anywhere (web, the ChatGPT app). */
export const storeUrl = (applicationId: string, sku?: string) =>
  `https://discord.com/application-directory/${applicationId}/store${sku ? `/${sku}` : ""}`;

/**
 * Discord's premium button for a SKU (style 6): Discord shows the product's name and price, and a click opens its
 * checkout; it sends us no interaction. Only for camelBot's own messages: bots' components can't use it
 * (src/discord/validate.ts takes ButtonStyle's styles, and this one isn't there). Its SKU must be published.
 */
export const premiumButton = (sku: string) => ({ type: ComponentType.BUTTON, style: 6, sku_id: sku });

/** One premium button per configured SKU in store order. */
export const buyRow = (skus: CreditSkus, options?: { plans?: boolean }) => ({
  type: ComponentType.ACTION_ROW,
  components: CREDIT_PRODUCTS.flatMap(name => {
    if (options?.plans === false && (name === "plan" || name === "pro")) return [];
    const sku = skus.sku[name];
    return sku ? [premiumButton(sku)] : [];
  }),
});

export async function ownerBuyRow(db: Db, owner: string, skus: CreditSkus) {
  return buyRow(skus, { plans: (await activeDiscordPlan(db, owner))?.provider !== "stripe" });
}

/**
 * Whether Discord refused a message for what is in it (a 4xx that isn't about access, the channel or the rate: 400 and
 * 50035 Invalid Form Body, say). A message with the buy buttons is then sent once more without them (withStoreLink):
 * a SKU not yet published can't have one.
 */
export const premiumRefused = (error: unknown) =>
  error instanceof DiscordApiError && error.status >= 400 && error.status < 500 && ![401, 403, 404, 429].includes(error.status);

/** Words with where to buy credits after them: for a message without Discord's buy buttons. */
export const withStoreLink = (text: string, applicationId: string) => `${text}\n\nBuy credits in camelBot's store: ${storeUrl(applicationId)}`;
