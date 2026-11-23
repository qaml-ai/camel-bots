import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configValueProblem, type BotConfigView, type ConfigPatch, type ConfigValue } from "@shared/bot-config";
import { valueOf, type ConfigEdit } from "../config-pickers";
import { draftReducer, editCounts, groupsOf, hasSaved, isDirty, narrowedTo, NO_DRAFT, resetAllPatch, rowDiffers, serverChanged, settingsPatch, shownValues, type SettingsDraft } from "./settings-edits";
import { C1, C2, C3, R1, view } from "./settings-fixture";

/**
 * The settings form's save as it was written before it took these rules (../config.tsx, `submit`, up to 2026-11-22),
 * kept as the reference: what it sent for these edits, or the problem that stopped it. The patch the rules send must
 * still be the one it sent, so the server sees no difference. The form uses the rules themselves now (checked below).
 */
function configFormSends(data: BotConfigView, edits: Record<string, ConfigEdit | null>): ConfigPatch | string {
  const guild = data.guild;
  const values: Record<string, ConfigValue> = { ...data.values };
  for (const [key, raw] of Object.entries(edits)) {
    const field = data.schema[key];
    if (field) values[key] = raw === null ? data.inheritedValues[key]! : valueOf(field, raw);
  }
  const patchBase = () => ({ revision: data.revision, schemaVersion: data.schemaVersion, ...(guild === null ? {} : { baseRevision: data.baseRevision }) });
  const patch: ConfigPatch = { ...patchBase(), values: {} };
  for (const [key, raw] of Object.entries(edits)) {
    const field = data.schema[key];
    if (!field) continue;
    const value = values[key]!;
    const error = field.type === "number" && raw === "" ? "Enter a number" : configValueProblem(field, value);
    if (error) return `${field.label}: ${error}`;
    patch.values[key] = raw === null ? null : value;
  }
  return patch;
}

const edit = (data: BotConfigView, key: string, raw: ConfigEdit, settle: boolean, draft: SettingsDraft = NO_DRAFT) => draftReducer(draft, { type: "edit", latest: data, key, raw, settle });

