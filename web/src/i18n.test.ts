import { describe, expect, it } from "vitest";
import { formatMessage, resolveLocale } from "@/i18n";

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

describe("translated messages", () => {
  it("lets translators reorder named values and preserves user text literally", () => {
    expect(formatMessage("Create {name}", { name: "$& <Mochi>" }, { "Create {name}": "{name} को बनाएँ" })).toBe("$& <Mochi> को बनाएँ");
  });
  it("does not interpret placeholders inside user-provided values", () => {
    expect(formatMessage("Create {name}", { name: "{version}", version: 7 })).toBe("Create {version}");
  });
  it("falls back to the source and keeps unknown placeholders intact", () => {
    expect(formatMessage("Version {version}: {name}", { version: 7 })).toBe("Version 7: {name}");
  });
});
