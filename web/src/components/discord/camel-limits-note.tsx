import { CAMEL_APP_RULES } from "@shared/camel-app-rules";
import { Info } from "lucide-react";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * Camel's app's DM and kick limits in one quiet line, with a small info icon (docs/operations/camel-app-rules.md): under
 * Camel's app's facts on the create flow's app step, and under its row in Switch app. A bot on its own app has none.
 */
export function CamelLimitsNote({ className }: { className?: string }) {
  const { t } = useI18n();
  return (
    <span data-slot="camel-limits" className={cn("flex items-start gap-1.5 text-[12px] leading-[1.3] text-muted-foreground/85", className)}>
      <Info aria-hidden className="mt-px size-3.5 flex-none" />
      <span>{t("DMs only go to people who used your bot, and it can kick or ban up to {perHour} people an hour.", { perHour: CAMEL_APP_RULES.kickBanPerHour })}</span>
    </span>
  );
}
