/**
 * Where in the bot's own files an error happened. A version's script is its files bundled with whitespace stripped
 * (Builds.bundleMapped), so V8's stack lines say `at handler (bot.js:LINE:COL)`: a place in that script, which has a few
 * hundred lines of up to tens of thousands of characters each and is never shown to anyone. esbuild's source map of the
 * script (bot_versions.source_map) gives each place's file and line, and the host rewrites the places with it before
 * anything keeps or shows the text: an event's error and its logs (runEvent), a load's error (loadScript). The map is
 * ours: it never goes into the sandbox. Text from a version without one (made before maps were kept) stays as it is.
 */

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DIGITS = new Int8Array(128).fill(-1);
for (const [index, char] of [...BASE64].entries()) DIGITS[char.charCodeAt(0)] = index;

/**
 * The line V8 gives the script's first: prelude.js runs it as `new Function("console", script + ...)`, which V8 compiles
 * as "function anonymous(console\n) {\n" and then the script, and counts lines from the start of that.
 */
export const SCRIPT_FIRST_LINE = 3;

/** A file as esbuild names it in the map: the bot's files are in its "bot" namespace (build.ts), as `bot:/lib/x.ts`. */
const fileOf = (source: string) => source.replace(/^bot:/, "").replace(/^\/+/, "");

/**
 * Each segment of a source map's `mappings`, in order, 0-based: its line and column in the script, and the source file
 * and line it comes from (-1 for a segment that comes from none).
 */
function eachSegment(mappings: string, visit: (line: number, column: number, source: number, sourceLine: number) => void): void {
  let line = 0, column = 0, source = 0, sourceLine = 0, count = 0;
  const fields = [0, 0, 0, 0];
  const end = () => {
    if (!count) return;
    column += fields[0]!;
    if (count >= 4) { source += fields[1]!; sourceLine += fields[2]!; visit(line, column, source, sourceLine); }
    else visit(line, column, -1, -1);
    count = 0;
  };
  for (let at = 0; at < mappings.length;) {
    const code = mappings.charCodeAt(at);
    if (code === 59 /* ; */) { end(); line++; column = 0; at++; continue; }
    if (code === 44 /* , */) { end(); at++; continue; }
    // One base64 VLQ: 5 bits a digit, the lowest digit first, its sixth bit saying another follows; then the sign bit.
    let value = 0, scale = 1, digit: number;
    do {
      const char = mappings.charCodeAt(at++);
      digit = char < 128 ? DIGITS[char]! : -1;
      if (digit < 0) throw new Error("Invalid source map");
      value += (digit & 31) * scale;
      scale *= 32;
    } while (digit & 32);
    if (count < 4) fields[count] = value % 2 ? -(value - 1) / 2 : value / 2;
    count++;
  }
  end();
}

/** One number as a base64 VLQ (eachSegment reads them). */
function vlq(value: number): string {
  let rest = value < 0 ? -value * 2 + 1 : value * 2, out = "";
  do {
    const digit = rest % 32;
    rest = Math.floor(rest / 32);
    out += BASE64[rest ? digit + 32 : digit];
  } while (rest);
  return out;
}

/**
 * esbuild's source map of a script, as kept: only where the file or the line changes along each line of the script,
 * which is all an error is told (BundleMap reads the same either way), with the bot's paths as its files. No names, and
 * no columns in the files (each is 0). The all-in-one template's comes to about a seventh of esbuild's.
 */
export function leanSourceMap(json: string): string {
  const map = JSON.parse(json) as { version?: unknown; sources?: unknown; mappings?: unknown };
  if (map?.version !== 3 || !Array.isArray(map.sources) || typeof map.mappings !== "string") throw new Error("Invalid source map");
  const lines: string[] = [];
  let row: string[] = [], line = 0, column = 0, lastSource = 0, lastSourceLine = 0, runSource = NaN, runLine = NaN;
  eachSegment(map.mappings, (at, atColumn, source, sourceLine) => {
    for (; line < at; line++) { lines.push(row.join(",")); row = []; column = 0; runSource = runLine = NaN; }
    if (source === runSource && sourceLine === runLine) return;
    runSource = source;
    runLine = sourceLine;
    if (source < 0) row.push(vlq(atColumn - column));
    else {
      row.push(`${vlq(atColumn - column)}${vlq(source - lastSource)}${vlq(sourceLine - lastSourceLine)}A`);
      lastSource = source;
      lastSourceLine = sourceLine;
    }
    column = atColumn;
  });
  lines.push(row.join(","));
  return JSON.stringify({ version: 3, sources: map.sources.map(source => typeof source === "string" ? fileOf(source) : ""), names: [], mappings: lines.join(";") });
}

