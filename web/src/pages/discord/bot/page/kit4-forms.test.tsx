import { describe, expect, it, vi } from "vitest";
import type { PageNode } from "@shared/pages";
import { bareConfirm, editsSaved, fieldProblem, fieldShows, fieldsOf, formArgs, formChanged, initialOf, invalidKey, listArgs, listsOf, MOST_WORDS, numberWidth, problemKey, rowValues, shownFields, submitOf, windowArgs, type ListRow } from "./actions";
import { QUARTER_HOURS } from "./dates";
import { addWords, wordsIn } from "./field-chips";
import { colourText, COLOUR_PRESETS, hexToHsv, hsvToHex, tickIsDark, typedWhole } from "./field-color";
import { customText, emojiMatches, readCustom } from "./field-emoji";
import { cellFlex, cellSize, fieldRoom, fitsAcross, fullLine, landing, moveRow, rowLayout } from "./field-list";
import { zoneWords } from "./field-date";
import { liveMessageOf } from "./form-preview";
import { dataIndexes, errorHeadline } from "./host";
import { widthMarks } from "./own-width";
import { html, lit, ready, treeOf } from "./test-host";
import { EMOJI_GROUPS } from "./emoji-data";

/** Kit 4's forms (the kit 4 spec, sections 1, 2, 4 and 6): FieldList, chips, showIf, colour, emoji, time, zone, hint, live preview. */

const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", async original => ({ ...(await original<typeof import("sonner")>()), toast: { success: vi.fn(), error: toastError } }));

const say = (source: string, values: Record<string, string | number> = {}) => source.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));
const field = (p: Record<string, unknown>): PageNode => ({ t: "Field", p: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, lit(v)])) });
const form = (...fields: PageNode[]): PageNode => ({ t: "Form", p: { action: lit("save") }, c: fields });
const spec = (p: Record<string, unknown>, zone = "UTC") => fieldsOf(form(field({ name: "f", label: "F", ...p })), {}, zone)[0]!;
const list = (p: Record<string, unknown>, ...fields: PageNode[]): PageNode => ({ t: "FieldList" as PageNode["t"], p: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, lit(v)])), c: fields });

describe("showIf (spec 2)", () => {
  const fields = fieldsOf(form(
    field({ name: "action", label: "Action", type: "select", choices: [{ label: "Delete", value: "delete" }, { label: "Time out", value: "timeout" }] }),
    field({ name: "length", label: "Length", type: "duration", required: true, showIf: { key: "action", equals: "timeout" } }),
    field({ name: "warn", label: "Warning", type: "text", showIf: { key: "action", equals: ["delete", "timeout"] } }),
    field({ name: "also", label: "Also", type: "select", multiple: true, choices: [{ label: "Links", value: "links" }, { label: "Invites", value: "invites" }] }),
    field({ name: "sites", label: "Sites", type: "text", multiple: true, showIf: { key: "also", equals: "links" } }),
    field({ name: "on", label: "On", type: "boolean" }),
    field({ name: "why", label: "Why", type: "text", default: "x", showIf: { key: "on", equals: true } }),
    field({ name: "count", label: "Count", type: "select", choices: [{ label: "One", value: 1 }, { label: "Two", value: 2 }] }),
    field({ name: "two", label: "Two", type: "text", default: "y", showIf: { key: "count", equals: 2 } }),
    field({ name: "lost", label: "Lost", type: "text", default: "z", showIf: { key: "nobody", equals: "x" } }),
  ), {});
  const named = (name: string) => fields.find(one => one.name === name)!;
  it("shows a field while the field it names holds one of its values", () => {
    expect(fieldShows(named("length"), fields, {})).toBe(false);
    expect(fieldShows(named("length"), fields, { action: "timeout" })).toBe(true);
    expect(fieldShows(named("warn"), fields, {})).toBe(true);
    expect(fieldShows(named("warn"), fields, { action: "timeout" })).toBe(true);
  });
  it("reads a select of several as 'is picked', a switch as true or false, a choice's number as its text", () => {
    expect(fieldShows(named("sites"), fields, { also: ["invites"] })).toBe(false);
    expect(fieldShows(named("sites"), fields, { also: ["invites", "links"] })).toBe(true);
    expect(fieldShows(named("why"), fields, {})).toBe(false);
    expect(fieldShows(named("why"), fields, { on: true })).toBe(true);
    expect(fieldShows(named("two"), fields, { count: "2" })).toBe(true);
    expect(fieldShows(named("two"), fields, { count: "1" })).toBe(false);
  });
  it("hides a field whose named field isn't there (pruned, or hidden by `when`)", () => {
    expect(fieldShows(named("lost"), fields, {})).toBe(false);
  });
  it("neither sends nor checks a hidden field, not even its default", () => {
    const sent = formArgs(fields, {}, {});
    expect(sent).not.toHaveProperty("length");
    expect(sent).not.toHaveProperty("why");
    expect(sent).not.toHaveProperty("sites");
    expect(sent).toEqual({ action: "delete", also: [], on: false, count: 1 });
    expect(formArgs(fields, { action: "timeout", length: "10|minute" }, {})).toMatchObject({ action: "timeout", length: 600_000 });
    // A required field that is hidden asks for nothing: only the shown fields are checked.
    expect(shownFields(fields, {}).map(one => one.name)).not.toContain("length");
    expect(windowArgs(fields, { on: true }, { id: "r1" })).toMatchObject({ why: "x", id: "r1" });
  });
  it("reads only a well-formed showIf: one value or 1 to 25", () => {
    expect(spec({ showIf: { key: "a", equals: "b" } }).showIf).toEqual({ key: "a", equals: ["b"] });
    expect(spec({ showIf: { key: "a", equals: Array.from({ length: 30 }, (_, i) => i) } }).showIf!.equals).toHaveLength(25);
    expect(spec({ showIf: "nope" }).showIf).toBeUndefined();
    expect(spec({ showIf: { equals: 1 } }).showIf).toBeUndefined();
  });
});

