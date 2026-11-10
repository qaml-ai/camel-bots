import type { PageNode, PageTree } from "@shared/pages";
import { describe, expect, it } from "vitest";
import type { PageError } from "@/api/pages";
import {
  type Fix, type Translate, addPageStart, brokenAsk, changedPages, dashboardShows, emptyColumns, fieldLabel, fixAsk, fixCount, fixLines, fixList, fixWords,
  hasPageFile, keepSeen, keepSide, pageChanges, seenOf, sideOf, startsEmpty, suggestAsk,
} from "./dashboard-side";

const t: Translate = (source, values = {}) => source.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? ""));

const store = (start: Record<string, string> = {}) => {
  const kept = new Map(Object.entries(start));
  return { kept, getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
};

const tree = (id: string, children: PageNode["c"], data: string[] = [], sourceHash = `hash-${id}`): PageTree => ({
  v: 1, id, title: { lit: id }, access: "member", refresh: "live", data: data.map((name) => ({ name, args: {} })), methods: [], configKeys: [], sourceHash,
  root: { t: "Page", p: { title: { lit: id } }, c: children },
} as PageTree);
const refused: PageError = { status: 400, code: "invalid_request", message: "Fix the draft before opening its preview" };
const down: PageError = { status: 502, code: "unavailable", message: "Try again" };

describe("what a browser remembers about a bot's preview window", () => {
  it("opens on the channel until the Dashboard side is picked, per bot", () => {
    const kept = store();
    expect(sideOf("b1", kept)).toBe("channel");
    keepSide("b1", "dashboard", kept);
    expect(sideOf("b1", kept)).toBe("dashboard");
    expect(sideOf("b2", kept)).toBe("channel");
    keepSide("b1", "channel", kept);
    expect(sideOf("b1", kept)).toBe("channel");
  });

  it("works with storage off, full or holding something else", () => {
    expect(sideOf("b1", null)).toBe("channel");
    expect(() => keepSide("b1", "dashboard", null)).not.toThrow();
    expect(seenOf("b1", null)).toBeNull();
    const full = { getItem: () => null, setItem: () => { throw new Error("full"); } };
    expect(() => keepSeen("b1", [{ id: "index", change: "a" }], full)).not.toThrow();
    const odd = store({ "camel-bots:preview-side": "not json", "camel-bots:dashboard-seen": JSON.stringify({ b1: ["a"], b2: { index: 4, shop: "s" } }) });
    expect(sideOf("b1", odd)).toBe("channel");
    expect(seenOf("b1", odd)).toBeNull();
    expect(seenOf("b2", odd)).toEqual({ shop: "s" });
  });

  it("keeps what each bot's pages were when the owner last looked", () => {
    const kept = store();
    expect(seenOf("b1", kept)).toBeNull();
    keepSeen("b1", [{ id: "index", change: "a" }, { id: "shop", change: "b" }], kept);
    keepSeen("b2", [], kept);
    expect(seenOf("b1", kept)).toEqual({ index: "a", shop: "b" });
    expect(seenOf("b2", kept)).toEqual({});
  });
});

describe("pages changed since the owner looked", () => {
  it("are new pages and pages whose source moved, never a page that went away", () => {
    const now = [{ id: "index", change: "a2" }, { id: "shop", change: "b" }, { id: "rolls", change: "c" }];
    expect(changedPages({ index: "a", shop: "b", gone: "g" }, now)).toEqual(["index", "rolls"]);
    expect(changedPages({ index: "a2", shop: "b", rolls: "c" }, now)).toEqual([]);
    // Never opened in this browser: every page is new to them. Opened when it had none: the same.
    expect(changedPages(null, now)).toEqual(["index", "shop", "rolls"]);
    expect(changedPages({}, now)).toEqual(["index", "shop", "rolls"]);
    expect(changedPages(null, [])).toEqual([]);
  });

  it("are read off the list of pages (no page is opened for it), never the Settings page a bot gets without writing one", () => {
    const pages = [{ id: "index", title: "Leaderboard", sourceHash: "a" }, { id: "shop", title: "Shop", sourceHash: "b" }];
    expect(pageChanges(pages)).toEqual([{ id: "index", change: "a" }, { id: "shop", change: "b" }]);
    // A new bot's dashboard: nothing on it to have seen, so nothing is unseen.
    const settings = pageChanges([{ id: "index", title: "Settings", sourceHash: "made", generated: true }]);
    expect(settings).toEqual([]);
    expect(changedPages(null, settings!)).toEqual([]);
    expect(pageChanges([])).toEqual([]);
  });

  it("are not told at all while a node from before the list had change ids answers (a deploy runs both for a while)", () => {
    expect(pageChanges([{ id: "index", title: "Leaderboard", sourceHash: "a" }, { id: "shop", title: "Shop" }])).toBeNull();
    expect(pageChanges([{ id: "index", title: "Settings" }])).toBeNull();
  });
});

describe("what the Dashboard side shows", () => {
  const pages = [{ id: "index", title: "Leaderboard" }];
  const none = { data: undefined, error: null };

  it("waits for the pages, then shows them", () => {
    expect(dashboardShows({ working: false, check: undefined, pages: none, view: none, files: undefined }, t)).toEqual({ kind: "loading" });
    expect(dashboardShows({ working: false, check: { ok: true, problems: [] }, pages: { data: pages, error: null }, view: none, files: undefined }, t)).toEqual({ kind: "pages", start: false });
  });

  it("says it can't show a draft the preview refuses, with the check's words when it has them", () => {
    const check = { ok: false, problems: [{ file: "ui/index.tsx", line: 12, message: "Unexpected token" }, { file: "bot.ts", message: "No default export" }, { message: "Too big" }] };
    expect(dashboardShows({ working: false, check, pages: { data: undefined, error: refused }, view: none, files: undefined }, t))
      .toEqual({ kind: "broken", details: ["ui/index.tsx, line 12. Unexpected token", "bot.ts. No default export", "Too big"] });
    // The check reads the saved code, which can be fine while the draft is not: no details then, and the card's own
    // words stand. The server's sentence is never shown.
    expect(dashboardShows({ working: false, check: { ok: true, problems: [] }, pages: { data: pages, error: null }, view: { error: refused }, files: undefined }, t))
      .toEqual({ kind: "broken", details: [] });
    expect(dashboardShows({ working: false, check: undefined, pages: { data: undefined, error: refused }, view: none, files: undefined }, t))
      .toEqual({ kind: "broken", details: [] });
  });

  it("never goes by the check alone, which is about the saved code", () => {
    const check = { ok: false, problems: [{ message: "Old trouble" }] };
    expect(dashboardShows({ working: false, check, pages: none, view: none, files: undefined }, t)).toEqual({ kind: "loading" });
    expect(dashboardShows({ working: false, check, pages: { data: pages, error: null }, view: none, files: undefined }, t)).toEqual({ kind: "pages", start: false });
    expect(dashboardShows({ working: false, check, pages: { data: undefined, error: down }, view: none, files: undefined }, t)).toEqual({ kind: "failed" });
  });

  it("waits for camel-builder to finish before saying a draft is broken", () => {
    expect(dashboardShows({ working: true, check: undefined, pages: { data: pages, error: null }, view: { error: refused }, files: undefined }, t)).toEqual({ kind: "pages", start: false });
    expect(dashboardShows({ working: true, check: undefined, pages: { data: undefined, error: refused }, view: none, files: undefined }, t)).toEqual({ kind: "loading" });
  });

  it("says the pages couldn't load when that is all that went wrong", () => {
    expect(dashboardShows({ working: false, check: { ok: true, problems: [] }, pages: { data: undefined, error: down }, view: none, files: undefined }, t)).toEqual({ kind: "failed" });
  });

  it("starts a bot with no page file on the start card, once its files and its one generated page are here", () => {
    // The list says itself which page is the one made from the bot's settings.
    const only = [{ id: "index", title: "Settings", generated: true }];
    const files = [{ path: "bot.ts" }, { path: "ui/shared/card.tsx" }];
    expect(hasPageFile(files)).toBe(false);
    expect(hasPageFile([{ path: "ui/shop.tsx" }])).toBe(true);
    expect(startsEmpty(files, only)).toBe(true);
    expect(startsEmpty(undefined, only)).toBe(false);
    // The draft is ahead of the saved files: it has a page of its own already.
    expect(startsEmpty(files, [{ id: "index", title: "Home" }])).toBe(false);
    expect(startsEmpty(files, [...only, { id: "shop", title: "Shop" }])).toBe(false);
    expect(startsEmpty([{ path: "ui/index.tsx" }], only)).toBe(false);
    expect(dashboardShows({ working: false, check: { ok: true, problems: [] }, pages: { data: only, error: null }, view: none, files }, t)).toEqual({ kind: "pages", start: true });
  });
});

describe("things to fix", () => {
  const page = tree("rolls", [
    { t: "Stat", p: { label: { lit: "Best streak" }, value: { data: 0, path: ["bestStreak"] } } },
    { t: "Section", p: { title: { lit: "Latest" } }, c: [{ data: 0, path: ["last", "when"] }] },
    { t: "List", p: { of: { data: 1, path: [] } }, row: { t: "Text", c: [{ row: ["title"] }] } },
    { t: "Table", p: { of: { data: 1, path: [] }, columns: { lit: [{ key: "user_id", label: "Player" }, { key: "nat20s", label: "Natural 20s" }, { key: "stats.wins" }] } } },
    { t: "Table", p: { of: { data: 2, path: ["rows"] }, limit: { lit: 1 }, columns: { lit: [{ key: "late", label: "Late" }] } } },
  ], ["week", "top", "more"]);

  it("names a missing value by the label it is shown under, else by its own name", () => {
    expect(fieldLabel(page, 'bot.data("week").bestStreak')).toBe("Best streak");
    expect(fieldLabel(page, 'bot.data("week").last.when')).toBe("Latest");
    expect(fieldLabel(page, "row.title")).toBe("title");
    expect(fieldLabel(page, 'bot.data("week").days[0]')).toBe("days");
    expect(fieldLabel(page, 'bot.data("top")')).toBe("top");
  });

  it("finds the table columns no shown row has a value for", () => {
    const rows = [{ user_id: "1", points: 3 }, { user_id: "2", stats: {} }];
    expect(emptyColumns(page, new Map<number, unknown>([[1, rows]]))).toEqual(["Natural 20s", "stats.wins"]);
    // A value in one row is enough.
    expect(emptyColumns(page, new Map<number, unknown>([[1, [...rows, { nat20s: 0, stats: { wins: null } }]]]))).toEqual([]);
    // No rows, or no answer yet, says nothing.
    expect(emptyColumns(page, new Map<number, unknown>([[1, []]]))).toEqual([]);
    expect(emptyColumns(page, new Map())).toEqual([]);
    // Only the rows the table shows count: its limit is one.
    expect(emptyColumns(page, new Map<number, unknown>([[2, { rows: [{ other: 1 }, { late: 2 }] }]]))).toEqual(["Late"]);
  });

  const fixes: Fix[] = [
    { kind: "column", page: "Leaderboard", label: "Natural 20s" },
    { kind: "field", page: "My rolls", label: "Best streak" },
  ];

  it("lists each once, the pages' own before the checker's", () => {
    expect(fixList([...fixes, fixes[0]!], ["ui/index.tsx: One warning", "ui/index.tsx: One warning", " ", "ui/tickets.tsx: Another"]))
      .toEqual([...fixes, { kind: "note", page: null, text: "ui/index.tsx: One warning" }, { kind: "note", page: null, text: "ui/tickets.tsx: Another" }]);
  });

  it("gives a checker's warning the name of the page whose file it starts with", () => {
    const pages = [{ id: "index", title: "Leaderboard" }, { id: "my-rolls", title: "My rolls" }];
    const warnings = ['ui/index.tsx: "rank" isn\'t a field', "ui/my-rolls.tsx:12: unused", "ui/gone.tsx: old", "bot.ts: other", "ui/shared/card.tsx: helper"];
    expect(fixList([], warnings, pages)).toEqual([
      { kind: "note", page: "Leaderboard", text: 'ui/index.tsx: "rank" isn\'t a field' },
      { kind: "note", page: "My rolls", text: "ui/my-rolls.tsx:12: unused" },
      // A file that is no page of the draft (any more): no page to name. Another file of the bot and a helper under
      // ui/ are no page's file, so they are left out.
      { kind: "note", page: null, text: "ui/gone.tsx: old" },
    ]);
  });

  it("leaves out the standing caution on a method members can call: a bot with nothing else wrong has nothing to fix", () => {
    const caution = "ui.methods.close: members can call this: make sure it checks who is asking";
    expect(fixList([], [caution])).toEqual([]);
    expect(fixList([], [caution], [{ id: "index", title: "Leaderboard" }])).toEqual([]);
    // Beside a real thing to fix, it is still left out, of the list and so of what is sent.
    expect(fixList([fixes[0]!], [caution, "ui/index.tsx:3: unchecked"], [{ id: "index", title: "Leaderboard" }]))
      .toEqual([fixes[0], { kind: "note", page: "Leaderboard", text: "ui/index.tsx:3: unchecked" }]);
    expect(fixAsk("mochi", fixList([], [caution]), t)).toBe("@mochi Fix these on mochi's dashboard:");
  });

  it("says them in the board's words", () => {
    expect(fixWords(fixes[0]!, "mochi", t)).toEqual({ page: "Leaderboard.", text: 'The "Natural 20s" column is empty. mochi doesn\'t keep track of it yet.' });
    expect(fixWords(fixes[1]!, "mochi", t)).toEqual({ page: "My rolls.", text: '"Best streak" is empty. mochi doesn\'t keep track of it yet.' });
    // The checker's warning is never shown: the owner reads one plain sentence, with the page's name when it has one.
    expect(fixWords({ kind: "note", page: "Leaderboard", text: 'ui/index.tsx: "rank" isn\'t a field' }, "mochi", t)).toEqual({ page: null, text: 'Part of "Leaderboard" hasn\'t been checked yet.' });
    expect(fixWords({ kind: "note", page: null, text: "ui/gone.tsx: old" }, "mochi", t)).toEqual({ page: null, text: "Part of this dashboard hasn't been checked yet." });
    expect(fixCount(1, t)).toBe("1 thing to fix on this dashboard.");
    expect(fixCount(2, t)).toBe("2 things to fix on this dashboard.");
  });

  it("gives the owner one line a page, however many warnings the page has, and counts those lines", () => {
    const pages = [{ id: "index", title: "Leaderboard" }, { id: "my-rolls", title: "My rolls" }];
    const all = fixList(fixes, ['ui/index.tsx:4: "rank" isn\'t checked', "ui/index.tsx:9: \"streak\" isn't checked", "ui/my-rolls.tsx:12: unchecked", "ui/gone.tsx: old", "ui/older.tsx: old"], pages);
    // Every warning is kept, for camel-builder.
    expect(all).toHaveLength(7);
    const lines = fixLines(all, "mochi", t);
    expect(lines).toEqual([
      { page: "Leaderboard.", text: 'The "Natural 20s" column is empty. mochi doesn\'t keep track of it yet.' },
      { page: "My rolls.", text: '"Best streak" is empty. mochi doesn\'t keep track of it yet.' },
      { page: null, text: 'Part of "Leaderboard" hasn\'t been checked yet.' },
      { page: null, text: 'Part of "My rolls" hasn\'t been checked yet.' },
      // Two files that are no page of the draft: one line for the dashboard.
      { page: null, text: "Part of this dashboard hasn't been checked yet." },
    ]);
    expect(fixCount(lines.length, t)).toBe("5 things to fix on this dashboard.");
    // One page with two warnings and nothing else: one thing to fix.
    const one = fixLines(fixList([], ["ui/index.tsx:4: a", "ui/index.tsx:9: b"], pages), "mochi", t);
    expect(one).toEqual([{ page: null, text: 'Part of "Leaderboard" hasn\'t been checked yet.' }]);
    expect(fixCount(one.length, t)).toBe("1 thing to fix on this dashboard.");
  });
});

describe("what the buttons say to camel-builder", () => {
  it("names the bot, as a person would, and puts one thing on a line", () => {
    // A column or a field in the words the owner reads. Every warning of the checker's word for word, each on its own
    // line, two of one page's included: camel-builder is who they were written for.
    expect(fixAsk("mochi", [{ kind: "column", page: "Leaderboard", label: "Natural 20s" }, { kind: "note", page: "Shop", text: "ui/shop.tsx:3: A warning" }, { kind: "note", page: "Shop", text: "ui/shop.tsx:8: A second" }, { kind: "note", page: null, text: "ui/gone.tsx: old" }], t))
      .toBe('@mochi Fix these on mochi\'s dashboard:\nLeaderboard. The "Natural 20s" column is empty. mochi doesn\'t keep track of it yet.\nui/shop.tsx:3: A warning\nui/shop.tsx:8: A second\nui/gone.tsx: old');
    expect(brokenAsk("mochi", ["bot.ts, line 3. Unexpected token"], t)).toBe("@mochi The dashboard can't be shown. Fix this:\nbot.ts, line 3. Unexpected token");
    expect(suggestAsk("penny", t)).toBe("@penny Suggest three pages for penny's dashboard.");
    // Nothing reported: camel-builder is asked to find it.
    expect(brokenAsk("mochi", [], t)).toBe("@mochi The dashboard can't be shown. Find what is wrong and fix it.");
    expect(addPageStart("penny", t)).toBe("Add a page to penny's dashboard that ");
  });

  it("keeps a message short enough to send: 20 lines at most, each cut at 300 characters", () => {
    const long = "x".repeat(400);
    const sent = brokenAsk("mochi", Array.from({ length: 30 }, (_, at) => `${at} ${long}`), t);
    const lines = sent.split("\n");
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe("@mochi The dashboard can't be shown. Fix this:");
    for (const line of lines.slice(1)) {
      expect(line.length).toBe(300);
      expect(line.endsWith("…")).toBe(true);
    }
    expect(sent.length).toBeLessThan(8000);
    const notes: Fix[] = Array.from({ length: 30 }, (_, at) => ({ kind: "note", page: null, text: `${at} ${long}` }));
    expect(fixAsk("mochi", notes, t).split("\n")).toHaveLength(20);
    // One reported problem that runs over several lines counts as its lines.
    expect(brokenAsk("mochi", [Array.from({ length: 40 }, (_, at) => `line ${at}`).join("\n")], t).split("\n")).toHaveLength(20);
    // A character that takes two units is never cut in half.
    expect(brokenAsk("mochi", ["a".repeat(298) + "😀😀"], t).split("\n")[1]).toBe("a".repeat(298) + "…");
  });
});
