import { describe, expect, it, vi } from "vitest";
import type { PageNode } from "@shared/pages";
import { fieldProblem, fieldsOf, initialOf, sentValue, type FieldSpec } from "./actions";
import { cellFlex, cellSize, contentWidth, fieldRoom, fitsAcross, rowLayout } from "./field-list";
import { PICTURE_PENDING } from "./field-picture";
import { formatPageValue } from "./format";
import type { PictureSource } from "./host";
import { modalShape } from "./modal";
import { isPictureId, pictureSrc } from "./pictures";
import { html, lit, ready, treeOf } from "./test-host";

vi.mock("sonner", async original => ({ ...(await original<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n", async () => {
  const real = await vi.importActual<typeof import("@/i18n")>("@/i18n");
  return { ...real, useI18n: () => ({ t: (message: string, values?: Record<string, string | number>) => real.formatMessage(message, values) }) };
});

/** Kit 5, round 2: the spec's §4 small parts, §5 renderer fixes, the Modal part and the picture field. */

const row = (...path: string[]) => ({ row: path }) as never;
const data = (index: number, ...path: Array<string | number>) => ({ data: index, path });
const node = (t: string, p: Record<string, unknown> = {}, c?: unknown[], extra: Record<string, unknown> = {}) => ({ t, p, ...(c ? { c } : {}), ...extra }) as unknown as PageNode;
const field = (p: Record<string, unknown>): PageNode => node("Field", Object.fromEntries(Object.entries(p).map(([key, value]) => [key, lit(value)])));
const text = (words: unknown[], p: Record<string, unknown> = {}) => node("Text", p, words);
const AT = "2026-11-21T01:30:00.000Z";
const PIC = "pic_abcdefghijklmnopqrstuvwxyz";

describe("times on a named clock (`zone`, spec §4)", () => {
  it("shows a date and a date with a time on the zone's clock, and the viewer's own without one", () => {
    expect(formatPageValue(AT, "datetime", "en-US", undefined, "America/New_York")).toBe("Nov 20, 2026, 8:30 PM");
    expect(formatPageValue(AT, "date", "en-US", undefined, "Asia/Tokyo")).toBe("Nov 21, 2026");
    expect(formatPageValue(AT, "datetime", "en-US", undefined, "UTC")).toBe("Nov 21, 2026, 1:30 AM");
  });
  it("draws a Text and a Stat on a literal, a setting's or the data's own zone; a zone that isn't one is the viewer's", () => {
    const out = html({
      tree: treeOf([
        text([data(0, "at")], { format: lit("datetime"), zone: lit("America/New_York") }),
        node("Stat", { label: lit("Next"), value: data(0, "at"), format: lit("datetime"), zone: data(0, "tz") }),
        text([data(0, "at")], { format: lit("datetime"), zone: { config: "tz" } }),
      ], [{ name: "server", args: {} }]),
      data: { 0: ready({ at: AT, tz: "Asia/Tokyo" }) }, config: { tz: "Not/AZone" },
    });
    expect(out).toContain("Nov 20, 2026, 8:30 PM");
    expect(out).toContain("Nov 21, 2026, 10:30 AM");
  });
  it("names a column's zone after its label, from the table's own answer, and leaves a relative time's unnamed", () => {
    const table = node("Table", { of: data(0, "rows"), columnZones: { args: { 0: data(0, "tz"), 1: lit("UTC"), 2: lit("UTC") } },
      columns: lit([{ key: "at", label: "Next post", format: "datetime" }, { key: "at", label: "Last post", format: "date" }, { key: "at", label: "Ago", format: "relative" }]) });
    const out = html({ tree: treeOf([table], [{ name: "posts", args: {} }]), data: { 0: ready({ tz: "America/New_York", rows: [{ at: AT }] }) } });
    expect(out).toMatch(/>Next post<span class="dash-th-zone"> · (<!-- -->)?New York time<\/span><\/th>/);
    expect(out).toMatch(/>Last post<span class="dash-th-zone"> · (<!-- -->)?UTC time<\/span><\/th>/);
    expect(out).toMatch(/>Ago<\/th>/);
    expect(out).toContain("Nov 20, 2026, 8:30 PM");
  });
  it("gives a Field its zone from the data its Form reads, as kit 4 did from a literal", () => {
    const form = node("Form", { action: lit("save") }, [node("Field", { name: lit("at"), label: lit("When"), type: lit("datetime"), zone: data(0, "tz"), default: data(0, "at") })]);
    const [at] = fieldsOf(form, { data: [{ tz: "America/New_York", at: AT }] });
    expect(at!.zone).toBe("America/New_York");
    expect(at!.initial).toBe("2026-11-20T20:30");
    const [bad] = fieldsOf(form, { data: [{ tz: "Mars/Olympus", at: AT }] });
    expect(bad!.zone).toBeUndefined();
  });
});

describe("`disabledUnless` and `highlight` (spec §4)", () => {
  const list = (template: PageNode, extra: Record<string, unknown> = {}) => node("List", { of: data(0), ...extra }, undefined, { row: template });
  it("fades a row's Button and Switch while the row's value is nothing", () => {
    const template = node("Section", {}, [text([row("name")]), node("Button", { action: lit("go"), label: lit("Go"), disabledUnless: row("ok") }),
      node("Switch", { action: lit("set"), label: lit("On"), value: row("on"), disabledUnless: row("ok") })]);
    const out = html({ tree: treeOf([list(template)], [{ name: "rows", args: {} }]), data: { 0: ready([{ id: 1, name: "A", ok: true, on: true }, { id: 2, name: "B", ok: false, on: true }]) } });
    const rows = out.split('<li class="dash-item').slice(1);
    expect(rows[0]).not.toMatch(/<button[^>]*disabled=""/);
    expect(rows[0]).not.toMatch(/role="switch"[^>]*disabled=""/);
    expect(rows[1]).toMatch(/<button[^>]*disabled=""[^>]*><span>Go<\/span>/);
    expect(rows[1]).toMatch(/role="switch"[^>]*disabled=""/);
  });
  it("lights the rows whose field is true, and marks each as the current one for a screen reader", () => {
    const rows = [{ id: 1, name: "Rin", me: false }, { id: 2, name: "Mika", flags: { me: true } }, { id: 3, name: "Dax", me: "yes" }];
    const out = html({ tree: treeOf([list(text([row("name")]), { highlight: lit("flags.me") }), node("Table", { of: data(0), highlight: lit("flags.me"), columns: lit([{ key: "name", label: "Name" }]) })], [{ name: "rows", args: {} }]), data: { 0: ready(rows) } });
    expect(out.match(/is-lit/g)).toHaveLength(2);
    expect(out).toMatch(/<li class="dash-item is-short is-lit" aria-current="true">.*?Mika/);
    expect(out).toMatch(/<tr role="row" class="is-lit" aria-current="true">.*?Mika/);
    // Old trees: no highlight, nothing lit.
    expect(html({ tree: treeOf([list(text([row("name")]))], [{ name: "rows", args: {} }]), data: { 0: ready(rows) } })).not.toContain("is-lit");
  });
});

describe("Texts and live parts in a Form (spec §4)", () => {
  const form = (...kids: PageNode[]) => node("Form", { action: lit("try") }, [field({ name: "message", label: "Message", type: "text" }), field({ name: "why", label: "Why", type: "boolean", default: true }), ...kids]);
  it("draws a Text where it is written among the fields, while its showIf holds", () => {
    const shown = html({ tree: treeOf([form(text([lit("Checked from the top.")], { showIf: lit({ key: "why", equals: true }) }))]) });
    expect(shown).toMatch(/Message<\/label>.*Why<\/span>.*<div class="dash-form-text"><p[^>]*><span>Checked from the top\.<\/span><\/p><\/div>/s);
    const hidden = html({ tree: treeOf([form(text([lit("Checked from the top.")], { showIf: lit({ key: "why", equals: false }) }))]) });
    expect(hidden).not.toContain("Checked from the top.");
  });
  it("asks a live Text's and Tag's fetch with what the form would send, and draws their answer where written", () => {
    const sent: Array<{ name: string; args: Record<string, unknown> | null }> = [];
    const tree = treeOf([form(node("Tag", { live: lit(true), text: data(0, "label"), tone: data(0, "tone") }), text([data(0, "answer")], { live: lit(true) }))],
      [{ name: "test", args: { message: lit("") } }]);
    const out = html({ tree, sent, byArgs: { [JSON.stringify({ why: true })]: ready({ label: "Nothing answers", tone: "warning", answer: "No trigger matches." }) } });
    expect(sent).toContainEqual({ name: "test", args: { why: true } });
    expect(out).toMatch(/<div class="dash-form-live" role="status"><span class="dash-tag[^"]*"[^>]*>.*Nothing answers/);
    expect(out).toContain("No trigger matches.");
    // A form that tries something (its fields start empty or fixed): never "Not saved yet".
    expect(out).not.toContain("Not saved yet");
  });
  it("puts a live Modal in the preview beside the fields, as a live Message, and hides one whose showIf fails", () => {
    const modal = { title: "Bug report", fields: [{ id: "what", label: "What happened?", style: "paragraph" }] };
    const tree = treeOf([form(node("Modal", { of: data(0), live: lit(true) }))], [{ name: "dialog", args: {} }]);
    const out = html({ tree, data: { 0: ready(modal) } });
    expect(out).toContain('class="dash-form dash-card has-preview"');
    expect(out).toMatch(/<aside class="dash-form-preview".*<div class="dash-form-preview-box is-modal"><div role="group" aria-label="Bug report" class="dash-dmo">/s);
    const hidden = treeOf([form(node("Modal", { of: data(0), live: lit(true), showIf: lit({ key: "why", equals: false }) }))], [{ name: "dialog", args: {} }]);
    expect(html({ tree: hidden, data: { 0: ready(modal) } })).not.toContain("has-preview");
  });
});

describe("a Discord form (`<Modal>`)", () => {
  const FORM = {
    title: "Apply to join the team",
    fields: [
      { type: "text", content: "A <@&1181000000000000001> reads it. Ask <@218340561972840000> in <#1180000000000000053>." },
      { id: "name", label: "Your name", placeholder: "As in game" },
      { id: "why", label: "Why?", description: "A few sentences.", style: "paragraph", required: false, value: "I like helping." },
      { id: "age", label: "Age", type: "select", options: [{ label: "13–15", value: "a" }, { label: "16+", value: "b", default: true }] },
      { id: "mode", label: "Mode", type: "radio", options: [{ label: "Adventure", value: "a", default: true }, { label: "Creative", value: "c" }] },
      { id: "extra", label: "Ignored: a form has five parts at most", type: "checkbox" },
    ],
  };
  it("reads a form: its title and up to five parts it can draw, Discord's must on every input unless it says otherwise", () => {
    const shape = modalShape(FORM)!;
    expect(shape.title).toBe("Apply to join the team");
    expect(shape.parts.map(part => part.k)).toEqual(["text", "input", "input", "select", "radio"]);
    expect(shape.parts[1]).toMatchObject({ required: true, placeholder: "As in game", paragraph: false });
    expect(shape.parts[2]).toMatchObject({ required: false, paragraph: true, value: "I like helping.", description: "A few sentences." });
    expect(shape.parts[3]).toMatchObject({ chosen: ["16+"] });
    expect(modalShape({ title: "", fields: [] })).toBeNull();
    expect(modalShape("Apply")).toBeNull();
    expect(modalShape({ title: "x", fields: [{ type: "mystery", label: "?" }] })).toBeNull();
  });
  it("draws it on the page with its title, its fields, inert Cancel and Submit, and mentions that name no one", () => {
    const out = html({ tree: treeOf([node("Modal", { of: data(0) })], [{ name: "form", args: {} }]), data: { 0: ready({ ...FORM, mentions: undefined }) } });
    expect(out).toContain('<div role="group" aria-label="Apply to join the team" class="dash-dmo">');
    expect(out).toContain('<div class="dash-dmo-label is-required"><bdi>Your name</bdi></div>');
    expect(out).toContain('<div class="dash-dmo-box is-empty"><bdi>As in game</bdi></div>');
    expect(out).toContain('<div class="dash-dmo-box is-long"><bdi>I like helping.</bdi></div>');
    expect(out).toMatch(/<span class="dash-dmo-btn is-cancel">Cancel<\/span><span class="dash-dmo-btn is-submit">Submit<\/span>/);
    expect(out).not.toMatch(/<button[^>]*>Submit/);
    // No names: plain pills of their kind.
    expect(out).toContain("@<bdi>role</bdi>");
    expect(out).toContain("@<bdi>member</bdi>");
    expect(out).toMatch(/<svg[^>]*class="[^"]*dash-dcm-mention-icon"[^>]*>.*?<\/svg><bdi>channel<\/bdi>/);
  });
  it("draws a Window's form from its row", () => {
    const tree = treeOf([node("Window", { id: lit("w"), title: lit("Form") }, undefined, { row: node("Section", {}, [node("Modal", { of: row("form") })]) })]);
    // A Window is drawn only once a row opens it; the tree itself draws nothing for it.
    expect(html({ tree })).not.toContain("dash-dmo");
  });
});

describe("the picture field (spec-pictures.md)", () => {
  const spec = (more: Partial<FieldSpec> = {}): FieldSpec => ({ name: "banner", label: "Banner", type: "picture", initial: "", choices: [], multiline: false, required: false, multiple: false, ...more });
  const t = (source: string) => source;
  it("holds a picture's id, sends it, and sends nothing for an empty field or one still uploading", () => {
    expect(isPictureId(PIC)).toBe(true);
    expect(isPictureId("https://cdn.discordapp.com/attachments/1/2/banner.png")).toBe(false);
    expect(initialOf("picture", false, PIC, [], undefined, "UTC")).toBe(PIC);
    expect(initialOf("picture", false, "https://example.com/old.png", [], undefined, "UTC")).toBe("");
    expect(sentValue(spec(), PIC)).toEqual({ has: true, value: PIC });
    expect(sentValue(spec(), "")).toEqual({ has: false });
    expect(sentValue(spec(), PICTURE_PENDING)).toEqual({ has: false });
    expect(fieldProblem(spec({ required: true }), "", t)).toBe("This field is required.");
    expect(fieldProblem(spec(), PICTURE_PENDING, t)).toBe("Wait for the picture to upload.");
    expect(fieldProblem(spec({ required: true }), PIC, t)).toBeUndefined();
  });
  it("loads a picture only from its signed link on the page's picture host", () => {
    expect(pictureSrc("https://pics.example/p/x.png?sig=1", "pics.example")).toBe("https://pics.example/p/x.png?sig=1");
    for (const url of ["http://pics.example/p/x.png", "https://evil.example/p/x.png", "https://pics.example:8443/x.png", "https://a:b@pics.example/x.png", "javascript:alert(1)"]) expect(pictureSrc(url, "pics.example")).toBeNull();
    expect(pictureSrc("https://pics.example/p/x.png", undefined)).toBeNull();
  });
  const formWith = (more: Record<string, unknown> = {}) => treeOf([node("Form", { action: lit("save") }, [node("Field", { name: lit("banner"), label: lit("Banner"), type: lit("picture"), default: data(0, "banner"), ...more })])], [{ name: "card", args: {} }]);
  const source = (on = true): PictureSource => ({ on, useList: () => ({ loading: false, error: null, retry: () => {} }), upload: async () => { throw new Error("no"); }, remove: async () => {} });
  it("says upload isn't on, with no button, when the server keeps it off or the host has none", () => {
    for (const host of [{}, { pictures: source(false) }]) {
      const out = html({ tree: formWith(), data: { 0: ready({ banner: "" }) }, ...host });
      expect(out).toContain('<p id="');
      expect(out).toContain("Picture upload isn&#x27;t on yet.");
      expect(out).not.toContain("dash-picture-drop");
    }
  });
  it("is a drop area with the server's pictures a press away when empty", () => {
    const out = html({ tree: formWith(), data: { 0: ready({ banner: "" }) }, pictures: source() });
    expect(out).toMatch(/<div class="dash-picture-drop">.*<button id="[^"]+" type="button" class="dash-picture-upload"[^>]*>Upload a picture<\/button>/s);
    expect(out).toContain(">or pick one this server has</button>");
    expect(out).toContain('accept="image/png,image/jpeg,image/webp,image/gif"');
  });
  it("shows its picture from the answer's signed link, with Change and Remove", () => {
    const tree = formWith();
    const out = html({ tree, data: { 0: { status: "ready", value: { banner: PIC }, pictures: { [PIC]: "https://pics.example/p/1.png?sig=a" } } }, pictures: source(), pictureHost: "pics.example" });
    expect(out).toContain('<img src="https://pics.example/p/1.png?sig=a"');
    expect(out).toMatch(/>Change<\/button>.*>Remove<\/button>/s);
    // A link on another host is not shown.
    const elsewhere = html({ tree, data: { 0: { status: "ready", value: { banner: PIC }, pictures: { [PIC]: "https://evil.example/1.png" } } }, pictures: source(), pictureHost: "pics.example" });
    expect(elsewhere).not.toContain("evil.example");
  });
  it("draws a picture id in a message's embed from its signed link, and anything else as before", () => {
    const message = node("Message", { of: data(0) });
    const value = { embeds: [{ title: "Hi", image: { url: PIC } }] };
    const out = html({ tree: treeOf([message], [{ name: "card", args: {} }]), data: { 0: { status: "ready", value, pictures: { [PIC]: "https://pics.example/p/1.png?sig=a" } } }, pictureHost: "pics.example" });
    expect(out).toContain('src="https://pics.example/p/1.png?sig=a"');
    const unsigned = html({ tree: treeOf([message], [{ name: "card", args: {} }]), data: { 0: ready(value) }, pictureHost: "pics.example" });
    expect(unsigned).not.toContain("pics.example");
  });
});

describe("FieldList cells sized by their fields' `max` (§5)", () => {
  const text = (max?: number, multiline = false): FieldSpec => ({ name: "x", label: "X", type: "text", initial: "", choices: [], multiline, required: false, multiple: false, ...(max ? { max } : {}) });
  it("gives a short field less room than a long one, and a long one a line of its own", () => {
    expect(fieldRoom(text(24))).toBeLessThan(fieldRoom(text(40)));
    expect(fieldRoom(text(40))).toBeLessThan(fieldRoom(text()));
    expect(fieldRoom(text(300))).toBe(Infinity);
    expect(fieldRoom(text(40, true))).toBe(Infinity);
    expect(cellSize(text(24))).toEqual({ basis: 120, grows: true, line: false });
  });
  it("puts a name and a roll side by side where kit 4 stacked them", () => {
    expect(fitsAcross([text(24), text(40)].map(field => cellSize(field)), 420)).toBe(true);
    expect(fitsAcross([text(), text()].map(field => cellSize(field)), 420)).toBe(false);
  });
});

describe("FieldList cells never cut their own words (kit 5, round 3: critic 1, items 2 and 6)", () => {
  const text = (max?: number): FieldSpec => ({ name: "x", label: "X", type: "text", initial: "", choices: [], multiline: false, required: false, multiple: false, ...(max ? { max } : {}) });
  const select = (...labels: string[]): FieldSpec => ({ ...text(), type: "select", choices: labels.map(label => ({ label, value: label })) });
  it("sizes words by the longest a row holds, never under their room", () => {
    // 8.6px a letter where there is no canvas, and the box's 28px.
    expect(contentWidth(text(40), ["1d20+5 then 3d6", "8d6", ""])).toBeCloseTo(15 * 8.6 + 28);
    expect(cellSize(text(40), contentWidth(text(40), ["1d20+5 then 3d6"])).basis).toBe(Math.ceil(15 * 8.6 + 28));
    expect(cellSize(text(40), contentWidth(text(40), ["8d6"])).basis).toBe(144);
    expect(contentWidth(text(), ["画像"])).toBe(2 * 16 + 28);
  });
  it("holds a select at its longest choice's width, 120 to 240px", () => {
    expect(cellSize(select("Short", "Long"), contentWidth(select("Short", "Long"), [])).basis).toBe(120);
    expect(cellSize(select("Pick one of three"), contentWidth(select("Pick one of three"), [])).basis).toBe(Math.ceil(17 * 8.6 + 56));
    expect(cellSize(select("Pick one of the three long ones"), contentWidth(select("Pick one of the three long ones"), [])).basis).toBe(240);
    expect(cellFlex(cellSize(select("Short", "Long")))).toEqual({ flex: "0 1 120px" });
  });
  it("keeps a question and its answer on one line with room, and wraps the answer, never the grip and bin, without", () => {
    const question = cellSize(text(45), 226), answer = cellSize(select("Short", "Long"));
    // A row's window at 1440 (550px of list): side by side, the question growing.
    expect(rowLayout([question, answer], 550)).toEqual({ across: true, compact: false });
    // A form's column at 1100 (388px): round 5, under 480px the question takes the row's width, the grip and the bin
    // over it (kit 4's narrow rows), the answer under it.
    expect(rowLayout([question, answer], 388)).toEqual({ across: false, compact: true });
    // A roll of 15 characters on a phone (324px): round 5, words would have under 270px beside the grip and the bin,
    // so those go over the boxes, which get the row's width (kit 4's phone rows).
    expect(rowLayout([cellSize(text(24), 132), cellSize(text(40), 158)], 324)).toEqual({ across: false, compact: true });
    // Words wider than the room beside them: the grip and the bin go on a line at the row's top.
    expect(rowLayout([cellSize(text(45), 250), answer], 324)).toEqual({ across: false, compact: true });
  });
});
