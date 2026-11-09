import { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Bot } from "@/api";
import { errorText, keys } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { configValueProblem, configVisible, isPickerField, type BotConfigView, type ConfigOption, type ConfigPatch, type ConfigValue } from "@shared/bot-config";
import { editOf, valueOf, type ConfigEdit } from "./config-pickers";
import { DurationField, PickerField, TimeZoneField, usePickerTargets } from "./config-picker-fields";
import { useI18n } from "@/i18n";

// min-w-0: a select's longest choice (a time zone) never widens the card past a phone's screen.
const fieldClass = "w-full min-w-0 max-w-full rounded-md border border-input bg-dc-field px-2.5 py-1.5 text-sm text-dc-strong";
type ConfigContext = { preview: boolean; guild: string | null };

export function ConfigRow({ bot }: { bot: Bot }) {
  const [preview, setPreview] = useState(false);
  const [guilds, setGuilds] = useState<{ live: string | null; preview: string | null }>({ live: null, preview: null });
  const [formState, setFormState] = useState({ dirty: false, saving: false });
  const [pendingContext, setPendingContext] = useState<ConfigContext | null>(null);
  // Servers a defaults save made too large to merge: named under the form, since the save itself stood.
  const [overflowing, setOverflowing] = useState<string[]>([]);
  const { t } = useI18n();
  const guild = preview ? guilds.preview : guilds.live;
  const defaults = useQuery({ queryKey: keys.config(bot.id, preview), queryFn: () => api.botConfig(bot.id, preview), refetchOnWindowFocus: false });
  const server = useQuery({ queryKey: keys.config(bot.id, preview, guild), queryFn: () => api.botConfig(bot.id, preview, guild), enabled: guild !== null, refetchOnWindowFocus: false });
  const query = guild === null ? defaults : server;
  const reportFormState = useCallback((dirty: boolean, saving: boolean) => setFormState({ dirty, saving }), []);
  const reportSave = useCallback((saved: BotConfigView) => setOverflowing(saved.guild === null ? saved.overflowingGuilds : []), []);
  const switchContext = (next: ConfigContext) => {
    setPreview(next.preview);
    setGuilds(old => ({ ...old, [next.preview ? "preview" : "live"]: next.guild }));
    setFormState({ dirty: false, saving: false });
    setOverflowing([]);
    setPendingContext(null);
  };
  const requestContext = (next: ConfigContext) => {
    if (formState.dirty) setPendingContext(next);
    else switchContext(next);
  };
  return <section className="grid min-w-0 grid-cols-1 gap-3 border-t px-4 py-3.5" aria-label="Configuration">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <h3 className="text-sm font-semibold text-dc-strong">Configuration</h3>
      <label className="text-sm">Values for <select aria-label="Configuration mode" className={fieldClass} value={preview ? "preview" : "live"} disabled={formState.saving} onChange={event => {
        const nextPreview = event.target.value === "preview";
        requestContext({ preview: nextPreview, guild: nextPreview ? guilds.preview : guilds.live });
      }}>
        <option value="live">Live bot</option><option value="preview">Preview</option>
      </select></label>
      <label className="text-sm">Server <select aria-label="Configuration server" className={fieldClass} value={guild ?? ""} disabled={formState.saving || !defaults.data} onChange={event => requestContext({ preview, guild: event.target.value || null })}>
        <option value="">Bot defaults</option>
        {defaults.data?.guilds.map(server => <option key={server.id} value={server.id}>{server.name}</option>)}
        {guild && defaults.data && !defaults.data.guilds.some(server => server.id === guild) ? <option value={guild}>Unavailable server</option> : null}
      </select></label>
    </div>
    <p className="text-xs text-muted-foreground">{guild
      ? preview ? "These overrides affect only this server in test runs. DMs use the preview bot defaults." : "These overrides affect only this server. Other servers and DMs keep using bot defaults."
      : preview ? "These defaults affect test runs unless the test server has an override. DMs use these defaults. Save the draft before trying new controls in the test channel." : "These defaults apply to new events in DMs and servers without an override. No release needed."}</p>
    {query.isPending ? <p role="status">Loading settings…</p> : null}
    {query.error ? <div role="alert">{errorText(query.error)} <Button variant="ghost" onClick={() => void query.refetch()}>Try again</Button></div> : null}
    {defaults.error && guild !== null ? <div role="alert">Could not load the server list. <Button variant="ghost" onClick={() => void defaults.refetch()}>Retry server list</Button></div> : null}
    {query.data ? <ConfigForm key={`${preview}:${guild}`} bot={bot.id} preview={preview} data={query.data} onStateChange={reportFormState} onSaved={reportSave} /> : null}
    {overflowing.length ? <p role="status" className="text-xs text-muted-foreground">{t("Too large for {servers}: they use the bot defaults until you shorten these values.",
      { servers: overflowing.map(id => defaults.data?.guilds.find(server => server.id === id)?.name ?? id).join(", ") })}</p> : null}
    <AlertDialog open={pendingContext !== null} onOpenChange={open => { if (!open) setPendingContext(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Discard unsaved settings?</AlertDialogTitle>
          <AlertDialogDescription>Your changes have not been saved. Discard them to switch settings.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep editing</AlertDialogCancel>
          <AlertDialogAction onClick={() => { if (pendingContext) switchContext(pendingContext); }}>Discard changes</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>;
}

/**
 * The settings form: bot defaults, or one server's overrides (`data.guild`). `saveWith` and `cacheKey`: where a server
 * manager's view saves and caches it (GET/PATCH /api/servers/:guild/bots/:bot/settings), instead of the owner's routes.
 */
export function ConfigForm({ bot, preview, data: latest, onStateChange, onSaved, saveWith, cacheKey }: {
  bot: string; preview: boolean; data: BotConfigView; onStateChange: (dirty: boolean, saving: boolean) => void;
  onSaved?: (saved: BotConfigView) => void;
  saveWith?: (patch: ConfigPatch) => Promise<BotConfigView>; cacheKey?: readonly unknown[];
}) {
  const client = useQueryClient();
  const [edits, setEdits] = useState<Record<string, ConfigEdit | null>>({});
  // Keep the revision and inherited values the owner actually edited if a refetch arrives.
  const [editBase, setEditBase] = useState<BotConfigView | null>(null);
  const data = editBase ?? latest;
  const [problem, setProblem] = useState("");
  const guild = data.guild;
  const save = useMutation({
    mutationFn: (patch: ConfigPatch) => saveWith ? saveWith(patch) : api.setBotConfig(bot, patch, preview, guild),
    onSuccess: fresh => {
      setEdits({});
      setEditBase(null);
      setProblem("");
      onSaved?.(fresh);
      client.setQueryData(cacheKey ?? keys.config(bot, preview, guild), fresh);
      // A changed bot default also changes every server that inherits it.
      if (guild === null) void client.invalidateQueries({ queryKey: ["bots", bot, "config", preview], predicate: query => query.queryKey[4] !== null });
    },
  });
  const dirty = Object.keys(edits).length > 0;
  useEffect(() => onStateChange(dirty, save.isPending), [dirty, save.isPending, onStateChange]);
  const values: Record<string, ConfigValue> = { ...data.values };
  for (const [key, raw] of Object.entries(edits)) {
    const field = data.schema[key];
    if (field) values[key] = raw === null ? data.inheritedValues[key]! : valueOf(field, raw);
  }
  // Channel and role choices: the selected server's (or the test server's), loaded only when a setting needs them.
  const targets = usePickerTargets(bot, preview, guild, data.schema);
  const update = (key: string, value: ConfigEdit | null) => { setEditBase(old => old ?? data); setEdits(old => ({ ...old, [key]: value })); setProblem(""); save.reset(); };
  const patchBase = () => ({ revision: data.revision, schemaVersion: data.schemaVersion, ...(guild === null ? {} : { baseRevision: data.baseRevision }) });
  const submit = () => {
    const patch: ConfigPatch = { ...patchBase(), values: {} };
    for (const [key, raw] of Object.entries(edits)) {
      const field = data.schema[key];
      if (!field) continue;
      const value = values[key]!;
      const error = field.type === "number" && raw === "" ? "Enter a number" : configValueProblem(field, value);
      // A picker never holds a bot-wide id; the form doesn't offer one, so this only guards a stale edit.
      if (error) { setProblem(`${field.label}: ${error}`); return; }
      patch.values[key] = raw === null ? null : value;
    }
    save.mutate(patch);
  };
  const groups = new Map<string, string[]>();
  for (const [key, option] of Object.entries(data.schema)) {
    if (!configVisible(option, values)) continue;
    const group = option.group ?? "";
    groups.set(group, [...(groups.get(group) ?? []), key]);
  }
  if (!Object.keys(data.schema).length) return <p className="text-sm text-muted-foreground">This {preview ? "draft" : "released bot"} has no configurable settings{guild ? " for this server" : ""}.</p>;
  return <form className="grid min-w-0 grid-cols-1 gap-4" onSubmit={event => { event.preventDefault(); submit(); }}>
    {[...groups].map(([group, names]) => <fieldset className="grid min-w-0 grid-cols-1 gap-3" key={group} disabled={save.isPending}>
      {group ? <legend className="mb-2 text-sm font-semibold">{group}</legend> : null}
      {names.map(key => {
        const option = data.schema[key]!;
        const value = values[key]!;
        const overridden = Object.hasOwn(edits, key) ? edits[key] !== null : Object.hasOwn(data.overrides, key);
        const builtIn = !Object.hasOwn(edits, key) && data.sources[key] === "default";
        const id = `config-${preview ? "preview" : "live"}-${guild ?? "defaults"}-${key}`;
        const description = `${id}-source${option.description ? ` ${id}-help` : ""}`;
        // A picker in a server is chosen straight away (choosing is overriding); other fields need Override first.
        const disabled = guild !== null && !overridden && !isPickerField(option);
        const edit = Object.hasOwn(edits, key) && edits[key] !== null ? edits[key]! : editOf(option, value);
        return <div className="grid min-w-0 grid-cols-1 gap-1" key={key}>
          <label className="text-sm font-medium" htmlFor={id}>{option.label}</label>
          {option.description ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{option.description}</p> : null}
          <p id={`${id}-source`} className="text-xs text-muted-foreground">{guild ? overridden ? "Override for this server" : builtIn ? "Inherited built-in default" : "Inherited from bot defaults" : overridden ? "Bot default override" : "Built-in default"}</p>
          {guild ? <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={overridden} onChange={event => update(key, event.target.checked ? editOf(option, value) : null)} />Override {option.label} for this server</label> : null}
          {fieldControl({ option, id, description, value, edit, disabled, guild, targets: targets.forOption(option), onChange: next => update(key, next) })}
          {data.resetKeys.includes(key) ? <p className="text-xs text-muted-foreground">The saved value no longer fits this option. Its {guild ? "inherited value" : "default"} is in use.</p> : null}
          <Button type="button" variant="ghost" className="-ml-2 h-auto min-h-9 max-w-full justify-self-start px-2 text-left whitespace-normal" onClick={() => update(key, null)}>{guild ? `Use bot default for ${option.label}` : `Reset ${option.label} to default`}</Button>
        </div>;
      })}
    </fieldset>)}
    {problem || save.error ? <p role="alert" className="text-sm text-dc-red-text">{problem || errorText(save.error)}</p> : null}
    {save.error ? <Button type="button" variant="ghost" onClick={() => {
      setEdits({}); setEditBase(null); setProblem(""); save.reset();
      void client.invalidateQueries({ queryKey: cacheKey ?? keys.config(bot, preview, guild) });
    }}>Reload settings</Button> : null}
    <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => save.mutate({ ...patchBase(), values: {}, resetAll: true })}>{guild ? "Use bot defaults for all settings" : "Reset all settings to defaults"}</Button>
    <Button type="submit" disabled={!dirty || save.isPending}>{save.isPending ? "Saving…" : preview ? "Save preview settings" : "Save settings"}</Button>
  </form>;
}

/** The control for one field. Generated from the declaration; names from Discord are text, never markup. */
function fieldControl({ option, id, description, value, edit, disabled, guild, targets, onChange }: {
  option: ConfigOption; id: string; description: string; value: ConfigValue; edit: ConfigEdit; disabled: boolean; guild: string | null;
  targets: ReturnType<ReturnType<typeof usePickerTargets>["forOption"]>; onChange: (next: ConfigEdit) => void;
}) {
  if (option.type === "boolean") return <input id={id} aria-describedby={description} type="checkbox" className="justify-self-start" checked={value === true} disabled={disabled} onChange={event => onChange(event.target.checked)} />;
  if (option.type === "select") {
    return <select id={id} aria-describedby={description} className={fieldClass} value={String(value)} disabled={disabled} onChange={event => onChange(event.target.value)}>
      {option.choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
    </select>;
  }
  if (isPickerField(option)) return <PickerField option={option} id={id} describedBy={description} value={value} guild={guild} targets={targets} disabled={disabled} onChange={onChange} />;
  if (option.type === "duration") return <DurationField option={option} id={id} describedBy={description} edit={String(edit)} disabled={disabled} onChange={onChange} />;
  if (option.type === "timezone") return <TimeZoneField id={id} describedBy={description} edit={String(edit)} disabled={disabled} onChange={onChange} />;
  if (option.type === "text" && option.multiline) return <textarea id={id} aria-describedby={description} className={fieldClass} rows={3} value={String(edit)} maxLength={option.max} disabled={disabled} onChange={event => onChange(event.target.value)} />;
  return <input id={id} aria-describedby={description} className={fieldClass} type={option.type === "number" ? "number" : "text"} step="any" disabled={disabled}
    min={option.type === "number" ? option.min : undefined} max={option.type === "number" ? option.max : undefined} maxLength={option.type === "text" ? option.max : undefined}
    value={String(edit)} onChange={event => onChange(event.target.value)} />;
}
