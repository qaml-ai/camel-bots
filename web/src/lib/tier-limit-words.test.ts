import { describe, expect, it } from "vitest";
import { tierLimitCounts, tierLimitSentences, tierLimitWords } from "@shared/tier-limit-words";
import { formatMessage, locales, type Locale } from "@/i18n";
import de from "@/i18n/de.json";
import en from "@/i18n/en.json";
import es from "@/i18n/es.json";
import fr from "@/i18n/fr.json";
import hi from "@/i18n/hi.json";
import ja from "@/i18n/ja.json";
import ptBR from "@/i18n/pt-BR.json";

const catalogs: Record<Locale, Record<string, string>> = { en, es, "pt-BR": ptBR, fr, de, ja, hi };
const sentences = tierLimitSentences();
const placeholders = (text: string) => [...new Set(text.match(/\{[^{}]+\}/g) ?? [])].sort();

describe("tier-limit translations", () => {
  it("keeps the source sentences as both keys and values in English", () => {
    for (const source of sentences) expect(catalogs.en[source], source).toBe(source);
  });

  for (const locale of locales.filter(locale => locale !== "en")) {
    const catalog = catalogs[locale];

    it(`has a translation with the same placeholders for every sentence in ${locale}`, () => {
      for (const source of sentences) {
        const translated = catalog[source];
        expect(translated, source).toBeTypeOf("string");
        expect(translated.trim(), source).not.toBe("");
        expect(placeholders(translated), source).toEqual(placeholders(source));
      }
    });

    it(`explains the Free owner's 17 live bots and the 3 to pause on Pro in ${locale}`, () => {
      const detail = tierLimitCounts("bot", "free", 17, 1)!;
      const line = tierLimitWords(detail, (source, values) => formatMessage(source, values, catalog));
      expect(line).not.toBe(tierLimitWords(detail));
      expect(line).toContain("17");
      expect(line).toContain("3");
    });
  }

  const inLocale = (locale: Locale) => (source: string, values?: Record<string, string | number>) => formatMessage(source, values, catalogs[locale]);

  it("reads as whole sentences in Spanish and Japanese", () => {
    const free = tierLimitCounts("bot", "free", 17, 1)!;
    expect(tierLimitWords(free, inLocale("es"))).toBe(
      "Tienes 17 bots activos, por encima del límite de 1 de tu plan gratuito. Los bots que ya tienes siguen en línea. "
      + "Pausa 17 bots para hacer espacio, o mejora a camelBot Pro y pausa 3.",
    );
    expect(tierLimitWords(free, inLocale("ja"))).toBe(
      "稼働中のボットが17個あり、無料プランの上限1を超えています。既存のボットはオンラインのままです。"
      + "空きを作るには、ボットを17個一時停止してください。camelBot Proにアップグレードすれば、3個で済みます。",
    );
    const pro = tierLimitCounts("bot", "pro", 17, 1)!;
    expect(tierLimitWords(pro, inLocale("es"))).toBe(
      "Tienes 17 bots activos, por encima del límite de 15 de tu camelBot Pro. Los bots que ya tienes siguen en línea. Pausa 3 bots para hacer espacio.",
    );
    const reached = tierLimitCounts("bot", "free", 1, 1)!;
    expect(tierLimitWords(reached, inLocale("es"))).toBe(
      "Llegaste al límite de tu plan gratuito, que es de 1 bot activo. Los bots que ya tienes siguen en línea. "
      + "Mejora a camelBot Plus para tener hasta 5, o a camelBot Pro para tener hasta 15.",
    );
  });
});