describe("hint, zone and the new kinds (spec 4 and 6)", () => {
  it("reads a hint as words", () => {
    expect(spec({ hint: "Shown under the label." }).hint).toBe("Shown under the label.");
    expect(spec({ hint: "  " }).hint).toBeUndefined();
  });
  it("takes a zone the browser knows on a date, datetime or time, and none elsewhere", () => {
    expect(spec({ type: "datetime", zone: "America/New_York" }).zone).toBe("America/New_York");
    expect(spec({ type: "time", zone: "Asia/Tokyo" }).zone).toBe("Asia/Tokyo");
    expect(spec({ type: "datetime", zone: "Mars/Olympus" }).zone).toBeUndefined();
    expect(spec({ type: "text", zone: "Asia/Tokyo" }).zone).toBeUndefined();
  });
  it("picks a datetime on its own zone's clock and sends the moment in UTC", () => {
    const ny = spec({ type: "datetime", zone: "America/New_York" }, "Asia/Tokyo");
    expect(formArgs([ny], { f: "2026-11-16T18:00" }, {}, "Asia/Tokyo")).toEqual({ f: "2026-11-16T23:00:00.000Z" });
    // Its default is read on the same clock.
    expect(spec({ type: "datetime", zone: "America/New_York", default: "2026-11-16T23:00:00.000Z" }, "Asia/Tokyo").initial).toBe("2026-11-16T18:00");
  });
  it("sends a colour as the integer an embed takes, from an integer or a hex default", () => {
    expect(spec({ type: "color", default: 0x5865f2 }).initial).toBe("#5865f2");
    expect(spec({ type: "color", default: "#ABC" }).initial).toBe("#aabbcc");
    expect(spec({ type: "color", default: "purple" }).initial).toBe("");
    expect(formArgs([spec({ type: "color" })], { f: "#1abc9c" }, {})).toEqual({ f: 0x1abc9c });
    expect(formArgs([spec({ type: "color" })], { f: "" }, {})).toEqual({});
    expect(colourText(16777215)).toBe("#ffffff");
    expect(colourText(16777216)).toBe("");
    expect(colourText(-1)).toBe("");
    expect(COLOUR_PRESETS).toHaveLength(20);
    expect(tickIsDark("#f1c40f")).toBe(true);
    expect(tickIsDark("#206694")).toBe(false);
  });
  it("sends a time as HH:MM, and says so when what was typed can't be read", () => {
    expect(spec({ type: "time", default: "18:00" }).initial).toBe("18:00");
    expect(spec({ type: "time", default: "6pm" }).initial).toBe("");
    expect(formArgs([spec({ type: "time" })], { f: "07:15" }, {})).toEqual({ f: "07:15" });
    expect(formArgs([spec({ type: "time" })], { f: "?" }, {})).toEqual({});
    expect(fieldProblem(spec({ type: "time" }), "?", say)).toBe("Enter a time like 3:00 PM.");
    expect(fieldProblem(spec({ type: "time", required: true }), "", say)).toBe("This field is required.");
    expect(QUARTER_HOURS).toHaveLength(96);
    expect(QUARTER_HOURS[73]).toEqual({ h: 18, min: 15 });
  });
  it("sends an emoji as its text: a character, or a server's <:name:id>", () => {
    expect(formArgs([spec({ type: "emoji" })], { f: "🎉" }, {})).toEqual({ f: "🎉" });
    expect(formArgs([spec({ type: "emoji" })], { f: "<a:crit:1180000000000000003>" }, {})).toEqual({ f: "<a:crit:1180000000000000003>" });
    expect(readCustom("<a:crit:1180000000000000003>")).toEqual({ animated: true, name: "crit", id: "1180000000000000003" });
    expect(readCustom("🎉")).toBeNull();
    expect(customText({ id: "1180000000000000002", name: "d20", animated: false })).toBe("<:d20:1180000000000000002>");
  });
  it("finds an emoji by its :name: or its words", () => {
    const joy = { code: "joy", name: "face with tears of joy" };
    expect(emojiMatches(":joy:", joy)).toBe(true);
    expect(emojiMatches("tears of", joy)).toBe(true);
    expect(emojiMatches("thumbs", joy)).toBe(false);
    expect(emojiMatches("", joy)).toBe(true);
    expect(emojiMatches("thumbs up", { code: "thumbs_up", name: "thumbs up" })).toBe(true);
  });
  it("has Discord's categories in a list of its own, with no skin tones", () => {
    expect(EMOJI_GROUPS.map(group => group.id)).toEqual(["people", "nature", "food", "activities", "travel", "objects", "symbols", "flags"]);
    expect(EMOJI_GROUPS[0]!.emojis[0]).toBe("😀\tgrinning\tgrinning face");
    expect(EMOJI_GROUPS.flatMap(group => group.emojis).some(line => /\u{1F3FB}|\u{1F3FF}/u.test(line))).toBe(false);
  });
});

