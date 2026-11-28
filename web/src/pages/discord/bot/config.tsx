import { useCallback, useContext, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, ApiError, type Bot } from "@/api";
import { errorText, keys } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { fieldLabel, Select, Switch } from "@/components/discord/controls";
import { useConfirm } from "@/components/discord/confirm";
import { configVisible, isPickerField, type BotConfigView, type ConfigOption, type ConfigPatch, type ConfigValue, type TestSetting } from "@shared/bot-config";
import { editOf, type ConfigEdit } from "./config-pickers";
import { DurationField, PickerField, TimeZoneField, usePickerTargets } from "./config-picker-fields";
import { ConfirmWindow } from "./page/actions";
import { draftReducer, isDirty, NO_DRAFT, resetAllPatch, rowDiffers, settingsPatch, shownValues } from "./page/settings-edits";
import { UnsavedBar } from "./page/unsaved-bar";
import { useUnsavedLeave, useUnsavedReport } from "./page/unsaved-guard";
import { SettingsWindow, WindowRow, type WindowOpening } from "./settings-window";
import { LinkedPlace } from "./linked-place";
import { refreshOffers, stillOffered, TestSettingChoices } from "./test-settings";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

// The app's text field (index.css, `.dc-field`): 40px with 16px words, as Discord's settings windows have them. min-w-0:
// a long value never widens the window past a phone's screen.
export const fieldClass = "dc-field min-w-0 max-w-full";
type ConfigContext = { preview: boolean; guild: string | null };
/** Whether a view has any setting to show. */
const hasSettings = (view: BotConfigView | undefined) => !!view && Object.keys(view.schema).length > 0;
/** A link-like button (Use bot default, Choose a server), as the app's other small actions; a thumb's height on a touch screen. */
const linkButton = "inline-flex min-h-6 items-center justify-self-start rounded-sm text-left text-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-10";

/**
 * Settings → Configuration: one row, like the tab's others, that opens the settings in a window. The row says how many
 * there are and how many differ from their defaults, or that there are none yet (then nothing opens).
 *
 * The window opens on the live bot's settings. A bot never published has none live, and neither has one whose live
 * version has no settings while its draft has changes: its draft may have some, which are only for testing (they are
 * the preview's, never copied to the live bot when it is published). The row says so and opens the window, which reads
 * (and builds) the draft only then: a draft that doesn't build says so in the window, never on the tab.
 */
export function ConfigRow({ bot }: { bot: Bot }) {
  const { t, number } = useI18n();
  const unpublished = bot.releasedVersion === null;
  const [open, setOpen] = useState<WindowOpening | null>(null);
  const link = useContext(LinkedPlace);
  const leave = useUnsavedLeave();
  // The live bot's settings at its defaults (a bot never published has none).
  const live = useQuery({ queryKey: keys.config(bot.id, false), queryFn: () => api.botConfig(bot.id, false), refetchOnWindowFocus: false, enabled: !unpublished });
  const view = hasSettings(live.data) ? live.data : undefined;
  // Nothing live, but a draft that may have settings to test with.
  const testing = unpublished || (!view && !!live.data && bot.draftChanged);
  // A link waits for real settings and a server the picker offers, including in the test copy.
  const draft = useQuery({ queryKey: keys.config(bot.id, true), queryFn: () => api.botConfig(bot.id, true), refetchOnWindowFocus: false, enabled: testing && link?.place === "config" });
  const settings = testing ? draft.data : view;
  const ready = hasSettings(settings) && (!link?.server || !!settings?.guilds.some(guild => guild.id === link.server));
  const openOn = (opening: WindowOpening) => {
    if (open && open.server !== opening.server) leave(() => setOpen(opening));
    else setOpen(opening);
  };
  const count = view ? Object.keys(view.schema).length : 0;
  const changed = view ? Object.keys(view.overrides).length : 0;
  return <>
    {view
      // The whole row opens the window, as a Discord settings row does: its name, a quiet count, a chevron.
      ? <WindowRow place="config" ready={ready} title={t("Configuration")} onOpen={openOn} summary={<>
        {count === 1 ? t("1 setting") : t("{count} settings", { count: number(count) })}
        {changed ? <>{" "}<span aria-hidden="true">· </span>{t("{count} changed", { count: number(changed) })}</> : null}
      </>} />
      : testing ? <WindowRow place="config" ready={ready} title={t("Configuration")} onOpen={openOn} summary={t("For testing only")} />
      // None (or not read yet): the row says so, and opens nothing.
      : <WindowRow place="config" title={t("Configuration")} summary={live.error
        ? <span role="alert" className="text-dc-red-text">{errorText(live.error)} <Button variant="ghost" size="sm" onClick={() => void live.refetch()}>{t("Try again")}</Button></span>
        : live.isPending ? <span role="status">{t("Loading settings…")}</span>
        : t("No settings yet. Ask camel-builder to add some, like a welcome message you can change here.")} />}
    {/* Open, it stays open whatever the row shows meanwhile (a publish elsewhere, a read that failed). */}
    {open ? <ConfigWindow key={open.server} bot={bot} startOnDraft={testing} opening={open} onClose={() => setOpen(null)} /> : null}
  </>;
}

