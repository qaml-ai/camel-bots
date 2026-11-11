import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown, plainText, type MdBlock, type MdInline } from "./markdown";

/** Discord's markdown read into blocks and marks (markdown.ts): what each rule makes, and what stays words. */

const t = (v: string): MdInline => ({ k: "text", v });
const p = (...c: MdInline[]): MdBlock => ({ k: "p", c });
const ID = "123456789012345678";

describe("inline marks", () => {
  it("reads bold, italics, underline, strike and spoilers", () => {
    expect(parseInline("**b** *i* _i_ __u__ ~~s~~ ||x||")).toEqual([
      { k: "b", c: [t("b")] }, t(" "), { k: "i", c: [t("i")] }, t(" "), { k: "i", c: [t("i")] }, t(" "),
      { k: "u", c: [t("u")] }, t(" "), { k: "s", c: [t("s")] }, t(" "), { k: "spoiler", c: [t("x")] },
    ]);
  });
  it("nests them: bold italics, underlined italics, a bold inside a spoiler", () => {
    expect(parseInline("***both***")).toEqual([{ k: "b", c: [{ k: "i", c: [t("both")] }] }]);
    expect(parseInline("___both___")).toEqual([{ k: "u", c: [{ k: "i", c: [t("both")] }] }]);
    expect(parseInline("||a **b** c||")).toEqual([{ k: "spoiler", c: [t("a "), { k: "b", c: [t("b")] }, t(" c")] }]);
    expect(parseInline("*a **b** c*")).toEqual([{ k: "i", c: [t("a "), { k: "b", c: [t("b")] }, t(" c")] }]);
  });
  it("leaves snake_case words and lone stars as they are", () => {
    expect(parseInline("snake_case_name")).toEqual([t("snake_case_name")]);
    expect(parseInline("2 * 3 * 4")).toEqual([t("2 * 3 * 4")]);
    expect(parseInline("**not closed")).toEqual([t("**not closed")]);
    expect(parseInline("~~")).toEqual([t("~~")]);
  });
  it("escapes a mark with a backslash, and keeps a backslash before a letter", () => {
    expect(parseInline(String.raw`\*not italic\*`)).toEqual([t("*not italic*")]);
    expect(parseInline(String.raw`\<@${ID}>`)).toEqual([t(`<@${ID}>`)]);
    expect(parseInline(String.raw`\\`)).toEqual([t("\\")]);
    expect(parseInline(String.raw`a\b`)).toEqual([t(String.raw`a\b`)]);
    expect(parseInline(String.raw`\|\|no\|\|`)).toEqual([t("||no||")]);
  });
  it("reads inline code with nothing read inside it, a space beside a backtick in it being padding", () => {
    expect(parseInline("`**x**`")).toEqual([{ k: "code", v: "**x**" }]);
    expect(parseInline("`` a ` b ``")).toEqual([{ k: "code", v: " a ` b " }]);
    expect(parseInline("`` `x` ``")).toEqual([{ k: "code", v: "`x`" }]);
    expect(parseInline("`<@123456789012345678>`")).toEqual([{ k: "code", v: `<@${ID}>` }]);
  });
  it("keeps line breaks in the words", () => {
    expect(parseInline("one\ntwo")).toEqual([t("one\ntwo")]);
    expect(parseInline("**one\ntwo**")).toEqual([{ k: "b", c: [t("one\ntwo")] }]);
  });
});

describe("mentions, emoji, times and commands", () => {
  it("reads people, nicknames, roles, channels, everyone and here", () => {
    expect(parseInline(`<@${ID}> <@!${ID}> <@&${ID}> <#${ID}> @everyone @here`)).toEqual([
      { k: "user", id: ID }, t(" "), { k: "user", id: ID }, t(" "), { k: "role", id: ID }, t(" "), { k: "channel", id: ID }, t(" "),
      { k: "everyone" }, t(" "), { k: "here" },
    ]);
  });
  it("leaves an id that is not one as words", () => {
    expect(parseInline("<@12>")).toEqual([t("<@12>")]);
    expect(parseInline("<#abc>")).toEqual([t("<#abc>")]);
  });
  it("reads server emoji, still and animated", () => {
    expect(parseInline(`<:goblin:${ID}><a:dance:${ID}>`)).toEqual([{ k: "emoji", name: "goblin", id: ID, animated: false }, { k: "emoji", name: "dance", id: ID, animated: true }]);
  });
  it("reads times with every style, and the default one", () => {
    expect(parseInline("<t:1700000000>")).toEqual([{ k: "time", at: 1_700_000_000_000, style: "f" }]);
    for (const style of ["t", "T", "d", "D", "f", "F", "R"]) expect(parseInline(`<t:1700000000:${style}>`)).toEqual([{ k: "time", at: 1_700_000_000_000, style }]);
    expect(parseInline("<t:1700000000:X>")).toEqual([t("<t:1700000000:X>")]);
  });
  it("reads a slash command by its name", () => {
    expect(parseInline(`</ticket open:${ID}>`)).toEqual([{ k: "command", name: "ticket open", id: ID }]);
  });
});