describe("words as chips (text multiple)", () => {
  it("is a list of words, 25 at most unless `max` says, 500 at most", () => {
    expect(spec({ type: "text", multiple: true }).multiple).toBe(true);
    expect(spec({ type: "text", multiple: true }).initial).toEqual([]);
    expect(spec({ type: "text", multiple: true, max: 5000 }).max).toBe(MOST_WORDS);
    expect(spec({ type: "text", multiple: true, default: [" spam ", "spam", "", "x".repeat(101)] }).initial).toEqual(["spam"]);
    expect(formArgs([spec({ type: "text", multiple: true })], {}, {})).toEqual({ f: [] });
    expect(formArgs([spec({ type: "text", multiple: true })], { f: ["a", "b", "a"] }, {})).toEqual({ f: ["a", "b"] });
    // A number field's `multiple` still means nothing.
    expect(spec({ type: "number", multiple: true }).multiple).toBe(false);
  });
  it("splits what was typed or pasted at commas and new lines", () => {
    expect(wordsIn("free nitro, discord.gift\nsteam ,, ")).toEqual(["free nitro", "discord.gift", "steam"]);
  });
  it("adds new words once, and says back the ones too long and those past the most", () => {
    expect(addWords(["a"], ["a", "b", "c", "d"], 3, 100)).toEqual({ next: ["a", "b", "c"], long: [], over: ["d"] });
    expect(addWords([], ["x".repeat(101), "ok"], 25, 100)).toEqual({ next: ["ok"], long: ["x".repeat(101)], over: [] });
  });
  it("says a list over its most", () => {
    expect(fieldProblem(spec({ type: "text", multiple: true, max: 2 }), ["a", "b", "c"], say)).toBe("Up to 2.");
    expect(fieldProblem(spec({ type: "text", multiple: true, required: true }), [], say)).toBe("This field is required.");
  });
});

