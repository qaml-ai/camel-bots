import { describe, expect, it, vi } from "vitest";
import type { PageNode } from "@shared/pages";
import type { PageMentions } from "@/api/pages";
import { KIT4_PARTS_TREES, kit4PartsBook, kit4PartsCall, kit4PartsData } from "@/api/mock/pages-kit4-parts";
import type { CallResult, DataState } from "./host";
import { parsePageMarkdown, parseMarkdown, plainText, flatInline } from "./markdown";
import { gripKey, landing, moved, MOST_REORDERED, reorderable, reorderSpec, type GrabState } from "./reorder";
import { countWords, fitMarkdownColumns, MARKDOWN_BUDGET } from "./render";
import { pressedView, Saves } from "./saves";
import { dragPlace, linePlace } from "./row-drag";
import { html, lit, ready, treeOf } from "./test-host";
import { channelIdOf, cutAt, piecesOf, roleIdOf } from "./markdown-view";
import { controlsOf, firstState, listArgs, narrowed, pickFilter, withChoices } from "./controls";
import { toastEnded } from "./saves";

const toasts = vi.hoisted(() => [] as Array<{ kind: string; title: string; options: Record<string, unknown> }>);
vi.mock("sonner", () => ({
  toast: Object.assign((title: string, options: Record<string, unknown> = {}) => toasts.push({ kind: "plain", title, options }), {
    error: (title: string, options: Record<string, unknown> = {}) => toasts.push({ kind: "error", title, options }),
    success: (title: string, options: Record<string, unknown> = {}) => toasts.push({ kind: "success", title, options }),
  }),
}));

/** Kit 4's display parts as the page draws them (docs/design/pages.md, Kit 4): Switch, reorder, role pills, markdown, tab counts, four columns. */

const data = (index: number, ...path: Array<string | number>) => ({ data: index, path });
const row = (...path: Array<string | number>) => ({ row: path });
const node = (t: string, p: Record<string, unknown> = {}, c?: unknown[], extra: Record<string, unknown> = {}) => ({ t, p, ...(c ? { c } : {}), ...extra }) as unknown as PageNode;
const text = (words: string, p: Record<string, unknown> = {}) => node("Text", p, [lit(words)]);
const tree = (kids: PageNode[], fetches = 2) => treeOf(kids, Array.from({ length: fetches }, (_, i) => ({ name: `d${i}`, args: {} })));
const named = (value: unknown, mentions: PageMentions): DataState => ({ status: "ready", value, mentions });
const failed = (): DataState => ({ status: "error", error: { status: 500, code: "handler_error", message: "boom" } });
const ROLE = { mods: "444444444444444444", members: "555555555555555556", gone: "888888888888888888", mika: "111111111111111111" };
const MENTIONS: PageMentions = { users: { [ROLE.mika]: "Mika" }, roles: { [ROLE.mods]: { name: "Moderators", color: 0x57f287 }, [ROLE.members]: { name: "Members", color: 0 } } };
const toggle = (p: Record<string, unknown> = {}) => node("Switch", { label: lit("Reply in threads"), value: lit(true), action: lit("set"), ...p });

describe("saves that coalesce (spec 3)", () => {
  /** A call that waits until it is told how it ended. */
  function harness() {
    const sent: Array<{ args: Record<string, unknown>; id: string; end: (result: CallResult) => void }> = [];
    const ended: Array<{ outcome: string; more: boolean }> = [];
    const saves = new Saves((args, id) => new Promise(resolve => sent.push({ args, id, end: resolve })), (result, more) => ended.push({ outcome: result.outcome, more }));
    return { saves, sent, ended };
  }
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));

  it("sends one call at a time, and the last state wanted when it has worked", async () => {
    const { saves, sent, ended } = harness();
    saves.want({ on: false });
    saves.want({ on: true });
    saves.want({ on: false });
    expect(sent).toHaveLength(1);
    expect(saves.busy).toBe(true);
    sent[0]!.end({ outcome: "ok" });
    await tick();
    // The last wanted is what was just saved: nothing more goes.
    expect(sent).toHaveLength(1);
    expect(ended).toEqual([{ outcome: "ok", more: false }]);
    expect(saves.busy).toBe(false);
  });
  it("sends what waits when it differs, and says another call is coming", async () => {
    const { saves, sent, ended } = harness();
    saves.want({ id: "r1", on: false });
    saves.want({ id: "r1", on: true });
    sent[0]!.end({ outcome: "ok" });
    await tick();
    expect(sent.map(one => one.args)).toEqual([{ id: "r1", on: false }, { id: "r1", on: true }]);
    expect(ended).toEqual([{ outcome: "ok", more: true }]);
    expect(sent[1]!.id).not.toBe(sent[0]!.id);
  });
  it("drops what waits when a call fails or is refused", async () => {
    const { saves, sent, ended } = harness();
    saves.want({ on: false });
    saves.want({ on: true });
    sent[0]!.end({ outcome: "refused", words: "No." });
    await tick();
    expect(sent).toHaveLength(1);
    expect(ended).toEqual([{ outcome: "refused", more: false }]);
  });
  it("keeps a lost call's id for the next try of the same args only", async () => {
    const { saves, sent } = harness();
    saves.want({ on: false });
    sent[0]!.end({ outcome: "unknown", error: { status: 0, code: "network", message: "" } });
    await tick();
    saves.want({ on: false });
    expect(sent[1]!.id).toBe(sent[0]!.id);
    sent[1]!.end({ outcome: "ok" });
    await tick();
    saves.want({ on: false });
    expect(sent[2]!.id).not.toBe(sent[0]!.id);
  });
  it("says a call that threw failed", async () => {
    const ended: string[] = [];
    const saves = new Saves(() => Promise.reject(new Error("offline")), result => ended.push(result.outcome));
    saves.want({ on: true });
    await tick();
    expect(ended).toEqual(["failed"]);
  });
});

