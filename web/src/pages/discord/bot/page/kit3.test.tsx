import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PageNode } from "@shared/pages";
import { pageErrorOf } from "@/api/pages";
import { ApiError } from "@/api/types";
import { GIVEAWAYS_TREE, kit3Book, kit3Call, kit3Data, searchKit3People, setKit3Lists, KIT3_PEOPLE } from "@/api/mock/pages-kit3-forms";
import { channelChoices, pastedId, pastedOf } from "../config-pickers";
import { fieldProblem, fieldsOf, formArgs, MOST_PICKS, pressEnded, problemOf, windowArgs, Words } from "./actions";
import {
  addMonths, clockLabel, dayFrom, durationAmount, durationMs, durationOf, monthGrid, nextHalfHour, parseDay, parseTypedClock, readDuration, splitWall, unitWord, utcIso, wallFrom, weekStart,
  zonedParts, zonedToUtc, zoneName, zoneShort,
} from "./dates";
import { memberQuery } from "./field-pick";
import { doneWords, type PickList } from "./host";
import { searchPeople } from "./pick";
import { progressCount, progressOf } from "./progress";
import { html, lit, ready, treeOf } from "./test-host";

/** Kit 3 (docs/design/pages.md, kit 3 §1 and §2): picker fields, dates, durations, and progress bars. */

const toastSuccess = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", async original => ({ ...(await original<typeof import("sonner")>()), toast: { success: toastSuccess, error: toastError } }));

const say = (source: string, values: Record<string, string | number> = {}) => source.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));
const field = (p: Record<string, unknown>): PageNode => ({ t: "Field", p: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, lit(v)])) });
const form = (...fields: PageNode[]): PageNode => ({ t: "Form", p: { action: lit("save") }, c: fields });
const spec = (p: Record<string, unknown>, zone = "UTC") => fieldsOf(form(field({ name: "f", label: "F", ...p })), {}, zone)[0]!;
const C1 = "910000000000000001", C2 = "910000000000000002", R1 = "915000000000000001", R2 = "915000000000000002";
const NY = "America/New_York", TOKYO = "Asia/Tokyo", PARIS = "Europe/Paris";

describe("what a picker field sends", () => {
  it("sends one id, and with `multiple` a list of ids with no repeats, empty or not", () => {
    const one = spec({ type: "channel" });
    expect(one.initial).toBe("");
    expect(formArgs([one], { f: C1 }, {})).toEqual({ f: C1 });
    expect(formArgs([one], { f: "" }, { f: "kept" })).toEqual({ f: "kept" });
    const many = spec({ type: "role", multiple: true });
    expect(many.initial).toEqual([]);
    expect(formArgs([many], { f: [R1, R2, R1] }, {})).toEqual({ f: [R1, R2] });
    expect(formArgs([many], {}, {})).toEqual({ f: [] });
    expect(formArgs([spec({ type: "member" })], { f: "218340561972840448" }, {})).toEqual({ f: "218340561972840448" });
  });
  it("starts from its default: an id, a list, a single id for a list, the first of a list for one", () => {
    expect(spec({ type: "channel", default: C1 }).initial).toBe(C1);
    expect(spec({ type: "channel", default: [C2, C1] }).initial).toBe(C2);
    expect(spec({ type: "role", multiple: true, default: R1 }).initial).toEqual([R1]);
    expect(spec({ type: "role", multiple: true, default: [R1, R1, R2] }).initial).toEqual([R1, R2]);
  });
  it("reads `channelTypes` on a channel only, and `multiple` on a select, a picker or (kit 4) text only", () => {
    expect(spec({ type: "channel", channelTypes: ["text", "announcement"] }).channelTypes).toEqual(["text", "announcement"]);
    expect(spec({ type: "role", channelTypes: ["text"] }).channelTypes).toBeUndefined();
    // Kit 4: on text it is words as chips (kit4-forms.test.tsx); on a number it still means nothing.
    expect(spec({ type: "number", multiple: true }).multiple).toBe(false);
    expect(spec({ type: "member", multiple: true }).multiple).toBe(true);
  });
  it("takes `max` with `multiple` as how many, 1 to 25, 25 when none is given; text and numbers keep its old meaning", () => {
    expect(spec({ type: "role", multiple: true }).max).toBeUndefined();
    expect(spec({ type: "role", multiple: true, max: 3 }).max).toBe(3);
    expect(spec({ type: "role", multiple: true, max: 90 }).max).toBe(MOST_PICKS);
    expect(spec({ type: "role", multiple: true, max: 0 }).max).toBe(1);
    expect(spec({ type: "text", max: 90 }).max).toBe(90);
    // A default longer than the most is cut to it.
    expect(spec({ type: "member", multiple: true, max: 2, default: ["1", "2", "3"] }).initial).toEqual(["1", "2"]);
  });
  it("says a must is empty, and a list that holds too many", () => {
    expect(fieldProblem(spec({ type: "role", multiple: true, required: true }), [], say)).toBe("This field is required.");
    expect(fieldProblem(spec({ type: "role", multiple: true, max: 2 }), [R1, R2, "3"], say)).toBe("Pick 2 or fewer.");
    expect(fieldProblem(spec({ type: "role", multiple: true, max: 2 }), [R1, R2], say)).toBeUndefined();
    expect(fieldProblem(spec({ type: "channel", required: true }), "", say)).toBe("This field is required.");
    expect(fieldProblem(spec({ type: "channel", required: true }), C1, say)).toBeUndefined();
  });
  it("sends a select's picked values themselves, in its choices' order, and keeps only its own choices from a default", () => {
    const choices = [{ label: "One", value: 1 }, { label: "Two", value: "two" }, { label: "Three", value: true }];
    const select = spec({ type: "select", multiple: true, choices, default: ["two", "nope", 1] });
    expect(select.initial).toEqual(["two", "1"]);
    expect(formArgs([select], { f: ["true", "two", "1"] }, {})).toEqual({ f: [1, "two", true] });
    // A select of a few that holds several is never a line of cells.
    expect(fieldsOf(form(field({ name: "f", label: "F", type: "select", multiple: true, choices })), {})[0]!.multiple).toBe(true);
  });
  it("takes a pasted mention only of its own kind", () => {
    expect(pastedOf(`<#${C1}>`, "channel")).toBe(C1);
    expect(pastedOf(`<@&${R1}>`, "channel")).toBeNull();
    expect(pastedOf(`<@&${R1}>`, "role")).toBe(R1);
    expect(pastedOf("<@218340561972840448>", "member")).toBe("218340561972840448");
    expect(pastedOf("<@!218340561972840448>", "member")).toBe("218340561972840448");
    expect(pastedOf("218340561972840448", "member")).toBe("218340561972840448");
    expect(pastedOf("@mika", "member")).toBeNull();
    // Settings' own stays as it was: a channel's or a role's mention in either.
    expect(pastedId(`<@&${R1}>`)).toBe(R1);
  });
  it("finds people by name, username or id", () => {
    const people = [{ id: "1", name: "Mika", detail: "mika.rolls" }, { id: "2", name: "Rowan", detail: "rowan_dm" }].map(one => ({ ...one, avatar: null }));
    expect(searchPeople(people, "ROW").map(one => one.id)).toEqual(["2"]);
    expect(searchPeople(people, "@mika.r").map(one => one.id)).toEqual(["1"]);
    expect(searchPeople(people, "1").map(one => one.id)).toEqual(["1"]);
    expect(searchPeople(people, " ")).toHaveLength(2);
  });
});

