import { configValueProblem, configVisible, sameConfigValue, type BotConfigView, type ConfigOption, type ConfigPatch, type ConfigValue } from "@shared/bot-config";
import { valueOf, type ConfigEdit } from "../config-pickers";

/**
 * What the dashboard's Settings holds while someone changes rows, and what a save sends for it, with `null` for a row
 * put back to the bot's default. The Settings tab's Configuration window (../config.tsx, ConfigForm) uses the same
 * rules, so the two never differ. Kept apart from both so the rules can be tested without a page.
 */
export type SettingsEdits = Readonly<Record<string, ConfigEdit | null>>;
export interface SettingsDraft {
  /** The settings as they were when the first change was made: their revision and defaults stay if fresh ones arrive meanwhile. */
  base: BotConfigView | null;
  /** A row's value as typed or chosen; `null` puts it back to the bot's default. */
  edits: SettingsEdits;
  /** Typed rows that were left: their problem shows from then on. */
  left: readonly string[];
  /** A save was asked for: every problem shows. */
  tried: boolean;
}
export const NO_DRAFT: SettingsDraft = { base: null, edits: {}, left: [], tried: false };

export type DraftAction =
  /** `settle`: a choice (a switch, a list), which is whole at once; typed text settles when its field is left. */
  | { type: "edit"; latest: BotConfigView; key: string; raw: ConfigEdit; settle: boolean }
  | { type: "leave"; latest: BotConfigView; key: string }
  | { type: "reset"; latest: BotConfigView; key: string }
  | { type: "tried" }
  | { type: "clear" };

/** Settings that may be only some of a place's rows (`narrowedTo`), and say so. */
export type SettingsData = BotConfigView & { readonly narrowed?: true };

/**
 * What a `<Settings fields={[…]}>` block works on: only its rows, and of what this place saved only what is saved for
 * them. So the block offers "Use bot defaults for all settings" for its own rows alone (`serverChanged`), and that
 * puts back only them (`resetAllPatch`). What a save is checked against, the revisions, stays as it was.
 */
export function narrowedTo(data: BotConfigView, fields: readonly string[]): SettingsData {
  const shown = (key: string) => fields.includes(key);
  const rows = <Value>(all: Record<string, Value>) => Object.fromEntries(Object.entries(all).filter(([key]) => shown(key)));
  return { ...data, schema: rows(data.schema), overrides: rows(data.overrides), resetKeys: data.resetKeys.filter(shown), narrowed: true };
}

/** This place (a server, or the bot's own defaults) has its own saved value for the row, fitting or not. */
export const hasSaved = (data: BotConfigView, key: string) => Object.hasOwn(data.overrides, key) || data.resetKeys.includes(key);

/** Whether an edit changes anything a save would store. Typing a value back to what is saved is no change. */
export function editCounts(data: BotConfigView, key: string, raw: ConfigEdit | null): boolean {
  const field = data.schema[key];
  if (!field) return false;
  if (raw === null) return hasSaved(data, key);
  return !sameConfigValue(valueOf(field, raw), data.values[key]);
}

export const isDirty = (data: BotConfigView, edits: SettingsEdits) => Object.entries(edits).some(([key, raw]) => editCounts(data, key, raw));

const without = (edits: SettingsEdits, key: string): SettingsEdits => Object.fromEntries(Object.entries(edits).filter(([name]) => name !== key));
/** A draft with no edits left is no draft: the next change starts from the freshest settings. */
const kept = (draft: SettingsDraft): SettingsDraft => (Object.keys(draft.edits).length ? draft : NO_DRAFT);