describe("what a pressed control shows (code review finding 2)", () => {
  it("shows what was pressed while its saves run, and while the server keeps the value it had at the press", () => {
    expect(pressedView({ value: true, base: false }, false, true)).toEqual({ shown: true, caughtUp: false });
    // An open window's copy of its row never changes: what was pressed stays.
    expect(pressedView({ value: true, base: false }, false, false)).toEqual({ shown: true, caughtUp: false });
  });
  it("lets go once the server has moved or matches, so a later change of the server's shows", () => {
    // The save worked and the data came back: on. What was pressed goes.
    expect(pressedView({ value: true, base: false }, true, false)).toEqual({ shown: true, caughtUp: true });
    // Then another admin turns it off: with nothing pressed any more, off shows.
    expect(pressedView(null, false, false)).toEqual({ shown: false, caughtUp: false });
    // The server moved somewhere else meanwhile (a third value): the server's.
    expect(pressedView({ value: 2, base: 1 }, 3, false)).toEqual({ shown: 3, caughtUp: true });
  });
  it("compares orders by what is in them", () => {
    const same = (a: readonly string[], b: readonly string[]) => a.join() === b.join();
    expect(pressedView({ value: ["b", "a"], base: ["a", "b"] }, ["a", "b"], false, same)).toEqual({ shown: ["b", "a"], caughtUp: false });
    expect(pressedView({ value: ["b", "a"], base: ["a", "b"] }, ["b", "a"], false, same).caughtUp).toBe(true);
    // A sort back to the first order, after the save was caught up and let go: the server's.
    expect(pressedView(null, ["a", "b"], false, same).shown).toEqual(["a", "b"]);
  });
});

describe("Switch (spec 3)", () => {
  it("is a Settings row on the page, and switches that follow each other are one card of rows", () => {
    const out = html({ tree: tree([toggle(), toggle({ label: lit("Ignore bots"), hint: lit("Bots never set it off."), value: lit(false) }), text("after")]) });
    expect(out.match(/class="dash-card dash-switches"/g)).toHaveLength(1);
    expect(out.match(/class="dash-setting is-switch"/g)).toHaveLength(2);
    const [, first, second] = out.split('class="dash-setting is-switch"');
    expect(first).toMatch(/<label class="dash-setting-title" for="([^"]+)">Reply in threads<\/label>.*<input id="\1" type="checkbox" role="switch" class="dash-switch" checked=""/s);
    expect(second).toContain('<p id="');
    expect(second).toContain('class="dash-setting-note">Bots never set it off.</p>');
    expect(second).toMatch(/aria-describedby="[^"]+-hint"/);
    expect(second).not.toContain("checked");
  });
  it("lies flush in a titled section's card", () => {
    const out = html({ tree: tree([node("Section", { title: lit("How replies work") }, [toggle(), toggle()])]) });
    expect(out).toMatch(/<section class="dash-card" aria-label="How replies work"><div class="dash-card-head">.*<\/div><div class="dash-switches">/s);
  });
  it("greys a disabled switch, which takes no press, and one with no method", () => {
    expect(html({ tree: tree([toggle({ disabled: lit(true) })]) })).toMatch(/class="dash-setting is-switch is-off".*disabled=""/s);
    expect(html({ tree: tree([node("Switch", { label: lit("No method"), value: lit(true) })]) })).toContain("disabled=\"\"");
  });
  it("is the switch alone, named by its label, in a Table's actions cell and at a List row's end", () => {
    const rows = [{ id: "r1", trigger: "!rules", on: true }, { id: "r2", trigger: "!ip", on: false }];
    const sw = node("Switch", { label: row("trigger"), value: row("on"), action: lit("set"), args: { args: { id: row("id") } } });
    const table = html({ tree: tree([node("Table", { of: data(0), columns: lit([{ key: "trigger", label: "Trigger" }]) }, undefined, { row: sw })], 1), data: { 0: ready(rows) } });
    expect(table).toContain('<td role="cell" class="dash-table-act dash-pin-right"><span class="dash-switch-alone"><input');
    // An actions column of controls only is pinned to the right with room (index.css); one with words is not.
    expect(table).toContain('class="dash-table-wrap has-pin-right"');
    const words = html({ tree: tree([node("Table", { of: data(0), columns: lit([{ key: "trigger", label: "Trigger" }]) }, undefined, { row: node("Section", {}, [text("x"), sw]) })], 1), data: { 0: ready(rows) } });
    expect(words).not.toContain("dash-pin-right");
    expect(table).toContain('aria-label="!rules"');
    expect(table).toContain('aria-label="!ip"');
    const list = html({ tree: tree([node("List", { of: data(0) }, undefined, { row: node("Section", {}, [node("Text", {}, [row("trigger")]), sw]) })], 1), data: { 0: ready(rows) } });
    expect(list).toContain('<div class="dash-btns dash-row-end"><span class="dash-switch-alone">');
    expect(list).toContain("has-ends");
  });
  it("takes its value from data, with its row's shape while it loads", () => {
    const loading = html({ tree: tree([toggle({ value: data(0, "on"), hint: lit("Words.") })], 1) });
    expect(loading).toMatch(/class="dash-setting is-switch" aria-busy="true">.*Reply in threads.*Words\..*dash-switch-skel/s);
    expect(html({ tree: tree([toggle({ value: data(0, "on") })], 1), data: { 0: ready({ on: 1 }) } })).toContain("checked");
  });
});

