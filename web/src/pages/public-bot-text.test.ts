import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { legalText, PUBLIC_TEXT_BREAKS, publicTextTitle, type LegalFacts } from "@shared/bot-legal";
import { HEADING_MAX, ownerBlocks, readyMadeBlocks, readyMadeText } from "./public-bot-text";

const headings = (text: string) => ownerBlocks(text).flatMap((block) => (block.kind === "heading" ? [block.text] : []));
const h = (text: string) => ({ kind: "heading", text });
const p = (text: string) => ({ kind: "paragraph", text });
const every = (on: boolean, ownApp: boolean, storage: LegalFacts["storage"], messages: LegalFacts["messages"]): LegalFacts => ({
  storage, sharedData: on, messages, dms: on, history: on, members: on, presence: on, listen: on, recordVoice: on, ownApp, reactions: on, edits: on, voice: on,
});
/** Every fact both ways, so every sentence bot-legal.ts can say is said at least once. */
const allFacts = (["bot", "server"] as const).flatMap((storage) => (["none", "all", "addressed"] as const).flatMap((messages) =>
  [false, true].flatMap((on) => [false, true].map((ownApp) => every(on, ownApp, storage, messages)))));

describe("an owner's text", () => {
  it("makes a short line on its own a heading, after an empty line or a sentence's end, with text after it", () => {
    expect(ownerBlocks("Rules for using mochi\n\n1. Be kind\nDon't spam.\n\nChanges\n\nWe may change these.")).toEqual([
      h("Rules for using mochi"), h("1. Be kind"), p("Don't spam."), h("Changes"), p("We may change these."),
    ]);
    // Pasted from a document: one break between everything. A heading still follows a sentence's end.
    expect(headings("Privacy notice\nWe keep little.\nWhat we keep\nYour rolls.\nQuestions\nAsk us.")).toEqual(["Privacy notice", "What we keep", "Questions"]);
    // Japanese and Hindi sentences end with their own marks.
    expect(headings("説明です。\n保存するもの\n記録です。")).toEqual(["保存するもの"]);
    expect(headings("यह नीति है।\nहम क्या रखते हैं\nआपके रोल।")).toEqual(["हम क्या रखते हैं"]);
  });

  it("keeps sentences, lists, addresses, web and email addresses, long lines and its last line out of headings", () => {
    const address = "Our address:\nDice Goblins LLC\n123 Main Street\nAustin, TX 78701";
    expect(ownerBlocks(address)).toEqual([p(address)]);
    expect(headings("We keep:\n- your ID\n- your rolls\n\nMore.")).toEqual([]);
    expect(headings("We keep:\n• your ID\n• your rolls\n\nMore.")).toEqual([]);
    expect(headings("We keep:\nyour ID\n\nMore text.")).toEqual([]);
    // The line before an email address can be a heading; the email and web addresses never are.
    expect(headings("Write to us\nprivacy@dicegoblins.gg\n\nhttps://dicegoblins.gg/privacy\n\nThanks.")).toEqual(["Write to us"]);
    expect(headings(`${"a".repeat(HEADING_MAX + 1)}\n\nText.`)).toEqual([]);
    expect(headings(`${"a".repeat(HEADING_MAX)}\n\nText.`)).toEqual(["a".repeat(HEADING_MAX)]);
    // A line that wraps a sentence onto the next isn't one: the next line is short too.
    expect(headings("We keep your Discord ID and\nyour rolls so the scoreboard\nworks.")).toEqual([]);
    expect(headings("Thanks for reading.\n\nThe Dice Goblins team")).toEqual([]);
    expect(headings("----\n\n* * *\n\nText.")).toEqual([]);
    // No letter or digit, no heading (T2): symbols and emoji stay text.
    expect(ownerBlocks("# \ud83c\udfb2\ud83c\udfb2\n\n\u2605 \u2605 \u2605\n\nText.")).toEqual([p("\ud83c\udfb2\ud83c\udfb2"), p("\u2605 \u2605 \u2605"), p("Text.")]);
    // A digit is enough.
    expect(headings("2026\n\nText.")).toEqual(["2026"]);
  });

  it("is plain text: whatever looks like markup or a link is only its characters", () => {
    const text = "<a href=\"https://evil.example\">Claim Nitro</a>\n\n[click](https://evil.example) **now** ** and snake__case__word";
    expect(ownerBlocks(text)).toEqual([p("<a href=\"https://evil.example\">Claim Nitro</a>"), p("[click](https://evil.example) now ** and snake__case__word")]);
  });

  it("reads Markdown pasted from an AI chat as its words: headings, lists and bold without their marks, still no links", () => {
    const policy = [
      "# Privacy Policy for Juniper",
      "",
      "**Last Updated:** November 10, 2026",
      "",
      "Juniper (\"we\", \"our\") respects your privacy.",
      "",
      "## 1. Information We Collect",
      "",
      "- **Discord user ID:** to keep your score.",
      "* **Messages:** only [commands](https://juniper.example/cmds) you send.",
      "",
      "**Contact Us**",
      "",
      "If you have questions, email __support@juniper.gg__.",
      "###### Small print ######",
      `# ${"x".repeat(HEADING_MAX + 1)}`,
    ].join("\n");
    expect(ownerBlocks(policy)).toEqual([
      h("Privacy Policy for Juniper"),
      // A bold label is a line of text, never a heading.
      p("Last Updated: November 10, 2026"),
      p("Juniper (\"we\", \"our\") respects your privacy."),
      h("1. Information We Collect"),
      { kind: "list", items: ["Discord user ID: to keep your score.", "Messages: only [commands](https://juniper.example/cmds) you send."] },
      h("Contact Us"),
      p("If you have questions, email support@juniper.gg."),
      h("Small print"),
      // Too long for a heading: its words, without the mark.
      p("x".repeat(HEADING_MAX + 1)),
    ]);
    // A list ends at a line that isn't an item; "#" without a space is a word.
    expect(ownerBlocks("- one\n- two\nAfter them.\n#hashtag")).toEqual([{ kind: "list", items: ["one", "two"] }, p("After them.\n#hashtag")]);
    // A heading-like line before a list or a bold label is a heading.
    expect(headings("Intro.\nWhat we keep\n- rolls")).toEqual(["What we keep"]);
    expect(headings("Privacy Policy\n**Effective Date:** Jan 1, 2026\n\nText.")).toEqual(["Privacy Policy"]);
  });

  it("reads more Markdown: section breaks, italics, and indented items joining the one list (K1)", () => {
    const policy = [
      "# Privacy Policy for Juniper",
      "*Last updated: November 10, 2026*",
      "",
      "---",
      "",
      "## 1. What We Collect",
      "",
      "- **Account data:** your Discord ID",
      "  - *only* the ID, never your email",
      "    * nested once more",
      "- Messages you send to _Juniper_",
      "",
      "***",
      "",
      "We use snake_case names like user_id and 2 * 3 * 4 math.",
      "___",
      "Thanks.",
    ].join("\n");
    expect(ownerBlocks(policy)).toEqual([
      h("Privacy Policy for Juniper"),
      // All italic: a line of text, never a heading.
      p("Last updated: November 10, 2026"),
      h("1. What We Collect"),
      { kind: "list", items: ["Account data: your Discord ID", "only the ID, never your email", "nested once more", "Messages you send to Juniper"] },
      p("We use snake_case names like user_id and 2 * 3 * 4 math."),
      p("Thanks."),
    ]);
    expect(headings("*Contact Us*\n\nWrite to us.")).toEqual([]);
    expect(headings("- - -\n\nText.")).toEqual([]);
  });

  it("drops a heading, item or bold run with nothing visible once its marks are gone (S1)", () => {
    // And the musical null notehead, which draws nothing in most fonts (T2).
    for (const line of ["# \u2800", "# \ufe0f", "- \u2800", "**\u2800**", "__\u2800__", "## ###", "#", "# \u{1D159}", "\u{1D159}"]) {
      expect(ownerBlocks(Array.from({ length: 499 }, () => line).join("\n")), JSON.stringify(line)).toEqual([]);
    }
    expect(ownerBlocks(`Before.\n${Array.from({ length: 499 }, () => "# \u2800").join("\n")}\nAfter.`)).toEqual([p("Before."), p("After.")]);
  });

  it("reads a long line in one pass: a long tab run, marks with no closer (S3)", () => {
    ownerBlocks("warm up");
    for (const text of [`# a${"\t".repeat(19_000)}b`, "**a ".repeat(5_000), `- ${"*a ".repeat(6_000)}`, "_a ".repeat(6_000), `#${" ".repeat(19_000)}#`, `**${"\t".repeat(19_000)}`]) {
      const started = performance.now();
      ownerBlocks(text);
      expect(performance.now() - started, JSON.stringify(text.slice(0, 6))).toBeLessThan(50);
    }
  });

  it("makes every line break one, empties lines nobody can see, keeps one empty line at most, and trims", () => {
    for (const separator of ["\n", "\r\n", "\r", "\u2028", "\u2029", "\u0085", "\v", "\f"]) {
      expect(ownerBlocks(`  Rolls dice.${separator}${separator}${separator}\u200b${separator}\u3164${separator}\u2800\u0301${separator}Flips coins.  `), JSON.stringify(separator))
        .toEqual([p("Rolls dice."), p("Flips coins.")]);
    }
  });

  it(`keeps at most ${PUBLIC_TEXT_BREAKS} line breaks, as the no-JavaScript copy: the rest are spaces, so the page's end stays in reach`, () => {
    const lines = Array.from({ length: PUBLIC_TEXT_BREAKS + 50 }, (_, index) => `line ${index + 1}.`);
    const [block, ...more] = ownerBlocks(lines.join("\n"));
    const kept = block!.kind === "paragraph" ? block!.text.split("\n") : [];
    expect(more).toEqual([]);
    expect(kept).toHaveLength(PUBLIC_TEXT_BREAKS + 1);
    expect(kept.at(-1)).toBe(lines.slice(PUBLIC_TEXT_BREAKS).join(" "));
    // A list's lines count too.
    const items = ownerBlocks(Array.from({ length: PUBLIC_TEXT_BREAKS + 50 }, () => "- x").join("\n"));
    expect(items).toEqual([{ kind: "list", items: [...Array.from({ length: PUBLIC_TEXT_BREAKS }, () => "x"), Array.from({ length: 50 }, () => "x").join(" - ")] }]);
  });
});

