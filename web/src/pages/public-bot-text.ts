import { capPublicTextBreaks, legalText, type LegalFacts, type LegalSay, type PublicTextKind } from "@shared/bot-legal";
import type { PublicBotText } from "@/api/types";

/**
 * A bot's Terms of Service and Privacy Policy as blocks to draw (pages/public-bot-text-page.tsx): headings, paragraphs
 * and bullet lists, text only. Ours (the ready-made words of src/shared/bot-legal.ts, in the reader's language) or its
 * owner's (plain text they wrote, never a link, never markup).
 */
export type TextBlock =
  | { kind: "heading"; text: string }
  /** Its words, with their line breaks. */
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] };

/** A heading is a short line: at most this many characters. */
export const HEADING_MAX = 60;
/**
 * A line nobody can see: white space, format characters (zero-width ones), lone marks, the Hangul and Braille blanks
 * (U+3164, U+115F, U+1160, U+FFA0, U+2800) and the musical null notehead (U+1D159). It counts as empty, as on the About
 * page.
 */
const BLANK_LINE = /^[\s\p{Cf}\p{M}\u3164\u115f\u1160\uffa0\u2800\u{1D159}]*$/u;
/** A heading has a letter or a digit in it, whatever else it has (T2). */
const WORDY = /[\p{L}\p{N}]/u;
/** How a sentence ends, in the seven languages (Hindi's danda too). */
const SENTENCE_END = /[.!?…。．！？।॥]$/u;
/** A line that can't be a heading: it ends like a sentence or a clause, or starts like a list item. */
const NOT_HEADING = /[.,;:!?…。．！？、，；：।॥]$|^[-*•·–—>+○▪◦‣]/u;

const chars = (text: string) => Array.from(text).length;

/** Short, a letter or digit in it, not a sentence, a list item, a web address or an email address. */
function headingLike(text: string) {
  return !!text && chars(text) <= HEADING_MAX && WORDY.test(text) && !NOT_HEADING.test(text) && !text.includes("://") && !text.includes("@");
}

/**
 * One line of an owner's text, with what Markdown pasted from an AI chat means by it, its marks gone:
 * - `#` to `######` and a space start a heading;
 * - `- ` or `* ` start a list item, indented or not (one flat list);
 * - `**bold**`, `__bold__`, `*italic*` and `_italic_` are plain words (not a lone `*`, nor snake_case);
 * - a line of only `---`, `***` or `___` is a section break, and shows nothing;
 * - a line that starts with a bold or italic label ("**Last updated:** May 1"), or is all italic, is never a heading.
 * Null: nothing to show once the marks are gone (a break, or a line of blanks). Every pattern is linear: no line, however
 * long, can make the page slow.
 */
type Line = { text: string; mark: "heading" | "item" | "label" | null };
function lineOf(line: string): Line | null {
  if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line.replace(/[ \t]/g, ""))) return null;
  const label = /^(\*\*|__|\*|_)[^*_]+(?::\1|\1:)\s/.test(line) || /^(\*|_)[^*_]+\1$/.test(line);
  const text = line
    .replace(/\*\*(?=\S)([^*]+?)(?<=\S)\*\*/g, "$1")
    .replace(/(?<![\p{L}\p{N}_])__(?=\S)([^_]+?)(?<=\S)__(?![\p{L}\p{N}_])/gu, "$1")
    .replace(/(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*]+?)(?<=[^\s*])\*(?![\p{L}\p{N}*])/gu, "$1")
    .replace(/(?<![\p{L}\p{N}_])_(?=[^\s_])([^_]+?)(?<=[^\s_])_(?![\p{L}\p{N}_])/gu, "$1");
  const shown = (kept: Line) => (BLANK_LINE.test(kept.text) ? null : kept);
  const hash = /^#{1,6}(?:[ \t]+|$)/.exec(text);
  if (hash) {
    // Closing hashes go too ("## Title ##"), read from the end without a pattern. A heading of nothing isn't shown.
    let words = text.slice(hash[0].length).trimEnd(), end = words.length;
    while (end > 0 && words[end - 1] === "#") end--;
    if (end < words.length && (end === 0 || words[end - 1] === " " || words[end - 1] === "\t")) words = words.slice(0, end).trimEnd();
    return words ? shown({ text: words, mark: chars(words) <= HEADING_MAX && WORDY.test(words) ? "heading" : null }) : null;
  }
  const item = /^[ \t]*[-*][ \t]+/.exec(text);
  if (item) return shown({ text: text.slice(item[0].length), mark: "item" });
  return shown({ text, mark: label ? "label" : null });
}

/**
 * An owner's plain text as blocks. Every kind of line break is one; lines nobody can see are empty; at most one empty
 * line in a row; at most PUBLIC_TEXT_BREAKS breaks (the rest are spaces, as in the no-JavaScript copy). A short line on
 * its own is a heading: after an empty line or a sentence's end, with more text after it, and not the first of several
 * short lines (an address, a list). Pasted Markdown reads as its words (`lineOf`), still plain text with no links.
 */
export function ownerBlocks(text: string): TextBlock[] {
  const raw = capPublicTextBreaks(text.replace(/\r\n?|[\u2028\u2029\u0085\v\f]/g, "\n").split("\n")
    .map((line) => (BLANK_LINE.test(line) ? "" : line.trimEnd())).join("\n").replace(/\n{3,}/g, "\n\n").trim()).split("\n");
  // Blank or not is decided once the marks are gone: a heading, item or bold run of nothing visible is no line at all.
  const lines = raw.map((line) => (line === "" ? null : lineOf(line)));
  const lastText = lines.findLastIndex((line) => line !== null);
  const heading = (index: number) => {
    const line = lines[index]!, before = lines[index - 1], after = lines[index + 1];
    if (line.mark === "heading") return true;
    if (line.mark !== null) return false;
    return headingLike(line.text.trim()) && index < lastText
      && (before === undefined || before === null || SENTENCE_END.test(before.text))
      && (after === null || after!.mark === "item" || after!.mark === "label" || (after!.mark !== "heading" && !headingLike(after!.text.trim())));
  };
  const blocks: TextBlock[] = [];
  let paragraph: string[] = [], items: string[] = [];
  const end = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
    if (items.length) blocks.push({ kind: "list", items });
    paragraph = [];
    items = [];
  };
  lines.forEach((line, index) => {
    if (line === null) return end();
    if (heading(index)) {
      end();
      blocks.push({ kind: "heading", text: line.text.trim() });
    } else if (line.mark === "item") {
      if (paragraph.length) end();
      items.push(line.text);
    } else {
      if (items.length) end();
      paragraph.push(line.text);
    }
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
export const readyMadeBlocks = (text: string): TextBlock[] =>
  text.split("\n\n").map((part, index) => (index % 2 === 0 ? { kind: "heading", text: part } : { kind: "paragraph", text: part }));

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