describe("put in order by hand (spec 11)", () => {
  it("knows which rows can be ordered: each with its own text or number id, 200 at most", () => {
    expect(reorderable([{ id: "a" }, { id: 2 }])).toBe(true);
    expect(reorderable([{ id: "a" }, { id: "a" }])).toBe(false);
    expect(reorderable([{ id: "1" }, { id: 1 }])).toBe(true);
    expect(reorderable([{ id: "a" }, { name: "b" }])).toBe(false);
    expect(reorderable([{ id: null }])).toBe(false);
    expect(reorderable(Array.from({ length: MOST_REORDERED }, (_, i) => ({ id: i })))).toBe(true);
    expect(reorderable(Array.from({ length: MOST_REORDERED + 1 }, (_, i) => ({ id: i })))).toBe(false);
  });
  it("reads reorder and its args, never on a list with controls", () => {
    const rows = [{ id: 1 }, { id: 2 }];
    expect(reorderSpec({ reorder: "move", reorderArgs: { panel: "p1" } }, rows, false)).toEqual({ method: "move", args: { panel: "p1" } });
    expect(reorderSpec({ reorder: "move" }, rows, true)).toBeNull();
    expect(reorderSpec({}, rows, false)).toBeNull();
    expect(reorderSpec({ reorder: "move" }, [{ id: 1 }], false)).toBeNull();
  });
  it("moves one and finds where a dragged row lands", () => {
    expect(moved(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moved(["a", "b", "c", "d"], 3, 0)).toEqual(["d", "a", "b", "c"]);
    const mids = [24, 72, 120, 168];
    expect(landing(mids, 0, 24)).toBe(0);
    expect(landing(mids, 0, 100)).toBe(1);
    expect(landing(mids, 0, 200)).toBe(3);
    expect(landing(mids, 3, 10)).toBe(0);
    expect(landing(mids, 2, 80)).toBe(2);
  });
  it("picks a row up with Space, moves it with the arrows, and saves it once when dropped", () => {
    let state: GrabState = { order: ["a", "b", "c"], held: null };
    const picked = gripKey(state, " ", "a", false)!;
    expect(picked.said).toEqual({ kind: "picked", key: "a", at: 1, count: 3 });
    expect(picked.save).toBeUndefined();
    state = picked.state;
    const down = gripKey(state, "ArrowDown", "a", false)!;
    expect(down.state.order).toEqual(["b", "a", "c"]);
    expect(down.said).toEqual({ kind: "moved", key: "a", at: 2, count: 3 });
    expect(down.save).toBeUndefined();
    const again = gripKey(down.state, "ArrowDown", "a", false)!;
    expect(again.state.order).toEqual(["b", "c", "a"]);
    // At the end it stays, and says so.
    expect(gripKey(again.state, "ArrowDown", "a", false)!.said).toEqual({ kind: "moved", key: "a", at: 3, count: 3 });
    const dropped = gripKey(again.state, " ", "a", false)!;
    expect(dropped.state.held).toBeNull();
    expect(dropped.save).toEqual(["b", "c", "a"]);
    expect(dropped.said?.kind).toBe("dropped");
  });
  it("puts a held row back with Escape, and saves nothing when dropped where it was", () => {
    const held = gripKey({ order: ["a", "b"], held: null }, "Enter", "b", false)!.state;
    const up = gripKey(held, "ArrowUp", "b", false)!.state;
    const back = gripKey(up, "Escape", "b", false)!;
    expect(back.state).toEqual({ order: ["a", "b"], held: null });
    expect(back.said).toEqual({ kind: "back", key: "b", at: 2, count: 2 });
    expect(gripKey(held, " ", "b", false)!.save).toBeUndefined();
  });
  it("moves a focused row at once with Alt and an arrow, saved at once; plain arrows and other keys are not the list's", () => {
    const state: GrabState = { order: ["a", "b", "c"], held: null };
    const step = gripKey(state, "ArrowUp", "c", true)!;
    expect(step.save).toEqual(["a", "c", "b"]);
    expect(step.said).toEqual({ kind: "moved", key: "c", at: 2, count: 3 });
    expect(gripKey(state, "ArrowUp", "a", true)!.save).toBeUndefined();
    expect(gripKey(state, "ArrowUp", "c", false)).toBeNull();
    expect(gripKey(state, "Escape", "c", false)).toBeNull();
    expect(gripKey(state, "x", "c", false)).toBeNull();
    // While one row is held, another's keys do nothing.
    const held = gripKey(state, " ", "a", false)!.state;
    expect(gripKey(held, "ArrowDown", "b", false)).toBeNull();
    expect(gripKey(held, " ", "b", false)).toBeNull();
  });
  it("shows every row of a list put in order, up to 200, and gives handles only when every row of the answer shows (code review finding 1)", () => {
    const columns = lit([{ key: "a", label: "A" }]);
    const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ id: i, a: `r${i}` }));
    const count = (out: string) => out.match(/<tr role="row" data-drag-key=/g)?.length ?? 0;
    const at120 = html({ tree: tree([node("Table", { of: data(0), reorder: lit("move"), columns })], 1), data: { 0: ready(rows(120)) } });
    expect(count(at120)).toBe(120);
    expect(at120.match(/class="dash-grip dash-focus"/g)).toHaveLength(120);
    const at201 = html({ tree: tree([node("Table", { of: data(0), reorder: lit("move"), columns })], 1), data: { 0: ready(rows(201)) } });
    expect(at201.match(/<tr role="row"/g)).toHaveLength(201);
    expect(at201).not.toContain("dash-grip");
    // A `limit` the compiler now refuses with reorder, in a tree saved before: the cut list has no handles.
    const limited = html({ tree: tree([node("Table", { of: data(0), reorder: lit("move"), limit: lit(10), columns })], 1), data: { 0: ready(rows(30)) } });
    expect(limited).not.toContain("dash-grip");
    expect(reorderSpec({ reorder: "move" }, rows(10), false, 30)).toBeNull();
    // Without reorder, 50 as before.
    expect(html({ tree: tree([node("Table", { of: data(0), columns })], 1), data: { 0: ready(rows(120)) } }).match(/<tr role="row"/g)).toHaveLength(51);
    const list = html({ tree: tree([node("List", { of: data(0), reorder: lit("move") }, undefined, { row: node("Text", {}, [row("a")]) })], 1), data: { 0: ready(rows(80)) } });
    expect(list.match(/<li data-drag-key=/g)).toHaveLength(80);
  });
  it("places a dragged copy within the rows and its line inside them (row-drag.ts)", () => {
    const spots = [{ key: "a", top: 40, bottom: 88 }, { key: "b", top: 88, bottom: 136 }, { key: "c", top: 136, bottom: 184 }];
    // Up past the first row's top is held at it, never over a table's heading.
    expect(dragPlace(spots, 2, 160, 0)).toEqual({ dy: -96, to: 0 });
    expect(dragPlace(spots, 0, 64, 130)).toEqual({ dy: 66, to: 1 });
    expect(dragPlace(spots, 0, 64, 400)).toEqual({ dy: 96, to: 2 });
    expect(linePlace(spots, 2, 0)).toBe(41);
    expect(linePlace(spots, 0, 1)).toBe(136);
    expect(linePlace(spots, 0, 2)).toBe(183);
  });
  it("puts a handle at the start of each row of a Table, pinned with the first column, named by it", () => {
    const rows = [{ id: "r1", trigger: "!rules" }, { id: "r2", trigger: "!ip" }];
    const out = html({ tree: tree([node("Table", { of: data(0), reorder: lit("move"), numbered: lit(true), columns: lit([{ key: "trigger", label: "Trigger" }]) })], 1), data: { 0: ready(rows) } });
    expect(out).toContain('class="dash-table-wrap has-grip"');
    expect(out).toMatch(/<th role="columnheader" scope="col" class="dash-grip-cell dash-pin"><span class="sr-only">Move<\/span><\/th><th[^>]*class="dash-rank dash-pin">#<\/th>/);
    expect(out).toMatch(/<tr role="row" data-drag-key="id:&quot;r1&quot;" class=""><td role="cell" class="dash-grip-cell dash-pin"><button type="button" class="dash-grip dash-focus" data-grip="id:&quot;r1&quot;" aria-label="Move !rules"/);
    expect(out).toContain('aria-pressed="false"');
    expect(out).toContain('<svg viewBox="0 0 16 16" aria-hidden="true" class="dash-grip-dots">');
  });
  it("gives no handles to a list that can't be ordered: no reorder, repeated ids, or pages", () => {
    const columns = lit([{ key: "trigger", label: "Trigger" }]);
    const plain = html({ tree: tree([node("Table", { of: data(0), columns })], 1), data: { 0: ready([{ id: 1, trigger: "a" }, { id: 2, trigger: "b" }]) } });
    expect(plain).not.toContain("dash-grip");
    const repeated = html({ tree: tree([node("Table", { of: data(0), reorder: lit("move"), columns })], 1), data: { 0: ready([{ id: 1, trigger: "a" }, { id: 1, trigger: "b" }]) } });
    expect(repeated).not.toContain("dash-grip");
    const paged = html({ tree: tree([node("Table", { of: data(0, "rows"), paged: lit(true), limit: lit(5), reorder: lit("move"), columns })], 1), data: { 0: ready({ rows: [{ id: 1, trigger: "a" }, { id: 2, trigger: "b" }], total: 2 }) } });
    expect(paged).toContain("dash-table-wrap");
    expect(paged).not.toContain("dash-grip");
  });
  it("puts a handle in each row of a List, named by its first words (a role by its name), not on cards", () => {
    const rows = [{ id: ROLE.mods }, { id: ROLE.gone }];
    const out = html({ tree: tree([node("List", { of: data(0), reorder: lit("move") }, undefined, { row: node("Text", { format: lit("role") }, [row("id")]) })], 1), data: { 0: named(rows, MENTIONS) } });
    expect(out).toContain('class="dash-list has-grip"');
    expect(out).toContain('aria-label="Move @Moderators"');
    expect(out).toContain('aria-label="Move @deleted-role"');
    const cards = html({ tree: tree([node("List", { of: data(0), reorder: lit("move"), columns: lit(2) }, undefined, { row: text("x") })], 1), data: { 0: ready([{ id: 1 }, { id: 2 }]) } });
    expect(cards).not.toContain("dash-grip");
  });
  it("describes every handle with the page's one instructions, and has a hidden line to speak through", () => {
    const out = html({ tree: tree([node("Table", { of: data(0), reorder: lit("move"), columns: lit([{ key: "a", label: "A" }]) })], 1), data: { 0: ready([{ id: 1, a: "x" }, { id: 2, a: "y" }]) } });
    const hint = /aria-describedby="([^"]+)"/.exec(out)![1]!;
    expect(out).toContain(`<span id="${hint}" hidden="">Press Space to pick it up, the arrow keys to move it, and Space to drop it. Escape puts it back.</span>`);
    expect(out).toContain('<p class="sr-only" aria-live="assertive" aria-atomic="true"></p>');
  });
});