/**
 * The Configuration window: where it opened from gets the focus back as it closes (the dialog's own). Opened before its
 * settings are read, it is drawn at the height a loading window has (`loading`), so it opens about where it stays.
 */
function ConfigWindow({ bot, startOnDraft, opening, onClose }: { bot: Bot; startOnDraft: boolean; opening: WindowOpening; onClose: () => void }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const box = useRef<HTMLDivElement | null>(null);
  const focusWindow = useCallback(() => box.current?.focus(), []);
  // What it shows first is read already, or not (ConfigSettings says when that changes).
  const [loading, setLoading] = useState(() => client.getQueryData(keys.config(bot.id, startOnDraft)) === undefined
    || (opening.server !== undefined && client.getQueryData(keys.config(bot.id, startOnDraft, opening.server)) === undefined));
  return <SettingsWindow linkedRow={opening.linkedRow} title={t("Configuration")} box={box} loading={loading} onClose={onClose}>
    <ConfigSettings bot={bot} startOnDraft={startOnDraft} initialServer={opening.server} onFocusLost={focusWindow} onLoading={setLoading} />
  </SettingsWindow>;
}

/**
 * What the window shows: the Server picker (a server's own values, or the bot's defaults), "Values for" only while
 * the bot's draft has changes not yet live (its draft's values, used in tests, or the live bot's), a line saying where
 * these values apply, and the settings. A live bot with no settings while its draft has some has nothing live to
 * choose: the window edits the draft's, with no "Values for", as for a bot never published. Another server or
 * "Values for" while something is unsaved: held back, the bar shakes (unsaved-tabs.tsx). Its own export so a test can
 * draw it without the window.
 *
 * Where it shows test values, it says so: the Server picker's bot-wide choice is "Test defaults". At the live bot's
 * defaults of a published bot, the settings saved while testing that the live bot doesn't use (its first publish
 * offered them, and some may have been left) are offered once more, in a quiet line under where they apply, with
 * Review: a window to choose which the live bot takes (held back while something is unsaved, like any leave).
 */
