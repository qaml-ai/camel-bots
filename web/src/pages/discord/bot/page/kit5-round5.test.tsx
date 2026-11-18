import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { PageNode } from "@shared/pages";
import fr from "@/i18n/fr.json";
import ja from "@/i18n/ja.json";
import { cellSize, COMPACT_UNDER, ROW_FRAME, rowLayout } from "./field-list";
import { clearShort, fitMentionCells } from "./render";
import { html, lit, ready, treeOf } from "./test-host";
import { toastSpot } from "./toast-room";
import { UnsavedBarRoom } from "./unsaved-bar";
import type { FieldSpec } from "./actions";

/** Kit 5, round 5: critic 2's top ten, the kit 4 regressions it found, and the probe critic's footers and bar. */

const data = (index: number, ...path: Array<string | number>) => ({ data: index, path });
const row = (...path: string[]) => ({ row: path }) as never;
const node = (t: string, p: Record<string, unknown> = {}, c?: unknown[], extra: Record<string, unknown> = {}) => ({ t, p, ...(c ? { c } : {}), ...extra }) as unknown as PageNode;
const css = readFileSync(new URL("../../../../index.css", import.meta.url), "utf8");
const computed = globalThis.getComputedStyle;
afterEach(() => { globalThis.getComputedStyle = computed; });

/** Something on screen, as the toaster measures it. */
const box = (left: number, top: number, right: number, bottom: number) => ({ getBoundingClientRect: () => ({ left, top, right, bottom, width: right - left, height: bottom - top }) }) as unknown as Element;

describe("a page's toast is centred on the content column and kept clear of controls where it can be (critic 2, item 1)", () => {
  const desktop = { innerHeight: 960, innerWidth: 1440 }, phone = { innerHeight: 844, innerWidth: 390 };
  // The page's content column at 1440 (k5-04): 364 to 1324, its middle at 844 (the screen's is at 720).
  const column = { left: 364, right: 1324 };
  it("sits at the bottom in the column's middle when nothing is in its way", () => {
    expect(toastSpot([], [], column, desktop)).toEqual({ lift: 0, x: 844 });
    // Controls beside its place are not in its way.
    expect(toastSpot([], [box(381, 851, 515, 891)], column, desktop)).toEqual({ lift: 0, x: 844 });
  });
  it("goes to the column's right end before it covers a control at the bottom (k5-07: the other card's Schedule)", () => {
    const schedule = box(640, 851, 736, 891);
    expect(toastSpot([], [schedule], column, desktop)).toEqual({ lift: 0, x: 1324 - 16 - 178 });
  });
  it("climbs over the controls in its way, never higher than the screen's lower half, else stays over what was pressed", () => {
    // The announcement's buttons pressed (k5-04), its date and time over them, its message and title higher up.
    const pressed = box(381, 851, 736, 891), date = box(381, 771, 897, 811), time = box(905, 771, 1041, 811), message = box(381, 635, 1041, 723), title = box(381, 547, 1041, 587);
    const spot = toastSpot([pressed], [pressed, date, time, message, title], column, desktop);
    expect(spot).toEqual({ lift: 960 - 547 + 8, x: 844 });
    // A screen of controls to the top: no clear place, so it stays 8px over what was pressed, in the column's middle.
    const wall = Array.from({ length: 20 }, (_, at) => box(364, at * 48, 1324, at * 48 + 40));
    expect(toastSpot([pressed], [pressed, ...wall], column, desktop)).toEqual({ lift: 960 - 851 + 8, x: 844 });
  });
  it("is the screen's width on a phone, where only its height is chosen", () => {
    expect(toastSpot([], [box(16, 760, 374, 800)], null, phone)).toEqual({ lift: 844 - 760 + 8, x: null });
    expect(toastSpot([], [], { left: 0, right: 390 }, phone)).toEqual({ lift: 0, x: null });
  });
});

