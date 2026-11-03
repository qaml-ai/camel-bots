import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export const locales = ["en", "es", "pt-BR", "fr", "de", "ja", "hi"] as const;
export type Locale = (typeof locales)[number];
export const localeNames: Record<Locale, string> = {
  en: "English",
  es: "Español",
  "pt-BR": "Português (Brasil)",
  fr: "Français",
  de: "Deutsch",
  ja: "日本語",
  hi: "हिन्दी",
};
const storageKey = "camel-bots:locale";
type Catalog = Record<string, string>;
const catalogLoaders = import.meta.glob<Catalog>(["./*.json", "!./en.json"], { import: "default" });
let activeLocale: Locale = "en";
let activeCatalog: Catalog = {};

function validLocale(value: string | null | undefined): Locale | undefined {
  if (!value) return;
  const exact = locales.find(locale => locale.toLowerCase() === value.toLowerCase());
  if (exact) return exact;
  const base = value.toLowerCase().split("-")[0];
  if (base === "pt") return "pt-BR";
  return locales.find(locale => locale.toLowerCase() === base);
}
export function resolveLocale(query: string | null, saved: string | null, browserLanguages: string[]): Locale {
  return validLocale(query) ?? validLocale(saved) ?? browserLanguages.map(validLocale).find((locale): locale is Locale => !!locale) ?? "en";
}
export function formatMessage(source: string, values: Record<string, string | number> = {}, catalog: Catalog = {}): string {
  let output = catalog[source] ?? source;
  for (const [name, replacement] of Object.entries(values)) output = output.replaceAll(`{${name}}`, () => String(replacement));
  return output;
}
export function translate(source: string, values: Record<string, string | number> = {}, locale = activeLocale): string {
  return formatMessage(source, values, locale === activeLocale ? activeCatalog : {});
}
function initialLocale(): Locale {
  const queryLocale = new URLSearchParams(window.location.search).get("lang");
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem(storageKey);
  } catch { /* Storage can be disabled. */ }
  activeLocale = resolveLocale(queryLocale, saved, [...(navigator.languages ?? []), navigator.language]);
  activeCatalog = {};
  if (validLocale(queryLocale)) {
    try { window.localStorage.setItem(storageKey, activeLocale); } catch { /* Storage can be disabled. */ }
  }
  return activeLocale;
}

type I18n = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (source: string, values?: Record<string, string | number>) => string;
  number: (value: number, options?: Intl.NumberFormatOptions) => string;
  date: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => string;
};
const I18nContext = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);
  const [catalog, setCatalog] = useState<Catalog>({});
  const [initialized, setInitialized] = useState(locale === "en");
  const setLocale = (next: Locale) => {
    activeLocale = next;
    activeCatalog = {};
    setLocaleState(next);
    try { window.localStorage.setItem(storageKey, next); } catch { /* Storage can be disabled. */ }
    const url = new URL(window.location.href);
    url.searchParams.set("lang", next);
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  };
  useEffect(() => {
    const fromUrl = validLocale(new URLSearchParams(window.location.search).get("lang"));
    if (fromUrl && fromUrl !== locale) {
      activeLocale = fromUrl;
      setLocaleState(fromUrl);
    }
  }, []);
  useEffect(() => {
    activeCatalog = {};
    setCatalog({});
    if (locale === "en") { setInitialized(true); return; }
    let current = true;
    const load = catalogLoaders[`./${locale}.json`];
    if (!load) { setInitialized(true); return; }
    void load().then((loaded) => {
      if (!current) return;
      activeCatalog = loaded;
      setCatalog(loaded);
      setInitialized(true);
    }).catch(() => {
      // A missing catalog falls back to the English source strings.
      if (current) setInitialized(true);
    });
    return () => { current = false; };
  }, [locale]);
  useEffect(() => { activeCatalog = catalog; }, [catalog]);
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  const value = useMemo<I18n>(() => {
    return {
      locale,
      setLocale,
      t: (source, values = {}) => {
        return formatMessage(source, values, catalog);
      },
      number: (number, options) => new Intl.NumberFormat(locale, options).format(number),
      date: (date, options) => new Intl.DateTimeFormat(locale, options).format(new Date(date)),
    };
  }, [locale, catalog]);
  if (!initialized) return <div className="min-h-dvh" aria-busy="true" />;
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18n {
  const context = useContext(I18nContext);
  if (!context) throw new Error("useI18n must be used inside I18nProvider");
  return context;
}

export function LanguagePicker({ className = "" }: { className?: string }) {
  const { locale, setLocale, t } = useI18n();
  return <label className={`inline-flex items-center gap-2 text-xs text-muted-foreground ${className}`}>
    <span>{t("Language")}</span>
    <select aria-label={t("Language")} value={locale} onChange={event => setLocale(event.target.value as Locale)} className="rounded-md border border-input bg-background px-2 py-1 text-foreground">
      {locales.map(code => <option key={code} value={code}>{localeNames[code]}</option>)}
    </select>
  </label>;
}

/** Translate static UI copy while leaving names, user content, and runtime data outside the catalog. */
export function T({ source }: { source: string }) {
  const { t } = useI18n();
  return t(source);
}