describe("dates and times on the person's own clock", () => {
  it("sends a date as YYYY-MM-DD, whatever the clock", () => {
    const date = spec({ type: "date" }, TOKYO);
    expect(formArgs([date], { f: "2026-11-12" }, {}, TOKYO)).toEqual({ f: "2026-11-12" });
    expect(formArgs([date], { f: "2026-02-30" }, {}, TOKYO)).toEqual({});
    expect(fieldProblem(date, "2026-02-30", say)).toBe("Pick a date.");
  });
  it("sends a datetime as the moment in UTC, picked on a fixed zone's clock", () => {
    const when = spec({ type: "datetime" }, NY);
    // 3 PM in New York on November 12 is 8 PM in UTC (Eastern Standard Time, 5 hours behind).
    expect(formArgs([when], { f: "2026-11-12T15:00" }, {}, NY)).toEqual({ f: "2026-11-12T20:00:00.000Z" });
    expect(windowArgs([when], { f: "2026-07-12T15:00" }, { id: "x" }, NY)).toEqual({ f: "2026-07-12T19:00:00.000Z", id: "x" });
    expect(formArgs([spec({ type: "datetime" }, TOKYO)], { f: "2026-11-12T15:00" }, {}, TOKYO)).toEqual({ f: "2026-11-12T06:00:00.000Z" });
    // Not whole yet: left out, and the field says what is missing.
    expect(formArgs([when], { f: "2026-11-12T" }, {}, NY)).toEqual({});
    expect(fieldProblem(when, "2026-11-12T", say)).toBe("Pick a time.");
    expect(fieldProblem(when, "T15:00", say)).toBe("Pick a date.");
    expect(fieldProblem(when, "2026-11-12T?", say, false, "en")).toBe("Enter a time like 3:00 PM.");
    expect(fieldProblem(when, "", say)).toBeUndefined();
    expect(fieldProblem(spec({ type: "datetime", required: true }), "", say)).toBe("This field is required.");
  });
  it("starts from a default ISO time or epoch ms on the person's clock", () => {
    expect(spec({ type: "datetime", default: "2026-11-12T20:00:00.000Z" }, NY).initial).toBe("2026-11-12T15:00");
    expect(spec({ type: "datetime", default: Date.UTC(2026, 10, 12, 20) }, TOKYO).initial).toBe("2026-11-13T05:00");
    expect(spec({ type: "date", default: Date.UTC(2026, 10, 12, 20) }, TOKYO).initial).toBe("2026-11-13");
    expect(spec({ type: "date", default: "2026-11-12" }, TOKYO).initial).toBe("2026-11-12");
    expect(dayFrom("nope", NY)).toBe("");
    expect(wallFrom("2026-11-12", NY)).toBe("2026-11-12T");
    expect(splitWall("2026-11-12T15:00")).toEqual({ day: "2026-11-12", time: "15:00" });
  });
  it("lands a time the clocks skip after the gap, and a time they show twice on the first", () => {
    // New York springs forward at 2 AM on March 8 2026: 2:30 does not happen, and is read as 3:30 EDT.
    expect(utcIso({ y: 2026, m: 3, d: 8 }, { h: 2, min: 30 }, NY)).toBe("2026-03-08T07:30:00.000Z");
    // It falls back at 2 AM on November 1 2026: 1:30 happens twice, the first in EDT.
    expect(utcIso({ y: 2026, m: 11, d: 1 }, { h: 1, min: 30 }, NY)).toBe("2026-11-01T05:30:00.000Z");
    expect(utcIso({ y: 2026, m: 10, d: 25 }, { h: 2, min: 30 }, PARIS)).toBe("2026-10-25T00:30:00.000Z");
    expect(zonedParts(zonedToUtc({ y: 2026, m: 6, d: 1 }, { h: 9, min: 15 }, PARIS), PARIS)).toEqual({ day: { y: 2026, m: 6, d: 1 }, clock: { h: 9, min: 15 } });
  });
  it("reads a time as people type it", () => {
    expect(parseTypedClock("3pm", "en")).toEqual({ h: 15, min: 0 });
    expect(parseTypedClock("3:30 PM", "en")).toEqual({ h: 15, min: 30 });
    expect(parseTypedClock("12am", "en")).toEqual({ h: 0, min: 0 });
    expect(parseTypedClock("12 pm", "en")).toEqual({ h: 12, min: 0 });
    expect(parseTypedClock("15:45", "en")).toEqual({ h: 15, min: 45 });
    expect(parseTypedClock("1545", "en")).toEqual({ h: 15, min: 45 });
    expect(parseTypedClock("15h30", "fr")).toEqual({ h: 15, min: 30 });
    expect(parseTypedClock("15.30", "de")).toEqual({ h: 15, min: 30 });
    expect(parseTypedClock("午後3時30分", "ja")).toEqual({ h: 15, min: 30 });
    expect(parseTypedClock("25:00", "en")).toBeNull();
    expect(parseTypedClock("13pm", "en")).toBeNull();
    expect(parseTypedClock("soon", "en")).toBeNull();
    expect(clockLabel({ h: 15, min: 0 }, "en")).toBe("3:00 PM");
    expect(clockLabel({ h: 15, min: 0 }, "fr")).toBe("15:00");
  });
  it("lays a month out in weeks from the language's first day, and names zones in words", () => {
    // November 2026 starts on a Sunday: the first cell for English, the 26th of October for French (Monday first).
    expect(weekStart("en")).toBe(0);
    expect(weekStart("fr")).toBe(1);
    expect(monthGrid(2026, 11, 0)[0]![0]).toEqual({ y: 2026, m: 11, d: 1 });
    expect(monthGrid(2026, 11, 1)[0]![0]).toEqual({ y: 2026, m: 10, d: 26 });
    // Only the weeks the month needs: five for November 2026 from Sunday, six from Monday; four for February 2026.
    expect(monthGrid(2026, 11, 0)).toHaveLength(5);
    expect(monthGrid(2026, 11, 1)).toHaveLength(6);
    expect(monthGrid(2026, 2, 0)).toHaveLength(4);
    expect(zoneShort("Etc/UTC")).toBe("UTC");
    expect(zoneShort(NY)).toBe("New York");
    expect(zoneShort(TOKYO)).toBe("Tokyo");
    expect(addMonths({ y: 2026, m: 1, d: 31 }, 1)).toEqual({ y: 2026, m: 2, d: 28 });
    expect(addMonths({ y: 2026, m: 1, d: 15 }, -2)).toEqual({ y: 2025, m: 11, d: 15 });
    expect(parseDay("2026-11-31")).toBeNull();
    expect(zoneName(NY, "en", Date.UTC(2026, 10, 12))).toMatch(/Eastern/);
    expect(zoneName(TOKYO, "ja", Date.UTC(2026, 10, 12))).toMatch(/日本/);
    expect(nextHalfHour(Date.UTC(2026, 10, 12, 20, 10), NY)).toEqual({ h: 15, min: 30 });
    expect(nextHalfHour(Date.UTC(2026, 10, 12, 20, 30), NY)).toEqual({ h: 16, min: 0 });
  });
  it("holds a duration as an amount and a unit in words, and sends whole milliseconds, held to its min and max", () => {
    const length = spec({ type: "duration", min: 60_000, max: 86_400_000 });
    expect(formArgs([length], { f: "90|minute" }, {})).toEqual({ f: 5_400_000 });
    expect(formArgs([length], { f: "1,5|hour" }, {})).toEqual({ f: 5_400_000 });
    expect(formArgs([length], { f: "|minute" }, {})).toEqual({});
    // A default in ms shows in its largest whole unit: 3 days, 90 minutes; Settings' "10m" reads too.
    expect(spec({ type: "duration", default: 3 * 86_400_000 }).initial).toBe("3|day");
    expect(spec({ type: "duration", default: 5_400_000 }).initial).toBe("90|minute");
    expect(spec({ type: "duration", default: "10m" }).initial).toBe("10|minute");
    expect(spec({ type: "duration", default: 14 * 86_400_000 }).initial).toBe("2|week");
    expect(spec({ type: "duration" }).initial).toBe("|minute");
    expect(fieldProblem(length, "soon|minute", say)).toBe("Enter a number.");
    expect(fieldProblem(length, "30|second", say, false, "en")).toBe("Enter 1 minute or more.");
    expect(fieldProblem(length, "2|day", say, false, "en")).toBe("Enter 1 day or less.");
    // French puts a narrow space between the number and its unit.
    expect(fieldProblem(length, "2|day", say, false, "fr")?.replace(/\s/gu, " ")).toBe("Enter 1 jour or less.");
    expect(fieldProblem(length, "10|minute", say)).toBeUndefined();
    expect(fieldProblem(spec({ type: "duration", required: true }), "|hour", say)).toBe("This field is required.");
    // The unit's word follows the amount, in the person's language.
    expect(unitWord("day", 3, "en")).toBe("days");
    expect(unitWord("day", 1, "en")).toBe("day");
    expect(unitWord("day", 3, "fr")).toBe("jours");
    expect(unitWord("hour", null, "ja")).toBe("時間");
    expect(readDuration(durationOf(0))).toEqual({ amount: "0", unit: "minute" });
    expect(durationMs("2|week")).toBe(14 * 86_400_000);
  });
});

