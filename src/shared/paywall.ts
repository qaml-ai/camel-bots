/**
 * What we sell through Discord (docs/paid-credits.md) as people read it, and the web app's paywall: where it opened
 * (`trigger`) and what happened in it (`action`), which /api/me/paywall keeps as ops events.
 *
 * No imports: the web app imports this file too, as `@shared/paywall`.
 */

export const CREDIT_PRODUCTS = ["pack500", "pack1000", "pack2500", "plan"] as const;
export type CreditProduct = (typeof CREDIT_PRODUCTS)[number];

/** Each product's credits (a pack's once, the plan's each month) and its list price. Discord shows the final price. */
export const CREDIT_OFFERS: Readonly<Record<CreditProduct, { credits: number; priceUsd: number }>> = Object.freeze({
  pack500: { credits: 500, priceUsd: 4.99 },
  pack1000: { credits: 1_050, priceUsd: 9.99 },
  pack2500: { credits: 2_650, priceUsd: 24.99 },
  plan: { credits: 1_250, priceUsd: 9.99 },
});

/** Paid spend's markup over raw cost (camelRun's markupBps): cost +75%. */
export const CREDIT_MARKUP_BPS = 7_500;

/**
 * AI at raw cost, in credits: what the same AI takes from a balance. People only ever read credits, so the free amounts
 * read this way too ($1 of free AI at cost is 175 credits) and a credit always buys the same AI.
 */
export const creditsOfCostUsd = (usd: number) => (usd * 100 * (10_000 + CREDIT_MARKUP_BPS)) / 10_000;

/** About what a camel-builder message costs in paid credits: 4.6 cents of AI at cost +75% (docs/paid-credits.md, "Why"). */
export const CREDITS_PER_MESSAGE = 8;

/** The camel-builder messages some credits buy, rounded down to a 5: 500 credits are "about 60". */
export const aboutMessages = (credits: number) => Math.floor(credits / CREDITS_PER_MESSAGE / 5) * 5;

/**
 * Where the paywall opened. `out`: camel-builder's free AI ran out (a refused message, a stopped turn, the bar above
 * the box). `low`: the bar above the box, near the end of it. `menu`: the account menu's Buy credits. `gift`: the rail's
 * gift, the account menu's invite item and the invite announcement, with the invite first. `made_with`: too few credits
 * to take the line off a bot, with Plus first. `referrals`: the /referrals page, which has only the invite.
 */
export const PAYWALL_TRIGGERS = ["out", "low", "menu", "gift", "made_with", "referrals"] as const;
export type PaywallTrigger = (typeof PAYWALL_TRIGGERS)[number];

/** `shown`: it opened. `buy`: a product's link was clicked (`product` says which). `invite`: an invite was copied or shared. */
export const PAYWALL_ACTIONS = ["shown", "buy", "invite"] as const;
export type PaywallAction = (typeof PAYWALL_ACTIONS)[number];