describe("FieldList (spec 1)", () => {
  const questions = form(
    field({ name: "title", label: "Title", type: "text" }),
    list({ name: "questions", label: "Questions", add: "Add a question", min: 1, max: 3, hint: "Up to 3.", default: [{ label: "Why?", style: "long" }, { label: "Name", style: "short", example: "Rowan" }, { label: "Extra" }, { label: "Cut" }] },
      field({ name: "label", label: "Question", type: "text", required: true }),
      field({ name: "style", label: "Answer", type: "select", choices: [{ label: "Short", value: "short" }, { label: "Long", value: "long" }] }),
      field({ name: "example", label: "Example", type: "text", showIf: { key: "style", equals: "short" } })),
  );
  const [spec1] = listsOf(questions, {});
  it("reads its name, words, limits and starting rows, each row's fields from its default", () => {
    expect(spec1).toMatchObject({ name: "questions", label: "Questions", add: "Add a question", min: 1, max: 3, hint: "Up to 3." });
    expect(spec1!.fields.map(one => one.name)).toEqual(["label", "style", "example"]);
    // At most `max` rows; a field a row doesn't name starts at its own default.
    expect(spec1!.initial.map(row => row.values)).toEqual([{ label: "Why?", style: "long", example: "" }, { label: "Name", style: "short", example: "Rowan" }, { label: "Extra", style: "short", example: "" }]);
    expect(spec1!.initial.map(row => row.key)).toEqual(["d0", "d1", "d2"]);
    // A Form's own fields are its Fields only.
    expect(fieldsOf(questions, {}).map(one => one.name)).toEqual(["title"]);
  });
  it("holds min and max to 0 to 25 and 1 to 25, min never over max", () => {
    const of = (p: Record<string, unknown>) => listsOf(form(list({ name: "l", label: "L", ...p }, field({ name: "a", label: "A" }))), {})[0]!;
    expect(of({}).max).toBe(25);
    expect(of({ max: 90 }).max).toBe(25);
    expect(of({ max: 0 }).max).toBe(1);
    expect(of({ min: 9, max: 4 }).min).toBe(4);
    expect(of({ min: -2 }).min).toBe(0);
    expect(listsOf(form(list({ name: "l", label: "L" })), {})).toEqual([]);
  });
  it("sends a list of objects in the order shown, each with its shown fields only, [] when empty", () => {
    expect(listArgs(spec1!, spec1!.initial)).toEqual([{ label: "Why?", style: "long" }, { label: "Name", style: "short", example: "Rowan" }, { label: "Extra", style: "short" }]);
    expect(listArgs(spec1!, [])).toEqual([]);
    const moved = moveRow(spec1!.initial, 2, 0);
    expect(listArgs(spec1!, moved).map(row => row.label)).toEqual(["Extra", "Why?", "Name"]);
  });
  it("starts a new row at the fields' defaults", () => {
    expect(rowValues(spec1!.fields)).toEqual({ label: "", style: "short", example: "" });
  });
  it("moves a row and leaves the others in their order", () => {
    expect(moveRow(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveRow(["a", "b", "c", "d"], 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveRow(["a", "b"], 1, 9)).toEqual(["a", "b"]);
    expect(moveRow(["a", "b"], 5, 0)).toEqual(["a", "b"]);
  });
  it("lands a dragged row past every middle its own middle has passed", () => {
    const middles = [20, 80, 140, 200];
    expect(landing(middles, 0, 20)).toBe(0);
    expect(landing(middles, 0, 150)).toBe(2);
    expect(landing(middles, 3, 10)).toBe(0);
    expect(landing(middles, 1, 500)).toBe(3);
  });
  it("puts a row's fields side by side only when they fit the list's own width", () => {
    const narrow = spec1!.fields.map(field => cellSize(field));
    expect(fitsAcross(narrow, 400)).toBe(false);
    expect(fitsAcross(narrow, 900)).toBe(true);
    expect(fitsAcross(narrow, 0)).toBe(false);
    // A long text, words as chips or a colour each need a row of their own.
    expect(fieldRoom(spec({ type: "text", multiline: true }))).toBe(Infinity);
    expect(fitsAcross([cellSize(spec({ type: "color" }))], 2000)).toBe(false);
  });
  it("finds the cell the server's words are about by its path, in the rows as they were sent", () => {
    const sent: Record<string, readonly ListRow[]> = { questions: spec1!.initial };
    const fields = fieldsOf(questions, {});
    expect(invalidKey({ outcome: "invalid", words: "No links.", field: "questions.1.label" }, fields, [spec1!], sent)).toBe(problemKey("questions", "d1", "label"));
    expect(invalidKey({ outcome: "invalid", words: "Add at most 3.", field: "questions" }, fields, [spec1!], sent)).toBe("questions");
    expect(invalidKey({ outcome: "invalid", words: "x", field: "title" }, fields, [spec1!], sent)).toBe("title");
    expect(invalidKey({ outcome: "invalid", words: "x", field: "questions.9.label" }, fields, [spec1!], sent)).toBeNull();
    expect(invalidKey({ outcome: "invalid", words: "x", field: "questions.0.nope" }, fields, [spec1!], sent)).toBeNull();
    expect(invalidKey({ outcome: "invalid", words: "This page changed. Reload it to save." }, fields, [spec1!], sent)).toBeNull();
  });
  it("is drawn in the form's order: its label, words, rows with a grip and a bin, and Add", () => {
    const out = html({ tree: treeOf([questions]) });
    expect(out.indexOf(">Title</label>")).toBeLessThan(out.indexOf(">Questions</span>"));
    expect(out).toContain(">Up to 3.</p>");
    expect([...out.matchAll(/aria-label="Move row (\d)"/g)].map(match => match[1])).toEqual(["1", "2", "3"]);
    expect([...out.matchAll(/aria-label="Remove row (\d)"/g)].map(match => match[1])).toEqual(["1", "2", "3"]);
    // Full: Add stays, faded, and says why.
    expect(out).toMatch(/aria-disabled="true"[^>]*>.*?Add a question/s);
    expect(out).toContain(">Up to 3.</span>");
    // A hidden field is not drawn (stacked: no width measured on the server).
    expect((out.match(/>Example<\/label>/g) ?? []).length).toBe(2);
  });
  it("says None yet. with no rows", () => {
    const out = html({ tree: treeOf([form(list({ name: "l", label: "L" }, field({ name: "a", label: "A" })))]) });
    expect(out).toContain('class="dash-flist-empty">None yet.</p>');
    expect(out).toContain(">Add</button>");
  });
  it("reads a FieldList's fields' data, and never a live Message's", () => {
    const node = form(
      { t: "FieldList" as PageNode["t"], p: { name: lit("l"), label: lit("L") }, c: [{ t: "Field", p: { name: lit("a"), label: lit("A"), type: lit("select"), choices: { data: 1, path: ["choices"] } } }] },
      { t: "Message" as PageNode["t"], p: { of: { data: 2, path: [] }, live: lit(true) } },
    );
    expect(dataIndexes(node)).toEqual([1]);
    expect(liveMessageOf(node)?.p?.of).toEqual({ data: 2, path: [] });
  });
});

describe("a Form's live preview (spec 4)", () => {
  const welcome = (extra: Record<number, ReturnType<typeof ready>> = {}) => {
    const node = form(field({ name: "message", label: "Message", type: "text", default: "Hi {user}" }), { t: "Message" as PageNode["t"], p: { of: { data: 0, path: [] }, live: lit(true) } });
    const sent: Array<{ name: string; args: Record<string, unknown> | null }> = [];
    const out = html({ tree: treeOf([node], [{ name: "preview", args: { message: lit("Hi {user}") } }]), data: { 0: ready("Hello **Mika**"), ...extra }, sent });
    return { out, sent };
  };
  it("asks with its compiled args until something changes, and draws the message beside the fields' button", () => {
    const { out, sent } = welcome();
    expect(sent).toContainEqual({ name: "preview", args: { message: "Hi {user}" } });
    expect(out).toContain('class="dash-form dash-card has-preview"');
    expect(out).toContain('<aside class="dash-form-preview" aria-label="Preview">');
    // Nothing changed yet: no words over it.
    expect(out).not.toContain("Not saved yet");
    expect(out).not.toContain("Updating…");
    expect(out.indexOf("dash-form-fields")).toBeLessThan(out.indexOf("dash-form-preview"));
    expect(out.indexOf("dash-form-preview")).toBeLessThan(out.indexOf("dash-form-foot"));
    expect(out).toContain(">Mika</strong>");
  });
  it("says a failed preview inside its frame, and keeps the form", () => {
    const node = form(field({ name: "m", label: "M" }), { t: "Message" as PageNode["t"], p: { of: { data: 0, path: [] }, live: lit(true) } });
    const out = html({ tree: treeOf([node], [{ name: "preview", args: {} }]), data: { 0: { status: "error", error: { status: 500, code: "handler_error", message: "boom" } } } });
    expect(out).toContain('class="dash-form-preview-error"');
    // Its own words above its own "Try again" button, not a second "Try again".
    expect(out).toContain("<p>Couldn&#x27;t show the preview.</p>");
    expect(out).not.toContain("Couldn&#x27;t load this");
    expect(out).toContain('type="submit"');
  });
  it("is no part of a form without `live`", () => {
    const node = form(field({ name: "m", label: "M" }), { t: "Message" as PageNode["t"], p: { of: { data: 0, path: [] } } });
    expect(liveMessageOf(node)).toBeUndefined();
    expect(html({ tree: treeOf([node], [{ name: "preview", args: {} }]), data: { 0: ready("x") } })).not.toContain("has-preview");
  });
});

describe("a Button's window words (spec 3)", () => {
  it("names its action button with `submit`, else the label", () => {
    expect(submitOf({ t: "Button", p: { submit: lit("Save") } })).toBe("Save");
    expect(submitOf({ t: "Button", p: { submit: lit("  ") } })).toBeUndefined();
    expect(submitOf({ t: "Button", p: { submit: { data: 0, path: [] } } })).toBeUndefined();
    expect(submitOf(undefined)).toBeUndefined();
  });
});

describe("hints and new kinds drawn in a page's form", () => {
  it("draws a hint under its label, told to a screen reader with the field", () => {
    const out = html({ tree: treeOf([form(field({ name: "m", label: "Message", hint: "{user} pings them." }))]) });
    const id = /<p id="([^"]+)" class="dash-field-help">\{user\} pings them\.<\/p>/.exec(out)![1]!;
    expect(out).toMatch(new RegExp(`aria-describedby="${id}"`));
  });
  it("draws a colour as Default, Custom and Discord's twenty, the chosen one ticked", () => {
    const out = html({ tree: treeOf([form(field({ name: "c", label: "Colour", type: "color", default: "#1abc9c" }))]) });
    expect((out.match(/role="radio"/g) ?? []).length).toBe(21);
    expect(out).toContain('aria-checked="true" aria-label="Default (#1abc9c)"');
    expect(out).toContain('aria-label="Custom colour"');
  });
  it("draws a time with its zone's short name under it", () => {
    const out = html({ tree: treeOf([form(field({ name: "t", label: "Opens", type: "time", zone: "Asia/Tokyo", default: "09:00" }))]) });
    expect(out).toContain(">Tokyo time</p>");
    expect(out).toContain('value="9:00 AM"');
  });
  it("draws words as chips with their count", () => {
    const out = html({ tree: treeOf([form(field({ name: "w", label: "Words", type: "text", multiple: true, max: 50, default: ["spam", "scam"] }))]) });
    expect(out).toContain('<bdi class="dash-pick-name">spam</bdi>');
    expect(out).toContain(">2/50</span>");
  });
  it("draws an emoji field with the emoji chosen", () => {
    const out = html({ tree: treeOf([form(field({ name: "e", label: "Reaction", type: "emoji", default: "👋" }))]) });
    expect(out).toContain('<span class="dash-emoji-chosen is-text">👋</span>');
  });
});