describe("the server's words about a field (400 field_invalid)", () => {
  it("are read with the field they name, and said in place", () => {
    const error = pageErrorOf(new ApiError(400, "field_invalid", "That channel isn't in this server. Pick another.", undefined, undefined, "channel"));
    expect(error).toEqual({ status: 400, code: "field_invalid", message: "That channel isn't in this server. Pick another.", field: "channel" });
    const host = { t: say, isOwner: true };
    expect(problemOf({ outcome: "invalid", words: "Pick another.", field: "channel" }, host)).toEqual({ words: "Pick another." });
  });
  it("come from the mock's call route for a pick that isn't the server's, and the method never runs", () => {
    setKit3Lists(() => ({ channels: [{ id: C1, name: "giveaways", kind: "text", category: null }, { id: C2, name: "Lounge", kind: "voice", category: null }], roles: [{ id: R1, name: "Mods", color: 0 }], members: KIT3_PEOPLE }));
    const book = kit3Book(0);
    const scope = { guild: "900000000000000002", preview: false };
    const start = (args: Record<string, unknown>) => { try { kit3Call(book, "giveaway_start", { prize: "Nitro", ends: new Date(Date.now() + 60_000).toISOString(), ...args }, "guildAdmin", scope); return null; } catch (error) { return error as ApiError; } };
    expect(start({ channel: C2 })).toMatchObject({ status: 400, code: "field_invalid", field: "channel" });
    expect(start({ channel: C1, roles: ["999999999999999999"] })).toMatchObject({ code: "field_invalid", field: "roles" });
    expect(start({ channel: C1, ends: "2026-11-12T15:00" })).toMatchObject({ code: "field_invalid", field: "ends" });
    expect(book.giveaway.prize).toBe("Nitro for a year");
    expect(start({ channel: C1, roles: [R1] })).toBeNull();
    expect(book.giveaway.prize).toBe("Nitro");
    // The member search: names and usernames that start with what was typed first, then those that have it.
    const found = searchKit3People("ro").map(one => one.name);
    expect(found[0]).toBe("Rowan");
    expect(found).toEqual(expect.arrayContaining(["Mika", "Finn"]));
    expect(searchKit3People("")).toEqual([]);
  });
});