export function ConfigSettings({ bot, startOnDraft, initialServer, onFocusLost, onLoading }: { bot: Bot; startOnDraft: boolean; initialServer?: string; onFocusLost: () => void; onLoading?: (loading: boolean) => void }) {
  const { t, number } = useI18n();
  const leave = useUnsavedLeave();
  const unpublished = bot.releasedVersion === null;
  const changes = !unpublished && bot.draftChanged;
  // The live bot's settings (the row read them already): with none, only the draft's are worth editing.
  const live = useQuery({ queryKey: keys.config(bot.id, false), queryFn: () => api.botConfig(bot.id, false), refetchOnWindowFocus: false, enabled: changes });
  const draftOnly = changes && !!live.data && !hasSettings(live.data);
  // A bot never published, or one whose live version has no settings, has only its draft: it is all the window edits,
  // with no "Values for" to change it.
  const choosing = changes && !draftOnly;
  const [chosePreview, setChosePreview] = useState(startOnDraft);
  const preview = unpublished || draftOnly || (choosing && chosePreview);
  const [guilds, setGuilds] = useState({ live: startOnDraft ? null : initialServer ?? null, preview: startOnDraft ? initialServer ?? null : null });
  const [saving, setSaving] = useState(false);
  // Servers a defaults save made too large to merge: named under the form, since the save itself stood.
  const [overflowing, setOverflowing] = useState<string[]>([]);
  const serverPicker = useRef<HTMLButtonElement>(null);
  const guild = preview ? guilds.preview : guilds.live;
  const defaults = useQuery({ queryKey: keys.config(bot.id, preview), queryFn: () => api.botConfig(bot.id, preview), refetchOnWindowFocus: false });
  const server = useQuery({ queryKey: keys.config(bot.id, preview, guild), queryFn: () => api.botConfig(bot.id, preview, guild), enabled: guild !== null, refetchOnWindowFocus: false });
  const query = guild === null ? defaults : server;
  // Its settings (and the server list, which the defaults bring) still coming: the window's height waits for them.
  const loading = defaults.isPending || (guild !== null && server.isPending);
  useLayoutEffect(() => onLoading?.(loading), [loading, onLoading]);
  // A server picker only does something when there are settings and a server to choose.
  const servers = hasSettings(defaults.data) && (!!defaults.data?.guilds.length || guild !== null);
  const known = guild ? defaults.data?.guilds.find(choice => choice.id === guild) : undefined;
  // Test values say so: their bot-wide choice is the test bot's.
  const serverChoices = [{ value: "", label: preview ? t("Test defaults") : t("Bot defaults") }, ...(defaults.data?.guilds.map(choice => ({ value: choice.id, label: choice.name })) ?? []),
    ...(guild && defaults.data && !known ? [{ value: guild, label: t("Unavailable server") }] : [])];
  const serverName = known?.name ?? t("Unavailable server");
  const reportState = useCallback((_dirty: boolean, busy: boolean) => setSaving(busy), []);
  const reportSave = useCallback((saved: BotConfigView) => setOverflowing(saved.guild === null ? saved.overflowingGuilds : []), []);
  // The test settings the live bot doesn't use: offered at the live bot's defaults, once it is published.
  const offering = !unpublished && !preview && guild === null && hasSettings(query.data);
  const offer = useQuery({ queryKey: keys.testSettings(bot.id), queryFn: () => api.testSettings(bot.id), enabled: offering, refetchOnWindowFocus: false });
  const offered = offering ? offer.data ?? [] : [];
  const [reviewing, setReviewing] = useState(false);
  // Nothing left to offer (all copied, or changed elsewhere): the Review window has nothing to choose, and the line
  // goes, Review with it; the focus it had goes to the window.
  const hadOffer = useRef(false);
  useEffect(() => {
    if (offered.length) { hadOffer.current = true; return; }
    setReviewing(false);
    if (!hadOffer.current) return;
    hadOffer.current = false;
    requestAnimationFrame(() => { if (!document.activeElement || document.activeElement === document.body) onFocusLost(); });
  }, [offered.length, onFocusLost]);
  const offerLineId = `config-test-settings-${bot.id}`;
  // Copied, the first of them that shows is brought into view and flashed, once the form holds the new values.
  const showCopied = (copied: string[]) => requestAnimationFrame(() => requestAnimationFrame(() => {
    const field = copied.map(key => document.getElementById(`config-live-defaults-${key}`)).find(Boolean);
    if (field) flash(field);
  }));
  const switchContext = (next: ConfigContext) => {
    setChosePreview(next.preview);
    setGuilds(old => ({ ...old, [next.preview ? "preview" : "live"]: next.guild }));
    setSaving(false);
    setOverflowing([]);
  };
  // Held back while something is unsaved: the bar shakes, and the picker keeps what it shows.
  const requestContext = (next: ConfigContext) => leave(() => switchContext(next));
  const serverId = `config-server-${bot.id}`, modeId = `config-mode-${bot.id}`;
  const where = guild
    ? preview ? t("Changes here apply only to tests in {server}.", { server: serverName }) : t("Changes here apply only in {server}.", { server: serverName })
    // Copied to the live bot only when chosen, at the publish (the chat's Publish card) or here after.
    : unpublished || draftOnly ? t("These are only for testing. When you publish, you can choose which ones to use live.")
    : preview ? t("Used when you test the bot before publishing.") : t("Used in DMs and in servers, unless a server changes it. Saved changes apply right away.");
  const pickers = choosing || servers;
  return <>
    {/* On a phone the pickers share a line, each half of it (or all of it, alone). The server first: it stays where it
        is whether "Values for" shows or not. */}
    {!pickers ? null : <div className={cn("flex min-w-0 flex-wrap items-end gap-3 max-sm:grid max-sm:w-full", choosing && servers ? "max-sm:grid-cols-2" : "max-sm:grid-cols-1")}>
      {servers ? <div className="grid min-w-0 gap-2 max-sm:w-full">
        <label htmlFor={serverId} className={fieldLabel}>{t("Server")}</label>
        <Select ref={serverPicker} id={serverId} className="w-60 max-w-full max-sm:w-full" value={guild ?? ""} disabled={saving || !defaults.data}
          choices={serverChoices} onChange={next => requestContext({ preview, guild: next || null })} />
      </div> : null}
      {choosing ? <div className="grid min-w-0 gap-2 max-sm:w-full">
        <label htmlFor={modeId} className={fieldLabel}>{t("Values for")}</label>
        <Select id={modeId} className="w-44 max-sm:w-full" value={preview ? "preview" : "live"} disabled={saving}
          choices={[{ value: "live", label: t("Live bot") }, { value: "preview", label: t("Preview") }]}
          onChange={next => {
            const nextPreview = next === "preview";
            requestContext({ preview: nextPreview, guild: nextPreview ? guilds.preview : guilds.live });
          }} />
      </div> : null}
    </div>}
    {/* 8px under the pickers, as Discord puts a field's note under it; the test settings' line 4px under it. */}
    {hasSettings(query.data) ? <div className={cn("grid gap-1", pickers && "-mt-3")}>
      <p className="text-sm text-muted-foreground">{where}</p>
      {offered.length ? <p className="flex flex-wrap items-center gap-x-1.5 text-sm text-muted-foreground">
        <span id={offerLineId}>{offered.length === 1 ? t("1 test setting isn't live.") : t("{count} test settings aren't live.", { count: number(offered.length) })}</span>
        <button type="button" className={cn(linkButton, "pointer-coarse:-my-2.5")} aria-describedby={offerLineId} onClick={() => leave(() => setReviewing(true))}>{t("Review")}</button>
      </p> : null}
    </div> : null}
    {reviewing && offered.length ? <TestSettingsReview bot={bot.id} settings={offered} onClose={() => setReviewing(false)} onCopied={showCopied} /> : null}
    {query.isPending ? <p role="status" className="text-sm text-muted-foreground">{t("Loading settings…")}</p> : null}
    {query.error ? <div role="alert" className="text-sm">{errorText(query.error)} <Button variant="ghost" onClick={() => void query.refetch()}>{t("Try again")}</Button></div> : null}
    {defaults.error && guild !== null ? <div role="alert" className="text-sm">{t("Could not load the server list.")} <Button variant="ghost" onClick={() => void defaults.refetch()}>{t("Retry server list")}</Button></div> : null}
    {query.data ? <ConfigForm key={`${preview}:${guild}`} bot={bot.id} preview={preview} data={query.data} servers={!!defaults.data?.guilds.length}
      onStateChange={reportState} onSaved={reportSave} onFocusLost={onFocusLost} onChooseServer={servers ? () => serverPicker.current?.focus() : undefined} /> : null}
    {overflowing.length ? <p role="status" className="text-sm text-muted-foreground">{t("Too large for {servers}: they use the bot defaults until you shorten these values.",
      { servers: overflowing.map(id => defaults.data?.guilds.find(choice => choice.id === id)?.name ?? id).join(", ") })}</p> : null}
  </>;
}

