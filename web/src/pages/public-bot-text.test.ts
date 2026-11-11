import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { legalText, publicTextTitle, type LegalFacts } from "@shared/bot-legal";
import { HEADING_MAX, ownerBlocks, readyMadeBlocks, readyMadeText, TEXT_BREAKS } from "./public-bot-text";

const headings = (text: string) => ownerBlocks(text).filter((block) => block.heading).map((block) => block.text);
const every = (on: boolean, ownApp: boolean, storage: LegalFacts["storage"], messages: LegalFacts["messages"]): LegalFacts => ({
  storage, sharedData: on, messages, dms: on, history: on, members: on, presence: on, listen: on, recordVoice: on, ownApp, reactions: on, edits: on, voice: on,
});
/** Every fact both ways, so every sentence bot-legal.ts can say is said at least once. */
const allFacts = (["bot", "server"] as const).flatMap((storage) => (["none", "all", "addressed"] as const).flatMap((messages) =>
  [false, true].flatMap((on) => [false, true].map((ownApp) => every(on, ownApp, storage, messages)))));

describe("an owner's text", () => {
  it("makes a short line on its own a heading, after an empty line or a sentence's end, with text after it", () => {
    expect(ownerBlocks("Rules for using mochi\n\n1. Be kind\nDon't spam.\n\nChanges\n\nWe may change these.")).toEqual([
      { heading: true, text: "Rules for using mochi" },
      { heading: true, text: "1. Be kind" },
      { heading: false, text: "Don't spam." },
      { heading: true, text: "Changes" },
      { heading: false, text: "We may change these." },
    ]);
    // Pasted from a document: one break between everything. A heading still follows a sentence's end.
    expect(headings("Privacy notice\nWe keep little.\nWhat we keep\nYour rolls.\nQuestions\nAsk us.")).toEqual(["Privacy notice", "What we keep", "Questions"]);
    // Japanese and Hindi sentences end with their own marks.
    expect(headings("説明です。\n保存するもの\n記録です。")).toEqual(["保存するもの"]);
    expect(headings("यह नीति है।\nहम क्या रखते हैं\nआपके रोल।")).toEqual(["हम क्या रखते हैं"]);
  });

  it("keeps sentences, lists, addresses, web and email addresses, long lines and its last line out of headings", () => {
    const address = "Our address:\nDice Goblins LLC\n123 Main Street\nAustin, TX 78701";
    expect(ownerBlocks(address)).toEqual([{ heading: false, text: address }]);
    expect(headings("We keep:\n- your ID\n- your rolls\n\nMore.")).toEqual([]);
    expect(headings("We keep:\nyour ID\n\nMore text.")).toEqual([]);
    // The line before an email address can be a heading; the email and web addresses never are.
    expect(headings("Write to us\nprivacy@dicegoblins.gg\n\nhttps://dicegoblins.gg/privacy\n\nThanks.")).toEqual(["Write to us"]);
    expect(headings(`${"a".repeat(HEADING_MAX + 1)}\n\nText.`)).toEqual([]);
    expect(headings(`${"a".repeat(HEADING_MAX)}\n\nText.`)).toEqual(["a".repeat(HEADING_MAX)]);
    // A line that wraps a sentence onto the next isn't one: the next line is short too.
    expect(headings("We keep your Discord ID and\nyour rolls so the scoreboard\nworks.")).toEqual([]);
    expect(headings("Thanks for reading.\n\nThe Dice Goblins team")).toEqual([]);
    expect(headings("2026\n\n----\n\nText.")).toEqual([]);
  });

  it("is plain text: whatever looks like markup or a link is only its characters", () => {
    const text = "<a href=\"https://evil.example\">Claim Nitro</a>\n\n[click](https://evil.example) **now**";
    expect(ownerBlocks(text)).toEqual([{ heading: false, text: "<a href=\"https://evil.example\">Claim Nitro</a>" }, { heading: false, text: "[click](https://evil.example) **now**" }]);
  });

  it("makes every line break one, empties lines nobody can see, keeps one empty line at most, and trims", () => {
    for (const separator of ["\n", "\r\n", "\r", "\u2028", "\u2029", "\u0085", "\v", "\f"]) {
      expect(ownerBlocks(`  Rolls dice.${separator}${separator}${separator}\u200b${separator}\u3164${separator}\u2800\u0301${separator}Flips coins.  `), JSON.stringify(separator))
        .toEqual([{ heading: false, text: "Rolls dice." }, { heading: false, text: "Flips coins." }]);
    }
  });

  it(`keeps at most ${TEXT_BREAKS} line breaks: the rest are spaces, so the page's end stays in reach`, () => {
    const lines = Array.from({ length: TEXT_BREAKS + 50 }, (_, index) => `line ${index + 1}.`);
    const [block, ...more] = ownerBlocks(lines.join("\n"));
    const kept = block!.text.split("\n");
    expect(more).toEqual([]);
    expect(kept).toHaveLength(TEXT_BREAKS + 1);
    expect(kept.at(-1)).toBe(lines.slice(TEXT_BREAKS).join(" "));
  });
});

describe("the ready-made text", () => {
  it("is each section's heading, then its sentences", () => {
    for (const facts of allFacts) {
      for (const kind of ["terms", "privacy"] as const) {
        const blocks = readyMadeBlocks(legalText(kind, "mochi", facts));
        expect(blocks.length % 2).toBe(0);
        expect(blocks.filter((block) => block.heading).every((block) => !block.text.endsWith("."))).toBe(true);
        expect(blocks.filter((block) => !block.heading).every((block) => /[./a-z]$/.test(block.text))).toBe(true);
      }
    }
    expect(readyMadeBlocks(legalText("terms", "mochi", allFacts[0]!)).slice(0, 2)).toEqual([
      { heading: true, text: "Using mochi" },
      { heading: false, text: "mochi is a Discord bot made with camelAI. By using it you agree to these terms. Follow Discord's rules and your server's rules, and don't use mochi to spam, scam or bully anyone." },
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
    expect(said).toContain("Its maker, and people they let edit it, see the names of the servers {name} is in.");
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
});
