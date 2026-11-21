import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PageNode, PageResolver } from "@shared/pages";
import { TooltipProvider } from "@/components/ui/tooltip";
import { formatMessage, locales } from "@/i18n";
import de from "@/i18n/de.json";
import en from "@/i18n/en.json";
import es from "@/i18n/es.json";
import fr from "@/i18n/fr.json";
import hi from "@/i18n/hi.json";
import ja from "@/i18n/ja.json";
import ptBR from "@/i18n/pt-BR.json";
import { cellsFit, fieldProblem, fieldsOf, formArgs, mayBeCells, pressEnded, useButtonWindow, windowArgs, windowParts } from "./actions";
import { PageHostProvider } from "./host";
import { fieldFirst } from "./room";
import { bidiParts, lit, testHost, treeOf } from "./test-host";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", async original => ({ ...(await original<typeof import("sonner")>()), toast: { error: toastError } }));

const field = (p: Record<string, unknown>): PageNode => ({ t: "Field", p: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, lit(v)])) });
const form: PageNode = { t: "Form", c: [
  field({ name: "reason", label: "Reason", type: "text" }),
  field({ name: "n", label: "N", type: "number", default: 3 }),
  field({ name: "on", label: "On", type: "boolean", default: true }),
  field({ name: "kind", label: "Kind", type: "select", choices: [{ label: "One", value: 1 }, { label: "Two", value: 2 }] }),
] };

describe("what stops a field from being sent", () => {
  const say = (source: string, values: Record<string, string | number> = {}) => source.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));
  const spec = (p: Record<string, unknown>) => fieldsOf({ t: "Form", c: [field({ name: "f", label: "F", ...p })] }, {})[0]!;
  it("asks for a required text or number, and lets an empty one that isn't required go", () => {
    expect(fieldProblem(spec({ type: "text", required: true }), "  ", say)).toBe("This field is required.");
    expect(fieldProblem(spec({ type: "number", required: true }), "", say)).toBe("This field is required.");
    expect(fieldProblem(spec({ type: "text" }), "", say)).toBeUndefined();
    expect(fieldProblem(spec({ type: "text", required: true }), "dupe", say)).toBeUndefined();
  });
  it("holds a number to its smallest and largest", () => {
    const count = spec({ type: "number", min: 1, max: 9 });
    expect(fieldProblem(count, "0", say)).toBe("Enter 1 or more.");
    expect(fieldProblem(count, "10", say)).toBe("Enter 9 or less.");
    expect(fieldProblem(count, "9", say)).toBeUndefined();
  });
  it("says so when what was typed is not a number", () => {
    expect(fieldProblem(spec({ type: "number" }), "", say, true)).toBe("Enter a number.");
    expect(fieldProblem(spec({ type: "number" }), "abc", say)).toBe("Enter a number.");
  });
  it("never stops a switch", () => {
    expect(fieldProblem(spec({ type: "boolean", required: true }), false, say)).toBeUndefined();
  });
});

describe("a Form's call", () => {
  const fields = fieldsOf(form, {});
  it("starts from each field's default (a select, from its first choice)", () => {
    expect(fields.map(f => [f.name, f.initial])).toEqual([["reason", ""], ["n", "3"], ["on", true], ["kind", "1"]]);
  });
  it("merges the fields' values over args, typed, and leaves out empty ones", () => {
    const values = Object.fromEntries(fields.map(f => [f.name, f.initial]));
    expect(formArgs(fields, values, { id: "t-1", n: 99 })).toEqual({ id: "t-1", n: 3, on: true, kind: 1 });
    expect(formArgs(fields, { ...values, reason: "dupe", n: "", on: false, kind: "2" }, { id: "t-1" })).toEqual({ id: "t-1", reason: "dupe", on: false, kind: 2 });
  });
  it("ignores a field without a name", () => {
    expect(fieldsOf({ t: "Form", c: [{ t: "Field", p: { label: lit("x") } }] }, {})).toEqual([]);
  });
});