/**
 * Brings a field into view in its window and flashes its box, as the create flow's previews show what differs
 * (index.css, `dc-callout-border`: blue, held, twice; `dc-callout` for a switch's words, which have no box).
 */
function flash(field: HTMLElement) {
  const box = field.closest<HTMLElement>(".dc-field") ?? field.closest<HTMLElement>(".dc-switch-row") ?? field;
  box.scrollIntoView({ block: "nearest" });
  box.style.animation = "none";
  void box.offsetWidth;
  box.style.animation = `${box.matches(".dc-switch-row") ? "dc-callout" : "dc-callout-border"} 1s ease-in-out 2`;
  box.addEventListener("animationend", () => box.style.removeProperty("animation"), { once: true });
}

/**
 * Configuration's Review: the test settings the live bot doesn't use, one check box each and none checked, each with
 * what the live bot uses now; "Use settings" (off until one is checked) copies those checked to the live bot. Then the
 * window closes, the form under it holds the live values it now has, and a toast says how many. When the offer changed
 * meanwhile (409 config_conflict) it is read again, the checks are cleared, and the window says so.
 */
function TestSettingsReview({ bot, settings, onClose, onCopied }: { bot: string; settings: readonly TestSetting[]; onClose: () => void; onCopied: (copied: string[]) => void }) {
  const { t, number } = useI18n();
  const client = useQueryClient();
  const [ticked, setTicked] = useState<string[]>([]);
  const [changed, setChanged] = useState(false);
  const chosen = stillOffered(ticked, settings);
  const titleId = useId();
  const copy = useMutation({
    mutationFn: (picked: TestSetting[]) => api.copyTestSettings(bot, picked.map(({ key, value }) => ({ key, value }))),
    onSuccess: (fresh, settled) => {
      const picked = settled.map(setting => setting.key);
      client.setQueryData(keys.config(bot, false), fresh);
      // Every server that follows the bot's defaults follows these too.
      void client.invalidateQueries({ queryKey: ["bots", bot, "config", false], predicate: query => query.queryKey[4] !== null });
      refreshOffers(client, bot);
      toast.success(picked.length === 1 ? t("1 test setting is live now.") : t("{count} test settings are live now.", { count: number(picked.length) }), { id: `test-settings-${bot}` });
      onClose();
      onCopied(picked);
    },
    onError: error => {
      if (!(error instanceof ApiError && error.code === "config_conflict")) return;
      setTicked([]);
      setChanged(true);
      void client.invalidateQueries({ queryKey: keys.testSettings(bot) });
    },
  });
  // Said until a box is ticked again.
  const problem = changed ? t("These changed. Check them again.") : copy.error ? errorText(copy.error) : null;
  return <ConfirmWindow title={<span id={titleId}>{t("Use test settings")}</span>} text={t("Choose the ones to use live. The others stay as they are.")}
    body={<div className="mt-4">
      <TestSettingChoices settings={settings} value={chosen} variant="boxed" replaces="live" disabled={copy.isPending} aria-labelledby={titleId}
        onChange={next => { setTicked(next); setChanged(false); copy.reset(); }} />
    </div>}
    // The button says how many it uses, as the toast after it does.
    problem={problem ? { words: problem } : null} action={!chosen.length ? t("Use settings") : chosen.length === 1 ? t("Use 1 setting") : t("Use {count} settings", { count: number(chosen.length) })}
    cancel={t("Cancel")} close={t("Close window")} tone="default"
    busy={copy.isPending} off={!chosen.length} wideAction onConfirm={() => copy.mutate(settings.filter(setting => chosen.includes(setting.key)))} onCancel={onClose} />;
}

