import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { chatSiteLink } from "@shared/bot-page-places";
import { canParseUrl } from "@shared/url";
import { Markdown } from "@/components/markdown";

vi.mock("@/i18n", () => ({
  translate: (key: string, values: Record<string, unknown> = {}) =>
    key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])),
}));

function withoutUrlCanParse(run: () => void) {
  const original = URL.canParse;
  Object.defineProperty(URL, "canParse", { value: undefined, configurable: true, writable: true });
  try {
    run();
  } finally {
    Object.defineProperty(URL, "canParse", { value: original, configurable: true, writable: true });
  }
}

describe("canParseUrl", () => {
  it("parses valid and invalid URLs with native URL.canParse", () => {
    expect(canParseUrl("https://bots.camelai.com/bots/b1?tab=settings")).toBe(true);
    expect(canParseUrl("http://localhost:8080/")).toBe(true);
    expect(canParseUrl("not a url")).toBe(false);
    expect(canParseUrl("https://?invalid")).toBe(false);
    expect(canParseUrl("/bots/b1")).toBe(false);
    expect(canParseUrl("/bots/b1", "https://bots.camelai.com")).toBe(true);
    expect(canParseUrl("/bots/b1", "not-a-base")).toBe(false);
  });

  it("falls back to new URL(...) when URL.canParse is undefined (Safari < 17 / older WebViews)", () => {
    withoutUrlCanParse(() => {
      expect(typeof URL.canParse).toBe("undefined");
      expect(canParseUrl("https://bots.camelai.com/bots/b1?tab=settings")).toBe(true);
      expect(canParseUrl("http://localhost:8080/")).toBe(true);
      expect(canParseUrl("not a url")).toBe(false);
      expect(canParseUrl("https://?invalid")).toBe(false);
      expect(canParseUrl("/bots/b1")).toBe(false);
      expect(canParseUrl("/bots/b1", "https://bots.camelai.com")).toBe(true);
      expect(canParseUrl("/bots/b1", "not-a-base")).toBe(false);
    });
  });

  it("keeps chatSiteLink and Markdown working when URL.canParse is undefined", () => {
    const origin = "https://bots.example";
    withoutUrlCanParse(() => {
      expect(chatSiteLink(`${origin}/bots/b1?tab=settings&secret=LEAK`, origin)).toEqual({
        href: `${origin}/bots/b1?tab=settings`,
        bot: "b1",
        dashboard: false,
      });
      expect(chatSiteLink("https://?invalid", origin)).toBeNull();

      const validHtml = renderToStaticMarkup(<Markdown text="See [Docs](https://example.com/docs)." />);
      expect(validHtml).toContain('href="https://example.com/docs"');

      const invalidHtml = renderToStaticMarkup(<Markdown text="Bad [Link](https://?invalid)." />);
      expect(invalidHtml).not.toContain("<a ");
      expect(invalidHtml).toContain("[Link](https://?invalid)");
    });
  });
});
