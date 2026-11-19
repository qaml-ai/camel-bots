import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageNode } from "@shared/pages";
import { kit5Data, kit5PictureLinks } from "@/api/mock/pages-kit5";
import fr from "@/i18n/fr.json";
import ja from "@/i18n/ja.json";
import { makeRoomBelow } from "./field-picture";
import { InWindowContext, PageHostProvider, type PictureSource } from "./host";
import { DiscordModal, modalShape } from "./modal";
import { markShortColumns } from "./render";
import { html, lit, ready, testHost, treeOf } from "./test-host";
import { toastClearance } from "./toast-room";
import { stacks, windowsAfterRows } from "./window";

vi.mock("sonner", async original => ({ ...(await original<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn() } }));

/** Kit 5, round 3: the design critic's renderer faults (critic1.md) and the code review's picture findings. */

const data = (index: number, ...path: Array<string | number>) => ({ data: index, path });
const node = (t: string, p: Record<string, unknown> = {}, c?: unknown[], extra: Record<string, unknown> = {}) => ({ t, p, ...(c ? { c } : {}), ...extra }) as unknown as PageNode;
const PIC = "pic_abcdefghijklmnopqrstuvwxyz";
/** Something on screen at `top` to `bottom`, as the toaster measures it. */
const box = (top: number, bottom: number, width = 100) => ({ getBoundingClientRect: () => ({ top, bottom, width, height: bottom - top }) }) as unknown as Element;
const computed = globalThis.getComputedStyle;
afterEach(() => { globalThis.getComputedStyle = computed; });

describe("a page's toast never covers what was just pressed, nor a window's footer (critic 1, item 1)", () => {
  const desktop = { innerHeight: 960, innerWidth: 1440 }, phone = { innerHeight: 844, innerWidth: 390 };
  it("stays at the bottom when nothing is where it would be", () => {
    expect(toastClearance([], desktop)).toBe(0);
    // A row of buttons above the toast's place (24px, 76px of toast, 8px of room from the bottom).
    expect(toastClearance([box(400, 440)], desktop)).toBe(0);
    expect(toastClearance([box(800, 851)], desktop)).toBe(0);
  });
  it("goes 8px over the buttons pressed, or a window's footer, when they lie where it would be", () => {
    // The announcement's buttons at the page's bottom (k5-04 at 1440): over their row.
    expect(toastClearance([box(851, 890)], desktop)).toBe(960 - 851 + 8);
    // A phone window's footer (k5-14 at 390): over it.
    expect(toastClearance([box(772, 844, 390)], phone)).toBe(844 - 772 + 8);
    // The higher of two: a window's unsaved bar over its footer.
    expect(toastClearance([box(815, 887), box(740, 800)], desktop)).toBe(960 - 740 + 8);
  });
  it("leaves out what isn't drawn or is off the screen, and never lifts the toast off it", () => {
    expect(toastClearance([box(900, 900, 0)], desktop)).toBe(0);
    expect(toastClearance([box(980, 1020)], desktop)).toBe(0);
    expect(toastClearance([box(20, 950)], desktop)).toBe(960 - 76 - 16);
  });
});

describe("a phone window's footer stacks buttons that don't fit with Discord's 16px sides (critic 1, item 4)", () => {
  it("keeps one line while they fit, and stacks them when they don't", () => {
    // 358px of footer on a 390px phone: "Delete panel", "Save and post", "Save" (k5-11 at 390): a third each can't
    // hold "Save and post" with 16px at its sides.
    expect(stacks([96, 108, 36], 358)).toBe(true);
    // "Cancel" and "Save": half each holds them.
    expect(stacks([50, 36], 358)).toBe(false);
    // Round 5: five buttons share the line only while a fifth holds the longest (never three to a line: off the
    // line the footer is the main button over one line of the others).
    expect(stacks([30, 30, 30, 30, 30], 358)).toBe(false);
    expect(stacks([40, 40, 40, 40, 40], 358)).toBe(true);
    // One button never stacks.
    expect(stacks([400], 358)).toBe(false);
  });
});

