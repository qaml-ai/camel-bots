import { useEffect, useId, useReducer, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Inbox } from "lucide-react";
import { api } from "@/api";
import { ApiError } from "@/api/types";
import { errorText, keys } from "@/api/queries";
import { useI18n } from "@/i18n";
import { CONFIG_LIMITS, TIME_ZONE_OPTIONS, canonicalTimeZone, formatDuration, isPickerField, parseDuration, type BotConfigView, type ConfigOption, type ConfigPatch, type ConfigValue } from "@shared/bot-config";
import { Combobox } from "@/components/discord/controls";
import { editOf, type ConfigEdit } from "../config-pickers";
import { usePickerTargets, type PickerTargets } from "../config-picker-fields";
import { ConfirmWindow } from "./actions";
import { DashSelect } from "./dash-select";
import { useWidthMarks } from "./own-width";
import { draftReducer, editCounts, editProblem, groupsOf, isDirty, NO_DRAFT, resetAllPatch, rowDiffers, serverChanged, settingsPatch, shownValues, type SettingsData, type SettingsDraft } from "./settings-edits";
import { SettingsPick, type PickOption } from "./settings-pick";
import { UnsavedBar } from "./unsaved-bar";

/**
 * The dashboard's Settings (the Settings board): cards of rows, a row's words on the left and its one control on the
 * right. Changing a row is the change; nothing is saved until "Save changes" in the unsaved changes bar, which saves
 * them all at once. A row that isn't at the bot's default has "Reset" beside it ("Use bot default" in a server).
 *
 * The rules are the settings form's own (../config.tsx, ConfigForm): the same data in and the same patch out. The
 * draft and the patch live in ./settings-edits.ts, where they are tested without a page.
 */
export interface SettingsRowsProps {
  /** The place's settings, or only some of their rows (`narrowedTo`, for a `<Settings fields>` block). */
  bot: string; preview: boolean; data: SettingsData; onStateChange: (dirty: boolean, saving: boolean) => void;
  onSaved?: (saved: BotConfigView) => void;
  saveWith?: (patch: ConfigPatch) => Promise<BotConfigView>; cacheKey?: readonly unknown[];
}

/** Why the last save didn't go through: the settings moved on meanwhile, or anything else in the server's own words. */
export type SettingsFailure = { kind: "conflict" } | { kind: "other"; text: string };

type Translate = ReturnType<typeof useI18n>["t"];
const isPick = (option: ConfigOption): option is PickOption => isPickerField(option);
/** A row's own place in the page: its control's id, which its label, its notes and a save that needs it all point at. */
const idBaseOf = (preview: boolean, guild: string | null) => `config-${preview ? "preview" : "live"}-${guild ?? "defaults"}`;

export function SettingsRows({ bot, preview, data: latest, onStateChange, onSaved, saveWith, cacheKey }: SettingsRowsProps) {
  const client = useQueryClient();
  const [draft, dispatch] = useReducer(draftReducer, NO_DRAFT);
  const [asking, setAsking] = useState(false);
  // The settings as they were when the first change was made: a fresh read meanwhile must not move what a save is based on.
  const data = draft.base ?? latest;
  const guild = data.guild;
  const formId = useId();
  const idBase = idBaseOf(preview, guild);
  const save = useMutation({
    mutationFn: (patch: ConfigPatch) => saveWith ? saveWith(patch) : api.setBotConfig(bot, patch, preview, guild),
    onSuccess: fresh => {
      dispatch({ type: "clear" });
      onSaved?.(fresh);
      client.setQueryData(cacheKey ?? keys.config(bot, preview, guild), fresh);
      // A changed bot default also changes every server that uses it.
      if (guild === null) void client.invalidateQueries({ queryKey: ["bots", bot, "config", preview], predicate: query => query.queryKey[4] !== null });
    },
  });
  const dirty = isDirty(data, draft.edits);
  useEffect(() => onStateChange(dirty, save.isPending), [dirty, save.isPending, onStateChange]);
  // A block that goes away has nothing unsaved any more: what it said never outlives it.
  useEffect(() => () => onStateChange(false, false), [onStateChange]);
  // Channel and role choices: the chosen server's (or the test server's), asked for only when a row needs them.
  const targets = usePickerTargets(bot, preview, guild, data.schema);

  const submit = () => {
    if (save.isPending) return;
    const { patch, problems } = settingsPatch(data, draft.edits);
    const first = Object.keys(data.schema).find(key => Object.hasOwn(problems, key));
    if (first !== undefined) {
      // Nothing is sent while a row can't be saved: every problem shows, and the first row that has one is where to start.
      dispatch({ type: "tried" });
      document.getElementById(`${idBase}-${first}`)?.focus();
      return;
    }
    if (Object.keys(patch.values).length) save.mutate(patch);
  };
  const failure: SettingsFailure | null = !save.error ? null
    : save.error instanceof ApiError && save.error.code === "config_conflict" ? { kind: "conflict" } : { kind: "other", text: errorText(save.error) };

  return <SettingsView formId={formId} idBase={idBase} data={data} draft={draft} saving={save.isPending} failure={failure} asking={asking}
    targetsFor={targets.forOption} preview={preview}
    onEdit={(key, raw, settle) => { dispatch({ type: "edit", latest, key, raw, settle }); save.reset(); }}
    onLeave={key => dispatch({ type: "leave", latest, key })}
    onResetRow={(key, byKeyboard) => {
      dispatch({ type: "reset", latest, key });
      save.reset();
      // "Reset" leaves the row with the press; someone on the keyboard goes on from the row's control.
      if (byKeyboard) document.getElementById(`${idBase}-${key}`)?.focus();
    }}
    onResetEdits={() => { dispatch({ type: "clear" }); save.reset(); }}
    onSave={submit}
    onLoadAgain={() => {
      dispatch({ type: "clear" });
      save.reset();
      void client.invalidateQueries({ queryKey: cacheKey ?? keys.config(bot, preview, guild) });
    }}
    onAskResetAll={setAsking}
    // The confirm window stays open, its button busy, until the save has ended either way.
    onResetAll={() => save.mutate(resetAllPatch(data), { onSettled: () => setAsking(false) })} />;
}