describe("links", () => {
  it("reads a bare address up to its last real character, as Discord does", () => {
    expect(parseInline("see https://example.com/a?b=1.")).toEqual([t("see "), { k: "link", url: "https://example.com/a?b=1", c: [t("https://example.com/a?b=1")] }, t(".")]);
    expect(parseInline("(https://example.com)")).toEqual([t("("), { k: "link", url: "https://example.com", c: [t("https://example.com")] }, t(")")]);
  });
  it("reads <address> without its brackets", () => {
    expect(parseInline("<https://example.com>")).toEqual([{ k: "link", url: "https://example.com", c: [t("https://example.com")] }]);
  });
  it("reads a masked link, its words marked, with no link inside it", () => {
    expect(parseInline("[the **rules**](https://example.com/rules)")).toEqual([{ k: "link", url: "https://example.com/rules", c: [t("the "), { k: "b", c: [t("rules")] }] }]);
    expect(parseInline("[https://a.example](https://b.example)")).toEqual([{ k: "link", url: "https://b.example", c: [t("https://a.example")] }]);
    expect(parseInline("[x](<https://example.com>)")).toEqual([{ k: "link", url: "https://example.com", c: [t("x")] }]);
  });
  it("leaves a masked link to anything but a web address as words", () => {
    expect(parseInline("[click](javascript:alert(1))")).toEqual([t("[click](javascript:alert(1))")]);
    expect(parseInline("[](https://example.com)")).toEqual([t("[]("), { k: "link", url: "https://example.com", c: [t("https://example.com")] }, t(")")]);
  });
  it("never reads markup as HTML", () => {
    expect(parseInline("<b>hi</b> <script>")).toEqual([t("<b>hi</b> <script>")]);
  });
});

describe("blocks", () => {
  it("reads headings of three sizes, and #### as words", () => {
    expect(parseMarkdown("# One\n## Two\n### Three\n#### Four")).toEqual([
      { k: "h", level: 1, c: [t("One")] }, { k: "h", level: 2, c: [t("Two")] }, { k: "h", level: 3, c: [t("Three")] }, p(t("#### Four")),
    ]);
    expect(parseMarkdown("#nospace")).toEqual([p(t("#nospace"))]);
  });
  it("reads -# small text", () => {
    expect(parseMarkdown("-# small *print*")).toEqual([{ k: "sub", c: [t("small "), { k: "i", c: [t("print")] }] }]);
  });
  it("reads quote lines together, and >>> as the rest of the message", () => {
    expect(parseMarkdown("> one\n> two\nafter")).toEqual([{ k: "quote", c: [p(t("one\ntwo"))] }, p(t("after"))]);
    expect(parseMarkdown("before\n>>> all\nof this")).toEqual([p(t("before")), { k: "quote", c: [p(t("all\nof this"))] }]);
    expect(parseMarkdown(">no space")).toEqual([p(t(">no space"))]);
  });
  it("holds no quote inside a quote, but a heading or a list", () => {
    expect(parseMarkdown("> > inner")).toEqual([{ k: "quote", c: [p(t("> inner"))] }]);
    expect(parseMarkdown("> ## Title\n> - item")).toEqual([{ k: "quote", c: [{ k: "h", level: 2, c: [t("Title")] }, { k: "list", ordered: false, start: 1, items: [[p(t("item"))]] }] }]);
  });
  it("reads code blocks with a language or without, anywhere, with nothing read inside", () => {
    expect(parseMarkdown("```js\nconst a = **1**;\n```")).toEqual([{ k: "pre", lang: "js", v: "const a = **1**;" }]);
    expect(parseMarkdown("before\n```\n<@123456789012345678>\n```\nafter")).toEqual([p(t("before")), { k: "pre", lang: "", v: `<@${ID}>` }, p(t("after"))]);
    expect(parseMarkdown("```one line```")).toEqual([{ k: "pre", lang: "", v: "one line" }]);
    expect(parseMarkdown("``` not closed")).toEqual([p(t("``` not closed"))]);
    expect(parseMarkdown(String.raw`\`\`\`escaped\`\`\``)).toEqual([p(t("```escaped```"))]);
  });
  it("reads lists, numbered from where they start, and lists inside lists by their indent", () => {
    expect(parseMarkdown("- a\n- b\n  - c\n    - d\n- e")).toEqual([{ k: "list", ordered: false, start: 1, items: [
      [p(t("a"))],
      [p(t("b")), { k: "list", ordered: false, start: 1, items: [[p(t("c")), { k: "list", ordered: false, start: 1, items: [[p(t("d"))]] }]] }],
      [p(t("e"))],
    ] }]);
    expect(parseMarkdown("3. three\n4. four")).toEqual([{ k: "list", ordered: true, start: 3, items: [[p(t("three"))], [p(t("four"))]] }]);
    expect(parseMarkdown("* star")).toEqual([{ k: "list", ordered: false, start: 1, items: [[p(t("star"))]] }]);
    expect(parseMarkdown("-no space")).toEqual([p(t("-no space"))]);
  });
  it("keeps empty lines in the words, as Discord shows them", () => {
    expect(parseMarkdown("one\n\ntwo")).toEqual([p(t("one\n\ntwo"))]);
    expect(parseMarkdown("one\n\n# Two")).toEqual([p(t("one\n")), { k: "h", level: 1, c: [t("Two")] }]);
  });
  it("reads nothing from an empty message", () => {
    expect(parseMarkdown("")).toEqual([]);
  });
  it("says the words of marks plainly", () => {
    expect(plainText(parseInline(`**a** [b](https://x.example) <:cc:${ID}> </d:${ID}> \`e\``))).toBe("a b :cc: /d e");
    // An emoji's name is 2 to 32 letters, as Discord's are: one letter is words.
    expect(plainText(parseInline(`<:c:${ID}>`))).toBe(`<:c:${ID}>`);
  });
  it("stays quick on a long message of marks that never close", () => {
    const started = performance.now();
    parseMarkdown("**_~~||`".repeat(500));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
