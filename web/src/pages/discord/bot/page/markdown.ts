/**
 * Discord's markdown, read into a tree of plain objects (docs/design/pages.md, Kit 3; spec 6). Nothing here makes
 * HTML: markdown-view.tsx turns the tree into React elements, so every word stays a text child. The rules follow
 * Discord's own parser (simple-markdown with Discord's rules), in its order: code blocks first, then block quotes,
 * headings, `-#` small text and lists by the line, then the inline rules at each place in a line. What Discord would show
 * as written (a `####`, a link to something that is not a web address) is text here too.
 */

export type MdTimeStyle = "t" | "T" | "d" | "D" | "f" | "F" | "R";

export type MdInline =
  | { k: "text"; v: string }
  | { k: "b" | "i" | "u" | "s" | "spoiler"; c: MdInline[] }
  | { k: "code"; v: string }
  /** A masked link's words, or a bare address as its own words. Drawn as link-coloured text, never with an href. */
  | { k: "link"; c: MdInline[]; url: string }
  | { k: "user"; id: string }
  | { k: "role"; id: string }
  | { k: "channel"; id: string }
  | { k: "everyone" }
  | { k: "here" }
  /** A slash command (`</ticket open:123…>`): its name. */
  | { k: "command"; name: string; id: string }
  | { k: "emoji"; name: string; id: string; animated: boolean }
  /** `<t:1700000000:R>`: epoch ms, and how Discord writes it. */
  | { k: "time"; at: number; style: MdTimeStyle };

export type MdBlock =
  /** Words, with their line breaks (drawn with white-space: pre-wrap, as Discord does). */
  | { k: "p"; c: MdInline[] }
  | { k: "h"; level: 1 | 2 | 3; c: MdInline[] }
  /** `-# small grey words` */
  | { k: "sub"; c: MdInline[] }
  | { k: "quote"; c: MdBlock[] }
  | { k: "pre"; lang: string; v: string }
  | { k: "list"; ordered: boolean; start: number; items: MdBlock[][] };

/** More than a message can hold (4000 characters of layout text); past it the words are cut. */
const MAX_SOURCE = 6000;
/** Marks inside marks: deeper than this, the rest is words. */
const MAX_DEPTH = 12;
/** Lists inside lists. */
const MAX_LIST_DEPTH = 5;

/** A mention's id: as long as the server reads one when it looks the names up (page-fields.ts). */
const ID = String.raw`\d{15,21}`;
const sticky = (source: string, flags = "") => new RegExp(source, `y${flags}`);

const R = {
  escape: sticky(String.raw`\\([^0-9A-Za-z\s])`),
  user: sticky(String.raw`<@!?(${ID})>`),
  role: sticky(String.raw`<@&(${ID})>`),
  channel: sticky(String.raw`<#(${ID})>`),
  command: sticky(String.raw`<\/([-_\p{L}\p{N}][-_ \p{L}\p{N}]{0,95}):(${ID})>`, "u"),
  // Kit 4, a page's markdown only: `</name>`, a command named without its id. Lower case, as command names are.
  bareCommand: sticky(String.raw`<\/([-_\p{Ll}\p{Lo}\p{N}][-_ \p{Ll}\p{Lo}\p{N}]{0,95})>`, "u"),
  emoji: sticky(String.raw`<(a?):([A-Za-z0-9_]{2,32}):(${ID})>`),
  time: sticky(String.raw`<t:(-?\d{1,13})(?::([tTdDfFR]))?>`),
  autolink: sticky(String.raw`<(https?:\/\/[^\s>]+)>`),
  url: sticky(String.raw`https?:\/\/[^\s<]+[^<.,:;"')\]\s]`),
  everyone: sticky("@everyone"),
  here: sticky("@here"),
  spoiler: sticky(String.raw`\|\|([\s\S]+?)\|\|`),
  strong: sticky(String.raw`\*\*((?:\\[\s\S]|[^\\])+?)\*\*(?!\*)`),
  emStar: sticky(String.raw`\*(?=\S)((?:\*\*|\\[\s\S]|\s+(?:\\[\s\S]|[^\s*\\]|\*\*)|[^\s*\\])+?)\*(?!\*)`),
  underline: sticky(String.raw`__((?:\\[\s\S]|[^\\])+?)__(?!_)`),
  emUnder: sticky(String.raw`_((?:__|\\[\s\S]|[^\\_])+?)_(?![\p{L}\p{N}_])`, "u"),
  strike: sticky(String.raw`~~([\s\S]+?)~~`),
};