/**
 * A card of setting rows. Its rows lay out by its own width (kit 4, spec 8), never the page's: from 560px a row's
 * words and its control sit side by side, from 720px the control is 320px wide; narrower, the control goes under the
 * words at the row's width. A half column or the chat's preview window gets the narrow rows (index.css, `data-width`).
 */
function SettingsCard({ children }: { children: ReactNode }) {
  const card = useRef<HTMLDivElement>(null);
  useWidthMarks(card);
  return <div ref={card} className="dash-card dash-setting-card">{children}</div>;
}

/** The words for a value that can't be saved. The shared rule decides whether it can; this says why, plainly. */
function problemWords(t: Translate, field: ConfigOption, raw: ConfigEdit, value: ConfigValue): string | null {
  if (!editProblem(field, raw, value)) return null;
  if (field.type === "number" || field.type === "duration") {
    const shown = (amount: number) => (field.type === "duration" ? formatDuration(amount) : String(amount));
    if (typeof value !== "number" || !Number.isFinite(value)) return field.type === "duration" ? t("Type a time like 30s, 10m, 2h or 1d.") : t("Enter a number.");
    if (field.min !== undefined && value < field.min) return t("Enter {min} or more.", { min: shown(field.min) });
    if (field.max !== undefined && value > field.max) return t("Enter {max} or less.", { max: shown(field.max) });
  }
  if ((field.type === "channels" || field.type === "roles") && field.max !== undefined && Array.isArray(value) && value.length > field.max) return t("Up to {count}.", { count: field.max });
  if (field.type === "timezone") return t("Type a time zone like Europe/London or America/New_York.");
  if (field.type === "text" && typeof value === "string") {
    const most = Math.min(field.max ?? CONFIG_LIMITS.text, CONFIG_LIMITS.text);
    if (value.length > most) return t("Use {count} characters or fewer.", { count: most });
  }
  return t("This can't be saved. Try another value.");
}

/** The clock in a time zone right now, the way this browser writes times; "" if the browser doesn't know the zone. */
function timeIn(timeZone: string): string {
  try { return new Intl.DateTimeFormat(undefined, { timeZone, hour: "numeric", minute: "2-digit" }).format(Date.now()); } catch { return ""; }
}

/**
 * Settings as it looks for a draft: everything SettingsRows shows, with nothing of its own to remember, so a test can
 * draw any state of it.
 */