describe("kit 4 forms, critic round 1", () => {
  it("turns a colour into hue, saturation and brightness and back", () => {
    for (const hex of ["#5865f2", "#1abc9c", "#ffffff", "#000000", "#f0b232", "#992d22"]) expect(hsvToHex(hexToHsv(hex))).toBe(hex);
    expect(hexToHsv("#ff0000")).toEqual({ h: 0, s: 1, v: 1 });
    expect(hsvToHex({ h: 120, s: 1, v: 1 })).toBe("#00ff00");
  });
  it("takes a typed code while typing only once it has six digits", () => {
    expect(typedWhole("#f0b")).toBe("");
    expect(typedWhole("#f0b2")).toBe("");
    expect(typedWhole("#F0B232")).toBe("#f0b232");
    expect(typedWhole("f0b232")).toBe("#f0b232");
  });
  it("grows a row's words from their room; a choice, an emoji and a switch keep theirs (kit 5, round 3)", () => {
    expect(cellFlex(cellSize(spec({ type: "text" })))).toEqual({ flex: "1 1 176px" });
    expect(cellFlex(cellSize(spec({ type: "select", choices: [{ label: "A", value: "a" }] })))).toEqual({ flex: "0 1 120px" });
    expect(cellFlex(cellSize(spec({ type: "emoji" })))).toEqual({ flex: "0 1 136px" });
    expect(cellFlex(cellSize(spec({ type: "boolean" })))).toEqual({ flex: "0 1 72px" });
    expect(cellFlex(cellSize(spec({ type: "text", multiline: true })))).toEqual({ flex: "1 1 100%" });
    expect(fullLine(spec({ type: "text", multiline: true }))).toBe(true);
    expect(fullLine(spec({ type: "datetime" }))).toBe(true);
    expect(fullLine(spec({ type: "role" }))).toBe(false);
  });
  it("names a zone in Japanese and Hindi by its own name there, else by its city", () => {
    expect(zoneWords("Asia/Tokyo", "en", say)).toBe("Tokyo time");
    expect(zoneWords("America/New_York", "fr", say)).toBe("New York time");
    const ja = zoneWords("America/New_York", "ja", say);
    expect(ja).not.toContain("New York");
    expect(ja).toMatch(/時間/);
  });
  it("puts the box to type in inside the chips' list, after the last chip", () => {
    const out = html({ tree: treeOf([form(field({ name: "w", label: "Words", type: "text", multiple: true, default: ["spam"] }))]) });
    expect(out).toMatch(/<li class="dash-chip">.*?<\/li><li role="none" class="dash-chips-typing"><input/s);
  });
});