/** A source map, read for file and line: per line of the script, where each run of one source line starts. */
export class BundleMap {
  private readonly sources: string[];
  /** Per line of the script: [column, source, source line] for each place where the source line changes. */
  private readonly lines: Int32Array[];

  private constructor(sources: string[], lines: Int32Array[]) {
    this.sources = sources;
    this.lines = lines;
  }

  /** A source map's JSON (version 3, as esbuild writes it), or null when it isn't one. */
  static parse(json: string): BundleMap | null {
    let map: { version?: unknown; sources?: unknown; mappings?: unknown };
    try { map = JSON.parse(json); } catch { return null; }
    if (map?.version !== 3 || !Array.isArray(map.sources) || typeof map.mappings !== "string") return null;
    const sources = map.sources.map(source => typeof source === "string" ? fileOf(source) : "");
    const runs: number[][] = [];
    try {
      eachSegment(map.mappings, (line, column, source, sourceLine) => {
        const own = runs[line] ??= [];
        // Only where the file or line changes: file and line are all an error is told.
        if (own.length && own[own.length - 2] === source && own[own.length - 1] === sourceLine) return;
        own.push(column, source, sourceLine);
      });
    } catch { return null; }
    return new BundleMap(sources, Array.from(runs, own => Int32Array.from(own ?? [])));
  }

  /** The bot's file and line (1-based) at a place in the script (its line and column, 1-based as V8 counts), or null. */
  at(line: number, column: number): { file: string; line: number } | null {
    const runs = this.lines[line - 1];
    if (!runs?.length) return null;
    // The last run that starts at or before the place.
    let low = 0, high = runs.length / 3 - 1, found = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (runs[middle * 3]! <= column - 1) { found = middle; low = middle + 1; }
      else high = middle - 1;
    }
    if (found < 0) return null;
    const file = this.sources[runs[found * 3 + 1]!];
    return file ? { file, line: runs[found * 3 + 2]! + 1 } : null;
  }
}

/**
 * A place in the script as the sandbox writes it in a stack line: `(bot.js:LINE:COL)`, or `at bot.js:LINE:COL` for a
 * function without a name. A number that runs into a cut ("bot.js:3:61…") is not one.
 */
const PLACE = /(\(|\bat (?:async )?)bot\.js:(\d+):(\d+)(?=[),\s]|$)/g;
const parsed = new WeakMap<object, { map: BundleMap; scriptLines?: string[] } | null>();

/**
 * Convert a 1-based UTF-8 byte column (as QuickJS-NG reports in `Error.stack`) to a 1-based UTF-16 code-unit column
 * (as esbuild's source maps use). Identity on ASCII-only lines.
 */
function utf8ColToUtf16(lineText: string, utf8Col: number): number {
  const targetBytes = utf8Col - 1;
  if (targetBytes <= 0) return 1;
  let bytes = 0;
  let i = 0;
  while (i < lineText.length && bytes < targetBytes) {
    const cp = lineText.codePointAt(i)!;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    i += cp > 0xffff ? 2 : 1;
  }
  return i + 1;
}

/**
 * `text` with each place in the script (`bot.js:LINE:COL`) said as the bot's file and line (`lib/moderation/raid.ts:377`),
 * by `version`'s source map; the function names and everything else as they are. A place the map has no file for, and
 * all of the text of a version without a map, stay as they are. The map is read once per version object.
 */
export function mapStack(text: string, version: { readonly sourceMap?: string; readonly script?: string }): string {
  if (!version.sourceMap || !text.includes("bot.js:")) return text;
  let entry = parsed.get(version);
  if (entry === undefined) {
    const map = BundleMap.parse(version.sourceMap);
    entry = map ? { map, ...(version.script !== undefined ? { scriptLines: version.script.split("\n") } : {}) } : null;
    parsed.set(version, entry);
  }
  if (!entry) return text;
  const { map, scriptLines } = entry;
  return text.replace(PLACE, (place, before: string, line: string, column: string) => {
    const scriptLine = Number(line) - SCRIPT_FIRST_LINE + 1;
    const rawCol = Number(column);
    const lineText = scriptLines?.[scriptLine - 1];
    const utf16Col = lineText !== undefined ? utf8ColToUtf16(lineText, rawCol) : rawCol;
    const at = map.at(scriptLine, utf16Col);
    return at ? `${before}${at.file}:${at.line}` : place;
  });
}