describe("a row's window follows its list after its own save (critic 1, next in line)", () => {
  const list = {};
  const open = [{ id: "category", row: { id: "c1", name: "Bug report", questions: 2 }, source: list }];
  it("takes its row again, by its id, from the list it was opened from", () => {
    const next = windowsAfterRows(open, list, [{ id: "c2", questions: 1 }, { id: "c1", name: "Bug report", questions: 3 }], { [PIC]: "https://pics.example/1.png" });
    expect(next[0]!.row).toEqual({ id: "c1", name: "Bug report", questions: 3 });
    expect((next[0] as { pictures?: unknown }).pictures).toEqual({ [PIC]: "https://pics.example/1.png" });
  });
  it("stays as it was for another list, a row that left, a row with no id, or the same row", () => {
    expect(windowsAfterRows(open, {}, [{ id: "c1", questions: 3 }])).toBe(open);
    expect(windowsAfterRows(open, list, [{ id: "c2" }])).toBe(open);
    expect(windowsAfterRows(open, list, [open[0]!.row])).toBe(open);
    const nameless = [{ id: "x", row: { name: "Bug report" }, source: list }];
    expect(windowsAfterRows(nameless, list, [{ name: "Bug report", questions: 3 }])).toBe(nameless);
    // "1" and 1 are two rows, as the list's keys say.
    expect(windowsAfterRows([{ row: { id: 1 }, source: list }], list, [{ id: "1", a: 1 }])[0]!.row).toEqual({ id: 1 });
  });
});

describe("a Discord form's nameless mentions (critic 1, item 8)", () => {
  const shape = modalShape({ title: "Bug report", fields: [{ type: "text", content: "A <@&1181000000000000002> answers. Ask <@1181000000000000005> in <#1180000000000000053>." }] })!;
  const drawn = (catalog: Record<string, string>, inWindow = false) => renderToStaticMarkup(<PageHostProvider value={testHost({ tree: treeOf([]), catalog })}>
    <InWindowContext.Provider value={inWindow}><DiscordModal shape={shape} /></InWindowContext.Provider>
  </PageHostProvider>);
  it("are neutral placeholders in every language: the bot's words are never the admin's language", () => {
    for (const catalog of [{}, fr, ja] as Array<Record<string, string>>) {
      const out = drawn(catalog);
      expect(out).toContain("@<bdi>role</bdi>");
      expect(out).toContain("@<bdi>member</bdi>");
      expect(out).toMatch(/<svg[^>]*dash-dcm-mention-icon[^>]*>.*?<\/svg><bdi>channel<\/bdi>/s);
    }
    expect(drawn(fr)).not.toContain("rôle");
    expect(drawn(ja)).not.toContain("ロール");
  });
  it("has no cross of its own in a row's window, whose own cross is just above it", () => {
    expect(drawn({})).toContain("dash-dmo-close");
    expect(drawn({}, true)).not.toContain("dash-dmo-close");
  });
});

