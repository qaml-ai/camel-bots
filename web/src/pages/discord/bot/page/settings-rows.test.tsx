import { readFileSync } from "node:fs";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { COMMON_TIME_ZONES, TIME_ZONE_OPTIONS, type BotConfigView, type ConfigOption } from "@shared/bot-config";
import type { ConfigForm } from "../config";
import { channelTargets, type ConfigEdit } from "../config-pickers";
import type { PickerTargets } from "../config-picker-fields";
import { draftReducer, narrowedTo, NO_DRAFT, settingsPatch, type SettingsDraft } from "./settings-edits";
import { C1, C2, C3, R1, R2, SCHEMA, view } from "./settings-fixture";
import { lineDetail } from "./pick";
import { SettingsRows, SettingsView } from "./settings-rows";
import { UnsavedBarRoom } from "./unsaved-bar";

vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
vi.mock("@/i18n", async () => {
  const real = await vi.importActual<typeof import("@/i18n")>("@/i18n");
  return { ...real, useI18n: () => ({ t: (message: string, values?: Record<string, string | number>) => real.formatMessage(message, values) }) };
});

const LOUNGE = "910000000000000009";
// The shape the picker gets: a server's channels as `channelTargets` gives them, each with its kind.
const CHANNELS = channelTargets([{ id: C1, name: "results", kind: "text", category: "Text channels" }, { id: C2, name: "game-night", kind: "text", category: "Text channels" },
  { id: LOUNGE, name: "Lounge", kind: "voice", category: "Voice channels" }, { id: "910000000000000010", name: "Events", kind: "category", category: null }])!;
const ROLES = [{ id: R1, name: "@Dungeon Master", detail: null, color: 0xf0b232 }, { id: R2, name: "@Players", detail: null }];
const targetsFor = (option: ConfigOption): PickerTargets => ({ targets: option.type === "channel" || option.type === "channels" ? CHANNELS : ROLES, loading: false, error: null });

// What someone does, as SettingsRows hands it to the draft.
type Step = (draft: SettingsDraft, latest: BotConfigView) => SettingsDraft;
const typed = (key: string, raw: string): Step => (draft, latest) => draftReducer(draft, { type: "edit", latest, key, raw, settle: false });
const chose = (key: string, raw: ConfigEdit): Step => (draft, latest) => draftReducer(draft, { type: "edit", latest, key, raw, settle: true });
const left = (key: string): Step => (draft, latest) => draftReducer(draft, { type: "leave", latest, key });
const reset = (key: string): Step => (draft, latest) => draftReducer(draft, { type: "reset", latest, key });
const tried: Step = draft => draftReducer(draft, { type: "tried" });
const cleared: Step = draft => draftReducer(draft, { type: "clear" });
const after = (data: BotConfigView, ...steps: Step[]) => steps.reduce((draft, step) => step(draft, data), NO_DRAFT);

type ViewProps = ComponentProps<typeof SettingsView>;
const NOOP = () => {};
function draw(data: BotConfigView, draft: SettingsDraft = NO_DRAFT, more: Partial<ViewProps> = {}) {
  const props: ViewProps = {
    formId: "the-form", idBase: `config-live-${data.guild ?? "defaults"}`, data: draft.base ?? data, draft, saving: false, failure: null, asking: false, targetsFor,
    onEdit: NOOP, onLeave: NOOP, onResetRow: NOOP, onResetEdits: NOOP, onSave: NOOP, onLoadAgain: NOOP, onAskResetAll: NOOP, onResetAll: NOOP, ...more,
  };
  return renderToStaticMarkup(createElement(SettingsView, props)).replaceAll("&#x27;", "'");
}

