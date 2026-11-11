import { legalText, type LegalFacts, type LegalSay, type PublicTextKind } from "@shared/bot-legal";
import type { PublicBotText } from "@/api/types";

/**
 * A bot's Terms of Service and Privacy Policy as blocks to draw (pages/public-bot-text-page.tsx): headings and
 * paragraphs, text only. Ours (the ready-made words of src/shared/bot-legal.ts, in the reader's language) or its
 * owner's (plain text they wrote, never a link, never markup).
 */
export interface TextBlock {
  heading: boolean;
  /** Its words; a paragraph keeps its line breaks. */
  text: string;
}

/** How many line breaks an owner's text keeps: any after these are spaces, so it can't push the page's end away. */
export const TEXT_BREAKS = 500;
/** A heading is a short line: at most this many characters. */
export const HEADING_MAX = 60;
/**
 * A line nobody can see: white space, format characters (zero-width ones), lone marks, and the Hangul and Braille blanks
 * (U+3164, U+115F, U+1160, U+FFA0, U+2800). It counts as empty, as on the About page.
 */
const BLANK_LINE = /^[\s\p{Cf}\p{M}\u3164\u115f\u1160\uffa0\u2800]*$/u;
/** How a sentence ends, in the seven languages (Hindi's danda too). */
const SENTENCE_END = /[.!?…。．！？।॥]$/u;
/** A line that can't be a heading: it ends like a sentence or a clause, or starts like a list item. */
const NOT_HEADING = /[.,;:!?…。．！？、，；：।॥]$|^[-*•·–—>+○▪◦‣]/u;

const chars = (text: string) => Array.from(text).length;

/** Short, a word in it, not a sentence, a list item, a web address or an email address. */
function headingLike(line: string) {
  const text = line.trim();
  return !!text && chars(text) <= HEADING_MAX && /\p{L}/u.test(text) && !NOT_HEADING.test(text) && !text.includes("://") && !text.includes("@");
}

/**
 * An owner's plain text as blocks. Every kind of line break is one; lines nobody can see are empty; at most one empty
 * line in a row; at most `TEXT_BREAKS` breaks. A short line on its own is a heading: after an empty line or a sentence's
 * end, with more text after it, and not the first of several short lines (an address, a list).
 */
export function ownerBlocks(text: string): TextBlock[] {
  let breaks = 0;
  const lines = text.replace(/\r\n?|[\u2028\u2029\u0085\v\f]/g, "\n").split("\n").map((line) => (BLANK_LINE.test(line) ? "" : line.trimEnd()))
    .join("\n").replace(/\n{3,}/g, "\n\n").trim()
    .replace(/\n/g, () => (++breaks > TEXT_BREAKS ? " " : "\n"))
    .split("\n");
  const lastText = lines.findLastIndex((line) => line !== "");
  const heading = (index: number) => {
    const line = lines[index]!, before = lines[index - 1], after = lines[index + 1];
    return headingLike(line) && index < lastText
      && (before === undefined || before === "" || SENTENCE_END.test(before))
      && (after === "" || !headingLike(after!));
  };
  const blocks: TextBlock[] = [];
  let paragraph: string[] = [];
  const end = () => {
    if (paragraph.length) blocks.push({ heading: false, text: paragraph.join("\n") });
    paragraph = [];
  };
  lines.forEach((line, index) => {
    if (line === "") return end();
    if (heading(index)) {
      end();
      blocks.push({ heading: true, text: line.trim() });
    } else paragraph.push(line);
  });
  end();
  return blocks;
}

/** What a bot that says nothing about itself is taken to do: the Terms don't depend on it. */
const NO_FACTS: LegalFacts = { storage: "bot", sharedData: false, messages: "none", dms: false, history: false, members: false, presence: false, listen: false, recordVoice: false, ownApp: false, reactions: false, edits: false, voice: false };

/**
 * The ready-made text in the reader's language (`say` is `t`): the sentences of src/shared/bot-legal.ts, each a key of
 * the catalogue. Null for a Privacy Policy without the facts it needs (a server from before them).
 */
export function readyMadeText(kind: PublicTextKind, value: Pick<PublicBotText, "bot" | "ownApp" | "facts">, say: LegalSay): string | null {
  if (kind === "privacy" && !value.facts) return null;
  const facts: LegalFacts = { ...NO_FACTS, ...value.facts, ownApp: value.facts?.ownApp ?? value.ownApp ?? false };
  return legalText(kind, value.bot.name, facts, say);
}

/** The ready-made text as blocks: each section is its heading, then its sentences (bot-legal.ts's `section`). */
export const readyMadeBlocks = (text: string): TextBlock[] => text.split("\n\n").map((part, index) => ({ heading: index % 2 === 0, text: part }));

/** The query both a reading page and its owner's edit window read (pages/discord/bot/page/text-edit.tsx). */
export const publicTextKey = (code: string, kind: PublicTextKind) => ["public-bots", code, kind] as const;

/** A page's code from its address (`…/b/<code>` or `…/b/<code>/terms`). */
export function codeOf(url: string): string | null {
  try {
    return /^\/b\/([^/]+)/.exec(new URL(url, "https://camelai.invalid").pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}
