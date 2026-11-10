import { PAGE_LIMITS, isPageNode, resolvePath, resolveValue, type PageNode, type PageTree, type PageValue } from "@shared/pages";
import type { BotFile, CheckResult } from "@/api";
import type { BotPageSummary, PageError } from "@/api/pages";
import { keyPath } from "../bot/page/format";
import { describeValue } from "../bot/page/host";

/**
 * The preview window's Dashboard side, the parts that are only rules: which side a bot's window opens on, which pages
 * changed since the owner looked, what the side shows (the pages, the start card, "can't show"), and the things to fix
 * with the words they are said in. The components (dashboard-panel.tsx, test-panel.tsx) draw what these decide.
 */

/** The app's translation: `t("…{name}…", { name })`. Named `t` where it is called, so check:i18n sees the words. */
export type Translate = (source: string, values?: Record<string, string | number>) => string;

// ── What this browser remembers, per bot ────────────────────────────────────────────────────────────────────────────

export type Side = "channel" | "dashboard";
type Store = Pick<Storage, "getItem" | "setItem">;

const SIDE_KEY = "camel-bots:preview-side";
const SEEN_KEY = "camel-bots:dashboard-seen";

/** This browser's storage; null where it is off (private windows, blocked site data). */
function storage(): Store | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readMap(key: string, store: Store | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(key) ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeMap(key: string, map: Record<string, unknown>, store: Store | null) {
  try {
    store?.setItem(key, JSON.stringify(map));
  } catch { /* Storage can be full or off: the choice then lasts as long as the window. */ }
}

/** The side a bot's preview window opens on: the one picked last in this browser, else its channel. */
export function sideOf(bot: string, store: Store | null = storage()): Side {
  return readMap(SIDE_KEY, store)[bot] === "dashboard" ? "dashboard" : "channel";
}

export function keepSide(bot: string, side: Side, store: Store | null = storage()) {
  const map = readMap(SIDE_KEY, store);
  if (side === "dashboard") map[bot] = side;
  else delete map[bot];
  writeMap(SIDE_KEY, map, store);
}

/** Each page's change id when the owner last had the dashboard open; null when they never have in this browser. */
export function seenOf(bot: string, store: Store | null = storage()): Record<string, string> | null {
  const kept = readMap(SEEN_KEY, store)[bot];
  if (typeof kept !== "object" || kept === null || Array.isArray(kept)) return null;
  return Object.fromEntries(Object.entries(kept).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export function keepSeen(bot: string, pages: readonly PageChange[], store: Store | null = storage()) {
  writeMap(SEEN_KEY, { ...readMap(SEEN_KEY, store), [bot]: Object.fromEntries(pages.map((page) => [page.id, page.change])) }, store);
}

// ── Unseen changes ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface PageChange { id: string; change: string }

/**
 * The pages that changed since the owner last looked, in the list's order: new ones, and ones whose change id moved.
 * A page that went away is not a change to look at. Nothing kept yet (`seen` null) means they never opened the
 * dashboard in this browser, so every page of it is new to them.
 */
export function changedPages(seen: Record<string, string> | null, now: readonly PageChange[]): string[] {
  const kept = seen ?? {};
  return now.filter((page) => kept[page.id] !== page.change).map((page) => page.id);
}

/**
 * Where a bot's pages stand, to keep and to compare: each page's change id, which is the hash of its own file as the
 * list of pages gives it (so a change in the bot's other code alone is not one). The Settings page every bot gets
 * without writing one is left out: nobody made it, so it is never news.
 *
 * Null when a page comes without its hash: a node from before the list had it answered (the minutes of a deploy).
 * There is nothing to compare then, so nothing is kept and nothing is said to have changed. No page is read to find out.
 */
export function pageChanges(pages: readonly BotPageSummary[]): PageChange[] | null {
  const out: PageChange[] = [];
  for (const page of pages) {
    if (page.generated) continue;
    if (!page.sourceHash) return null;
    out.push({ id: page.id, change: page.sourceHash });
  }
  return out;
}

// ── What the side shows ─────────────────────────────────────────────────────────────────────────────────────────────

/** A page file of a bot, as its file list names it. */
const PAGE_FILE = /^ui\/[a-z][a-z0-9-]{0,31}\.tsx$/;
export const hasPageFile = (files: readonly Pick<BotFile, "path">[]): boolean => files.some((file) => PAGE_FILE.test(file.path));

/** A list of one page, the Settings page a bot with no page file is given. The list says so itself (`generated`). */
export const onlyGenerated = (pages: readonly BotPageSummary[] | undefined): boolean => pages?.length === 1 && pages[0]!.generated === true;

/**
 * A bot whose dashboard has no pages of its own yet. The list is never empty (a bot without a page file gets the
 * generated Settings page), so it is told by the files: none under `ui/`. The file list is the saved code and the
 * pages are the draft's, which can be ahead of it, so the draft has to agree: one page, the generated one.
 */
export function startsEmpty(files: readonly Pick<BotFile, "path">[] | undefined, pages: readonly BotPageSummary[]): boolean {
  return !!files && !hasPageFile(files) && onlyGenerated(pages);
}

export type Shows =
  | { kind: "loading" }
  /** The draft has a problem, so none of its pages can be drawn. `details`: the problem, as it was reported. */
  | { kind: "broken"; details: string[] }
  | { kind: "failed" }
  | { kind: "pages"; start: boolean };

/** The check's problems, one line each: "bot.ts, line 12. Unexpected token". */
export function problemLines(check: Pick<CheckResult, "problems">, t: Translate): string[] {
  return check.problems.map((problem) =>
    problem.file && problem.line !== undefined ? t("{file}, line {line}. {message}", { file: problem.file, line: problem.line, message: problem.message })
      : problem.file ? t("{file}. {message}", { file: problem.file, message: problem.message })
        : problem.message);
}

/**
 * What the Dashboard side shows. The preview answers 400 while the draft has a problem: that is "can't show". The
 * check gives the problem's words when it has them, but it reads the saved code, which can be fine while the draft is
 * not (and the other way round), so it never decides. Without the check's words there are no details and the card's
 * own words stand: the server's sentence is never shown. While camel-builder is working a draft is often broken for a
 * moment: the last pages that loaded stay up (or the loading state), and "can't show" waits until it is done.
 */
export function dashboardShows(input: {
  working: boolean;
  check: Pick<CheckResult, "ok" | "problems"> | undefined;
  pages: { data: readonly BotPageSummary[] | undefined; error: PageError | null };
  view: { error: PageError | null };
  files: readonly Pick<BotFile, "path">[] | undefined;
}, t: Translate): Shows {
  const { working, check, pages, view, files } = input;
  const refused = [pages.error, view.error].find((error) => error?.status === 400) ?? null;
  if (refused && !working) return { kind: "broken", details: check && !check.ok ? problemLines(check, t) : [] };
  if (pages.data) return { kind: "pages", start: startsEmpty(files, pages.data) };
  if (pages.error && !refused) return { kind: "failed" };
  return { kind: "loading" };
}

// ── Things to fix ───────────────────────────────────────────────────────────────────────────────────────────────────

export type Fix =
  /** A value a page shows that the bot's data does not have: `label`, the name it is shown under. */
  | { kind: "field"; page: string; label: string }
  /** A table column no row has a value for. */
  | { kind: "column"; page: string; label: string }
  /**
   * A warning from the checker about a page's file. `text` is the warning word for word, for camel-builder alone: the
   * owner reads fixWords. `page`: that page's name, null when the draft has no page for the file.
   */
  | { kind: "note"; page: string | null; text: string };

const literal = (value: unknown): string | null => {
  const lit = typeof value === "object" && value !== null && "lit" in value ? (value as { lit: unknown }).lit : undefined;
  return typeof lit === "string" && lit.trim() ? lit.trim() : null;
};

/** The values a node itself shows: its props (not what it lists, nor a call's arguments) and its text. */
function shownValues(node: PageNode): PageValue[] {
  const out: PageValue[] = [];
  for (const [name, prop] of Object.entries(node.p ?? {})) if (!("args" in prop) && name !== "of") out.push(prop);
  for (const child of node.c ?? []) if (!isPageNode(child)) out.push(child);
  return out;
}

function eachNode(node: PageNode, visit: (node: PageNode) => void) {
  visit(node);
  for (const child of node.c ?? []) if (isPageNode(child)) eachNode(child, visit);
  if (node.row) eachNode(node.row, visit);
}

/** A reported path's own name: `bot.data("week").best` is "best", `row.title` "title", `bot.data("top")` "top". */
function pathName(path: string): string {
  const trimmed = path.replace(/(\[\d+\])+$/, "");
  const whole = /^bot\.data\("([^"]*)"\)$/.exec(trimmed);
  if (whole) return whole[1]!;
  return /\.([^.[\]]+)$/.exec(trimmed)?.[1] ?? trimmed;
}

/**
 * The name the owner sees a missing value under: the label (or title) of the part of the page that shows it, as
 * written in the page; else the field's own name. `path` is what the page reported (`bot.data("week").best`).
 */
export function fieldLabel(tree: PageTree, path: string): string {
  let found: string | null = null;
  eachNode(tree.root, (node) => {
    if (found !== null || !shownValues(node).some((value) => describeValue(value, tree) === path)) return;
    found = literal(node.p?.label) ?? literal(node.p?.title);
  });
  return found ?? pathName(path);
}

/**
 * The columns of a page's tables that are empty in every row shown: a column the bot's data has no field for. A table
 * with no rows says nothing either way. `data`: the answers so far, by `tree.data` index.
 */
export function emptyColumns(tree: PageTree, data: ReadonlyMap<number, unknown>): string[] {
  const results: unknown[] = [];
  for (const [index, value] of data) results[index] = value;
  const out: string[] = [];
  eachNode(tree.root, (node) => {
    const of = node.p?.of, columns = node.p?.columns;
    if (node.t !== "Table" || !of || !("data" in of) || !data.has(of.data) || !columns || !("lit" in columns) || !Array.isArray(columns.lit)) return;
    const all = resolveValue(of, { data: results });
    const limit = node.p?.limit && "lit" in node.p.limit && typeof node.p.limit.lit === "number" && Number.isFinite(node.p.limit.lit) ? Math.floor(node.p.limit.lit) : PAGE_LIMITS.rowsDefault;
    const rows = Array.isArray(all) ? all.slice(0, Math.min(PAGE_LIMITS.rows, Math.max(1, limit))) : [];
    if (!rows.length) return;
    for (const entry of columns.lit) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const column = entry as Record<string, unknown>;
      const key = column["key"], named = column["label"];
      if (typeof key !== "string") continue;
      const path = keyPath(key);
      if (!rows.every((row) => resolvePath(row, path) === undefined)) continue;
      const label = typeof named === "string" && named.trim() ? named.trim() : key;
      if (!out.includes(label)) out.push(label);
    }
  });
  return out;
}

/** The page file a checker's warning starts with: "ui/index.tsx: …" is about the page `index`. */
const NOTE_FILE = /^ui\/([a-z][a-z0-9-]{0,31})\.tsx\b/;

/**
 * One list of things to fix, each once: the pages' own (in the order given), then the checker's warnings about a
 * page's file. `pages` gives a warning the name of the page whose file it names, as the owner knows it. Any other
 * warning is left out, here and in what is sent to camel-builder: the standing caution on a method members can call
 * ("ui.methods.close: members can call this…") stays for as long as the method does, so it is nothing to fix.
 */
export function fixList(found: readonly Fix[], warnings: readonly string[], pages: readonly Pick<BotPageSummary, "id" | "title">[] = []): Fix[] {
  const out: Fix[] = [];
  const seen = new Set<string>();
  const notes = warnings.flatMap((text): Fix[] => {
    const file = NOTE_FILE.exec(text)?.[1];
    return file ? [{ kind: "note", page: pages.find((page) => page.id === file)?.title ?? null, text }] : [];
  });
  for (const fix of [...found, ...notes]) {
    const key = fix.kind === "note" ? `note\n${fix.text}` : `${fix.kind}\n${fix.page}\n${fix.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(fix);
  }
  return out;
}

/**
 * A thing to fix as its owner reads it: the page it is on, and what is wrong. A checker's warning is one plain
 * sentence that names its page itself (so no page before it). It says "not checked", which is all such a warning
 * means. The warning's own words are for camel-builder (fixAsk).
 */
export function fixWords(fix: Fix, bot: string, t: Translate): { page: string | null; text: string } {
  if (fix.kind === "note") return { page: null, text: fix.page ? t("Part of \"{page}\" hasn't been checked yet.", { page: fix.page }) : t("Part of this dashboard hasn't been checked yet.") };
  return {
    page: t("{page}.", { page: fix.page }),
    text: fix.kind === "column"
      ? t("The \"{column}\" column is empty. {bot} doesn't keep track of it yet.", { column: fix.label, bot })
      : t("\"{field}\" is empty. {bot} doesn't keep track of it yet.", { field: fix.label, bot }),
  };
}

/** The lines the owner reads: each column and field, and one line for a page's warnings however many it has. */
export function fixLines(fixes: readonly Fix[], bot: string, t: Translate): Array<{ page: string | null; text: string }> {
  const out: Array<{ page: string | null; text: string }> = [];
  const noted = new Set<string | null>();
  for (const fix of fixes) {
    if (fix.kind === "note") {
      if (noted.has(fix.page)) continue;
      noted.add(fix.page);
    }
    out.push(fixWords(fix, bot, t));
  }
  return out;
}

/** The line above the page: how many there are, counted as the lines the owner reads (fixLines). */
export function fixCount(count: number, t: Translate): string {
  return count === 1 ? t("1 thing to fix on this dashboard.") : t("{count} things to fix on this dashboard.", { count });
}

/** The most a message the app writes for the person holds, so it always fits what the server takes (8,000 characters). */
const MOST_LINES = 20, MOST_LINE = 300;
const cut = (line: string) => {
  if (line.length <= MOST_LINE) return line;
  const kept = line.slice(0, MOST_LINE - 1);
  // Never half of a character that takes two units.
  return `${/[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
};

/** What the app sends to camel-builder for a bot: said to it by name, as the person would. At most 20 lines, each cut at 300 characters. */
const toBuilder = (bot: string, lines: readonly string[]) => `@${bot} ${lines.flatMap((line) => line.split("\n")).slice(0, MOST_LINES).map(cut).join("\n")}`;

/** "Ask camel-builder to fix", on the things to fix: the list, one a line. Every checker's warning goes as it was written. */
export function fixAsk(bot: string, fixes: readonly Fix[], t: Translate): string {
  return toBuilder(bot, [t("Fix these on {bot}'s dashboard:", { bot }), ...fixes.map((fix) => {
    if (fix.kind === "note") return fix.text;
    const words = fixWords(fix, bot, t);
    return words.page ? `${words.page} ${words.text}` : words.text;
  })]);
}

/** "Ask camel-builder to fix", when the dashboard can't be shown: the problem, as it was reported, or that there is one to find. */
export function brokenAsk(bot: string, details: readonly string[], t: Translate): string {
  if (!details.length) return toBuilder(bot, [t("The dashboard can't be shown. Find what is wrong and fix it.")]);
  return toBuilder(bot, [t("The dashboard can't be shown. Fix this:"), ...details]);
}

/** "Suggest some pages". */
export const suggestAsk = (bot: string, t: Translate): string => toBuilder(bot, [t("Suggest three pages for {bot}'s dashboard.", { bot })]);

/** What "Add a page" and "Something else" start the message box with, for the person to finish (so it ends in a space). */
export const addPageStart = (bot: string, t: Translate): string => t("Add a page to {bot}'s dashboard that ", { bot });