describe("role pills (spec 12)", () => {
  it("draws a role id as Discord's mention in its colour, blurple with none, and an unknown one as @deleted-role", () => {
    const out = html({ tree: tree([node("Text", { format: lit("role") }, [data(0, "a")]), node("Text", { format: lit("role") }, [data(0, "b")]), node("Text", { format: lit("role") }, [data(0, "c")])], 1),
      data: { 0: named({ a: ROLE.mods, b: ROLE.members, c: ROLE.gone }, MENTIONS) } });
    expect(out).toContain('<span class="dash-dcm-mention is-role" style="--role:#57f287">@<bdi>Moderators</bdi></span>');
    expect(out).toContain('<span class="dash-dcm-mention">@<bdi>Members</bdi></span>');
    expect(out).toContain('<span class="dash-dcm-mention">@<bdi>deleted-role</bdi></span>');
  });
  it("takes a mention or a list of ids, and shows anything else as it came", () => {
    expect(roleIdOf(`<@&${ROLE.mods}>`)).toBe(ROLE.mods);
    expect(roleIdOf(444444444444444)).toBe("444444444444444");
    expect(roleIdOf("Moderators")).toBeNull();
    const out = html({ tree: tree([node("Table", { of: data(0), columns: lit([{ key: "name", label: "Name" }, { key: "roles", label: "Roles", format: "role" }]) })], 1),
      data: { 0: named([{ name: "a", roles: [ROLE.mods, ROLE.members] }, { name: "b", roles: "@Blue" }], MENTIONS) } });
    expect(out).toContain('<span class="dash-cell-text"><span class="dash-dcm-mention is-role" style="--role:#57f287">@<bdi>Moderators</bdi></span> <span class="dash-dcm-mention">@<bdi>Members</bdi></span></span>');
    expect(out).toContain('<span class="dash-cell-text">@Blue</span>');
  });
});

