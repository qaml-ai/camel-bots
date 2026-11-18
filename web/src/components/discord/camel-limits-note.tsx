import { CAMEL_APP_RULES } from "@shared/camel-app-rules";
import { Info } from "lucide-react";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * Camel's app's DM and kick limits in one quiet line, with a small info icon (docs/operations/camel-app-rules.md), under
 * its row in Switch app, in the words of the create flow's app step. A bot on its own app has none.
 */
export function CamelLimitsNote({ className }: { className?: string }) {
  const { t } = useI18n();
  return (
    <span data-slot="camel-limits" className={cn("flex items-start gap-1.5 text-[12px] leading-[1.3] text-muted-foreground/85", className)}>
      <Info aria-hidden className="mt-px size-3.5 flex-none" />
      <span>{t("No welcome DMs. Only DMs you, server owners and people who use it. Up to {perHour} kicks or bans an hour.", { perHour: CAMEL_APP_RULES.kickBanPerHour })}</span>
    </span>
  );
}
