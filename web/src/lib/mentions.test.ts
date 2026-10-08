import { describe, expect, it } from "vitest";
import { completeMention, findMentions, typingMention } from "./mentions";

const names = ["mochi", "mochi-2", "quizzy", "Dicey Bot"];

describe("findMentions", () => {
  it("finds the user's bots by name, in any case", () => {
    expect(findMentions("@mochi make it roll two dice, like @QUIZZY does", names)).toEqual([
      { name: "mochi", start: 0, end: 6 },
      { name: "quizzy", start: 35, end: 42 },
    ]);
  });
  it("takes the longest name, and names with spaces", () => {
    expect(findMentions("@mochi-2 and @Dicey Bot", names).map((mention) => mention.name)).toEqual(["mochi-2", "Dicey Bot"]);
  });
  it("ignores other names, longer words and email addresses", () => {
    expect(findMentions("@penny, @mochibot, kit@mochi.com", names)).toEqual([]);
  });
  it("allows punctuation around a mention", () => {
    expect(findMentions("(@mochi), @mochi!", names).map((mention) => mention.start)).toEqual([1, 10]);
  });
  it("treats names as text, not patterns", () => {
    expect(findMentions("@a.b and @axb", ["a.b"])).toEqual([{ name: "a.b", start: 0, end: 4 }]);
    expect(findMentions("@anything", [])).toEqual([]);
  });
});

describe("typingMention", () => {
  it("is the name typed so far after @, with the bots it could be", () => {
    expect(typingMention("make @mo", 8, names)).toEqual({ query: "mo", start: 5, end: 8, matches: ["mochi", "mochi-2"] });
    expect(typingMention("@", 1, names)?.matches).toEqual(names);
    expect(typingMention("@dicey b", 8, names)?.matches).toEqual(["Dicey Bot"]);
  });
  it("reads up to the caret, not the end", () => {
    expect(typingMention("@qu and more", 3, names)).toEqual({ query: "qu", start: 0, end: 3, matches: ["quizzy"] });
  });
  it("is none for a finished mention, an email address or no matching bot", () => {
    expect(typingMention("@mochi ", 7, names)).toBeNull();
    expect(typingMention("@mochi make it roll", 19, names)).toBeNull();
    expect(typingMention("kit@mo", 6, names)).toBeNull();
    expect(typingMention("@zz", 3, names)).toBeNull();
    expect(typingMention("no mention", 10, names)).toBeNull();
  });
});

describe("completeMention", () => {
  it("puts the picked name in, with a space and the caret after it", () => {
    expect(completeMention("@q", typingMention("@q", 2, names)!, "quizzy")).toEqual({ text: "@quizzy ", caret: 8 });
  });
  it("uses a space that's already there instead of adding another", () => {
    const text = "hey @mo can you";
    expect(completeMention(text, typingMention(text, 7, names)!, "mochi")).toEqual({ text: "hey @mochi can you", caret: 11 });
    expect(completeMention("@mo\tthen", typingMention("@mo\tthen", 3, names)!, "mochi")).toEqual({ text: "@mochi\tthen", caret: 7 });
  });
  it("replaces the rest of the word when the caret is inside it", () => {
    // The caret just after "@mo", "@qu" and "@Dicey B".
    const text = "hey @mochi can you";
    expect(completeMention(text, typingMention(text, 7, names)!, "mochi-2")).toEqual({ text: "hey @mochi-2 can you", caret: 13 });
    expect(completeMention("@quiz", typingMention("@quiz", 3, names)!, "quizzy")).toEqual({ text: "@quizzy ", caret: 8 });
    expect(completeMention("@Dicey Box ok", typingMention("@Dicey Box ok", 8, names)!, "Dicey Bot")).toEqual({ text: "@Dicey Bot ok", caret: 11 });
  });
  it("adds a space before a line break, and leaves the caret after it, so the suggestions stay closed", () => {
    const done = completeMention("@mo\nnext", typingMention("@mo\nnext", 3, names)!, "mochi");
    expect(done).toEqual({ text: "@mochi \nnext", caret: 7 });
    expect(typingMention(done.text, done.caret, names)).toBeNull();
    expect(completeMention("@mo\r\nnext", typingMention("@mo\r\nnext", 3, names)!, "mochi")).toEqual({ text: "@mochi \r\nnext", caret: 7 });
  });
  it("never leaves the caret where the suggestions would open again", () => {
    for (const text of ["@mo", "@mo ", "@mo\tx", "@mo\n", "@mochi, hi", "@mo!"]) {
      const done = completeMention(text, typingMention(text, 3, names)!, "mochi");
      expect(typingMention(done.text, done.caret, names)).toBeNull();
    }
  });
});