describe("channels shown as Discord shows them (format=\"channel\", probe re-run)", () => {
  const CH = { general: "333333333333333341", staff: "333333333333333342", gone: "333333333333333349" };
  const names: PageMentions = { channels: { [CH.general]: "general", [CH.staff]: null } };
  it("draws a channel id as Discord's #channel mention with its name, and one this viewer can't see as No Access", () => {
    const out = html({ tree: tree([node("Text", { format: lit("channel") }, [lit("Posts go to "), data(0, "a")]), node("Text", { format: lit("channel") }, [data(0, "b")]), node("Text", { format: lit("channel") }, [data(0, "c")])], 1),
      data: { 0: named({ a: CH.general, b: CH.staff, c: CH.gone }, names) } });
    expect(out).toMatch(/<span>Posts go to <\/span><bdi><span class="dash-dcm-mention"><svg[^>]*class="[^"]*dash-dcm-mention-icon[^"]*"[^>]*>.*?<\/svg><bdi>general<\/bdi><\/span><\/bdi>/);
    expect(out.match(/class="dash-dcm-mention is-locked"/g)).toHaveLength(2);
    expect(out).toContain("No Access");
  });
  it("takes a mention or a list in a Table column, shows anything else as it came, and names a row's handle by it", () => {
    expect(channelIdOf(`<#${CH.general}>`)).toBe(CH.general);
    expect(channelIdOf("#general")).toBeNull();
    const out = html({ tree: tree([node("Table", { of: data(0), reorder: lit("move"), columns: lit([{ key: "ch", label: "Channel", format: "channel" }, { key: "n", label: "N" }]) })], 1),
      data: { 0: named([{ id: 1, ch: CH.general, n: 1 }, { id: 2, ch: "#raw", n: 2 }], names) } });
    expect(out).toContain('aria-label="Move #general"');
    expect(out).toContain('<span class="dash-cell-text">#raw</span>');
  });
});

