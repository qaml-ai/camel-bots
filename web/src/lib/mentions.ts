/** @mentions of the user's bots in the message box to camel-builder: "@mochi make it roll two dice". */

export interface Mention {
  /** The bot's name, as the user has it (whatever case was typed). */
  name: string;
  /** Where the "@" is, and just past the name. */
  start: number;
  end: number;
}

/** The mention being typed: from its "@" to the caret, and the names it could become. */
export interface TypedMention {
  query: string;
  start: number;
  end: number;
  matches: string[];
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// An "@" that doesn't continue a word (an email address) or another "@".
const AT = String.raw`(?<![\p{L}\p{N}_@])@`;

/** Every mention of one of these names. Not inside a word, and not the start of a longer one: `@mochi-2` isn't `@mochi`. */
export function findMentions(text: string, names: readonly string[]): Mention[] {
  const known = names.filter((name) => name.length > 0).sort((a, b) => b.length - a.length);
  if (!known.length) return [];
  const pattern = new RegExp(`${AT}(${known.map(escape).join("|")})(?![\\p{L}\\p{N}_-])`, "giu");
  return [...text.matchAll(pattern)].map((match) => ({
    name: known.find((name) => name.toLowerCase() === match[1].toLowerCase()) ?? match[1],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

// Up to Discord's longest name, on one line. Spaces count: a bot on its own app can be "Dicey Bot".
const TYPING = new RegExp(`${AT}([^@\\n]{0,32})$`, "u");

/**
 * The mention being typed at the caret, for suggestions: "@mo" could be mochi. None once it ends in a space (as picking
 * a suggestion leaves it), so a finished mention doesn't open them again, and none when no name starts with it.
 */
export function typingMention(text: string, caret: number, names: readonly string[]): TypedMention | null {
  const match = TYPING.exec(text.slice(0, caret));
  if (!match || /\s$/.test(match[1])) return null;
  const query = match[1].toLowerCase();
  const matches = names.filter((name) => name.toLowerCase().startsWith(query));
  return matches.length ? { query: match[1], start: match.index, end: caret, matches } : null;
}

/**
 * The text after picking a suggestion: the typed mention, and the rest of the word when the caret is inside it
 * (`@mo|chi`), becomes "@name " with the caret after the space. A space already there is used rather than doubled;
 * before a line break, the caret stays at the end of the line.
 */
export function completeMention(text: string, typed: TypedMention, name: string): { text: string; caret: number } {
  const rest = /^[\p{L}\p{N}_-]*/u.exec(text.slice(typed.end))![0];
  const after = text.slice(typed.end + rest.length);
  const mention = `@${name}`;
  const end = typed.start + mention.length;
  if (/^\s/.test(after)) return { text: text.slice(0, typed.start) + mention + after, caret: /^[\r\n]/.test(after) ? end : end + 1 };
  return { text: `${text.slice(0, typed.start)}${mention} ${after}`, caret: end + 1 };
}