export function draftReducer(draft: SettingsDraft, action: DraftAction): SettingsDraft {
  if (action.type === "clear") return NO_DRAFT;
  if (action.type === "tried") return draft.tried ? draft : { ...draft, tried: true };
  const data = draft.base ?? action.latest;
  const { key } = action;
  if (!data.schema[key]) return draft;
  if (action.type === "edit") {
    if (action.settle && !editCounts(data, key, action.raw)) return kept({ ...draft, edits: without(draft.edits, key) });
    return { ...draft, base: data, edits: { ...draft.edits, [key]: action.raw } };
  }
  if (action.type === "leave") {
    if (!Object.hasOwn(draft.edits, key)) return draft;
    const raw = draft.edits[key]!;
    if (raw !== null && !editCounts(data, key, raw)) return kept({ ...draft, edits: without(draft.edits, key), left: draft.left.filter(other => other !== key) });
    return draft.left.includes(key) ? draft : { ...draft, left: [...draft.left, key] };
  }
  // reset: back to the bot's default. With nothing saved for the row here, dropping the edit is all it takes.
  if (hasSaved(data, key)) return { ...draft, base: data, edits: { ...draft.edits, [key]: null }, left: draft.left.filter(other => other !== key) };
  return kept({ ...draft, edits: without(draft.edits, key), left: draft.left.filter(other => other !== key) });
}

/** Every row's value as the page shows it: what is saved, with the edits over it. */
export function shownValues(data: BotConfigView, edits: SettingsEdits): Record<string, ConfigValue> {
  const values: Record<string, ConfigValue> = { ...data.values };
  for (const [key, raw] of Object.entries(edits)) {
    const field = data.schema[key];
    if (field) values[key] = raw === null ? data.inheritedValues[key]! : valueOf(field, raw);
  }
  return values;
}

/** Why an edit can't be saved, in the shared rule's words (English); null when it can. */
export function editProblem(field: ConfigOption, raw: ConfigEdit, value: ConfigValue): string | null {
  return field.type === "number" && raw === "" ? "Enter a number" : configValueProblem(field, value);
}

const patchBase = (data: BotConfigView) => ({ revision: data.revision, schemaVersion: data.schemaVersion, ...(data.guild === null ? {} : { baseRevision: data.baseRevision }) });

/** What a save sends for these edits, and the rows that hold it back (key to the shared rule's words). */
export function settingsPatch(data: BotConfigView, edits: SettingsEdits): { patch: ConfigPatch; problems: Record<string, string> } {
  const values = shownValues(data, edits);
  const patch: ConfigPatch = { ...patchBase(data), values: {} };
  const problems: Record<string, string> = {};
  for (const [key, raw] of Object.entries(edits)) {
    const field = data.schema[key];
    if (!field || !editCounts(data, key, raw)) continue;
    const problem = raw === null ? null : editProblem(field, raw, values[key]!);
    if (problem) problems[key] = problem;
    else patch.values[key] = raw === null ? null : values[key]!;
  }
  return { patch, problems };
}

/**
 * "Use bot defaults for all settings": everything this place saved goes. A block that shows only some rows
 * (`narrowedTo`) names the rows it puts back: `resetAll` would also drop what it doesn't show.
 */
export const resetAllPatch = (data: SettingsData): ConfigPatch => data.narrowed
  ? { ...patchBase(data), values: Object.fromEntries(Object.keys(data.schema).filter(key => hasSaved(data, key)).map(key => [key, null])) }
  : { ...patchBase(data), values: {}, resetAll: true };

/** The row's value isn't the bot's default: something is saved for it here, or an edit is about to save something. */
export function rowDiffers(data: BotConfigView, edits: SettingsEdits, key: string): boolean {
  if (!Object.hasOwn(edits, key)) return hasSaved(data, key);
  const raw = edits[key]!;
  return raw !== null && (hasSaved(data, key) || editCounts(data, key, raw));
}

/** The rows to show, in the order the bot declares them: each group once, where its first row comes ("" has no name). */
export function groupsOf(data: BotConfigView, values: Record<string, ConfigValue>): Array<{ group: string; keys: string[] }> {
  const groups = new Map<string, string[]>();
  for (const [key, option] of Object.entries(data.schema)) {
    if (!configVisible(option, values)) continue;
    const group = option.group ?? "";
    groups.set(group, [...(groups.get(group) ?? []), key]);
  }
  return [...groups].map(([group, keys]) => ({ group, keys }));
}

/** A server that saved something of its own (for the rows shown, in a narrowed block): what "Use bot defaults for all settings" would drop. */
export const serverChanged = (data: BotConfigView) => data.guild !== null && (Object.keys(data.overrides).length > 0 || data.resetKeys.length > 0);
