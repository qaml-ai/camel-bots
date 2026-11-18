import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { prunePage, type PageNode, type PageTree } from "@shared/pages";
import { KIT5_TREES } from "@/api/mock/pages-kit5";
import en from "@/i18n/en.json";
import fr from "@/i18n/fr.json";
import ja from "@/i18n/ja.json";
import { callQueue, formButtons, MOST_SUBMITS, resetsAfter, submitsOf } from "./actions";
import type { CallResult } from "./host";
import { KIT } from "./render";
import { html, lit, ready, treeOf } from "./test-host";
import { UnsavedBar } from "./unsaved-bar";
import { MOST_WINDOWS, openerOf, windowLayout, windowsAfterClose, windowsAfterOpen, windowsOf } from "./window";

vi.mock("sonner", async original => ({ ...(await original<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n", async () => {
  const real = await vi.importActual<typeof import("@/i18n")>("@/i18n");
  return { ...real, useI18n: () => ({ t: (message: string, values?: Record<string, string | number>) => real.formatMessage(message, values) }) };
});

/** Kit 5 (the kit 5 spec, sections 1 to 3): a Form's second buttons, a window opened over a window, a window's footer holding its Form's buttons. */

const row = (...path: string[]) => ({ row: path }) as never;
const data = (index: number, ...path: Array<string | number>) => ({ data: index, path });
const node = (t: string, p: Record<string, unknown> = {}, c?: unknown[], extra: Record<string, unknown> = {}) => ({ t, p, ...(c ? { c } : {}), ...extra }) as unknown as PageNode;
const field = (p: Record<string, unknown>): PageNode => node("Field", Object.fromEntries(Object.entries(p).map(([key, value]) => [key, lit(value)])));
const submit = (action: string, label: string, extra: Record<string, unknown> = {}) => node("Submit", { action: lit(action), label: lit(label), ...Object.fromEntries(Object.entries(extra).map(([key, value]) => [key, lit(value)])) });
const text = (words: string, p: Record<string, unknown> = {}) => node("Text", p, [lit(words)]);
const button = (label: string) => node("Button", { action: lit(`do_${label}`), label: lit(label) });
const form = (...kids: PageNode[]) => node("Form", { action: lit("save"), submit: lit("Save") }, [field({ name: "title", label: "Title", type: "text" }), ...kids]);
const labels = (buttons: ReadonlyArray<{ label: string }>) => buttons.map(one => one.label);

describe("a Form's second buttons (spec 1)", () => {
  const twice = form(submit("post", "Save and post"), submit("test", "Send me a test", { keep: true, confirm: "Send it to your DMs now?" }));
  it("are its Submits in the order written, then its own, last", () => {
    const buttons = formButtons(twice, { action: "save", submit: "Save" }, "Save");
    expect(labels(buttons)).toEqual(["Save and post", "Send me a test", "Save"]);
    expect(buttons.map(one => [one.key, one.method, one.primary])).toEqual([["submit-0", "post", false], ["submit-1", "test", false], ["form", "save", true]]);
    expect(buttons[1]).toMatchObject({ keep: true, confirm: "Send it to your DMs now?" });
    expect(buttons[0]).toMatchObject({ keep: false });
    expect(buttons[0]).not.toHaveProperty("confirm");
  });
  it("keeps the Form's own confirm on its own button", () => {
    expect(formButtons(form(), { action: "save", confirm: "Save it now?" }, "Save")).toEqual([{ key: "form", method: "save", label: "Save", confirm: "Save it now?", keep: false, primary: true }]);
  });
  it("draws two at most, and none with no method or no words", () => {
    const many = form(submit("a", "A"), node("Submit", { action: lit("b") }), node("Submit", { label: lit("C") }), submit("d", "D"), submit("e", "E"));
    expect(MOST_SUBMITS).toBe(2);
    expect(labels(submitsOf(many))).toEqual(["A", "D"]);
  });
  it("draws none in a row's one-line form: it has its own button only", () => {
    expect(labels(formButtons(twice, { action: "save" }, "Save", true))).toEqual(["Save"]);
  });
  it("resets the form after a call that worked, unless the button keeps what it shows", () => {
    const ok: CallResult = { outcome: "ok" }, no: CallResult = { outcome: "refused", words: "No." };
    expect(resetsAfter({ keep: false }, ok)).toBe(true);
    expect(resetsAfter({ keep: true }, ok)).toBe(false);
    expect(resetsAfter({ keep: false }, no)).toBe(false);
    expect(resetsAfter({ keep: false }, null)).toBe(false);
  });

  it("draws them in one row at the form's end: Submits grey, its own blurple and last, which alone sends the form", () => {
    const out = html({ tree: treeOf([twice]) });
    const acts = /<div class="dash-form-acts">(.*?)<\/div><\/form>/s.exec(out)?.[1] ?? "";
    expect([...acts.matchAll(/<span>([^<]+)<\/span>/g)].map(match => match[1])).toEqual(["Save and post", "Send me a test", "Save"]);
    const tags = [...acts.matchAll(/<button [^>]*>/g)].map(match => match[0]);
    expect(tags.map(tag => /data-variant="(\w+)"/.exec(tag)?.[1])).toEqual(["grey", "grey", "blurple"]);
    expect(tags.map(tag => /type="(\w+)"/.exec(tag)?.[1])).toEqual(["button", "button", "submit"]);
  });
  it("leaves a form with no Submit as it was: its one button straight after its fields", () => {
    const out = html({ tree: treeOf([form()]) });
    expect(out).not.toContain("dash-form-acts");
    expect(out).toMatch(/<\/div><button [^>]*type="submit"><span>Save<\/span><\/button><\/form>/);
  });
  it("in a row's form, draws its own button only", () => {
    const list = node("List", { of: data(0) }, undefined, { row: node("Section", {}, [text("x"), node("Form", { action: lit("note"), submit: lit("Add") }, [field({ name: "n", label: "N", type: "text" }), submit("post", "Post")])]) });
    const out = html({ tree: treeOf([list], [{ name: "rows", args: {} }]), data: { 0: ready([{ id: 1 }]) } });
    expect(out).toContain(">Add<");
    expect(out).not.toContain(">Post<");
  });
  it("is left out for a viewer who can't call its method; the Form stays. Without the Form's own method, the Form goes", () => {
    const page = (kids: PageNode[]): PageTree => ({ ...treeOf(kids), access: "member", methods: ["save", "post", "test"] });
    const access = { methods: { save: "member" as const, post: "guildAdmin" as const, test: "member" as const } };
    const kept = prunePage(page([twice]), "member", access)!;
    expect(labels(submitsOf(kept.root.c![0] as PageNode))).toEqual(["Send me a test"]);
    expect(JSON.stringify(kept)).not.toContain('"post"');
    const gone = prunePage(page([twice, text("hi")]), "member", { methods: { save: "guildAdmin" as const, post: "member" as const, test: "member" as const } })!;
    expect(gone.root.c!.some(kid => (kid as PageNode).t === "Form")).toBe(false);
  });
});

describe("one call at a time for a Form, each button with its own call id (spec 1)", () => {
  /** A host's call that waits until it is told how it ended. */
  function harness() {
    const sent: Array<{ method: string; args: Record<string, unknown>; id: string; end: (result: CallResult) => void }> = [];
    const busy: Array<string | null> = [];
    const queue = callQueue((method, args, id) => new Promise(end => sent.push({ method, args, id, end })), key => busy.push(key));
    return { sent, busy, queue };
  }
  it("sends each button's call to its own method with the form's values", async () => {
    const { sent, queue } = harness();
    const first = queue.run("submit-0", "post", { id: "p1", title: "Roles" });
    expect(sent.map(one => [one.method, one.args])).toEqual([["post", { id: "p1", title: "Roles" }]]);
    sent[0]!.end({ outcome: "ok" });
    await first;
    const second = queue.run("form", "save", { id: "p1", title: "Roles" });
    sent[1]!.end({ outcome: "ok" });
    await second;
    expect(sent[1]!.method).toBe("save");
    expect(sent[1]!.id).not.toBe(sent[0]!.id);
  });
  it("does nothing for a press while any of the form's calls runs, and says which runs", async () => {
    const { sent, busy, queue } = harness();
    const first = queue.run("submit-1", "test", {});
    expect(queue.running()).toBe("submit-1");
    expect(await queue.run("form", "save", {})).toBeNull();
    expect(await queue.run("submit-1", "test", {})).toBeNull();
    expect(sent).toHaveLength(1);
    sent[0]!.end({ outcome: "ok", done: "Sent." });
    expect(await first).toEqual({ outcome: "ok", done: "Sent." });
    expect(queue.running()).toBeNull();
    expect(busy).toEqual(["submit-1", null]);
  });
  it("keeps a button's id for its next press only when the answer was lost, so the server answers once", async () => {
    const { sent, queue } = harness();
    const lost = queue.run("submit-0", "post", {});
    sent[0]!.end({ outcome: "unknown", error: { status: 0, code: "network", message: "The answer was lost." } });
    await lost;
    // Another button: an id of its own.
    const other = queue.run("form", "save", {});
    sent[1]!.end({ outcome: "ok" });
    await other;
    expect(sent[1]!.id).not.toBe(sent[0]!.id);
    // The lost one again: the same id; then, answered, a new one.
    const again = queue.run("submit-0", "post", {});
    sent[2]!.end({ outcome: "ok" });
    await again;
    expect(sent[2]!.id).toBe(sent[0]!.id);
    const next = queue.run("submit-0", "post", {});
    sent[3]!.end({ outcome: "ok" });
    await next;
    expect(sent[3]!.id).not.toBe(sent[0]!.id);
  });
});

describe("a window opened over a window (spec 2)", () => {
  const has = (id: string) => id === "panel" || id === "category";
  it("opens from `opens` anywhere, as before, and from `opensOver` only in a window opened from the page", () => {
    expect(openerOf({ opens: "panel" }, 0, has)).toEqual({ id: "panel", over: false });
    expect(openerOf({ opens: "panel" }, 1, has)).toEqual({ id: "panel", over: false });
    expect(openerOf({ opensOver: "category" }, 1, has)).toEqual({ id: "category", over: true });
    expect(openerOf({ opensOver: "category" }, 0, has)).toBeNull();
    // In a window opened over another (a tree made by hand): rows open nothing, so there is never a third.
    expect(openerOf({ opensOver: "category" }, 2, has)).toBeNull();
    expect(openerOf({ opensOver: "gone" }, 1, has)).toBeNull();
  });
  it("keeps at most two: one from the page replaces them all; one over a window goes on top; closing one closes those over it", () => {
    const outer = { id: "panel" }, inner = { id: "category" }, other = { id: "panel" };
    expect(MOST_WINDOWS).toBe(2);
    expect(windowsAfterOpen([], outer, false)).toEqual([outer]);
    const two = windowsAfterOpen([outer], inner, true);
    expect(two).toEqual([outer, inner]);
    // The window under it is the same one, its edits with it.
    expect(two[0]).toBe(outer);
    expect(windowsAfterOpen(two, other, true)).toEqual([outer, inner]);
    expect(windowsAfterOpen([], inner, true)).toEqual([]);
    expect(windowsAfterOpen(two, other, false)).toEqual([other]);
    // Back, Escape, the cross: the top one closes; the one under it stays as it was.
    const back = windowsAfterClose(two, 1);
    expect(back).toEqual([outer]);
    expect(back[0]).toBe(outer);
    expect(windowsAfterClose(two, 0)).toEqual([]);
  });
  it("draws no row buttons for `opensOver` on the page, and keeps `opens` as before", () => {
    const window = node("Window", { id: lit("w"), title: lit("W") }, undefined, { row: text("hi") });
    const list = (p: Record<string, unknown>) => node("List", { of: data(0), ...p }, undefined, { row: node("Section", {}, [node("Text", {}, [row("name")])]) });
    const at = { 0: ready([{ id: "1", name: "mika" }]) };
    expect(html({ tree: treeOf([list({ opensOver: lit("w") }), window], [{ name: "rows", args: {} }]), data: at })).not.toContain("dash-open");
    expect(html({ tree: treeOf([list({ opens: lit("w") }), window], [{ name: "rows", args: {} }]), data: at })).toContain("dash-open");
  });
  it("the mock's ticket page: a category window that lists no window of its own", () => {
    const tickets = KIT5_TREES.find(one => one.id === "k5-tickets")!;
    const windows = windowsOf(tickets.root);
    expect([...windows.keys()]).toEqual(["panel", "category"]);
    expect(JSON.stringify(windows.get("panel")!.row)).toContain('"opensOver":{"lit":"category"}');
    expect(JSON.stringify(windows.get("category")!.row)).not.toMatch(/"opens(Over)?"/);
  });
  it("says where its arrow goes back to in every language", () => {
    expect(en["Back to {title}"]).toBe("Back to {title}");
    for (const catalog of [fr, ja] as Array<Record<string, string>>) {
      expect(catalog["Back to {title}"]).toContain("{title}");
      expect(catalog["Back to {title}"]).not.toBe("Back to {title}");
    }
  });
  it("draws a kit 5 tree with no reload line", () => {
    expect(KIT).toBeGreaterThanOrEqual(5);
    expect(html({ tree: { ...treeOf([text("hi")]), kit: 5 } })).not.toContain("dash-reload");
    expect(html({ tree: { ...treeOf([text("hi")]), kit: KIT + 1 } })).toContain("dash-reload");
  });
});

describe("a window's footer holds its Form's buttons (spec 3)", () => {
  const content = (...parts: PageNode[]) => node("Section", {}, parts);
  it("when its one Form ends it, before its Buttons", () => {
    const one = form(submit("post", "Save and post"));
    const layout = windowLayout(content(text("Panel", { title: lit(true) }), text("x"), one, button("Update"), button("Delete")));
    expect(layout.form).toBe(one);
    expect(layout.foot.map(kid => (kid.p?.label as { lit: string }).lit)).toEqual(["Update", "Delete"]);
    expect(layout.body.at(-1)).toBe(one);
  });
  it("when it ends the content's last Section with no title, and when it is all the content", () => {
    const one = form();
    const inner = windowLayout(content(text("Panel", { title: lit(true) }), node("Section", {}, [text("a"), one, button("Post")])));
    expect(inner.form).toBe(one);
    expect(inner.foot).toHaveLength(1);
    expect(windowLayout(one).form).toBe(one);
  });
  it("wherever it is: with parts after it, in a titled Section (round 5, the probe); not when there are two", () => {
    const after = form();
    expect(windowLayout(content(after, text("after"))).form).toBe(after);
    // The announcement's edit window: the Form, its last posts, then Delete: Save goes to the footer with Delete.
    const edit = form();
    const posts = node("Section", { title: lit("Last posts") }, [node("List", { of: data(0) }, undefined, { row: text("post") })]);
    const layout = windowLayout(content(edit, posts, button("Delete announcement")));
    expect(layout.form).toBe(edit);
    expect(layout.foot).toHaveLength(1);
    expect(layout.body).toEqual([edit, posts]);
    const titled = form();
    expect(windowLayout(content(text("a"), node("Section", { title: lit("Edit") }, [titled]))).form).toBe(titled);
    expect(windowLayout(content(form(), form())).form).toBeUndefined();
    // A form in a list's rows is the row's own: it doesn't count.
    const list = node("List", { of: data(0) }, undefined, { row: node("Form", { action: lit("note") }, [field({ name: "n", label: "N" })]) });
    const one = form();
    expect(windowLayout(content(list, one)).form).toBe(one);
  });
  it("leaves the layout of a window with no Form as it was", () => {
    const layout = windowLayout(content(text("Case", { title: lit(true) }), text("x"), button("Undo")));
    expect(layout).not.toHaveProperty("form");
    expect(layout.foot).toHaveLength(1);
  });
  it("keeps Reset in the window's unsaved changes bar, without a second Save changes", () => {
    const bar = (save: boolean) => renderToStaticMarkup(<UnsavedBar form="f" save={save} onReset={() => {}} />);
    expect(bar(true)).toContain("Save changes");
    expect(bar(false)).not.toContain("Save changes");
    expect(bar(false)).toContain(">Reset<");
    expect(bar(false)).toContain("You have unsaved changes.");
  });
});