describe("progress (kit 3 §2)", () => {
  it("is the share done, cut to 0 and 1, of 100 when no most is given", () => {
    expect(progressOf(1240, 2000)).toEqual({ value: 1240, max: 2000, share: 0.62 });
    expect(progressOf(30, undefined)).toEqual({ value: 30, max: 100, share: 0.3 });
    expect(progressOf(2500, 2000).share).toBe(1);
    expect(progressOf(-5, 10).share).toBe(0);
    expect(progressOf(5, 0).share).toBe(0);
    expect(progressOf("12", "48").share).toBe(0.25);
    expect(progressOf("lots", 10)).toEqual({ value: null, max: 10, share: 0 });
  });
  it("writes its numbers in the person's language, a percent as the share, a duration as lengths of time", () => {
    expect(progressCount(progressOf(1240, 2000), undefined, "en")).toBe("1,240 / 2,000");
    expect(progressCount(progressOf(1240, 2000), undefined, "de")).toBe("1.240 / 2.000");
    expect(progressCount(progressOf(1240, 2000), "percent", "en")).toBe("62%");
    expect(progressCount(progressOf(7_500_000, 14_400_000), "duration", "en")).toBe("2h 5m / 4h");
    expect(progressCount(progressOf(null, 10), undefined, "en")).toBe("—");
  });
  it("is a progressbar with its numbers, in a card on the page and bare in a section, the unit after the count", () => {
    const bar = (p: PageNode["p"]) => ({ t: "Progress" as PageNode["t"], p });
    const page = html({ tree: treeOf([bar({ label: lit("Entries"), value: { data: 0, path: ["n"] }, max: lit(2000), unit: lit("XP"), hint: lit("Ends Friday") })], [{ name: "d", args: {} }]), data: { 0: ready({ n: 1240 }) } });
    expect(page).toContain('class="dash-card dash-progress-card"');
    expect(page).toMatch(/role="progressbar" class="dash-progress-track is-default" aria-valuemin="0" aria-valuemax="2000" aria-valuenow="1240" aria-valuetext="1,240 of 2,000 XP" aria-labelledby="[^"]+"/);
    expect(page).toContain('style="width:max(8px, 62.00%)"');
    expect(page).toContain('<span class="dash-progress-count" aria-hidden="true">1,240 / 2,000<span class="dash-progress-unit"> XP</span></span>');
    expect(page).toContain('<p class="dash-progress-hint">Ends Friday</p>');
    // Over the most: a full bar, its ARIA number kept inside, the words saying how much. A tone from data.
    const over = html({ tree: treeOf([{ t: "Section", p: { title: lit("Goals") }, c: [bar({ label: lit("Boosts"), value: lit(30), max: lit(20), tone: lit("success") })] }]) });
    expect(over).not.toContain("dash-progress-card");
    expect(over).toMatch(/class="dash-progress-track is-success"[^>]*aria-valuenow="20" aria-valuetext="30 of 20"/);
    expect(over).toContain("width:max(8px, 100.00%)");
    // Loading: the label's and count's lines and the bar's shape, in its card.
    const loading = html({ tree: treeOf([bar({ label: lit("Entries"), value: { data: 0, path: ["n"] } })], [{ name: "d", args: {} }]) });
    expect(loading).toContain('class="dash-progress is-loading" aria-busy="true"');
    expect(loading).toContain("dash-skel dash-progress-skel");
    // Bars that follow each other on the page share one card.
    const two = html({ tree: treeOf([bar({ label: lit("A"), value: lit(1) }), bar({ label: lit("B"), value: lit(2) })]) });
    expect(two.match(/dash-progress-card/g)).toHaveLength(1);
    expect(two.match(/role="progressbar"/g)).toHaveLength(2);
  });
  it("is a small bar in a Table's progress column, with its count and unit, and a unit after a number column's value", () => {
    const columns = lit([{ key: "name", label: "Member" }, { key: "xp", label: "To the next level", progress: "next", unit: "XP" }, { key: "coins", label: "Coins", format: "number", unit: "coins", align: "end" }]);
    const out = html({ tree: treeOf([{ t: "Table", p: { of: { data: 0, path: [] }, columns } }], [{ name: "d", args: {} }]), data: { 0: ready([{ name: "Mika", xp: 340, next: 500, coins: 12480 }]) } });
    expect(out).toContain('class="dash-progress-col"');
    expect(out).toMatch(/role="progressbar" class="dash-progress-track is-small is-default" aria-valuemin="0" aria-valuemax="500" aria-valuenow="340" aria-valuetext="340 of 500 XP" aria-label="To the next level"/);
    expect(out).toContain('340 / 500<span class="dash-progress-unit"> XP</span>');
    expect(out).toContain('<span class="dash-cell-text">12,480<span class="dash-progress-unit"> coins</span></span>');
  });
});

