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

describe("a bot's data can't hold the page (security review B, finding 1)", () => {
  function countWork(run: () => void) {
    const exec = RegExp.prototype.exec;
    const indexOf = String.prototype.indexOf;
    const counts = { exec: 0, indexOf: 0, scanned: 0 };
    try {
      RegExp.prototype.exec = function (this: RegExp, text: string) {
        counts.exec++;
        return exec.call(this, text);
      };
      String.prototype.indexOf = function (this: string, search: string, position?: number) {
        counts.indexOf++;
        const from = Math.min(this.length, Math.max(0, Math.trunc(position || 0)));
        const found = indexOf.call(this, search, position);
        counts.scanned += (found === -1 ? this.length : found) - from;
        return found;
      };
      run();
    } finally {
      RegExp.prototype.exec = exec;
      String.prototype.indexOf = indexOf;
    }
    return counts;
  }

  /** Shapes that made the old regexes backtrack for minutes, and others of the kind, at 6,000 characters and at ten times that. */
  const worst: Array<[string, (n: number) => string]> = [
    ["a heading's trailing spaces", n => `# a${" ".repeat(n - 4)}x`],
    ["backticks", n => "`".repeat(n)],
    ["backtick runs of every length", n => Array.from({ length: Math.floor(Math.sqrt(2 * n)) }, (_, i) => `${"`".repeat(i + 1)}a`).join("")],
    ["open then closed brackets", n => `${"[".repeat(n / 2)}${"]".repeat(n / 2)}`],
    ["links that never close", n => "[a](".repeat(n / 4)],
    ["code fences of newlines", n => `\`\`\`a${"\n".repeat(n)}`],
    ["stars and spaces", n => `*a${" ".repeat(n)}b`],
    ["star pairs", n => "*a **".repeat(n / 5)],
    ["underscores", n => "_a ".repeat(n / 3)],
    ["angle brackets", n => "<https://a".repeat(n / 10)],
    ["pipes", n => "|".repeat(n)],
    ["quote marks", n => "> ".repeat(n / 2)],
    ["list marks", n => "- ".repeat(n / 2)],
  ];
  for (const [what, make] of worst) {
    it(`bounds the work to read ${what} and finishes within a second at 6,000 characters`, () => {
      const source = make(6000).slice(0, 6000);
      // A regex's own backtracking is no call to count, so one wall-time check stays for it, far from any machine's
      // load: these shapes once took minutes, and take a few milliseconds today (67 at worst on a busy pool).
      const started = performance.now();
      parseMarkdown(source);
      expect(performance.now() - started).toBeLessThan(1000);

      const half = countWork(() => parseMarkdown(make(3000).slice(0, 3000)));
      const full = countWork(() => parseMarkdown(source));
      const long = make(60_000).slice(0, 60_000);
      for (const metric of ["exec", "indexOf", "scanned"] as const) {
        expect(full[metric], metric).toBeLessThanOrEqual(2.2 * half[metric] + 8);
        expect(full[metric], metric).toBeLessThanOrEqual(8 * source.length);
      }
      // The parser cuts what it reads at 6,000 characters: ten times the input is the same work as its first 6,000.
      expect(countWork(() => parseMarkdown(long))).toEqual(countWork(() => parseMarkdown(long.slice(0, 6000))));
    });
  }
  it("reads no more than 6,000 characters of one string", () => {
    const words = parseInline("a".repeat(20_000));
    expect(words).toEqual([t("a".repeat(6000))]);
  });
  it("still reads code spans, links and headings the same", () => {
    expect(parseInline("``a`b`` and `c`")).toEqual([{ k: "code", v: "a`b" }, t(" and "), { k: "code", v: "c" }]);
    expect(parseInline("[a [b] c](https://x.example/(y))")).toEqual([{ k: "link", url: "https://x.example/(y)", c: [t("a [b] c")] }]);
    expect(parseInline("[a](https://x.example \"Title\")")).toEqual([{ k: "link", url: "https://x.example", c: [t("a")] }]);
    expect(parseInline("[a](https://x.example")).toEqual([t("[a]("), { k: "link", url: "https://x.example", c: [t("https://x.example")] }]);
    expect(parseMarkdown("## Title ##   ")).toEqual([{ k: "h", level: 2, c: [t("Title")] }]);
    expect(parseMarkdown("# C#")).toEqual([{ k: "h", level: 1, c: [t("C")] }]);
    // An empty code block is no block (as in Discord); its backticks then read as inline code around the line breaks.
    expect(parseMarkdown("```\n\n```")).toEqual([p({ k: "code", v: "\n\n" })]);
  });
});
