import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { closeLowBar, openPaywall, usageBarText } from "@/lib/paywall";

import {T, useI18n} from "@/i18n";

/**
 * The bar above the message box about camel-builder's free AI (lib/paywall.ts usageLevel), as LiveBar's: near the end
 * of it, until they close it for the day, and once it's used up, for as long as that's true. It only tells: nothing here
 * stops them typing, and the paywall opens only from its button.
 */
export function UsageBar({ level, left }: { level: "low" | "out"; left: number }) {
  const { t } = useI18n();
  return (
    <div role="status" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-input bg-dc-embed px-3 py-1.5 text-sm">
      <span className="min-w-0 flex-1 text-dc-text">{usageBarText(level, left)}</span>
      <Button variant="blurple" size="sm" className="h-7 px-3" onClick={() => openPaywall(level)}>
         <T source={"Get more AI"} /> </Button>
      {level === "low" ? (
        <Button variant="ghost" size="icon-sm" aria-label={t("Dismiss")} title={t("Dismiss")} className="-mr-1.5 size-7" onClick={() => closeLowBar()}>
          <X />
        </Button>
      ) : null}
    </div>
  );
}