const ID = (key: string, place = "g1") => `config-live-${place}-${key}`;
/** The opening tag of the element with this id. */
const tag = (out: string, id: string) => out.match(new RegExp(`<[a-z]+\\b[^>]*\\sid="${id}"[^>]*>`))?.[0] ?? "";
const count = (out: string, text: string) => out.split(text).length - 1;
/** Each row as drawn: its label, what comes before its control (its words, and "Reset" when it has one), and its control with the line under it. */
function rows(out: string) {
  return out.split(/<div class="dash-setting(?: is-[a-z]+)?">/).slice(1).map(chunk => {
    const [before = "", rest = ""] = chunk.split('<div class="dash-setting-control">');
    return { label: before.match(/class="dash-setting-title"[^>]*>([^<]*)</)?.[1] ?? "", before, control: rest.slice(0, rest.indexOf("</div>")) };
  });
}
const rowOf = (out: string, label: string) => rows(out).find(row => row.label === label);
/** A button by its words: its opening tag and whatever comes before the words inside it. */
/** A button by its words, from its opening tag to them. A button that can be busy keeps its words in a span, under the dots. */
const buttonNamed = (out: string, words: string) => {
  const end = [`${words}</button>`, `>${words}</span>`].map(text => out.indexOf(text)).find(at => at >= 0) ?? -1;
  return end < 0 ? "" : out.slice(out.lastIndexOf("<button", end), end);
};
/** The rows with a way back to the default: "Reset" at the bot's defaults, "Use bot default" in a server. */
const resets = (out: string) => [...out.matchAll(/aria-label="(?:Reset|Use bot default for) ([^"]*)"/g)].map(match => match[1]);
const CONFLICT = "These settings changed somewhere else. Load them again, then make your changes again.";