describe("a FieldList row's grip and bin are compact, and a box of words takes a narrow row's width (kit 4 regressions)", () => {
  const reply: FieldSpec = { name: "reply", label: "Reply", type: "text", initial: "", choices: [], multiline: true, required: true, multiple: false };
  it("takes 24px icon buttons, 8px from the fields", () => {
    expect(ROW_FRAME).toBe(24 + 24 + 8 + 8 + 2 * 12 + 2);
  });
  it("puts the grip and the bin over a box of words on a phone and in a half-width card, beside it with room, and beside choices", () => {
    // A phone's list (k4f-30 at 390): 324px, the box 298px wide under them (234px beside them).
    expect(rowLayout([cellSize(reply)], 324)).toEqual({ across: false, compact: true });
    // The half-width card at 1440 (k4f-29): 437px, the box 411px wide as in kit 4.
    expect(437).toBeLessThan(COMPACT_UNDER);
    expect(rowLayout([cellSize(reply)], 437)).toEqual({ across: false, compact: true });
    // A full-width card: the box keeps 836px beside them.
    expect(rowLayout([cellSize(reply)], 926)).toEqual({ across: false, compact: false });
    expect(926 - ROW_FRAME).toBe(836);
    // An emoji and a role (k4f-29 at 390): no box of words, so the grip and the bin stay beside them.
    const emoji: FieldSpec = { ...reply, name: "emoji", type: "emoji", multiline: false };
    const role: FieldSpec = { ...reply, name: "role", type: "role", multiline: false };
    expect(rowLayout([cellSize(emoji), cellSize(role)], 324)).toEqual({ across: false, compact: false });
  });
  it("gives a stacked switch a line of its own, the switch at the row's end (one row layout per list)", () => {
    expect(css).toContain(".dash-flist-rows.is-stacked .dash-flist-cell.is-boolean { flex: 1 1 100%; }");
    expect(css).toContain(".dash-flist-grip, .dash-flist-bin { display: grid; flex: none; place-items: center; width: 24px;");
  });
});

describe("the lit row says \"You\" (critic 2, item 10)", () => {
  const rows = [{ id: 1, name: "Rin", avatar: "", me: false }, { id: 2, name: "Mika", avatar: "", me: true }];
  const tree = treeOf([
    node("List", { of: data(0), highlight: lit("me") }, undefined, { row: node("Text", {}, [row("name")]) }),
    node("Table", { of: data(0), numbered: lit(true), highlight: lit("me"), columns: lit([{ key: "id", label: "#", align: "end" }, { key: "name", label: "Member", avatar: "avatar" }]) }),
  ], [{ name: "rows", args: {} }]);
  it("after the name, in a list row and in a table's column of people, once each", () => {
    const out = html({ tree, data: { 0: ready(rows) } });
    expect(out.match(/class="dash-you"/g)).toHaveLength(2);
    expect(out).toMatch(/<li class="dash-item is-short is-lit" aria-current="true">.*?Mika.*?<span class="dash-you">You<\/span>/);
    // In the table, in the Member column (the people), not the number before it.
    expect(out).toMatch(/<tr role="row" class="is-lit" aria-current="true">(?:(?!<\/tr>).)*?<td[^>]*data-label="Member"[^>]*>(?:(?!<\/td>).)*Mika(?:(?!<\/td>).)*<span class="dash-you">You<\/span><\/td>/);
  });
  it("in the viewer's language, and not on other rows", () => {
    expect(html({ tree, data: { 0: ready(rows) }, catalog: fr })).toContain(`<span class="dash-you">${fr.You}</span>`);
    expect(html({ tree, data: { 0: ready(rows) }, catalog: ja })).toContain(`<span class="dash-you">${ja.You}</span>`);
    expect(html({ tree, data: { 0: ready(rows.map(one => ({ ...one, me: false }))) } })).not.toContain("dash-you");
  });
});

describe("the unsaved changes bar is docked outside what scrolls (critic 2, the probe)", () => {
  it("draws no slot of its own when given a place elsewhere", () => {
    expect(renderToStaticMarkup(<UnsavedBarRoom room={null}><p>the page</p></UnsavedBarRoom>)).toBe("<p>the page</p>");
    expect(renderToStaticMarkup(<UnsavedBarRoom><p>the page</p></UnsavedBarRoom>)).toBe('<p>the page</p><div class="dash-save-slot"></div>');
  });
  it("sits between a window's body and its footer, and under the page area", () => {
    expect(css).toContain(".dash-save-slot.dash-window-dock { container: dash-win / inline-size; position: static;");
    expect(css).toContain(".dash-save-slot.dash-page-dock { position: static;");
    expect(css).toContain(".dash-main-box { grid-column: 2; grid-row: 1 / -1; }");
  });
});

