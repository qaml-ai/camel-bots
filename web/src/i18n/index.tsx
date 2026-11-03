import { holdLanguageSelection } from "./preference-save";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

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
const catalogLoaders: Record<Exclude<Locale, "en">, () => Promise<Catalog>> = {
  es: () => import("./es.json").then(module => module.default),
  "pt-BR": () => import("./pt-BR.json").then(module => module.default),
  fr: () => import("./fr.json").then(module => module.default),
  de: () => import("./de.json").then(module => module.default),
  ja: () => import("./ja.json").then(module => module.default),
  hi: () => import("./hi.json").then(module => module.default),
};
let activeLocale: Locale = "en";
let activeCatalog: Catalog = {};

export function validLocale(value: string | null | undefined): Locale | undefined {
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
  return (catalog[source] ?? source).replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (token, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : token,
  );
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
  accountLocale: (locale: Locale) => void;
  requestedLocale: Locale | null;
  preferenceRevision: number;
  t: (source: string, values?: Record<string, string | number>) => string;
  number: (value: number, options?: Intl.NumberFormatOptions) => string;
  date: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => string;
};
const I18nContext = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);
  const [requestedLocale, setRequestedLocale] = useState<Locale | null>(() => validLocale(new URLSearchParams(window.location.search).get("lang")) ?? null);
  const [preferenceRevision, setPreferenceRevision] = useState(0);
  const [catalog, setCatalog] = useState<Catalog>({});
  const [initialized, setInitialized] = useState(locale === "en");
  const selection = useRef(0);
  const loadCatalog = async (next: Locale): Promise<Catalog> => {
    if (next === "en") return {};
    try {
      return await catalogLoaders[next]() ?? {};
    } catch {
      // A failed catalog request falls back to the English source strings.
      return {};
    }
  };
  const applyLocale = (next: Locale, loaded: Catalog) => {
    activeLocale = next;
    activeCatalog = loaded;
    setLocaleState(next);
    setCatalog(loaded);
    setInitialized(true);
  };
  const changeLocale = (next: Locale, explicit: boolean) => {
    if (explicit) holdLanguageSelection();
    const version = ++selection.current;
    void loadCatalog(next).then(loaded => {
      if (version !== selection.current) return;
      // Keep the previous language visible until the next catalog is ready.
      // Applying both together also keeps forms mounted and their drafts intact.
      applyLocale(next, loaded);
      if (explicit) {
        setRequestedLocale(next);
        setPreferenceRevision(revision => revision + 1);
      }
      try { window.localStorage.setItem(storageKey, next); } catch { /* Storage can be disabled. */ }
      const url = new URL(window.location.href);
      if (explicit) url.searchParams.set("lang", next);
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    });
  };
  useEffect(() => {
    const version = ++selection.current;
    void loadCatalog(locale).then(loaded => {
      if (version === selection.current) applyLocale(locale, loaded);
    });
    return () => { selection.current++; };
  }, []);
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  const value = useMemo<I18n>(() => {
    return {
      locale,
      setLocale: next => changeLocale(next, true),
      accountLocale: next => changeLocale(next, false),
      requestedLocale,
      preferenceRevision,
      t: (source, values = {}) => {
        return formatMessage(source, values, catalog);
      },
      number: (number, options) => new Intl.NumberFormat(locale, options).format(number),
      date: (date, options) => new Intl.DateTimeFormat(locale, options).format(new Date(date)),
    };
  }, [locale, catalog, requestedLocale, preferenceRevision]);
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