describe("picker fields on the page", () => {
  const LISTS: PickList = {
    channels: [{ id: C1, name: "giveaways", kind: "text", category: "Events" }, { id: C2, name: "Lounge", kind: "voice", category: null }],
    roles: [{ id: R1, name: "Mods", color: 0x3498db }, { id: R2, name: "VIP", color: 0 }],
    members: KIT3_PEOPLE.slice(0, 3).map(one => ({ ...one })), loading: false, error: null,
  };
  const draw = (fields: PageNode[], pick?: PickList) => html({ tree: treeOf([form(...fields)]), pick: pick ? () => pick : undefined });
  it("draws one channel with its kind's mark, and several roles as chips with their colour's dot (one multi-pick look)", () => {
    const out = draw([field({ name: "c", label: "Post it in", type: "channel", default: C1 }), field({ name: "v", label: "Where to talk", type: "channel", default: C2 }),
      field({ name: "r", label: "Who can enter", type: "role", multiple: true, default: [R1, R2] })], LISTS);
    expect(out).toContain('role="combobox" class="dash-input dash-pick dash-focus" aria-haspopup="listbox"');
    const marked = (mark: string, name: string) => new RegExp(`lucide-${mark} dash-pick-hash"[^>]*>(?:(?!</svg>).)*</svg><span class="dash-pick-name">${name}</span>`, "s");
    expect(out).toMatch(marked("hash", "giveaways"));
    // A voice channel: the speaker, never the word "voice".
    expect(out).toMatch(marked("volume-2", "Lounge"));
    expect(out).not.toContain(">voice<");
    expect(out.match(/<li class="dash-chip">/g)).toHaveLength(2);
    expect(out).toContain('<span class="dash-pick-dot" style="--role:#3498db" aria-hidden="true"></span><span class="dash-pick-name">Mods</span>');
    expect(out).not.toContain("dash-role-name");
    expect(out).not.toContain("dash-pick-more");
    expect(out).toContain('<label class="dash-label" id=');
  });
  it("offers the server's active threads under their channel only where the field's channelTypes name threads", () => {
    const T1 = "910000000000000101", T2 = "910000000000000102", ELSEWHERE = "910000000000000199";
    // The server sends only active threads (none archived), and only under channels its list has: T2's isn't here.
    const threads = [{ id: T1, name: "plans", parent: C1 }, { id: T2, name: "lost", parent: ELSEWHERE }];
    const plans = { id: T1, name: "plans", detail: null, kind: "thread", group: "Events" };
    expect(channelChoices(LISTS.channels, ["text", "thread"], threads)).toEqual([{ id: C1, name: "giveaways", detail: null, kind: "text", group: "Events" }, plans]);
    // Only under a channel the field offers: with threads alone, or kinds that leave its channel out, none is offered.
    for (const kinds of [undefined, ["thread"], ["text"], ["voice", "thread"]]) expect(channelChoices(LISTS.channels, kinds, threads)!.map(choice => choice.id)).not.toContain(T1);
    // A field asks for threads only when it takes them, and names a chosen one with the thread's mark.
    const drawn = (p: Record<string, unknown>) => {
      const asked: Array<boolean | undefined> = [];
      const out = html({ tree: treeOf([form(field({ name: "c", label: "Chat in", type: "channel", default: T1, ...p }))]), pick: (_kind, _q, _ids, wanted) => { asked.push(wanted); return { ...LISTS, threads }; } });
      return { out, asked: [...new Set(asked)] };
    };
    const taking = drawn({ channelTypes: ["text", "thread"] });
    expect(taking.asked).toEqual([true]);
    expect(taking.out).toMatch(/lucide-message-square dash-pick-hash"[^>]*>(?:(?!<\/svg>).)*<\/svg><span class="dash-pick-name">plans<\/span>/s);
    for (const p of [{}, { channelTypes: ["text"] }]) {
      const plain = drawn(p);
      expect(plain.asked).toEqual([false]);
      expect(plain.out).toContain('<span class="dash-pick-gone">Unknown channel</span>');
    }
  });
  it("never sets a thread in under another channel: a forum's post or a news channel's thread is offered only with its own channel (code review M2)", () => {
    const GENERAL = "910000000000000201", IDEAS = "910000000000000202", NEWS = "910000000000000203", TALK = "910000000000000204";
    const channels = [{ id: GENERAL, name: "general", kind: "text" as const, category: "Chat" }, { id: IDEAS, name: "ideas", kind: "forum" as const, category: "Chat" },
      { id: NEWS, name: "news", kind: "announcement" as const, category: "Chat" }, { id: TALK, name: "talk", kind: "text" as const, category: "Chat" }];
    const threads = [{ id: "910000000000000211", name: "bug report", parent: IDEAS }, { id: "910000000000000212", name: "launch", parent: NEWS },
      { id: "910000000000000213", name: "plans", parent: GENERAL }, { id: "910000000000000214", name: "later", parent: TALK }];
    const parentOf = new Map(threads.map(thread => [thread.id, thread.parent]));
    for (const kinds of [["text", "thread"], ["text", "thread", "voice"], ["forum", "thread"], ["text", "forum", "announcement", "thread"], ["thread"]]) {
      const lines = channelChoices(channels, kinds, threads)!;
      // Each thread follows its own channel, or a thread of that same channel.
      lines.forEach((line, i) => {
        if (line.kind !== "thread") return;
        const above = lines.slice(0, i).reverse().find(other => other.kind !== "thread");
        expect(above?.id, `${line.name} with ${kinds.join(",")}`).toBe(parentOf.get(line.id));
      });
      const offered = new Set(lines.filter(line => line.kind !== "thread").map(line => line.id));
      expect(lines.filter(line => line.kind === "thread").map(line => line.id)).toEqual(threads.filter(thread => offered.has(thread.parent)).sort((a, b) =>
        channels.findIndex(channel => channel.id === a.parent) - channels.findIndex(channel => channel.id === b.parent)).map(thread => thread.id));
    }
    // The review's case: Chat channels take text, threads and voice. The forum's post and the news thread aren't offered.
    expect(channelChoices(channels, ["text", "thread", "voice"], threads)!.map(line => line.name)).toEqual(["general", "plans", "talk", "later"]);
  });
  it("says what to pick with nothing chosen, and never shows a bare id: one nobody can name is unknown", () => {
    const out = draw([field({ name: "c", label: "Post it in", type: "channel" }), field({ name: "m", label: "Host", type: "member" }), field({ name: "r", label: "Roles", type: "role", multiple: true })]);
    expect(out).toContain('<span class="dash-pick-none">Pick a channel</span>');
    expect(out).toContain('<span class="dash-pick-none">Pick a member</span>');
    expect(out).toContain('<span class="dash-pick-none dash-chips-hint">Pick roles</span>');
    const unknown = draw([field({ name: "c", label: "C", type: "channel", default: C1 })]);
    expect(unknown).toContain('<span class="dash-pick-gone">Unknown channel</span>');
    expect(unknown).not.toContain(`>${C1}<`);
    // A person named by the search while it looks them up: on the way, then their name.
    const [a] = KIT3_PEOPLE;
    const pending = draw([field({ name: "m", label: "Host", type: "member", default: a!.id })], { members: [], loading: false, error: null, search: true, naming: true });
    expect(pending).toContain('<span class="dash-pick-none">Loading members…</span>');
    const named = draw([field({ name: "m", label: "Host", type: "member", default: a!.id })], { members: [], loading: false, error: null, search: true, named: [{ ...a! }] });
    expect(named).toContain(`<bdi class="dash-pick-name">${a!.name}</bdi>`);
  });
  it("asks the member search for who a chosen id is", () => {
    const asked: Array<readonly string[] | undefined> = [];
    const [a] = KIT3_PEOPLE;
    html({ tree: treeOf([form(field({ name: "m", label: "Host", type: "member", default: a!.id }))]), pick: (_kind, _q, ids) => { asked.push(ids); return { loading: false, error: null, search: true }; } });
    expect(asked).toContainEqual([a!.id]);
    expect(searchKit3People(a!.id)).toEqual([a]);
    expect(searchKit3People("999999999999999999")).toEqual([]);
  });
  it("draws several people or choices as chips in the box, each with a cross for a pointer", () => {
    const [a, b] = KIT3_PEOPLE;
    const out = draw([field({ name: "h", label: "Hosts", type: "member", multiple: true, default: [a!.id, b!.id] }),
      field({ name: "s", label: "Rules", type: "select", multiple: true, default: ["week"], choices: [{ label: "In the server for a week", value: "week" }, { label: "Verified", value: "email" }] })], { ...LISTS, members: KIT3_PEOPLE.slice(0, 3).map(one => ({ ...one })) });
    expect(out).toContain('class="dash-input dash-chips"');
    expect(out.match(/<li class="dash-chip is-person">/g)).toHaveLength(2);
    expect(out).toContain(`<bdi class="dash-pick-name">${a!.name}</bdi>`);
    expect(out).toContain(`aria-label="Remove ${a!.name}"`);
    expect(out).toContain('tabindex="-1" class="dash-chip-x"');
    expect(out).toContain('<span class="dash-pick-name">In the server for a week</span>');
    expect(out).toContain('role="combobox" class="dash-chips-open"');
  });
  it("draws a date, and a date with a time and the person's time zone under them", () => {
    const out = draw([field({ name: "d", label: "Next draw", type: "date", default: "2026-11-12" }), field({ name: "w", label: "Ends", type: "datetime" })]);
    expect(out).toContain('class="dash-input dash-pick dash-day dash-focus" aria-haspopup="dialog"');
    expect(out).toContain(">Nov 12, 2026<");
    expect(out).toContain('<span class="dash-pick-none">Pick a date</span>');
    expect(out).toContain('aria-label="Ends, time"');
    expect(out).toMatch(/class="dash-when-zone">Times are in your time zone \([^<]+\)\.<\/p>/);
  });
  it("draws a length of time as an amount and its unit in words", () => {
    const out = draw([field({ name: "d", label: "Time between giveaways", type: "duration", default: 3 * 86_400_000 })]);
    expect(out).toMatch(/class="dash-input dash-dur-amount"[^>]* value="3"/);
    expect(out).toContain(">days<");
    expect(out).toContain('<label class="sr-only" for=');
    expect(out).not.toContain("3d");
  });
});

describe("done words (docs/design/pages.md, Done words)", () => {
  it("are a result's `done` alone, plain, cut at 200 characters", () => {
    expect(doneWords({ done: " Banned. Told them by DM. " })).toBe("Banned. Told them by DM.");
    expect(doneWords({ done: "x".repeat(250) })).toHaveLength(200);
    expect([...doneWords({ done: "😀".repeat(201) })!]).toHaveLength(200);
    for (const none of [undefined, null, "Banned", ["done"], { done: 3 }, { done: "  " }, { ok: true, message: "shown?" }]) expect(doneWords(none)).toBeUndefined();
  });
  beforeEach(() => { toastSuccess.mockClear(); toastError.mockClear(); });
  it("go in the page's toast, in the success look at the bottom in the middle, titled with the bot's name; nothing is drawn by the button", () => {
    const host = { t: say, isOwner: true, botName: "mochi" };
    let checks = 0;
    const said: string[] = [];
    pressEnded({ outcome: "ok", done: "Banned. Told them by DM." }, true, host, words => said.push(words), () => checks++);
    expect(toastSuccess).toHaveBeenCalledWith("mochi says", expect.objectContaining({ description: "Banned. Told them by DM.", position: "bottom-center", classNames: { icon: "text-dc-green-text" } }));
    // Whoever pressed is told even when the button has gone (its row left the list); only the check needs the button.
    pressEnded({ outcome: "ok", done: "Gone." }, false, host, words => said.push(words), () => checks++);
    expect(toastSuccess).toHaveBeenLastCalledWith("mochi says", expect.objectContaining({ description: "Gone.", position: "bottom-center", classNames: { icon: "text-dc-green-text" } }));
    // A method that says nothing: no toast and no check, as before kit 3.
    pressEnded({ outcome: "ok" }, true, host, words => said.push(words), () => checks++);
    expect(toastSuccess).toHaveBeenCalledTimes(2);
    expect(checks).toBe(1);
    // A no still says no, by the button.
    pressEnded({ outcome: "refused", words: "You need Ban Members." }, true, host, words => said.push(words), () => checks++);
    expect(said).toEqual(["You need Ban Members."]);
    expect(toastError).not.toHaveBeenCalled();
  });
  it("show a check before the words, which stay (round 5, critic 2: never a bare green box)", () => {
    const shown = renderToStaticMarkup(<Words busy={false} done>Save</Words>);
    expect(shown).toMatch(/^<svg[^>]*dash-btn-done[^>]*>.*<\/svg><span>Save<\/span>$/);
    expect(shown).not.toContain("opacity-0");
    expect(renderToStaticMarkup(<Words busy={false}>Save</Words>)).toBe("<span>Save</span>");
    // While a call runs, the dots, not the check.
    expect(renderToStaticMarkup(<Words busy done>Save</Words>)).not.toContain("dash-btn-done");
  });
  it("come back from the mock's methods", () => {
    setKit3Lists(() => ({ channels: [], roles: [{ id: R1, name: "Mods", color: 0 }], members: KIT3_PEOPLE }));
    const scope = { guild: "900000000000000002", preview: false };
    expect(doneWords(kit3Call(kit3Book(0), "giveaway_give_role", { role: R1, user: KIT3_PEOPLE[0]!.id }, "guildAdmin", scope))).toBe("Gave them the role.");
    expect(doneWords(kit3Call(kit3Book(0), "giveaway_hosts_save", { hosts: [KIT3_PEOPLE[0]!.id, KIT3_PEOPLE[1]!.id] }, "guildAdmin", scope))).toBe("Saved. 2 hosts can run giveaways.");
  });
});

describe("the member search (code review item 8)", () => {
  it("asks for a name without the \"@\" Discord people type, and for a pasted mention or id as the id", () => {
    expect(memberQuery("@ada")).toBe("ada");
    expect(memberQuery("  @@Ada Lovelace ")).toBe("Ada Lovelace");
    expect(memberQuery("@")).toBe("");
    expect(memberQuery("<@!123456789012345678>")).toBe("123456789012345678");
    expect(memberQuery("<@123456789012345678>")).toBe("123456789012345678");
    expect(memberQuery("123456789012345678")).toBe("123456789012345678");
    expect(memberQuery("ada@home")).toBe("ada@home");
  });
});

describe("a length of time's amount (security re-review b2, item 4)", () => {
  it("is read in a time linear in its length, and only a few digits long", () => {
    expect(durationAmount("3")).toBe(3);
    expect(durationAmount("1,5")).toBe(1.5);
    expect(durationAmount(".5")).toBe(0.5);
    for (const bad of ["", "1.", "1.2.3", "-1", "1e3", "x", "1".repeat(17)]) expect(durationAmount(bad), bad).toBeNull();
    const started = performance.now();
    expect(durationAmount("1".repeat(100_000) + "x")).toBeNull();
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe("the Giveaways mock page (?mockPages=kit3)", () => {
  it("is in kit 3's shapes and answers its data", () => {
    const kinds = new Set<string>();
    const walk = (node: PageNode) => { kinds.add(node.t); for (const kid of node.c ?? []) if (typeof (kid as PageNode).t === "string") walk(kid as PageNode); if (node.row) walk(node.row); };
    walk(GIVEAWAYS_TREE.root);
    expect([...kinds]).toEqual(expect.arrayContaining(["Progress", "Field", "Form", "Button", "Table", "List"]));
    const book = kit3Book(0);
    expect(kit3Data(book, "giveaway_now")).toMatchObject({ entries: 1240, goal: 2000 });
    expect((kit3Data(book, "giveaway_levels") as unknown[]).length).toBe(8);
  });
});