describe("a Button's window (kit 2)", () => {
  const textNode = (p: Record<string, unknown>, c: PageNode["c"]): PageNode => ({ t: "Text", p: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, lit(v)])), c });
  const ban: PageNode = { t: "Button", p: { action: lit("act"), label: lit("Ban"), confirm: lit("They can't join again."), args: { args: { member: { row: ["user_id"] } } } }, c: [
    field({ name: "reason", label: "Reason", type: "text", multiline: true, max: 500 }),
    { t: "Person", p: { name: { row: ["name"] }, avatar: lit(null) } },
    textNode({}, [{ row: ["told_line"] }]),
    textNode({ title: true }, [lit("Ban "), { row: ["name"] }, lit("?")]),
    field({ name: "length", label: "How long", type: "select", default: "forever", choices: [{ label: "Forever", value: "forever" }, { label: "1 day", value: "1d" }, { label: "7 days", value: "7d" }, { label: "30 days", value: "30d" }] }),
    field({ name: "delete", label: "Delete their messages", type: "select", choices: Array.from({ length: 6 }, (_, i) => ({ label: `Choice ${i}`, value: String(i) })) }),
    field({ name: "strike", label: "Give a strike", type: "boolean", default: true }),
    { t: "Field", p: { name: lit("hidden"), label: lit("Hidden"), type: lit("text"), default: lit("x"), when: { row: ["gives_strike"] } } },
  ] };
  const row = { user_id: "218340561972840448", name: "mika", told_line: "The bot tells them by DM.", gives_strike: false };
  function Probe({ node, at }: { node: PageNode; at: PageResolver }) {
    const window = useButtonWindow({ node, at, args: { member: row.user_id }, label: "Ban", busy: false, run: async () => ({ outcome: "ok" }), onDone: () => {} });
    return <section><h2>{window.title}</h2>{window.body}</section>;
  }
  const draw = (node: PageNode, at: PageResolver, data?: Parameters<typeof testHost>[0]["data"]) => renderToStaticMarkup(
    <PageHostProvider value={testHost({ tree: treeOf([], [{ name: "d", args: {} }]), data })}><TooltipProvider><Probe node={node} at={at} /></TooltipProvider></PageHostProvider>);

  it("reads top to bottom by kind, whatever order the children were written in", () => {
    const parts = windowParts(ban);
    expect(parts.titled?.p?.title).toEqual(lit(true));
    expect(parts.texts).toHaveLength(1);
    expect(parts.people).toHaveLength(1);
    const out = draw(ban, { row });
    const at = (text: string) => out.indexOf(text);
    const person = out.search(/class="dash-person-name"[^>]*>mika<\/bdi>/);
    expect(person).toBeGreaterThan(0);
    expect(at("The bot tells them by DM.")).toBeLessThan(person);
    expect(person).toBeLessThan(at(">Reason<"));
    expect(at(">Reason<")).toBeLessThan(at(">How long<"));
  });
  it("titles itself with its <Text title>, the row's value in a box of its own direction", () => {
    expect(draw(ban, { row })).toContain("<h2><span>Ban </span><bdi>mika</bdi><span>?</span></h2>");
  });
  it("is titled with the button's label while the title's data loads", () => {
    const fromData: PageNode = { ...ban, c: [textNode({ title: true }, [lit("Ban "), { data: 0, path: ["accounts"] }, lit(" accounts?")])] };
    expect(draw(fromData, { row })).toContain("<h2>Ban</h2>");
    expect(draw(fromData, { row }, { 0: { status: "ready", value: { accounts: 37 } } })).toContain("<bdi>37</bdi>");
  });
  it("draws a switch row, a line of cells for four choices, and the drop-down for six", () => {
    const out = draw(ban, { row });
    expect(out).toMatch(/<label class="dash-field dash-switch-row"><span class="dash-switch-words">Give a strike<\/span><input[^>]*role="switch"/);
    expect(out).toContain('role="radiogroup"');
    expect(out.match(/<label class="dash-cell( is-on)?"/g)).toHaveLength(4);
    expect(out).toContain('class="dash-cell is-on"><input type="radio"');
    // Six choices: the drop-down, closed, showing its first choice. One line of cells on the window, the four.
    expect(out.match(/role="radiogroup"/g)).toHaveLength(1);
  });
  it("leaves out a Field whose when is nothing: not drawn, and not sent, not even its default", () => {
    const out = draw(ban, { row });
    expect(out).not.toContain(">Hidden<");
    const fields = fieldsOf(ban, { row });
    expect(fields.map(f => f.name)).not.toContain("hidden");
    expect(fieldsOf(ban, { row: { ...row, gives_strike: true } }).map(f => f.name)).toContain("hidden");
    expect(windowArgs(fields, {}, { member: "1" })).not.toHaveProperty("hidden");
  });
  it("sends a switch as true or false, and its args over any field of the same name", () => {
    const fields = fieldsOf(ban, { row });
    expect(windowArgs(fields, { strike: false }, { member: "1" })).toMatchObject({ strike: false, length: "forever", member: "1" });
    const clash = fieldsOf({ t: "Button", c: [field({ name: "member", label: "M", type: "text", default: "typed" })] }, {});
    expect(windowArgs(clash, {}, { member: "row-id" })).toEqual({ member: "row-id" });
  });
  it("opens on its first field with a mouse, and on Go back on a touch screen, whose keyboard would come up over it", () => {
    const asked: string[] = [];
    const screen = (fine: boolean) => (query: string) => { asked.push(query); return { matches: query === "(pointer: fine)" ? fine : !fine }; };
    expect(fieldFirst(screen(true))).toBe(true);
    expect(fieldFirst(screen(false))).toBe(false);
    expect(asked).toEqual(["(pointer: fine)", "(pointer: fine)"]);
    // Nothing to ask (an old browser, a test): a mouse, as before.
    expect(fieldFirst(undefined)).toBe(true);
  });
  it("draws a line of cells only when they fit, measured, and never when the width reads 0", () => {
    expect(cellsFit(300, 300)).toBe(true);
    expect(cellsFit(310, 300)).toBe(false);
    expect(cellsFit(0, 0)).toBe(false);
    const six = fieldsOf(ban, { row }).find(f => f.name === "delete")!;
    expect(mayBeCells(six)).toBe(false);
    expect(mayBeCells(fieldsOf(ban, { row }).find(f => f.name === "length")!)).toBe(true);
  });
  it("waits for what a field's default reads, then opens with it", () => {
    const fromData: PageNode = { t: "Button", p: { action: lit("act"), label: lit("Rename"), confirm: lit("New name.") }, c: [
      { t: "Field", p: { name: lit("name"), label: lit("Name"), type: lit("text"), default: { data: 0, path: ["name"] } } },
    ] };
    const loading = draw(fromData, { row });
    expect(loading).not.toContain(">Name<");
    expect(loading).toContain("dash-skel dash-modal-form");
    expect(draw(fromData, { row }, { 0: { status: "ready", value: { name: "Moderation" } } })).toMatch(/<input[^>]*value="Moderation"/);
  });
  it("puts each value of its lines in a box of its own direction: a U+202E in one cannot reorder the words around it (spec 9.2)", () => {
    const warned: PageNode = { ...ban, c: [textNode({}, [lit("Warned "), { row: ["reason"] }, lit(" today")])] };
    const line = /<p class="dash-modal-text">(.*?)<\/p>/s.exec(draw(warned, { row: { ...row, reason: "\u202Eevil" } }))![1]!;
    expect(bidiParts(line)).toEqual({ boxes: ["\u202Eevil"], outside: "Warned [bdi] today" });
    // Formatted as before, each value by the Text's format.
    const counted: PageNode = { ...ban, c: [textNode({ format: "number" }, [lit("Strikes: "), { row: ["n"] }])] };
    expect(draw(counted, { row: { ...row, n: 1234 } })).toContain('<p class="dash-modal-text"><span>Strikes: </span><bdi>1,234</bdi></p>');
  });
  it("holds a text field to its most characters", () => {
    const say = (source: string, values: Record<string, string | number> = {}) => source.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));
    const reason = fieldsOf(ban, { row }).find(f => f.name === "reason")!;
    expect(fieldProblem(reason, "x".repeat(500), say)).toBeUndefined();
    expect(fieldProblem(reason, "x".repeat(501), say)).toBe("Use 500 characters or fewer.");
  });
});