describe("what a save sends", () => {
  it("is ConfigForm's own: the settings form keeps its edits and sends its patch by these rules", () => {
    const source = readFileSync(new URL("../config.tsx", import.meta.url), "utf8");
    for (const line of [
      'import { draftReducer, isDirty, NO_DRAFT, resetAllPatch, rowDiffers, settingsPatch, shownValues } from "./page/settings-edits";',
      "const [draft, dispatch] = useReducer(draftReducer, NO_DRAFT);",
      "const { patch, problems: found } = settingsPatch(data, draft.edits);",
      "save.mutate(resetAllPatch(data))",
    ]) expect(source, `ConfigForm's save changed (${line}): it should keep using settings-edits.ts, so the form and the dashboard's Settings send the same patch`).toContain(line);
  });

  it("sends, for every kind of setting changed in a server, the patch ConfigForm sends for the same changes", () => {
    const data = view();
    const edits = {
      enabled: false, greeting: "Welcome!", tone: "formal", cooldown: "45", note: "Bring snacks", results: C1, watched: [C1, C2], master: R1, pings: [R1], every: "2h", zone: "tokyo",
    };
    const { patch, problems } = settingsPatch(data, edits);
    expect(problems).toEqual({});
    expect(patch).toEqual(configFormSends(data, edits));
    expect(patch).toEqual({
      revision: 4, schemaVersion: "1", baseRevision: 9,
      values: { enabled: false, greeting: "Welcome!", tone: "formal", cooldown: 45, note: "Bring snacks", results: C1, watched: [C1, C2], master: R1, pings: [R1], every: 7_200_000, zone: "Asia/Tokyo" },
    });
  });
  it("sends the same patch as ConfigForm at the bot's own defaults, with no server revision", () => {
    const data = view({ note: "old" }, { guild: null });
    const edits = { cooldown: "10", note: "new" };
    const { patch } = settingsPatch(data, edits);
    expect(patch).toEqual(configFormSends(data, edits));
    expect(patch).toEqual({ revision: 4, schemaVersion: "1", values: { cooldown: 10, note: "new" } });
    expect(patch).not.toHaveProperty("baseRevision");
  });
  it("sends null for a row put back to the bot's default, as ConfigForm does", () => {
    const data = view({ cooldown: 90, tone: "formal" });
    const edits = { cooldown: null, tone: "friendly" };
    const { patch } = settingsPatch(data, edits);
    expect(patch).toEqual(configFormSends(data, edits));
    expect(patch.values).toEqual({ cooldown: null, tone: "friendly" });
  });
  it("sends ConfigForm's patch for \"Use bot defaults for all settings\"", () => {
    expect(resetAllPatch(view({ cooldown: 90 }))).toEqual({ revision: 4, schemaVersion: "1", baseRevision: 9, values: {}, resetAll: true });
    expect(resetAllPatch(view({}, { guild: null }))).toEqual({ revision: 4, schemaVersion: "1", values: {}, resetAll: true });
  });
  it("leaves out a row typed back to what is saved, and a reset of a row with nothing saved", () => {
    const data = view({ note: "kept" });
    expect(settingsPatch(data, { cooldown: "30", note: "kept", tone: null }).patch.values).toEqual({});
    expect(isDirty(data, { cooldown: "30", note: "kept", tone: null })).toBe(false);
    expect(isDirty(data, { cooldown: "31" })).toBe(true);
  });
  it("holds back a row that can't be saved, where ConfigForm stops too, and still names the rest", () => {
    const data = view();
    for (const edits of [{ cooldown: "" }, { cooldown: "9999" }, { cooldown: "-1" }, { every: "soon" }, { every: "10s" }, { watched: [C1, C2, C3] }, { zone: "Mars/Olympus" }, { greeting: "x".repeat(201) }] as Array<Record<string, ConfigEdit>>) {
      const key = Object.keys(edits)[0]!;
      const { patch, problems } = settingsPatch(data, { ...edits, note: "fine" });
      expect(Object.keys(problems), key).toEqual([key]);
      expect(patch.values, key).toEqual({ note: "fine" });
      expect(typeof configFormSends(data, edits), key).toBe("string");
    }
  });

  describe("on the mock server", () => {
    afterEach(() => vi.unstubAllGlobals());
    it("is taken as it is, and the same patch a second time is a conflict", async () => {
      vi.resetModules();
      const stored = new Map<string, string>();
      const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); } };
      vi.stubGlobal("window", { location: { origin: "http://localhost:5178", search: "?mock=looks&fast" }, sessionStorage: storage, localStorage: storage });
      const { mockApi } = await import("@/api/mock/index");
      const cozy = "900000000000000001";
      const before = await mockApi.botConfig("bot_mochi", false, cozy);
      const { patch, problems } = settingsPatch(before, { enabled: false, tone: "formal", cooldown: "45", reminderEvery: "2h", zone: "tokyo" });
      expect(problems).toEqual({});
      const saved = await mockApi.setBotConfig("bot_mochi", patch, false, cozy);
      expect(saved.values).toMatchObject({ enabled: false, tone: "formal", cooldown: 45, reminderEvery: 7_200_000, zone: "Asia/Tokyo" });
      expect(serverChanged(saved)).toBe(true);
      expect(rowDiffers(saved, {}, "cooldown")).toBe(true);
      // The settings moved on: what was made on the old ones is refused, by the code the rows read.
      const refused = await mockApi.setBotConfig("bot_mochi", patch, false, cozy).catch((error: unknown) => error);
      expect(refused).toMatchObject({ status: 409, code: "config_conflict" });
      // One row back to the bot's default, then all of them.
      const back = await mockApi.setBotConfig("bot_mochi", settingsPatch(saved, { cooldown: null }).patch, false, cozy);
      expect(back.values.cooldown).toBe(30);
      expect(rowDiffers(back, {}, "cooldown")).toBe(false);
      // A block that shows only two rows puts those back and leaves what it doesn't show.
      const block = ["tone", "cooldown"];
      expect(serverChanged(narrowedTo(back, block))).toBe(true);
      const some = await mockApi.setBotConfig("bot_mochi", resetAllPatch(narrowedTo(back, block)), false, cozy);
      expect(some.values).toMatchObject({ enabled: false, tone: "friendly", cooldown: 30, reminderEvery: 7_200_000, zone: "Asia/Tokyo" });
      expect(serverChanged(narrowedTo(some, block))).toBe(false);
      expect(serverChanged(some)).toBe(true);
      const cleared = await mockApi.setBotConfig("bot_mochi", resetAllPatch(some), false, cozy);
      expect(serverChanged(cleared)).toBe(false);
      expect(cleared.values).toMatchObject({ enabled: true, reminderEvery: before.inheritedValues.reminderEvery, zone: before.inheritedValues.zone });
    });
  });
});