describe("the rows", () => {
  it("draws one card of rows for each group, in the bot's order, a group's name as a small heading", () => {
    const out = draw(view());
    expect([...out.matchAll(/<h3 class="dash-settings-group">([^<]*)<\/h3>/g)].map(match => match[1])).toEqual(["Messages", "Server"]);
    expect(count(out, 'class="dash-card dash-setting-card"')).toBe(3);
    expect(rows(out).map(row => row.label)).toEqual(["Enabled", "Cooldown", "Note", "Greeting", "Tone", "Results channel", "Watched channels", "Game master role", "Roles to ping", "Reminder every", "Time zone"]);
    // The rows with no group come first, in a card with no heading.
    expect(out.indexOf(">Note</label>")).toBeLessThan(out.indexOf(">Messages</h3>"));
  });
  it("gives every row its label, bound to the row's one control, and its line of helper text", () => {
    const out = draw(view());
    for (const [key, option] of Object.entries(SCHEMA)) {
      expect(out, key).toContain(`<label class="dash-setting-title" for="${ID(key)}">${option.label}</label>`);
      expect(count(out, ` id="${ID(key)}"`), key).toBe(1);
    }
    expect(out).toContain(`<p id="${ID("enabled")}-help" class="dash-setting-note">Turn game night on or off.</p>`);
    expect(tag(out, ID("enabled"))).toContain(`aria-describedby="${ID("enabled")}-help"`);
    expect(tag(out, ID("cooldown"))).toContain(`aria-describedby="${ID("cooldown")}-help"`);
    expect(tag(out, ID("results"))).toContain(`aria-describedby="${ID("results")}-help"`);
    // A row with no helper text has none, and nothing points at one.
    expect(out).not.toContain(`${ID("note")}-help`);
  });
  it("draws the control each kind of setting takes", () => {
    const out = draw(view());
    const enabled = tag(out, ID("enabled"));
    for (const part of ["<input", 'type="checkbox"', 'role="switch"', 'class="dash-switch"', 'checked=""']) expect(enabled).toContain(part);
    expect(out).toContain('<div class="dash-setting is-switch">');
    const cooldown = tag(out, ID("cooldown"));
    for (const part of ["<input", 'type="number"', 'min="0"', 'max="3600"', 'value="30"', "dash-input dash-setting-short"]) expect(cooldown).toContain(part);
    const note = tag(out, ID("note"));
    for (const part of ["<input", 'type="text"', 'class="dash-input"', 'value=""']) expect(note).toContain(part);
    // Long text goes under its label.
    const greeting = tag(out, ID("greeting"));
    expect(greeting).toMatch(/^<textarea\b/);
    expect(greeting).toMatch(/maxlength="200"/i);
    expect(out).toContain(">Hello!</textarea>");
    expect(out).toContain('<div class="dash-setting is-long">');
    // The dashboard's own select, closed, showing the choice by its name.
    const tone = tag(out, ID("tone"));
    for (const part of ["<button", 'role="combobox"', "dash-select"]) expect(tone).toContain(part);
    expect(rowOf(out, "Tone")!.control).toContain(">Friendly<");
    expect(out).not.toContain("<option value=\"friendly\"");
    // Channels and roles: a closed field that opens a list.
    for (const key of ["results", "watched", "master", "pings"]) {
      const pick = tag(out, ID(key));
      for (const part of ["<button", 'type="button"', 'role="combobox"', "dash-input dash-pick dash-focus", 'aria-haspopup="listbox"', 'aria-expanded="false"']) expect(pick, key).toContain(part);
    }
    expect(rowOf(out, "Results channel")!.control).toContain('<span class="dash-pick-none">Where the command ran</span>');
    expect(rowOf(out, "Watched channels")!.control).toContain('<span class="dash-pick-none">None</span>');
    expect(out).not.toContain('role="listbox"');
    // A time is typed and read back; a time zone is typed into Discord's searchable drop-down (never the browser's
    // suggestions) and says its clock.
    const every = tag(out, ID("every"));
    for (const part of ["<input", 'type="text"', 'value="1h"']) expect(every).toContain(part);
    // "1h" reads as what was typed, so only its range shows; "90m" says how it reads.
    expect(out).toContain(`<p id="${ID("every")}-hint" class="dash-setting-hint">From 1m to 1w.</p>`);
    expect(every).toContain(`aria-describedby="${ID("every")}-hint"`);
    const data = view();
    expect(draw(data, after(data, typed("every", "90m")))).toContain(`<p id="${ID("every")}-hint" class="dash-setting-hint">Reads as 1h 30m. From 1m to 1w.</p>`);
    const zone = tag(out, ID("zone"));
    for (const part of ["<input", 'value="UTC"', 'role="combobox"', 'aria-autocomplete="list"', `aria-describedby="${ID("zone")}-hint"`]) expect(zone).toContain(part);
    expect(out).not.toContain("<datalist");
    expect(out).not.toMatch(/\slist="/);
    expect(out).toMatch(new RegExp(`<p id="${ID("zone")}-hint" class="dash-setting-hint">[^<]*(\\d|[AP]M) there now\\.</p>`));
  });
  it("names a chosen channel with its # and a chosen role as a pill in the role's colour", () => {
    const out = draw(view({ results: C1, watched: [C1, C2], master: R1, pings: [R2, R1] }));
    const results = rowOf(out, "Results channel")!.control;
    expect(results).toContain("dash-pick-hash");
    expect(results).toContain('<span class="dash-pick-name">results</span>');
    expect(results).not.toContain("#results");
    expect(rowOf(out, "Watched channels")!.control).toContain('<span class="dash-pick-more">+1</span>');
    expect(rowOf(out, "Game master role")!.control).toContain('<span class="dash-role" style="--role:#f0b232"><span class="dash-role-name">Dungeon Master</span></span>');
    const pings = rowOf(out, "Roles to ping")!.control;
    expect(pings).toContain('<span class="dash-role"><span class="dash-role-name">Players</span></span>');
    expect(pings).toContain('<span class="dash-pick-more">+1</span>');
    // One that is gone from the server says so, and can still be changed.
    expect(rowOf(draw(view({ results: C3 })), "Results channel")!.control).toContain(`<span class="dash-pick-gone">Unavailable (${C3})</span>`);
    // Another kind has its own mark, and says its kind on its line in the list, after its category; a category has no mark.
    const lounge = rowOf(draw(view({ results: LOUNGE })), "Results channel")!.control;
    expect(lounge).toMatch(/<svg[^>]*class="lucide lucide-volume-2 dash-pick-hash"[^>]*>.*<\/svg><span class="dash-pick-name">Lounge<\/span>/);
    expect(lounge).not.toContain("lucide-hash");
    expect(rowOf(draw(view({ results: "910000000000000010" })), "Results channel")!.control).toContain('<span class="dash-pick-value"><span class="dash-pick-name">Events</span>');
    expect(CHANNELS.map(target => lineDetail(target, "channel"))).toEqual(["Text channels", "Text channels", "Voice channels · voice", "category"]);
  });
  it("never says the old form's words, and has no box to tick before a row can be changed", () => {
    const data = view();
    for (const out of [draw(data), draw(view({ cooldown: 90, results: C1 })), draw(view({ note: "x" }, { guild: null })), draw(data, after(data, typed("note", "x"), chose("enabled", false)))]) {
      for (const old of ["Override", "override", "Inherited", "inherited", "built-in", "Save settings", "Reset all settings", "schema"]) expect(out).not.toContain(old);
      expect(count(out, 'type="checkbox"')).toBe(count(out, 'role="switch"'));
      expect(out).not.toMatch(/\sdisabled(?:=""|\s|>)/);
    }
  });
  it("leaves out a row whose condition isn't met, as soon as the row it depends on changes", () => {
    const data = view();
    expect(rowOf(draw(data), "Greeting")).toBeDefined();
    expect(rowOf(draw(view({ enabled: false })), "Greeting")).toBeUndefined();
    expect(rowOf(draw(data, after(data, chose("enabled", false))), "Greeting")).toBeUndefined();
    const off = view({ enabled: false });
    expect(rowOf(draw(off, after(off, reset("enabled"))), "Greeting")).toBeDefined();
    // A group with no row left has no card and no heading.
    const few = view({ enabled: false }, { schema: { enabled: SCHEMA.enabled!, greeting: SCHEMA.greeting! } });
    expect(draw(few)).not.toContain("Messages");
    expect(count(draw(few), 'class="dash-card dash-setting-card"')).toBe(1);
  });
  it("has no control for a channel or a role at the bot's own defaults: each server chooses its own", () => {
    const out = draw(view({}, { guild: null }));
    expect(count(out, '<p class="dash-setting-quiet">Each server chooses this.</p>')).toBe(4);
    expect(out).not.toContain("dash-pick");
    expect(out).toContain('<div class="dash-setting-title">Results channel</div>');
    expect(out).not.toContain(`for="${ID("results", "defaults")}"`);
    expect(tag(out, ID("cooldown", "defaults"))).toContain('type="number"');
  });
  it("says so when a bot has no settings", () => {
    const out = draw(view({}, { schema: {} }));
    expect(out).toContain('<p class="dash-empty-title">No settings yet.</p>');
    expect(out).not.toContain("Ask camel-builder");
    expect(out).not.toContain("dash-setting-card");
  });
  it("tells the owner how to get one, in the bot's draft", () => {
    const out = draw(view({}, { schema: {} }), NO_DRAFT, { preview: true });
    expect(out).toContain('<p class="dash-empty-title">No settings yet.</p><p class="dash-empty-note">Ask camel-builder to add one.</p>');
    expect(draw(view(), NO_DRAFT, { preview: true })).not.toContain("Ask camel-builder");
  });
});

describe("no line above the rows (kit 4, probe-critic R2)", () => {
  it("never says which server or bot the rows are for: the page is about one", () => {
    expect(draw(view())).not.toContain("dash-settings-lead");
    expect(draw(view({}, { guild: null }))).not.toContain("How mochi works");
  });
  it("has no heading over a group that is the only one", () => {
    const one = draw(narrowedTo(view(), ["greeting", "tone"]));
    expect(one).not.toContain("dash-settings-group");
    expect(rows(one).map(row => row.label)).toEqual(["Greeting", "Tone"]);
    // Two groups still have theirs, one with no name beside one with a name included.
    expect(draw(narrowedTo(view(), ["greeting", "cooldown"]))).toContain('<h3 class="dash-settings-group">Messages</h3>');
    expect([...draw(narrowedTo(view(), ["greeting", "watched"])).matchAll(/<h3 class="dash-settings-group">([^<]*)<\/h3>/g)].map(match => match[1])).toEqual(["Messages", "Server"]);
  });
});

describe("changing rows", () => {
  it("shows no bar until something changes, then the unsaved changes bar with Reset and Save changes", () => {
    const data = view();
    expect(draw(data)).not.toContain("dash-save");
    const draft = after(data, typed("note", "Bring snacks"));
    const out = draw(data, draft);
    expect(tag(out, ID("note"))).toContain('value="Bring snacks"');
    expect(out).toContain('<p class="dash-save-text" role="status"><span class="dash-save-long"><span>You have unsaved changes.</span></span><span class="dash-save-short">Unsaved changes.</span></p>');
    expect(out).toContain('<button type="button" class="dash-save-reset dash-focus">Reset</button>');
    // "Save changes" sends the rows' own form, so Enter in a field saves too.
    expect(tag(out, "the-form")).toMatch(/^<form\b/);
    const save = buttonNamed(out, "Save changes");
    expect(save).toContain('type="submit"');
    expect(save).toContain('form="the-form"');
    expect(save).not.toContain("aria-disabled");
    // What that save sends.
    expect(settingsPatch(data, draft.edits)).toEqual({ patch: { revision: 4, schemaVersion: "1", baseRevision: 9, values: { note: "Bring snacks" } }, problems: {} });
  });
  it("saves several changed rows in one go", () => {
    const data = view({ cooldown: 90 });
    const draft = after(data, chose("enabled", false), chose("tone", "formal"), typed("every", "2h"), left("every"), chose("results", C1), chose("pings", [R1, R2]), reset("cooldown"));
    expect(draw(data, draft)).toContain("You have unsaved changes.");
    expect(settingsPatch(data, draft.edits)).toEqual({
      patch: { revision: 4, schemaVersion: "1", baseRevision: 9, values: { enabled: false, tone: "formal", every: 7_200_000, results: C1, pings: [R1, R2], cooldown: null } },
      problems: {},
    });
  });
  it("drops every change with the bar's Reset: the rows are as saved and the bar is gone", () => {
    const data = view();
    const draft = after(data, typed("note", "x"), chose("enabled", false), cleared);
    expect(draft).toBe(NO_DRAFT);
    const out = draw(data, draft);
    expect(out).not.toContain("dash-save");
    expect(tag(out, ID("note"))).toContain('value=""');
    expect(tag(out, ID("enabled"))).toContain('checked=""');
    expect(out).toBe(draw(data));
  });
  it("shows no bar for a row typed back to what is saved, or a choice put back by hand", () => {
    const data = view();
    expect(draw(data, after(data, typed("cooldown", "3"), typed("cooldown", "30")))).not.toContain("dash-save");
    expect(draw(data, after(data, chose("tone", "formal"), chose("tone", "friendly")))).not.toContain("dash-save");
  });
  it("turns everything off while it saves, and keeps the button green with Discord's dots over its words", () => {
    const data = view();
    const out = draw(data, after(data, typed("note", "x")), { saving: true });
    expect(out).toContain('<fieldset class="dash-settings-set" disabled="">');
    const save = buttonNamed(out, "Save changes");
    for (const part of ['type="button"', 'aria-disabled="true"', 'aria-busy="true"', "bg-dc-green"]) expect(save).toContain(part);
    expect(save).not.toContain('type="submit"');
    // The words keep their room (hidden, not gone), so the button keeps its width; the dots sit over them. No ring.
    // Its words: "Save changes" with room, "Save" on a phone.
    expect(out).toContain('<span class="opacity-0"><span class="dash-save-long">Save changes</span><span class="dash-save-short">Save</span></span>');
    expect(out.slice(out.indexOf(">Save changes</span>")).split("</button>")[0]).toContain("dc-dots");
    expect(out).not.toContain("animate-spin");
    expect(out).toContain('<button type="button" class="dash-save-reset dash-focus" disabled="">Reset</button>');
  });
});

describe("a row's Reset", () => {
  it("is only on a row that isn't at the bot's default, and names its setting", () => {
    const data = view({ cooldown: 90 });
    const out = draw(data);
    expect(resets(out)).toEqual(["Cooldown"]);
    // In a server its way back is to the bot's value, in Configuration's words.
    expect(rowOf(out, "Cooldown")!.before).toContain('<button type="button" class="dash-setting-reset dash-focus" aria-label="Use bot default for Cooldown">Use bot default</button>');
    expect(tag(out, ID("cooldown"))).toContain('value="90"');
    expect(resets(draw(view()))).toEqual([]);
    // A change not saved yet makes the row differ too.
    expect(resets(draw(data, after(data, typed("note", "x"), chose("enabled", false))))).toEqual(["Enabled", "Cooldown", "Note"]);
  });
  it("puts the row back to the bot's default in a server, and the save sends that", () => {
    const data = view({ cooldown: 90 });
    const draft = after(data, reset("cooldown"));
    const out = draw(data, draft);
    expect(tag(out, ID("cooldown"))).toContain('value="30"');
    expect(resets(out)).toEqual([]);
    expect(out).toContain("You have unsaved changes.");
    expect(settingsPatch(data, draft.edits)).toEqual({ patch: { revision: 4, schemaVersion: "1", baseRevision: 9, values: { cooldown: null } }, problems: {} });
  });
  it("drops a change that was never saved without anything to send", () => {
    const data = view();
    const draft = after(data, typed("note", "x"), reset("note"));
    expect(draft).toBe(NO_DRAFT);
    expect(draw(data, draft)).not.toContain("dash-save");
  });
  it("works the same at the bot's own defaults", () => {
    const data = view({ note: "old" }, { guild: null });
    expect(resets(draw(data))).toEqual(["Note"]);
    const draft = after(data, reset("note"));
    expect(tag(draw(data, draft), ID("note", "defaults"))).toContain('value=""');
    expect(settingsPatch(data, draft.edits).patch).toEqual({ revision: 4, schemaVersion: "1", values: { note: null } });
  });
  it("is there for a saved value that no longer fits, with a line saying the default is used", () => {
    const data = view({}, { resetKeys: ["tone"] });
    const out = draw(data);
    expect(resets(out)).toEqual(["Tone"]);
    expect(out).toContain(`<p id="${ID("tone")}-unfit" class="dash-setting-note">The saved value no longer fits here, so the default is used.</p>`);
    expect(tag(out, ID("tone"))).toContain(`aria-describedby="${ID("tone")}-unfit"`);
    expect(settingsPatch(data, after(data, reset("tone")).edits).patch.values).toEqual({ tone: null });
  });
});

describe("a value that can't be saved", () => {
  it("shows its problem under the row's control once the field is left, and holds the save", () => {
    const data = view();
    const typing = after(data, typed("cooldown", "9999"));
    expect(draw(data, typing)).not.toContain("dash-setting-problem");
    const out = draw(data, after(data, typed("cooldown", "9999"), left("cooldown")));
    expect(rowOf(out, "Cooldown")!.control).toContain(`<p id="${ID("cooldown")}-problem" class="dash-setting-problem">Enter 3600 or less.</p>`);
    const field = tag(out, ID("cooldown"));
    expect(field).toContain('aria-invalid="true"');
    expect(field).toContain(`aria-describedby="${ID("cooldown")}-help ${ID("cooldown")}-problem"`);
    // The save is held: SettingsRows sends nothing while a row has a problem, and shows every problem instead.
    const { patch, problems } = settingsPatch(data, typing.edits);
    expect(Object.keys(problems)).toEqual(["cooldown"]);
    expect(patch.values).toEqual({});
    const asked = draw(data, after(data, typed("cooldown", "9999"), tried));
    expect(asked).toContain("Enter 3600 or less.");
    expect(buttonNamed(asked, "Save changes")).toContain('type="submit"');
  });
  it("says what to do in plain words, for every kind of problem", () => {
    const data = view();
    const cases: Array<[string, string, string]> = [
      ["cooldown", "", "Enter a number."],
      ["cooldown", "-1", "Enter 0 or more."],
      ["every", "soon", "Type a time like 30s, 10m, 2h or 1d."],
      ["every", "10s", "Enter 1m or more."],
      ["every", "30d", "Enter 1w or less."],
      ["zone", "Mars/Olympus", "Type a time zone like Europe/London or America/New_York."],
      ["greeting", "x".repeat(201), "Use 200 characters or fewer."],
    ];
    for (const [key, raw, words] of cases) {
      const out = draw(data, after(data, typed(key, raw), left(key)));
      expect(out, `${key} ${raw.slice(0, 12)}`).toContain(`<p id="${ID(key)}-problem" class="dash-setting-problem">${words}</p>`);
      expect(count(out, 'class="dash-setting-problem"'), key).toBe(1);
      expect(tag(out, ID(key)), key).toContain('aria-invalid="true"');
    }
    // A choice is whole at once: its problem doesn't wait.
    const many = draw(data, after(data, chose("watched", [C1, C2, C3])));
    expect(many).toContain(`<p id="${ID("watched")}-problem" class="dash-setting-problem">Up to 2.</p>`);
    expect(tag(many, ID("watched"))).toContain('aria-invalid="true"');
  });
  it("is named in the bar when its row is no longer on the page", () => {
    const data = view();
    const steps = [typed("greeting", "x".repeat(201)), chose("enabled", false)];
    const draft = after(data, ...steps);
    expect(rowOf(draw(data, draft), "Greeting")).toBeUndefined();
    expect(draw(data, draft)).not.toContain("dash-save-alert");
    expect(Object.keys(settingsPatch(data, draft.edits).problems)).toEqual(["greeting"]);
    expect(draw(data, after(data, ...steps, tried))).toContain('<div class="dash-save-alert" role="alert"><p><strong>Greeting</strong> Use 200 characters or fewer.</p></div>');
  });
});

describe("a save that didn't go through", () => {
  it("says the settings changed somewhere else, and offers to load them again in place of saving", () => {
    const data = view();
    const out = draw(data, after(data, typed("note", "x")), { failure: { kind: "conflict" } });
    expect(out).toContain(`<div class="dash-save-alert" role="alert"><p>${CONFLICT}</p></div>`);
    expect(buttonNamed(out, "Load again")).toContain('type="button"');
    expect(out).not.toContain("Save changes");
    expect(out).not.toContain("dash-save-reset");
    // The change is still in its row until then.
    expect(tag(out, ID("note"))).toContain('value="x"');
  });
  it("says any other reason in the server's words and keeps the changes to try again", () => {
    const data = view();
    const out = draw(data, after(data, typed("note", "x")), { failure: { kind: "other", text: "Discord didn't answer. Try again." } });
    expect(out).toContain('<div class="dash-save-alert" role="alert"><p>Discord didn\'t answer. Try again.</p></div>');
    expect(buttonNamed(out, "Save changes")).toContain('type="submit"');
    expect(out).not.toContain("Load again");
  });
  it("says it under the cards when nothing is unsaved (the reset of all settings failed)", () => {
    const data = view({ cooldown: 90 });
    const out = draw(data, NO_DRAFT, { failure: { kind: "conflict" } });
    expect(out).not.toContain("dash-save");
    expect(out).toContain(`<p class="dash-setting-problem" role="alert">${CONFLICT}</p>`);
    expect(out).toContain('<button type="button" class="dash-setting-reset dash-focus">Load again</button>');
    const other = draw(data, NO_DRAFT, { failure: { kind: "other", text: "Something went wrong." } });
    expect(other).toContain('<p class="dash-setting-problem" role="alert">Something went wrong.</p>');
    expect(other).not.toContain("Load again");
  });
});

describe("Use bot defaults for all settings", () => {
  const button = '<button type="button" class="dash-setting-reset dash-focus">Use bot defaults for all settings</button>';
  it("is one quiet button under the last card, only in a server that changed something", () => {
    const out = draw(view({ cooldown: 90 }));
    expect(count(out, button)).toBe(1);
    expect(out.indexOf(button)).toBeGreaterThan(out.lastIndexOf('class="dash-card dash-setting-card"'));
    expect(draw(view({}, { resetKeys: ["tone"] }))).toContain(button);
    expect(draw(view())).not.toContain("Use bot defaults");
    expect(draw(view({ note: "x" }, { guild: null }))).not.toContain("Use bot defaults");
  });
  it("isn't offered for a change that isn't saved yet", () => {
    const data = view();
    expect(draw(data, after(data, typed("note", "x")))).not.toContain("Use bot defaults");
  });
  it("is offered by a block that shows only some rows when one of those rows has something saved", () => {
    const data = view({ cooldown: 90 });
    expect(draw(narrowedTo(data, ["note", "tone"]))).not.toContain("Use bot defaults");
    const shown = draw(narrowedTo(data, ["note", "cooldown"]));
    expect(count(shown, button)).toBe(1);
    expect(rows(shown).map(row => row.label)).toEqual(["Cooldown", "Note"]);
  });
});

describe("the keyboard", () => {
  // A server that changed two rows, with one more change waiting: every kind of control and button is on the page.
  const drawn = () => {
    const data = view({ cooldown: 90, results: C1 });
    return draw(data, after(data, typed("note", "x")));
  };
  it("reaches every row's control, every Reset and the bar's buttons in the page's order", () => {
    const out = drawn();
    for (const key of Object.keys(SCHEMA)) {
      const control = tag(out, ID(key));
      expect(control, key).toMatch(/^<(input|textarea|button)\b/);
      expect(control, key).not.toContain("tabindex");
      expect(control, key).not.toMatch(/\sdisabled(?:=""|\s|>)/);
    }
    // Only helpers hidden from everyone are out of the Tab key's way.
    for (const skipped of out.match(/<[a-z]+\b[^>]*tabindex="-1"[^>]*>/gi) ?? []) expect(skipped).toContain('aria-hidden="true"');
    // Everything that can be pressed is a real button, with nothing only a mouse can use.
    const buttons = out.match(/<button\b[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(8);
    for (const button of buttons) expect(button).toMatch(/\stype="(button|submit)"/);
    expect(out).not.toMatch(/<(div|span|p|a)\b[^>]*\srole="button"/);
    expect(out).not.toMatch(/<(div|span|p)\b[^>]*\stabindex=/);
    // The order someone tabbing meets them: a row's Reset just before its control, the bar last.
    const at = [`aria-label="Use bot default for Cooldown"`, ` id="${ID("cooldown")}"`, ` id="${ID("note")}"`, ` id="${ID("zone")}"`, "Use bot defaults for all settings", "dash-save-reset", "Save changes"].map(text => out.indexOf(text));
    expect(at.every(index => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });
  it("shows its focus ring on the plain text buttons, the switch and the channel and role fields", () => {
    const out = drawn();
    const quiet = out.match(/<button\b[^>]*class="dash-(?:setting|save)-reset[^>]*>/g) ?? [];
    expect(quiet.length).toBe(5);
    for (const button of quiet) expect(button).toContain("dash-focus");
    expect(tag(out, ID("results"))).toContain("dash-focus");
    expect(tag(out, ID("enabled"))).toContain('class="dash-switch"');
  });
  it("is the only thing a focus ring shows for: no ring in the dashboard's look answers a mouse or a finger", () => {
    const css = readFileSync(new URL("../../../../index.css", import.meta.url), "utf8");
    const block = css.slice(css.indexOf("/* ==== Bot dashboards"), css.indexOf("/* ==== end bot dashboards ==== */"));
    expect(block.length).toBeGreaterThan(10_000);
    const rules = [...block.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(match => ({ selector: match[1]!.trim().replace(/\s+/g, " "), body: match[2]! }));
    const rings = rules.filter(rule => /(?:^|[;\s])outline\s*:\s*(?!\s|none\b|0\b)/.test(rule.body));
    for (const ring of rings) expect(ring.selector).toContain(":focus-visible");
    expect(rings.map(ring => ring.selector)).toEqual(expect.arrayContaining([".dash-focus:focus-visible", ".dash-switch:focus-visible"]));
    // A channel or role field pressed with a mouse gets focus back when its list closes: no ring then either.
    expect(rules.find(rule => rule.selector === ".dash-pick[data-pointer]")?.body).toMatch(/outline:\s*none/);
    // The ring has room around the plain text buttons.
    expect(rules.find(rule => rule.selector === ".dash-focus:focus-visible")?.body).toMatch(/outline-offset:\s*2px/);
  });
});

// Not a test: this line is checked when the code is type-checked. Every prop ConfigForm has is one SettingsRows takes,
// by the same name and kind, so a page swaps one for the other in one line.
const swapped: (props: ComponentProps<typeof ConfigForm>) => unknown = SettingsRows;
void swapped;

describe("SettingsRows", () => {
  it("draws the rows from what ConfigForm is given", () => {
    const client = new QueryClient();
    const out = renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(SettingsRows, { bot: "bot_mochi", preview: false, data: view({ cooldown: 90 }), onStateChange: NOOP })));
    expect(out).not.toContain("How mochi works");
    expect(rows(out)).toHaveLength(11);
    expect(tag(out, ID("cooldown"))).toContain('value="90"');
    expect(resets(out)).toEqual(["Cooldown"]);
    expect(out).toContain("Use bot defaults for all settings");
    expect(out).not.toContain("dash-save");
    // The test server's rows have ids of their own (`config-preview-…`), apart from a real server's (`config-live-…`).
    const preview = renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(SettingsRows, { bot: "bot_mochi", preview: true, data: view(), onStateChange: NOOP })));
    expect(tag(preview, "config-preview-g1-cooldown")).toContain('type="number"');
    expect(preview).not.toContain("dash-settings-lead");
  });
});

describe("the unsaved changes bar on its own", () => {
  it("has a place of its own in the frame, after everything on the page", () => {
    expect(renderToStaticMarkup(createElement(UnsavedBarRoom, null, createElement("p", null, "the page")))).toBe('<p>the page</p><div class="dash-save-slot"></div>');
  });
});

describe("the time zone's list", () => {
  it("has the common zones, each with the places it is known by, unless its name already says them", () => {
    const detail = (zone: string) => TIME_ZONE_OPTIONS.find(option => option.value === zone)!.detail;
    expect(TIME_ZONE_OPTIONS.map(option => option.value)).toEqual(COMMON_TIME_ZONES.map(([zone]) => zone));
    expect(["UTC", "America/Chicago", "America/New_York", "America/Argentina/Buenos_Aires"].map(detail)).toEqual([undefined, undefined, undefined, undefined]);
    expect(["Europe/London", "Asia/Kolkata", "America/Sao_Paulo"].map(detail)).toEqual(["London and Lisbon", "India", "São Paulo and Brasília"]);
  });
});
