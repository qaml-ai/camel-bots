import { ApiError, type MadeWith } from "../types";

/**
 * Paid credits in the mock (docs/paid-credits.md): `?mockCredits=<n>` (this page load) turns them on with n credits,
 * `plan` with camelBot Plus. A bot's Settings then have the "Show “Made with camelAI”" switch, working as the server's
 * (src/app/made-with-off.ts): off costs 100 credits for 30 days (402 credits_short with too few), free with the plan; on
 * keeps what was paid. Unset: off, as a server without CREDIT_SKUS (no switch, 503 credits_unavailable).
 */
const mode = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("mockCredits");
const STORE = "https://discord.com/application-directory/1000000000000000001/store";
const COST = 100;
const DAYS = 30;
let credits = mode && mode !== "plan" ? Math.max(0, Math.floor(Number(mode)) || 0) : 0;
const bots = new Map<string, { off: boolean; until: number }>();

/** A bot's line as the server says it, or undefined while paid credits are off here. */
export function mockMadeWith(bot: string, now = Date.now()): MadeWith | undefined {
  if (!mode) return undefined;
  if (mode === "plan") return { shown: false, why: "plan", until: null, storeUrl: STORE };
  const entry = bots.get(bot);
  const until = entry && entry.until > now ? new Date(entry.until).toISOString() : null;
  if (entry?.off && until) return { shown: false, why: "paid", until, storeUrl: STORE };
  return { shown: true, why: "shown", until, storeUrl: STORE };
}

/** Its switch: off pays the first 30 days (unless some are left, or with the plan); on stops renewing. */
export function mockSetMadeWith(bot: string, shown: boolean, now = Date.now()): void {
  if (!mode) throw new ApiError(503, "credits_unavailable", "Taking off “Made with camelAI” isn't offered on this server yet.");
  const entry = bots.get(bot);
  if (shown) {
    if (entry) entry.off = false;
    return;
  }
  if (mode === "plan") return;
  if (entry && entry.until > now) {
    entry.off = true;
    return;
  }
  if (credits < COST) {
    throw new ApiError(402, "credits_short", `Turning off “Made with camelAI” costs ${COST} credits for ${DAYS} days, and you have ${credits}. Get more credits, or camelBot Plus, in our store: ${STORE}`);
  }
  credits -= COST;
  bots.set(bot, { off: true, until: now + DAYS * 86_400_000 });
}