describe("filter choices from the answer (spec 5, probe re-run)", () => {
  const props = { paged: true, limit: 25, filters: [{ name: "item", label: "Item", choices: "items" }, { name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }] };
  it("keeps a filter whose choices name a field of the answer, with none until the answer is in", () => {
    const controls = controlsOf(props)!;
    expect(controls.filters.map(filter => [filter.name, filter.from, filter.choices.length])).toEqual([["item", "items", 0], ["kind", undefined, 2]]);
    const state = firstState(controls);
    expect(state.filters).toEqual({ item: "", kind: "all" });
    // Nothing is sent for it first: what the compiler wrote.
    expect(listArgs(controls, state)).toEqual({ kind: "all", page: 1, limit: 25 });
    expect(narrowed(controls, state)).toBe(false);
  });
  it("draws the answer's choices and sends a pick a person made among them", () => {
    const answered = withChoices(controlsOf(props)!, { rows: [], items: [{ label: "Every item", value: "" }, { label: "VIP", value: 1 }, { label: "Colour", value: 2 }, "junk"] });
    expect(answered.filters[0]!.choices).toEqual([{ label: "Every item", value: "" }, { label: "VIP", value: 1 }, { label: "Colour", value: 2 }]);
    const picked = pickFilter(firstState(answered), "item", "1");
    expect(listArgs(answered, picked)).toEqual({ item: 1, kind: "all", page: 1, limit: 25 });
    expect(narrowed(answered, picked)).toBe(true);
    // The answer's field missing: no choices, and it isn't drawn.
    expect(withChoices(controlsOf(props)!, { rows: [] }).filters[0]!.choices).toEqual([]);
  });
});

describe("markdown on a page (spec 7)", () => {
  it("draws a Text's marks, mentions named by the server, and commands as pills", () => {
    const out = html({ tree: tree([node("Text", { format: lit("markdown") }, [data(0, "w")])], 1),
      data: { 0: named({ w: `**Read** the rules, <@${ROLE.mika}>. Ask <@&${ROLE.mods}> or try </help:123456789012345678> and </roles list>.` }, MENTIONS) } });
    expect(out).toContain('<div class="dash-text-md text-sm"><div class="dash-dcm-md">');
    expect(out).toContain('<strong class="dash-dcm-b">Read</strong>');
    expect(out).toContain("@<bdi>Mika</bdi>");
    expect(out).toContain('style="--role:#57f287">@<bdi>Moderators</bdi>');
    expect(out).toContain("/<bdi>help</bdi>");
    expect(out).toContain("/<bdi>roles list</bdi>");
  });
  it("reads </name> as a command only on a page, and never an HTML closing tag", () => {
    const commands = (blocks: ReturnType<typeof parseMarkdown>) => JSON.stringify(blocks).match(/"k":"command"/g)?.length ?? 0;
    expect(commands(parsePageMarkdown("try </rank> or </top>"))).toBe(2);
    expect(commands(parseMarkdown("try </rank>"))).toBe(0);
    expect(commands(parsePageMarkdown("<b>bold</b> and </div>"))).toBe(0);
    expect(commands(parsePageMarkdown("</Rank>"))).toBe(0);
  });
  it("draws a Table cell's marks on one line, cut with …, and leaves cells without the format as they are", () => {
    const out = html({ tree: tree([node("Table", { of: data(0), columns: lit([{ key: "t", label: "T" }, { key: "m", label: "M", format: "markdown" }, { key: "raw", label: "R" }]) })], 1),
      data: { 0: named([{ t: "a", m: `# Big\n**Rules** for <@${ROLE.mika}>\n- one`, raw: "**Rules**" }], MENTIONS) } });
    expect(out).toContain('<span class="dash-md-shown">Big <strong class="dash-dcm-b">Rules</strong> for <span class="dash-dcm-mention">@<bdi>Mika</bdi></span> one</span>');
    // The full copy, hidden, a piece at a time: what is measured.
    expect(out).toMatch(/<span class="dash-md-size" aria-hidden="true"><span data-piece="">Big<\/span><span data-piece=""> <\/span><span data-piece=""><strong class="dash-dcm-b">Rules<\/strong><\/span>/);
    expect(out).toContain('<span class="dash-cell-text">**Rules**</span>');
    expect(plainText(flatInline(parsePageMarkdown("> **a**\n```\nb\nc\n```")))).toBe("a b c");
  });
});

