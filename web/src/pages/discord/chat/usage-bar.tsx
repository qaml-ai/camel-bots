import { Clock, Coins, X } from "lucide-react";
import { useState, type MouseEvent } from "react";
import { toast } from "sonner";
import type { CreditsToday, Me } from "@/api";
import { useUpdateMe } from "@/api/queries";
import { CamelMark } from "@/components/discord/camel-mark";
import { UsageRing } from "@/components/discord/usage-ring";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { resetsIn, timeLeft } from "@/lib/credit-ledger";
import { closeLowBar, openPaywall, usageBarText } from "@/lib/paywall";
import { closeCreditsBar, poolUsage, whole, type CreditsBar } from "@/lib/usage";
import { focusComposer } from "./chat-store";

import {T, translate, useI18n} from "@/i18n";

/**
 * The bar above the message box about camel-builder's free AI (lib/paywall.ts usageLevel), as LiveBar's: near the end
 * of it, until they close it for the free AI period (the UTC day or month), and once it's used up, for as long as
 * that's true. It only tells: nothing here stops them typing, and the paywall opens only from its button.
 */
export function UsageBar({ level, left, period = "day" }: { level: "low" | "out"; left: number; period?: "day" | "month" }) {
  const { t } = useI18n();
  return (
    <div role="status" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-input bg-dc-embed px-3 py-1.5 text-sm">
      <span className="min-w-0 flex-1 text-dc-text">{usageBarText(level, left, undefined, period)}</span>
      <Button variant="blurple" size="sm" className="h-7 px-3" onClick={() => openPaywall(level)}>
         <T source={"Get more AI"} /></Button>
      {level === "low" ? (
        <Tip text={t("Dismiss")}>
          <Button variant="ghost" size="icon-sm" aria-label={t("Dismiss")} className="-mr-1.5 size-7" onClick={() => closeLowBar()}>
            <X />
          </Button>
        </Tip>
      ) : null}
    </div>
  );
}

/**
 * credits_low warns when credits will run out soon and offers to turn on the DM for next time. Dismissing it lasts
 * for the UTC day. builder_low warns before camel-builder switches to credits. Dismissing it lasts until free AI resets.
 */
export function CreditsUsageBar({ level, today, me }: { level: CreditsBar; today: CreditsToday; me: Me }) {
  const { t, locale } = useI18n();
  const update = useUpdateMe();
  const [told, setTold] = useState(false);
  const now = Date.now();
  const dismiss = (event: MouseEvent<HTMLButtonElement>) => {
    // From the keyboard, the focus goes on to the box; a tap on a phone doesn't open its keyboard.
    const keyboard = event.currentTarget.matches(":focus-visible");
    closeCreditsBar(me.id, level);
    if (keyboard) focusComposer();
  };
  const close = (
    <Tip text={t("Dismiss")}>
      <Button variant="ghost" size="icon-sm" aria-label={t("Dismiss")} className="-mr-1.5 size-7 flex-none" onClick={dismiss}>
        <X />
      </Button>
    </Tip>
  );
  if (level === "credits_low") {
    const runsOut = today.forecast?.runsOutAt;
    const time = runsOut ? timeLeft(Date.parse(runsOut) - now, locale) : resetsIn(today.resetsAt, now, locale);
    const dm = () =>
      update.mutate({ notifyCreditsLow: true }, { onSuccess: () => setTold(true), onError: () => toast.error(translate("Couldn't change that. Try again.")) });
    return (
      <div role="status" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-input bg-dc-embed px-3 py-1.5 text-sm">
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          <Coins aria-hidden className="size-4 flex-none text-gold" />
          {/* The DM's small link follows the words, so the buttons keep their room. */}
          <span className="min-w-0 text-dc-text">
            {t("Your credits are running low. At this pace, they run out in about {time}.", { time })}
            {told ? (
              <span className="ml-2 text-xs whitespace-nowrap text-muted-foreground">{t("We'll DM you.")}</span>
            ) : !me.notifyCreditsLow ? (
              <button type="button" disabled={update.isPending} onClick={dm} className="ml-2 rounded-sm text-xs font-medium whitespace-nowrap text-dc-blurple-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60">
                {t("DM me next time")}
              </button>
            ) : null}
          </span>
        </span>
        <Button variant="blurple" size="sm" className="h-7 px-3" onClick={() => openPaywall("menu")}>
          {t("Buy credits")}
        </Button>
        {close}
      </div>
    );
  }
  const builder = poolUsage(today, "builder", now, locale);
  const left = today.pools.find((row) => row.pool === "builder")?.leftCredits ?? 0;
  return (
    <div role="status" className="mb-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-lg border border-input bg-dc-embed py-1.5 pr-3 pl-3 text-sm">
      <span className="flex min-w-0 flex-1 items-center gap-2.5">
        <UsageRing usage={builder} avatar={16} gap={1} thickness={2}>
          <span aria-hidden className="grid size-4 place-items-center rounded-full bg-secondary text-white">
            <CamelMark className="size-[11px]" />
          </span>
        </UsageRing>
        <span className="min-w-0 text-[13px] text-dc-text">{t(today.period === "month"
          ? "{left} of your free AI left this month. Then camel-builder uses your credits."
          : "{left} of camel-builder's free AI left today. Then it uses your credits.", { left: whole(left, locale) })}</span>
      </span>
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Clock aria-hidden className="size-3" />
        {t("Resets in {time}", { time: resetsIn(today.resetsAt, now, locale) })}
      </span>
      {close}
    </div>
  );
}