describe("code review round (findings 3, 4, 12, 13)", () => {
  it("reads showIf with the server's own matcher, on what the named field sends", () => {
    const numbers = fieldsOf(form(
      field({ name: "level", label: "Level", type: "select", choices: [{ label: "One", value: 1 }, { label: "Two", value: 2 }] }),
      field({ name: "note", label: "Note", type: "text", showIf: { key: "level", equals: 2 } }),
      field({ name: "text", label: "Text", type: "text", showIf: { key: "level", equals: "2" } }),
      field({ name: "mode", label: "Mode", type: "text" }),
      field({ name: "why", label: "Why", type: "text", default: "w", showIf: { key: "mode", equals: "ban" } }),
    ), {});
    const named = (name: string) => numbers.find(one => one.name === name)!;
    // A choice's own value is a number: 2 matches it, "2" doesn't (as on the server, and the compiler refuses "2").
    expect(fieldShows(named("note"), numbers, { level: "2" })).toBe(true);
    expect(fieldShows(named("text"), numbers, { level: "2" })).toBe(false);
    // Words are trimmed on both sides; an empty box sends nothing, so it matches nothing.
    expect(fieldShows(named("why"), numbers, { mode: "ban " })).toBe(true);
    expect(fieldShows(named("why"), numbers, { mode: "" })).toBe(false);
    expect(formArgs(numbers, { level: "2", mode: "ban ", why: "spam" }, {})).toMatchObject({ level: 2, mode: "ban ", why: "spam" });
  });
  it("asks a live preview with what Save would send, from the first draw: resolved args, data defaults, nothing for an empty or hidden field", () => {
    const node: PageNode = { t: "Form", p: { action: lit("save"), args: { args: { panel: { config: "panel" } } } }, c: [
      { t: "Field", p: { name: lit("text"), label: lit("Text"), default: { data: 1, path: ["text"] } } },
      field({ name: "empty", label: "Empty", type: "text", default: "" }),
      field({ name: "mode", label: "Mode", type: "text" }),
      field({ name: "why", label: "Why", type: "text", default: "x", showIf: { key: "mode", equals: "ban" } }),
      { t: "Message" as PageNode["t"], p: { of: { data: 0, path: [] }, live: lit(true) } },
    ] };
    const sent: Array<{ name: string; args: Record<string, unknown> | null }> = [];
    html({ tree: treeOf([node], [{ name: "preview", args: { kind: lit("welcome"), text: lit("old words"), empty: lit("old"), why: lit("x") } }, { name: "saved", args: {} }]),
      data: { 0: ready("Hi"), 1: ready({ text: "Saved words" }) }, config: { panel: "p1" }, sent });
    expect(sent.filter(one => one.name === "preview")).toEqual([{ name: "preview", args: { kind: "welcome", text: "Saved words", panel: "p1" } }]);
  });
  it("starts a FieldList from saved rows read from data, as a Field starts from its data default", () => {
    const node = form({ t: "FieldList" as PageNode["t"], p: { name: lit("questions"), label: lit("Questions"), default: { data: 0, path: ["questions"] } }, c: [field({ name: "label", label: "Question", type: "text" })] });
    const [saved] = listsOf(node, { data: [{ questions: [{ label: "Saved one" }, { label: "Saved two" }] }] });
    expect(saved!.initial.map(row => row.values.label)).toEqual(["Saved one", "Saved two"]);
    expect(listsOf(node, { data: [{ questions: "nope" }] })[0]!.initial).toEqual([]);
  });
  it("reads a server emoji with the server's own pattern", () => {
    expect(readCustom("<:gg:123456789012345>")).toEqual({ name: "gg", id: "123456789012345", animated: false });
    expect(readCustom("<:g:1180000000000000002>")).toBeNull();
    expect(readCustom("<a:crit:1180000000000000003>")?.animated).toBe(true);
  });
  it("holds words as chips to 500", () => {
    expect(MOST_WORDS).toBe(500);
  });
});