describe("a block that shows only some rows", () => {
  it("is those rows in the bot's order, with only what is saved for them", () => {
    const data = view({ cooldown: 90, note: "kept" }, { resetKeys: ["tone", "zone"] });
    const block = narrowedTo(data, ["zone", "cooldown", "greeting", "gone"]);
    expect(Object.keys(block.schema)).toEqual(["greeting", "cooldown", "zone"]);
    expect(block.overrides).toEqual({ cooldown: 90 });
    expect(block.resetKeys).toEqual(["zone"]);
    expect(block.narrowed).toBe(true);
    // The whole settings are not touched, and what they show stays whole.
    expect(data).not.toHaveProperty("narrowed");
    expect(Object.keys(data.overrides)).toEqual(["cooldown", "note"]);
    expect(block.values).toBe(data.values);
  });
  it("offers \"Use bot defaults for all settings\" only when one of its own rows has something saved", () => {
    const data = view({ cooldown: 90 });
    expect(serverChanged(data)).toBe(true);
    // Only a row the block doesn't show has a server value: no link.
    expect(serverChanged(narrowedTo(data, ["note", "tone"]))).toBe(false);
    expect(serverChanged(narrowedTo(data, ["note", "cooldown"]))).toBe(true);
    // A saved value that no longer fits counts the same way.
    const unfit = view({}, { resetKeys: ["tone"] });
    expect(serverChanged(narrowedTo(unfit, ["note"]))).toBe(false);
    expect(serverChanged(narrowedTo(unfit, ["tone"]))).toBe(true);
    expect(serverChanged(narrowedTo(view({ cooldown: 90 }, { guild: null }), ["cooldown"]))).toBe(false);
  });
  it("puts back only its own rows that have something saved, by name, and never everything", () => {
    const data = view({ cooldown: 90, note: "kept", tone: "formal" }, { resetKeys: ["zone"] });
    const patch = resetAllPatch(narrowedTo(data, ["cooldown", "greeting", "zone"]));
    expect(patch).toEqual({ revision: 4, schemaVersion: "1", baseRevision: 9, values: { cooldown: null, zone: null } });
    expect(patch).not.toHaveProperty("resetAll");
    expect(resetAllPatch(narrowedTo(data, ["tone"])).values).toEqual({ tone: null });
    // The whole block, as before: one word for everything.
    expect(resetAllPatch(data)).toEqual({ revision: 4, schemaVersion: "1", baseRevision: 9, values: {}, resetAll: true });
  });
  it("is checked against the same revisions as the whole settings, in a save and in a reset", () => {
    const data = view({ cooldown: 90 });
    const block = narrowedTo(data, ["cooldown", "note"]);
    const base = ({ values: _values, resetAll: _all, ...rest }: ConfigPatch) => rest;
    expect(base(settingsPatch(block, { note: "x" }).patch)).toEqual(base(settingsPatch(data, { note: "x" }).patch));
    expect(base(resetAllPatch(block))).toEqual(base(resetAllPatch(data)));
    expect(base(resetAllPatch(block))).toEqual({ revision: 4, schemaVersion: "1", baseRevision: 9 });
    const defaults = narrowedTo(view({ note: "old" }, { guild: null }), ["note"]);
    expect(settingsPatch(defaults, { note: "new" }).patch).toEqual({ revision: 4, schemaVersion: "1", values: { note: "new" } });
  });
  it("saves, resets and counts its rows as the whole settings do", () => {
    const data = view({ cooldown: 90 });
    const block = narrowedTo(data, ["cooldown", "note"]);
    expect(settingsPatch(block, { cooldown: null, note: "x" }).patch).toEqual(settingsPatch(data, { cooldown: null, note: "x" }).patch);
    expect(rowDiffers(block, {}, "cooldown")).toBe(true);
    expect(draftReducer(NO_DRAFT, { type: "reset", latest: block, key: "cooldown" }).edits).toEqual({ cooldown: null });
    // A row the block doesn't show is no row of its own.
    expect(edit(block, "tone", "formal", true)).toBe(NO_DRAFT);
  });
});