export function SettingsView({ formId, idBase, data, draft, saving, failure, asking, targetsFor, preview, onEdit, onLeave, onResetRow, onResetEdits, onSave, onLoadAgain, onAskResetAll, onResetAll }: {
  formId: string; idBase: string; data: BotConfigView; draft: SettingsDraft; saving: boolean; failure: SettingsFailure | null;
  /** The "Use bot defaults for all settings" window is open. */
  asking: boolean;
  targetsFor: (option: ConfigOption) => PickerTargets;
  /** The bot's draft, where its owner looks: a bot with no settings also says how to get one. */
  preview?: boolean;
  /** `settle`: a choice, whole at once; typed text settles when its field is left (`onLeave`). */
  onEdit: (key: string, raw: ConfigEdit, settle: boolean) => void;
  onLeave: (key: string) => void;
  onResetRow: (key: string, byKeyboard: boolean) => void;
  onResetEdits: () => void;
  onSave: () => void;
  onLoadAgain: () => void;
  onAskResetAll: (open: boolean) => void;
  onResetAll: () => void;
}) {
  const { t } = useI18n();
  const guild = data.guild;
  const values = shownValues(data, draft.edits);
  // Kit 4: rows with no group first, right under the part's own title, then each headed group (critic 1, 10).
  const groups = groupsOf(data, values).sort((a, b) => Number(Boolean(a.group)) - Number(Boolean(b.group)));
  const dirty = isDirty(data, draft.edits);

  /** What holds a row's edit back, if anything does. */
  const problemOf = (key: string): string | null => {
    const raw = draft.edits[key];
    const option = data.schema[key];
    if (!option || raw === undefined || raw === null || !editCounts(data, key, raw)) return null;
    return problemWords(t, option, raw, values[key]!);
  };
  // A row can leave the page with its problem (another row hides it): the bar names it, or the save would stop without a word.
  const shown = new Set(groups.flatMap(group => group.keys));
  const unseen = draft.tried ? Object.keys(data.schema).filter(key => !shown.has(key)).flatMap(key => {
    const problem = problemOf(key);
    return problem ? [{ key, label: data.schema[key]!.label, problem }] : [];
  }) : [];
  const failed = failure ? failure.kind === "conflict" ? t("These settings changed somewhere else. Load them again, then make your changes again.") : failure.text : null;
  const alert = unseen.length || failed ? <>
    {unseen.map(entry => <p key={entry.key}><strong>{entry.label}</strong> {entry.problem}</p>)}
    {failed ? <p>{failed}</p> : null}
  </> : undefined;

  const row = (key: string) => {
    const option = data.schema[key]!;
    const value = values[key]!;
    const raw = draft.edits[key];
    const id = `${idBase}-${key}`;
    const edit: ConfigEdit = raw !== undefined && raw !== null ? raw : editOf(option, value);
    const typed = String(edit);
    // A typed value's problem waits until its field is left or a save is asked for; a choice is whole at once.
    const choice = option.type === "boolean" || option.type === "select" || isPick(option);
    const problem = choice || draft.tried || draft.left.includes(key) ? problemOf(key) : null;
    // A picker at the bot's own defaults has no control: a channel or a role belongs to one server.
    const noControl = isPick(option) && guild === null;

    // A time zone as typed, read as one (null while it isn't one yet), and the time there now.
    const zone = option.type === "timezone" ? canonicalTimeZone(typed) : null;
    const zoneTime = zone ? timeIn(zone) : "";
    let hint: ReactNode = null;
    if (option.type === "duration") {
      const read = parseDuration(typed);
      const range = option.min !== undefined && option.max !== undefined ? t("From {min} to {max}.", { min: formatDuration(option.min), max: formatDuration(option.max) }) : "";
      // How it reads, only when that isn't what was typed ("90m" reads as 1h 30m; "1h" says nothing new).
      const reads = read === null ? t("Type a time like 30s, 10m, 2h or 1d.") : formatDuration(read) !== typed.trim() ? t("Reads as {duration}.", { duration: formatDuration(read) }) : "";
      hint = [reads, range].filter(Boolean).join(" ") || null;
    } else if (option.type === "timezone") {
      hint = zoneTime ? t("{time} there now.", { time: zoneTime }) : zone ? null : t("Type a time zone like Europe/London or America/New_York.");
    }
    const under = problem ? <p id={`${id}-problem`} className="dash-setting-problem">{problem}</p> : hint ? <p id={`${id}-hint`} className="dash-setting-hint">{hint}</p> : null;
    const unfit = data.resetKeys.includes(key) && raw === undefined;
    const describedBy = [option.description ? `${id}-help` : "", unfit ? `${id}-unfit` : "", problem ? `${id}-problem` : hint ? `${id}-hint` : ""].filter(Boolean).join(" ") || undefined;
    const invalid = problem ? true : undefined;
    const type = (next: string) => onEdit(key, next, false);
    const field = { id, "aria-describedby": describedBy, "aria-invalid": invalid, onBlur: () => onLeave(key) } as const;

    let control: ReactNode;
    if (noControl) control = <p className="dash-setting-quiet">{t("Each server chooses this.")}</p>;
    else if (option.type === "boolean") control = <input id={id} type="checkbox" role="switch" className="dash-switch" aria-describedby={describedBy} checked={value === true} onChange={event => onEdit(key, event.target.checked, true)} />;
    else if (option.type === "select") control = <DashSelect id={id} value={String(value)} choices={option.choices} describedBy={describedBy} invalid={invalid} onChange={next => onEdit(key, next, true)} />;
    else if (isPick(option)) control = <SettingsPick id={id} option={option} value={Array.isArray(value) ? value : String(value)} targets={targetsFor(option)} describedBy={describedBy} invalid={invalid} onChange={next => onEdit(key, next, true)} />;
    else if (option.type === "duration") control = <input {...field} type="text" className="dash-input" autoComplete="off" value={typed} placeholder={t("Like 10m, 2h or 1d")} onChange={event => type(event.target.value)} />;
    else if (option.type === "timezone") {
      // Typed, with the common zones to pick from (Discord's searchable drop-down), the dashboard's field look as its
      // selects have it (`dash-select`). Any zone typed works: a list that finds none says whether it does.
      const listNote = !zone ? t("Type a time zone like Europe/London or America/New_York.") : zoneTime ? t("{zone} works. {time} there now.", { zone, time: zoneTime }) : undefined;
      control = <Combobox free id={id} className="dash-select" value={typed} options={TIME_ZONE_OPTIONS} describedBy={describedBy} invalid={invalid} placeholder={t("Like Europe/London or America/New_York")}
        emptyText={listNote} onChange={type} onBlur={() => onLeave(key)} />;
    }
    else if (option.type === "number") control = <input {...field} type="number" inputMode="decimal" step="any" className="dash-input dash-setting-short" min={option.min} max={option.max} value={typed} onChange={event => type(event.target.value)} />;
    else if (option.multiline) control = <textarea {...field} className="dash-input" rows={3} maxLength={option.max} value={typed} onChange={event => type(event.target.value)} />;
    else control = <input {...field} type="text" className="dash-input" maxLength={option.max} value={typed} onChange={event => type(event.target.value)} />;

    const shape = option.type === "boolean" ? " is-switch" : option.type === "text" && option.multiline ? " is-long" : "";
    return <div className={`dash-setting${shape}`} key={key}>
      <div className="dash-setting-words">
        {noControl ? <div className="dash-setting-title">{option.label}</div> : <label className="dash-setting-title" htmlFor={id}>{option.label}</label>}
        {option.description ? <p id={`${id}-help`} className="dash-setting-note">{option.description}</p> : null}
        {unfit ? <p id={`${id}-unfit`} className="dash-setting-note">{t("The saved value no longer fits here, so the default is used.")}</p> : null}
      </div>
      {/* For a server, the way back is to the bot's own value, in Configuration's words. */}
      {!noControl && rowDiffers(data, draft.edits, key)
        ? <button type="button" className="dash-setting-reset dash-focus" aria-label={guild ? t("Use bot default for {setting}", { setting: option.label }) : t("Reset {setting}", { setting: option.label })}
          onClick={event => onResetRow(key, event.detail === 0)}>{guild ? t("Use bot default") : t("Reset")}</button>
        : null}
      <div className="dash-setting-control">{control}{under}</div>
    </div>;
  };

  // Kit 4 (probe-critic R2): no line saying which server these are for (the page is about one), and no heading over
  // a group that is the only one (the Section over it names it).
  return <form id={formId} className="dash-settings" noValidate onSubmit={event => { event.preventDefault(); onSave(); }}>
    {Object.keys(data.schema).length ? <fieldset className="dash-settings-set" disabled={saving}>
      {groups.map(({ group, keys: rows }) => <div className="dash-settings-part" key={group}>
        {group && groups.length > 1 ? <h3 className="dash-settings-group">{group}</h3> : null}
        <SettingsCard>{rows.map(row)}</SettingsCard>
      </div>)}
      {serverChanged(data) ? <div className="dash-settings-all">
        <button type="button" className="dash-setting-reset dash-focus" onClick={() => onAskResetAll(true)}>{t("Use bot defaults for all settings")}</button>
        {/* With nothing unsaved there is no bar to say why this didn't work. */}
        {failed && !dirty ? <p className="dash-setting-problem" role="alert">{failed}</p> : null}
        {failure?.kind === "conflict" && !dirty ? <button type="button" className="dash-setting-reset dash-focus" onClick={onLoadAgain}>{t("Load again")}</button> : null}
      </div> : null}
    </fieldset> : <div className="dash-card"><div className="dash-empty">
      <span className="dash-empty-icon"><Inbox aria-hidden="true" /></span>
      <p className="dash-empty-title">{t("No settings yet.")}</p>
      {preview ? <p className="dash-empty-note">{t("Ask camel-builder to add one.")}</p> : null}
    </div></div>}
    {dirty ? <UnsavedBar form={formId} saving={saving} alert={alert} again={failure?.kind === "conflict" ? { label: t("Load again"), run: onLoadAgain } : undefined} onReset={onResetEdits} /> : null}
    {asking ? <ConfirmWindow title={t("Use bot defaults for all settings")} text={t("Every setting here goes back to the bot's default. This can't be undone.")}
      action={t("Use bot defaults")} cancel={t("Go back")} close={t("Close window")} tone="danger" busy={saving} onConfirm={onResetAll} onCancel={() => onAskResetAll(false)} /> : null}
  </form>;
}