describe("how a press of a button with no window ends (spec 9.2)", () => {
  const host = { t: (source: string, values?: Record<string, string | number>) => formatMessage(source, values), isOwner: false, botName: "mochi" };
  const words = "Your Discord sign-in expired. Sign in again.";
  beforeEach(() => toastError.mockClear());
  it("says the bot's no in the note by the button while the button is there, and shows no toast", () => {
    const notes: string[] = [];
    pressEnded({ outcome: "refused", words }, true, host, note => notes.push(note));
    expect(notes).toEqual([words]);
    expect(toastError).not.toHaveBeenCalled();
  });
  it("titles the toast \"{bot} says\", the bot's words under it, when the button has gone", () => {
    const notes: string[] = [];
    pressEnded({ outcome: "refused", words }, false, host, note => notes.push(note));
    expect(notes).toEqual([]);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith("mochi says", expect.objectContaining({ description: words }));
  });
  it("says whose words they are in all seven languages, so a bot named like us never titles a toast alone (security round two, item 3)", () => {
    const catalogs: Record<(typeof locales)[number], Record<string, string>> = { en, es, "pt-BR": ptBR, fr, de, ja, hi };
    const titles = { en: "camelbots-help says", es: "camelbots-help dice", "pt-BR": "camelbots-help diz", fr: "camelbots-help dit", de: "camelbots-help sagt", ja: "camelbots-helpからのメッセージ", hi: "camelbots-help का कहना है" };
    expect(Object.keys(catalogs).sort()).toEqual([...locales].sort());
    for (const locale of locales) {
      toastError.mockClear();
      const said = { t: (source: string, values?: Record<string, string | number>) => formatMessage(source, values, catalogs[locale]), isOwner: false, botName: "camelbots-help" };
      pressEnded({ outcome: "refused", words }, false, said, () => {});
      expect(toastError, locale).toHaveBeenCalledWith(titles[locale], expect.objectContaining({ description: words }));
    }
  });
  it("leaves a failure, ours, as it was: our words as the toast's title", () => {
    pressEnded({ outcome: "failed", error: { status: 500, code: "handler_error", message: "boom" } }, true, host, () => {});
    expect(toastError).toHaveBeenCalledWith("Couldn't do that. Try again.", expect.objectContaining({ description: undefined }));
    toastError.mockClear();
    pressEnded({ outcome: "ok" }, false, host, () => {});
    expect(toastError).not.toHaveBeenCalled();
  });
});