describe("markdown columns take their column's room (critic 2, item 2)", () => {
  /**
   * A table as fitMarkdownColumns measures it: 500px of other columns and one markdown column of 400px of words, its
   * cap the wrap's `--dash-md-max`; the table stretches to its box when it is narrower. The heading's own width is
   * what the column gets when the table fits at 240.
   */
  function table(box: number) {
    const vars = new Map<string, string>();
    const cap = () => { const value = vars.get("--dash-md-max"); return value === undefined ? 240 : value === "none" ? Infinity : parseFloat(value); };
    const width = () => 500 + Math.min(400, cap());
    const head = { getBoundingClientRect: () => ({ width: Math.max(width(), box) - 500 + 32 }) };
    const wrap = {
      get scrollWidth() { return Math.max(width(), box); },
      clientWidth: box,
      querySelectorAll: () => [head],
      querySelector: () => null,
      dataset: {},
      style: { setProperty: (name: string, value: string) => vars.set(name, value), removeProperty: (name: string) => vars.delete(name) },
    } as unknown as HTMLElement;
    return { wrap, cap: () => vars.get("--dash-md-max") };
  }
  const computed = globalThis.getComputedStyle;
  it("leaves the cap off when the table fits, raises it to the column when 240 fits, and goes down to 160 before scrolling", () => {
    globalThis.getComputedStyle = (() => ({ paddingLeft: "16px", paddingRight: "16px" })) as unknown as typeof getComputedStyle;
    try {
      const wide = table(1000);
      fitMarkdownColumns(wide.wrap);
      expect(wide.cap()).toBe("none");
      const roomy = table(800);
      fitMarkdownColumns(roomy.wrap);
      expect(roomy.cap()).toBe("300px");
      const tight = table(700);
      fitMarkdownColumns(tight.wrap);
      expect(tight.cap()).toBe("200px");
      const narrow = table(600);
      fitMarkdownColumns(narrow.wrap);
      expect(narrow.cap()).toBe("160px");
      // A table with plain words is made tight (they wrap) before its markdown columns give up width.
      const words = table(700);
      (words.wrap as unknown as { querySelector: () => unknown }).querySelector = () => ({});
      fitMarkdownColumns(words.wrap);
      expect(words.wrap.dataset.tight).toBe("");
      expect(words.cap()).toBe("200px");
    } finally {
      globalThis.getComputedStyle = computed;
    }
  });
});

describe("a drawing budget for markdown Texts (security a2, finding 5)", () => {
  it("draws the page's first markdown Texts whole and the rest as one line each, a list's rows counted as Messages are", () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({ id: i, w: `**Row ${i}** ||secret||` }));
    const out = html({ tree: tree([node("List", { of: data(0), limit: lit(150) }, undefined, { row: node("Text", { format: lit("markdown") }, [row("w")]) })], 1), data: { 0: ready(rows) } });
    expect(out.match(/class="dash-text-md text-sm"/g)).toHaveLength(MARKDOWN_BUDGET);
    expect(out.match(/class="dash-text-md is-line text-sm"/g)).toHaveLength(150 - MARKDOWN_BUDGET);
  });
});

describe("a cell's line cut by whole pieces (critic 1, item 4)", () => {
  it("splits words from the spaces and marks between them, keeps a pill or code whole, and keeps its marks", () => {
    const { pieces, more } = piecesOf(flatInline(parsePageMarkdown(`Read **the rules**  in <#${ROLE.mika}>: \`now\``)));
    expect(pieces.map(piece => (piece.node.k === "text" ? piece.node.v : `<${piece.node.k}>`))).toEqual(["Read", " ", "the", " ", "rules", "  ", "in", " ", "<channel>", ":", " ", "<code>"]);
    // "…" may follow a word or a pill, never a space or a lone ":".
    expect(pieces.filter(piece => !piece.stop)).toHaveLength(6);
    expect(pieces[2]!.wraps.map(mark => mark.k)).toEqual(["b"]);
    expect(more).toBe(false);
    expect(piecesOf(flatInline(parsePageMarkdown("a ".repeat(200)))).more).toBe(true);
  });
  /** A cell's line as measured: each piece's right edge, the room, and the width of "…". */
  const line = (rights: number[], room: number, dots = 10) => ({
    clientWidth: room,
    getBoundingClientRect: () => ({ left: 0 }),
    querySelectorAll: () => rights.map(right => ({ getBoundingClientRect: () => ({ right }) })),
    querySelector: () => ({ getBoundingClientRect: () => ({ width: dots }) }),
  }) as unknown as HTMLElement;
  const words = (list: string[]) => list.map(word => ({ stop: /\w|@/.test(word) }));
  it("shows every piece when they fit, and else the most whole pieces that leave room for …, never a space before it", () => {
    const pieces = words(["Read", " ", "the", " ", "rules", " ", "before", " ", "x"]);
    const rights = [30, 34, 55, 59, 90, 94, 140, 144, 160];
    expect(cutAt(line(rights, 160), pieces)).toBeNull();
    expect(cutAt(line(rights, 150), pieces)).toBe(7);
    expect(cutAt(line(rights, 149), pieces)).toBe(5);
    // Never right after a lone mark: "address…", not "address:…".
    expect(cutAt(line([60, 64, 68, 120], 80), words(["address", ":", " ", "play.example.net"]))).toBe(1);
    // A pill too wide for what is left is left out whole.
    expect(cutAt(line([30, 34, 200], 120), words(["asked", " ", "@Moderators"]))).toBe(1);
    // A line with more pieces than were read always ends on "…".
    expect(cutAt(line(rights, 400), pieces, true)).toBe(9);
  });
});

