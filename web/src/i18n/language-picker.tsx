import { useId } from "react";
import { Select } from "@/components/discord/controls";
import { cn } from "@/lib/utils";
import { localeNames, locales, useI18n, type Locale } from "@/i18n";

const CHOICES = locales.map(code => ({ value: code, label: localeNames[code] }));

/**
 * The app's language, a small Discord drop-down with "Language" beside it (signed out, the create flow's header). Each
 * language is in its own words. Its own file: the drop-down uses `useI18n`, so it can't live in index.tsx.
 * `compact`: the word is for screen readers only, and on a phone the field is at most 112px wide.
 */
export function LanguagePicker({ className, compact = false }: { className?: string; compact?: boolean }) {
  const { locale, setLocale, t } = useI18n();
  const id = useId();
  return <div className={cn("inline-flex items-center gap-2 text-xs text-muted-foreground", className)}>
    <label htmlFor={id} className={compact ? "sr-only" : undefined}>{t("Language")}</label>
    <Select id={id} size="sm" value={locale} choices={CHOICES} onChange={next => setLocale(next as Locale)}
      className={cn("w-auto", compact && "max-md:max-w-[172px]")} />
  </div>;
}
