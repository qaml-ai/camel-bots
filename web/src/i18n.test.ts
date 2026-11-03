import { describe, expect, it } from "vitest";
import { resolveLocale } from "@/i18n";

describe("locale selection", () => {
  it("uses an explicit URL locale before the saved preference", () => {
    expect(resolveLocale("pt-BR", "fr", ["de"])).toBe("pt-BR");
  });

  it("uses the saved preference before browser languages", () => {
    expect(resolveLocale(null, "ja", ["es-MX"])).toBe("ja");
  });

  it("uses the first supported browser language, including a base language tag", () => {
    expect(resolveLocale(null, null, ["zh-Hant", "hi-IN"])).toBe("hi");
  });

  it("defaults to English for unsupported languages without inferring from region", () => {
    expect(resolveLocale(null, null, ["en-GB"])).toBe("en");
    expect(resolveLocale(null, null, ["IN"])).toBe("en");
  });
});
