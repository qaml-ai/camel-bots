import { Clock } from "lucide-react";
import { useI18n } from "@/i18n";
import { whole, type Usage, type UsageState } from "@/lib/usage";
import { cn } from "@/lib/utils";

/** What a pool's state is called, on its chip and after its name for screen readers. */
export function useStateName() {
  const { t } = useI18n();
  return (state: UsageState) => (state === "free" ? t("Free AI") : state === "credits" ? t("On your credits") : t("Out of credits"));
}

/** The state as a small chip: blurple for free AI, gold on your credits, red when out. */
export function UsageChip({ state, className }: { state: UsageState; className?: string }) {
  const name = useStateName();
  return (
    <span
      className={cn(
        "flex h-5 flex-none items-center rounded-full px-2 text-xs font-semibold whitespace-nowrap",
        state === "free" ? "bg-brand/18 text-dc-blurple-text" : state === "credits" ? "bg-gold/16 text-gold" : "bg-destructive/16 text-dc-red-soft",
        className,
      )}
    >
      {name(state)}
    </span>
  );
}

/** The hover card's lines for a pool: what's left, what happens after, and (on credits) whether they last. */
export function useUsageLines() {
  const { t, locale } = useI18n();
  return (usage: Usage, builder: boolean): string[] => {
    const n = (value: number) => whole(value, locale);
    if (usage.state === "free") {
      const first = t("{left} of today's free AI left.", { left: n(usage.row.leftCredits) });
      if (usage.balance > 0) return [first, t("After that, it keeps going on your credits.")];
      return [first, builder ? t("After that, camel-builder stops until the reset.") : t("After that, its AI stops until the reset.")];
    }
    if (usage.state === "credits") {
      const pace = usage.lasts === null ? [] : usage.lasts || !usage.runsOutIn ? [t("At today's pace, your credits should last until the reset.")] : [t("At today's pace, your credits run out in about {time}.", { time: usage.runsOutIn })];
      return [t("Used up its free AI for today."), t("{paid} from your credits so far today.", { paid: n(usage.row.paidCredits) }), ...pace];
    }
    return builder
      ? [t("camel-builder's free AI and your credits are used up."), t("It can't reply until the reset.")]
      : [t("Its free AI and your credits are used up."), t("People in its servers get no AI replies until the reset.")];
  };
}

/**
 * A rail icon's hover card (D2's): its name and status line, the state's chip, a bar of today's free AI beside the
 * credits held, what that means in a few lines, and when free AI resets, with Buy credits when it's out or the
 * credits won't last. `onBuy`: the paywall.
 */
export function UsageCard({ name, sub, usage, builder, onBuy }: { name: string; sub?: string; usage: Usage; builder: boolean; onBuy: () => void }) {
  const { t, locale } = useI18n();
  const lines = useUsageLines()(usage, builder);
  const n = (value: number) => whole(value, locale);
  const out = usage.state === "out";
  const buy = out || (usage.state === "credits" && usage.lasts === false);
  return (
    <div className="flex flex-col gap-2.5 text-left font-normal whitespace-normal">
      <div className="flex items-start justify-between gap-2">
        <span className="grid min-w-0">
          <span className="truncate text-sm font-semibold text-dc-strong">{name}</span>
          {sub ? <span className="text-xs text-muted-foreground">{sub}</span> : null}
        </span>
        <UsageChip state={usage.state} />
      </div>
      <div className="flex flex-col gap-1.5">
        <div aria-hidden className="flex h-2 gap-[3px]">
          <span className="flex-[4] overflow-hidden rounded bg-input">
            <span className="block h-full rounded bg-brand" style={{ width: `${usage.free * 100}%` }} />
          </span>
          <span className={cn("flex-[6] overflow-hidden rounded", usage.balance <= 0 ? "bg-input" : usage.state === "credits" ? "bg-gold-dim" : "bg-gold/32")}>
            {usage.state === "credits" ? <span className="block h-full rounded bg-gold" style={{ width: `${usage.fraction * 100}%` }} /> : null}
          </span>
        </div>
        <div className="flex gap-[3px] text-xs leading-4 tabular-nums">
          <span className="flex flex-[4] flex-col">
            <span className="text-muted-foreground">{t("Free AI today")}</span>
            <span className="font-semibold text-dc-strong">{t("{left} of {free}", { left: n(usage.row.leftCredits), free: n(usage.row.freeCredits) })}</span>
          </span>
          <span className="flex flex-[6] flex-col">
            <span className="text-muted-foreground">{t("Your credits")}</span>
            <span className={cn("font-semibold", usage.balance > 0 ? "text-gold" : "text-dc-red-soft")}>{n(usage.balance)}</span>
          </span>
        </div>
      </div>
      <div className="flex flex-col gap-[3px] text-[13px] leading-[18px] text-dc-text">
        {lines.map((line) => <span key={line}>{line}</span>)}
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-input pt-[9px]">
        <span className={cn("flex items-center gap-1.5 text-xs", out ? "text-dc-red-soft" : "text-muted-foreground")}>
          <Clock aria-hidden className="size-[13px] flex-none" />
          {out ? t("Resets in {time}", { time: usage.resetsIn }) : t("Free AI resets in {time}", { time: usage.resetsIn })}
        </span>
        {buy ? (
          <button type="button" onClick={onBuy} className="rounded-sm text-xs font-semibold text-dc-blurple-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            {t("Buy credits")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