const match = (rule: RegExp, text: string, at: number): RegExpExecArray | null => {
  rule.lastIndex = at;
  return rule.exec(text);
};
const isWord = (char: string | undefined) => !!char && /[\p{L}\p{N}_]/u.test(char);
const isWebAddress = (url: string) => /^https?:\/\/[^\s]/i.test(url);
/** The ms of `<t:…>`, when it is a time a Date can hold. */
const timeOf = (seconds: string): number | null => {
  const ms = Number(seconds) * 1000;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : null;
};

/**
 * Kit 4: while a page's own markdown is read (`parsePageMarkdown`), `</name>` is a command too. Discord itself needs
 * the command's id, which a bot rarely has at hand; a message preview keeps Discord's rule. An HTML closing tag
 * (`</b>`, `</div>`) stays words.
 */
let bareCommands = false;
const HTML_CLOSE = /^(a|b|i|u|s|p|q|em|strong|small|span|div|code|pre|br|hr|sub|sup|li|ul|ol|h[1-6]|blockquote|table|tr|td|th|img|del|ins|mark)$/;

/** Where an inline rule can start: everything else is words. */
const STARTS = new Set(["\\", "<", "h", "[", "@", "`", "|", "*", "_", "~"]);

/*
 * Code spans, links and headings are found by scanning, not by a regex tried again at each place: those regexes
 * backtrack, and a bot's data (6000 backticks, 3000 "[" then 3000 "]") could hold a stranger's tab for minutes.
 * Every scan here is bounded, so a message of any shape is read in about linear time (markdown.test.ts counts the searches).
 */

/** The most a masked link's words and its address may run to before the `[` is read as words. */
const LINK_WORDS = 512, LINK_ADDRESS = 2048;

/** Where the next run of exactly `length` backticks starts, from `from`; -1 if there is none. */
function backtickRun(text: string, from: number, length: number): number {
  for (let at = text.indexOf("`", from); at !== -1; at = text.indexOf("`", at)) {
    let end = at;
    while (text[end] === "`") end++;
    if (end - at === length) return at;
    at = end;
  }
  return -1;
}

const isSpace = (char: string | undefined) => char === " " || char === "\t" || char === "\n" || char === "\r";

/**
 * A masked link at `at` (a "["): its words, its address and where it ends, as simple-markdown reads
 * `[words](address "title")`, the address in `<>` or not, brackets and parentheses balanced inside. null when it isn't
 * one within the bounds above.
 */
function maskedLink(text: string, at: number): { words: string; url: string; end: number } | null {
  let depth = 0, close = -1;
  for (let i = at, last = Math.min(text.length, at + 1 + LINK_WORDS); i < last; i++) {
    const char = text[i];
    if (char === "\\") { i++; continue; }
    if (char === "[") depth++;
    else if (char === "]" && --depth === 0) { close = i; break; }
  }
  if (close === -1 || text[close + 1] !== "(") return null;
  let i = close + 2;
  while (isSpace(text[i])) i++;
  const angle = text[i] === "<";
  if (angle) i++;
  const start = i;
  let parens = 0;
  for (const last = Math.min(text.length, start + LINK_ADDRESS); i < last; i++) {
    const char = text[i];
    if (char === "\\") { i++; continue; }
    if (angle ? char === ">" : isSpace(char)) break;
    if (char === "(") parens++;
    else if (char === ")") { if (parens === 0) break; parens--; }
  }
  const url = text.slice(start, i);
  if (angle) { if (text[i] !== ">") return null; i++; }
  while (isSpace(text[i])) i++;
  // An optional title in quotes, which Discord doesn't show.
  const quote = text[i];
  if (quote === "\"" || quote === "'") {
    const end = text.indexOf(quote, i + 1);
    if (end === -1 || end - i > LINK_ADDRESS) return null;
    i = end + 1;
    while (isSpace(text[i])) i++;
  }
  if (text[i] !== ")") return null;
  return { words: text.slice(at + 1, close), url, end: i + 1 };
}

/**
 * One line's (or a paragraph's) marks: bold, italics, underline, strike, spoilers, code, links, mentions, emoji and
 * times. `inLink`: inside a masked link's words, which hold no link of their own. Past MAX_SOURCE characters, the rest
 * is not read.
 */
