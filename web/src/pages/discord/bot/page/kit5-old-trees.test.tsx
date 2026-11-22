import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { resolveValue, type PageNode, type PageTree } from "@shared/pages";
import { KIT4_FORMS_TREES, kit4FormsData, resetKit4Forms } from "@/api/mock/pages-kit4-forms";
import type { DataState } from "./host";
import { html, lit, ready, treeOf } from "./test-host";

vi.mock("sonner", async original => ({ ...(await original<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn() } }));

/**
 * Kit 5 changes how a Form draws its buttons (a second action, `Submit`) and how a window lays out its footer. A tree
 * that uses neither draws exactly as it did before kit 5: `kit5-old-trees.golden.json` holds the markup kit 4's
 * renderer drew for such trees (written at main 2b82e575 with GOLDEN_WRITE=1), and today's is compared with it. The
 * ids React makes and the clock's words are taken out of both first: they are all that changes from run to run.
 */

const GOLDEN = new URL("./kit5-old-trees.golden.json", import.meta.url);
const row = (...path: string[]) => ({ row: path }) as never;
const field = (p: Record<string, unknown>): PageNode => ({ t: "Field", p: Object.fromEntries(Object.entries(p).map(([key, value]) => [key, lit(value)])) });
const node = (t: string, p: Record<string, unknown> = {}, c?: unknown[], extra: Record<string, unknown> = {}) => ({ t, p, ...(c ? { c } : {}), ...extra }) as unknown as PageNode;

/** Forms in every place a page draws one: by itself, in a section's card, with a confirm, flat in a list's row. */
const PLACES = treeOf([
  node("Form", { action: lit("save"), submit: lit("Save"), confirm: lit("Save it now?") }, [field({ name: "title", label: "Title", type: "text", required: true }), field({ name: "on", label: "On", type: "boolean", default: true })]),
  node("Section", { title: lit("In a card") }, [node("Form", { action: lit("add") }, [field({ name: "count", label: "Count", type: "number", min: 1, max: 9 })])]),
  node("List", { of: { data: 0, path: [] } }, undefined, { row: node("Section", {}, [
    node("Text", {}, [row("name")]),
    node("Form", { action: lit("note"), submit: lit("Add"), args: { args: { id: row("id") } } }, [field({ name: "note", label: "Note", type: "text" })]),
  ]) }),
], [{ name: "people", args: {} }]);

/** Each fetch a tree's page asks for with fixed args, answered by the kit 4 mock (a Window's own fetches stay closed). */
function dataOf(tree: PageTree): Record<number, DataState> {
  const out: Record<number, DataState> = {};
  tree.data.forEach((fetch, index) => {
    const args = Object.entries(fetch.args);
    if (args.some(([, value]) => !("lit" in value))) return;
    try { out[index] = ready(kit4FormsData(fetch.name, Object.fromEntries(args.map(([key, value]) => [key, resolveValue(value, {})]))).value); } catch { /* not the kit 4 mock's */ }
  });
  return out;
}

/**
 * The markup with what changes from run to run taken out: React's ids, and times of day. And the deliberate changes of
 * kit 5's §5 (the lead's, round 2): a FieldList whose words have a `max` is marked `is-sized`, its cells sized by it;
 * and of round 3 (critic 1, items 2 and 6): its stacked cells wrap, each sized by what it holds once the list is
 * measured, in place of a grid of columns (none is measured here). And of the Discord controls (wave 1): a select's
 * closed field is the app's shared Select (components/discord/controls.tsx), with its own classes and markup, so a
 * select is compared by its names, its state and what it shows.
 */
const selectField = (_: string, attrs: string, inner: string) =>
  `<select-field ${[...attrs.matchAll(/\s(id|aria-[a-z]+|data-state|disabled)="[^"]*"/g)].map(match => match[0].trim()).sort().join(" ")}>${inner.replace(/<[^>]+>/g, "")}</select-field>`;
const steady = (markup: string) => markup
  .replace(/<button type="button" role="combobox"([^>]*\bdash-select\b[^>]*)>(.*?)<\/button>/g, selectField)
  .replace(/ is-sized"/g, '"')
  .replace(/ style="grid-template-columns:repeat\(1, minmax\(0, 1fr\)\)"/g, "")
  .replace(/_r_[0-9a-z]+_|«r[0-9a-z]+»|:r[0-9a-z]+:/gi, "ID")
  .replace(/\d{4}-\d{2}-\d{2}T[^"<Z]*Z/g, "MOMENT")
  .replace(/\b\d{1,2}:\d{2}(\s?[AP]M)?\b/g, "TIME");

function drawn(): Record<string, string> {
  resetKit4Forms();
  const out: Record<string, string> = {};
  for (const tree of KIT4_FORMS_TREES) out[tree.id] = steady(html({ tree, data: dataOf(tree) }));
  out.places = steady(html({ tree: PLACES, data: { 0: ready([{ id: "a", name: "Mika" }, { id: "b", name: "Noor" }]) } }));
  return out;
}

describe("trees from before kit 5", () => {
  it("draw exactly as before", () => {
    const now = drawn();
    if (process.env.GOLDEN_WRITE) {
      writeFileSync(GOLDEN, `${JSON.stringify(now, null, 1)}\n`);
      return;
    }
    expect(existsSync(GOLDEN)).toBe(true);
    const before = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, string>;
    expect(Object.keys(now)).toEqual(Object.keys(before));
    for (const [id, markup] of Object.entries(before)) expect(now[id], id).toBe(steady(markup));
  });
});
