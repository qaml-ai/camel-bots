import type { JSX } from "react";
import { CheckCircle2, Gauge, Sparkles, X, Zap } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { capacityTimes } from "@shared/capacity";
import { TIER_LIMITS, type PaidTier } from "@shared/tiers";

/**
 * One-time plan update window shown to existing builders (who already published a bot before the plans rollout)
 * when they return to bots.camelai.com. Reassures them up front that their existing bots keep running, gives a
 * scannable 3-tier summary, and links to `/credits` for full plan details. Loaded lazily only for eligible accounts.
 */
export interface PlansWindowProps {
  open: boolean;
  onTry: () => void;
  onDismiss: () => void;
}

/** The keyboard's ring on this window's controls: 2px, light, 2px out. */
const RING = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dc-strong";

/** Centered over the chat from 640px; under that, a bottom sheet that slides up and back down. */
const WINDOW = cn(
  "fixed top-[50%] left-[50%] z-50 flex max-h-[calc(100dvh-2rem)] w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] flex-col overflow-x-hidden overflow-y-auto rounded-[12px] border border-input bg-popover shadow-[0_16px_48px_rgb(0_0_0/0.6)] outline-none [scrollbar-width:none] sm:max-w-[560px]",
  "duration-200 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
  "max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:max-h-[calc(100dvh-24px)] max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:rounded-t-[16px] max-sm:border-x-0 max-sm:border-b-0",
  "max-sm:duration-300 max-sm:ease-out max-sm:data-[state=open]:zoom-in-100 max-sm:data-[state=closed]:zoom-out-100 max-sm:data-[state=open]:slide-in-from-bottom max-sm:data-[state=closed]:slide-out-to-bottom",
);

/**
 * Renders `·`-delimited perks with clipped CSS leading dots: the first item on every wrapped line sits flush left
 * with its `::before` dot hidden in the `-ml-3` gutter, preventing dangling leading or trailing separators.
 */