describe("a part's own width", () => {
  it("marks the steps it reaches", () => {
    expect(widthMarks(300)).toBe("");
    expect(widthMarks(560)).toBe("480 560");
    expect(widthMarks(919)).toBe("480 560 720");
    expect(widthMarks(920)).toBe("480 560 720 920");
    expect(widthMarks(1000)).toBe("480 560 720 920");
  });
});

describe("initial values", () => {
  it("keeps a kit 3 field's first value as it was", () => {
    expect(initialOf("select", false, undefined, [{ label: "A", value: "a" }], undefined, "UTC")).toBe("a");
    expect(initialOf("role", true, ["1", "1", "2"], [], undefined, "UTC")).toEqual(["1", "2"]);
  });
});

describe("a window's confirm of bare words (kits 2 and 3 pages)", () => {
  it("names the window's button when it is a button's words, and stays a sentence otherwise", () => {
    for (const words of ["Save", "Add it", " Delete now "]) expect(bareConfirm(words)).toBe(true);
    for (const words of ["Save settings?", "Done.", "They can join again.", "保存しますか？", "", "Ban them from the server"]) expect(bareConfirm(words)).toBe(false);
  });
});

describe("kit 4 forms, critic round 2", () => {
  it("stacks a row's cells beside its grip and bin, and puts those on a line of their own only for a cell with no room beside them (kit 5, round 3)", () => {
    // Kit 4's ticket questions: a question of 45 characters, its answer's kind, an example, a switch.
    const sizes = [spec({ type: "text", max: 45 }), spec({ type: "select", choices: [{ label: "Short", value: "s" }, { label: "Long", value: "l" }] }), spec({ type: "text" }), spec({ type: "boolean" })].map(field => cellSize(field));
    expect(rowLayout(sizes, 900)).toEqual({ across: true, compact: false });
    expect(rowLayout(sizes, 500)).toEqual({ across: false, compact: false });
    // 176px of words (no `max`) don't fit beside the grip and the bin in 280px: they take the row's width. Round 5:
    // nor does a box of words that would have under 270px there (a phone's list, 324px).
    expect(rowLayout(sizes, 280)).toEqual({ across: false, compact: true });
    expect(rowLayout(sizes, 324)).toEqual({ across: false, compact: true });
    // Measured before it is drawn: stacked, nothing decided.
    expect(rowLayout(sizes, 0)).toEqual({ across: false, compact: false });
  });
  it("says a preview's own failure as the preview's, and the bot's or the page's in their words", () => {
    expect(errorHeadline({ status: 500, code: "handler_error", message: "boom" }, say, "preview")).toBe("Couldn't show the preview.");
    expect(errorHeadline({ status: 403, code: "forbidden", message: "no" }, say, "preview")).toBe("You no longer have access");
    expect(errorHeadline({ status: 500, code: "handler_error", message: "boom" }, say)).toBe("Couldn't load this. Try again.");
  });
  it("draws a server emoji's place by the picture queue, not a picture of its own", () => {
    const out = html({ tree: treeOf([form(field({ name: "e", label: "Reaction", type: "emoji", default: "<:goblin_wave:1180000000000000001>" }))]) });
    expect(out).toContain('class="dash-emoji-img dash-emoji-chosen" data-state="waiting" aria-hidden="true"></span>');
    expect(out).not.toContain("<img");
    expect(out).toContain('<bdi class="dash-pick-name">:goblin_wave:</bdi>');
  });
});

