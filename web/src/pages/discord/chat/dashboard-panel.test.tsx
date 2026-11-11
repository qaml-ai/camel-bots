import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PageNode, PageTree } from "@shared/pages";
import { firstState, listArgs, type ListControls } from "../bot/page/controls";
import { listStore, WindowRowContext, type DataState, type FetchOptions, type ListState, type PageHost } from "../bot/page/host";
import { PageView } from "../bot/page/render";
import { lit, ready, testHost, treeOf } from "../bot/page/test-host";
import { useWatched, writtenAnswers } from "./dashboard-panel";
import { emptyColumns } from "./dashboard-side";

// The preview reads its pages through the API, which this test never calls.
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));

/**
 * The preview's page host (dashboard-panel.tsx): each part's fetch goes through it as the part asked for it (a list's
 * page and search, a Window's row), and the things to fix read only the answers the page was written to get.
 */

const row = (...path: string[]) => ({ row: path });
const data = (index: number, ...path: string[]) => ({ data: index, path });
const node = (t: PageNode["t"], p: PageNode["p"] = {}, c?: PageNode["c"], extra: Partial<PageNode> = {}): PageNode => ({ t, p, ...(c ? { c } : {}), ...extra });

// The moderation page's shape (api/mock/pages-kit2-trees.ts): People, a table with a search, a filter and pages;
// History, a paged list; the overview; and in the member Window, their record and their list of cases, for its row.
const people: ListControls = { paged: true, limit: 10, search: "Search by name or ID", filters: [
  { name: "who", label: "Show", choices: [{ label: "With strikes now", value: "strikes" }, { label: "Anyone with a record", value: "all" }] },
] };
const paged: ListControls = { paged: true, limit: 10, filters: [] };
const table = node("Table", {
  of: data(0, "rows"), paged: lit(true), limit: lit(10), search: lit(people.search), filters: lit(people.filters),
  columns: lit([{ key: "name", label: "Member" }, { key: "next", label: "Next strike" }, { key: "cases", label: "Cases" }]),
});
const tree: PageTree = treeOf([table, node("Stat", { label: lit("Needs a look"), value: data(3, "open") })], [
  { name: "moderation_people", args: { who: lit("strikes"), page: lit(1), limit: lit(10) } },
  { name: "moderation_cases", args: { view: lit("all"), page: lit(1), limit: lit(10) } },
  { name: "moderation_person", args: { member: row("user_id") } },
  { name: "moderation_overview", args: {} },
  { name: "moderation_cases", args: { view: lit("member"), member: row("user_id"), page: lit(1), limit: lit(10) } },
]);
const mika = { user_id: "1001", name: "mika" };
/** What the check reads of the page's host: its tree and settings. */
const moderation = { tree, config: {} };

/** A list's options as the list sends them (render.tsx): its controls written over its compiled args. */
const listed = (index: number, controls: ListControls, over: Partial<ListState> = {}, at: FetchOptions = {}): FetchOptions =>
  ({ ...at, args: new Map([[index, listArgs(controls, { ...firstState(controls), ...over })]]), keep: true });
const noted = (index: number, options: FetchOptions, state: DataState) => writtenAnswers(moderation, [index], options, new Map([[index, state]]));
const person = (name: string, extra: Record<string, unknown> = {}) => ({ user_id: name, name, next: "1 hour timeout", cases: 2, ...extra });
const page = (rows: unknown[], total = 300) => ({ rows, total });

