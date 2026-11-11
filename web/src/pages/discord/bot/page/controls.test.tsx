import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageNode } from "@shared/pages";
import { controlsOf, firstState, listArgs, pageCount, pagerNumbers, pickFilter, SearchTimer, settle, type ListControls } from "./controls";
import { fetchArgs, listStore } from "./host";
import { html, lit, ready, treeOf } from "./test-host";

const cases: ListControls = { paged: true, limit: 10, search: "Search by name", filters: [
  { name: "what", label: "What happened", choices: [{ label: "Everything", value: "all" }, { label: "Bans", value: "ban" }, { label: "Notes", value: "note" }] },
] };

describe("a list's state and the args it sends", () => {
  it("starts where the compiler did, so the first fetch is the compiled one", () => {
    const fetch = { name: "moderation_cases", args: { view: lit("all"), what: lit("all"), page: lit(1), limit: lit(10) } };
    expect(JSON.stringify(fetchArgs(fetch, { config: {} }, listArgs(cases, firstState(cases))))).toBe(JSON.stringify(fetchArgs(fetch, { config: {} })));
  });
  it("sends the search trimmed and at most 100 characters, only when there is one", () => {
    expect(listArgs(cases, { ...firstState(cases), q: "  mika " })).toEqual({ what: "all", page: 1, limit: 10, q: "mika" });
    expect(listArgs(cases, { ...firstState(cases), q: "x".repeat(150) }).q).toHaveLength(100);
    expect(listArgs(cases, firstState(cases))).not.toHaveProperty("q");
  });
  it("goes back to page one on a filter, keeping the search", () => {
    const state = { ...firstState(cases), q: "mika", typed: "mika", page: 7 };
    expect(pickFilter(state, "what", "ban")).toMatchObject({ q: "mika", page: 1, filters: { what: "ban" } });
  });
  it("reads its controls from the props, and none from a list without them", () => {
    expect(controlsOf({ of: [], limit: 5 })).toBeNull();
    expect(controlsOf({ paged: true })?.limit).toBe(25);
    expect(controlsOf({ search: "Find" })?.limit).toBe(50);
    expect(controlsOf({ paged: true, limit: 999 })?.limit).toBe(200);
  });
});

describe("the search box", () => {
  afterEach(() => vi.useRealTimers());
  it("sends 400ms after the last key: five keys, one call", () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const timer = new SearchTimer(q => sent.push(q));
    for (const text of ["m", "mi", "mik", "mika", "mika "]) { timer.typed(text); vi.advanceTimersByTime(100); }
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(400);
    expect(sent).toEqual(["mika"]);
  });
  it("sends at once on Enter, one character too; typing one character sends nothing, an empty box does", () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const timer = new SearchTimer(q => sent.push(q));
    timer.typed("m");
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([]);
    timer.enter("m");
    expect(sent).toEqual(["m"]);
    timer.typed("");
    vi.advanceTimersByTime(400);
    expect(sent).toEqual(["m", ""]);
  });
});