describe("one toast place (critic 1, item 5)", () => {
  const host = { t: (source: string, values?: Record<string, string | number>) => source.replace("{bot}", String(values?.bot ?? "")), isOwner: true, botName: "mochi" };
  it("shows the bot's no, a failure and the done words at the bottom in the middle, and nothing for a call with another after it", () => {
    toasts.length = 0;
    toastEnded({ outcome: "refused", words: "Give it Create Public Threads first." }, false, host);
    toastEnded({ outcome: "failed", error: { status: 500, code: "handler_error", message: "role is not defined" } }, false, host);
    toastEnded({ outcome: "ok", done: "Previews are on." }, false, host);
    toastEnded({ outcome: "ok", done: "Saved." }, true, host);
    toastEnded({ outcome: "ok" }, false, host);
    expect(toasts.map(one => [one.kind, one.title, one.options.description, one.options.position])).toEqual([
      ["error", "mochi says", "Give it Create Public Threads first.", "bottom-center"],
      ["error", "Couldn't do that. Try again.", "role is not defined", "bottom-center"],
      ["success", "mochi says", "Previews are on.", "bottom-center"],
    ]);
  });
});

describe("tab counts (spec 7)", () => {
  const tabs = (count: unknown) => tree([node("Tabs", {}, [node("Tab", { title: lit("Reports"), count }, [text("in")]), node("Tab", { title: lit("Other") }, [text("other")])])], 1);
  it("puts Discord's red badge after the title, 99+ past 99", () => {
    expect(html({ tree: tabs(data(0, "n")), data: { 0: ready({ n: 3 }) } })).toContain('Reports <span class="dash-tab-count">3</span>');
    expect(html({ tree: tabs(data(0, "n")), data: { 0: ready({ n: 128 }) } })).toContain('<span class="dash-tab-count">99+</span>');
    expect(html({ tree: tabs({ config: "waiting" }), config: { waiting: 12 } })).toContain('<span class="dash-tab-count">12</span>');
  });
  it("shows none while it loads, when it fails, at 0, or for what isn't a count", () => {
    expect(html({ tree: tabs(data(0, "n")) })).not.toContain("dash-tab-count");
    expect(html({ tree: tabs(data(0, "n")), data: { 0: failed() } })).not.toContain("dash-tab-count");
    expect(html({ tree: tabs(data(0, "n")), data: { 0: ready({ n: 0 }) } })).not.toContain("dash-tab-count");
    expect(countWords("7")).toBe("7");
    expect(countWords(2.6)).toBe("2");
    expect(countWords(-1)).toBeNull();
    expect(countWords("lots")).toBeNull();
    expect(countWords(true)).toBeNull();
  });
});

describe("four columns and words from data (spec 7, 3)", () => {
  it("lays four parts across in a Section with columns 4, and tiles four across", () => {
    expect(html({ tree: tree([node("Section", { columns: lit(4) }, [text("a"), text("b"), text("c"), text("d")])]) })).toContain('class="dash-cols dash-cols-4"');
    const tiles = html({ tree: tree([node("Section", { columns: lit(4) }, [node("Stat", { label: lit("A"), value: lit(1) }), node("Stat", { label: lit("B"), value: lit(2) })])]) });
    expect(tiles).toContain('class="dash-stats dash-stats-4"');
  });
  it("gives a row's Button its words from the row", () => {
    const out = html({ tree: tree([node("Table", { of: data(0), columns: lit([{ key: "name", label: "Post" }]) }, undefined,
      { row: node("Button", { action: lit("pause"), label: row("pause_label"), args: { args: { id: row("id") } } }) })], 1),
      data: { 0: ready([{ id: "p1", name: "Game night", pause_label: "Pause" }, { id: "p2", name: "Rules", pause_label: "Resume" }]) } });
    expect(out).toMatch(/<span>Pause<\/span>/);
    expect(out).toMatch(/<span>Resume<\/span>/);
  });
});

describe("the kit 4 parts mock", () => {
  it("draws both pages with their answers", () => {
    const book = kit4PartsBook(Date.UTC(2026, 10, 11));
    for (const page of KIT4_PARTS_TREES) {
      const states: Record<number, DataState> = {};
      page.data.forEach((fetch, index) => {
        try {
          const { value, mentions } = kit4PartsData(book, fetch.name);
          states[index] = { status: "ready", value, ...(mentions ? { mentions } : {}) };
        } catch {
          states[index] = failed();
        }
      });
      const out = html({ tree: page, data: states });
      expect(out).toContain("dash-page");
    }
    expect(KIT4_PARTS_TREES.map(page => page.kit)).toEqual([4, 4]);
  });
  it("answers like the server: a new order saved, a changed list refused, done words", () => {
    const book = kit4PartsBook();
    kit4PartsCall(book, "k4_move_replies", { ids: ["r5", "r1", "r2", "r3", "r4"] }, "owner");
    expect(book.replies.map(one => one.id)).toEqual(["r5", "r1", "r2", "r3", "r4"]);
    expect(() => kit4PartsCall(book, "k4_move_replies", { ids: ["r1", "r2"] }, "owner")).toThrow(/changed while you moved it/);
    expect(kit4PartsCall(book, "k4_pause", { id: "p1" }, "owner")).toEqual({ ok: true, done: "Paused Weekly game night." });
    expect(() => kit4PartsCall(book, "k4_threads", { on: true }, "owner")).toThrow(/Create Public Threads/);
  });
});