describe("the draft", () => {
  it("keeps the settings the first change was made on, whatever arrives later", () => {
    const first = view();
    const later = view({ note: "someone else" }, { revision: 5 });
    const draft = edit(first, "note", "mine", false);
    expect(draft.base).toBe(first);
    expect(edit(later, "cooldown", "5", false, draft).base).toBe(first);
    expect(draftReducer(draft, { type: "reset", latest: later, key: "note" })).toBe(NO_DRAFT);
  });
  it("is no draft once a choice is put back by hand", () => {
    const data = view();
    const off = edit(data, "enabled", false, true);
    expect(isDirty(data, off.edits)).toBe(true);
    expect(edit(data, "enabled", true, true, off)).toBe(NO_DRAFT);
  });
  it("lets typed text pass through what is saved, and drops it when the field is left unchanged", () => {
    const data = view();
    const typed = edit(data, "cooldown", "3", false);
    const back = edit(data, "cooldown", "30", false, typed);
    expect(back.edits).toEqual({ cooldown: "30" });
    expect(isDirty(data, back.edits)).toBe(false);
    expect(draftReducer(back, { type: "leave", latest: data, key: "cooldown" })).toBe(NO_DRAFT);
  });
  it("remembers a changed typed row was left, so its problem can show", () => {
    const data = view();
    const typed = edit(data, "cooldown", "9999", false);
    expect(typed.left).toEqual([]);
    const left = draftReducer(typed, { type: "leave", latest: data, key: "cooldown" });
    expect(left.left).toEqual(["cooldown"]);
    expect(draftReducer(left, { type: "leave", latest: data, key: "cooldown" })).toBe(left);
    expect(draftReducer(left, { type: "leave", latest: data, key: "note" })).toBe(left);
  });
  it("puts a row with something saved back with null, and a row with only an unsaved change by dropping the change", () => {
    const data = view({ cooldown: 90 });
    const reset = draftReducer(NO_DRAFT, { type: "reset", latest: data, key: "cooldown" });
    expect(reset.edits).toEqual({ cooldown: null });
    expect(isDirty(data, reset.edits)).toBe(true);
    expect(shownValues(data, reset.edits).cooldown).toBe(30);
    expect(rowDiffers(data, reset.edits, "cooldown")).toBe(false);
    expect(draftReducer(edit(data, "note", "x", false), { type: "reset", latest: data, key: "note" })).toBe(NO_DRAFT);
    // A change made after the reset makes the row its own again.
    expect(edit(data, "cooldown", "12", false, reset).edits).toEqual({ cooldown: "12" });
  });
  it("counts a saved value that no longer fits as something saved", () => {
    const data = view({}, { resetKeys: ["tone"] });
    expect(hasSaved(data, "tone")).toBe(true);
    expect(rowDiffers(data, {}, "tone")).toBe(true);
    expect(draftReducer(NO_DRAFT, { type: "reset", latest: data, key: "tone" }).edits).toEqual({ tone: null });
    expect(serverChanged(data)).toBe(true);
  });
  it("marks a save as asked for, drops everything on clear, and ignores a row the bot doesn't have", () => {
    const data = view();
    const draft = edit(data, "note", "x", false);
    expect(draftReducer(draft, { type: "tried" }).tried).toBe(true);
    expect(draftReducer(draft, { type: "clear" })).toBe(NO_DRAFT);
    expect(edit(data, "gone", "x", true)).toBe(NO_DRAFT);
    expect(editCounts(data, "gone", "x")).toBe(false);
  });
});

describe("what the rows show", () => {
  it("groups the rows in the bot's order, each group once where its first row comes", () => {
    const data = view();
    expect(groupsOf(data, data.values)).toEqual([
      { group: "", keys: ["enabled", "cooldown", "note"] },
      { group: "Messages", keys: ["greeting", "tone"] },
      { group: "Server", keys: ["results", "watched", "master", "pings", "every", "zone"] },
    ]);
  });
  it("hides a row whose condition isn't met, by the saved value or by an unsaved change", () => {
    const off = view({ enabled: false });
    expect(groupsOf(off, off.values)[1]).toEqual({ group: "Messages", keys: ["tone"] });
    const data = view();
    expect(groupsOf(data, shownValues(data, { enabled: false }))[1]!.keys).toEqual(["tone"]);
    expect(groupsOf(off, shownValues(off, { enabled: null }))[1]!.keys).toEqual(["greeting", "tone"]);
  });
  it("says a row differs from the bot's default when something is saved for it here, or a change is about to save something", () => {
    const data = view({ cooldown: 90 });
    expect(rowDiffers(data, {}, "cooldown")).toBe(true);
    expect(rowDiffers(data, {}, "note")).toBe(false);
    expect(rowDiffers(data, { note: "x" }, "note")).toBe(true);
    expect(rowDiffers(data, { note: "" }, "note")).toBe(false);
    expect(rowDiffers(data, { cooldown: null }, "cooldown")).toBe(false);
    expect(rowDiffers(data, { cooldown: "90" }, "cooldown")).toBe(true);
  });
  it("offers \"Use bot defaults for all settings\" only to a server that changed something", () => {
    expect(serverChanged(view({ cooldown: 90 }))).toBe(true);
    expect(serverChanged(view())).toBe(false);
    expect(serverChanged(view({ cooldown: 90 }, { guild: null }))).toBe(false);
  });
});
