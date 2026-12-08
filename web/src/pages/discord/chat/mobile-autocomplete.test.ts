import { describe, expect, it } from "vitest";
import { spaceAcceptText } from "./mobile-autocomplete";

const atEnd = (value: string) => ({ value, selectionStart: value.length, selectionEnd: value.length });

describe("spaceAcceptText (Space on a phone)", () => {
  it("finishes the word being typed, plus a space, when the suggestion continues it", () => {
    expect(spaceAcceptText(atEnd("Hello wo"), "rld from camel")).toBe("rld ");
    expect(spaceAcceptText(atEnd("Make a bot that wel"), "comes new members")).toBe("comes ");
    // The last word of a suggestion.
    expect(spaceAcceptText(atEnd("Hello wo"), "rld")).toBe("rld ");
    // Inner apostrophes and hyphens stay in the word; trailing punctuation doesn't come along.
    expect(spaceAcceptText(atEnd("I do"), "n't know")).toBe("n't ");
    expect(spaceAcceptText(atEnd("I"), "'m going")).toBe("'m ");
    expect(spaceAcceptText(atEnd("a well"), "-known bot")).toBeNull();
    expect(spaceAcceptText(atEnd("a we"), "ll-known bot")).toBe("ll-known ");
    expect(spaceAcceptText(atEnd("in #gen"), "eral.")).toBe("eral ");
    expect(spaceAcceptText(atEnd("Bonjour à tou"), "s les membres")).toBe("s ");
  });

  it("types a plain space after a space, with the caret elsewhere, without a suggestion, or when it doesn't continue the word", () => {
    expect(spaceAcceptText(atEnd("Hello "), "world from camel")).toBeNull();
    expect(spaceAcceptText(atEnd("Hello\n"), "world")).toBeNull();
    expect(spaceAcceptText({ value: "Hello wo", selectionStart: 3, selectionEnd: 3 }, "rld")).toBeNull();
    expect(spaceAcceptText({ value: "Hello wo", selectionStart: 6, selectionEnd: 8 }, "rld")).toBeNull();
    expect(spaceAcceptText(atEnd("Hello wo"), "")).toBeNull();
    expect(spaceAcceptText(atEnd(""), "Hello")).toBeNull();
    // The typed word is already whole: the suggestion goes on with the next word.
    expect(spaceAcceptText(atEnd("Hello world"), " from camel")).toBeNull();
    expect(spaceAcceptText(atEnd("Hello"), ", world")).toBeNull();
  });
});
