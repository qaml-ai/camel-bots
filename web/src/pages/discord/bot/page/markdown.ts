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

const ID = String.raw`\d{17,20}`;
const sticky = (source: string, flags = "") => new RegExp(source, `y${flags}`);

const R = {
  escape: sticky(String.raw`\\([^0-9A-Za-z\s])`),
  user: sticky(String.raw`<@!?(${ID})>`),
  role: sticky(String.raw`<@&(${ID})>`),
  channel: sticky(String.raw`<#(${ID})>`),
  command: sticky(String.raw`<\/([-_\p{L}\p{N}][-_ \p{L}\p{N}]{0,95}):(${ID})>`, "u"),
  emoji: sticky(String.raw`<(a?):([A-Za-z0-9_]{2,32}):(${ID})>`),
  time: sticky(String.raw`<t:(-?\d{1,13})(?::([tTdDfFR]))?>`),
  autolink: sticky(String.raw`<(https?:\/\/[^\s>]+)>`),
  url: sticky(String.raw`https?:\/\/[^\s<]+[^<.,:;"')\]\s]`),
  // simple-markdown's link: [words](address "title"), the address in <> or not.
  link: sticky(String.raw`\[((?:\[[^\]]*\]|[^\[\]]|\](?=[^\[]*\]))*)\]\(\s*<?((?:\([^)]*\)|[^\s\\]|\\.)*?)>?(?:\s+['"][\s\S]*?['"])?\s*\)`),
  everyone: sticky("@everyone"),
  here: sticky("@here"),
  code: sticky(String.raw`(\`+)([\s\S]*?[^\`])\1(?!\`)`),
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

/** Where an inline rule can start: everything else is words. */
const STARTS = new Set(["\\", "<", "h", "[", "@", "`", "|", "*", "_", "~"]);

/**
 * One line's (or a paragraph's) marks: bold, italics, underline, strike, spoilers, code, links, mentions, emoji and
 * times. `inLink`: inside a masked link's words, which hold no link of their own.
 */
export function parseInline(text: string, inLink = false, depth = 0): MdInline[] {
  const out: MdInline[] = [];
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
      if ((m = match(R.emoji, text, at))) { push({ k: "emoji", animated: m[1] === "a", name: m[2]!, id: m[3]! }); at += m[0].length; continue; }
      if ((m = match(R.time, text, at))) {
        const ms = timeOf(m[1]!);
        if (ms !== null) { push({ k: "time", at: ms, style: (m[2] ?? "f") as MdTimeStyle }); at += m[0].length; continue; }
      }
      if (!inLink && (m = match(R.autolink, text, at))) { push({ k: "link", url: m[1]!, c: [{ k: "text", v: m[1]! }] }); at += m[0].length; continue; }
    }
    if (char === "h" && !inLink && (m = match(R.url, text, at))) { push({ k: "link", url: m[0], c: [{ k: "text", v: m[0] }] }); at += m[0].length; continue; }
    if (char === "[" && !inLink && (m = match(R.link, text, at)) && isWebAddress(m[2]!) && m[1]!.trim()) {
      push({ k: "link", url: m[2]!, c: depth >= MAX_DEPTH ? [{ k: "text", v: m[1]! }] : parseInline(m[1]!, true, depth + 1) });
      at += m[0].length;
      continue;
    }
    if (char === "@") {
      if ((m = match(R.everyone, text, at))) { push({ k: "everyone" }); at += m[0].length; continue; }
      if ((m = match(R.here, text, at))) { push({ k: "here" }); at += m[0].length; continue; }
    }
    if (char === "`" && (m = match(R.code, text, at))) {
      // One space just inside the backticks is padding (`` `` ` `` `` shows a backtick), as simple-markdown has it.
      push({ k: "code", v: m[2]!.replace(/^ (?= *`)|(` *) $/g, "$1") });
      at += m[0].length;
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

const FENCE = sticky(String.raw`\`\`\`(?:([a-z0-9_+\-.#]+?)\n)?\n*([^\n][\s\S]*?)\n*\`\`\``, "i");

/** The source in pieces: code blocks (anywhere, as in Discord), and the words between them. */
function fences(text: string): Array<{ code: false; v: string } | { code: true; lang: string; v: string }> {
  const out: Array<{ code: false; v: string } | { code: true; lang: string; v: string }> = [];
  let from = 0;
  for (let at = text.indexOf("```"); at !== -1; at = text.indexOf("```", at + 1)) {
    if (at < from || (at > 0 && text[at - 1] === "\\")) continue;
    const m = match(FENCE, text, at);
    if (!m) continue;
    out.push({ code: false, v: text.slice(from, at) });
    out.push({ code: true, lang: m[1] ?? "", v: m[2]! });
    from = at + m[0].length;
    at = from - 1;
  }
  out.push({ code: false, v: text.slice(from) });
  return out;
}

const QUOTE_ALL = /^ *>>> ([\s\S]*)$/;
const QUOTE_LINE = /^ *>(?!>>) (.*)$/;
const HEADING = /^ *(#{1,3})[ \t]+(?!#)(.+?)[ \t]*#*[ \t]*$/;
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
    if ((m = HEADING.exec(line))) { flush(); out.push({ k: "h", level: m[1]!.length as 1 | 2 | 3, c: parseInline(m[2]!) }); continue; }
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