/**
 * The settings form: the bot defaults, or one server's own values (`data.guild`). Every field is live: changing one in a
 * server makes it that server's own value, and a quiet line under it says so, with "Use bot default" to put the bot's
 * back. What a change holds and what a save sends are the dashboard's Settings rules (page/settings-edits.ts), so the
 * two never differ: typing a value back to what is saved is no change, and nothing is sent for it.
 *
 * Nothing is saved until "Save changes" in the unsaved changes bar, docked at the window's bottom while something
 * differs (Enter in a field saves too). Only what does something shows: a row's way back to its default while it
 * differs from it, "Reset all" while something does (after a confirm, and held back while something is unsaved), and at
 * the bot defaults no channel or role rows (a server's own).
 * `servers`: whether the bot is in any server, for what the bot defaults say about channel and role settings.
 * `onFocusLost`: after a save, when what had the focus went with the bar, where it goes instead.
 * `onChooseServer`: at the bot defaults, the way to the server picker for channel and role settings.
 */
export function ConfigForm({ bot, preview, data: latest, onStateChange, onSaved, onFocusLost, onChooseServer, servers = true }: {
  bot: string; preview: boolean; data: BotConfigView; onStateChange: (dirty: boolean, saving: boolean) => void;
  onSaved?: (saved: BotConfigView) => void; onFocusLost?: () => void; onChooseServer?: () => void; servers?: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [confirm, confirmDialog] = useConfirm();
  // The edits, over the settings as they were at the first one: a fresh read meanwhile must not move what a save is based on.
  const [draft, dispatch] = useReducer(draftReducer, NO_DRAFT);
  const data = draft.base ?? latest;
  // A save's problems with settings: each said under its own, the first given the focus.
  const [problems, setProblems] = useState<Readonly<Record<string, string>>>({});
  // A save just made, until the form shows what it saved: then, if the focus was lost, `onFocusLost`.
  const saved = useRef<number | null>(null);
  const formId = useId();
  // What is unsaved holds back the window's close, another server, another tab (unsaved-tabs.tsx).
  const report = useUnsavedReport();
  const leave = useUnsavedLeave();
  const guild = data.guild;
  const idBase = `config-${preview ? "preview" : "live"}-${guild ?? "defaults"}`;
  const fieldId = (key: string) => `${idBase}-${key}`;
  const save = useMutation({
    mutationFn: (patch: ConfigPatch) => api.setBotConfig(bot, patch, preview, guild),
    onSuccess: fresh => {
      dispatch({ type: "clear" });
      setProblems({});
      saved.current = fresh.revision;
      onSaved?.(fresh);
      client.setQueryData(keys.config(bot, preview, guild), fresh);
      // Any save, live or a test one, may change what a publish offers (the card's) or the live bot lacks (the line).
      refreshOffers(client, bot);
      // A changed bot default also changes every server that inherits it.
      if (guild === null) void client.invalidateQueries({ queryKey: ["bots", bot, "config", preview], predicate: query => query.queryKey[4] !== null });
    },
  });
  const dirty = isDirty(data, draft.edits);
  useEffect(() => report(dirty), [report, dirty]);
  // A form that goes away has nothing unsaved any more.
  useEffect(() => () => report(false), [report]);
  useEffect(() => onStateChange(dirty, save.isPending), [dirty, save.isPending, onStateChange]);
  // Once the saved values show, the bar (and its Save) and Reset all may be gone: the focus they had goes to `onFocusLost`.
  useEffect(() => {
    if (saved.current === null || latest.revision !== saved.current) return;
    saved.current = null;
    const at = document.activeElement;
    if (!at || at === document.body || (at instanceof HTMLElement && at.matches(":disabled"))) onFocusLost?.();
  }, [latest.revision, dirty, onFocusLost]);
  const values = shownValues(data, draft.edits);
  // Channel and role choices: the selected server's (or the test server's), loaded only when a setting needs them.
  const targets = usePickerTargets(bot, preview, guild, data.schema);
  const forget = (key: string) => setProblems(old => {
    if (!Object.hasOwn(old, key)) return old;
    const { [key]: _gone, ...rest } = old;
    return rest;
  });
  // `settle`: a choice, whole at once (one back at what is saved is no edit); typed words settle when their field is left.
  const edit = (key: string, raw: ConfigEdit, settle: boolean) => { dispatch({ type: "edit", latest, key, raw, settle }); forget(key); save.reset(); };
  const leaveField = (key: string) => dispatch({ type: "leave", latest, key });
  // Back to the default (in a server, to the bot's): a saved value is taken off at the save; an unsaved change is only
  // forgotten, so a row that was never saved leaves nothing to save.
  const reset = (key: string) => { dispatch({ type: "reset", latest, key }); forget(key); save.reset(); };
  const resetEdits = () => { dispatch({ type: "clear" }); setProblems({}); save.reset(); };
  // The link goes with the press: from the keyboard (`detail` 0), the focus goes back to the field it was for.
  const backToDefault = (key: string, detail: number) => {
    reset(key);
    if (detail === 0) requestAnimationFrame(() => document.getElementById(fieldId(key))?.focus());
  };
  const submit = () => {
    if (save.isPending) return;
    const { patch, problems: found } = settingsPatch(data, draft.edits);
    const stuck = Object.keys(data.schema).filter(key => Object.hasOwn(found, key));
    if (stuck.length) {
      // Nothing is sent while a setting can't be saved: each says why, and the first takes the focus.
      setProblems(Object.fromEntries(stuck.map(key => [key, data.schema[key]!.type === "number" && draft.edits[key] === "" ? t("Enter a number") : found[key]!])));
      requestAnimationFrame(() => document.getElementById(fieldId(stuck[0]!))?.focus());
      return;
    }
    if (Object.keys(patch.values).length) save.mutate(patch);
  };
  const resetAll = () => leave(() => void (async () => {
    const yes = await confirm(guild
      ? { title: t("Use bot defaults here?"), text: t("Every setting here goes back to the bot's default. This can't be undone."), action: t("Use bot defaults"), tone: "danger" }
      : { title: t("Reset all settings?"), text: t("Every setting goes back to its default. This can't be undone."), action: t("Reset all"), tone: "danger" });
    if (yes) save.mutate(resetAllPatch(data));
  })());
  const loadAgain = () => {
    resetEdits();
    void client.invalidateQueries({ queryKey: keys.config(bot, preview, guild) });
  };
  const conflict = save.error instanceof ApiError && save.error.code === "config_conflict";
  const failed = !save.error ? null : conflict ? t("These settings changed somewhere else. Load them again, then make your changes again.") : errorText(save.error);
  const resetAllLabel = guild ? t("Use bot defaults for all settings") : t("Reset all settings to defaults");
  // A channel or a role belongs to one server: at the bot defaults those rows are left out, and one line says where they are.
  const perServer = guild === null && Object.values(data.schema).some(isPickerField);
  const groups = new Map<string, string[]>();
  for (const [key, option] of Object.entries(data.schema)) {
    if (!configVisible(option, values) || (guild === null && isPickerField(option))) continue;
    const group = option.group ?? "";
    groups.set(group, [...(groups.get(group) ?? []), key]);
  }
  // A problem with a setting that isn't shown (another hides it): the bar names it, or the save would stop without a word.
  const shown = new Set([...groups.values()].flat());
  const unseen = Object.entries(problems).filter(([key]) => !shown.has(key));
  const alert = unseen.length || failed ? <>
    {unseen.map(([key, problem]) => <p key={key}><strong>{data.schema[key]?.label}</strong> {problem}</p>)}
    {failed ? <p>{failed}</p> : null}
  </> : undefined;
  if (!Object.keys(data.schema).length) {
    return <p className="text-sm text-muted-foreground">{guild ? t("These settings are the same in every server.") : t("No settings yet. Ask camel-builder to add some, like a welcome message you can change here.")}</p>;
  }
  return <form id={formId} className="grid min-w-0 grid-cols-1 gap-5" noValidate onSubmit={event => { event.preventDefault(); submit(); }}>
    {/* A group after another starts 36px under it (a legend's own top margin is not drawn), its heading 8px over its
        first field. */}
    {[...groups].map(([group, names]) => <fieldset className={cn("grid min-w-0 grid-cols-1 gap-5", group && "not-first:mt-4")} key={group} disabled={save.isPending}>
      {/* A group's heading: Discord's small grey capitals, which only headings use (a field's label is `fieldLabel`). */}
      {group ? <legend className="mb-2 text-xs font-bold tracking-[0.02em] text-dc-subtle uppercase">{group}</legend> : null}
      {names.map(key => {
        const option = data.schema[key]!;
        const value = values[key]!;
        const raw = draft.edits[key];
        const id = fieldId(key);
        const problem = problems[key];
        const describedBy = [option.description && option.type !== "boolean" ? `${id}-help` : "", problem ? `${id}-problem` : ""].filter(Boolean).join(" ") || undefined;
        const typed = raw !== undefined && raw !== null ? raw : editOf(option, value);
        return <div className="grid min-w-0 grid-cols-1 gap-2" key={key}>
          {option.type === "boolean"
            // On and off is a Discord settings row: the words on the left, the switch on the right, the whole row a tap.
            // Its label's id is `${id}-label` (controls.tsx), as the other fields' labels.
            // Its label at 14px, as the other fields' labels.
            ? <Switch id={id} className="text-sm" label={option.label} description={option.description} checked={value === true}
              aria-describedby={problem ? `${id}-problem` : undefined} onCheckedChange={next => edit(key, next, true)} />
            : <div className="grid min-w-0 gap-1">
              <label id={`${id}-label`} className={fieldLabel} htmlFor={id}>{option.label}</label>
              {option.description ? <p id={`${id}-help`} className="text-sm text-muted-foreground">{option.description}</p> : null}
            </div>}
          {option.type === "boolean" ? null : fieldControl({ option, id, describedBy, invalid: !!problem, value, edit: typed, guild, targets: targets.forOption(option),
            onChange: (next, settle) => edit(key, next, settle), onLeave: () => leaveField(key) })}
          {problem ? <p id={`${id}-problem`} role="alert" className="text-sm text-dc-red-text">{problem}</p> : null}
          {data.resetKeys.includes(key) && raw === undefined ? <p className="text-sm text-muted-foreground">{t("The saved value no longer fits here, so the default is used.")}</p> : null}
          {rowDiffers(data, draft.edits, key) ? guild
            // In a server: its own value, and the way back to the bot's. On a touch screen the link keeps its 40px to
            // press without pushing the line 10px down from the field.
            ? <p className="flex flex-wrap items-center gap-x-1.5 text-sm text-muted-foreground">
              <span>{t("Changed for this server")}</span><span aria-hidden="true">·</span>
              <button type="button" className={cn(linkButton, "pointer-coarse:-my-2.5")} aria-label={t("Use bot default for {setting}", { setting: option.label })} onClick={event => backToDefault(key, event.detail)}>{t("Use bot default")}</button>
            </p>
            : <button type="button" className={linkButton} aria-label={t("Reset {setting} to default", { setting: option.label })} onClick={event => backToDefault(key, event.detail)}>{t("Reset to default")}</button>
            : null}
        </div>;
      })}
    </fieldset>)}
    {perServer ? <div className="grid gap-1">
      <p className="text-sm text-muted-foreground">{servers ? t("Channel and role settings are set per server.") : t("Channel and role settings can be set once the bot is in a server.")}</p>
      {servers && onChooseServer ? <button type="button" className={linkButton} onClick={onChooseServer}>{t("Choose a server")}</button> : null}
    </div> : null}
    {/* With nothing unsaved there is no bar to say why a save didn't work (Reset all). */}
    {failed && !dirty ? <p role="alert" className="text-sm text-dc-red-text">{failed}</p> : null}
    {conflict && !dirty ? <button type="button" className={linkButton} onClick={loadAgain}>{t("Load again")}</button> : null}
    {/* Reset all: a quiet link at the end, while something saved differs from the default. While something is
        unsaved it would only make the bar shake, so it waits for Save or Reset. */}
    {Object.keys(data.overrides).length && !dirty ? <button type="button" className={cn(linkButton, "mt-1")} disabled={save.isPending} onClick={resetAll}>{resetAllLabel}</button> : null}
    {dirty ? <UnsavedBar form={formId} name={t("Configuration")} saving={save.isPending} alert={alert}
      again={conflict ? { label: t("Load again"), run: loadAgain } : undefined} onReset={resetEdits} /> : null}
    {confirmDialog}
  </form>;
}

/** The control for one field. Generated from the declaration; names from Discord are text, never markup. */
function fieldControl({ option, id, describedBy, invalid, value, edit, guild, targets, onChange, onLeave }: {
  option: ConfigOption; id: string; describedBy: string | undefined; invalid: boolean; value: ConfigValue; edit: ConfigEdit; guild: string | null;
  targets: ReturnType<ReturnType<typeof usePickerTargets>["forOption"]>; onChange: (next: ConfigEdit, settle: boolean) => void; onLeave: () => void;
}): ReactNode {
  const bad = invalid || undefined;
  const typed = (next: ConfigEdit) => onChange(next, false);
  const chosen = (next: ConfigEdit) => onChange(next, true);
  if (option.type === "select") return <Select id={id} describedBy={describedBy} invalid={invalid} value={String(value)} choices={option.choices} onChange={chosen} />;
  if (isPickerField(option)) return <PickerField option={option} id={id} describedBy={describedBy} invalid={invalid} value={value} guild={guild} targets={targets} disabled={false} onChange={chosen} />;
  if (option.type === "duration") return <DurationField option={option} id={id} describedBy={describedBy} invalid={invalid} edit={String(edit)} disabled={false} onChange={typed} onBlur={onLeave} />;
  if (option.type === "timezone") return <TimeZoneField id={id} describedBy={describedBy} invalid={invalid} edit={String(edit)} disabled={false} onChange={typed} onBlur={onLeave} />;
  if (option.type === "text" && option.multiline) return <textarea id={id} aria-describedby={describedBy} aria-invalid={bad} className={`${fieldClass} min-h-[88px] max-h-60 resize-none [field-sizing:content]`} rows={3} value={String(edit)} maxLength={option.max}
    onChange={event => typed(event.target.value)} onBlur={onLeave} />;
  return <input id={id} aria-describedby={describedBy} aria-invalid={bad} className={fieldClass} type={option.type === "number" ? "number" : "text"} step="any"
    min={option.type === "number" ? option.min : undefined} max={option.type === "number" ? option.max : undefined} maxLength={option.type === "text" ? option.max : undefined}
    value={String(edit)} onChange={event => typed(event.target.value)} onBlur={onLeave} />;
}