export function parseInline(source: string, inLink = false, depth = 0): MdInline[] {
  const text = source.length > MAX_SOURCE ? source.slice(0, MAX_SOURCE) : source;
  const out: MdInline[] = [];
  /** Backtick runs with no closing run of their length after them: a later one of that length has none either. */
  const unclosed = new Set<number>();
  let words = "";
  const push = (node: MdInline) => {
    if (words) { out.push({ k: "text", v: words }); words = ""; }
    out.push(node);
  };
  const inner = (source: string) => (depth >= MAX_DEPTH ? [{ k: "text" as const, v: source }] : parseInline(source, inLink, depth + 1));
  let at = 0;
  while (at < text.length) {
    const char = text[at]!;
    if (!STARTS.has(char)) { words += char; at++; continue; }
    let m: RegExpExecArray | null;
    if (char === "\\" && (m = match(R.escape, text, at))) { words += m[1]; at += m[0].length; continue; }
    if (char === "<") {
      if ((m = match(R.user, text, at))) { push({ k: "user", id: m[1]! }); at += m[0].length; continue; }
      if ((m = match(R.role, text, at))) { push({ k: "role", id: m[1]! }); at += m[0].length; continue; }
      if ((m = match(R.channel, text, at))) { push({ k: "channel", id: m[1]! }); at += m[0].length; continue; }
      if ((m = match(R.command, text, at))) { push({ k: "command", name: m[1]!, id: m[2]! }); at += m[0].length; continue; }
      if (bareCommands && (m = match(R.bareCommand, text, at)) && !HTML_CLOSE.test(m[1]!)) { push({ k: "command", name: m[1]!, id: "" }); at += m[0].length; continue; }
      if ((m = match(R.emoji, text, at))) { push({ k: "emoji", animated: m[1] === "a", name: m[2]!, id: m[3]! }); at += m[0].length; continue; }
      if ((m = match(R.time, text, at))) {
        const ms = timeOf(m[1]!);
        if (ms !== null) { push({ k: "time", at: ms, style: (m[2] ?? "f") as MdTimeStyle }); at += m[0].length; continue; }
      }
      if (!inLink && (m = match(R.autolink, text, at))) { push({ k: "link", url: m[1]!, c: [{ k: "text", v: m[1]! }] }); at += m[0].length; continue; }
    }
    if (char === "h" && !inLink && (m = match(R.url, text, at))) { push({ k: "link", url: m[0], c: [{ k: "text", v: m[0] }] }); at += m[0].length; continue; }
    if (char === "[" && !inLink) {
      const link = maskedLink(text, at);
      if (link && isWebAddress(link.url) && link.words.trim()) {
        push({ k: "link", url: link.url, c: depth >= MAX_DEPTH ? [{ k: "text", v: link.words }] : parseInline(link.words, true, depth + 1) });
        at = link.end;
        continue;
      }
    }
    if (char === "@") {
      if ((m = match(R.everyone, text, at))) { push({ k: "everyone" }); at += m[0].length; continue; }
      if ((m = match(R.here, text, at))) { push({ k: "here" }); at += m[0].length; continue; }
    }
    if (char === "`") {
      let run = 1;
      while (text[at + run] === "`") run++;
      const close = unclosed.has(run) ? -1 : backtickRun(text, at + run, run);
      if (close === -1) {
        // The whole run is words, so no backtick in it is tried again.
        unclosed.add(run);
        words += text.slice(at, at + run);
        at += run;
        continue;
      }
      // One space just inside the backticks is padding (`` `` ` `` `` shows a backtick), as simple-markdown has it.
      let code = text.slice(at + run, close);
      if (code.startsWith(" ") && code.trimStart().startsWith("`")) code = code.slice(1);
      if (code.endsWith(" ") && code.trimEnd().endsWith("`")) code = code.slice(0, -1);
      push({ k: "code", v: code });
      at = close + run;
      continue;
    }
    if (char === "|" && (m = match(R.spoiler, text, at))) { push({ k: "spoiler", c: inner(m[1]!) }); at += m[0].length; continue; }
    if (char === "*") {
      if ((m = match(R.strong, text, at))) { push({ k: "b", c: inner(m[1]!) }); at += m[0].length; continue; }
      if ((m = match(R.emStar, text, at))) { push({ k: "i", c: inner(m[1]!) }); at += m[0].length; continue; }
    }
    if (char === "_") {
      if ((m = match(R.underline, text, at))) { push({ k: "u", c: inner(m[1]!) }); at += m[0].length; continue; }
      // snake_case_words stay words: an underscore that italicizes starts after a non-word character.
      if (!isWord(text[at - 1]) && (m = match(R.emUnder, text, at))) { push({ k: "i", c: inner(m[1]!) }); at += m[0].length; continue; }
    }
    if (char === "~" && (m = match(R.strike, text, at))) { push({ k: "s", c: inner(m[1]!) }); at += m[0].length; continue; }
    words += char;
    at++;
  }
  if (words) out.push({ k: "text", v: words });
  return out;
}