describe("kit 4 probe re-run (the save trap, min rows, number boxes, Not saved yet)", () => {
  const saved = (name: string, from: unknown): PageNode => ({ t: "Field", p: { name: lit(name), label: lit(name), type: lit("text"), default: from as never } });
  it("counts a form as editing what is saved only when a field or list starts from the bot's data, settings or row", () => {
    expect(editsSaved(form(field({ name: "m", label: "Message", type: "text" })))).toBe(false);
    expect(editsSaved(form(field({ name: "m", label: "Message", type: "text", default: "Hi" })))).toBe(false);
    expect(editsSaved(form(saved("m", { data: 0, path: ["message"] })))).toBe(true);
    expect(editsSaved(form(saved("m", { row: ["name"] } as never)))).toBe(true);
    expect(editsSaved(form(saved("m", { config: "greeting" } as never)))).toBe(true);
    expect(editsSaved(form({ t: "FieldList" as PageNode["t"], p: { name: lit("q"), label: lit("Q"), default: { data: 0, path: ["questions"] } }, c: [field({ name: "a", label: "A" })] }))).toBe(true);
  });
  it("has changes only while something differs from how the form started, typed back being no change", () => {
    const node = form(field({ name: "m", label: "M", type: "text", default: "Hi" }), field({ name: "n", label: "N", type: "number", default: 5 }),
      list({ name: "l", label: "L", default: [{ a: "x" }, { a: "y" }] }, field({ name: "a", label: "A" })));
    const fields = fieldsOf(node, {}), lists = listsOf(node, {});
    const rows = lists[0]!.initial;
    expect(formChanged(fields, {}, lists, {})).toBe(false);
    expect(formChanged(fields, { m: "Hi" }, lists, {})).toBe(false);
    expect(formChanged(fields, { m: "Hey" }, lists, {})).toBe(true);
    expect(formChanged(fields, {}, lists, { l: [...rows] })).toBe(false);
    expect(formChanged(fields, {}, lists, { l: moveRow(rows, 0, 1) })).toBe(true);
    expect(formChanged(fields, {}, lists, { l: rows.slice(0, 1) })).toBe(true);
    expect(formChanged(fields, {}, lists, { l: [rows[0]!, { ...rows[1]!, values: { a: "z" } }] })).toBe(true);
  });
  it("starts a list that needs rows with that many empty ones, after its saved ones", () => {
    const of = (p: Record<string, unknown>) => listsOf(form(list({ name: "l", label: "L", ...p }, field({ name: "a", label: "A", default: "?" }))), {})[0]!.initial;
    expect(of({})).toEqual([]);
    expect(of({ min: 1 })).toEqual([{ key: "m0", values: { a: "?" } }]);
    expect(of({ min: 2 }).map(row => row.key)).toEqual(["m0", "m1"]);
    expect(of({ min: 2, default: [{ a: "kept" }] })).toEqual([{ key: "d0", values: { a: "kept" } }, { key: "m1", values: { a: "?" } }]);
    // Drawn: one empty row, not "None yet".
    const out = html({ tree: treeOf([form(list({ name: "l", label: "Replies", add: "Add a reply", min: 1 }, field({ name: "a", label: "Reply" })))]) });
    expect((out.match(/class="dash-flist-row"/g) ?? []).length).toBe(1);
    expect(out).not.toContain("None yet");
  });
  it("draws a number in a form as a compact box, wider only for a long max", () => {
    expect(numberWidth({})).toBe("120px");
    expect(numberWidth({ min: 0, max: 60 })).toBe("120px");
    expect(numberWidth({ max: 1_000_000_000_000 })).toBe("calc(14ch + 26px)");
    expect(numberWidth({ min: -999_999_999 })).toBe("calc(11ch + 26px)");
    const out = html({ tree: treeOf([form(field({ name: "n", label: "XP", type: "number", max: 1000, default: 15 }))]) });
    expect(out).toMatch(/<input id="[^"]+" class="dash-input" type="number"[^>]*style="width:120px"/);
  });
  it("shows no unsaved changes bar while nothing has changed", () => {
    const out = html({ tree: treeOf([form({ t: "Field", p: { name: lit("m"), label: lit("Message"), type: lit("text"), default: { data: 0, path: ["message"] } } })], [{ name: "welcome", args: {} }]), data: { 0: ready({ message: "Hi" }) } });
    expect(out).toContain('value="Hi"');
    expect(out).not.toContain("dash-save");
  });
});