describe("a window's footer (the kit 4 regressions, critic 2 item 3, the probe)", () => {
  it("puts only a red Button on the left beside a Form's buttons; an Update stays with Save", () => {
    expect(css).toContain(".dash-window-foot.has-form .dash-foot-btn.is-danger { order: -1; }");
    expect(css).toContain(".dash-window-foot.has-form:not([data-stack]) .dash-foot-btn.is-danger:not(:has(~ .dash-foot-btn.is-danger)) { margin-inline-end: auto; }");
    expect(css).not.toContain(".dash-window-form-acts > .dash-btn:first-of-type { margin-inline-start: auto; }");
    // On a computer, buttons that don't fit one line break before the Form's (five in level-rewards' member window).
    expect(css).toContain('.dash-window-foot[data-wrap] .dash-window-form-acts::before { content: ""; flex: 0 0 100%; height: 8px; }');
  });
  it("stays compact on a phone: the main button alone, the others on one line under it, scrolling sideways, red last", () => {
    expect(css).toContain(".dash-window-foot[data-stack] > .dash-window-form-main > .dash-btn { order: -1; flex: none; width: 100%;");
    expect(css).toContain(".dash-window-foot[data-stack] > .dash-window-foot-row { display: flex; gap: 8px; min-width: 0; margin: -4px; padding: 4px; overflow-x: auto;");
    expect(css).toContain(".dash-window-foot[data-stack] > .dash-window-foot-row .dash-foot-btn.is-danger { order: 1; }");
    expect(css).toContain(".dash-window-foot .dash-btn { flex: 1 1 0; min-width: max-content; min-height: 40px; padding-inline: 4px; }");
  });
});

describe("the desktop confirm (critic 2, item 9)", () => {
  it("keeps the approved two equal buttons that stack when long, over an 85% dim", () => {
    expect(css).toContain(".dash-modal-foot { display: flex; flex-wrap: wrap-reverse; gap: 8px; margin-top: 24px; }");
    expect(css).toMatch(/\.dash-modal-btn \{\n {4}position: relative;\n {4}display: inline-flex;\n {4}flex: 1 1 calc\(50% - 4px\);/);
    const actions = readFileSync(new URL("./actions.tsx", import.meta.url), "utf8");
    expect(actions).toContain('"dash-dim bg-black/85"');
  });
});

describe("tables (the kit 4 regression, critic 2 items 6 and 7)", () => {
  it("takes short words' one line back when the table doesn't fit", () => {
    const cells = [{ dataset: { short: "" } as Record<string, string> }, { dataset: { short: "" } as Record<string, string> }];
    const wrap = { querySelectorAll: () => cells } as unknown as HTMLElement;
    expect(clearShort(wrap)).toBe(true);
    expect(cells.every(cell => !("short" in cell.dataset))).toBe(true);
    expect(clearShort(wrap)).toBe(false);
    expect(clearShort({ querySelectorAll: () => [] } as unknown as HTMLElement)).toBe(false);
  });
  it("lets a mention take its cell's free width past 240px, never more", () => {
    const text = (cellWidth: number) => {
      const style = new Map<string, string>();
      return { dataset: {} as Record<string, string>, querySelector: () => ({}), closest: () => ({ clientWidth: cellWidth }),
        style: { setProperty: (name: string, value: string) => style.set(name, value), removeProperty: (name: string) => style.delete(name) }, room: () => style.get("--dash-cell-room") };
    };
    const wide = text(445 + 32), narrow = text(200);
    globalThis.getComputedStyle = (() => ({ paddingLeft: "16px", paddingRight: "16px" })) as unknown as typeof getComputedStyle;
    fitMentionCells({ querySelectorAll: () => [wide, narrow] } as unknown as HTMLElement);
    expect(wide.room()).toBe("445px");
    expect("wide" in wide.dataset).toBe(true);
    expect(narrow.room()).toBeUndefined();
    expect("wide" in narrow.dataset).toBe(false);
  });
  it("lines a window's two-column table up with its facts, and starts a number column at the card's padding", () => {
    expect(css).toContain(".dash-window-body .dash-table:not(:has(> thead > tr > th:nth-child(3))) > thead > tr > th:first-child:not(:last-child) { width: 33%; }");
    expect(css).toContain(".dash-window-body .dash-table:not(:has(> thead > tr > th:nth-child(3))) > * > tr > :last-child:not(:first-child) { padding-left: 24px; }");
    expect(css).toContain(".dash-table .dash-num.dash-pin-end:where([data-room~=\"560\"] *) { width: 1px; white-space: nowrap; }");
  });
});

describe("Japanese labels have their weight where the font has it (critic 2, item 8)", () => {
  it("reads a label's Japanese from the installed font's bold, only for Japanese letters", () => {
    expect(css).toMatch(/@font-face \{\n {2}font-family: "Dash JA";\n {2}font-weight: 500 900;\n {2}src: local\("Hiragino Sans W6"\)/);
    expect(css).toContain('html:lang(ja) :is(.dash-label, .dash-form-preview-title, .dash-flist-head, .dash-fact-label, .dash-table th) {');
    expect(css.match(/unicode-range: U\+3000-30FF/g)).toHaveLength(2);
  });
});