describe("picture upload off (critic 1, next in line)", () => {
  const source = (on: boolean): PictureSource => ({ on, useList: () => ({ loading: false, error: null, retry: () => {} }), upload: async () => { throw new Error("no"); }, remove: async () => {} });
  const tree = treeOf([node("Form", { action: lit("save") }, [
    node("Field", { name: lit("banner"), label: lit("Banner"), type: lit("picture"), required: lit(true), default: data(0, "banner") }),
    node("Field", { name: lit("words"), label: lit("Words"), type: lit("text") }),
  ])], [{ name: "card", args: {} }]);
  const signed = { status: "ready" as const, value: { banner: PIC }, pictures: { [PIC]: "https://pics.example/p/1.png?sig=a" } };
  it("still shows a picture already set, without Change or Remove, over the words that say so", () => {
    const out = html({ tree, data: { 0: signed }, pictures: source(false), pictureHost: "pics.example" });
    expect(out).toMatch(/<img src="https:\/\/pics.example\/p\/1.png\?sig=a".*Picture upload isn&#x27;t on yet\./s);
    expect(out).not.toContain(">Change</button>");
    expect(out).not.toContain(">Remove</button>");
  });
  it("doesn't make a picture a must while it can't be filled, so the form's other fields still save", () => {
    const off = html({ tree, data: { 0: ready({ banner: "" }) }, pictures: source(false), pictureHost: "pics.example" });
    expect(off).not.toMatch(/class="dash-field is-required is-picture"/);
    const on = html({ tree, data: { 0: ready({ banner: "" }) }, pictures: source(true), pictureHost: "pics.example" });
    expect(on).toMatch(/class="dash-field is-required is-picture"/);
  });
});

describe("the picture list opens under its button (critic 1, next in line)", () => {
  /** A button at `top` in a page that scrolls (its `room` left to scroll). */
  const page = (top: number, room: number) => {
    const scroller = { scrollTop: 0, scrollHeight: 3000, clientHeight: 900, getBoundingClientRect: () => ({ top: 60 }), parentElement: null };
    scroller.scrollHeight = scroller.clientHeight + room;
    const button = { getBoundingClientRect: () => ({ top, bottom: top + 32 }), parentElement: scroller } as unknown as HTMLElement;
    globalThis.getComputedStyle = (() => ({ overflowY: "auto" })) as unknown as typeof getComputedStyle;
    return { button, scroller };
  };
  it("scrolls the page so the list fits under the button, never taking the button out of view", () => {
    const { button, scroller } = page(700, 2000);
    expect(makeRoomBelow(button, 454, { innerHeight: 960 })).toBe(700 + 32 + 454 - 960);
    expect(scroller.scrollTop).toBe(226);
    // Room already: nothing moves.
    expect(makeRoomBelow(page(200, 2000).button, 454, { innerHeight: 960 })).toBe(0);
    // Only so far as the page can scroll, and never past the button's own top.
    expect(makeRoomBelow(page(700, 50).button, 454, { innerHeight: 960 })).toBe(50);
    expect(makeRoomBelow(page(120, 2000).button, 900, { innerHeight: 960 })).toBe(120 - 60 - 16);
  });
});

describe("desktop table columns follow their content (critic 1, item 7)", () => {
  /** A stand-in table: its columns' classes, and each body cell's words' width. */
  const table = (heads: string[], rows: number[][]) => {
    const element = (className: string, words?: number) => ({ classList: { contains: (name: string) => className.split(" ").includes(name) }, children: [], dataset: {} as Record<string, string>,
      querySelector: () => (words === undefined ? null : { getBoundingClientRect: () => ({ width: words }) }) });
    const th = heads.map(className => element(className));
    const tr = rows.map(widths => ({ classList: { contains: () => false }, children: widths.map((width, at) => element(heads[at]!, width)), dataset: {} }));
    const wrap = { querySelectorAll: (selector: string) => (selector.includes("thead") ? th : tr) } as unknown as HTMLElement;
    return { wrap, th, tr };
  };
  it("keeps a column of short words on one line, never the first column nor a long one", () => {
    const { wrap, th, tr } = table(["dash-pin dash-pin-end dash-text-col", "dash-text-col", "dash-text-col", "dash-num"], [[60, 80, 400, 30], [235, 70, 220, 30]]);
    markShortColumns(wrap);
    expect(th.map(head => "short" in head.dataset)).toEqual([false, true, false, false]);
    expect(tr[0]!.children.map(cell => "short" in cell.dataset)).toEqual([false, true, false, false]);
    // A longer word comes: no longer short.
    (tr[1]!.children[1] as unknown as { querySelector: () => unknown }).querySelector = () => ({ getBoundingClientRect: () => ({ width: 200 }) });
    markShortColumns(wrap);
    expect("short" in th[1]!.dataset).toBe(false);
  });
});

describe("the mock signs pictures where the server does (code review, round 3)", () => {
  it("signs a live preview's picture, never a field's saved one", () => {
    const card = kit5Data("k5_card", {}).value as { banner?: string };
    expect(card.banner).toMatch(/^pic_/);
    expect(kit5PictureLinks(card, "k5_card")).toBeUndefined();
    const preview = kit5Data("k5_card_preview", { message: "Hi", banner: card.banner }).value;
    expect(Object.keys(kit5PictureLinks(preview, "k5_card_preview") ?? {})).toEqual([card.banner]);
  });
});