describe("the ready-made text", () => {
  it("is each section's heading, then its sentences", () => {
    for (const facts of allFacts) {
      for (const kind of ["terms", "privacy"] as const) {
        const blocks = readyMadeBlocks(legalText(kind, "mochi", facts));
        expect(blocks.length % 2).toBe(0);
        expect(blocks.every((block, index) => block.kind === (index % 2 ? "paragraph" : "heading"))).toBe(true);
        expect(blocks.every((block) => block.kind !== "heading" || !block.text.endsWith("."))).toBe(true);
        expect(blocks.every((block) => block.kind !== "paragraph" || /[./a-z]$/.test(block.text))).toBe(true);
      }
    }
    expect(readyMadeBlocks(legalText("terms", "mochi", allFacts[0]!)).slice(0, 2)).toEqual([
      h("Using mochi"),
      p("mochi is a Discord bot made with camelAI. By using it you agree to these terms. Follow Discord's rules and your server's rules, and don't use mochi to spam, scam or bully anyone."),
    ]);
  });

  it("says every sentence through the catalogue, and needs the facts for a Privacy Policy", () => {
    const said: string[] = [];
    const say = (sentence: string, values: Record<string, string> = {}) => {
      said.push(sentence);
      return `«${sentence.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "")}»`;
    };
    const value = { bot: { name: "mochi", avatarEmoji: null, avatarColor: null, picture: null, about: null, commands: [], asks: [] }, ownApp: true };
    const text = readyMadeText("privacy", { ...value, facts: { ...allFacts.at(-1)!, ownApp: undefined } }, say)!;
    // Every word is a sentence of the catalogue but our Privacy Policy's address.
    expect(text.replace(/«[^»]*»/g, "").replace("https://camelai.com/bot/privacy", "").trim()).toMatch(/^[\s]*$/);
    // The page says whether it's on its own app when the facts don't.
    expect(said).toContain("They also see the names of the servers {name} is in.");
    expect(said).toContain("{name} runs on its maker's own Discord app, so its maker can also read past and new messages in every channel it can see, outside camelAI.");
    expect(readyMadeText("privacy", value, say)).toBeNull();
    expect(readyMadeText("terms", value, say)).toContain("«Using mochi»");
  });

  it("has every sentence of src/shared/bot-legal.ts in the English catalogue, so all seven languages say it", () => {
    const said = new Set<string>();
    const say = (sentence: string) => (said.add(sentence), sentence);
    publicTextTitle("terms", say);
    publicTextTitle("privacy", say);
    for (const facts of allFacts) for (const kind of ["terms", "privacy"] as const) legalText(kind, "mochi", facts, say);
    // And every literal it hands to say, read from the file: a sentence no fact reaches yet is caught too.
    const source = readFileSync(path.resolve(import.meta.dirname, "../../../src/shared/bot-legal.ts"), "utf8");
    const literals = [...source.matchAll(/\b(?:s|say)\("((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`) as string);
    expect(literals.length).toBeGreaterThan(50);
    for (const sentence of literals) said.add(sentence);
    const catalogue = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../i18n/en.json"), "utf8")) as Record<string, string>;
    const missing = [...said].filter((sentence) => !Object.hasOwn(catalogue, sentence));
    expect(missing).toEqual([]);
  });

  it("names the Privacy Policy in the Terms in each language as the page's tab does, so the link to it is there in all seven", () => {
    const sentence = "The Privacy Policy says what {name} sees and keeps.";
    for (const locale of ["en", "es", "pt-BR", "fr", "de", "ja", "hi"]) {
      const catalogue = JSON.parse(readFileSync(path.resolve(import.meta.dirname, `../i18n/${locale}.json`), "utf8")) as Record<string, string>;
      const term = locale === "en" ? "Privacy Policy" : catalogue["Privacy Policy"]!;
      expect((locale === "en" ? sentence : catalogue[sentence]!).includes(term), locale).toBe(true);
    }
  });
});
