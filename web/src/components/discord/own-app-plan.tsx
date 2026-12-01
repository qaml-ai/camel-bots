import { Lock, Sparkles, Zap } from "lucide-react";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { T, useI18n } from "@/i18n";
import { openOwnAppPaywall } from "@/lib/own-app-room";
import { cn } from "@/lib/utils";
import type { PaywallPlacement } from "@shared/paywall";
import type { TierLimitCounts } from "@shared/tier-limit-words";
import { TIER_LIMITS, type PaidTier } from "@shared/tiers";

/**
 * A plan's small badge, in the paywall's colours for it: Plus (blurple, a bolt) or Pro (gold, sparkles). Product names
 * stay as they are in every language.
 */
export function PlanBadge({ tier, className }: { tier: PaidTier; className?: string }) {
  const Icon = tier === "pro" ? Sparkles : Zap;
  return (
    <span
      translate="no"
      data-slot="plan-badge"
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-[7px] py-px text-[11.5px] font-bold whitespace-nowrap",
        tier === "pro" ? "bg-gold/16 text-gold" : "bg-brand/18 text-dc-blurple-text",
        className,
      )}
    >
      <Icon aria-hidden className="size-3" strokeWidth={2.5} />
      {tier === "pro" ? "Pro" : "Plus"}
    </span>
  );
}

/**
 * What an own app needs when the plan has no room for another (lib/own-app-room.ts): Free includes 1, Plus 5 and
 * Pro 15, so at the cap it says "Another app comes with camelBot Plus" or "Another app comes with camelBot Pro"
 * (or "Comes with {plan}" if a tier includes 0); with no plan above (Pro, full at 15), that there's no room.
 */
export function useOwnAppPlanLine() {
  const { t } = useI18n();
  return (limit: TierLimitCounts) => {
    const plan = limit.upgradeTier ? TIER_LIMITS[limit.upgradeTier].name : null;
    if (!plan) return t("No room for another app");
    return limit.current > 0 ? t("Another app comes with {plan}", { plan }) : t("Comes with {plan}", { plan });
  };
}

/**
 * Where a token or a new app would be asked for (camel-builder's token card, its page, /apps/new) and the plan has no
 * room: the plan it comes with and See plans (the paywall, on the refusal's counts), instead of Discord's developer site.
 */
export function OwnAppPlanNote({ limit, placement, className }: { limit: TierLimitCounts; placement: PaywallPlacement; className?: string }) {
  const line = useOwnAppPlanLine();
  const button = useRef<HTMLButtonElement>(null);
  const plan = limit.upgradeTier;
  // The plan's icon in its colour, as on the create flow's card; the line names the plan.
  const Icon = plan === "pro" ? Sparkles : plan ? Zap : Lock;
  return (
    <div data-slot="own-app-plan" className={cn("grid gap-2.5 rounded-lg bg-dc-window px-3 py-2.5", className)}>
      <div className="grid gap-0.5">
        <p className="flex items-center gap-1.5 text-sm font-semibold text-dc-strong">
          <Icon aria-hidden className={cn("size-3.5 flex-none", plan === "pro" ? "text-gold" : plan ? "text-dc-blurple-text" : "text-warning")} />
          {line(limit)}
        </p>
        <p className="text-[13px] text-muted-foreground"><T source={"Start free on Camel's app. You can switch later."} /></p>
      </div>
      <Button ref={button} variant="blurple" size="sm" className="justify-self-start px-3.5" onClick={() => openOwnAppPaywall(limit, placement, button.current)}>
        <T source={"See plans"} />
      </Button>
    </div>
  );
}
