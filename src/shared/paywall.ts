/**
 * What we sell through Discord (docs/paid-credits.md) as people read it, and the web app's paywall: where it opened
 * (`trigger`) and what happened in it (`action`), which /api/me/paywall keeps as ops events.
 *
 * No server imports: the web app imports this file too, as `@shared/paywall`.
 */

import type { PaidTier, PlanTier } from "./tiers.ts";

export const CREDIT_PRODUCTS = ["pack500", "pack1000", "pack2500", "plan", "pro"] as const;
export type CreditProduct = (typeof CREDIT_PRODUCTS)[number];

/** Each product's credits (a pack's once, the plan's each month) and its list price. Discord shows the final price. */
export const CREDIT_OFFERS: Readonly<Record<CreditProduct, { credits: number; priceUsd: number }>> = Object.freeze({
  pack500: { credits: 500, priceUsd: 4.99 },
  pack1000: { credits: 1_050, priceUsd: 9.99 },
  pack2500: { credits: 2_650, priceUsd: 24.99 },
  plan: { credits: 1_000, priceUsd: 9.99 },
  pro: { credits: 2_200, priceUsd: 19.99 },
});

export const PLAN_PRODUCTS = ["plan", "pro"] as const;
export type PlanProduct = (typeof PLAN_PRODUCTS)[number];
export function isPlanProduct(product: string): product is PlanProduct {
  return product === "plan" || product === "pro";
}
export function tierOfProduct(product: PlanProduct): PaidTier;
export function tierOfProduct(product: CreditProduct): PlanTier | null;
export function tierOfProduct(product: CreditProduct): PlanTier | null {
  return product === "plan" ? "plus" : product === "pro" ? "pro" : null;
}

/** Paid spend's markup over raw cost (camelRun's markupBps): cost +75%. */
export const CREDIT_MARKUP_BPS = 7_500;

/**
 * AI's USD as charged (after GPT_CREDIT_MULTIPLIER, before the markup: EndUserCredits.chargedUsd), in credits: what the
 * same AI takes from a balance. People only ever read credits, so the free amounts read this way too ($1 of free AI is
 * 175 credits) and a credit always buys the same AI.
 */
export const creditsOfCostUsd = (usd: number) => (usd * 100 * (10_000 + CREDIT_MARKUP_BPS)) / 10_000;

/** About what a camel-builder message costs in paid credits: GPT-6 Luna at the paid markup (with 0.7× GPT multiplier). */
export const CREDITS_PER_MESSAGE = 10;

/** The camel-builder messages some credits buy, rounded down to a 5: 500 credits are "about 50". */
export const aboutMessages = (credits: number) => Math.floor(credits / CREDITS_PER_MESSAGE / 5) * 5;

/**
 * Where the paywall opened. `out`: camel-builder's free AI ran out (a refused message, a stopped turn, the bar above
 * the box). `low`: the bar above the box, near the end of it. `menu`: the account menu's Buy credits. `gift`: the invite
 * announcement, with the invite first. `made_with`: too few credits
 * to take the line off a bot, with Plus first. `referrals`: the /free-credits page.
 */
export const PAYWALL_TRIGGERS = ["out", "low", "menu", "gift", "made_with", "referrals", "bot_limit", "byob_limit", "server_limit", "schedule_limit", "page_limit", "collaborator_limit", "public_link_limit", "capacity_limit"] as const;
export type PaywallTrigger = (typeof PAYWALL_TRIGGERS)[number];

/** `shown`: it opened. `buy`: a product's link was clicked (`product` says which). `invite`: an invite was copied or shared. */
export const PAYWALL_ACTIONS = ["shown", "buy", "invite"] as const;
export type PaywallAction = (typeof PAYWALL_ACTIONS)[number];

/**
 * Where the web app opened the paywall, when it says: `refusal`, a 402 tier_limit answer (the token step's, say);
 * `create_flow`, `quick_start`, `switch_app`, `token_request` and `own_app_page`, choosing your own Discord app there
 * while the plan has no room for one (before any setup). Absent from other ways in and from pages older than it.
 */
export const PAYWALL_PLACEMENTS = ["refusal", "create_flow", "quick_start", "switch_app", "token_request", "own_app_page"] as const;
export type PaywallPlacement = (typeof PAYWALL_PLACEMENTS)[number];

export const TIER_RESOURCES = ["bot", "byob", "server", "schedule", "page", "collaborator", "public_link", "capacity"] as const;
export type TierResource = (typeof TIER_RESOURCES)[number];
export const TIER_RESOURCE_TRIGGERS: Readonly<Record<TierResource, PaywallTrigger>> = {
  bot: "bot_limit", byob: "byob_limit", server: "server_limit", schedule: "schedule_limit",
  page: "page_limit", collaborator: "collaborator_limit", public_link: "public_link_limit", capacity: "capacity_limit",
};
