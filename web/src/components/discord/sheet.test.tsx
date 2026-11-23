import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/i18n", async original => {
  const actual = await original<typeof import("@/i18n")>();
  return { ...actual, useI18n: () => ({ locale: "en", t: actual.formatMessage }) };
});
import { ChoiceSheet, nameOf, useSheetMode } from "./sheet";

const CHOICES = [{ value: "friendly", label: "Friendly" }, { value: "formal", label: "Formal" }];

describe("the phone sheet", () => {
  it("is never the server's: lists drop down there, and the page's markup is the same as before", () => {
    function Mode() { return <i>{useSheetMode() ? "sheet" : "drop-down"}</i>; }
    expect(renderToStaticMarkup(<Mode />)).toBe("<i>drop-down</i>");
  });

  it("draws nothing while closed", () => {
    expect(renderToStaticMarkup(<ChoiceSheet open={false} onOpenChange={() => {}} title="Tone" choices={CHOICES} chosen={["formal"]} onPick={() => {}} />)).toBe("");
  });

  it("takes its title from the field's name: its aria-label, else its labels' words, less what is hidden from a screen reader", () => {
    // A label: its words, and those of its parts hidden from a screen reader (a required field's star).
    const label = (text: string, hidden: string[] = []) => ({
      cloneNode: () => {
        let textContent = text;
        return {
          get textContent() { return textContent; },
          querySelectorAll: () => hidden.map(part => ({ remove: () => { textContent = textContent.replace(part, ""); } })),
        };
      },
    });
    const field = (attributes: Record<string, string>, labels: ReturnType<typeof label>[] = []) =>
      ({ getAttribute: (name: string) => attributes[name] ?? null, labels }) as unknown as HTMLElement;
    expect(nameOf(field({ "aria-label": " Tone " }, [label("Ignored")]))).toBe("Tone");
    expect(nameOf(field({}, [label("  Time\n zone ")]))).toBe("Time zone");
    expect(nameOf(field({}, [label("What do you need help with? *", ["*"])]))).toBe("What do you need help with?");
    expect(nameOf(field({}))).toBe("");
    expect(nameOf(null)).toBe("");
  });
});