/** A code block's language: its first line, when that is one word of these letters. */
const LANG = /^[a-z0-9_+\-.#]{1,32}$/i;

/**
 * The source in pieces: code blocks (anywhere, as in Discord), and the words between them. A block runs from "```" to
 * the next "```"; its first line is its language when it is one word, and the line breaks just inside it are dropped.
 */
function fences(text: string): Array<{ code: false; v: string } | { code: true; lang: string; v: string }> {
  const out: Array<{ code: false; v: string } | { code: true; lang: string; v: string }> = [];
  let from = 0;
  for (let at = text.indexOf("```"); at !== -1; at = text.indexOf("```", at + 1)) {
    if (at < from || (at > 0 && text[at - 1] === "\\")) continue;
    const close = text.indexOf("```", at + 3);
    if (close === -1) break;
    let inside = text.slice(at + 3, close);
    let lang = "";
    const line = inside.indexOf("\n");
    if (line > 0 && LANG.test(inside.slice(0, line))) { lang = inside.slice(0, line); inside = inside.slice(line + 1); }
    let start = 0, end = inside.length;
    while (inside[start] === "\n") start++;
    while (end > start && inside[end - 1] === "\n") end--;
    // An empty block is words, as in Discord.
    if (start === end) continue;
    out.push({ code: false, v: text.slice(from, at) });
    out.push({ code: true, lang, v: inside.slice(start, end) });
    from = close + 3;
    at = from - 1;
  }
  out.push({ code: false, v: text.slice(from) });
  return out;
}

/** A heading line ("# Title", "## Title ##"): its level and words, found by scanning rather than a backtracking regex. */
function headingOf(line: string): { level: 1 | 2 | 3; words: string } | null {
  const lead = /^ *(#{1,3})[ \t]+/.exec(line);
  if (!lead) return null;
  let words = line.slice(lead[0].length).trimEnd();
  if (!words || words.startsWith("#")) return null;
  // Closing #s, as `## Title ##`, are not part of it.
  let end = words.length;
  while (end > 0 && words[end - 1] === "#") end--;
  words = words.slice(0, end).trimEnd() || words;
  return { level: lead[1]!.length as 1 | 2 | 3, words };
}

const QUOTE_ALL = /^ *>>> ([\s\S]*)$/;
const QUOTE_LINE = /^ *>(?!>>) (.*)$/;
const SUB = /^ *-#[ \t]+(.+)$/;
const ITEM = /^( *)([*-]|\d{1,9}\.)[ \t]+(\S.*)$/;

interface Item { indent: number; ordered: boolean; start: number; text: string }

/** A run of list lines as lists inside lists, by how far each is indented. */
function listOf(items: Item[]): MdBlock {
  const first = items[0]!;
  const root: Extract<MdBlock, { k: "list" }> = { k: "list", ordered: first.ordered, start: first.start, items: [] };
  const stack: Array<{ indent: number; list: Extract<MdBlock, { k: "list" }> }> = [{ indent: first.indent, list: root }];
  for (const item of items) {
    while (stack.length > 1 && item.indent < stack.at(-1)!.indent) stack.pop();
    const top = stack.at(-1)!;
    const last = top.list.items.at(-1);
    if (item.indent > top.indent && last && stack.length < MAX_LIST_DEPTH) {
      const sub: Extract<MdBlock, { k: "list" }> = { k: "list", ordered: item.ordered, start: item.start, items: [] };
      last.push(sub);
      stack.push({ indent: item.indent, list: sub });
    }
    stack.at(-1)!.list.items.push([{ k: "p", c: parseInline(item.text) }]);
  }
  return root;
}

/** The blocks of words between code blocks, line by line. A quote holds no quote, as in Discord. */
function blocksOf(text: string, inQuote: boolean, out: MdBlock[]) {
  const lines = text.split("\n");
  let words: string[] = [];
  const flush = () => {
    if (!words.length) return;
    out.push({ k: "p", c: parseInline(words.join("\n")) });
    words = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let m: RegExpExecArray | null;
    if (!inQuote && (m = QUOTE_ALL.exec(line))) {
      flush();
      const quote: MdBlock[] = [];
      blocksOf([m[1]!, ...lines.slice(i + 1)].join("\n"), true, quote);
      out.push({ k: "quote", c: quote });
      return;
    }
    if (!inQuote && QUOTE_LINE.test(line)) {
      flush();
      const held: string[] = [];
      while (i < lines.length && (m = QUOTE_LINE.exec(lines[i]!))) { held.push(m[1]!); i++; }
      i--;
      const quote: MdBlock[] = [];
      blocksOf(held.join("\n"), true, quote);
      out.push({ k: "quote", c: quote });
      continue;
    }
    const heading = headingOf(line);
    if (heading) { flush(); out.push({ k: "h", level: heading.level, c: parseInline(heading.words) }); continue; }
    if ((m = SUB.exec(line))) { flush(); out.push({ k: "sub", c: parseInline(m[1]!) }); continue; }
    if (ITEM.test(line)) {
      flush();
      const items: Item[] = [];
      while (i < lines.length && (m = ITEM.exec(lines[i]!))) {
        const ordered = /\d/.test(m[2]![0]!);
        items.push({ indent: m[1]!.length, ordered, start: ordered ? Math.min(Number.parseInt(m[2]!, 10), 999_999_999) : 1, text: m[3]! });
        i++;
      }
      i--;
      out.push(listOf(items));
      continue;
    }
    words.push(line);
  }
  flush();
}

/** A message's (an embed's, a field's, a layout text's) markdown as blocks. */
export function parseMarkdown(source: string): MdBlock[] {
  const text = source.replace(/\r\n?/g, "\n").slice(0, MAX_SOURCE);
  const out: MdBlock[] = [];
  const pieces = fences(text);
  pieces.forEach((piece, index) => {
    if (piece.code) { out.push({ k: "pre", lang: piece.lang, v: piece.v }); return; }
    let words = piece.v;
    // A code block is a block: the line break just before it and just after it end the lines around it.
    if (index > 0 && words.startsWith("\n")) words = words.slice(1);
    if (index < pieces.length - 1 && words.endsWith("\n")) words = words.slice(0, -1);
    if (words) blocksOf(words, false, out);
  });
  return out;
}

/**
 * Kit 4: a page's Text or Table cell with `format="markdown"` (spec 7), read as a message's words are, with `</name>`
 * a command too (`bareCommands`). Reading is synchronous, so the switch is never seen by another read.
 */
export function parsePageMarkdown(source: string): MdBlock[] {
  bareCommands = true;
  try { return parseMarkdown(source); } finally { bareCommands = false; }
}

/**
 * Some blocks as one line of marks (a Table cell's one line): a heading's, a list item's, a quote's and small text's
 * words joined by spaces, a code block as code.
 */
export function flatInline(blocks: readonly MdBlock[]): MdInline[] {
  const out: MdInline[] = [];
  const add = (nodes: readonly MdInline[]) => {
    if (!nodes.length) return;
    if (out.length) out.push({ k: "text", v: " " });
    for (const node of nodes) out.push(node.k === "text" ? { k: "text", v: node.v.replace(/\s*\n\s*/g, " ") } : node);
  };
  const walk = (list: readonly MdBlock[]) => {
    for (const block of list) {
      if (block.k === "p" || block.k === "h" || block.k === "sub") add(block.c);
      else if (block.k === "quote") walk(block.c);
      else if (block.k === "list") for (const item of block.items) walk(item);
      else add([{ k: "code", v: block.v.replace(/\s*\n\s*/g, " ") }]);
    }
  };
  walk(blocks);
  return out;
}

/** The plain words of some marks: what a screen reader or a tip says for them. */
export function plainText(nodes: readonly MdInline[]): string {
  return nodes.map(node => {
    switch (node.k) {
      case "text": case "code": return node.v;
      case "b": case "i": case "u": case "s": case "spoiler": case "link": return plainText(node.c);
      case "emoji": return `:${node.name}:`;
      case "command": return `/${node.name}`;
      default: return "";
    }
  }).join("");
}
