/** A small highlighter for the bot's TypeScript and JSON: enough to read code comfortably, no dependency. */

export type Token = { text: string; kind: "k" | "s" | "c" | "n" | "f" | null };

const KEYWORDS = new Set("async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield as type interface".split(" "));
const PATTERN = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)(?=\s*\()|([A-Za-z_$][\w$]*)/g;

export function highlight(code: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  for (const match of code.matchAll(PATTERN)) {
    const index = match.index ?? 0;
    if (index > last) tokens.push({ text: code.slice(last, index), kind: null });
    const [text, comment, string, number, call, word] = match;
    const kind = comment ? "c" : string ? "s" : number ? "n" : call ? (KEYWORDS.has(call) ? "k" : "f") : word && KEYWORDS.has(word) ? "k" : null;
    tokens.push({ text, kind });
    last = index + text.length;
  }
  if (last < code.length) tokens.push({ text: code.slice(last), kind: null });
  return tokens;
}

/** Tokens split into lines, for line numbers. */
export function highlightLines(code: string): Token[][] {
  const lines: Token[][] = [[]];
  for (const token of highlight(code)) {
    const parts = token.text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (part) lines[lines.length - 1].push({ text: part, kind: token.kind });
    });
  }
  return lines;
}