function PerkLine({ text }: { text: string }): JSX.Element {
  const parts = text.split(" · ");
  return (
    <div className="mt-1 overflow-hidden">
      <ul className="-ml-3 flex flex-wrap items-baseline gap-y-0.5 text-[13px] leading-[18px] text-dc-subtle">
        {parts.map((part, index) => (
          <li
            key={index}
            className={cn(
              "relative max-w-full pl-3 before:pointer-events-none before:absolute before:left-[4.5px] before:text-muted-foreground/70 before:content-['·']",
              index === 0 && /[()（）]/.test(part) ? "whitespace-normal" : "whitespace-nowrap",
            )}
          >
            {part}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function PlansWindow({ open, onTry, onDismiss }: PlansWindowProps): JSX.Element {
  const { t, number } = useI18n();
  /** A paid plan's perks from src/shared/tiers.ts: its credits, live bots and own apps, and its bot database against Free's. */
  const perks = (tier: PaidTier) => ({
    credits: number(TIER_LIMITS[tier].monthlyCredits), bots: number(TIER_LIMITS[tier].maxLiveBots), apps: number(TIER_LIMITS[tier].maxByobApps),
    storage: number(capacityTimes(tier).storage), traffic: number(capacityTimes(tier).traffic),
  });
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onDismiss(); }}>
      <DialogPortal>
        <DialogOverlay className="bg-black/70" />
        <DialogPrimitive.Content
          data-slot="dialog-content"
          // The window itself takes focus, not its buttons: it can open while someone is in chat, and their next Enter
          // must not trigger See plans or Got it. Tab reaches ×, Got it, and See plans.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus();
          }}
          className={WINDOW}
        >
          {/* Crisp 3px Discord blurple-to-gold accent strip along the top edge. */}
          <div aria-hidden className="h-[3px] w-full flex-none bg-[linear-gradient(90deg,#5865f2_0%,#6c63f5_62%,#f0b232_100%)]" />

          {/* 44px touch target around a subtle 28px disc in the top-right corner. */}
          <DialogClose className={cn("absolute top-3.5 right-3.5 z-10 grid size-7 place-items-center rounded-full text-dc-subtle transition-colors after:absolute after:-inset-2 after:content-[''] hover:bg-white/10 hover:text-dc-strong max-sm:top-3 max-sm:right-3", RING)}>
            <X aria-hidden className="size-4" />
            <span className="sr-only">{t("Close")}</span>
          </DialogClose>

          <div className="bg-[radial-gradient(95%_90%_at_18%_0%,rgb(88_101_242/0.11),transparent_70%)] px-6 pt-5 pb-6 max-sm:px-4 max-sm:pt-4 max-sm:pb-[max(20px,calc(env(safe-area-inset-bottom)+12px))]">
            <div className="pr-9">
              <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-success/25 bg-success/15 px-2.5 py-0.5 text-xs leading-4 font-medium text-dc-green-text">
                <CheckCircle2 aria-hidden className="size-3.5 shrink-0" />
                <span>{t("Your existing bots keep running")}</span>
              </span>
              <DialogTitle className="mt-3 text-[21px] leading-7 font-bold text-balance text-dc-strong [word-break:auto-phrase] max-sm:mt-2.5 max-sm:text-[19px] max-sm:leading-[25px]">
                {t("Updated camelBot plans")}
              </DialogTitle>
              <DialogDescription className="mt-1.5 text-[14.5px] leading-[21px] text-dc-subtle [word-break:auto-phrase] max-sm:text-[14px] max-sm:leading-5">
                {t("Everything you already built — live bots, custom Discord bots, and server installs — stays free and keeps running as usual.")}
              </DialogDescription>
            </div>

            <div className="mt-4 overflow-hidden rounded-[8px] border border-border/70 bg-card/60 divide-y divide-border/60">
              <div className="px-3.5 py-3 max-sm:px-3 max-sm:py-2.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 text-[14px] leading-5 font-semibold text-dc-strong">
                    <Gauge aria-hidden className="size-3.5 shrink-0 text-dc-subtle" />
                    <span className="truncate">{t("Free")}</span>
                  </span>
                  <span className="shrink-0 text-[13px] leading-5 font-semibold text-dc-subtle tabular-nums">{t("$0")}</span>
                </div>
                <PerkLine text={t("100 free AI credits/mo (replaces daily resets) · 1 live bot · 1 custom Discord bot · Unlimited servers")} />
              </div>

              <div className="px-3.5 py-3 max-sm:px-3 max-sm:py-2.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 text-[14px] leading-5 font-semibold text-dc-strong">
                    <Zap aria-hidden className="size-3.5 shrink-0 text-dc-blurple-text" />
                    <span className="truncate">{t("camelBot Plus")}</span>
                  </span>
                  <span className="shrink-0 text-[13px] leading-5 font-semibold text-dc-blurple-text tabular-nums">{t("$9.99/mo")}</span>
                </div>
                <PerkLine text={t("{credits} credits/mo · {bots} live bots · {apps} custom Discord bots · Unlimited servers · {storage}× bot storage · {traffic}× bot traffic", perks("plus"))} />
              </div>

              <div className="px-3.5 py-3 max-sm:px-3 max-sm:py-2.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 text-[14px] leading-5 font-semibold text-dc-strong">
                    <Sparkles aria-hidden className="size-3.5 shrink-0 text-gold" />
                    <span className="truncate">{t("camelBot Pro")}</span>
                  </span>
                  <span className="shrink-0 text-[13px] leading-5 font-semibold text-gold tabular-nums">{t("$19.99/mo")}</span>
                </div>
                <PerkLine text={t("{credits} credits/mo · {bots} live bots · {apps} custom Discord bots · Unlimited servers · {storage}× bot storage · {traffic}× bot traffic", perks("pro"))} />
              </div>
            </div>

            <p className="mt-3 text-[12.5px] leading-[18px] text-muted-foreground">
              {t("Top-up credit packs still never expire, and you can pay directly on the site with card, Apple Pay, Google Pay, or USDC.")}
            </p>

            <div className="mt-5 flex items-center justify-end gap-2.5 max-sm:mt-4 max-sm:flex-col-reverse max-sm:items-stretch">
              <Button
                type="button"
                variant="ghost"
                onClick={onDismiss}
                className={cn("h-10 px-4 text-sm font-medium text-dc-subtle hover:bg-white/8 hover:text-dc-strong max-sm:h-11 max-sm:w-full max-sm:bg-secondary/60 max-sm:text-dc-text max-sm:hover:bg-secondary", RING)}
              >
                {t("Got it")}
              </Button>
              <Button
                type="button"
                variant="blurple"
                onClick={onTry}
                className={cn("h-10 min-w-[124px] px-5 text-sm font-semibold max-sm:h-11 max-sm:w-full", RING)}
              >
                {t("See plans")}
              </Button>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}
