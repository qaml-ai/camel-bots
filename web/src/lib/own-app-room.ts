import type { DiscordApp, Me } from "@/api";
import type { PaywallPlacement } from "@shared/paywall";
import { tierLimitCounts, type TierLimitCounts } from "@shared/tier-limit-words";
import { openPaywall } from "./paywall";

/**
 * Room for another of the person's own Discord apps, before any setup. Free includes none, Plus one and Pro five
 * (@shared/tiers maxByobApps), and connecting one past that is refused at the token step (a 402 tier_limit, resource
 * byob). So wherever own-app setup starts, the person's plan is checked first: with no room, the option shows the plan
 * it comes with, and choosing it opens the paywall instead of Discord's developer site.
 */

/**
 * The refusal connecting another own app would meet (its counts, as the server's 402 carries them), or null: there's
 * room, plan limits don't apply to them, or it isn't known (/api/me without `ownApps`). `apps`, their apps as listed,
 * when loaded: fresher than /api/me's counts after one is connected or removed here. `reuse`: an app of theirs that
 * runs no bot is room too, where the bot can go on it without connecting another (the create flow's connect step offers it).
 */
export function ownAppLimit(
  me: Pick<Me, "tier" | "ownApps"> | null | undefined,
  apps?: readonly Pick<DiscordApp, "status" | "botId">[],
  { reuse = false }: { reuse?: boolean } = {},
): TierLimitCounts | null {
  const own = me?.ownApps;
  if (!me || !own || own.limit === null) return null;
  const counted = apps ? apps.filter((app) => app.status !== "deleted").length : own.counted;
  const unused = apps ? apps.filter((app) => app.status === "ready" && !app.botId).length : own.unused;
  if (reuse && unused > 0) return null;
  return tierLimitCounts("byob", me.tier, counted);
}

/** Choosing an own app with no room: the paywall on the byob refusal's counts, so it recommends the plan that fits. */
export function openOwnAppPaywall(limit: TierLimitCounts, placement: PaywallPlacement, returnFocus?: HTMLElement | null) {
  openPaywall("byob_limit", returnFocus, limit, placement);
}