describe("the pager's numbers", () => {
  it("shows the first, the last, the current and one each side; a gap of one shows its number", () => {
    expect(pagerNumbers(1, 124)).toEqual([1, 2, null, 124]);
    expect(pagerNumbers(2, 124)).toEqual([1, 2, 3, null, 124]);
    expect(pagerNumbers(4, 124)).toEqual([1, 2, 3, 4, 5, null, 124]);
    expect(pagerNumbers(62, 124)).toEqual([1, null, 61, 62, 63, null, 124]);
    expect(pagerNumbers(124, 124)).toEqual([1, null, 123, 124]);
    expect(pagerNumbers(3, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pagerNumbers(1, 1)).toEqual([1]);
    expect(pageCount(1240, 10)).toBe(124);
    expect(pageCount(0, 10)).toBe(1);
  });
});

describe("when the list got shorter under the viewer", () => {
  const at = (page: number) => ({ ...firstState(cases), page });
  it("goes to the last page when the page asked for is past the end", () => {
    expect(settle(at(124), { rows: [], total: 1230 }, cases, 0)).toMatchObject({ page: 123 });
    expect(settle(at(123), { rows: [{}], total: 1230 }, cases, 1)).toBeNull();
  });
  it("with no total, steps back from an empty page, holding Next off there, then to page one; three fetches at most", () => {
    const loose = { ...cases };
    expect(settle(at(5), { rows: [] }, loose, 0)).toMatchObject({ page: 4, endsAt: 4 });
    expect(settle(at(4), { rows: [] }, loose, 1)).toMatchObject({ page: 1 });
    expect(settle(at(3), { rows: [] }, loose, 2)).toBeNull();
    expect(settle(at(1), { rows: [] }, loose, 0)).toBeNull();
  });
});

describe("a list with controls, drawn", () => {
  const node = (t: PageNode["t"], p: PageNode["p"] = {}, extra: Partial<PageNode> = {}): PageNode => ({ t, p, ...extra });
  const list = (p: PageNode["p"]) => node("List", { of: { data: 0, path: ["rows"] }, paged: lit(true), limit: lit(10), empty: lit("No cases yet"), ...p }, { row: node("Text", {}, { c: [{ row: ["name"] }] }) });
  const tree = (n: PageNode) => treeOf([n], [{ name: "cases", args: { view: lit("all"), what: lit("all"), page: lit(1), limit: lit(10) } }]);
  const tenRows = Array.from({ length: 10 }, (_, i) => ({ name: `person ${i}` }));
  const what = lit([{ name: "what", label: "What happened", choices: [{ label: "Everything", value: "all" }, { label: "Bans", value: "ban" }, { label: "Notes", value: "note" }] }]);
  it("shows the count, the page numbers and Back off on page one", () => {
    const out = html({ tree: tree(list({ search: lit("Search by name"), filters: what })), data: { 0: ready({ rows: tenRows, total: 1240 }) } });
    expect(out).toContain("Showing 1–10 of 1,240");
    expect(out).toMatch(/aria-current="page"[^>]*>1</);
    expect(out).toContain('aria-label="Page 124"');
    expect(out).toMatch(/class="dash-step dash-focus" aria-disabled="true"[^>]*>.*Back/);
    expect(out).toContain('placeholder="Search by name"');
    // Back and Next carry chevrons, as the boards draw them.
    expect(out).toMatch(/lucide-chevron-left[^>]*>.*?<\/svg>Back/);
    expect(out).toMatch(/Next<svg[^>]*lucide-chevron-right/);
  });
  it("puts the search's magnifier at the box's right end, and the clear cross in its place once there are words", () => {
    const empty = html({ tree: tree(list({ search: lit("Search by name") })), data: { 0: ready({ rows: tenRows, total: 10 }) } });
    expect(empty).toMatch(/<label class="dash-search"><input[^>]*><svg[^>]*lucide-search/);
    expect(empty).not.toContain("Clear search");
    const store = listStore();
    store.set("0:" + JSON.stringify({ view: "all", what: "all", page: 1, limit: 10 }), { typed: "mika", q: "mika", filters: {}, page: 1 });
    const typed = html({ tree: tree(list({ search: lit("Search by name") })), byArgs: { [JSON.stringify({ view: "all", what: "all", page: 1, limit: 10, q: "mika" })]: ready({ rows: tenRows, total: 10 }) }, lists: store });
    expect(typed).toMatch(/<label class="dash-search"><input[^>]*><button type="button" class="dash-clear dash-focus" aria-label="Clear search">/);
    expect(typed).not.toContain("lucide-search");
  });
  it("draws no pager when everything fits on one page, and 'Page 2' with no total", () => {
    expect(html({ tree: tree(list({})), data: { 0: ready({ rows: tenRows.slice(0, 4), total: 4 }) } })).not.toContain("dash-pager");
    const store = listStore();
    store.set("0:" + JSON.stringify({ view: "all", what: "all", page: 1, limit: 10 }), { ...firstState({ ...cases, filters: [] }), page: 2 });
    const second = html({ tree: tree(list({})), byArgs: { [JSON.stringify({ view: "all", what: "all", page: 2, limit: 10 })]: ready({ rows: tenRows }) }, lists: store });
    expect(second).toContain(">Page 2<");
    expect(second).not.toContain("Showing");
  });
  it("keeps its page in the host, so a tab change inside the page keeps it", () => {
    const store = listStore();
    const key = "0:" + JSON.stringify({ view: "all", what: "all", page: 1, limit: 10 });
    store.set(key, { ...firstState({ ...cases, filters: [] }), page: 3 });
    const sent: Array<{ name: string; args: Record<string, unknown> | null }> = [];
    html({ tree: tree(list({})), lists: store, sent });
    expect(sent.at(-1)?.args).toMatchObject({ page: 3, limit: 10 });
  });
  it("says No matches with Clear when a search found nothing, and its own empty words when nothing is narrowed", () => {
    const store = listStore();
    store.set("0:" + JSON.stringify({ view: "all", what: "all", page: 1, limit: 10 }), { typed: "zzz", q: "zzz", filters: { what: "all" }, page: 1 });
    const none = html({ tree: tree(list({ search: lit("Search"), filters: what })), byArgs: { [JSON.stringify({ view: "all", what: "all", page: 1, limit: 10, q: "zzz" })]: ready({ rows: [], total: 0 }) }, lists: store });
    expect(none).toContain("No matches.");
    expect(none).toContain(">Show everything<");
    // The bar stays, so the search can be cleared.
    expect(none).toContain('value="zzz"');
    const empty = html({ tree: tree(list({ search: lit("Search"), filters: what })), data: { 0: ready({ rows: [], total: 0 }) } });
    expect(empty).toContain("No cases yet");
    expect(empty).not.toContain("No matches.");
  });
  it("draws a filter of two as a two-part switch, and of three as the drop-down", () => {
    const two = lit([{ name: "who", label: "Show", choices: [{ label: "With strikes now", value: "strikes" }, { label: "Anyone with a record", value: "all" }] }]);
    const out = html({ tree: tree(list({ filters: two })), data: { 0: ready({ rows: tenRows, total: 10 }) } });
    expect(out).toContain('role="radiogroup" aria-label="Show"');
    expect(html({ tree: tree(list({ filters: what })), data: { 0: ready({ rows: tenRows, total: 10 }) } })).toContain("dash-filter");
  });
  it("shows the bar turned off and three still rows while it first loads", () => {
    const out = html({ tree: tree(list({ search: lit("Search") })) });
    expect(out).toMatch(/<input[^>]*type="search"[^>]*disabled=""/);
    expect(out.match(/class="dash-item is-loading/g)).toHaveLength(3);
  });
});