describe("the answers the things to fix read", () => {
  it("are a list's while nobody has touched it: it asks with its compiled args, as it always did", () => {
    const first = page([person("mika")]);
    expect(noted(0, listed(0, people), ready(first))).toEqual([[0, first]]);
    expect(noted(1, listed(1, paged), ready(first))).toEqual([[1, first]]);
    // A part with no options of its own (a Stat) asks with them too.
    expect(noted(3, {}, ready({ open: 4 }))).toEqual([[3, { open: 4 }]]);
  });

  it("are never a list's other page, its search or a filter off its first choice", () => {
    expect(noted(0, listed(0, people, { page: 2 }), ready(page([])))).toEqual([]);
    expect(noted(0, listed(0, people, { q: "zzz", typed: "zzz" }), ready(page([])))).toEqual([]);
    expect(noted(0, listed(0, people, { filters: { who: "all" } }), ready(page([])))).toEqual([]);
    expect(noted(1, listed(1, paged, { page: 124 }), ready(page([])))).toEqual([]);
  });

  it("are never a Window's fetch for its row, even a list's first page there, but are a fetch in it that doesn't read the row", () => {
    expect(noted(2, { row: mika }, ready({ strikes: 2 }))).toEqual([]);
    expect(noted(4, listed(4, paged, {}, { row: mika }), ready(page([])))).toEqual([]);
    expect(noted(3, { row: mika }, ready({ open: 4 }))).toEqual([[3, { open: 4 }]]);
  });

  it("wait while the rows on screen are kept from another answer, and skip a fetch that was not sent", () => {
    expect(noted(0, listed(0, people), { status: "ready", value: page([person("mika")]), stale: true })).toEqual([]);
    // No row: the fetch needs one, so it is not sent, and what reads it shows "—".
    expect(noted(2, {}, { status: "ready", value: undefined })).toEqual([]);
    expect(noted(0, {}, { status: "loading" })).toEqual([]);
    expect(noted(0, {}, { status: "error", error: { status: 500, code: "handler_error", message: "boom" } })).toEqual([]);
  });

  it("keep a list's other pages and searches from changing which columns are empty", () => {
    const steps: Array<[FetchOptions, unknown]> = [
      // Page one: no one has a case count (the bot keeps none: a real thing to fix).
      [listed(0, people), page([person("mika", { cases: undefined }), person("sol", { cases: undefined })])],
      // Page thirty: its one member's next strike happens to be unknown.
      [listed(0, people, { page: 30 }), page([person("ash", { next: undefined, cases: undefined })])],
      // A search with no matches.
      [listed(0, people, { q: "zzz", typed: "zzz" }), page([], 0)],
    ];
    const walk = (note: (options: FetchOptions, value: unknown) => Array<[number, unknown]>) => {
      const answers = new Map<number, unknown>();
      return steps.map(([options, value]) => {
        for (const [index, got] of note(options, value)) answers.set(index, got);
        return emptyColumns(tree, answers);
      });
    };
    // Every answer, by index (as the preview kept them before): page thirty adds a column page one fills, and the
    // search hides the one the bot really lacks.
    expect(walk((_, value) => [[0, value]])).toEqual([["Cases"], ["Next strike", "Cases"], []]);
    // The written ones: page one's, whatever is on screen after it.
    expect(walk((options, value) => writtenAnswers(moderation, [0], options, new Map([[0, ready(value)]])))).toEqual([["Cases"], ["Cases"], ["Cases"]]);
  });
});

/** A page drawn through the preview's host around `base` (a test host); in a Window's row when `at` gives one. */
function Watched({ base }: { base: PageHost }) {
  return <PageView host={useWatched(base, () => {})} />;
}
const draw = (base: PageHost, at?: { row: unknown }) =>
  renderToStaticMarkup(at ? <WindowRowContext.Provider value={at}><Watched base={base} /></WindowRowContext.Provider> : <Watched base={base} />);
type Sent = Array<{ name: string; args: Record<string, unknown> | null }>;

describe("the preview's host passes each part's fetch on as the part asked for it", () => {
  const list = node("List", { of: data(0, "rows"), paged: lit(true), limit: lit(10), search: lit("Search by case number") }, undefined, { row: node("Text", {}, [row("case_line")]) });
  const history = treeOf([list], [{ name: "moderation_cases", args: { view: lit("all"), page: lit(1), limit: lit(10) } }]);
  const key = `0:${JSON.stringify({ view: "all", page: 1, limit: 10 })}`;
  const cases = (from: number, count = 10) => ({ rows: Array.from({ length: count }, (_, i) => ({ case_line: `Case ${from - i}` })), total: 1240 });

  it("a list's page two", () => {
    const lists = listStore();
    lists.set(key, { ...firstState(paged), page: 2 });
    const sent: Sent = [];
    const out = draw(testHost({ tree: history, data: { 0: ready(cases(1240)) }, byArgs: { [JSON.stringify({ view: "all", page: 2, limit: 10 })]: ready(cases(1230)) }, lists, sent, preview: true }));
    expect(out).toContain("Case 1230");
    expect(out).toContain("Case 1221");
    expect(out).not.toContain("Case 1240");
    expect(sent).toContainEqual({ name: "moderation_cases", args: { view: "all", page: 2, limit: 10 } });
  });

  it("a list's search", () => {
    const lists = listStore();
    lists.set(key, { ...firstState(paged), typed: "1230", q: "1230" });
    const out = draw(testHost({ tree: history, data: { 0: ready(cases(1240)) }, byArgs: { [JSON.stringify({ view: "all", page: 1, limit: 10, q: "1230" })]: ready({ ...cases(1230, 1), total: 1 }) }, lists, preview: true }));
    expect(out).toContain("Case 1230");
    expect(out).not.toContain("Case 1239");
  });

  it("a Window's fetch, for the row it was opened on", () => {
    const facts = treeOf([node("Text", {}, [data(0, "joined")])], [{ name: "moderation_person", args: { member: row("user_id") } }]);
    const sent: Sent = [];
    const out = draw(testHost({ tree: facts, byArgs: { [JSON.stringify({ member: "1001" })]: ready({ joined: "Joined in May" }) }, sent, preview: true }), { row: mika });
    expect(out).toContain("Joined in May");
    expect(sent).toContainEqual({ name: "moderation_person", args: { member: "1001" } });
    expect(sent.filter(one => one.args === null)).toEqual([]);
  });
});
